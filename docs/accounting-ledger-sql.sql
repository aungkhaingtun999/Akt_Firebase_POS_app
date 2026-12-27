-- =============================================================================
-- Akt_A_SS ERP & POS — Double-Entry Accounting Ledger Reference SQL (PostgreSQL)
-- =============================================================================
-- NOTE: The live application uses Google Cloud Firestore Enterprise with
-- equivalent client/server invariants enforced in `firestore.rules`
-- (`match /stores/{storeId}/journalEntries/{entryId}`) and `src/lib/accounting.ts`.
-- This PostgreSQL DDL, trigger suite, and reconciliation query pack serves as
-- the formal financial-systems audit blueprint and relational migration target.
-- =============================================================================

BEGIN;

-- 1. Chart of Accounts
CREATE TABLE IF NOT EXISTS gl_accounts (
  account_code    VARCHAR(10)  PRIMARY KEY,
  account_name    VARCHAR(100) NOT NULL,
  category        VARCHAR(16)  NOT NULL CHECK (category IN ('asset','liability','equity','revenue','expense')),
  normal_balance  VARCHAR(8)   NOT NULL CHECK (normal_balance IN ('debit','credit')),
  is_active       BOOLEAN      NOT NULL DEFAULT TRUE
);

INSERT INTO gl_accounts (account_code, account_name, category, normal_balance) VALUES
  ('1010', 'Cash Drawer',                   'asset',     'debit'),
  ('1020', 'Bank & Mobile Wallet',          'asset',     'debit'),
  ('1030', 'Back-Office Safe / Petty Cash', 'asset',     'debit'),
  ('1200', 'Accounts Receivable',           'asset',     'debit'),
  ('1300', 'Inventory Asset',               'asset',     'debit'),
  ('2010', 'Accounts Payable',              'liability', 'credit'),
  ('2100', 'Output Tax / VAT Payable',      'liability', 'credit'),
  ('2200', 'Supplier Advance / Credit',     'asset',     'debit'),
  ('3010', 'Opening Equity & Adjustments',  'equity',    'credit'),
  ('4010', 'Sales Revenue',                 'revenue',   'credit'),
  ('4020', 'Sales Discounts',               'revenue',   'debit'),
  ('4030', 'Sales Returns & Allowances',    'revenue',   'debit'),
  ('4090', 'Inventory Gain / Other Income', 'revenue',   'credit'),
  ('5010', 'Cost of Goods Sold (COGS)',     'expense',   'debit'),
  ('5020', 'Inventory Shrinkage / Write-Off','expense',  'debit'),
  ('5030', 'Cash Over / Short',             'expense',   'debit'),
  ('5040', 'Operating Expense',             'expense',   'debit')
ON CONFLICT (account_code) DO NOTHING;

-- 2. Immutable Journal Entry Header
CREATE TABLE IF NOT EXISTS journal_entries (
  id                UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id          VARCHAR(128)  NOT NULL,
  entry_no          VARCHAR(48)   NOT NULL,
  entry_type        VARCHAR(32)   NOT NULL CHECK (entry_type IN (
                      'sale','refund','void_reversal','grn',
                      'supplier_payment','supplier_payment_void',
                      'stock_adjust_in','stock_adjust_out',
                      'shift_variance','expense','manual_reversal'
                    )),
  ref_type          VARCHAR(40)   NOT NULL,
  ref_id            VARCHAR(128)  NOT NULL,
  ref_no            VARCHAR(64)   NOT NULL,
  entry_date        DATE          NOT NULL,
  shift_id          VARCHAR(128),
  reverses_entry_id UUID          REFERENCES journal_entries(id),
  memo              VARCHAR(240)  NOT NULL,
  total_debit       BIGINT        NOT NULL CHECK (total_debit > 0),
  total_credit      BIGINT        NOT NULL CHECK (total_credit > 0 AND total_credit = total_debit),
  status            VARCHAR(16)   NOT NULL CHECK (status IN ('posted','reversal')),
  idempotency_key   VARCHAR(120)  NOT NULL,
  actor_email       VARCHAR(120),
  created_at        TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  UNIQUE (store_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_je_store_date ON journal_entries (store_id, entry_date);
CREATE INDEX IF NOT EXISTS idx_je_store_ref  ON journal_entries (store_id, ref_type, ref_id);

-- 3. Immutable Journal Entry Lines
CREATE TABLE IF NOT EXISTS journal_lines (
  id            BIGSERIAL     PRIMARY KEY,
  entry_id      UUID          NOT NULL REFERENCES journal_entries(id) ON DELETE RESTRICT,
  store_id      VARCHAR(128)  NOT NULL,
  line_no       SMALLINT      NOT NULL CHECK (line_no BETWEEN 1 AND 40),
  account_code  VARCHAR(10)   NOT NULL REFERENCES gl_accounts(account_code),
  debit         BIGINT        NOT NULL DEFAULT 0 CHECK (debit >= 0),
  credit        BIGINT        NOT NULL DEFAULT 0 CHECK (credit >= 0),
  memo          VARCHAR(120),
  -- Strictly one side per line (never both debit & credit, never both zero)
  CONSTRAINT chk_jl_one_side CHECK ((debit > 0 AND credit = 0) OR (credit > 0 AND debit = 0)),
  UNIQUE (entry_id, line_no)
);

CREATE INDEX IF NOT EXISTS idx_jl_store_acct ON journal_lines (store_id, account_code);

-- 4. Immutability Triggers (Forbid UPDATE / DELETE on Posted Ledgers)
--    All corrections MUST be posted as reversal entries (`entry_type = 'manual_reversal'`).
CREATE OR REPLACE FUNCTION fn_prevent_ledger_mutation()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION
    'Immutable ledger violation on %: % is forbidden. Post a reversal journal entry instead.',
    TG_TABLE_NAME, TG_OP
    USING ERRCODE = '55000';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_je_immutable ON journal_entries;
CREATE TRIGGER trg_je_immutable
  BEFORE UPDATE OR DELETE ON journal_entries
  FOR EACH ROW EXECUTE FUNCTION fn_prevent_ledger_mutation();

DROP TRIGGER IF EXISTS trg_jl_immutable ON journal_lines;
CREATE TRIGGER trg_jl_immutable
  BEFORE UPDATE OR DELETE ON journal_lines
  FOR EACH ROW EXECUTE FUNCTION fn_prevent_ledger_mutation();

-- 5. Deferred Double-Entry Balance Constraint Trigger (SUM(DR) === SUM(CR))
CREATE OR REPLACE FUNCTION fn_enforce_balanced_journal()
RETURNS TRIGGER AS $$
DECLARE
  v_line_count  INTEGER;
  v_sum_debit   BIGINT;
  v_sum_credit  BIGINT;
  v_hdr_debit   BIGINT;
  v_hdr_credit  BIGINT;
BEGIN
  SELECT COUNT(*), COALESCE(SUM(debit), 0), COALESCE(SUM(credit), 0)
    INTO v_line_count, v_sum_debit, v_sum_credit
    FROM journal_lines
   WHERE entry_id = NEW.entry_id;

  SELECT total_debit, total_credit
    INTO v_hdr_debit, v_hdr_credit
    FROM journal_entries
   WHERE id = NEW.entry_id;

  IF v_line_count < 2 THEN
    RAISE EXCEPTION 'Journal entry % requires at least 2 lines (found %).', NEW.entry_id, v_line_count;
  END IF;

  IF v_sum_debit <> v_sum_credit THEN
    RAISE EXCEPTION 'Unbalanced journal entry %: SUM(debit)=% <> SUM(credit)=%.',
      NEW.entry_id, v_sum_debit, v_sum_credit;
  END IF;

  IF v_sum_debit <> v_hdr_debit OR v_sum_credit <> v_hdr_credit THEN
    RAISE EXCEPTION 'Header mismatch on journal entry %: header (%/%) <> lines (%/%).',
      NEW.entry_id, v_hdr_debit, v_hdr_credit, v_sum_debit, v_sum_credit;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_jl_check_balance ON journal_lines;
CREATE CONSTRAINT TRIGGER trg_jl_check_balance
  AFTER INSERT ON journal_lines
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION fn_enforce_balanced_journal();

COMMIT;

-- =============================================================================
-- 6. Multi-Tender Shift Cash Drawer Integrity Reference (Conceptual Schema)
-- =============================================================================
-- Note: change_given is ALWAYS subtracted from gross cash tendered and never
-- allowed to exceed cash_tendered (non-cash tenders cannot overpay).
--
-- ALTER TABLE sale_payments
--   ADD CONSTRAINT chk_non_cash_no_overpay
--   CHECK (method = 'cash' OR change_given = 0);
--
-- ALTER TABLE sale_payments
--   ADD CONSTRAINT chk_change_within_cash
--   CHECK (change_given <= cash_tendered);

-- =============================================================================
-- 7. AUDIT RECONCILIATION QUERIES
--    Detect Z-Report vs. General Ledger vs. Stock Valuation mismatches
-- =============================================================================

-- Q1: Trial Balance Verification (MUST return diff = 0)
SELECT
  a.account_code,
  a.account_name,
  a.category,
  COALESCE(SUM(l.debit),  0) AS total_debit,
  COALESCE(SUM(l.credit), 0) AS total_credit,
  CASE
    WHEN a.normal_balance = 'debit'
      THEN COALESCE(SUM(l.debit), 0) - COALESCE(SUM(l.credit), 0)
    ELSE COALESCE(SUM(l.credit), 0) - COALESCE(SUM(l.debit), 0)
  END AS net_balance
FROM gl_accounts a
LEFT JOIN journal_lines l
  ON l.account_code = a.account_code
 AND l.store_id = :'store_id'
GROUP BY a.account_code, a.account_name, a.category, a.normal_balance
ORDER BY a.account_code;

-- Q2: Detect Any Unbalanced Journal Entry Header vs. Lines
SELECT
  h.id,
  h.entry_no,
  h.entry_date,
  h.total_debit  AS hdr_dr,
  h.total_credit AS hdr_cr,
  COALESCE(SUM(l.debit),  0) AS line_dr,
  COALESCE(SUM(l.credit), 0) AS line_cr,
  COALESCE(SUM(l.debit),  0) - COALESCE(SUM(l.credit), 0) AS imbalance
FROM journal_entries h
LEFT JOIN journal_lines l ON l.entry_id = h.id
WHERE h.store_id = :'store_id'
GROUP BY h.id, h.entry_no, h.entry_date, h.total_debit, h.total_credit
HAVING h.total_debit <> h.total_credit
    OR h.total_debit <> COALESCE(SUM(l.debit), 0)
    OR h.total_credit <> COALESCE(SUM(l.credit), 0);

-- Q3: Z-Report Cash Variance vs. GL Account 5030 (Cash Over/Short)
WITH z_report AS (
  SELECT
    COALESCE(SUM(expected_cash), 0) AS total_expected_cash,
    COALESCE(SUM(COALESCE(actual_cash, expected_cash)), 0) AS total_actual_cash,
    COALESCE(SUM(expected_cash - COALESCE(actual_cash, expected_cash)), 0) AS z_net_short_over
  FROM shifts
  WHERE store_id = :'store_id'
    AND status = 'closed'
),
gl_5030 AS (
  SELECT COALESCE(SUM(debit - credit), 0) AS gl_over_short_dr
  FROM journal_lines
  WHERE store_id = :'store_id'
    AND account_code = '5030'
)
SELECT
  z.total_expected_cash,
  z.total_actual_cash,
  z.z_net_short_over,
  g.gl_over_short_dr,
  (z.z_net_short_over - g.gl_over_short_dr) AS mismatch_amount
FROM z_report z
CROSS JOIN gl_5030 g;

-- Q4: Sales Subledger & Output Tax vs. GL Revenue (4010/4020/4030) & Tax Payable (2100)
WITH sales_sub AS (
  SELECT
    COALESCE(SUM(total - COALESCE(refunded_amount, 0)), 0) AS net_sales_inc_tax,
    COALESCE(SUM(ROUND(tax_amount * CASE WHEN total > 0 THEN (total - COALESCE(refunded_amount, 0))::NUMERIC / total ELSE 0 END)), 0) AS net_tax
  FROM sales
  WHERE store_id = :'store_id'
    AND status <> 'voided'
),
gl_rev AS (
  SELECT
    COALESCE(SUM(CASE WHEN account_code = '4010' THEN credit - debit ELSE 0 END), 0)
    - COALESCE(SUM(CASE WHEN account_code = '4020' THEN debit - credit ELSE 0 END), 0)
    - COALESCE(SUM(CASE WHEN account_code = '4030' THEN debit - credit ELSE 0 END), 0) AS gl_net_rev_ex_tax,
    COALESCE(SUM(CASE WHEN account_code = '2100' THEN credit - debit ELSE 0 END), 0) AS gl_tax_payable
  FROM journal_lines
  WHERE store_id = :'store_id'
    AND account_code IN ('4010','4020','4030','2100')
)
SELECT
  s.net_sales_inc_tax,
  (g.gl_net_rev_ex_tax + g.gl_tax_payable) AS gl_net_sales_inc_tax,
  (s.net_sales_inc_tax - (g.gl_net_rev_ex_tax + g.gl_tax_payable)) AS sales_mismatch,
  s.net_tax,
  g.gl_tax_payable,
  (s.net_tax - g.gl_tax_payable) AS tax_mismatch
FROM sales_sub s
CROSS JOIN gl_rev g;

-- Q5: Stock Valuation Reconciliation — FIFO Lots vs. Movement Ledger vs. GL Inventory (1300)
WITH fifo_val AS (
  SELECT COALESCE(SUM(qty_remaining * unit_cost), 0) AS open_fifo_value
  FROM fifo_lots
  WHERE store_id = :'store_id' AND qty_remaining > 0
),
mov_val AS (
  SELECT COALESCE(SUM(qty_change * unit_cost), 0) AS movement_net_value
  FROM inventory_movements
  WHERE store_id = :'store_id'
),
prod_val AS (
  SELECT COALESCE(SUM(stock * last_cost), 0) AS last_cost_value
  FROM products
  WHERE store_id = :'store_id' AND is_active = TRUE
),
gl_inv AS (
  SELECT COALESCE(SUM(debit - credit), 0) AS gl_inventory_1300
  FROM journal_lines
  WHERE store_id = :'store_id' AND account_code = '1300'
)
SELECT
  f.open_fifo_value,
  m.movement_net_value,
  p.last_cost_value,
  g.gl_inventory_1300,
  (f.open_fifo_value - m.movement_net_value) AS fifo_vs_movement_diff,
  (f.open_fifo_value - g.gl_inventory_1300)  AS fifo_vs_gl_diff,
  (f.open_fifo_value - p.last_cost_value)    AS fifo_vs_last_cost_spread
FROM fifo_val f
CROSS JOIN mov_val m
CROSS JOIN prod_val p
CROSS JOIN gl_inv g;
