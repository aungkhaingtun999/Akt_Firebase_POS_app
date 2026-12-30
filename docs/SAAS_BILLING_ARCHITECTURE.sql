-- =============================================================================
-- POS SaaS Advanced Billing & Tenant Lifecycle Schema (PostgreSQL 15+)
-- Two Flows:
--   Flow A: Platform -> Merchant (subscriptions, commission fees, settlements)
--   Flow B: Merchant -> Customer (POS sales receipts, linked by merchant tx id)
-- =============================================================================

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- Enum types
CREATE TYPE billing_tier AS ENUM ('free', 'basic', 'pro', 'enterprise');
CREATE TYPE billing_cycle AS ENUM ('monthly', 'annual');
CREATE TYPE tenant_lifecycle_status AS ENUM (
  'Registered', 'KYC_Pending', 'KYC_Verified', 'Trial', 'Active',
  'Past_Due', 'Grace', 'Suspended', 'Cancelled', 'Churned'
);
CREATE TYPE tenant_payment_status AS ENUM ('Paid', 'Past Due', 'Grace', 'Delinquent');
CREATE TYPE onboarding_stage AS ENUM ('Registered', 'KYC', 'Live');
CREATE TYPE billing_gateway AS ENUM ('stripe', 'kbzpay', 'wavepay');
CREATE TYPE invoice_status AS ENUM (
  'draft', 'open', 'paid', 'past_due', 'void', 'uncollectible', 'refunded'
);
CREATE TYPE settlement_cycle AS ENUM ('daily', 'monthly');

-- -----------------------------------------------------------------------------
-- 1. tenants
-- -----------------------------------------------------------------------------
CREATE TABLE tenants (
  tenant_id          TEXT PRIMARY KEY,
  business_name      TEXT NOT NULL CHECK (char_length(business_name) BETWEEN 2 AND 160),
  owner_user_id      UUID NOT NULL,
  owner_email        TEXT NOT NULL,
  business_type      TEXT NOT NULL DEFAULT 'retail',
  tier               billing_tier NOT NULL DEFAULT 'free',
  status             tenant_lifecycle_status NOT NULL DEFAULT 'Registered',
  payment_status     tenant_payment_status NOT NULL DEFAULT 'Paid',
  onboarding_stage   onboarding_stage NOT NULL DEFAULT 'Registered',
  currency           CHAR(3) NOT NULL DEFAULT 'MMK',
  region             TEXT NOT NULL DEFAULT 'MM-YGN',
  sync_enabled       BOOLEAN NOT NULL DEFAULT FALSE,
  onboarded_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_active_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  trial_ends_at      TIMESTAMPTZ,
  grace_ends_at      TIMESTAMPTZ,
  churned_at         TIMESTAMPTZ,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT tenants_owner_email_uniq UNIQUE (owner_email)
);

-- -----------------------------------------------------------------------------
-- 2. subscriptions
-- -----------------------------------------------------------------------------
CREATE TABLE subscriptions (
  id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id              TEXT NOT NULL REFERENCES tenants(tenant_id) ON DELETE RESTRICT,
  tier                   billing_tier NOT NULL,
  cycle                  billing_cycle NOT NULL DEFAULT 'monthly',
  auto_renew             BOOLEAN NOT NULL DEFAULT TRUE,
  cancel_at_period_end   BOOLEAN NOT NULL DEFAULT FALSE,
  unit_price_minor       BIGINT NOT NULL CHECK (unit_price_minor >= 0),
  currency               CHAR(3) NOT NULL DEFAULT 'MMK',
  credit_balance_minor   BIGINT NOT NULL DEFAULT 0 CHECK (credit_balance_minor >= 0),
  current_period_start   TIMESTAMPTZ NOT NULL,
  current_period_end     TIMESTAMPTZ NOT NULL,
  trial_end              TIMESTAMPTZ,
  grace_end              TIMESTAMPTZ,
  gateway                billing_gateway,
  gateway_sub_ref        TEXT,
  scheduled_downgrade    billing_tier,
  idempotency_key        TEXT NOT NULL UNIQUE,
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT sub_period_valid CHECK (current_period_end > current_period_start)
);

-- Only one live subscription row per tenant
CREATE UNIQUE INDEX idx_subscriptions_one_current_per_tenant
  ON subscriptions (tenant_id)
  WHERE cancel_at_period_end = FALSE;

-- -----------------------------------------------------------------------------
-- 3. subscription_invoices (Flow A: Platform -> Merchant)
-- -----------------------------------------------------------------------------
CREATE TABLE subscription_invoices (
  id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  invoice_no             TEXT NOT NULL UNIQUE,
  tenant_id              TEXT NOT NULL REFERENCES tenants(tenant_id) ON DELETE RESTRICT,
  subscription_id        UUID REFERENCES subscriptions(id),
  status                 invoice_status NOT NULL DEFAULT 'draft',
  currency               CHAR(3) NOT NULL DEFAULT 'MMK',
  subtotal_minor         BIGINT NOT NULL CHECK (subtotal_minor >= 0),
  proration_credit_minor BIGINT NOT NULL DEFAULT 0 CHECK (proration_credit_minor >= 0),
  tax_minor              BIGINT NOT NULL DEFAULT 0 CHECK (tax_minor >= 0),
  total_minor            BIGINT NOT NULL CHECK (total_minor >= 0),
  refunded_minor         BIGINT NOT NULL DEFAULT 0 CHECK (refunded_minor >= 0 AND refunded_minor <= total_minor),
  gateway                billing_gateway,
  gateway_tx_ref         TEXT,
  pdf_url                TEXT,
  dunning_attempt        INTEGER NOT NULL DEFAULT 0 CHECK (dunning_attempt >= 0),
  next_retry_at          TIMESTAMPTZ,
  due_at                 TIMESTAMPTZ NOT NULL,
  paid_at                TIMESTAMPTZ,
  idempotency_key        TEXT NOT NULL UNIQUE,
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- -----------------------------------------------------------------------------
-- 4. transaction_fee_ledger (Flow A commission on Flow B merchant sales)
-- -----------------------------------------------------------------------------
CREATE TABLE transaction_fee_ledger (
  id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id              TEXT NOT NULL REFERENCES tenants(tenant_id) ON DELETE RESTRICT,
  merchant_sale_id       TEXT NOT NULL, -- Flow B sale reference
  sale_date              DATE NOT NULL,
  currency               CHAR(3) NOT NULL DEFAULT 'MMK',
  gross_amount_minor     BIGINT NOT NULL CHECK (gross_amount_minor >= 0),
  refund_amount_minor    BIGINT NOT NULL DEFAULT 0 CHECK (refund_amount_minor >= 0),
  commission_bps         INTEGER NOT NULL CHECK (commission_bps BETWEEN 0 AND 10000),
  commission_minor       BIGINT NOT NULL CHECK (commission_minor >= 0),
  flat_fee_minor         BIGINT NOT NULL DEFAULT 0 CHECK (flat_fee_minor >= 0),
  net_payout_minor       BIGINT NOT NULL,
  settlement_batch_id    UUID,
  idempotency_key        TEXT NOT NULL UNIQUE,
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, merchant_sale_id)
);

-- -----------------------------------------------------------------------------
-- 5. settlement_batches (Daily / Monthly Merchant Payouts)
-- -----------------------------------------------------------------------------
CREATE TABLE settlement_batches (
  id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id              TEXT NOT NULL REFERENCES tenants(tenant_id) ON DELETE RESTRICT,
  cycle                  settlement_cycle NOT NULL,
  period_key             TEXT NOT NULL, -- '2026-12-28' or '2026-12'
  currency               CHAR(3) NOT NULL DEFAULT 'MMK',
  tx_count               INTEGER NOT NULL CHECK (tx_count >= 0),
  gross_sales_minor      BIGINT NOT NULL CHECK (gross_sales_minor >= 0),
  refunds_minor          BIGINT NOT NULL CHECK (refunds_minor >= 0),
  platform_fees_minor    BIGINT NOT NULL CHECK (platform_fees_minor >= 0),
  net_payout_minor       BIGINT NOT NULL,
  status                 TEXT NOT NULL CHECK (status IN ('pending', 'processing', 'settled', 'failed')),
  payout_ref             TEXT,
  settled_at             TIMESTAMPTZ,
  idempotency_key        TEXT NOT NULL UNIQUE,
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, cycle, period_key)
);

-- -----------------------------------------------------------------------------
-- 6. tenant_status_history (Immutable Lifecycle Audit Trail)
-- -----------------------------------------------------------------------------
CREATE TABLE tenant_status_history (
  id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id              TEXT NOT NULL REFERENCES tenants(tenant_id) ON DELETE RESTRICT,
  from_status            tenant_lifecycle_status NOT NULL,
  to_status              tenant_lifecycle_status NOT NULL,
  trigger_event          TEXT NOT NULL,
  actor_type             TEXT NOT NULL CHECK (actor_type IN ('system', 'billing_webhook', 'platform_admin', 'tenant_owner')),
  actor_id               TEXT NOT NULL,
  reason                 TEXT NOT NULL CHECK (char_length(reason) >= 3),
  side_effects           JSONB NOT NULL DEFAULT '[]'::jsonb,
  occurred_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Immutable ledger guard: block UPDATE/DELETE on status history
CREATE OR REPLACE FUNCTION forbid_status_history_mutation()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'tenant_status_history is immutable (append-only audit log)';
END;
$$;

CREATE TRIGGER trg_status_history_immutable
  BEFORE UPDATE OR DELETE ON tenant_status_history
  FOR EACH ROW EXECUTE FUNCTION forbid_status_history_mutation();

-- -----------------------------------------------------------------------------
-- 7. tenant_metrics_daily (Fast Dashboard & Cursor Listing Aggregates)
-- -----------------------------------------------------------------------------
CREATE TABLE tenant_metrics_daily (
  tenant_id              TEXT NOT NULL REFERENCES tenants(tenant_id) ON DELETE RESTRICT,
  metric_date            DATE NOT NULL,
  mrr_minor              BIGINT NOT NULL DEFAULT 0,
  ltv_minor              BIGINT NOT NULL DEFAULT 0,
  tx_count_30d           INTEGER NOT NULL DEFAULT 0,
  gmv_30d_minor          BIGINT NOT NULL DEFAULT 0,
  platform_fees_30d      BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, metric_date)
);

-- -----------------------------------------------------------------------------
-- 8. webhook_events (Gateway Deduplication & Replay Protection)
-- -----------------------------------------------------------------------------
CREATE TABLE webhook_events (
  event_id               TEXT PRIMARY KEY,
  gateway                billing_gateway NOT NULL,
  tenant_id              TEXT REFERENCES tenants(tenant_id),
  event_type             TEXT NOT NULL,
  payload_sha256         CHAR(64) NOT NULL,
  processed_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- -----------------------------------------------------------------------------
-- Performance & Cursor-Pagination Indexes
-- -----------------------------------------------------------------------------
CREATE INDEX idx_tenants_filter_combo
  ON tenants (status, tier, payment_status, region, currency);

CREATE INDEX idx_tenants_business_stage
  ON tenants (business_type, onboarding_stage, last_active_at DESC);

CREATE INDEX idx_tenants_onboarded_cursor
  ON tenants (onboarded_at DESC, tenant_id DESC);

CREATE INDEX idx_tenants_last_active_cursor
  ON tenants (last_active_at DESC, tenant_id DESC);

CREATE INDEX idx_invoices_dunning_queue
  ON subscription_invoices (status, next_retry_at)
  WHERE status IN ('open', 'past_due');

CREATE INDEX idx_tx_fee_unsettled
  ON transaction_fee_ledger (tenant_id, sale_date)
  WHERE settlement_batch_id IS NULL;

CREATE INDEX idx_status_history_tenant_time
  ON tenant_status_history (tenant_id, occurred_at DESC);

CREATE INDEX idx_metrics_mrr_cursor
  ON tenant_metrics_daily (metric_date DESC, mrr_minor DESC, tenant_id DESC);

CREATE INDEX idx_invoices_tenant_created
  ON subscription_invoices (tenant_id, created_at DESC);

CREATE INDEX idx_settlements_tenant_created
  ON settlement_batches (tenant_id, created_at DESC);

CREATE INDEX idx_webhook_events_tenant_processed
  ON webhook_events (tenant_id, processed_at DESC);

CREATE INDEX idx_subscriptions_tenant_period_end
  ON subscriptions (tenant_id, current_period_end DESC);

-- -----------------------------------------------------------------------------
-- Row-Level Security (Strict Multi-Tenant + Platform Admin Isolation)
-- Expected JWT/session claims set per request:
--   app.role      = 'platform_admin' | 'tenant_owner' | 'tenant_staff' | 'billing_worker'
--   app.tenant_id = '<tenant_id>'
-- -----------------------------------------------------------------------------
ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenants FORCE ROW LEVEL SECURITY;
ALTER TABLE subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE subscriptions FORCE ROW LEVEL SECURITY;
ALTER TABLE subscription_invoices ENABLE ROW LEVEL SECURITY;
ALTER TABLE subscription_invoices FORCE ROW LEVEL SECURITY;
ALTER TABLE transaction_fee_ledger ENABLE ROW LEVEL SECURITY;
ALTER TABLE transaction_fee_ledger FORCE ROW LEVEL SECURITY;
ALTER TABLE settlement_batches ENABLE ROW LEVEL SECURITY;
ALTER TABLE settlement_batches FORCE ROW LEVEL SECURITY;
ALTER TABLE tenant_status_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant_status_history FORCE ROW LEVEL SECURITY;
ALTER TABLE tenant_metrics_daily ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant_metrics_daily FORCE ROW LEVEL SECURITY;
ALTER TABLE webhook_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE webhook_events FORCE ROW LEVEL SECURITY;

-- tenants
CREATE POLICY tenants_select_policy ON tenants
  FOR SELECT USING (
    current_setting('app.role', true) = 'platform_admin'
    OR current_setting('app.role', true) = 'billing_worker'
    OR tenant_id = current_setting('app.tenant_id', true)
  );

CREATE POLICY tenants_write_admin_only ON tenants
  FOR ALL USING (
    current_setting('app.role', true) IN ('platform_admin', 'billing_worker')
  )
  WITH CHECK (
    current_setting('app.role', true) IN ('platform_admin', 'billing_worker')
  );

-- Reusable tenant-isolation policy pattern for billing tables
CREATE POLICY sub_tenant_iso ON subscriptions
  FOR SELECT USING (
    current_setting('app.role', true) IN ('platform_admin', 'billing_worker')
    OR tenant_id = current_setting('app.tenant_id', true)
  );
CREATE POLICY sub_admin_write ON subscriptions
  FOR ALL USING (current_setting('app.role', true) IN ('platform_admin', 'billing_worker'))
  WITH CHECK (current_setting('app.role', true) IN ('platform_admin', 'billing_worker'));

CREATE POLICY inv_tenant_iso ON subscription_invoices
  FOR SELECT USING (
    current_setting('app.role', true) IN ('platform_admin', 'billing_worker')
    OR tenant_id = current_setting('app.tenant_id', true)
  );
CREATE POLICY inv_admin_write ON subscription_invoices
  FOR ALL USING (current_setting('app.role', true) IN ('platform_admin', 'billing_worker'))
  WITH CHECK (current_setting('app.role', true) IN ('platform_admin', 'billing_worker'));

CREATE POLICY txfee_tenant_iso ON transaction_fee_ledger
  FOR SELECT USING (
    current_setting('app.role', true) IN ('platform_admin', 'billing_worker')
    OR tenant_id = current_setting('app.tenant_id', true)
  );
CREATE POLICY txfee_admin_write ON transaction_fee_ledger
  FOR INSERT WITH CHECK (current_setting('app.role', true) IN ('platform_admin', 'billing_worker'));

CREATE POLICY settle_tenant_iso ON settlement_batches
  FOR SELECT USING (
    current_setting('app.role', true) IN ('platform_admin', 'billing_worker')
    OR tenant_id = current_setting('app.tenant_id', true)
  );
CREATE POLICY settle_admin_write ON settlement_batches
  FOR ALL USING (current_setting('app.role', true) IN ('platform_admin', 'billing_worker'))
  WITH CHECK (current_setting('app.role', true) IN ('platform_admin', 'billing_worker'));

CREATE POLICY hist_tenant_iso ON tenant_status_history
  FOR SELECT USING (
    current_setting('app.role', true) = 'platform_admin'
    OR tenant_id = current_setting('app.tenant_id', true)
  );
CREATE POLICY hist_append_only ON tenant_status_history
  FOR INSERT WITH CHECK (
    current_setting('app.role', true) IN ('platform_admin', 'billing_worker', 'tenant_owner')
    AND (
      current_setting('app.role', true) IN ('platform_admin', 'billing_worker')
      OR tenant_id = current_setting('app.tenant_id', true)
    )
  );

CREATE POLICY metrics_tenant_iso ON tenant_metrics_daily
  FOR SELECT USING (
    current_setting('app.role', true) IN ('platform_admin', 'billing_worker')
    OR tenant_id = current_setting('app.tenant_id', true)
  );
CREATE POLICY metrics_worker_write ON tenant_metrics_daily
  FOR ALL USING (current_setting('app.role', true) IN ('platform_admin', 'billing_worker'))
  WITH CHECK (current_setting('app.role', true) IN ('platform_admin', 'billing_worker'));

CREATE POLICY webhook_events_admin_only ON webhook_events
  FOR ALL USING (current_setting('app.role', true) IN ('platform_admin', 'billing_worker'))
  WITH CHECK (current_setting('app.role', true) IN ('platform_admin', 'billing_worker'));

COMMIT;
