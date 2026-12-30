-- =============================================================================
-- Migration 003: Vendor-Neutral Purchase Order (PO) & Maker-Checker Schema
-- Platform-agnostic PostgreSQL-compatible SQL (zero vendor lock-in).
--
-- Key Architectural Invariants:
--   1. Strict Tenant Isolation: Every table carries tenant_id + FORCE RLS.
--   2. Maker-Checker Separation of Duties:
--      maker_id <> checker_id UNLESS admin_override = TRUE with override_reason.
--   3. Strict No-Stock-On-Create Guard:
--      stock_movements has trigger/CHECK rejecting PO references whose status
--      is draft, pending_checker, rejected, or cancelled.
--   4. Variance Reason Enforcement:
--      variance_reason <> 'none' REQUIRED whenever received_qty <> ordered_qty
--      OR is_extra_item = TRUE.
--   5. Idempotent Atomic Posting:
--      UNIQUE (tenant_id, idempotency_key) prevents double-posting on retries.
--   6. Immutable Audit & Movement Ledgers:
--      Triggers reject UPDATE/DELETE on po_audit_logs and stock_movements.
-- =============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- -----------------------------------------------------------------------------
-- 1. purchase_orders (Header + Maker-Checker Approval & Receive Metadata)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS purchase_orders (
  id                       TEXT PRIMARY KEY,
  tenant_id                TEXT NOT NULL,
  po_number                TEXT NOT NULL,
  grn_number               TEXT,
  supplier_id              TEXT NOT NULL,
  supplier_name            TEXT NOT NULL,
  warehouse_id             TEXT NOT NULL,
  warehouse_name           TEXT,
  status                   TEXT NOT NULL DEFAULT 'draft' CHECK (
                             status IN (
                               'draft',
                               'pending_checker',
                               'approved',
                               'rejected',
                               'pending_receive_check',
                               'partially_received',
                               'completed',
                               'completed_variance',
                               'cancelled'
                             )
                           ),
  cost_policy              TEXT NOT NULL DEFAULT 'wac' CHECK (cost_policy IN ('last_cost', 'wac')),
  source_type              TEXT NOT NULL DEFAULT 'manual' CHECK (source_type IN ('manual', 'bulk_import')),
  import_file_name         TEXT,
  expected_date            DATE,
  supplier_invoice_no      TEXT,
  due_date                 DATE,
  note                     TEXT,
  currency                 TEXT NOT NULL DEFAULT 'MMK',
  ordered_total            NUMERIC(18, 2) NOT NULL DEFAULT 0 CHECK (ordered_total >= 0),
  received_total           NUMERIC(18, 2) NOT NULL DEFAULT 0 CHECK (received_total >= 0),
  paid_amount              NUMERIC(18, 2) NOT NULL DEFAULT 0 CHECK (paid_amount >= 0),
  paid_method              TEXT CHECK (
                             paid_method IS NULL OR paid_method IN (
                               'cash', 'bank', 'kbzpay', 'wavepay', 'ayapay', 'cbpay', 'credit_note'
                             )
                           ),
  funding_source           TEXT CHECK (funding_source IS NULL OR funding_source IN ('DRAWER', 'SAFE', 'BANK')),
  -- Maker-Checker: Order Approval
  maker_id                 TEXT NOT NULL,
  maker_name               TEXT NOT NULL,
  maker_email              TEXT,
  maker_role               TEXT,
  checker_id               TEXT,
  checker_name             TEXT,
  checker_email            TEXT,
  checker_role             TEXT,
  checked_at               TIMESTAMPTZ,
  checker_comment          TEXT,
  admin_override           BOOLEAN NOT NULL DEFAULT FALSE,
  override_reason          TEXT,
  -- Maker-Checker: Receipt Verification
  receive_maker_id         TEXT,
  receive_maker_name       TEXT,
  receive_checker_id       TEXT,
  receive_checker_name     TEXT,
  receive_checked_at       TIMESTAMPTZ,
  receive_admin_override   BOOLEAN NOT NULL DEFAULT FALSE,
  receive_override_reason  TEXT,
  -- Concurrency, Variance & Idempotency Guards
  revision                 INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  version                  INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  has_variance             BOOLEAN NOT NULL DEFAULT FALSE,
  idempotency_key          TEXT,
  posted_purchase_id       TEXT,
  posted_at                TIMESTAMPTZ,
  cancel_reason            TEXT,
  created_at               TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at               TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  CONSTRAINT uq_po_number_per_tenant UNIQUE (tenant_id, po_number),
  CONSTRAINT uq_po_idempotency_per_tenant UNIQUE (tenant_id, idempotency_key),
  -- Enforce Separation of Duties on PO Approval
  CONSTRAINT chk_po_order_sod CHECK (
    checker_id IS NULL
    OR checker_id <> maker_id
    OR (admin_override = TRUE AND length(trim(COALESCE(override_reason, ''))) >= 5)
  ),
  -- Enforce Separation of Duties on Receipt Verification
  CONSTRAINT chk_po_receive_sod CHECK (
    receive_checker_id IS NULL
    OR receive_maker_id IS NULL
    OR receive_checker_id <> receive_maker_id
    OR (receive_admin_override = TRUE AND length(trim(COALESCE(receive_override_reason, ''))) >= 5)
  ),
  -- Cannot mark posted_at on unapproved / pre-staged statuses
  CONSTRAINT chk_po_no_post_before_receive CHECK (
    posted_at IS NULL
    OR status IN ('partially_received', 'completed', 'completed_variance')
  )
);

CREATE INDEX IF NOT EXISTS idx_po_tenant_status_created
  ON purchase_orders (tenant_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_po_tenant_supplier_created
  ON purchase_orders (tenant_id, supplier_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_po_tenant_warehouse_status
  ON purchase_orders (tenant_id, warehouse_id, status);

-- -----------------------------------------------------------------------------
-- 2. purchase_order_items (Pre-staged Receipt Defaults & Variance Tracking)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS purchase_order_items (
  id                       TEXT PRIMARY KEY,
  tenant_id                TEXT NOT NULL,
  po_id                    TEXT NOT NULL REFERENCES purchase_orders(id) ON DELETE CASCADE,
  product_id               TEXT,
  sku                      TEXT NOT NULL,
  barcode                  TEXT,
  product_name             TEXT NOT NULL,
  unit                     TEXT NOT NULL DEFAULT 'pcs',
  is_new_product           BOOLEAN NOT NULL DEFAULT FALSE,
  is_extra_item            BOOLEAN NOT NULL DEFAULT FALSE,
  ordered_qty              NUMERIC(14, 3) NOT NULL DEFAULT 0 CHECK (ordered_qty >= 0),
  unit_cost_ordered        NUMERIC(18, 2) NOT NULL DEFAULT 0 CHECK (unit_cost_ordered >= 0),
  -- Pre-staged receipt defaults match ordered values on import/create
  received_qty             NUMERIC(14, 3) NOT NULL DEFAULT 0 CHECK (received_qty >= 0),
  bonus_qty                NUMERIC(14, 3) NOT NULL DEFAULT 0 CHECK (bonus_qty >= 0),
  unit_cost_received       NUMERIC(18, 2) NOT NULL DEFAULT 0 CHECK (unit_cost_received >= 0),
  variance_reason          TEXT NOT NULL DEFAULT 'none' CHECK (
                             variance_reason IN (
                               'none',
                               'short_delivery',
                               'over_delivery',
                               'damaged',
                               'bonus_foc',
                               'wrong_item',
                               'price_change',
                               'extra_item',
                               'other'
                             )
                           ),
  variance_note            TEXT,
  batch_no                 TEXT,
  expiry_date              DATE,
  previous_stock           NUMERIC(14, 3),
  previous_cost            NUMERIC(18, 2),
  applied_unit_cost        NUMERIC(18, 2),
  created_at               TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at               TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  -- Require explicit variance reason when received_qty != ordered_qty OR is_extra_item = TRUE
  CONSTRAINT chk_po_item_variance_reason CHECK (
    (received_qty = ordered_qty AND is_extra_item = FALSE)
    OR variance_reason <> 'none'
  ),
  CONSTRAINT chk_po_item_other_note CHECK (
    variance_reason <> 'other' OR length(trim(COALESCE(variance_note, ''))) > 0
  )
);

CREATE INDEX IF NOT EXISTS idx_po_items_tenant_po
  ON purchase_order_items (tenant_id, po_id);
CREATE INDEX IF NOT EXISTS idx_po_items_tenant_barcode
  ON purchase_order_items (tenant_id, barcode) WHERE barcode IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_po_items_tenant_sku
  ON purchase_order_items (tenant_id, sku);

-- -----------------------------------------------------------------------------
-- 3. po_audit_logs (Append-Only Immutable Governance Trail)
--    Consider monthly RANGE partitioning on created_at for high-volume tenants.
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS po_audit_logs (
  id                       TEXT PRIMARY KEY,
  tenant_id                TEXT NOT NULL,
  po_id                    TEXT NOT NULL REFERENCES purchase_orders(id) ON DELETE RESTRICT,
  po_number                TEXT NOT NULL,
  action                   TEXT NOT NULL CHECK (
                             action IN (
                               'CREATED',
                               'IMPORTED_DRAFT',
                               'UPDATED_DRAFT',
                               'SUBMITTED_FOR_CHECK',
                               'RETURNED_TO_DRAFT',
                               'APPROVED',
                               'REJECTED',
                               'ADMIN_OVERRIDE_APPROVED',
                               'SUBMITTED_FOR_RECEIVE_CHECK',
                               'RECEIPT_POSTED',
                               'RECEIPT_POSTED_PARTIAL',
                               'RECEIPT_POSTED_VARIANCE',
                               'CANCELLED'
                             )
                           ),
  from_status              TEXT,
  to_status                TEXT NOT NULL,
  actor_id                 TEXT NOT NULL,
  actor_name               TEXT NOT NULL,
  actor_email              TEXT,
  actor_role               TEXT,
  admin_override           BOOLEAN NOT NULL DEFAULT FALSE,
  comment                  TEXT,
  meta_json                JSONB,
  created_at               TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_po_audit_tenant_po_created
  ON po_audit_logs (tenant_id, po_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_po_audit_tenant_created
  ON po_audit_logs (tenant_id, created_at DESC);

-- -----------------------------------------------------------------------------
-- 4. stock_movements (Append-Only Ledger with Strict No-Stock-On-Create Guard)
--    High-growth table: partition by RANGE (created_at) yearly/monthly in prod.
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS stock_movements (
  id                       TEXT PRIMARY KEY,
  tenant_id                TEXT NOT NULL,
  product_id               TEXT NOT NULL,
  product_name             TEXT NOT NULL,
  warehouse_id             TEXT NOT NULL,
  movement_type            TEXT NOT NULL CHECK (
                             movement_type IN (
                               'sale',
                               'purchase',
                               'adjustment_in',
                               'adjustment_out',
                               'refund',
                               'void_restock',
                               'opening'
                             )
                           ),
  qty_change               NUMERIC(14, 3) NOT NULL CHECK (qty_change <> 0),
  unit_cost                NUMERIC(18, 2) NOT NULL CHECK (unit_cost >= 0),
  balance_after            NUMERIC(14, 3),
  po_id                    TEXT REFERENCES purchase_orders(id) ON DELETE RESTRICT,
  ref_no                   TEXT,
  note                     TEXT,
  actor_email              TEXT,
  actor_name               TEXT,
  idempotency_key          TEXT NOT NULL,
  created_at               TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  CONSTRAINT uq_stock_movement_idempotency UNIQUE (tenant_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_stock_movements_tenant_product_created
  ON stock_movements (tenant_id, product_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_stock_movements_tenant_created
  ON stock_movements (tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_stock_movements_tenant_po
  ON stock_movements (tenant_id, po_id) WHERE po_id IS NOT NULL;

-- -----------------------------------------------------------------------------
-- 5. Database-Level Safety Triggers
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION fn_prevent_mutation_immutable_ledger()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'Table % is append-only and immutable.', TG_TABLE_NAME;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_po_audit_immutable ON po_audit_logs;
CREATE TRIGGER trg_po_audit_immutable
  BEFORE UPDATE OR DELETE ON po_audit_logs
  FOR EACH ROW EXECUTE FUNCTION fn_prevent_mutation_immutable_ledger();

DROP TRIGGER IF EXISTS trg_stock_movements_immutable ON stock_movements;
CREATE TRIGGER trg_stock_movements_immutable
  BEFORE UPDATE OR DELETE ON stock_movements
  FOR EACH ROW EXECUTE FUNCTION fn_prevent_mutation_immutable_ledger();

-- Strict No-Stock-On-Create Guard enforced in the database itself:
CREATE OR REPLACE FUNCTION fn_guard_stock_movement_po_status()
RETURNS TRIGGER AS $$
DECLARE
  v_status TEXT;
BEGIN
  IF NEW.po_id IS NOT NULL THEN
    SELECT status INTO v_status
      FROM purchase_orders
     WHERE id = NEW.po_id AND tenant_id = NEW.tenant_id;

    IF v_status IS NULL THEN
      RAISE EXCEPTION 'Referenced Purchase Order % not found for tenant %.', NEW.po_id, NEW.tenant_id;
    END IF;

    IF v_status IN ('draft', 'pending_checker', 'rejected', 'cancelled') THEN
      RAISE EXCEPTION 'No-Stock-On-Create Guard: Cannot write stock_movements for PO % in status %.', NEW.po_id, v_status;
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_guard_stock_movement_po_status ON stock_movements;
CREATE TRIGGER trg_guard_stock_movement_po_status
  BEFORE INSERT ON stock_movements
  FOR EACH ROW EXECUTE FUNCTION fn_guard_stock_movement_po_status();

-- -----------------------------------------------------------------------------
-- 6. Multi-Tenant Row-Level Security (RLS)
-- -----------------------------------------------------------------------------
ALTER TABLE purchase_orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE purchase_orders FORCE ROW LEVEL SECURITY;
CREATE POLICY po_tenant_isolation ON purchase_orders
  USING (tenant_id = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true));

ALTER TABLE purchase_order_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE purchase_order_items FORCE ROW LEVEL SECURITY;
CREATE POLICY po_items_tenant_isolation ON purchase_order_items
  USING (tenant_id = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true));

ALTER TABLE po_audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE po_audit_logs FORCE ROW LEVEL SECURITY;
CREATE POLICY po_audit_tenant_isolation ON po_audit_logs
  USING (tenant_id = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true));

ALTER TABLE stock_movements ENABLE ROW LEVEL SECURITY;
ALTER TABLE stock_movements FORCE ROW LEVEL SECURITY;
CREATE POLICY stock_movements_tenant_isolation ON stock_movements
  USING (tenant_id = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true));

COMMIT;
