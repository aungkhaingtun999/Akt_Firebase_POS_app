import { Fragment, useMemo, useState } from 'react';
import { doc, serverTimestamp, setDoc } from 'firebase/firestore';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Download,
  Info,
  RotateCcw,
  Scale,
  ShieldCheck,
} from 'lucide-react';
import {
  buildReversalJournalEntry,
  reconcileAccountingState,
  type ReconciliationCheckItem,
} from '../lib/accounting';
import { db, auth } from '../lib/firebase';
import { toSafeDocId } from '../lib/resilience';
import { exportToCsv, formatMoney, todayIsoDate } from '../lib/format';
import type {
  CashDrawerTransaction,
  FifoLot,
  InventoryMovement,
  JournalEntry,
  Product,
  Purchase,
  Refund,
  Sale,
  Shift,
  StoreSettings,
} from '../types/erp';

interface AccountingReconciliationPanelProps {
  store: StoreSettings;
  journalEntries: JournalEntry[];
  sales: Sale[];
  refunds: Refund[];
  purchases: Purchase[];
  products: Product[];
  fifoLots: FifoLot[];
  movements: InventoryMovement[];
  shifts: Shift[];
  cashDrawerTransactions: CashDrawerTransaction[];
  canReverse?: boolean;
}

const ENTRY_TYPE_LABELS: Record<string, string> = {
  sale: 'POS Sale',
  refund: 'Refund',
  void_reversal: 'Void Reversal',
  grn: 'GRN Receive',
  supplier_payment: 'Supplier Pay',
  supplier_payment_void: 'Pay Void',
  stock_adjust_in: 'Stock Adj IN',
  stock_adjust_out: 'Stock Adj OUT',
  shift_variance: 'Z-Variance',
  expense: 'Expense',
  manual_reversal: 'Reversal',
};

function StatusBadge({ status }: { status: ReconciliationCheckItem['status'] }) {
  if (status === 'balanced') {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-medium bg-emerald-50 text-emerald-700 border border-emerald-200 rounded-md">
        <CheckCircle2 className="w-3 h-3" />
        Balanced
      </span>
    );
  }
  if (status === 'mismatch') {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-medium bg-rose-50 text-rose-700 border border-rose-200 rounded-md">
        <AlertTriangle className="w-3 h-3" />
        Mismatch
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-medium bg-slate-100 text-slate-600 border border-slate-200 rounded-md">
      <Info className="w-3 h-3" />
      Info
    </span>
  );
}

export function AccountingReconciliationPanel({
  store,
  journalEntries,
  sales,
  refunds,
  purchases,
  products,
  fifoLots,
  movements,
  shifts,
  cashDrawerTransactions,
  canReverse = false,
}: AccountingReconciliationPanelProps) {
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [typeFilter, setTypeFilter] = useState<string>('all');
  const [reversingId, setReversingId] = useState<string | null>(null);
  const [reverseTarget, setReverseTarget] = useState<JournalEntry | null>(null);
  const [reverseReason, setReverseReason] = useState('');
  const [reverseError, setReverseError] = useState<string | null>(null);
  const [reverseSuccess, setReverseSuccess] = useState<string | null>(null);

  const report = useMemo(
    () =>
      reconcileAccountingState({
        journalEntries,
        sales,
        refunds,
        purchases,
        products,
        fifoLots,
        movements,
        shifts,
        cashDrawerTransactions,
      }),
    [journalEntries, sales, refunds, purchases, products, fifoLots, movements, shifts, cashDrawerTransactions],
  );

  const reversedIds = useMemo(() => {
    const s = new Set<string>();
    for (const je of journalEntries) {
      if (je.reversesEntryId) s.add(je.reversesEntryId);
    }
    return s;
  }, [journalEntries]);

  const filteredEntries = useMemo(() => {
    if (typeFilter === 'all') return journalEntries;
    return journalEntries.filter((je) => je.entryType === typeFilter);
  }, [journalEntries, typeFilter]);

  const balancedCount = report.checks.filter((c) => c.status === 'balanced').length;

  const handleExportTrialBalance = () => {
    exportToCsv(
      `trial-balance-${todayIsoDate()}.csv`,
      ['Account Code', 'Account Name', 'Category', 'Total Debit', 'Total Credit', 'Net Balance'],
      report.trialBalance.map((r) => [
        r.accountCode,
        r.accountName,
        r.category,
        r.debitTotal,
        r.creditTotal,
        r.netBalance,
      ]),
    );
  };

  const handleExportReconciliation = () => {
    exportToCsv(
      `gl-reconciliation-${todayIsoDate()}.csv`,
      ['Check', 'Left Metric', 'Left Value', 'Right Metric', 'Right Value', 'Difference', 'Status', 'Note'],
      report.checks.map((c) => [
        c.label,
        c.leftLabel,
        c.leftValue,
        c.rightLabel,
        c.rightValue,
        c.diff,
        c.status.toUpperCase(),
        c.explanation,
      ]),
    );
  };

  const handleConfirmReverse = async () => {
    if (!reverseTarget) return;
    const reason = reverseReason.trim();
    if (reason.length < 5) {
      setReverseError('Enter a reversal reason (at least 5 characters).');
      return;
    }
    setReversingId(reverseTarget.id);
    setReverseError(null);
    setReverseSuccess(null);
    try {
      const payload = buildReversalJournalEntry({
        storeId: store.id,
        original: reverseTarget,
        reason,
        entryDate: todayIsoDate(),
        actorEmail: auth.currentUser?.email || undefined,
      });
      if (!payload) {
        throw new Error('Could not construct reversal entry.');
      }
      const docId = toSafeDocId(`je_rev_${reverseTarget.id}`, 'je');
      await setDoc(doc(db, 'stores', store.id, 'journalEntries', docId), {
        ...payload,
        createdAt: serverTimestamp(),
      });
      setReverseSuccess(`Posted immutable reversal ${payload.entryNo} for ${reverseTarget.entryNo}.`);
      setReverseTarget(null);
      setReverseReason('');
    } catch (err) {
      setReverseError(err instanceof Error ? err.message : String(err));
    } finally {
      setReversingId(null);
    }
  };

  return (
    <div className="space-y-5">
      {/* KPI Summary Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3.5">
        <div className="bg-white border border-slate-200 rounded-xl p-4">
          <div className="flex items-center justify-between text-xs text-slate-500">
            <span>Total GL Debits</span>
            <Scale className="w-4 h-4 text-teal-700" />
          </div>
          <div className="mt-1.5 text-xl font-semibold text-slate-900 tabular-nums">
            {formatMoney(report.glTotalDebit, store.currency)}
          </div>
          <div className="mt-1 text-[11px] text-slate-500">
            {journalEntries.length} immutable journal {journalEntries.length === 1 ? 'entry' : 'entries'}
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-4">
          <div className="flex items-center justify-between text-xs text-slate-500">
            <span>Total GL Credits</span>
            <ShieldCheck className="w-4 h-4 text-teal-700" />
          </div>
          <div className="mt-1.5 text-xl font-semibold text-slate-900 tabular-nums">
            {formatMoney(report.glTotalCredit, store.currency)}
          </div>
          <div className="mt-1 text-[11px] text-slate-500">
            DR − CR variance:{' '}
            <span
              className={
                report.glImbalance === 0 ? 'font-semibold text-emerald-700' : 'font-semibold text-rose-700'
              }
            >
              {formatMoney(report.glImbalance, store.currency)}
            </span>
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-4">
          <div className="flex items-center justify-between text-xs text-slate-500">
            <span>Reconciliation Health</span>
            {report.mismatchCount === 0 ? (
              <CheckCircle2 className="w-4 h-4 text-emerald-600" />
            ) : (
              <AlertTriangle className="w-4 h-4 text-rose-600" />
            )}
          </div>
          <div className="mt-1.5 text-xl font-semibold text-slate-900 tabular-nums">
            {balancedCount} / {report.checks.length}
          </div>
          <div className="mt-1 text-[11px] text-slate-500">
            {report.mismatchCount === 0
              ? 'No critical subledger mismatches'
              : `${report.mismatchCount} mismatch${report.mismatchCount === 1 ? '' : 'es'} need review`}
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-4">
          <div className="flex items-center justify-between text-xs text-slate-500">
            <span>Z-Report Cash Variance</span>
            <Scale className="w-4 h-4 text-slate-500" />
          </div>
          <div
            className={`mt-1.5 text-xl font-semibold tabular-nums ${
              report.shiftVarianceSum === 0
                ? 'text-emerald-700'
                : report.shiftVarianceSum < 0
                  ? 'text-rose-700'
                  : 'text-amber-700'
            }`}
          >
            {report.shiftVarianceSum > 0 ? '+' : ''}
            {formatMoney(report.shiftVarianceSum, store.currency)}
          </div>
          <div className="mt-1 text-[11px] text-slate-500">
            Open FIFO value: {formatMoney(report.stockFifoValue, store.currency)}
          </div>
        </div>
      </div>

      {reverseSuccess && (
        <div className="flex items-center justify-between bg-emerald-50 border border-emerald-200 text-emerald-800 rounded-xl px-4 py-2.5 text-xs">
          <span>{reverseSuccess}</span>
          <button
            type="button"
            onClick={() => setReverseSuccess(null)}
            className="text-emerald-700 font-medium hover:underline cursor-pointer"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Reconciliation Checks Matrix */}
      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        <div className="px-4 py-3 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-semibold text-slate-900">
              Audit Reconciliation Checks (Z-Report vs. GL vs. Stock Valuation)
            </h3>
            <p className="text-xs text-slate-500">
              Posted ledger entries are strictly immutable (append-only). Historical records created before GL activation may appear as gaps until reconciled.
            </p>
          </div>
          <button
            type="button"
            onClick={handleExportReconciliation}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg cursor-pointer"
          >
            <Download className="w-3.5 h-3.5" />
            Export Checks CSV
          </button>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead className="bg-slate-50 text-slate-600 border-b border-slate-200">
              <tr>
                <th className="text-left font-medium px-4 py-2.5">Audit Check</th>
                <th className="text-right font-medium px-3 py-2.5">Source A</th>
                <th className="text-right font-medium px-3 py-2.5">Source B</th>
                <th className="text-right font-medium px-3 py-2.5">Difference</th>
                <th className="text-left font-medium px-3 py-2.5">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {report.checks.map((c) => (
                <tr key={c.id} className="hover:bg-slate-50/70">
                  <td className="px-4 py-2.5">
                    <div className="font-medium text-slate-900">{c.label}</div>
                    <div className="text-[11px] text-slate-500">{c.explanation}</div>
                  </td>
                  <td className="px-3 py-2.5 text-right tabular-nums whitespace-nowrap">
                    <div className="text-[10px] text-slate-400">{c.leftLabel}</div>
                    <div className="font-medium text-slate-800">{formatMoney(c.leftValue, store.currency)}</div>
                  </td>
                  <td className="px-3 py-2.5 text-right tabular-nums whitespace-nowrap">
                    <div className="text-[10px] text-slate-400">{c.rightLabel}</div>
                    <div className="font-medium text-slate-800">{formatMoney(c.rightValue, store.currency)}</div>
                  </td>
                  <td
                    className={`px-3 py-2.5 text-right tabular-nums font-semibold whitespace-nowrap ${
                      c.diff === 0
                        ? 'text-emerald-700'
                        : c.status === 'mismatch'
                          ? 'text-rose-700'
                          : 'text-slate-600'
                    }`}
                  >
                    {c.diff > 0 ? '+' : ''}
                    {formatMoney(c.diff, store.currency)}
                  </td>
                  <td className="px-3 py-2.5 whitespace-nowrap">
                    <StatusBadge status={c.status} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {/* Trial Balance */}
      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        <div className="px-4 py-3 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-semibold text-slate-900">Trial Balance</h3>
            <p className="text-xs text-slate-500">Aggregated from all immutable posted and reversal journal entries.</p>
          </div>
          <button
            type="button"
            onClick={handleExportTrialBalance}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg cursor-pointer"
          >
            <Download className="w-3.5 h-3.5" />
            Export TB CSV
          </button>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead className="bg-slate-50 text-slate-600 border-b border-slate-200">
              <tr>
                <th className="text-left font-medium px-4 py-2.5">Code</th>
                <th className="text-left font-medium px-3 py-2.5">Account</th>
                <th className="text-left font-medium px-3 py-2.5">Category</th>
                <th className="text-right font-medium px-3 py-2.5">Total Debit</th>
                <th className="text-right font-medium px-3 py-2.5">Total Credit</th>
                <th className="text-right font-medium px-4 py-2.5">Net Balance</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {report.trialBalance.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-4 py-8 text-center text-slate-400">
                    No journal entries yet. Complete a sale, refund, GRN, or stock adjustment to see live balanced postings.
                  </td>
                </tr>
              ) : (
                report.trialBalance.map((r) => (
                  <tr key={r.accountCode} className="hover:bg-slate-50/70">
                    <td className="px-4 py-2 font-mono text-slate-700">{r.accountCode}</td>
                    <td className="px-3 py-2 font-medium text-slate-900">{r.accountName}</td>
                    <td className="px-3 py-2 capitalize text-slate-500">{r.category}</td>
                    <td className="px-3 py-2 text-right tabular-nums text-slate-700">
                      {formatMoney(r.debitTotal, store.currency)}
                    </td>
                    <td className="px-3 py-2 text-right tabular-nums text-slate-700">
                      {formatMoney(r.creditTotal, store.currency)}
                    </td>
                    <td className="px-4 py-2 text-right tabular-nums font-semibold text-slate-900">
                      {formatMoney(r.netBalance, store.currency)}
                    </td>
                  </tr>
                ))
              )}
              {report.trialBalance.length > 0 && (
                <tr className="bg-slate-50 font-semibold text-slate-900 border-t border-slate-200">
                  <td colSpan={3} className="px-4 py-2.5">
                    Total (Must Balance)
                  </td>
                  <td className="px-3 py-2.5 text-right tabular-nums">
                    {formatMoney(report.glTotalDebit, store.currency)}
                  </td>
                  <td className="px-3 py-2.5 text-right tabular-nums">
                    {formatMoney(report.glTotalCredit, store.currency)}
                  </td>
                  <td
                    className={`px-4 py-2.5 text-right tabular-nums ${
                      report.glImbalance === 0 ? 'text-emerald-700' : 'text-rose-700'
                    }`}
                  >
                    Δ {formatMoney(report.glImbalance, store.currency)}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Immutable Journal Entries Ledger */}
      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        <div className="px-4 py-3 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-semibold text-slate-900">Immutable Journal Entries</h3>
            <p className="text-xs text-slate-500">
              Updates and deletes are blocked at the security-rules layer. Corrections require a reversal entry.
            </p>
          </div>
          <select
            value={typeFilter}
            onChange={(e) => setTypeFilter(e.target.value)}
            className="px-2.5 py-1.5 text-xs bg-white border border-slate-200 rounded-lg text-slate-700"
          >
            <option value="all">All Entry Types</option>
            {Object.entries(ENTRY_TYPE_LABELS).map(([k, label]) => (
              <option key={k} value={k}>
                {label}
              </option>
            ))}
          </select>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead className="bg-slate-50 text-slate-600 border-b border-slate-200">
              <tr>
                <th className="w-8 px-3 py-2.5" />
                <th className="text-left font-medium px-2 py-2.5">JE No</th>
                <th className="text-left font-medium px-3 py-2.5">Date</th>
                <th className="text-left font-medium px-3 py-2.5">Type</th>
                <th className="text-left font-medium px-3 py-2.5">Ref</th>
                <th className="text-left font-medium px-3 py-2.5">Memo</th>
                <th className="text-right font-medium px-3 py-2.5">DR = CR</th>
                <th className="text-right font-medium px-4 py-2.5">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {filteredEntries.length === 0 ? (
                <tr>
                  <td colSpan={8} className="px-4 py-8 text-center text-slate-400">
                    No matching journal entries found.
                  </td>
                </tr>
              ) : (
                filteredEntries.map((je) => {
                  const isExpanded = expandedId === je.id;
                  const alreadyReversed = reversedIds.has(je.id);
                  const balanced = je.totalDebit === je.totalCredit;
                  return (
                    <Fragment key={je.id}>
                      <tr className="hover:bg-slate-50/70">
                        <td className="px-3 py-2">
                          <button
                            type="button"
                            onClick={() => setExpandedId(isExpanded ? null : je.id)}
                            className="p-0.5 text-slate-400 hover:text-slate-700 cursor-pointer"
                            aria-label="Toggle journal lines"
                          >
                            {isExpanded ? (
                              <ChevronDown className="w-3.5 h-3.5" />
                            ) : (
                              <ChevronRight className="w-3.5 h-3.5" />
                            )}
                          </button>
                        </td>
                        <td className="px-2 py-2 font-mono text-slate-800 whitespace-nowrap">{je.entryNo}</td>
                        <td className="px-3 py-2 text-slate-600 whitespace-nowrap">{je.entryDate}</td>
                        <td className="px-3 py-2 whitespace-nowrap">
                          <span
                            className={`inline-block px-2 py-0.5 rounded-md text-[10px] font-medium border ${
                              je.status === 'reversal'
                                ? 'bg-amber-50 text-amber-800 border-amber-200'
                                : 'bg-teal-50 text-teal-800 border-teal-200'
                            }`}
                          >
                            {ENTRY_TYPE_LABELS[je.entryType] || je.entryType}
                          </span>
                        </td>
                        <td className="px-3 py-2 font-mono text-slate-600 whitespace-nowrap">{je.refNo}</td>
                        <td className="px-3 py-2 text-slate-700 max-w-xs truncate" title={je.memo}>
                          {je.memo}
                        </td>
                        <td
                          className={`px-3 py-2 text-right tabular-nums font-semibold whitespace-nowrap ${
                            balanced ? 'text-slate-900' : 'text-rose-700'
                          }`}
                        >
                          {formatMoney(je.totalDebit, store.currency)}
                        </td>
                        <td className="px-4 py-2 text-right whitespace-nowrap">
                          {canReverse && je.status === 'posted' && !alreadyReversed ? (
                            <button
                              type="button"
                              onClick={() => {
                                setReverseTarget(je);
                                setReverseReason('');
                                setReverseError(null);
                              }}
                              className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium text-amber-800 bg-amber-50 hover:bg-amber-100 border border-amber-200 rounded-md cursor-pointer"
                            >
                              <RotateCcw className="w-3 h-3" />
                              Reverse
                            </button>
                          ) : alreadyReversed ? (
                            <span className="text-[11px] text-slate-400">Reversed</span>
                          ) : (
                            <span className="text-[11px] text-slate-400">Locked</span>
                          )}
                        </td>
                      </tr>
                      {isExpanded && (
                        <tr key={`${je.id}-lines`} className="bg-slate-50/70">
                          <td colSpan={8} className="px-8 py-2.5">
                            <table className="w-full text-[11px]">
                              <thead>
                                <tr className="text-slate-500 border-b border-slate-200">
                                  <th className="text-left py-1 font-medium">Account</th>
                                  <th className="text-left py-1 font-medium">Line Memo</th>
                                  <th className="text-right py-1 font-medium">Debit</th>
                                  <th className="text-right py-1 font-medium">Credit</th>
                                </tr>
                              </thead>
                              <tbody className="divide-y divide-slate-100">
                                {(je.lines || []).map((ln, idx) => (
                                  <tr key={`${je.id}-${idx}`}>
                                    <td className="py-1 font-mono text-slate-800">
                                      {ln.accountCode} · <span className="font-sans">{ln.accountName}</span>
                                    </td>
                                    <td className="py-1 text-slate-500">{ln.memo || '—'}</td>
                                    <td className="py-1 text-right tabular-nums text-slate-800">
                                      {ln.debit > 0 ? formatMoney(ln.debit, store.currency) : '—'}
                                    </td>
                                    <td className="py-1 text-right tabular-nums text-slate-800">
                                      {ln.credit > 0 ? formatMoney(ln.credit, store.currency) : '—'}
                                    </td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Reversal Confirmation Modal */}
      {reverseTarget && (
        <div className="fixed inset-0 z-50 bg-slate-900/40 flex items-center justify-center p-4">
          <div className="bg-white rounded-xl border border-slate-200 shadow-xl w-full max-w-md p-5 space-y-4">
            <div className="flex items-start justify-between gap-2">
              <div>
                <h4 className="text-sm font-semibold text-slate-900">
                  Post Reversal for {reverseTarget.entryNo}
                </h4>
                <p className="text-xs text-slate-500 mt-0.5">
                  This creates a new mirror-image entry ({formatMoney(reverseTarget.totalDebit, store.currency)}) without altering or deleting the original posted entry.
                </p>
              </div>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">
                Audit Reason (required)
              </label>
              <textarea
                value={reverseReason}
                onChange={(e) => setReverseReason(e.target.value)}
                rows={3}
                maxLength={200}
                placeholder="Describe why this posted entry is being reversed..."
                className="w-full px-3 py-2 text-xs border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-teal-600/30"
              />
            </div>
            {reverseError && (
              <div className="text-xs text-rose-700 bg-rose-50 border border-rose-200 rounded-lg px-3 py-2">
                {reverseError}
              </div>
            )}
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setReverseTarget(null)}
                disabled={Boolean(reversingId)}
                className="px-3 py-1.5 text-xs font-medium text-slate-600 bg-white border border-slate-200 rounded-lg hover:bg-slate-50 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleConfirmReverse}
                disabled={Boolean(reversingId)}
                className="px-3.5 py-1.5 text-xs font-semibold text-white bg-amber-700 hover:bg-amber-800 rounded-lg cursor-pointer disabled:opacity-50"
              >
                {reversingId ? 'Posting...' : 'Post Immutable Reversal'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
