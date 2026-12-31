import type { CurrencyCode } from '../types/erp';

/**
 * Read-only General Ledger trial-balance primitives.
 *
 * This module intentionally has no Firebase imports and performs no writes.
 * Unknown account codes are retained and surfaced as "unclassified" instead
 * of being silently dropped from the ledger.
 */
export type LedgerAccountCategory =
  | 'asset'
  | 'liability'
  | 'equity'
  | 'revenue'
  | 'expense'
  | 'unclassified';

export type LedgerNormalBalance = 'debit' | 'credit';

export interface LedgerAccountDefinition {
  code: string;
  name: string;
  category: LedgerAccountCategory;
  normalBalance: LedgerNormalBalance;
}

export interface ReadOnlyJournalLine {
  accountCode: string;
  accountName?: string;
  debit: number;
  credit: number;
}

export interface ReadOnlyJournalEntry {
  id: string;
  entryNo?: string;
  lines: readonly ReadOnlyJournalLine[];
}

export interface TrialBalanceRow {
  accountCode: string;
  accountName: string;
  category: LedgerAccountCategory;
  debitTotal: number;
  creditTotal: number;
  netBalance: number;
}

export interface TrialBalanceResult {
  rows: TrialBalanceRow[];
  totalDebit: number;
  totalCredit: number;
  imbalance: number;
  unbalancedEntries: Array<{
    id: string;
    entryNo?: string;
    debit: number;
    credit: number;
    difference: number;
  }>;
  invalidLines: Array<{
    entryId: string;
    accountCode: string;
    reason: string;
  }>;
}

export const READ_ONLY_CHART_OF_ACCOUNTS: Readonly<Record<string, LedgerAccountDefinition>> = {
  '1010': { code: '1010', name: 'Cash Drawer', category: 'asset', normalBalance: 'debit' },
  '1020': { code: '1020', name: 'Bank & Mobile Wallet', category: 'asset', normalBalance: 'debit' },
  '1030': { code: '1030', name: 'Back-Office Safe / Petty Cash', category: 'asset', normalBalance: 'debit' },
  '1200': { code: '1200', name: 'Accounts Receivable', category: 'asset', normalBalance: 'debit' },
  '1300': { code: '1300', name: 'Inventory Asset', category: 'asset', normalBalance: 'debit' },
  '2010': { code: '2010', name: 'Accounts Payable', category: 'liability', normalBalance: 'credit' },
  '2100': { code: '2100', name: 'Output Tax / VAT Payable', category: 'liability', normalBalance: 'credit' },
  '2200': { code: '2200', name: 'Supplier Advance / Credit', category: 'asset', normalBalance: 'debit' },
  '3010': { code: '3010', name: 'Opening Equity & Adjustments', category: 'equity', normalBalance: 'credit' },
  '4010': { code: '4010', name: 'Sales Revenue', category: 'revenue', normalBalance: 'credit' },
  '4020': { code: '4020', name: 'Sales Discounts', category: 'revenue', normalBalance: 'debit' },
  '4030': { code: '4030', name: 'Sales Returns & Allowances', category: 'revenue', normalBalance: 'debit' },
  '4090': { code: '4090', name: 'Inventory Gain / Other Income', category: 'revenue', normalBalance: 'credit' },
  '5010': { code: '5010', name: 'Cost of Goods Sold (COGS)', category: 'expense', normalBalance: 'debit' },
  '5020': { code: '5020', name: 'Inventory Shrinkage / Write-Off', category: 'expense', normalBalance: 'debit' },
  '5030': { code: '5030', name: 'Cash Over / Short', category: 'expense', normalBalance: 'debit' },
  '5040': { code: '5040', name: 'Operating Expense', category: 'expense', normalBalance: 'debit' },
};

/**
 * Monetary rounding policy: two decimal places, half-up for every currency.
 * The epsilon term compensates for common binary floating-point representations
 * such as 1.005 being stored just below its decimal value.
 */
function roundForCurrency(value: number, _currency: CurrencyCode): number {
  if (!Number.isFinite(value)) return value;
  const scaled = Math.abs(value) * 100;
  const rounded = Math.floor(
    scaled + 0.5 + Number.EPSILON * Math.max(1, scaled),
  );
  return Math.sign(value) * (rounded / 100);
}

/**
 * Aggregates posted journal lines without changing source records.
 * Invalid lines are excluded from totals but explicitly returned for review.
 */
export function buildReadOnlyTrialBalance(
  entries: readonly ReadOnlyJournalEntry[],
  currency: CurrencyCode = 'MMK',
): TrialBalanceResult {
  const aggregates = new Map<string, { debit: number; credit: number; name: string }>();
  const unbalancedEntries: TrialBalanceResult['unbalancedEntries'] = [];
  const invalidLines: TrialBalanceResult['invalidLines'] = [];
  let totalDebit = 0;
  let totalCredit = 0;

  for (const entry of entries) {
    let entryDebit = 0;
    let entryCredit = 0;

    for (const line of entry.lines ?? []) {
      const debit = Number(line.debit);
      const credit = Number(line.credit);
      if (
        !line.accountCode ||
        !Number.isFinite(debit) ||
        !Number.isFinite(credit) ||
        debit < 0 ||
        credit < 0 ||
        (debit > 0 && credit > 0)
      ) {
        invalidLines.push({
          entryId: entry.id,
          accountCode: line.accountCode || '(missing)',
          reason: 'Debit/credit must be finite, non-negative, and present on only one side.',
        });
        continue;
      }

      const safeDebit = roundForCurrency(debit, currency);
      const safeCredit = roundForCurrency(credit, currency);
      if (safeDebit === 0 && safeCredit === 0) continue;

      const current = aggregates.get(line.accountCode) ?? {
        debit: 0,
        credit: 0,
        name: READ_ONLY_CHART_OF_ACCOUNTS[line.accountCode]?.name
          ?? line.accountName?.trim()
          ?? `Unknown account ${line.accountCode}`,
      };
      current.debit = roundForCurrency(current.debit + safeDebit, currency);
      current.credit = roundForCurrency(current.credit + safeCredit, currency);
      aggregates.set(line.accountCode, current);
      entryDebit = roundForCurrency(entryDebit + safeDebit, currency);
      entryCredit = roundForCurrency(entryCredit + safeCredit, currency);
    }

    totalDebit = roundForCurrency(totalDebit + entryDebit, currency);
    totalCredit = roundForCurrency(totalCredit + entryCredit, currency);
    if (entryDebit !== entryCredit) {
      unbalancedEntries.push({
        id: entry.id,
        entryNo: entry.entryNo,
        debit: entryDebit,
        credit: entryCredit,
        difference: roundForCurrency(entryDebit - entryCredit, currency),
      });
    }
  }

  const rows = Array.from(aggregates.entries())
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([accountCode, values]): TrialBalanceRow => {
      const definition = READ_ONLY_CHART_OF_ACCOUNTS[accountCode];
      const normalBalance = definition?.normalBalance ?? 'debit';
      return {
        accountCode,
        accountName: values.name,
        category: definition?.category ?? 'unclassified',
        debitTotal: values.debit,
        creditTotal: values.credit,
        netBalance: roundForCurrency(
          normalBalance === 'debit'
            ? values.debit - values.credit
            : values.credit - values.debit,
          currency,
        ),
      };
    });

  return {
    rows,
    totalDebit,
    totalCredit,
    imbalance: roundForCurrency(totalDebit - totalCredit, currency),
    unbalancedEntries,
    invalidLines,
  };
}
