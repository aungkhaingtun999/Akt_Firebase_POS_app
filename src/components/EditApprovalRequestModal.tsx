import { useMemo, useState } from 'react';
import {
  AlertTriangle,
  History,
  Loader2,
  PencilLine,
  Send,
  X,
} from 'lucide-react';
import {
  parseApprovalPayload,
  type ApprovalPayloadSnapshot,
  type BulkRetailPricePayloadSnapshot,
  type DiscountPayloadSnapshot,
  type PriceOverridePayloadSnapshot,
  type PurchaseReceivePayloadSnapshot,
  type StockAdjustPayloadSnapshot,
  type SupplierPaymentPayloadSnapshot,
  type VoidPayloadSnapshot,
} from '../lib/approvalPolicy';
import { formatMoney } from '../lib/format';
import { modifyAndResubmitApprovalRequest } from '../services/approvalService';
import type {
  ApprovalActor,
  ApprovalRequest,
  StockAdjustmentCategory,
  StoreSettings,
} from '../types/erp';

interface EditApprovalRequestModalProps {
  store: StoreSettings;
  request: ApprovalRequest;
  actor: ApprovalActor;
  onSaved: (result: {
    status: 'PENDING' | 'MODIFIED';
    revision: number;
  }) => void;
  onClose: () => void;
}

const STOCK_CATEGORIES: { value: StockAdjustmentCategory; label: string }[] = [
  { value: 'damage', label: 'Damage' },
  { value: 'write_off', label: 'Write-off' },
  { value: 'shrinkage', label: 'Shrinkage' },
  { value: 'recount', label: 'Recount' },
  { value: 'bonus', label: 'Bonus' },
  { value: 'correction', label: 'Correction' },
];

export function EditApprovalRequestModal({
  store,
  request,
  actor,
  onSaved,
  onClose,
}: EditApprovalRequestModalProps) {
  const initialPayload = useMemo(
    () => parseApprovalPayload(request.payloadJson),
    [request.payloadJson],
  );

  const [summary, setSummary] = useState(request.summary);
  const [reason, setReason] = useState(request.reason);
  const [modificationNote, setModificationNote] = useState('');
  const [busyAction, setBusyAction] = useState<'SAVE_DRAFT' | 'RESUBMIT' | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Type-specific structured draft states
  const [voidRestock, setVoidRestock] = useState<boolean>(
    initialPayload?.kind === 'VOID' ? initialPayload.restock : true,
  );
  const [stockDirection, setStockDirection] = useState<'in' | 'out'>(
    initialPayload?.kind === 'STOCK_ADJUSTMENT' ? initialPayload.direction : 'out',
  );
  const [stockCategory, setStockCategory] = useState<StockAdjustmentCategory>(
    initialPayload?.kind === 'STOCK_ADJUSTMENT' ? initialPayload.category : 'correction',
  );
  const [stockQty, setStockQty] = useState<string>(
    initialPayload?.kind === 'STOCK_ADJUSTMENT' ? String(initialPayload.qty) : '1',
  );
  const [stockUnitCost, setStockUnitCost] = useState<string>(
    initialPayload?.kind === 'STOCK_ADJUSTMENT' ? String(initialPayload.unitCost) : '0',
  );
  const [stockBatchNo, setStockBatchNo] = useState<string>(
    initialPayload?.kind === 'STOCK_ADJUSTMENT' ? (initialPayload.batchNo ?? '') : '',
  );
  const [discountAmount, setDiscountAmount] = useState<string>(
    initialPayload?.kind === 'DISCOUNT' ? String(initialPayload.requested.discountAmount) : '0',
  );
  const [overridePrices, setOverridePrices] = useState<Record<string, string>>(() => {
    if (initialPayload?.kind !== 'PRICE_OVERRIDE') return {};
    const map: Record<string, string> = {};
    for (const ov of initialPayload.requested.overrides) {
      map[ov.productId] = String(ov.requestedPrice);
    }
    return map;
  });
  const [supNote, setSupNote] = useState<string>(
    initialPayload?.kind === 'SUPPLIER_PAYMENT' ? (initialPayload.note ?? '') : '',
  );
  const [supPartAmounts, setSupPartAmounts] = useState<string[]>(() =>
    initialPayload?.kind === 'SUPPLIER_PAYMENT'
      ? initialPayload.parts.map((p) => String(p.amount))
      : [],
  );
  const [supPartRefs, setSupPartRefs] = useState<string[]>(() =>
    initialPayload?.kind === 'SUPPLIER_PAYMENT'
      ? initialPayload.parts.map((p) => p.ref ?? '')
      : [],
  );
  const [grnInvoiceNo, setGrnInvoiceNo] = useState<string>(
    initialPayload?.kind === 'PURCHASE_RECEIVE' ? (initialPayload.supplierInvoiceNo ?? '') : '',
  );
  const [grnNote, setGrnNote] = useState<string>(
    initialPayload?.kind === 'PURCHASE_RECEIVE' ? (initialPayload.note ?? '') : '',
  );
  const [grnItems, setGrnItems] = useState<{ qty: string; unitCost: string }[]>(() =>
    initialPayload?.kind === 'PURCHASE_RECEIVE'
      ? initialPayload.items.map((it) => ({ qty: String(it.qty), unitCost: String(it.unitCost) }))
      : [],
  );
  const [bulkPrices, setBulkPrices] = useState<Record<string, string>>(() => {
    if (initialPayload?.kind !== 'BULK_RETAIL_PRICE') return {};
    const map: Record<string, string> = {};
    for (const it of initialPayload.items) {
      map[it.productId] = String(it.newRetailPrice);
    }
    return map;
  });

  const buildNextPayloadAndSummary = (): {
    payload: ApprovalPayloadSnapshot;
    autoSummary: string;
  } => {
    if (!initialPayload) {
      throw new Error('Original request payload cannot be parsed.');
    }

    if (initialPayload.kind === 'VOID') {
      const next: VoidPayloadSnapshot = {
        ...initialPayload,
        restock: voidRestock,
        requested: {
          ...initialPayload.requested,
          restock: voidRestock,
        },
      };
      return {
        payload: next,
        autoSummary: `Void receipt ${next.invoiceNo} (${formatMoney(next.original.total, store.currency)}) · ${voidRestock ? 'Restock FIFO' : 'No restock'}`,
      };
    }

    if (initialPayload.kind === 'STOCK_ADJUSTMENT') {
      const qty = Math.max(1, Math.floor(Number(stockQty) || 0));
      const unitCost = Math.max(0, Math.round(Number(stockUnitCost) || 0));
      const qtyChange = stockDirection === 'in' ? qty : -qty;
      const nextStock = Math.max(0, initialPayload.expectedStock + qtyChange);
      const totalValue = qty * unitCost;
      const next: StockAdjustPayloadSnapshot = {
        ...initialPayload,
        direction: stockDirection,
        category: stockCategory,
        qty,
        unitCost,
        ...(stockBatchNo.trim() ? { batchNo: stockBatchNo.trim().slice(0, 64) } : {}),
        requested: {
          stock: nextStock,
          qtyChange,
          totalValue,
          category: stockCategory,
        },
      };
      return {
        payload: next,
        autoSummary: `${stockDirection === 'in' ? '+' : '-'}${qty} ${next.unit} ${next.productName} (${stockCategory.replace('_', ' ')})`,
      };
    }

    if (initialPayload.kind === 'DISCOUNT') {
      const disc = Math.max(0, Math.round(Number(discountAmount) || 0));
      if (disc > initialPayload.grossSubtotal) {
        throw new Error('Discount cannot exceed gross subtotal.');
      }
      const discPct =
        initialPayload.grossSubtotal > 0
          ? Math.round((disc / initialPayload.grossSubtotal) * 10000) / 100
          : 0;
      const nextTotal = Math.max(0, initialPayload.grossSubtotal - disc);
      const next: DiscountPayloadSnapshot = {
        ...initialPayload,
        requested: {
          discountAmount: disc,
          discountPct: discPct,
          total: nextTotal,
        },
      };
      return {
        payload: next,
        autoSummary: `${discPct.toFixed(1)}% discount (${formatMoney(disc, store.currency)}) · ${next.customerName}`,
      };
    }

    if (initialPayload.kind === 'PRICE_OVERRIDE') {
      const nextOverrides = initialPayload.requested.overrides.map((ov) => {
        const orig = initialPayload.original.overrides.find((o) => o.productId === ov.productId);
        const requestedPrice = Math.max(
          0,
          Math.round(Number(overridePrices[ov.productId] ?? ov.requestedPrice) || 0),
        );
        const unitCost = orig?.unitCost ?? 0;
        return {
          ...ov,
          requestedPrice,
          isBelowCost: unitCost > 0 && requestedPrice < unitCost,
        };
      });
      const nextSubtotal = nextOverrides.reduce((acc, ov) => acc + ov.requestedPrice * ov.qty, 0);
      const next: PriceOverridePayloadSnapshot = {
        ...initialPayload,
        requested: {
          ...initialPayload.requested,
          subtotal: nextSubtotal,
          total: Math.max(0, nextSubtotal - initialPayload.requested.discountAmount),
          overrides: nextOverrides,
        },
      };
      return {
        payload: next,
        autoSummary: `Price override on ${nextOverrides.length} item(s) · ${formatMoney(next.requested.total, store.currency)}`,
      };
    }

    if (initialPayload.kind === 'SUPPLIER_PAYMENT') {
      const nextParts = initialPayload.parts.map((p, idx) => {
        const amount = Math.max(0, Math.round(Number(supPartAmounts[idx] ?? p.amount) || 0));
        const ref = (supPartRefs[idx] ?? p.ref ?? '').trim().slice(0, 80);
        return {
          ...p,
          amount,
          ...(ref ? { ref } : { ref: undefined }),
        };
      });
      const totalAmount = nextParts.reduce((acc, p) => acc + p.amount, 0);
      if (totalAmount <= 0) {
        throw new Error('Supplier payment total must be greater than 0.');
      }
      const cashFromDrawer = nextParts
        .filter((p) => p.fundingSource === 'DRAWER')
        .reduce((acc, p) => acc + p.amount, 0);
      const nextBalance = Math.max(0, initialPayload.expectedBalance - totalAmount);
      const next: SupplierPaymentPayloadSnapshot = {
        ...initialPayload,
        parts: nextParts,
        totalAmount,
        cashFromDrawer,
        ...(supNote.trim() ? { note: supNote.trim().slice(0, 300) } : {}),
        requested: {
          totalAmount,
          cashFromDrawer,
          nextBalance,
        },
      };
      return {
        payload: next,
        autoSummary: `Supplier payment ${formatMoney(totalAmount, store.currency)} to ${next.supplierName}`,
      };
    }

    if (initialPayload.kind === 'PURCHASE_RECEIVE') {
      const nextItems = initialPayload.items.map((it, idx) => {
        const qty = Math.max(1, Math.floor(Number(grnItems[idx]?.qty ?? it.qty) || 0));
        const unitCost = Math.max(0, Math.round(Number(grnItems[idx]?.unitCost ?? it.unitCost) || 0));
        return {
          ...it,
          qty,
          unitCost,
          lineTotal: qty * unitCost,
        };
      });
      const total = nextItems.reduce((acc, it) => acc + it.lineTotal, 0);
      const totalUnits = nextItems.reduce((acc, it) => acc + it.qty, 0);
      const paidAmount = Math.min(initialPayload.paidAmount, total);
      const unpaidAddedToAp = Math.max(0, total - paidAmount);
      const next: PurchaseReceivePayloadSnapshot = {
        ...initialPayload,
        ...(grnInvoiceNo.trim() ? { supplierInvoiceNo: grnInvoiceNo.trim().slice(0, 80) } : {}),
        ...(grnNote.trim() ? { note: grnNote.trim().slice(0, 300) } : {}),
        items: nextItems,
        total,
        totalUnits,
        paidAmount,
        requested: {
          ...initialPayload.requested,
          total,
          paidAmount,
          unpaidAddedToAp,
          nextSupplierBalance: initialPayload.original.supplierBalance + unpaidAddedToAp,
        },
      };
      return {
        payload: next,
        autoSummary: `Receive GRN ${totalUnits} unit(s) from ${next.supplierName} (${formatMoney(total, store.currency)})`,
      };
    }

    if (initialPayload.kind === 'BULK_RETAIL_PRICE') {
      const nextItems = initialPayload.items.map((it) => {
        const newRetailPrice = Math.max(
          0,
          Math.round(Number(bulkPrices[it.productId] ?? it.newRetailPrice) || 0),
        );
        const newMarginPct =
          newRetailPrice > 0 && it.cost > 0
            ? Math.round(((newRetailPrice - it.cost) / newRetailPrice) * 1000) / 10
            : null;
        const belowCost = it.cost > 0 && newRetailPrice < it.cost;
        const belowMinMargin =
          initialPayload.minMarginPct > 0 &&
          newMarginPct !== null &&
          newMarginPct < initialPayload.minMarginPct;
        return {
          ...it,
          newRetailPrice,
          newMarginPct,
          belowCost,
          belowMinMargin,
        };
      });
      const next: BulkRetailPricePayloadSnapshot = {
        ...initialPayload,
        items: nextItems,
        belowCostCount: nextItems.filter((i) => i.belowCost).length,
        belowGuardrailCount: nextItems.filter((i) => i.belowCost || i.belowMinMargin).length,
      };
      return {
        payload: next,
        autoSummary: `Bulk retail price update (${nextItems.length} item(s))`,
      };
    }

    // BATCH_IMPORT: keep immutable row snapshot, allow reason/summary update
    return {
      payload: initialPayload,
      autoSummary: summary.trim(),
    };
  };

  const handleSubmit = async (action: 'SAVE_DRAFT' | 'RESUBMIT') => {
    setError(null);
    const cleanModNote = modificationNote.trim();
    if (cleanModNote.length < 5) {
      setError('Please briefly explain what you modified (at least 5 characters).');
      return;
    }
    if (reason.trim().length < 5) {
      setError('Maker reason must be at least 5 characters.');
      return;
    }

    setBusyAction(action);
    try {
      const { payload, autoSummary } = buildNextPayloadAndSummary();
      const finalSummary = summary.trim() !== request.summary ? summary.trim() : autoSummary;
      const result = await modifyAndResubmitApprovalRequest({
        store,
        request,
        actor,
        summary: finalSummary,
        reason: reason.trim(),
        payloadJson: JSON.stringify(payload),
        modificationNote: cleanModNote,
        action,
      });
      onSaved({ status: result.status, revision: result.revision });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to save modification.');
    } finally {
      setBusyAction(null);
    }
  };

  return (
    <div
      className="fixed inset-0 z-[80] flex items-center justify-center bg-slate-900/50 backdrop-blur-[1px] p-4"
      role="dialog"
      aria-modal="true"
      aria-label="Edit & Resubmit Approval Request"
    >
      <div className="w-full max-w-2xl bg-white border border-slate-200 rounded-xl shadow-2xl overflow-hidden flex flex-col max-h-[90vh]">
        <div className="px-5 py-3.5 bg-slate-50 border-b border-slate-200 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2 min-w-0">
            <PencilLine className="w-4 h-4 text-teal-700 shrink-0" />
            <div className="min-w-0">
              <div className="text-sm font-semibold text-slate-900 truncate">
                Edit &amp; Resubmit Request (Rev #{request.revision ?? 0} → #{(request.revision ?? 0) + 1})
              </div>
              <div className="text-[11px] text-slate-500 font-mono truncate">
                {request.actionType} · {request.entityRef || request.id.slice(0, 10)} · Current: {request.status}
              </div>
            </div>
          </div>
          <button
            type="button"
            disabled={busyAction !== null}
            onClick={onClose}
            className="p-1 text-slate-400 hover:text-slate-700 rounded-md cursor-pointer disabled:opacity-40"
            aria-label="Close"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 overflow-y-auto space-y-4 text-xs">
          <div className="p-3 bg-sky-50 border border-sky-200 rounded-lg text-[11px] text-sky-900 flex items-start gap-2">
            <History className="w-4 h-4 shrink-0 mt-0.5 text-sky-700" />
            <div>
              <strong>Save Draft (MODIFIED)</strong> pauses checker approval while you keep editing.{' '}
              <strong>Save &amp; Resubmit (PENDING)</strong> sends the updated revision straight back to the checker queue. Once approved, no further edits are allowed.
            </div>
          </div>

          {error && (
            <div className="p-3 bg-red-50 border border-red-200 rounded-lg text-xs text-red-700 flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{error}</span>
            </div>
          )}

          {/* Type-specific editable payload */}
          {initialPayload?.kind === 'VOID' && (
            <label className="flex items-center gap-2.5 p-3 bg-slate-50 border border-slate-200 rounded-lg cursor-pointer">
              <input
                type="checkbox"
                checked={voidRestock}
                onChange={(e) => setVoidRestock(e.target.checked)}
                className="w-4 h-4 accent-teal-700"
              />
              <div>
                <div className="font-semibold text-slate-900">Return voided items back to FIFO inventory</div>
                <div className="text-[11px] text-slate-500">
                  Uncheck if the voided items are damaged or should not be restocked.
                </div>
              </div>
            </label>
          )}

          {initialPayload?.kind === 'STOCK_ADJUSTMENT' && (
            <div className="p-3.5 bg-slate-50 border border-slate-200 rounded-lg space-y-3">
              <div className="font-semibold text-slate-800">
                Stock Adjustment: {initialPayload.productName} ({initialPayload.sku})
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                <div>
                  <label className="block text-[10px] text-slate-500 mb-1">Direction</label>
                  <select
                    value={stockDirection}
                    onChange={(e) => setStockDirection(e.target.value as 'in' | 'out')}
                    className="w-full px-2.5 py-1.5 bg-white border border-slate-200 rounded-lg"
                  >
                    <option value="in">Stock In (+)</option>
                    <option value="out">Stock Out (-)</option>
                  </select>
                </div>
                <div>
                  <label className="block text-[10px] text-slate-500 mb-1">Category</label>
                  <select
                    value={stockCategory}
                    onChange={(e) => setStockCategory(e.target.value as StockAdjustmentCategory)}
                    className="w-full px-2.5 py-1.5 bg-white border border-slate-200 rounded-lg"
                  >
                    {STOCK_CATEGORIES.map((c) => (
                      <option key={c.value} value={c.value}>
                        {c.label}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-[10px] text-slate-500 mb-1">Qty</label>
                  <input
                    type="number"
                    min={1}
                    value={stockQty}
                    onChange={(e) => setStockQty(e.target.value)}
                    className="w-full px-2.5 py-1.5 bg-white border border-slate-200 rounded-lg font-mono"
                  />
                </div>
                <div>
                  <label className="block text-[10px] text-slate-500 mb-1">Unit Cost</label>
                  <input
                    type="number"
                    min={0}
                    value={stockUnitCost}
                    onChange={(e) => setStockUnitCost(e.target.value)}
                    className="w-full px-2.5 py-1.5 bg-white border border-slate-200 rounded-lg font-mono"
                  />
                </div>
              </div>
              <div>
                <label className="block text-[10px] text-slate-500 mb-1">Batch No (optional)</label>
                <input
                  type="text"
                  value={stockBatchNo}
                  onChange={(e) => setStockBatchNo(e.target.value)}
                  className="w-full px-2.5 py-1.5 bg-white border border-slate-200 rounded-lg font-mono"
                />
              </div>
            </div>
          )}

          {initialPayload?.kind === 'DISCOUNT' && (
            <div className="p-3.5 bg-slate-50 border border-slate-200 rounded-lg space-y-2">
              <div className="font-semibold text-slate-800">
                Discount Request · Gross Subtotal: {formatMoney(initialPayload.grossSubtotal, store.currency)}
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <div>
                  <label className="block text-[10px] text-slate-500 mb-1">Requested Discount Amount</label>
                  <input
                    type="number"
                    min={0}
                    max={initialPayload.grossSubtotal}
                    value={discountAmount}
                    onChange={(e) => setDiscountAmount(e.target.value)}
                    className="w-full px-2.5 py-1.5 bg-white border border-slate-200 rounded-lg font-mono"
                  />
                </div>
                <div className="flex flex-col justify-end">
                  <div className="px-2.5 py-1.5 bg-white border border-slate-200 rounded-lg font-mono text-slate-700">
                    New Total:{' '}
                    {formatMoney(
                      Math.max(0, initialPayload.grossSubtotal - (Number(discountAmount) || 0)),
                      store.currency,
                    )}
                  </div>
                </div>
              </div>
            </div>
          )}

          {initialPayload?.kind === 'PRICE_OVERRIDE' && (
            <div className="p-3.5 bg-slate-50 border border-slate-200 rounded-lg space-y-2">
              <div className="font-semibold text-slate-800">Requested Override Prices</div>
              <div className="space-y-2">
                {initialPayload.requested.overrides.map((ov) => (
                  <div key={ov.productId} className="grid grid-cols-12 gap-2 items-center">
                    <div className="col-span-7 truncate text-slate-700">
                      {ov.name} <span className="font-mono text-slate-400">×{ov.qty}</span>
                    </div>
                    <div className="col-span-5">
                      <input
                        type="number"
                        min={0}
                        value={overridePrices[ov.productId] ?? String(ov.requestedPrice)}
                        onChange={(e) =>
                          setOverridePrices((prev) => ({ ...prev, [ov.productId]: e.target.value }))
                        }
                        className="w-full px-2.5 py-1 bg-white border border-slate-200 rounded-lg font-mono text-right"
                      />
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {initialPayload?.kind === 'SUPPLIER_PAYMENT' && (
            <div className="p-3.5 bg-slate-50 border border-slate-200 rounded-lg space-y-2.5">
              <div className="font-semibold text-slate-800">
                Supplier Payment: {initialPayload.supplierName}
              </div>
              {initialPayload.parts.map((p, idx) => (
                <div key={idx} className="grid grid-cols-12 gap-2 items-center">
                  <div className="col-span-4 text-[11px] font-medium text-slate-700 uppercase">
                    {p.method} ({p.fundingSource})
                  </div>
                  <div className="col-span-4">
                    <input
                      type="number"
                      min={0}
                      value={supPartAmounts[idx] ?? String(p.amount)}
                      onChange={(e) =>
                        setSupPartAmounts((prev) => prev.map((v, i) => (i === idx ? e.target.value : v)))
                      }
                      className="w-full px-2 py-1 bg-white border border-slate-200 rounded-lg font-mono text-right"
                    />
                  </div>
                  <div className="col-span-4">
                    <input
                      type="text"
                      placeholder="Ref"
                      value={supPartRefs[idx] ?? ''}
                      onChange={(e) =>
                        setSupPartRefs((prev) => prev.map((v, i) => (i === idx ? e.target.value : v)))
                      }
                      className="w-full px-2 py-1 bg-white border border-slate-200 rounded-lg font-mono"
                    />
                  </div>
                </div>
              ))}
              <div>
                <label className="block text-[10px] text-slate-500 mb-1">Payment Note</label>
                <input
                  type="text"
                  value={supNote}
                  onChange={(e) => setSupNote(e.target.value)}
                  className="w-full px-2.5 py-1.5 bg-white border border-slate-200 rounded-lg"
                />
              </div>
            </div>
          )}

          {initialPayload?.kind === 'PURCHASE_RECEIVE' && (
            <div className="p-3.5 bg-slate-50 border border-slate-200 rounded-lg space-y-2.5">
              <div className="font-semibold text-slate-800">
                GRN Items: {initialPayload.supplierName}
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                <div>
                  <label className="block text-[10px] text-slate-500 mb-1">Supplier Invoice No</label>
                  <input
                    type="text"
                    value={grnInvoiceNo}
                    onChange={(e) => setGrnInvoiceNo(e.target.value)}
                    className="w-full px-2.5 py-1.5 bg-white border border-slate-200 rounded-lg font-mono"
                  />
                </div>
                <div>
                  <label className="block text-[10px] text-slate-500 mb-1">GRN Note</label>
                  <input
                    type="text"
                    value={grnNote}
                    onChange={(e) => setGrnNote(e.target.value)}
                    className="w-full px-2.5 py-1.5 bg-white border border-slate-200 rounded-lg"
                  />
                </div>
              </div>
              <div className="space-y-1.5">
                {initialPayload.items.map((it, idx) => (
                  <div key={it.productId} className="grid grid-cols-12 gap-2 items-center">
                    <div className="col-span-6 truncate text-slate-700">{it.name}</div>
                    <div className="col-span-3">
                      <input
                        type="number"
                        min={1}
                        value={grnItems[idx]?.qty ?? String(it.qty)}
                        onChange={(e) =>
                          setGrnItems((prev) =>
                            prev.map((row, i) => (i === idx ? { ...row, qty: e.target.value } : row)),
                          )
                        }
                        className="w-full px-2 py-1 bg-white border border-slate-200 rounded-lg font-mono text-right"
                        placeholder="Qty"
                      />
                    </div>
                    <div className="col-span-3">
                      <input
                        type="number"
                        min={0}
                        value={grnItems[idx]?.unitCost ?? String(it.unitCost)}
                        onChange={(e) =>
                          setGrnItems((prev) =>
                            prev.map((row, i) =>
                              i === idx ? { ...row, unitCost: e.target.value } : row,
                            ),
                          )
                        }
                        className="w-full px-2 py-1 bg-white border border-slate-200 rounded-lg font-mono text-right"
                        placeholder="Cost"
                      />
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {initialPayload?.kind === 'BULK_RETAIL_PRICE' && (
            <div className="p-3.5 bg-slate-50 border border-slate-200 rounded-lg space-y-2 max-h-48 overflow-y-auto">
              <div className="font-semibold text-slate-800">Proposed Retail Prices</div>
              {initialPayload.items.map((it) => (
                <div key={it.productId} className="grid grid-cols-12 gap-2 items-center">
                  <div className="col-span-7 truncate text-slate-700">
                    {it.name} <span className="text-slate-400 font-mono">{it.sku}</span>
                  </div>
                  <div className="col-span-5">
                    <input
                      type="number"
                      min={0}
                      value={bulkPrices[it.productId] ?? String(it.newRetailPrice)}
                      onChange={(e) =>
                        setBulkPrices((prev) => ({ ...prev, [it.productId]: e.target.value }))
                      }
                      className="w-full px-2 py-1 bg-white border border-slate-200 rounded-lg font-mono text-right"
                    />
                  </div>
                </div>
              ))}
            </div>
          )}

          <div>
            <label className="block text-[11px] font-medium text-slate-700 mb-1">Summary</label>
            <input
              type="text"
              value={summary}
              onChange={(e) => setSummary(e.target.value)}
              maxLength={300}
              className="w-full px-3 py-2 bg-white border border-slate-200 rounded-lg"
            />
          </div>

          <div>
            <label className="block text-[11px] font-medium text-slate-700 mb-1">
              Updated Maker Reason (min 5 chars)
            </label>
            <textarea
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              rows={2}
              maxLength={400}
              className="w-full px-3 py-2 bg-white border border-slate-200 rounded-lg resize-none"
            />
          </div>

          <div>
            <label className="block text-[11px] font-semibold text-slate-800 mb-1">
              Modification Note — What changed? (required, min 5 chars)
            </label>
            <input
              type="text"
              value={modificationNote}
              onChange={(e) => setModificationNote(e.target.value)}
              maxLength={300}
              placeholder="e.g., Corrected quantity after physical recount from 5 to 3 units"
              className="w-full px-3 py-2 bg-white border border-teal-300 focus:outline-none focus:ring-2 focus:ring-teal-500/20 rounded-lg"
            />
          </div>
        </div>

        <div className="px-5 py-3.5 bg-slate-50 border-t border-slate-200 flex flex-wrap items-center justify-between gap-2">
          <button
            type="button"
            disabled={busyAction !== null}
            onClick={onClose}
            className="px-3 py-1.5 text-xs font-medium text-slate-600 bg-white border border-slate-200 hover:bg-slate-100 rounded-lg cursor-pointer"
          >
            Cancel
          </button>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={busyAction !== null}
              onClick={() => void handleSubmit('SAVE_DRAFT')}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-indigo-800 bg-indigo-50 hover:bg-indigo-100 border border-indigo-200 rounded-lg cursor-pointer disabled:opacity-50"
            >
              {busyAction === 'SAVE_DRAFT' ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <PencilLine className="w-3.5 h-3.5" />
              )}
              <span>Save Draft (MODIFIED)</span>
            </button>
            <button
              type="button"
              disabled={busyAction !== null}
              onClick={() => void handleSubmit('RESUBMIT')}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold text-white bg-teal-700 hover:bg-teal-800 rounded-lg cursor-pointer disabled:opacity-50"
            >
              {busyAction === 'RESUBMIT' ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Send className="w-3.5 h-3.5" />
              )}
              <span>Save &amp; Resubmit (PENDING)</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
