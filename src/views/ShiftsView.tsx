import { useMemo, useState } from 'react';
import { LockOpen, Printer, Square } from 'lucide-react';
import { useCriticalAction } from '../components/CriticalActionModal';
import { formatMoney, formatTimestamp } from '../lib/format';
import { useReadOnly } from '../lib/readOnly';
import { closeShift, openShift } from '../services/erpAdvancedService';
import type { Sale, Shift, StoreSettings } from '../types/erp';

interface ShiftsViewProps {
  store: StoreSettings;
  shifts: Shift[];
  sales: Sale[];
}

function getSaleTimestampMs(sale: Sale): number {
  const ts = sale.createdAt;
  if (ts && typeof ts === 'object' && 'seconds' in ts) {
    return (ts as { seconds: number }).seconds * 1000;
  }
  return 0;
}

export function ShiftsView({ store, shifts, sales }: ShiftsViewProps) {
  const confirmAction = useCriticalAction();
  const readOnly = useReadOnly();
  const [openingCash, setOpeningCash] = useState('100000');
  const [actualCash, setActualCash] = useState('');
  const [closeNote, setCloseNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [zReportShift, setZReportShift] = useState<Shift | null>(null);

  const sortedShifts = useMemo(
    () => [...shifts].sort((a, b) => b.openedAtMs - a.openedAtMs),
    [shifts],
  );

  const activeShift = useMemo(
    () => sortedShifts.find((s) => s.status === 'open') ?? null,
    [sortedShifts],
  );

  const { liveCashSales, liveDigitalSales } = useMemo(() => {
    if (!activeShift) return { liveCashSales: 0, liveDigitalSales: 0 };
    let cash = 0;
    let digital = 0;
    for (const s of sales) {
      if (getSaleTimestampMs(s) < activeShift.openedAtMs) continue;
      if (s.status === 'voided') continue;
      const netTotal = Math.max(0, s.total - (s.refundedAmount || 0));
      if (s.paymentMethod === 'cash') {
        cash += netTotal;
      } else if (s.paymentMethod === 'split' && s.splitPayments && s.splitPayments.length > 0) {
        const ratio = s.total > 0 ? netTotal / s.total : 0;
        const grossCash = s.splitPayments
          .filter((p) => p.method === 'cash')
          .reduce((acc, p) => acc + Math.max(0, p.amount), 0);
        const netCashCollected = Math.max(0, grossCash - (s.changeGiven || 0));
        const cappedCash = Math.min(s.total, netCashCollected);
        cash += Math.round(cappedCash * ratio);
        digital += Math.round(Math.max(0, s.total - cappedCash) * ratio);
      } else {
        digital += netTotal;
      }
    }
    return { liveCashSales: cash, liveDigitalSales: digital };
  }, [activeShift, sales]);

  const expectedCash = activeShift ? activeShift.openingCash + liveCashSales : 0;
  const countedNum = Number(actualCash);
  const liveVariance =
    activeShift && actualCash !== '' && Number.isFinite(countedNum)
      ? Math.round(countedNum - expectedCash)
      : null;

  const handleOpen = async (e: React.FormEvent) => {
    e.preventDefault();
    if (readOnly) return;
    setBusy(true);
    try {
      await openShift(store.id, Number(openingCash) || 0);
      setOpeningCash('100000');
    } finally {
      setBusy(false);
    }
  };

  const handleClose = async (e: React.FormEvent) => {
    e.preventDefault();
    if (readOnly || !activeShift) return;
    const counted = Number(actualCash) || 0;
    const variance = Math.round(counted - expectedCash);
    const hasVariance = variance !== 0;
    const check = await confirmAction({
      severity: hasVariance ? 'critical' : 'warning',
      title: hasVariance
        ? 'Close Shift with Cash Variance'
        : 'Close Register Shift & Finalize Z-Report',
      description: hasVariance
        ? 'Counted cash does not match expected drawer cash. Explain the over/short difference clearly before closing.'
        : 'Closing this shift locks cash sales totals and generates the final Z-Report.',
      target: activeShift.cashierEmail || 'Active Register Shift',
      action: hasVariance ? 'CLOSE_SHIFT_VARIANCE' : 'CLOSE_SHIFT',
      entity: 'shift',
      storeId: store.id,
      beforeAfter: `expected=${formatMoney(expectedCash, store.currency)}, counted=${formatMoney(counted, store.currency)}, variance=${variance > 0 ? '+' : ''}${formatMoney(variance, store.currency)}`,
      confirmLabel: hasVariance ? 'Close Shift with Variance' : 'Close Shift',
    });
    if (!check.confirmed) return;

    const finalNote = closeNote.trim() ? `${closeNote.trim()} — ${check.comment}` : check.comment;
    setBusy(true);
    try {
      await closeShift(
        store.id,
        activeShift,
        liveCashSales,
        counted,
        finalNote,
      );
      setZReportShift({
        ...activeShift,
        status: 'closed',
        cashSalesTotal: liveCashSales,
        expectedCash,
        actualCash: counted,
        variance,
        closedAtMs: Date.now(),
        note: finalNote,
      });
      setActualCash('');
      setCloseNote('');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-5">
      {!activeShift ? (
        readOnly ? (
          <div className="bg-white border border-slate-200 rounded-xl p-6 text-xs text-slate-500">
            No active cash register shift is open right now. (Read-only inspection mode)
          </div>
        ) : (
        <form
          onSubmit={handleOpen}
          className="bg-white border border-slate-200 rounded-xl p-6 max-w-xl space-y-4 text-xs"
        >
          <div>
            <h2 className="text-sm font-semibold text-slate-900">Open Cash Register Shift</h2>
            <p className="text-slate-500 mt-0.5">
              Enter starting cash float in the drawer to track cash sales and reconcile at closing.
            </p>
          </div>
          <div>
            <label className="block text-slate-600 mb-1">
              Opening Cash Float ({store.currency})
            </label>
            <input
              type="number"
              min={0}
              required
              value={openingCash}
              onChange={(e) => setOpeningCash(e.target.value)}
              className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg font-mono text-sm"
            />
          </div>
          <button
            type="submit"
            disabled={busy}
            className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-lg cursor-pointer"
          >
            <LockOpen className="w-3.5 h-3.5" />
            <span>{busy ? 'Opening...' : 'Start Shift'}</span>
          </button>
        </form>
        )
      ) : (
        <div className={readOnly ? 'grid grid-cols-1 gap-5' : 'grid grid-cols-1 lg:grid-cols-2 gap-5'}>
          <div className="bg-white border border-slate-200 rounded-xl p-6 space-y-4">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold text-slate-900">Active Register Shift</h2>
              <span className="text-xs font-medium text-teal-700">Open</span>
            </div>
            <div className="text-xs text-slate-500">
              Opened {formatTimestamp(activeShift.openedAtMs)} · {activeShift.cashierEmail || 'Cashier'}
            </div>
            <div className="grid grid-cols-2 gap-3 pt-2">
              <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg">
                <div className="text-[11px] text-slate-500">Opening Float</div>
                <div className="text-base font-semibold font-mono tabular-nums text-slate-900 mt-0.5">
                  {formatMoney(activeShift.openingCash, store.currency)}
                </div>
              </div>
              <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg">
                <div className="text-[11px] text-slate-500">Cash Sales</div>
                <div className="text-base font-semibold font-mono tabular-nums text-slate-900 mt-0.5">
                  {formatMoney(liveCashSales, store.currency)}
                </div>
              </div>
              <div className="p-3 bg-teal-50 border border-teal-200 rounded-lg">
                <div className="text-[11px] text-teal-800">Expected Drawer Cash</div>
                <div className="text-base font-semibold font-mono tabular-nums text-teal-900 mt-0.5">
                  {formatMoney(expectedCash, store.currency)}
                </div>
              </div>
              <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg">
                <div className="text-[11px] text-slate-500">QR / Bank / Credit Sales</div>
                <div className="text-base font-semibold font-mono tabular-nums text-slate-700 mt-0.5">
                  {formatMoney(liveDigitalSales, store.currency)}
                </div>
              </div>
            </div>
          </div>

          {!readOnly && (
          <form
            onSubmit={handleClose}
            className="bg-white border border-slate-200 rounded-xl p-6 space-y-4 text-xs"
          >
            <h2 className="text-sm font-semibold text-slate-900">Close Shift & Count Drawer</h2>
            <div>
              <label className="block text-slate-600 mb-1">
                Actual Counted Cash ({store.currency}) *
              </label>
              <input
                required
                type="number"
                min={0}
                value={actualCash}
                onChange={(e) => setActualCash(e.target.value)}
                placeholder={String(expectedCash)}
                className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg font-mono text-sm"
              />
            </div>
            {liveVariance !== null && (
              <div className="flex items-center justify-between p-3 bg-slate-50 border border-slate-200 rounded-lg">
                <span className="text-slate-600">Cash Variance (Over / Short)</span>
                <span
                  className={`font-mono font-semibold tabular-nums ${
                    liveVariance === 0
                      ? 'text-teal-700'
                      : liveVariance > 0
                        ? 'text-emerald-700'
                        : 'text-red-600'
                  }`}
                >
                  {liveVariance > 0 ? '+' : ''}
                  {formatMoney(liveVariance, store.currency)}
                </span>
              </div>
            )}
            <div>
              <label className="block text-slate-600 mb-1">Closing Note</label>
              <input
                value={closeNote}
                onChange={(e) => setCloseNote(e.target.value)}
                placeholder="Notes on cash drop or variance"
                className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg"
              />
            </div>
            <button
              type="submit"
              disabled={busy}
              className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 rounded-lg cursor-pointer"
            >
              <Square className="w-3.5 h-3.5" />
              <span>{busy ? 'Closing...' : 'Close Shift & Generate Z-Report'}</span>
            </button>
          </form>
          )}
        </div>
      )}

      {zReportShift && (
        <div className="bg-white border border-slate-200 rounded-xl p-6 max-w-md space-y-3 text-xs">
          <div className="flex items-center justify-between border-b border-slate-200 pb-3">
            <div>
              <div className="font-semibold text-sm text-slate-900">Z-Report Summary</div>
              <div className="text-slate-500">{store.name}</div>
            </div>
            <div className="flex items-center gap-2 print:hidden">
              <button
                onClick={() => window.print()}
                className="inline-flex items-center gap-1 px-2.5 py-1 border border-slate-200 rounded hover:bg-slate-50 cursor-pointer"
              >
                <Printer className="w-3.5 h-3.5" />
                <span>Print</span>
              </button>
              <button
                onClick={() => setZReportShift(null)}
                className="text-slate-400 hover:text-slate-700 cursor-pointer"
              >
                Close
              </button>
            </div>
          </div>
          <div className="space-y-1.5 font-mono tabular-nums">
            <div className="flex justify-between">
              <span className="font-sans text-slate-500">Opened</span>
              <span>{formatTimestamp(zReportShift.openedAtMs)}</span>
            </div>
            <div className="flex justify-between">
              <span className="font-sans text-slate-500">Closed</span>
              <span>{formatTimestamp(zReportShift.closedAtMs)}</span>
            </div>
            <div className="flex justify-between">
              <span className="font-sans text-slate-500">Opening Cash</span>
              <span>{formatMoney(zReportShift.openingCash, store.currency)}</span>
            </div>
            <div className="flex justify-between">
              <span className="font-sans text-slate-500">Cash Sales</span>
              <span>{formatMoney(zReportShift.cashSalesTotal, store.currency)}</span>
            </div>
            <div className="flex justify-between font-semibold border-t border-slate-200 pt-1.5">
              <span className="font-sans">Expected Cash</span>
              <span>{formatMoney(zReportShift.expectedCash, store.currency)}</span>
            </div>
            <div className="flex justify-between">
              <span className="font-sans text-slate-500">Actual Counted</span>
              <span>{formatMoney(zReportShift.actualCash ?? 0, store.currency)}</span>
            </div>
            <div className="flex justify-between font-semibold">
              <span className="font-sans">Variance</span>
              <span
                className={
                  (zReportShift.variance ?? 0) === 0
                    ? 'text-teal-700'
                    : (zReportShift.variance ?? 0) > 0
                      ? 'text-emerald-700'
                      : 'text-red-600'
                }
              >
                {(zReportShift.variance ?? 0) > 0 ? '+' : ''}
                {formatMoney(zReportShift.variance ?? 0, store.currency)}
              </span>
            </div>
          </div>
        </div>
      )}

      <div className="bg-white border border-slate-200 rounded-xl overflow-x-auto">
        <div className="px-5 py-3.5 border-b border-slate-200">
          <h3 className="text-sm font-semibold text-slate-900">Shift History</h3>
        </div>
        <table className="w-full text-xs">
          <thead className="bg-slate-50 border-b border-slate-200 text-slate-500">
            <tr>
              <th className="text-left px-4 py-2.5 font-medium">Opened</th>
              <th className="text-left px-4 py-2.5 font-medium">Status</th>
              <th className="text-right px-4 py-2.5 font-medium">Opening</th>
              <th className="text-right px-4 py-2.5 font-medium">Cash Sales</th>
              <th className="text-right px-4 py-2.5 font-medium">Expected</th>
              <th className="text-right px-4 py-2.5 font-medium">Counted</th>
              <th className="text-right px-4 py-2.5 font-medium">Variance</th>
              <th className="text-right px-4 py-2.5 font-medium">Report</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {sortedShifts.length === 0 ? (
              <tr>
                <td colSpan={8} className="px-4 py-10 text-center text-slate-400">
                  No shifts recorded yet.
                </td>
              </tr>
            ) : (
              sortedShifts.map((s) => (
                <tr key={s.id} className="hover:bg-slate-50">
                  <td className="px-4 py-2.5 text-slate-700">{formatTimestamp(s.openedAtMs)}</td>
                  <td className="px-4 py-2.5 capitalize">
                    <span className={s.status === 'open' ? 'text-teal-700 font-medium' : 'text-slate-500'}>
                      {s.status}
                    </span>
                  </td>
                  <td className="px-4 py-2.5 text-right font-mono tabular-nums">
                    {formatMoney(s.openingCash, store.currency)}
                  </td>
                  <td className="px-4 py-2.5 text-right font-mono tabular-nums">
                    {formatMoney(
                      s.status === 'open' ? liveCashSales : s.cashSalesTotal,
                      store.currency,
                    )}
                  </td>
                  <td className="px-4 py-2.5 text-right font-mono tabular-nums">
                    {formatMoney(
                      s.status === 'open' ? expectedCash : s.expectedCash,
                      store.currency,
                    )}
                  </td>
                  <td className="px-4 py-2.5 text-right font-mono tabular-nums">
                    {s.actualCash !== undefined ? formatMoney(s.actualCash, store.currency) : '—'}
                  </td>
                  <td
                    className={`px-4 py-2.5 text-right font-mono tabular-nums ${
                      (s.variance ?? 0) === 0
                        ? 'text-slate-600'
                        : (s.variance ?? 0) > 0
                          ? 'text-emerald-700'
                          : 'text-red-600'
                    }`}
                  >
                    {s.variance !== undefined
                      ? `${s.variance > 0 ? '+' : ''}${formatMoney(s.variance, store.currency)}`
                      : '—'}
                  </td>
                  <td className="px-4 py-2.5 text-right">
                    {s.status === 'closed' && (
                      <button
                        onClick={() => setZReportShift(s)}
                        className="text-teal-700 hover:underline cursor-pointer"
                      >
                        Z-Report
                      </button>
                    )}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
