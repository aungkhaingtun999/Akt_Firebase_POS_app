import { useEffect, useState } from 'react';
import { Printer, ShieldCheck, X } from 'lucide-react';
import { formatMoney } from '../../lib/format';
import {
  PO_COST_POLICY_LABELS,
  PO_STATUS_LABELS,
  PO_VARIANCE_REASON_LABELS,
  lineHasDiscrepancy,
  type PoAuditLogEntry,
  type PurchaseOrder,
} from '../../lib/purchaseOrder';
import { fetchPoAuditLogs } from '../../services/purchaseOrderService';
import type { StoreSettings } from '../../types/erp';

export type PoPrintSheet = 'po' | 'grn' | 'variance' | 'audit';
export type PoPrintPaper = 'a4' | 'thermal';

interface PoPrintModalProps {
  store: StoreSettings;
  po: PurchaseOrder;
  initialSheet?: PoPrintSheet;
  onClose: () => void;
}

const SHEET_TABS: { id: PoPrintSheet; label: string }[] = [
  { id: 'po', label: 'Purchase Order (PO)' },
  { id: 'grn', label: 'Goods Receipt Note (GRN)' },
  { id: 'variance', label: 'Variance / Discrepancy' },
  { id: 'audit', label: 'Maker–Checker Audit' },
];

function fmtTime(ms?: number): string {
  if (!ms) return '—';
  return new Date(ms).toLocaleString();
}

export function PoPrintModal({ store, po, initialSheet = 'po', onClose }: PoPrintModalProps) {
  const [sheet, setSheet] = useState<PoPrintSheet>(initialSheet);
  const [paper, setPaper] = useState<PoPrintPaper>('a4');
  const [auditLogs, setAuditLogs] = useState<PoAuditLogEntry[]>([]);
  const [loadingAudit, setLoadingAudit] = useState(false);

  useEffect(() => {
    let active = true;
    setLoadingAudit(true);
    fetchPoAuditLogs(store.id, po.id)
      .then((logs) => {
        if (active) setAuditLogs(logs);
      })
      .catch(() => {
        if (active) setAuditLogs([]);
      })
      .finally(() => {
        if (active) setLoadingAudit(false);
      });
    return () => {
      active = false;
    };
  }, [store.id, po.id]);

  const discrepantLines = po.items.filter(lineHasDiscrepancy);
  const totalOrderedUnits = po.items.reduce((s, l) => s + (l.orderedQty || 0), 0);
  const totalReceivedUnits = po.items.reduce((s, l) => s + (l.receivedQty || 0), 0);
  const totalBonusUnits = po.items.reduce((s, l) => s + (l.bonusQty || 0), 0);

  const handlePrint = () => {
    window.print();
  };

  const isThermal = paper === 'thermal';

  return (
    <div className="fixed inset-0 z-50 flex flex-col bg-slate-900/60 print:static print:bg-white">
      {/* Toolbar (hidden when printing) */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 bg-white px-5 py-3 shadow-xs print:hidden">
        <div className="flex flex-wrap items-center gap-1.5">
          {SHEET_TABS.map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => setSheet(t.id)}
              className={`rounded-lg px-3 py-1.5 text-xs font-semibold transition ${
                sheet === t.id
                  ? 'bg-slate-900 text-white'
                  : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-2">
          <div className="flex rounded-lg border border-slate-300 bg-slate-50 p-0.5 text-xs font-semibold">
            <button
              type="button"
              onClick={() => setPaper('a4')}
              className={`rounded px-2.5 py-1 ${paper === 'a4' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-500'}`}
            >
              A4
            </button>
            <button
              type="button"
              onClick={() => setPaper('thermal')}
              className={`rounded px-2.5 py-1 ${paper === 'thermal' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-500'}`}
            >
              Thermal 80mm
            </button>
          </div>
          <button
            type="button"
            onClick={handlePrint}
            className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700"
          >
            <Printer className="h-4 w-4" />
            Print / Save PDF
          </button>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-800"
          >
            <X className="h-5 w-5" />
          </button>
        </div>
      </div>

      {/* Scrollable Preview Surface */}
      <div className="flex-1 overflow-y-auto p-6 print:overflow-visible print:p-0">
        <div
          className={`mx-auto bg-white text-slate-900 shadow-xl print:shadow-none ${
            isThermal ? 'max-w-[302px] p-4 text-[11px] font-mono' : 'max-w-[210mm] p-8 text-xs'
          }`}
        >
          {/* Document Header */}
          <div className={`border-b border-slate-300 pb-3 ${isThermal ? 'text-center' : 'flex items-start justify-between gap-4'}`}>
            <div>
              <div className={isThermal ? 'text-sm font-bold' : 'text-xl font-extrabold tracking-tight'}>
                {store.name}
              </div>
              {store.address && <div className="text-slate-600">{store.address}</div>}
              {store.phone && <div className="text-slate-600">Tel: {store.phone}</div>}
            </div>
            <div className={isThermal ? 'mt-2 border-t border-dashed border-slate-300 pt-2' : 'text-right'}>
              <div className={`font-bold uppercase tracking-wider text-slate-800 ${isThermal ? 'text-xs' : 'text-base'}`}>
                {sheet === 'po' && (po.status === 'draft' ? 'Draft Purchase Order' : 'Purchase Order')}
                {sheet === 'grn' && 'Goods Receipt Note (GRN)'}
                {sheet === 'variance' && 'Variance / Discrepancy Report'}
                {sheet === 'audit' && 'Maker–Checker Audit Sheet'}
              </div>
              <div className="mt-0.5 font-mono font-semibold">{po.poNumber}</div>
              {po.grnNumber && <div className="font-mono text-slate-600">GRN: {po.grnNumber}</div>}
              <div className="text-slate-500">Status: {PO_STATUS_LABELS[po.status]} · Rev {po.revision}</div>
            </div>
          </div>

          {/* Parties & Metadata */}
          <div className={`mt-3 grid gap-2 border-b border-slate-200 pb-3 ${isThermal ? 'grid-cols-1' : 'grid-cols-3'}`}>
            <div>
              <div className="text-[10px] font-bold uppercase text-slate-400">Supplier</div>
              <div className="font-semibold">{po.supplierName}</div>
              {po.supplierInvoiceNo && <div className="text-slate-600">Inv: {po.supplierInvoiceNo}</div>}
            </div>
            <div>
              <div className="text-[10px] font-bold uppercase text-slate-400">Warehouse & Policy</div>
              <div className="font-semibold">{po.warehouseName || po.warehouseId}</div>
              <div className="text-slate-600">{PO_COST_POLICY_LABELS[po.costPolicy]}</div>
            </div>
            <div className={isThermal ? '' : 'text-right'}>
              <div className="text-[10px] font-bold uppercase text-slate-400">Dates & Source</div>
              <div>Created: {fmtTime(po.createdAtMs)}</div>
              {po.expectedDate && <div className="text-slate-600">Expected: {po.expectedDate}</div>}
              <div className="text-slate-500">
                {po.sourceType === 'bulk_import' ? `Import (${po.importFileName || 'Excel/CSV'})` : 'Manual Entry'}
              </div>
            </div>
          </div>

          {/* SHEET: PO / GRN */}
          {(sheet === 'po' || sheet === 'grn') && (
            <div className="mt-4">
              <table className="w-full border-collapse text-left">
                <thead>
                  <tr className="border-b-2 border-slate-800 text-[10px] uppercase">
                    <th className="py-1.5 pr-2">Item / SKU</th>
                    <th className="py-1.5 px-1 text-right">{sheet === 'po' ? 'Qty' : 'Ord'}</th>
                    {sheet === 'grn' && <th className="py-1.5 px-1 text-right">Rcv</th>}
                    {sheet === 'grn' && !isThermal && <th className="py-1.5 px-1 text-right">FOC</th>}
                    <th className="py-1.5 px-1 text-right">Cost</th>
                    <th className="py-1.5 pl-1 text-right">Total</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200">
                  {po.items.map((ln) => {
                    const qty = sheet === 'po' ? ln.orderedQty : ln.receivedQty;
                    const cost = sheet === 'po' ? ln.unitCostOrdered : ln.unitCostReceived;
                    return (
                      <tr key={ln.lineId}>
                        <td className="py-1.5 pr-2">
                          <div className="font-medium">{ln.productName}</div>
                          <div className="text-[10px] text-slate-500">
                            {ln.sku}
                            {ln.batchNo ? ` · B:${ln.batchNo}` : ''}
                            {ln.expiryDate ? ` · Exp:${ln.expiryDate}` : ''}
                            {ln.isNewProduct ? ' · [NEW]' : ''}
                            {ln.isExtraItem ? ' · [EXTRA]' : ''}
                          </div>
                        </td>
                        <td className="py-1.5 px-1 text-right">{ln.orderedQty}</td>
                        {sheet === 'grn' && <td className="py-1.5 px-1 text-right font-semibold">{ln.receivedQty}</td>}
                        {sheet === 'grn' && !isThermal && (
                          <td className="py-1.5 px-1 text-right text-sky-700">{ln.bonusQty || 0}</td>
                        )}
                        <td className="py-1.5 px-1 text-right">{formatMoney(cost, store.currency)}</td>
                        <td className="py-1.5 pl-1 text-right font-semibold">
                          {formatMoney(qty * cost, store.currency)}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>

              <div className="mt-4 flex flex-col items-end gap-1 border-t-2 border-slate-800 pt-2">
                <div className="flex w-full max-w-xs justify-between">
                  <span className="text-slate-600">Total Units (Ordered / Rcv / FOC)</span>
                  <span className="font-semibold">
                    {totalOrderedUnits} / {totalReceivedUnits} / +{totalBonusUnits}
                  </span>
                </div>
                <div className="flex w-full max-w-xs justify-between text-sm font-extrabold">
                  <span>{sheet === 'po' ? 'Ordered Total' : 'Received Total'}</span>
                  <span>{formatMoney(sheet === 'po' ? po.orderedTotal : po.receivedTotal, store.currency)}</span>
                </div>
                {sheet === 'grn' && (
                  <>
                    <div className="flex w-full max-w-xs justify-between text-slate-600">
                      <span>Paid Amount</span>
                      <span>{formatMoney(po.paidAmount, store.currency)}</span>
                    </div>
                    <div className="flex w-full max-w-xs justify-between text-slate-600">
                      <span>Balance (AP)</span>
                      <span>{formatMoney(Math.max(0, po.receivedTotal - po.paidAmount), store.currency)}</span>
                    </div>
                  </>
                )}
              </div>

              {po.note && (
                <div className="mt-3 rounded border border-slate-200 bg-slate-50 p-2 text-[11px] text-slate-700">
                  <strong>Note:</strong> {po.note}
                </div>
              )}

              {/* Signature Lines */}
              <div className={`mt-8 grid gap-6 ${isThermal ? 'grid-cols-1' : 'grid-cols-3'}`}>
                <div className="border-t border-slate-400 pt-1.5 text-center">
                  <div className="font-semibold">{po.makerName}</div>
                  <div className="text-[10px] text-slate-500">Maker / Prepared By</div>
                </div>
                <div className="border-t border-slate-400 pt-1.5 text-center">
                  <div className="font-semibold">{po.checkerName || '________________'}</div>
                  <div className="text-[10px] text-slate-500">Checker / Approved By</div>
                </div>
                <div className="border-t border-slate-400 pt-1.5 text-center">
                  <div className="font-semibold">{po.receiveCheckerName || '________________'}</div>
                  <div className="text-[10px] text-slate-500">Received & Posted By</div>
                </div>
              </div>
            </div>
          )}

          {/* SHEET: VARIANCE */}
          {sheet === 'variance' && (
            <div className="mt-4 space-y-3">
              {discrepantLines.length === 0 ? (
                <div className="rounded-lg border border-emerald-200 bg-emerald-50 p-4 text-center font-semibold text-emerald-800">
                  No variances or discrepancies detected. Received quantities and costs match the Purchase Order 100%.
                </div>
              ) : (
                <table className="w-full border-collapse text-left">
                  <thead>
                    <tr className="border-b-2 border-slate-800 text-[10px] uppercase">
                      <th className="py-1.5 pr-2">Item</th>
                      <th className="py-1.5 px-1 text-right">Ord</th>
                      <th className="py-1.5 px-1 text-right">Rcv</th>
                      <th className="py-1.5 px-1 text-right">Diff</th>
                      <th className="py-1.5 px-1 text-right">Cost Δ</th>
                      <th className="py-1.5 pl-2">Reason / Note</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200">
                    {discrepantLines.map((ln) => {
                      const qtyDiff = ln.receivedQty - ln.orderedQty;
                      const costDiff = ln.unitCostReceived - ln.unitCostOrdered;
                      return (
                        <tr key={ln.lineId}>
                          <td className="py-1.5 pr-2">
                            <div className="font-semibold">{ln.productName}</div>
                            <div className="text-[10px] text-slate-500">
                              {ln.sku} {ln.isExtraItem ? '[EXTRA]' : ''} {ln.bonusQty > 0 ? `[+${ln.bonusQty} FOC]` : ''}
                            </div>
                          </td>
                          <td className="py-1.5 px-1 text-right">{ln.orderedQty}</td>
                          <td className="py-1.5 px-1 text-right font-semibold">{ln.receivedQty}</td>
                          <td className={`py-1.5 px-1 text-right font-bold ${qtyDiff < 0 ? 'text-rose-700' : qtyDiff > 0 ? 'text-amber-700' : ''}`}>
                            {qtyDiff > 0 ? `+${qtyDiff}` : qtyDiff}
                          </td>
                          <td className="py-1.5 px-1 text-right">
                            {costDiff !== 0 ? (costDiff > 0 ? `+${formatMoney(costDiff, store.currency)}` : formatMoney(costDiff, store.currency)) : '—'}
                          </td>
                          <td className="py-1.5 pl-2">
                            <div className="font-semibold">{PO_VARIANCE_REASON_LABELS[ln.varianceReason]}</div>
                            {ln.varianceNote && <div className="text-[10px] text-slate-600">{ln.varianceNote}</div>}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}
              <div className="rounded border border-slate-200 bg-slate-50 p-3 flex flex-wrap justify-between gap-2">
                <span>Ordered Value: <strong>{formatMoney(po.orderedTotal, store.currency)}</strong></span>
                <span>Received Value: <strong>{formatMoney(po.receivedTotal, store.currency)}</strong></span>
                <span>
                  Net Value Variance:{' '}
                  <strong>{formatMoney(po.receivedTotal - po.orderedTotal, store.currency)}</strong>
                </span>
              </div>
            </div>
          )}

          {/* SHEET: AUDIT */}
          {sheet === 'audit' && (
            <div className="mt-4 space-y-4">
              <div className="grid grid-cols-1 gap-2 rounded-lg border border-slate-200 bg-slate-50 p-3 sm:grid-cols-2">
                <div>
                  <div className="text-[10px] font-bold uppercase text-slate-400">PO Maker</div>
                  <div className="font-semibold">{po.makerName}</div>
                  <div className="text-[10px] text-slate-500">{po.makerEmail || po.makerId}</div>
                </div>
                <div>
                  <div className="text-[10px] font-bold uppercase text-slate-400">PO Checker</div>
                  <div className="font-semibold">{po.checkerName || 'Pending'}</div>
                  <div className="text-[10px] text-slate-500">
                    {po.checkedAtMs ? fmtTime(po.checkedAtMs) : 'Not checked yet'}
                    {po.adminOverride && (
                      <span className="ml-1.5 rounded bg-amber-200 px-1 py-0.5 font-bold text-amber-900">
                        ADMIN OVERRIDE
                      </span>
                    )}
                  </div>
                  {po.overrideReason && (
                    <div className="text-[10px] text-amber-800">Reason: {po.overrideReason}</div>
                  )}
                </div>
                <div>
                  <div className="text-[10px] font-bold uppercase text-slate-400">Receive Checker / Poster</div>
                  <div className="font-semibold">{po.receiveCheckerName || 'Pending'}</div>
                  <div className="text-[10px] text-slate-500">
                    {po.receiveCheckedAtMs ? fmtTime(po.receiveCheckedAtMs) : 'Not posted yet'}
                    {po.receiveAdminOverride && (
                      <span className="ml-1.5 rounded bg-amber-200 px-1 py-0.5 font-bold text-amber-900">
                        ADMIN OVERRIDE
                      </span>
                    )}
                  </div>
                  {po.receiveOverrideReason && (
                    <div className="text-[10px] text-amber-800">Reason: {po.receiveOverrideReason}</div>
                  )}
                </div>
                <div>
                  <div className="text-[10px] font-bold uppercase text-slate-400">Idempotency & Integrity</div>
                  <div className="font-mono text-[10px] break-all">{po.idempotencyKey || 'Not posted yet'}</div>
                  <div className="text-[10px] text-slate-500">
                    Posted At: {fmtTime(po.postedAtMs)} · Policy: {po.costPolicy.toUpperCase()}
                  </div>
                </div>
              </div>

              <div>
                <div className="mb-1.5 flex items-center gap-1.5 text-[11px] font-bold uppercase text-slate-600">
                  <ShieldCheck className="h-3.5 w-3.5 text-emerald-600" />
                  Immutable PO Audit Trail ({auditLogs.length})
                </div>
                {loadingAudit ? (
                  <div className="py-4 text-center text-slate-500">Loading audit logs...</div>
                ) : (
                  <table className="w-full border-collapse text-left text-[11px]">
                    <thead>
                      <tr className="border-b-2 border-slate-800 text-[10px] uppercase">
                        <th className="py-1 pr-2">Time</th>
                        <th className="py-1 px-1">Action</th>
                        <th className="py-1 px-1">Status</th>
                        <th className="py-1 px-1">Actor</th>
                        <th className="py-1 pl-1">Comment</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-200">
                      {auditLogs.map((log) => (
                        <tr key={log.id}>
                          <td className="py-1 pr-2 whitespace-nowrap text-slate-500">
                            {new Date(log.createdAtMs).toLocaleString()}
                          </td>
                          <td className="py-1 px-1 font-semibold">
                            {log.action}
                            {log.adminOverride && (
                              <span className="ml-1 rounded bg-amber-200 px-1 text-[9px] font-bold text-amber-900">
                                OVR
                              </span>
                            )}
                          </td>
                          <td className="py-1 px-1 font-mono text-[10px]">
                            {log.fromStatus ? `${log.fromStatus} → ` : ''}
                            {log.toStatus}
                          </td>
                          <td className="py-1 px-1">{log.actorName}</td>
                          <td className="py-1 pl-1 text-slate-600">{log.comment || '—'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            </div>
          )}

          {/* Footer */}
          <div className="mt-6 border-t border-dashed border-slate-300 pt-2 text-center text-[10px] text-slate-400">
            Generated by {store.name} · {PO_STATUS_LABELS[po.status]} · Zero stock mutation prior to atomic GRN posting
          </div>
        </div>
      </div>
    </div>
  );
}
