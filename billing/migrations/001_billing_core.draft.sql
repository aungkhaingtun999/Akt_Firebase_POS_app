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
  status text NOT NULL CHECK (status IN ('draft','impact_reviewed','approved','scheduled','published','archived')),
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
  status text NOT NULL CHECK (status IN ('trialing','active','past_due','suspended','cancelled','churned')),
  billing_cycle text NOT NULL CHECK (billing_cycle IN ('monthly','annual')),
  currency char(3) NOT NULL DEFAULT 'MMK',
  started_at timestamptz NOT NULL DEFAULT now(),
  current_period_start timestamptz NOT NULL,
  current_period_end timestamptz NOT NULL,
  cancel_at_period_end boolean NOT NULL DEFAULT false,
  grace_started_at timestamptz,
  grace_ends_at timestamptz,
  cancellation_requested_at timestamptz,
  cancellation_effective_at timestamptz,
  cancellation_reason text,
  churned_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (current_period_end > current_period_start),
  CHECK ((grace_started_at IS NULL AND grace_ends_at IS NULL) OR
         (grace_started_at IS NOT NULL AND grace_ends_at IS NOT NULL AND grace_ends_at >= grace_started_at)),
  CHECK ((status = 'churned' AND churned_at IS NOT NULL AND cancellation_effective_at IS NOT NULL)
      OR (status <> 'churned' AND churned_at IS NULL)),
  CHECK (cancellation_effective_at IS NULL OR cancellation_effective_at >= started_at)
);
CREATE INDEX IF NOT EXISTS tenant_subscriptions_tenant_status_idx
  ON billing.tenant_subscriptions(tenant_id, status);

CREATE TABLE IF NOT EXISTS billing.subscription_lifecycle_events (
  lifecycle_event_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  subscription_id uuid NOT NULL REFERENCES billing.tenant_subscriptions(subscription_id),
  tenant_id text NOT NULL,
  event_type text NOT NULL CHECK (event_type IN (
    'trial_started','activated','past_due','grace_started','grace_ended',
    'suspended','cancellation_scheduled','cancelled','churned','reactivated'
  )),
  from_status text,
  to_status text NOT NULL CHECK (to_status IN ('trialing','active','past_due','suspended','cancelled','churned')),
  occurred_at timestamptz NOT NULL DEFAULT now(),
  effective_at timestamptz NOT NULL,
  reason text,
  policy_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,
  source_event_id text NOT NULL,
  actor_uid text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(subscription_id, source_event_id)
);
CREATE INDEX IF NOT EXISTS subscription_lifecycle_tenant_time_idx
  ON billing.subscription_lifecycle_events(tenant_id, effective_at DESC);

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
  status text NOT NULL CHECK (status IN ('draft','issued','partially_paid','paid','void','overdue','uncollectible')),
  write_off_reason text,
  written_off_at timestamptz,
  written_off_by text,
  period_start timestamptz,
  period_end timestamptz,
  due_at timestamptz,
  issued_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (amount_paid_minor <= total_minor),
  CHECK ((status = 'uncollectible' AND NULLIF(btrim(write_off_reason), '') IS NOT NULL
          AND written_off_at IS NOT NULL AND NULLIF(btrim(written_off_by), '') IS NOT NULL)
      OR (status <> 'uncollectible' AND write_off_reason IS NULL
          AND written_off_at IS NULL AND written_off_by IS NULL))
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

-- Provider payments are independent of invoices. One captured payment may
-- fund multiple invoice allocations; refunds remain linked to this payment.
CREATE TABLE IF NOT EXISTS billing.payments (
  payment_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id text NOT NULL,
  provider text NOT NULL,
  provider_payment_id text,
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  currency char(3) NOT NULL DEFAULT 'MMK',
  status text NOT NULL CHECK (status IN ('pending','succeeded','failed')),
  idempotency_key text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  settled_at timestamptz,
  UNIQUE(provider, provider_payment_id)
);

CREATE TABLE IF NOT EXISTS billing.payment_allocations (
  allocation_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  payment_id uuid NOT NULL REFERENCES billing.payments(payment_id),
  invoice_id uuid NOT NULL REFERENCES billing.invoices(invoice_id),
  tenant_id text NOT NULL,
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  currency char(3) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(payment_id, invoice_id)
);
CREATE INDEX IF NOT EXISTS payment_allocations_invoice_idx
  ON billing.payment_allocations(invoice_id);

CREATE TABLE IF NOT EXISTS billing.payment_refunds (
  refund_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  payment_id uuid NOT NULL REFERENCES billing.payments(payment_id),
  tenant_id text NOT NULL,
  provider text NOT NULL,
  provider_refund_id text,
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  currency char(3) NOT NULL,
  status text NOT NULL CHECK (status IN ('pending','succeeded','failed')),
  reason text,
  idempotency_key text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  settled_at timestamptz,
  UNIQUE(provider, provider_refund_id)
);

CREATE TABLE IF NOT EXISTS billing.payment_refund_allocations (
  refund_allocation_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  refund_id uuid NOT NULL REFERENCES billing.payment_refunds(refund_id),
  allocation_id uuid NOT NULL REFERENCES billing.payment_allocations(allocation_id),
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(refund_id, allocation_id)
);

CREATE TABLE IF NOT EXISTS billing.credit_notes (
  credit_note_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  credit_note_number text NOT NULL UNIQUE,
  invoice_id uuid NOT NULL REFERENCES billing.invoices(invoice_id),
  tenant_id text NOT NULL,
  currency char(3) NOT NULL,
  subtotal_minor bigint NOT NULL CHECK (subtotal_minor >= 0),
  tax_minor bigint NOT NULL DEFAULT 0 CHECK (tax_minor >= 0),
  total_minor bigint NOT NULL CHECK (total_minor >= 0),
  status text NOT NULL CHECK (status IN ('draft','issued','void')),
  reason text NOT NULL,
  source_refund_id uuid REFERENCES billing.payment_refunds(refund_id),
  idempotency_key text NOT NULL UNIQUE,
  issued_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (total_minor = subtotal_minor + tax_minor),
  CHECK ((status = 'issued' AND issued_at IS NOT NULL) OR
         (status <> 'issued' AND issued_at IS NULL))
);
CREATE INDEX IF NOT EXISTS credit_notes_invoice_idx
  ON billing.credit_notes(invoice_id, status);

CREATE TABLE IF NOT EXISTS billing.credit_note_lines (
  credit_note_line_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  credit_note_id uuid NOT NULL REFERENCES billing.credit_notes(credit_note_id),
  line_type text NOT NULL CHECK (line_type IN ('subscription','usage','commission','adjustment','tax')),
  description text NOT NULL,
  quantity numeric(18,4) NOT NULL DEFAULT 1 CHECK (quantity >= 0),
  unit_amount_minor bigint NOT NULL CHECK (unit_amount_minor >= 0),
  line_total_minor bigint NOT NULL CHECK (line_total_minor >= 0),
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb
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
  PRIMARY KEY(settlement_id, commission_id),
  UNIQUE(commission_id)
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


-- Pricing lifecycle mirrors the Staging domain: draft -> impact_reviewed ->
-- approved -> scheduled -> published -> archived. Published versions are immutable.
CREATE OR REPLACE FUNCTION billing.guard_pricing_version_mutation()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'draft' THEN
      RAISE EXCEPTION 'Pricing versions must be created as draft';
    END IF;
    RETURN NEW;
  ELSIF TG_OP = 'DELETE' THEN
    IF OLD.status IN ('published', 'archived') THEN
      RAISE EXCEPTION 'Published pricing versions cannot be deleted';
    END IF;
    RETURN OLD;
  END IF;

  IF OLD.status IN ('published', 'archived') THEN
    IF OLD.status = 'published'
       AND NEW.status = 'archived'
       AND (to_jsonb(NEW) - 'status') = (to_jsonb(OLD) - 'status') THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'Published pricing versions are immutable';
  END IF;

  IF NOT (
    (OLD.status = 'draft' AND NEW.status IN ('draft', 'impact_reviewed')) OR
    (OLD.status = 'impact_reviewed' AND NEW.status IN ('impact_reviewed', 'approved')) OR
    (OLD.status = 'approved' AND NEW.status IN ('approved', 'scheduled', 'published')) OR
    (OLD.status = 'scheduled' AND NEW.status IN ('scheduled', 'published'))
  ) THEN
    RAISE EXCEPTION 'Invalid pricing version lifecycle transition: % -> %', OLD.status, NEW.status;
  END IF;
  IF NEW.status = 'published' AND NEW.published_at IS NULL THEN
    RAISE EXCEPTION 'Publishing requires published_at';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER pricing_versions_immutable
  BEFORE INSERT OR UPDATE OR DELETE ON billing.pricing_versions
  FOR EACH ROW EXECUTE FUNCTION billing.guard_pricing_version_mutation();

-- Issued invoices must reconcile exactly to their line items at transaction
-- commit: non-tax lines = subtotal, tax lines = tax, and total = subtotal+tax.
CREATE OR REPLACE FUNCTION billing.assert_invoice_reconciled(p_invoice_id uuid)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  inv record;
  lines_subtotal bigint;
  lines_tax bigint;
BEGIN
  SELECT status, subtotal_minor, tax_minor, total_minor
    INTO inv FROM billing.invoices WHERE invoice_id = p_invoice_id;
  IF NOT FOUND OR inv.status = 'draft' THEN RETURN; END IF;

  SELECT
    COALESCE(SUM(line_total_minor) FILTER (WHERE line_type <> 'tax'), 0),
    COALESCE(SUM(line_total_minor) FILTER (WHERE line_type = 'tax'), 0)
    INTO lines_subtotal, lines_tax
    FROM billing.invoice_lines WHERE invoice_id = p_invoice_id;

  IF inv.total_minor <> inv.subtotal_minor + inv.tax_minor
     OR lines_subtotal <> inv.subtotal_minor
     OR lines_tax <> inv.tax_minor THEN
    RAISE EXCEPTION 'Invoice % does not reconcile to its line items', p_invoice_id;
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION billing.check_invoice_reconciliation_trigger()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE target_invoice_id uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN
    PERFORM billing.assert_invoice_reconciled(OLD.invoice_id);
  ELSIF TG_OP = 'UPDATE' THEN
    PERFORM billing.assert_invoice_reconciled(OLD.invoice_id);
    IF NEW.invoice_id IS DISTINCT FROM OLD.invoice_id THEN
      PERFORM billing.assert_invoice_reconciled(NEW.invoice_id);
    END IF;
  ELSE
    PERFORM billing.assert_invoice_reconciled(NEW.invoice_id);
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER invoices_reconcile_at_commit
  AFTER INSERT OR UPDATE ON billing.invoices
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  EXECUTE FUNCTION billing.check_invoice_reconciliation_trigger();
CREATE CONSTRAINT TRIGGER invoice_lines_reconcile_at_commit
  AFTER INSERT OR UPDATE OR DELETE ON billing.invoice_lines
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  EXECUTE FUNCTION billing.check_invoice_reconciliation_trigger();

-- Approved/paid settlements must equal the sum of their reserved commission
-- items. A commission can belong to at most one settlement.
CREATE OR REPLACE FUNCTION billing.assert_settlement_reconciled(p_settlement_id uuid)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  settlement record;
  item_total bigint;
BEGIN
  SELECT amount_minor, status, approved_by, approved_at, paid_at
    INTO settlement
    FROM billing.commission_settlements
    WHERE settlement_id = p_settlement_id;
  IF NOT FOUND OR settlement.status NOT IN ('approved', 'paid') THEN RETURN; END IF;

  SELECT COALESCE(SUM(amount_minor), 0) INTO item_total
    FROM billing.settlement_items WHERE settlement_id = p_settlement_id;
  IF item_total <> settlement.amount_minor THEN
    RAISE EXCEPTION 'Settlement % does not reconcile to its items', p_settlement_id;
  END IF;
  IF settlement.status IN ('approved', 'paid')
     AND (settlement.approved_by IS NULL OR settlement.approved_at IS NULL) THEN
    RAISE EXCEPTION 'Approved settlement requires approver and approval timestamp';
  END IF;
  IF settlement.status = 'paid' AND settlement.paid_at IS NULL THEN
    RAISE EXCEPTION 'Paid settlement requires paid_at';
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION billing.check_settlement_reconciliation_trigger()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE target_settlement_id uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN
    PERFORM billing.assert_settlement_reconciled(OLD.settlement_id);
  ELSIF TG_OP = 'UPDATE' THEN
    PERFORM billing.assert_settlement_reconciled(OLD.settlement_id);
    IF NEW.settlement_id IS DISTINCT FROM OLD.settlement_id THEN
      PERFORM billing.assert_settlement_reconciled(NEW.settlement_id);
    END IF;
  ELSE
    PERFORM billing.assert_settlement_reconciled(NEW.settlement_id);
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER settlements_reconcile_at_commit
  AFTER INSERT OR UPDATE ON billing.commission_settlements
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  EXECUTE FUNCTION billing.check_settlement_reconciliation_trigger();
CREATE CONSTRAINT TRIGGER settlement_items_reconcile_at_commit
  AFTER INSERT OR UPDATE OR DELETE ON billing.settlement_items
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  EXECUTE FUNCTION billing.check_settlement_reconciliation_trigger();

CREATE OR REPLACE FUNCTION billing.guard_settlement_item_mutation()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE current_status text;
BEGIN
  IF TG_OP IN ('UPDATE', 'DELETE') THEN
    SELECT status INTO current_status
      FROM billing.commission_settlements
      WHERE settlement_id = OLD.settlement_id;
    IF current_status IN ('approved', 'paid') THEN
      RAISE EXCEPTION 'Approved or paid settlement items are immutable';
    END IF;
  END IF;

  IF TG_OP IN ('INSERT', 'UPDATE') THEN
    SELECT status INTO current_status
      FROM billing.commission_settlements
      WHERE settlement_id = NEW.settlement_id;
    IF current_status IN ('approved', 'paid') THEN
      RAISE EXCEPTION 'Cannot add or move items into an approved or paid settlement';
    END IF;
  END IF;

  IF TG_OP = 'DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
END;
$$;
CREATE TRIGGER settlement_items_immutable_after_approval
  BEFORE INSERT OR UPDATE OR DELETE ON billing.settlement_items
  FOR EACH ROW EXECUTE FUNCTION billing.guard_settlement_item_mutation();

-- Once approved, settlement financial/approval data is immutable. The only
-- permitted transition is approved -> paid, recording payout evidence.
CREATE OR REPLACE FUNCTION billing.guard_settlement_parent_mutation()
RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status IN ('approved', 'paid') THEN
      RAISE EXCEPTION 'Approved or paid settlement records cannot be deleted';
    END IF;
    RETURN OLD;
  END IF;

  IF OLD.status IN ('approved', 'paid') THEN
    IF OLD.status = 'approved'
       AND NEW.status = 'paid'
       AND NEW.paid_at IS NOT NULL
       AND NULLIF(btrim(NEW.external_reference), '') IS NOT NULL
       AND (to_jsonb(NEW) - ARRAY['status', 'paid_at', 'external_reference'])
           = (to_jsonb(OLD) - ARRAY['status', 'paid_at', 'external_reference']) THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'Approved or paid settlement records are immutable except approved -> paid with payout evidence';
  END IF;
  RETURN NEW;
END;
$fn$;
CREATE TRIGGER settlement_parent_immutable_after_approval
  BEFORE UPDATE OR DELETE ON billing.commission_settlements
  FOR EACH ROW EXECUTE FUNCTION billing.guard_settlement_parent_mutation();

-- Dedicated non-login role. Create a separate LOGIN role for Render and grant
-- membership to this role out-of-band; never use the Neon owner connection.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'billing_api_reader') THEN
    EXECUTE 'CREATE ROLE billing_api_reader NOLOGIN';
  END IF;
END;
$$;
ALTER ROLE billing_api_reader SET default_transaction_read_only = on;
GRANT USAGE ON SCHEMA billing TO billing_api_reader;
GRANT SELECT ON ALL TABLES IN SCHEMA billing TO billing_api_reader;
ALTER DEFAULT PRIVILEGES IN SCHEMA billing
  GRANT SELECT ON TABLES TO billing_api_reader;


-- Defense in depth: no browser/client role is granted access by this migration.
REVOKE ALL ON SCHEMA billing FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA billing FROM PUBLIC;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA billing FROM PUBLIC;

COMMIT;
