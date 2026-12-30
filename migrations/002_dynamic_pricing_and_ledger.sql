-- ============================================================================
-- Migration 002: Enterprise Dynamic Pricing, Price Snapshots, Credit Notes
--                & Immutable Double-Entry SaaS Ledger (Flow A: Platform -> Merchant)
-- Additive to docs/SAAS_BILLING_ARCHITECTURE.sql (PostgreSQL 15+)
-- SECURITY: Zero secrets stored here; strict FORCE ROW LEVEL SECURITY enforced.
-- ============================================================================

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- 1. Immutable Pricing Plan Versions (Never overwrite historical versions; rollback = new version)
CREATE TABLE IF NOT EXISTS pricing_plan_versions (
  version_id               TEXT PRIMARY KEY,
  tier                     TEXT NOT NULL CHECK (tier IN ('free', 'basic', 'pro', 'enterprise')),
  version_number           INTEGER NOT NULL CHECK (version_number >= 1),
  status                   TEXT NOT NULL CHECK (status IN ('draft', 'scheduled', 'published', 'archived')),
  label                    TEXT NOT NULL,
  monthly_fees_json        JSONB NOT NULL, -- {"MMK":25000,"USD":12,"THB":420,"SGD":16}
  annual_fees_json         JSONB NOT NULL,
  region_overrides_json    JSONB NOT NULL DEFAULT '[]'::jsonb,
  feature_flags_json       JSONB NOT NULL,
  commission_bps           INTEGER NOT NULL CHECK (commission_bps BETWEEN 0 AND 2500),
  flat_tx_fee_mmk          INTEGER NOT NULL DEFAULT 0 CHECK (flat_tx_fee_mmk >= 0),
  price_change_policy      TEXT NOT NULL CHECK (price_change_policy IN (
                             'NEW_CUSTOMERS_ONLY', 'EXISTING_AT_RENEWAL', 'GRANDFATHER', 'SCHEDULED'
                           )),
  effective_at             TIMESTAMPTZ NOT NULL,
  scheduled_publish_at     TIMESTAMPTZ,
  approval_ref             TEXT,
  change_summary           TEXT NOT NULL,
  rollback_from_version_id TEXT REFERENCES pricing_plan_versions(version_id),
  created_by               TEXT NOT NULL,
  created_at               TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  published_at             TIMESTAMPTZ,
  UNIQUE (tier, version_number)
);

CREATE INDEX IF NOT EXISTS idx_ppv_tier_status_ver
  ON pricing_plan_versions (tier, status, version_number DESC);
CREATE INDEX IF NOT EXISTS idx_ppv_scheduled_publish
  ON pricing_plan_versions (scheduled_publish_at)
  WHERE status = 'scheduled';

-- Prevent modifying price terms or deleting published/archived versions
CREATE OR REPLACE FUNCTION fn_protect_published_pricing_version()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' AND OLD.status IN ('published', 'archived') THEN
    RAISE EXCEPTION 'Historical pricing versions (%) cannot be deleted; create a new version instead.', OLD.version_id;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.status IN ('published', 'archived') THEN
    IF NEW.monthly_fees_json IS DISTINCT FROM OLD.monthly_fees_json
       OR NEW.annual_fees_json IS DISTINCT FROM OLD.annual_fees_json
       OR NEW.commission_bps IS DISTINCT FROM OLD.commission_bps
       OR NEW.flat_tx_fee_mmk IS DISTINCT FROM OLD.flat_tx_fee_mmk
       OR NEW.feature_flags_json IS DISTINCT FROM OLD.feature_flags_json
       OR NEW.region_overrides_json IS DISTINCT FROM OLD.region_overrides_json THEN
      RAISE EXCEPTION 'Immutable pricing snapshot (%): prices/features cannot be edited after publish.', OLD.version_id;
    END IF;
  END IF;
  RETURN COALESCE(NEW, OLD);
END;
$$;

DROP TRIGGER IF EXISTS trg_protect_published_pricing_version ON pricing_plan_versions;
CREATE TRIGGER trg_protect_published_pricing_version
  BEFORE UPDATE OR DELETE ON pricing_plan_versions
  FOR EACH ROW EXECUTE FUNCTION fn_protect_published_pricing_version();

-- 2. Coupons & Promotional Discounts
CREATE TABLE IF NOT EXISTS pricing_coupons (
  code                TEXT PRIMARY KEY,
  label               TEXT NOT NULL,
  discount_type       TEXT NOT NULL CHECK (discount_type IN ('percent', 'fixed')),
  discount_value      NUMERIC(14, 2) NOT NULL CHECK (discount_value > 0),
  currency            TEXT NOT NULL CHECK (currency IN ('MMK', 'USD', 'THB', 'SGD')),
  eligible_tiers      TEXT[] NOT NULL DEFAULT ARRAY['basic', 'pro', 'enterprise'],
  max_redemptions     INTEGER NOT NULL CHECK (max_redemptions >= 1),
  used_count          INTEGER NOT NULL DEFAULT 0 CHECK (used_count >= 0 AND used_count <= max_redemptions),
  expires_at          TIMESTAMPTZ NOT NULL,
  active              BOOLEAN NOT NULL DEFAULT TRUE,
  created_by          TEXT NOT NULL,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_coupons_active_expiry
  ON pricing_coupons (expires_at) WHERE active = TRUE;

-- 3. Custom Enterprise Negotiated Contracts (Per-Tenant Override)
CREATE TABLE IF NOT EXISTS tenant_negotiated_prices (
  id                  BIGSERIAL PRIMARY KEY,
  tenant_id           TEXT NOT NULL,
  tier                TEXT NOT NULL CHECK (tier IN ('free', 'basic', 'pro', 'enterprise')),
  currency            TEXT NOT NULL CHECK (currency IN ('MMK', 'USD', 'THB', 'SGD')),
  monthly_fee         NUMERIC(14, 2) NOT NULL CHECK (monthly_fee >= 0),
  annual_fee          NUMERIC(14, 2) NOT NULL CHECK (annual_fee >= 0),
  commission_bps      INTEGER NOT NULL CHECK (commission_bps BETWEEN 0 AND 2500),
  flat_tx_fee         NUMERIC(10, 2) NOT NULL DEFAULT 0 CHECK (flat_tx_fee >= 0),
  contract_ref        TEXT NOT NULL UNIQUE,
  valid_from          TIMESTAMPTZ NOT NULL,
  valid_until         TIMESTAMPTZ NOT NULL CHECK (valid_until > valid_from),
  approved_by         TEXT NOT NULL,
  notes               TEXT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_negotiated_tenant_window
  ON tenant_negotiated_prices (tenant_id, valid_from, valid_until);

-- 4. Frozen Subscription Price Snapshots (Protects Existing Contracts)
CREATE TABLE IF NOT EXISTS subscription_price_snapshots (
  snapshot_id              TEXT PRIMARY KEY,
  tenant_id                TEXT NOT NULL,
  tier                     TEXT NOT NULL CHECK (tier IN ('free', 'basic', 'pro', 'enterprise')),
  version_id               TEXT NOT NULL REFERENCES pricing_plan_versions(version_id),
  version_number           INTEGER NOT NULL,
  currency                 TEXT NOT NULL CHECK (currency IN ('MMK', 'USD', 'THB', 'SGD')),
  billing_cycle            TEXT NOT NULL CHECK (billing_cycle IN ('monthly', 'annual')),
  locked_fee               NUMERIC(14, 2) NOT NULL CHECK (locked_fee >= 0),
  locked_commission_bps    INTEGER NOT NULL CHECK (locked_commission_bps BETWEEN 0 AND 2500),
  locked_flat_tx_fee       NUMERIC(10, 2) NOT NULL DEFAULT 0 CHECK (locked_flat_tx_fee >= 0),
  price_change_policy      TEXT NOT NULL,
  negotiated_contract_ref  TEXT,
  grandfathered            BOOLEAN NOT NULL DEFAULT FALSE,
  locked_at                TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  renewal_at               TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sps_tenant_locked
  ON subscription_price_snapshots (tenant_id, locked_at DESC);

-- 5. Price Change Notifications, Approvals & Tenant Acceptance Log
CREATE TABLE IF NOT EXISTS price_change_notices (
  notice_id         TEXT PRIMARY KEY,
  version_id        TEXT NOT NULL REFERENCES pricing_plan_versions(version_id),
  tenant_id         TEXT NOT NULL,
  current_fee       NUMERIC(14, 2) NOT NULL,
  new_fee           NUMERIC(14, 2) NOT NULL,
  currency          TEXT NOT NULL CHECK (currency IN ('MMK', 'USD', 'THB', 'SGD')),
  delta_amount      NUMERIC(14, 2) NOT NULL,
  policy            TEXT NOT NULL,
  effective_at      TIMESTAMPTZ NOT NULL,
  status            TEXT NOT NULL CHECK (status IN (
                      'pending_approval', 'notified', 'accepted', 'grandfathered', 'declined'
                    )),
  notified_at       TIMESTAMPTZ,
  accepted_at       TIMESTAMPTZ,
  accepted_by       TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (version_id, tenant_id)
);

CREATE INDEX IF NOT EXISTS idx_pcn_tenant_status
  ON price_change_notices (tenant_id, status, effective_at);

-- 6. Append-Only Pricing Audit Log
CREATE TABLE IF NOT EXISTS pricing_audit_logs (
  id              TEXT PRIMARY KEY,
  action          TEXT NOT NULL,
  actor           TEXT NOT NULL,
  version_id      TEXT,
  summary         TEXT NOT NULL,
  payload_json    JSONB,
  occurred_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE OR REPLACE FUNCTION fn_deny_mutation()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Table % is strictly append-only; use compensating/reversal entries instead.', TG_TABLE_NAME;
END;
$$;

DROP TRIGGER IF EXISTS trg_pricing_audit_immutable ON pricing_audit_logs;
CREATE TRIGGER trg_pricing_audit_immutable
  BEFORE UPDATE OR DELETE ON pricing_audit_logs
  FOR EACH ROW EXECUTE FUNCTION fn_deny_mutation();

-- 7. Immutable Double-Entry SaaS Ledger (Header + Lines + Deferred Balance Check)
CREATE TABLE IF NOT EXISTS saas_ledger_entries (
  entry_id              TEXT PRIMARY KEY,
  event_type            TEXT NOT NULL CHECK (event_type IN (
                          'SUBSCRIPTION_INVOICE', 'SUBSCRIPTION_PAYMENT', 'PRORATION_CREDIT',
                          'COMMISSION_ACCRUAL', 'MERCHANT_SETTLEMENT', 'INVOICE_REFUND', 'CREDIT_NOTE'
                        )),
  tenant_id             TEXT NOT NULL,
  reference_id          TEXT NOT NULL,
  currency              TEXT NOT NULL CHECK (currency IN ('MMK', 'USD', 'THB', 'SGD')),
  idempotency_key       TEXT NOT NULL UNIQUE,
  reversal_of_entry_id  TEXT REFERENCES saas_ledger_entries(entry_id),
  posted_at             TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_sle_tenant_posted
  ON saas_ledger_entries (tenant_id, posted_at DESC);

CREATE TABLE IF NOT EXISTS saas_ledger_lines (
  line_id        BIGSERIAL PRIMARY KEY,
  tenant_id      TEXT NOT NULL,
  entry_id       TEXT NOT NULL REFERENCES saas_ledger_entries(entry_id),
  account_code   TEXT NOT NULL,
  account_name   TEXT NOT NULL,
  debit          NUMERIC(14, 2) NOT NULL DEFAULT 0 CHECK (debit >= 0),
  credit         NUMERIC(14, 2) NOT NULL DEFAULT 0 CHECK (credit >= 0),
  memo           TEXT NOT NULL,
  CHECK ((debit > 0 AND credit = 0) OR (credit > 0 AND debit = 0))
);

CREATE INDEX IF NOT EXISTS idx_sll_tenant_entry ON saas_ledger_lines (tenant_id, entry_id);
CREATE INDEX IF NOT EXISTS idx_sll_entry ON saas_ledger_lines (entry_id);
CREATE INDEX IF NOT EXISTS idx_sll_account ON saas_ledger_lines (account_code);

DROP TRIGGER IF EXISTS trg_sle_immutable ON saas_ledger_entries;
CREATE TRIGGER trg_sle_immutable
  BEFORE UPDATE OR DELETE ON saas_ledger_entries
  FOR EACH ROW EXECUTE FUNCTION fn_deny_mutation();

DROP TRIGGER IF EXISTS trg_sll_immutable ON saas_ledger_lines;
CREATE TRIGGER trg_sll_immutable
  BEFORE UPDATE OR DELETE ON saas_ledger_lines
  FOR EACH ROW EXECUTE FUNCTION fn_deny_mutation();

CREATE OR REPLACE FUNCTION fn_assert_saas_ledger_balanced()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE
  v_debits  NUMERIC(14, 2);
  v_credits NUMERIC(14, 2);
  v_count   INTEGER;
BEGIN
  SELECT COALESCE(SUM(debit), 0), COALESCE(SUM(credit), 0), COUNT(*)
    INTO v_debits, v_credits, v_count
    FROM saas_ledger_lines
   WHERE entry_id = NEW.entry_id;

  IF v_count < 2 OR v_debits <= 0 OR v_debits <> v_credits THEN
    RAISE EXCEPTION 'Unbalanced SaaS ledger entry %: lines=%, debits=%, credits=%',
      NEW.entry_id, v_count, v_debits, v_credits;
  END IF;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_assert_saas_ledger_balanced ON saas_ledger_lines;
CREATE CONSTRAINT TRIGGER trg_assert_saas_ledger_balanced
  AFTER INSERT ON saas_ledger_lines
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION fn_assert_saas_ledger_balanced();

-- 8. Immutable Credit Notes (Never mutate issued invoices)
CREATE TABLE IF NOT EXISTS credit_notes (
  credit_note_no        TEXT PRIMARY KEY,
  original_invoice_no   TEXT NOT NULL,
  tenant_id             TEXT NOT NULL,
  amount                NUMERIC(14, 2) NOT NULL CHECK (amount > 0),
  currency              TEXT NOT NULL CHECK (currency IN ('MMK', 'USD', 'THB', 'SGD')),
  reason                TEXT NOT NULL,
  journal_entry_id      TEXT NOT NULL UNIQUE REFERENCES saas_ledger_entries(entry_id),
  issued_by             TEXT NOT NULL,
  issued_at             TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_cn_tenant_issued
  ON credit_notes (tenant_id, issued_at DESC);

DROP TRIGGER IF EXISTS trg_credit_notes_immutable ON credit_notes;
CREATE TRIGGER trg_credit_notes_immutable
  BEFORE UPDATE OR DELETE ON credit_notes
  FOR EACH ROW EXECUTE FUNCTION fn_deny_mutation();

-- 9. Strict Row-Level Security (Tenant isolation + Platform Admin bypass via JWT role)
ALTER TABLE pricing_plan_versions         ENABLE ROW LEVEL SECURITY;
ALTER TABLE pricing_plan_versions         FORCE  ROW LEVEL SECURITY;
ALTER TABLE pricing_coupons               ENABLE ROW LEVEL SECURITY;
ALTER TABLE pricing_coupons               FORCE  ROW LEVEL SECURITY;
ALTER TABLE tenant_negotiated_prices      ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant_negotiated_prices      FORCE  ROW LEVEL SECURITY;
ALTER TABLE subscription_price_snapshots  ENABLE ROW LEVEL SECURITY;
ALTER TABLE subscription_price_snapshots  FORCE  ROW LEVEL SECURITY;
ALTER TABLE price_change_notices          ENABLE ROW LEVEL SECURITY;
ALTER TABLE price_change_notices          FORCE  ROW LEVEL SECURITY;
ALTER TABLE pricing_audit_logs            ENABLE ROW LEVEL SECURITY;
ALTER TABLE pricing_audit_logs            FORCE  ROW LEVEL SECURITY;
ALTER TABLE saas_ledger_entries           ENABLE ROW LEVEL SECURITY;
ALTER TABLE saas_ledger_entries           FORCE  ROW LEVEL SECURITY;
ALTER TABLE saas_ledger_lines             ENABLE ROW LEVEL SECURITY;
ALTER TABLE saas_ledger_lines             FORCE  ROW LEVEL SECURITY;
ALTER TABLE credit_notes                  ENABLE ROW LEVEL SECURITY;
ALTER TABLE credit_notes                  FORCE  ROW LEVEL SECURITY;

-- Public catalog read only for published versions; writes restricted to platform_admin
CREATE POLICY ppv_read ON pricing_plan_versions FOR SELECT
  USING (status = 'published' OR current_setting('app.role', true) = 'platform_admin');
CREATE POLICY ppv_admin_write ON pricing_plan_versions FOR ALL
  USING (current_setting('app.role', true) = 'platform_admin')
  WITH CHECK (current_setting('app.role', true) = 'platform_admin');

CREATE POLICY coupons_admin ON pricing_coupons FOR ALL
  USING (current_setting('app.role', true) = 'platform_admin')
  WITH CHECK (current_setting('app.role', true) = 'platform_admin');

CREATE POLICY audit_admin_read ON pricing_audit_logs FOR SELECT
  USING (current_setting('app.role', true) = 'platform_admin');
CREATE POLICY audit_admin_insert ON pricing_audit_logs FOR INSERT
  WITH CHECK (current_setting('app.role', true) = 'platform_admin');

-- Tenant-scoped reads (never trust client-supplied tenant_id; set app.tenant_id from verified JWT)
CREATE POLICY negotiated_tenant_select ON tenant_negotiated_prices FOR SELECT
  USING (tenant_id = current_setting('app.tenant_id', true) OR current_setting('app.role', true) = 'platform_admin');
CREATE POLICY negotiated_admin_write ON tenant_negotiated_prices FOR ALL
  USING (current_setting('app.role', true) = 'platform_admin')
  WITH CHECK (current_setting('app.role', true) = 'platform_admin');

CREATE POLICY sps_tenant_select ON subscription_price_snapshots FOR SELECT
  USING (tenant_id = current_setting('app.tenant_id', true) OR current_setting('app.role', true) = 'platform_admin');
CREATE POLICY sps_admin_write ON subscription_price_snapshots FOR ALL
  USING (current_setting('app.role', true) = 'platform_admin')
  WITH CHECK (current_setting('app.role', true) = 'platform_admin');

CREATE POLICY pcn_tenant_select ON price_change_notices FOR SELECT
  USING (tenant_id = current_setting('app.tenant_id', true) OR current_setting('app.role', true) = 'platform_admin');
CREATE POLICY pcn_tenant_accept ON price_change_notices FOR UPDATE
  USING (tenant_id = current_setting('app.tenant_id', true) AND status = 'notified')
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true) AND status IN ('accepted', 'declined'));
CREATE POLICY pcn_admin_write ON price_change_notices FOR ALL
  USING (current_setting('app.role', true) = 'platform_admin')
  WITH CHECK (current_setting('app.role', true) = 'platform_admin');

CREATE POLICY sle_tenant_select ON saas_ledger_entries FOR SELECT
  USING (tenant_id = current_setting('app.tenant_id', true) OR current_setting('app.role', true) = 'platform_admin');
CREATE POLICY sle_admin_insert ON saas_ledger_entries FOR INSERT
  WITH CHECK (current_setting('app.role', true) = 'platform_admin');

CREATE POLICY sll_tenant_select ON saas_ledger_lines FOR SELECT
  USING (tenant_id = current_setting('app.tenant_id', true) OR current_setting('app.role', true) = 'platform_admin');
CREATE POLICY sll_admin_insert ON saas_ledger_lines FOR INSERT
  WITH CHECK (current_setting('app.role', true) = 'platform_admin');

CREATE POLICY cn_tenant_select ON credit_notes FOR SELECT
  USING (tenant_id = current_setting('app.tenant_id', true) OR current_setting('app.role', true) = 'platform_admin');
CREATE POLICY cn_admin_insert ON credit_notes FOR INSERT
  WITH CHECK (current_setting('app.role', true) = 'platform_admin');

COMMIT;
