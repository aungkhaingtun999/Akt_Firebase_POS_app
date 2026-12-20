import { useMemo, useState } from 'react';
import { Download, Printer, RotateCcw, Search, X } from 'lucide-react';
import { useCriticalAction } from '../components/CriticalActionModal';
import {
  PAYMENT_METHOD_LABELS,
  exportToCsv,
  formatMoney,
  formatTimestamp,
} from '../lib/format';
import { useReadOnly } from '../lib/readOnly';
import { processRefund } from '../services/erpService';
import type { Product, Refund, RefundItem, Sale, StoreSettings } from '../types/erp';

interface SalesViewProps {
  store: StoreSettings;
  sales: Sale[];
  refunds: Refund[];
  products: Product[];
  onViewReceipt: (sale: Sale) => void;
}

export function SalesView({
  store,
  sales,
  refunds,
  products,
  onViewReceipt,
}: SalesViewProps) {
  const confirmAction = useCriticalAction();
  const readOnly = useReadOnly();
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'completed' | 'partial_refund' | 'refunded'>('all');
  const [refundTarget, setRefundTarget] = useState<Sale | null>(null);
  const [refundQty, setRefundQty] = useState<Record<string, number>>({});
  const [restock, setRestock] = useState(true);
  const [reason, setReason] = useState('');
  const [processing, setProcessing] = useState(false);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return sales.filter((s) => {
      if (statusFilter !== 'all' && s.status !== statusFilter) return false;
      if (!q) return true;
      return (
        s.invoiceNo.toLowerCase().includes(q) ||
        (s.customerName?.toLowerCase().includes(q) ?? false) ||
        PAYMENT_METHOD_LABELS[s.paymentMethod].toLowerCase().includes(q)
      );
    });
  }, [sales, search, statusFilter]);

  const openRefund = (sale: Sale) => {
    const initial: Record<string, number> = {};
    for (const item of sale.items) initial[item.productId] = item.qty;
    setRefundQty(initial);
    setRestock(true);
    setReason('');
    setRefundTarget(sale);
  };

  const refundTotalPreview = useMemo(() => {
    if (!refundTarget) return 0;
    return refundTarget.items.reduce((acc, item) => {
      const q = Math.min(item.qty, Math.max(0, refundQty[item.productId] ?? 0));
      const perUnit = item.qty > 0 ? item.lineTotal / item.qty : item.unitPrice;
      return acc + q * perUnit;
    }, 0);
  }, [refundTarget, refundQty]);

  const handleRefundSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (readOnly || !refundTarget) return;
    const items: RefundItem[] = refundTarget.items
      .map((item) => {
        const q = Math.min(item.qty, Math.max(0, refundQty[item.productId] ?? 0));
        if (q <= 0) return null;
        const perUnit = item.qty > 0 ? item.lineTotal / item.qty : item.unitPrice;
        return {
          productId: item.productId,
          name: item.name,
          qty: q,
          unitPrice: Math.round(perUnit),
          amount: Math.round(q * perUnit),
        };
      })
      .filter((x): x is RefundItem => x !== null);

    if (items.length === 0) return;
    const totalRefundAmount = items.reduce((acc, i) => acc + i.amount, 0);
    const check = await confirmAction({
      severity: 'critical',
      title: `Issue Refund: ${refundTarget.invoiceNo}`,
      description: 'Refunding reverses revenue and gross profit permanently and records a refund entry in the immutable audit log.',
      target: `${refundTarget.invoiceNo} (${items.length} item${items.length === 1 ? '' : 's'})`,
      action: 'PROCESS_REFUND',
      entity: 'sale',
      storeId: store.id,
      beforeAfter: `refund=${formatMoney(totalRefundAmount, store.currency)}, restock=${restock ? 'yes' : 'no'}`,
      requireKeyword: 'REFUND',
      confirmLabel: 'Approve Refund',
    });
    if (!check.confirmed) return;

    const finalReason = reason.trim() ? `${reason.trim()} — ${check.comment}` : check.comment;
    setProcessing(true);
    try {
      await processRefund({
        storeId: store.id,
        sale: refundTarget,
        products,
        refundItems: items,
        restock,
        reason: finalReason,
      });
      setRefundTarget(null);
    } finally {
      setProcessing(false);
    }
  };

  return (
    <div className="space-y-4">
      <div className="bg-white border border-slate-200 rounded-xl p-4 flex flex-col md:flex-row md:items-center justify-between gap-3">
        <div className="flex flex-col sm:flex-row gap-2.5 flex-1">
          <div className="relative flex-1 max-w-md">
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search invoice, customer, payment..."
              className="w-full pl-9 pr-3 py-2 text-sm bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:border-teal-700"
            />
          </div>
          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value as typeof statusFilter)}
            className="px-3 py-2 text-sm bg-slate-50 border border-slate-200 rounded-lg"
          >
            <option value="all">All Statuses</option>
            <option value="completed">Completed</option>
            <option value="partial_refund">Partial Refund</option>
            <option value="refunded">Refunded</option>
          </select>
        </div>
        <button
          onClick={() =>
            exportToCsv(
              'akt_a_ss-sales.csv',
              ['Invoice', 'Date', 'Customer', 'Payment', 'Subtotal', 'Discount', 'Tax', 'Total', 'COGS', 'Gross Profit', 'Refunded', 'Status'],
              filtered.map((s) => [
                s.invoiceNo,
                s.saleDate,
                s.customerName || 'Walk-in',
                PAYMENT_METHOD_LABELS[s.paymentMethod],
                s.subtotal,
                s.discountAmount,
                s.taxAmount,
                s.total,
                s.totalCogs,
                s.grossProfit,
                s.refundedAmount,
                s.status,
              ]),
            )
          }
          className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg whitespace-nowrap cursor-pointer"
        >
          <Download className="w-3.5 h-3.5" />
          <span>Export CSV</span>
        </button>
      </div>

      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-medium text-slate-500">
                <th className="text-left px-4 py-2.5">Invoice</th>
                <th className="text-left px-4 py-2.5">Date</th>
                <th className="text-left px-4 py-2.5">Customer</th>
                <th className="text-left px-4 py-2.5">Payment</th>
                <th className="text-left px-4 py-2.5">Status</th>
                <th className="text-right px-4 py-2.5">Total</th>
                <th className="text-right px-4 py-2.5">FIFO COGS</th>
                <th className="text-right px-4 py-2.5">Profit</th>
                <th className="text-right px-4 py-2.5">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {filtered.length === 0 ? (
                <tr>
                  <td colSpan={9} className="py-14 text-center text-xs text-slate-500">
                    No matching sales invoices.
                  </td>
                </tr>
              ) : (
                filtered.map((s) => (
                  <tr key={s.id} className="hover:bg-slate-50/70">
                    <td className="px-4 py-3 font-mono text-xs font-medium text-slate-900">
                      {s.invoiceNo}
                    </td>
                    <td className="px-4 py-3 text-xs text-slate-600 tabular-nums">{s.saleDate}</td>
                    <td className="px-4 py-3 text-xs text-slate-700">
                      {s.customerName || 'Walk-in'}
                    </td>
                    <td className="px-4 py-3 text-xs text-slate-600">
                      {PAYMENT_METHOD_LABELS[s.paymentMethod]}
                    </td>
                    <td className="px-4 py-3 text-xs font-medium">
                      <span
                        className={
                          s.status === 'completed'
                            ? 'text-emerald-700'
                            : s.status === 'partial_refund'
                              ? 'text-amber-700'
                              : 'text-red-700'
                        }
                      >
                        {s.status === 'completed'
                          ? 'Completed'
                          : s.status === 'partial_refund'
                            ? `Partial (-${formatMoney(s.refundedAmount, store.currency)})`
                            : 'Refunded'}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-right font-mono text-xs tabular-nums font-medium text-slate-900">
                      {formatMoney(s.total, store.currency)}
                    </td>
                    <td className="px-4 py-3 text-right font-mono text-xs tabular-nums text-slate-500">
                      {formatMoney(s.totalCogs, store.currency)}
                    </td>
                    <td className="px-4 py-3 text-right font-mono text-xs tabular-nums text-emerald-700">
                      {formatMoney(s.grossProfit, store.currency)}
                    </td>
                    <td className="px-4 py-3 text-right">
                      <div className="inline-flex items-center gap-1">
                        <button
                          onClick={() => onViewReceipt(s)}
                          title="Print receipt"
                          className="p-1.5 text-slate-600 hover:text-slate-900 rounded cursor-pointer"
                        >
                          <Printer className="w-3.5 h-3.5" />
                        </button>
                        {!readOnly && s.status !== 'refunded' && (
                          <button
                            onClick={() => openRefund(s)}
                            title="Issue refund"
                            className="p-1.5 text-slate-500 hover:text-red-700 rounded cursor-pointer"
                          >
                            <RotateCcw className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {refunds.length > 0 && (
        <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
          <div className="px-5 py-3.5 border-b border-slate-200 text-sm font-semibold text-slate-900">
            Refund History ({refunds.length})
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-medium text-slate-500">
                  <th className="text-left px-4 py-2.5">Invoice</th>
                  <th className="text-left px-4 py-2.5">Reason</th>
                  <th className="text-left px-4 py-2.5">Restocked</th>
                  <th className="text-right px-4 py-2.5">Amount</th>
                  <th className="text-right px-4 py-2.5">Date</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {refunds.map((r) => (
                  <tr key={r.id}>
                    <td className="px-4 py-2.5 font-mono text-xs text-slate-900">{r.invoiceNo}</td>
                    <td className="px-4 py-2.5 text-xs text-slate-600">{r.reason}</td>
                    <td className="px-4 py-2.5 text-xs text-slate-600">{r.restock ? 'Yes' : 'No'}</td>
                    <td className="px-4 py-2.5 text-right font-mono text-xs tabular-nums text-red-700 font-medium">
                      -{formatMoney(r.refundAmount, store.currency)}
                    </td>
                    <td className="px-4 py-2.5 text-right text-xs text-slate-500 tabular-nums">
                      {formatTimestamp(r.createdAt)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {refundTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
          <form
            onSubmit={handleRefundSubmit}
            className="bg-white border border-slate-200 rounded-xl w-full max-w-md overflow-hidden"
          >
            <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between">
              <h3 className="text-sm font-semibold text-slate-900">
                Refund {refundTarget.invoiceNo}
              </h3>
              <button
                type="button"
                onClick={() => setRefundTarget(null)}
                className="p-1 text-slate-500 hover:text-slate-900 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-5 space-y-4 text-xs">
              <div className="divide-y divide-slate-100 border border-slate-200 rounded-lg">
                {refundTarget.items.map((item) => (
                  <div key={item.productId} className="p-3 flex items-center justify-between gap-3">
                    <div>
                      <div className="font-medium text-slate-900">{item.name}</div>
                      <div className="text-slate-500">Sold qty: {item.qty}</div>
                    </div>
                    <input
                      type="number"
                      min={0}
                      max={item.qty}
                      value={refundQty[item.productId] ?? 0}
                      onChange={(e) =>
                        setRefundQty({
                          ...refundQty,
                          [item.productId]: Math.min(
                            item.qty,
                            Math.max(0, Number(e.target.value) || 0),
                          ),
                        })
                      }
                      className="w-16 px-2 py-1 text-right font-mono bg-slate-50 border border-slate-200 rounded"
                    />
                  </div>
                ))}
              </div>
              <label className="flex items-center gap-2 text-slate-700 cursor-pointer">
                <input
                  type="checkbox"
                  checked={restock}
                  onChange={(e) => setRestock(e.target.checked)}
                />
                <span>Return refunded quantities back into FIFO inventory</span>
              </label>
              <div>
                <label className="block text-slate-600 mb-1">
                  Return Note (optional — required comment asked next)
                </label>
                <input
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  placeholder="Damaged item, wrong size, customer changed mind..."
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg"
                />
              </div>
              <div className="flex justify-between items-center pt-2 border-t border-slate-200 font-semibold text-sm">
                <span>Refund Amount</span>
                <span className="font-mono text-red-700">
                  {formatMoney(refundTotalPreview, store.currency)}
                </span>
              </div>
            </div>
            <div className="px-5 py-3.5 border-t border-slate-200 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setRefundTarget(null)}
                className="px-4 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-lg cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={processing || refundTotalPreview <= 0}
                className="px-4 py-2 text-xs font-medium text-white bg-red-600 hover:bg-red-700 disabled:opacity-50 rounded-lg cursor-pointer"
              >
                {processing ? 'Processing...' : 'Confirm Refund'}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
