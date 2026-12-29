import { useMemo } from 'react';
import {
  buildReadOnlyTrialBalance,
  type ReadOnlyJournalEntry,
} from '../lib/accounting-readonly';
import type { CurrencyCode } from '../types/erp';

interface Props {
  entries: readonly ReadOnlyJournalEntry[];
  currency: CurrencyCode;
}

export function ReadOnlyTrialBalancePanel({ entries, currency }: Props) {
  const result = useMemo(() => buildReadOnlyTrialBalance(entries, currency), [entries, currency]);
  const money = (value: number) => new Intl.NumberFormat(undefined, {
    style: 'currency',
    currency,
    maximumFractionDigits: currency === 'MMK' ? 0 : 2,
    minimumFractionDigits: currency === 'MMK' ? 0 : 2,
  }).format(value);

  if (entries.length === 0) {
    return (
      <section className="rounded-xl border border-slate-200 bg-white p-5 space-y-2">
        <h2 className="text-lg font-semibold text-slate-900">Trial Balance</h2>
        <p className="text-sm text-slate-600">No journal entries are available for this store yet. No balances have been inferred from sales or purchases.</p>
        <p className="text-xs text-slate-500">Read-only General Ledger · {currency}</p>
      </section>
    );
  }

  return (
    <section className="rounded-xl border border-slate-200 bg-white p-5 space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold text-slate-900">Trial Balance</h2>
          <p className="text-xs text-slate-500">Read-only posted journal entries · {entries.length} entries · {currency}</p>
        </div>
        <span className="rounded-full bg-slate-100 px-3 py-1 text-xs text-slate-600">View only</span>
      </div>

      {(result.unbalancedEntries.length > 0 || result.invalidLines.length > 0 || result.imbalance !== 0) && (
        <div role="alert" className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 space-y-1">
          <strong>Accounting review required</strong>
          <p>{result.unbalancedEntries.length} unbalanced entries · {result.invalidLines.length} invalid lines · overall difference {money(result.imbalance)}</p>
        </div>
      )}

      <div className="overflow-x-auto">
        <table className="min-w-full text-sm">
          <thead>
            <tr className="border-b border-slate-200 text-left text-xs text-slate-500">
              <th className="py-2 pr-3">Account</th>
              <th className="py-2 px-3">Category</th>
              <th className="py-2 px-3 text-right">Debit</th>
              <th className="py-2 px-3 text-right">Credit</th>
              <th className="py-2 pl-3 text-right">Net balance</th>
            </tr>
          </thead>
          <tbody>
            {result.rows.map((row) => (
              <tr key={row.accountCode} className="border-b border-slate-100">
                <td className="py-2 pr-3"><span className="font-mono text-xs text-slate-500">{row.accountCode}</span><span className="ml-2 text-slate-800">{row.accountName}</span></td>
                <td className="py-2 px-3 capitalize text-slate-600">{row.category}</td>
                <td className="py-2 px-3 text-right font-mono tabular-nums">{money(row.debitTotal)}</td>
                <td className="py-2 px-3 text-right font-mono tabular-nums">{money(row.creditTotal)}</td>
                <td className="py-2 pl-3 text-right font-mono tabular-nums">{money(row.netBalance)}</td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr className="border-t-2 border-slate-300 font-semibold">
              <td className="py-3 pr-3" colSpan={2}>Totals</td>
              <td className="py-3 px-3 text-right font-mono tabular-nums">{money(result.totalDebit)}</td>
              <td className="py-3 px-3 text-right font-mono tabular-nums">{money(result.totalCredit)}</td>
              <td className="py-3 pl-3 text-right font-mono tabular-nums">{money(result.imbalance)}</td>
            </tr>
          </tfoot>
        </table>
      </div>

      {result.invalidLines.length > 0 && (
        <div className="text-xs text-amber-800">
          Invalid journal lines excluded from totals: {result.invalidLines.slice(0, 10).map((line) => line.entryId + '/' + line.accountCode).join(', ')}
          {result.invalidLines.length > 10 ? ' …' : ''}
        </div>
      )}
      <p className="text-xs text-slate-500">This report never creates, edits, reverses, or deletes journal entries.</p>
    </section>
  );
}
