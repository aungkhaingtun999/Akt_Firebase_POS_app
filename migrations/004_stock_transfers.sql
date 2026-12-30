-- =============================================================================
-- Migration 004: Vendor-Neutral Warehouse / Branch Stock Transfers
-- Platform-agnostic PostgreSQL-compatible SQL (zero vendor lock-in).
--
-- Key Architectural Invariants:
--   1. Strict Tenant Isolation: Every table carries tenant_id + FORCE RLS.
--   2. Source != Destination Warehouse enforced at DB CHECK constraint level.
--   3. Maker-Checker Separation of Duties:
--      maker_id <> checker_id UNLESS admin_override = TRUE with override_reason.
--   4. Atomic FIFO/FEFO Cost Preservation:
--      unit_cost_snapshot & lot_allocations_json capture exact deducted cost
--      layers on TRANSFER_OUT so TRANSFER_IN recreates matching destination lots
--      with zero FIFO COGS distortion.
--   5. No Raw Stock Overwrites & Idempotency:
--      stock_movements supports 'transfer_out' and 'transfer_in', enforced via
--      UNIQUE (tenant_id, idempotency_key) and append-only immutability trigger.
--   6. Discrepancy Accountability:
--      Any received_qty < dispatched_qty or damaged_qty > 0 requires a
--      discrepancy_note explaining the shortage/damage variance.
-- =============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- -----------------------------------------------------------------------------
-- 1. Extend stock_movements movement_type CHECK constraint for transfers
-- -----------------------------------------------------------------------------
DO $$
DECLARE
  v_conname TEXT;
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_name = 'stock_movements' AND table_schema = current_schema()
  ) THEN
    SELECT conname INTO v_conname
      FROM pg_constraint
     WHERE conrelid = 'stock_movements'::regclass
       AND contype = 'c'
       AND pg_get_constraintdef(oid) LIKE '%movement_type%';
    IF v_conname IS NOT NULL THEN
      EXECUTE format('ALTER TABLE stock_movements DROP CONSTRAINT %I', v_conname);
    END IF;
    ALTER TABLE stock_movements
      ADD CONSTRAINT chk_stock_movements_type CHECK (
        movement_type IN (
          'sale',
          'purchase',
          'adjustment_in',
          'adjustment_out',
          'refund',
          'void_restock',
          'opening',
          'transfer_out',
          'transfer_in'
        )
      );
    ALTER TABLE stock_movements
      ADD COLUMN IF NOT EXISTS transfer_id TEXT;
    CREATE INDEX IF NOT EXISTS idx_stock_movements_tenant_transfer
      ON stock_movements (tenant_id, transfer_id) WHERE transfer_id IS NOT NULL;
  END IF;
END $$;

-- -----------------------------------------------------------------------------
-- 2. stock_transfers (Header, Workflow State, SoD & Sync Metadata)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS stock_transfers (
  id                         TEXT PRIMARY KEY,
  tenant_id                  TEXT NOT NULL,
  transfer_no                TEXT NOT NULL,
  source_warehouse_id        TEXT NOT NULL,
  source_warehouse_name      TEXT NOT NULL,
  destination_warehouse_id   TEXT NOT NULL,
  destination_warehouse_name TEXT NOT NULL,
  status                     TEXT NOT NULL DEFAULT 'draft' CHECK (
                               status IN (
                                 'draft',
                                 'pending_approval',
                                 'in_transit',
                                 'partially_received',
                                 'received',
                                 'cancelled'
                               )
                             ),
  item_count                 INTEGER NOT NULL DEFAULT 0 CHECK (item_count >= 0),
  total_requested_qty        NUMERIC(14, 3) NOT NULL DEFAULT 0 CHECK (total_requested_qty >= 0),
  total_dispatched_qty       NUMERIC(14, 3) NOT NULL DEFAULT 0 CHECK (total_dispatched_qty >= 0),
  total_received_qty         NUMERIC(14, 3) NOT NULL DEFAULT 0 CHECK (total_received_qty >= 0),
  total_damaged_qty          NUMERIC(14, 3) NOT NULL DEFAULT 0 CHECK (total_damaged_qty >= 0),
  total_value_snapshot       NUMERIC(18, 2) NOT NULL DEFAULT 0 CHECK (total_value_snapshot >= 0),
  note                       TEXT,
  discrepancy_summary        TEXT,
  approval_request_id        TEXT,
  -- Maker-Checker Separation of Duties
  maker_user_id              TEXT NOT NULL,
  maker_name                 TEXT NOT NULL,
  maker_email                TEXT,
  maker_role                 TEXT,
  checker_user_id            TEXT,
  checker_name               TEXT,
  checker_email              TEXT,
  checker_role               TEXT,
  admin_override             BOOLEAN NOT NULL DEFAULT FALSE,
  override_reason            TEXT,
  -- Dispatch / Receipt / Cancel timestamps
  dispatched_by_email        TEXT,
  dispatched_at              TIMESTAMPTZ,
  received_by_email          TEXT,
  received_by_name           TEXT,
  received_at                TIMESTAMPTZ,
  cancelled_by_email         TEXT,
  cancel_reason              TEXT,
  cancelled_at               TIMESTAMPTZ,
  -- Optimistic Concurrency & Conflict-Safe Offline Sync Metadata
  version                    INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  idempotency_key            TEXT NOT NULL,
  sync_state                 TEXT NOT NULL DEFAULT 'synced' CHECK (
                               sync_state IN ('synced', 'pending', 'conflict')
                             ),
  last_synced_at             TIMESTAMPTZ,
  created_at                 TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at                 TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  CONSTRAINT uq_transfer_no_per_tenant UNIQUE (tenant_id, transfer_no),
  CONSTRAINT uq_transfer_idempotency_per_tenant UNIQUE (tenant_id, idempotency_key),
  CONSTRAINT chk_transfer_diff_warehouses CHECK (
    source_warehouse_id <> destination_warehouse_id
  ),
  CONSTRAINT chk_transfer_sod CHECK (
    checker_user_id IS NULL
    OR checker_user_id <> maker_user_id
    OR (admin_override = TRUE AND length(trim(COALESCE(override_reason, ''))) >= 5)
  ),
  CONSTRAINT chk_transfer_received_after_dispatch CHECK (
    received_at IS NULL
    OR status IN ('partially_received', 'received')
  )
);

CREATE INDEX IF NOT EXISTS idx_stock_transfers_tenant_status_created
  ON stock_transfers (tenant_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_stock_transfers_tenant_source_status
  ON stock_transfers (tenant_id, source_warehouse_id, status);
CREATE INDEX IF NOT EXISTS idx_stock_transfers_tenant_dest_status
  ON stock_transfers (tenant_id, destination_warehouse_id, status);

-- -----------------------------------------------------------------------------
-- 3. stock_transfer_items (Line Items, Batch/Lot/Expiry & Cost Snapshot)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS stock_transfer_items (
  id                         TEXT PRIMARY KEY,
  tenant_id                  TEXT NOT NULL,
  transfer_id                TEXT NOT NULL REFERENCES stock_transfers(id) ON DELETE CASCADE,
  product_id                 TEXT NOT NULL,
  sku                        TEXT NOT NULL,
  product_name               TEXT NOT NULL,
  unit                       TEXT NOT NULL DEFAULT 'pcs',
  source_lot_id              TEXT,
  batch_no                   TEXT,
  mfg_date                   DATE,
  expiry_date                DATE,
  requested_qty              NUMERIC(14, 3) NOT NULL CHECK (requested_qty > 0),
  dispatched_qty             NUMERIC(14, 3) NOT NULL DEFAULT 0 CHECK (dispatched_qty >= 0),
  received_qty               NUMERIC(14, 3) NOT NULL DEFAULT 0 CHECK (received_qty >= 0),
  damaged_qty                NUMERIC(14, 3) NOT NULL DEFAULT 0 CHECK (damaged_qty >= 0),
  shortage_qty               NUMERIC(14, 3) NOT NULL DEFAULT 0 CHECK (shortage_qty >= 0),
  unit_cost_snapshot         NUMERIC(18, 2) NOT NULL DEFAULT 0 CHECK (unit_cost_snapshot >= 0),
  line_value_snapshot        NUMERIC(18, 2) NOT NULL DEFAULT 0 CHECK (line_value_snapshot >= 0),
  discrepancy_note           TEXT,
  lot_allocations_json       JSONB,
  created_at                 TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at                 TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  CONSTRAINT chk_transfer_item_discrepancy_note CHECK (
    (damaged_qty = 0 AND shortage_qty = 0)
    OR length(trim(COALESCE(discrepancy_note, ''))) >= 3
  ),
  CONSTRAINT chk_transfer_item_qty_conservation CHECK (
    dispatched_qty = 0 OR (received_qty + damaged_qty + shortage_qty) <= dispatched_qty
  )
);

CREATE INDEX IF NOT EXISTS idx_transfer_items_tenant_transfer
  ON stock_transfer_items (tenant_id, transfer_id);
CREATE INDEX IF NOT EXISTS idx_transfer_items_tenant_product
  ON stock_transfer_items (tenant_id, product_id);
CREATE INDEX IF NOT EXISTS idx_transfer_items_tenant_expiry
  ON stock_transfer_items (tenant_id, expiry_date) WHERE expiry_date IS NOT NULL;

-- -----------------------------------------------------------------------------
-- 4. stock_transfer_audit_logs (Append-Only Immutable Transfer Trail)
--    Partition by RANGE (created_at) yearly/monthly for high-growth tenants.
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS stock_transfer_audit_logs (
  id                         TEXT PRIMARY KEY,
  tenant_id                  TEXT NOT NULL,
  transfer_id                TEXT NOT NULL REFERENCES stock_transfers(id) ON DELETE RESTRICT,
  transfer_no                TEXT NOT NULL,
  action                     TEXT NOT NULL CHECK (
                               action IN (
                                 'CREATED_DRAFT',
                                 'UPDATED_DRAFT',
                                 'SUBMITTED_FOR_APPROVAL',
                                 'DISPATCHED_IN_TRANSIT',
                                 'RECEIVED_FULL',
                                 'RECEIVED_PARTIAL',
                                 'CANCELLED'
                               )
                             ),
  from_status                TEXT,
  to_status                  TEXT NOT NULL,
  actor_id                   TEXT NOT NULL,
  actor_name                 TEXT NOT NULL,
  actor_email                TEXT,
  admin_override             BOOLEAN NOT NULL DEFAULT FALSE,
  comment                    TEXT,
  meta_json                  JSONB,
  created_at                 TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_transfer_audit_tenant_transfer
  ON stock_transfer_audit_logs (tenant_id, transfer_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_transfer_audit_tenant_created
  ON stock_transfer_audit_logs (tenant_id, created_at DESC);

DROP TRIGGER IF EXISTS trg_transfer_audit_immutable ON stock_transfer_audit_logs;
CREATE TRIGGER trg_transfer_audit_immutable
  BEFORE UPDATE OR DELETE ON stock_transfer_audit_logs
  FOR EACH ROW EXECUTE FUNCTION fn_prevent_mutation_immutable_ledger();

-- -----------------------------------------------------------------------------
-- 5. Multi-Tenant Row-Level Security (RLS)
-- -----------------------------------------------------------------------------
ALTER TABLE stock_transfers ENABLE ROW LEVEL SECURITY;
ALTER TABLE stock_transfers FORCE ROW LEVEL SECURITY;
CREATE POLICY stock_transfers_tenant_isolation ON stock_transfers
  USING (tenant_id = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true));

ALTER TABLE stock_transfer_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE stock_transfer_items FORCE ROW LEVEL SECURITY;
CREATE POLICY stock_transfer_items_tenant_isolation ON stock_transfer_items
  USING (tenant_id = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true));

ALTER TABLE stock_transfer_audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE stock_transfer_audit_logs FORCE ROW LEVEL SECURITY;
CREATE POLICY stock_transfer_audit_tenant_isolation ON stock_transfer_audit_logs
  USING (tenant_id = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true));

COMMIT;
