-- DRAFT ONLY — do not execute until separately approved.
-- Target: isolated Neon branch akt-billing-dynamic-pricing-staging-20261230.
-- All writes must originate from the authenticated server API, never browser clients.
BEGIN;

CREATE SCHEMA IF NOT EXISTS billing;

CREATE TABLE IF NOT EXISTS billing.pricing_plans (
  plan_id text PRIMARY KEY,
  plan_code text NOT NULL UNIQUE,
  display_name text NOT NULL,
  currency char(3) NOT NULL DEFAULT 'MMK',
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Published versions are append-only. A plan's current_version_id is switched
-- by the server after validation; historical invoices retain their version.
CREATE TABLE IF NOT EXISTS billing.pricing_versions (
  pricing_version_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  plan_id text NOT NULL REFERENCES billing.pricing_plans(plan_id),
  version_no integer NOT NULL CHECK (version_no > 0),
  effective_from timestamptz NOT NULL,
  effective_until timestamptz,
  billing_model text NOT NULL CHECK (billing_model IN ('flat','tiered','usage','hybrid')),
  base_fee_minor bigint NOT NULL DEFAULT 0 CHECK (base_fee_minor >= 0),
  currency char(3) NOT NULL DEFAULT 'MMK',
  pricing_config jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL CHECK (status IN ('draft','published','retired')),
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  published_at timestamptz,
  UNIQUE(plan_id, version_no),
  CHECK (effective_until IS NULL OR effective_until > effective_from)
);

CREATE TABLE IF NOT EXISTS billing.tenant_subscriptions (
  subscription_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id text NOT NULL,
  plan_id text NOT NULL REFERENCES billing.pricing_plans(plan_id),
  pricing_version_id uuid NOT NULL REFERENCES billing.pricing_versions(pricing_version_id),
  status text NOT NULL CHECK (status IN ('trialing','active','past_due','suspended','cancelled')),
  billing_cycle text NOT NULL CHECK (billing_cycle IN ('monthly','annual')),
  currency char(3) NOT NULL DEFAULT 'MMK',
  started_at timestamptz NOT NULL DEFAULT now(),
  current_period_start timestamptz NOT NULL,
  current_period_end timestamptz NOT NULL,
  cancel_at_period_end boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (current_period_end > current_period_start)
);
CREATE INDEX IF NOT EXISTS tenant_subscriptions_tenant_status_idx
  ON billing.tenant_subscriptions(tenant_id, status);

CREATE TABLE IF NOT EXISTS billing.usage_records (
  usage_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id text NOT NULL,
  subscription_id uuid REFERENCES billing.tenant_subscriptions(subscription_id),
  period_start timestamptz NOT NULL,
  period_end timestamptz NOT NULL,
  transaction_count bigint NOT NULL DEFAULT 0 CHECK (transaction_count >= 0),
  sales_volume_minor bigint NOT NULL DEFAULT 0 CHECK (sales_volume_minor >= 0),
  source_event_id text NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(tenant_id, source_event_id),
  CHECK (period_end > period_start)
);
CREATE INDEX IF NOT EXISTS usage_records_tenant_period_idx
  ON billing.usage_records(tenant_id, period_start, period_end);

CREATE TABLE IF NOT EXISTS billing.invoices (
  invoice_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  invoice_number text NOT NULL UNIQUE,
  tenant_id text NOT NULL,
  subscription_id uuid REFERENCES billing.tenant_subscriptions(subscription_id),
  pricing_version_id uuid REFERENCES billing.pricing_versions(pricing_version_id),
  currency char(3) NOT NULL DEFAULT 'MMK',
  subtotal_minor bigint NOT NULL CHECK (subtotal_minor >= 0),
  tax_minor bigint NOT NULL DEFAULT 0 CHECK (tax_minor >= 0),
  total_minor bigint NOT NULL CHECK (total_minor >= 0),
  amount_paid_minor bigint NOT NULL DEFAULT 0 CHECK (amount_paid_minor >= 0),
  status text NOT NULL CHECK (status IN ('draft','issued','partially_paid','paid','void','overdue')),
  period_start timestamptz,
  period_end timestamptz,
  due_at timestamptz,
  issued_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (amount_paid_minor <= total_minor)
);
CREATE INDEX IF NOT EXISTS invoices_tenant_due_idx
  ON billing.invoices(tenant_id, status, due_at);

CREATE TABLE IF NOT EXISTS billing.invoice_lines (
  invoice_line_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  invoice_id uuid NOT NULL REFERENCES billing.invoices(invoice_id),
  line_type text NOT NULL CHECK (line_type IN ('subscription','usage','commission','adjustment','tax')),
  description text NOT NULL,
  quantity numeric(18,4) NOT NULL DEFAULT 1 CHECK (quantity >= 0),
  unit_amount_minor bigint NOT NULL CHECK (unit_amount_minor >= 0),
  line_total_minor bigint NOT NULL CHECK (line_total_minor >= 0),
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb
);

CREATE TABLE IF NOT EXISTS billing.payments (
  payment_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  invoice_id uuid NOT NULL REFERENCES billing.invoices(invoice_id),
  tenant_id text NOT NULL,
  provider text NOT NULL,
  provider_payment_id text,
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  currency char(3) NOT NULL DEFAULT 'MMK',
  status text NOT NULL CHECK (status IN ('pending','succeeded','failed','refunded','partially_refunded')),
  idempotency_key text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  settled_at timestamptz,
  UNIQUE(provider, provider_payment_id)
);

CREATE TABLE IF NOT EXISTS billing.commission_ledger (
  commission_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id text NOT NULL,
  source_type text NOT NULL CHECK (source_type IN ('subscription','usage','payment')),
  source_id text NOT NULL,
  currency char(3) NOT NULL DEFAULT 'MMK',
  amount_minor bigint NOT NULL CHECK (amount_minor >= 0),
  status text NOT NULL CHECK (status IN ('accrued','settled','reversed')),
  occurred_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(tenant_id, source_type, source_id)
);

CREATE TABLE IF NOT EXISTS billing.commission_settlements (
  settlement_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id text NOT NULL,
  currency char(3) NOT NULL DEFAULT 'MMK',
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  status text NOT NULL CHECK (status IN ('pending','approved','paid','rejected','void')),
  requested_by text NOT NULL,
  approved_by text,
  approved_at timestamptz,
  paid_at timestamptz,
  external_reference text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS billing.settlement_items (
  settlement_id uuid NOT NULL REFERENCES billing.commission_settlements(settlement_id),
  commission_id uuid NOT NULL REFERENCES billing.commission_ledger(commission_id),
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  PRIMARY KEY(settlement_id, commission_id)
);

CREATE TABLE IF NOT EXISTS billing.webhook_events (
  webhook_event_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider text NOT NULL,
  provider_event_id text NOT NULL,
  event_type text NOT NULL,
  signature_verified boolean NOT NULL DEFAULT false,
  processing_status text NOT NULL CHECK (processing_status IN ('received','verified','processed','failed','ignored')),
  payload_digest text NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz,
  UNIQUE(provider, provider_event_id)
);

CREATE TABLE IF NOT EXISTS billing.idempotency_records (
  idempotency_key text PRIMARY KEY,
  operation text NOT NULL,
  tenant_id text,
  request_digest text NOT NULL,
  response_status integer,
  response_body jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz
);

CREATE TABLE IF NOT EXISTS billing.audit_events (
  audit_event_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_uid text NOT NULL,
  actor_role text NOT NULL,
  tenant_id text,
  action text NOT NULL,
  target_type text NOT NULL,
  target_id text NOT NULL,
  request_id text,
  before_state jsonb,
  after_state jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS billing_audit_tenant_created_idx
  ON billing.audit_events(tenant_id, created_at DESC);

-- Defense in depth: no browser/client role is granted access by this migration.
-- Configure a dedicated least-privilege server role separately after review.
REVOKE ALL ON SCHEMA billing FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA billing FROM PUBLIC;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA billing FROM PUBLIC;

COMMIT;
