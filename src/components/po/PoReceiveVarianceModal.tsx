import { useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  PackageCheck,
  Plus,
  ShieldAlert,
  Trash2,
  X,
} from 'lucide-react';
import { formatMoney } from '../../lib/format';
import {
  PO_COST_POLICY_LABELS,
  PO_VARIANCE_REASON_LABELS,
  computeNextUnitCost,
  createStagedPoLine,
  evaluatePoSoD,
  lineHasDiscrepancy,
  validatePoReceiptLines,
  type PoCostPolicy,
  type PoVarianceReason,
  type PurchaseOrder,
  type PurchaseOrderLine,
} from '../../lib/purchaseOrder';
import { postPoReceiptAtomic, stagePoForReceiveCheck } from '../../services/purchaseOrderService';
import { SUPPLIER_PAYMENT_METHOD_LABELS } from '../../services/supplierApService';
import type {
  ApprovalActor,
  CashFundingSource,
  Product,
  Shift,
  StoreSettings,
  SupplierPaymentMethod,
} from '../../types/erp';

interface PoReceiveVarianceModalProps {
  store: StoreSettings;
  po: PurchaseOrder;
  products: Product[];
  shifts: Shift[];
  actor: ApprovalActor;
  mode: 'stage_receive' | 'post_receipt';
  onClose: () => void;
  onSuccess: (message: string) => void;
}

const VARIANCE_REASONS: PoVarianceReason[] = [
  'none',
  'short_delivery',
  'over_delivery',
  'damaged',
  'bonus_foc',
  'wrong_item',
  'price_change',
  'extra_item',
  'other',
];

const PAYMENT_METHODS: SupplierPaymentMethod[] = [
  'cash',
  'bank',
  'kbzpay',
  'wavepay',
  'ayapay',
  'cbpay',
];

export function PoReceiveVarianceModal({
  store,
  po,
  products,
  shifts,
  actor,
  mode,
  onClose,
  onSuccess,
}: PoReceiveVarianceModalProps) {
  const [lines, setLines] = useState<PurchaseOrderLine[]>(() =>
    po.items.map((ln) => ({ ...ln })),
  );
  const [costPolicy, setCostPolicy] = useState<PoCostPolicy>(po.costPolicy || 'wac');
  const [markAsPartial, setMarkAsPartial] = useState(false);
  const [supplierInvoiceNo, setSupplierInvoiceNo] = useState(po.supplierInvoiceNo || '');
  const [dueDate, setDueDate] = useState(po.dueDate || '');
  const [paidInput, setPaidInput] = useState(po.paidAmount ? String(po.paidAmount) : '');
  const [paidMethod, setPaidMethod] = useState<SupplierPaymentMethod>(
    (po.paidMethod && po.paidMethod !== 'credit_note' ? po.paidMethod : 'cash') as SupplierPaymentMethod,
  );
  const [fundingSource, setFundingSource] = useState<CashFundingSource>(po.fundingSource || 'SAFE');
  const [note, setNote] = useState(po.note || '');
  const [extraProductId, setExtraProductId] = useState('');
  const [extraCustomName, setExtraCustomName] = useState('');
  const [adminOverride, setAdminOverride] = useState(false);
  const [overrideReason, setOverrideReason] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const activeShift = useMemo(() => shifts.find((s) => s.status === 'open') ?? null, [shifts]);
  const productById = useMemo(() => {
    const map = new Map<string, Product>();
    products.forEach((p) => map.set(p.id, p));
    return map;
  }, [products]);

  const validation = useMemo(
    () => validatePoReceiptLines(lines, { markAsPartial }),
    [lines, markAsPartial],
  );

  const effectiveMakerId = mode === 'post_receipt' ? po.receiveMakerId || po.makerId : po.makerId;
  const sodCheck = useMemo(
    () =>
      evaluatePoSoD({
        makerId: effectiveMakerId,
        checkerId: actor.userId,
        checkerRole: actor.role,
        adminOverride,
        overrideReason,
        actionLabel: 'post this Goods Receipt',
      }),
    [effectiveMakerId, actor.userId, actor.role, adminOverride, overrideReason],
  );

  const canOverrideRole = ['owner', 'admin'].includes((actor.role || '').toLowerCase());
  const isSelfMaker = effectiveMakerId === actor.userId;

  const updateLine = (lineId: string, patch: Partial<PurchaseOrderLine>) => {
    setLines((prev) =>
      prev.map((ln) => {
        if (ln.lineId !== lineId) return ln;
        const next = { ...ln, ...patch };
        // Helpful default: auto-suggest reason when user introduces a discrepancy
        if (patch.receivedQty !== undefined && !next.isExtraItem && next.varianceReason === 'none') {
          if (patch.receivedQty < next.orderedQty) next.varianceReason = 'short_delivery';
          else if (patch.receivedQty > next.orderedQty) next.varianceReason = 'over_delivery';
        } else if (patch.receivedQty !== undefined && !next.isExtraItem && patch.receivedQty === next.orderedQty && next.bonusQty === 0) {
          if (next.varianceReason === 'short_delivery' || next.varianceReason === 'over_delivery') {
            next.varianceReason = 'none';
          }
        }
        return next;
      }),
    );
  };

  const handleAddExtraItem = () => {
    const selectedProduct = extraProductId ? productById.get(extraProductId) : undefined;
    if (!selectedProduct && !extraCustomName.trim()) {
      setError('Select a catalog product or type a custom name for the extra item.');
      return;
    }
    setError(null);
    const newLine = createStagedPoLine({
      product: selectedProduct,
      sku: selectedProduct?.sku || `EXTRA-${Date.now().toString().slice(-4)}`,
      productName: selectedProduct?.name || extraCustomName.trim(),
      unit: selectedProduct?.unit || 'pcs',
      orderedQty: 1,
      unitCostOrdered: selectedProduct?.lastCost ?? 0,
      isExtraItem: true,
      varianceReason: 'extra_item',
    });
    setLines((prev) => [...prev, newLine]);
    setExtraProductId('');
    setExtraCustomName('');
  };

  const handleRemoveExtra = (lineId: string) => {
    setLines((prev) => prev.filter((ln) => ln.lineId !== lineId));
  };

  const handleSubmit = async () => {
    setError(null);
    if (!validation.valid) {
      setError(validation.errors[0].message);
      return;
    }
    const paidAmount = Math.max(0, Number(paidInput) || 0);
    if (paidAmount > validation.receivedTotal) {
      setError('Paid amount cannot exceed the received total.');
      return;
    }

    if (mode === 'post_receipt' && !sodCheck.allowed) {
      setError(sodCheck.reason || 'Separation of Duties check failed.');
      return;
    }

    setSaving(true);
    try {
      if (mode === 'stage_receive') {
        await stagePoForReceiveCheck({
          storeId: store.id,
          poId: po.id,
          items: lines,
          costPolicy,
          supplierInvoiceNo,
          dueDate,
          paidAmount,
          paidMethod,
          fundingSource,
          note,
          receiveMaker: actor,
        });
        onSuccess(`PO ${po.poNumber} staged for Receive Check (no stock modified yet).`);
      } else {
        const res = await postPoReceiptAtomic({
          storeId: store.id,
          poId: po.id,
          items: lines,
          costPolicy,
          markAsPartial,
          paidAmount,
          paidMethod,
          fundingSource,
          supplierInvoiceNo,
          dueDate,
          note,
          activeShift,
          receiveChecker: actor,
          adminOverride,
          overrideReason,
        });
        onSuccess(
          `GRN ${res.grnNumber} posted atomically for ${res.poNumber} (+${res.postedUnits} units, status: ${res.finalStatus})${
            res.skippedNewProductCount > 0 ? ` · ${res.skippedNewProductCount} new-product line(s) awaiting SKU setup` : ''
          }.`,
        );
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Operation failed.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4 backdrop-blur-xs">
      <div className="flex max-h-[94vh] w-full max-w-6xl flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-slate-200 px-6 py-4">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-sky-50 text-sky-700">
              <PackageCheck className="h-5 w-5" />
            </div>
            <div>
              <h2 className="text-lg font-bold text-slate-900">
                {mode === 'post_receipt'
                  ? `One-Click Verify & Post GRN — ${po.poNumber}`
                  : `Receive & Variance Check — ${po.poNumber}`}
              </h2>
              <p className="text-xs text-slate-500">
                {po.supplierName} ·{' '}
                {mode === 'post_receipt'
                  ? 'Posting executes inside one atomic transaction (stock, FIFO, GL, AP, GRN, audit).'
                  : 'Staging records arrival quantities & variances only — stock is not mutated until final Checker posting.'}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-2 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto px-6 py-5 space-y-5">
          {error && (
            <div className="flex items-center gap-2 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700">
              <AlertTriangle className="h-4 w-4 shrink-0" />
              <span>{error}</span>
            </div>
          )}

          {/* Top Controls */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-5">
            <label className="block text-xs font-medium text-slate-600">
              Cost Valuation Policy
              <select
                value={costPolicy}
                onChange={(e) => setCostPolicy(e.target.value as PoCostPolicy)}
                className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-2.5 py-2 text-sm text-slate-900"
              >
                <option value="wac">{PO_COST_POLICY_LABELS.wac}</option>
                <option value="last_cost">{PO_COST_POLICY_LABELS.last_cost}</option>
              </select>
            </label>
            <label className="block text-xs font-medium text-slate-600">
              Supplier Invoice #
              <input
                type="text"
                value={supplierInvoiceNo}
                onChange={(e) => setSupplierInvoiceNo(e.target.value)}
                placeholder="INV-SUP-..."
                className="mt-1 w-full rounded-lg border border-slate-300 px-2.5 py-2 text-sm text-slate-900"
              />
            </label>
            <label className="block text-xs font-medium text-slate-600">
              AP Due Date
              <input
                type="date"
                value={dueDate}
                onChange={(e) => setDueDate(e.target.value)}
                className="mt-1 w-full rounded-lg border border-slate-300 px-2.5 py-2 text-sm text-slate-900"
              />
            </label>
            <label className="block text-xs font-medium text-slate-600">
              Paid Now ({store.currency})
              <input
                type="number"
                min={0}
                value={paidInput}
                onChange={(e) => setPaidInput(e.target.value)}
                placeholder="0 (Credit AP)"
                className="mt-1 w-full rounded-lg border border-slate-300 px-2.5 py-2 text-sm text-slate-900"
              />
            </label>
            <label className="block text-xs font-medium text-slate-600">
              Payment Method
              <select
                value={paidMethod}
                onChange={(e) => setPaidMethod(e.target.value as SupplierPaymentMethod)}
                className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-2.5 py-2 text-sm text-slate-900"
              >
                {PAYMENT_METHODS.map((m) => (
                  <option key={m} value={m}>
                    {SUPPLIER_PAYMENT_METHOD_LABELS[m]}
                  </option>
                ))}
              </select>
            </label>
          </div>

          {Number(paidInput) > 0 && paidMethod === 'cash' && (
            <div className="flex flex-wrap items-center gap-3 rounded-xl border border-slate-200 bg-slate-50 px-4 py-2.5 text-xs">
              <span className="font-semibold text-slate-700">Cash Funding Source:</span>
              <label className="inline-flex items-center gap-1.5 cursor-pointer">
                <input
                  type="radio"
                  checked={fundingSource === 'SAFE'}
                  onChange={() => setFundingSource('SAFE')}
                />
                <span>Safe / Petty Cash</span>
              </label>
              <label className="inline-flex items-center gap-1.5 cursor-pointer">
                <input
                  type="radio"
                  checked={fundingSource === 'DRAWER'}
                  onChange={() => setFundingSource('DRAWER')}
                />
                <span>
                  POS Cash Drawer{' '}
                  {activeShift ? '(Shift Open)' : '(No Open Shift!)'}
                </span>
              </label>
            </div>
          )}

          {/* Lines Table */}
          <div className="overflow-x-auto rounded-xl border border-slate-200">
            <table className="w-full text-left text-xs">
              <thead className="bg-slate-100 text-[11px] font-semibold uppercase text-slate-600">
                <tr>
                  <th className="px-3 py-2.5">Item</th>
                  <th className="px-2 py-2.5 text-right">Ordered</th>
                  <th className="px-2 py-2.5 text-right">Received Qty</th>
                  <th className="px-2 py-2.5 text-right">Bonus/FOC</th>
                  <th className="px-2 py-2.5 text-right">Unit Cost Rcv</th>
                  <th className="px-2 py-2.5 text-right">Next Cost ({costPolicy.toUpperCase()})</th>
                  <th className="px-2 py-2.5">Batch / Expiry</th>
                  <th className="px-2 py-2.5 min-w-[200px]">Variance Reason</th>
                  <th className="px-2 py-2.5"></th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {lines.map((ln) => {
                  const prod = ln.productId ? productById.get(ln.productId) : undefined;
                  const nextCost = prod
                    ? computeNextUnitCost({
                        policy: costPolicy,
                        liveStock: prod.stock,
                        liveUnitCost: prod.lastCost,
                        receivedPaidQty: ln.receivedQty,
                        bonusQty: ln.bonusQty,
                        receivedUnitCost: ln.unitCostReceived,
                      })
                    : ln.unitCostReceived;
                  const discrepant = lineHasDiscrepancy(ln);
                  const needsReason = (ln.isExtraItem || ln.receivedQty !== ln.orderedQty) && ln.varianceReason === 'none';

                  return (
                    <tr
                      key={ln.lineId}
                      className={needsReason ? 'bg-rose-50/70' : discrepant ? 'bg-amber-50/50' : ''}
                    >
                      <td className="px-3 py-2.5">
                        <div className="font-semibold text-slate-900">{ln.productName}</div>
                        <div className="flex flex-wrap items-center gap-1 text-[11px] text-slate-500">
                          <span className="font-mono">{ln.sku}</span>
                          {ln.isExtraItem && (
                            <span className="rounded bg-purple-100 px-1.5 py-0.5 text-[10px] font-bold text-purple-700">
                              EXTRA
                            </span>
                          )}
                          {ln.isNewProduct && (
                            <span className="rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-bold text-amber-800">
                              NEW SKU (no stock write)
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="px-2 py-2.5 text-right text-slate-600">
                        <div>{ln.orderedQty}</div>
                        <div className="text-[10px]">{formatMoney(ln.unitCostOrdered, store.currency)}</div>
                      </td>
                      <td className="px-2 py-2.5 text-right">
                        <input
                          type="number"
                          min={0}
                          value={ln.receivedQty}
                          onChange={(e) =>
                            updateLine(ln.lineId, { receivedQty: Math.max(0, Number(e.target.value) || 0) })
                          }
                          className="w-20 rounded border border-slate-300 px-2 py-1 text-right text-xs font-semibold"
                        />
                      </td>
                      <td className="px-2 py-2.5 text-right">
                        <input
                          type="number"
                          min={0}
                          value={ln.bonusQty}
                          onChange={(e) =>
                            updateLine(ln.lineId, { bonusQty: Math.max(0, Number(e.target.value) || 0) })
                          }
                          className="w-16 rounded border border-slate-300 px-2 py-1 text-right text-xs"
                        />
                      </td>
                      <td className="px-2 py-2.5 text-right">
                        <input
                          type="number"
                          min={0}
                          value={ln.unitCostReceived}
                          onChange={(e) =>
                            updateLine(ln.lineId, { unitCostReceived: Math.max(0, Number(e.target.value) || 0) })
                          }
                          className="w-24 rounded border border-slate-300 px-2 py-1 text-right text-xs"
                        />
                      </td>
                      <td className="px-2 py-2.5 text-right font-mono text-slate-700">
                        <div>{formatMoney(nextCost, store.currency)}</div>
                        {prod && (
                          <div className="text-[10px] text-slate-400">
                            was {formatMoney(prod.lastCost, store.currency)}
                          </div>
                        )}
                      </td>
                      <td className="px-2 py-2.5">
                        <div className="flex flex-col gap-1">
                          <input
                            type="text"
                            value={ln.batchNo || ''}
                            onChange={(e) => updateLine(ln.lineId, { batchNo: e.target.value })}
                            placeholder="Batch #"
                            className="w-24 rounded border border-slate-300 px-1.5 py-1 text-[11px]"
                          />
                          <input
                            type="date"
                            value={ln.expiryDate || ''}
                            onChange={(e) => updateLine(ln.lineId, { expiryDate: e.target.value })}
                            className="w-28 rounded border border-slate-300 px-1.5 py-1 text-[11px]"
                          />
                        </div>
                      </td>
                      <td className="px-2 py-2.5">
                        <select
                          value={ln.varianceReason}
                          onChange={(e) =>
                            updateLine(ln.lineId, { varianceReason: e.target.value as PoVarianceReason })
                          }
                          className={`w-full rounded border px-2 py-1 text-xs ${
                            needsReason ? 'border-rose-400 bg-rose-50 font-semibold text-rose-800' : 'border-slate-300 bg-white'
                          }`}
                        >
                          {VARIANCE_REASONS.map((r) => (
                            <option key={r} value={r}>
                              {PO_VARIANCE_REASON_LABELS[r]}
                            </option>
                          ))}
                        </select>
                        {(discrepant || ln.varianceReason !== 'none') && (
                          <input
                            type="text"
                            value={ln.varianceNote || ''}
                            onChange={(e) => updateLine(ln.lineId, { varianceNote: e.target.value })}
                            placeholder={ln.varianceReason === 'other' ? 'Required note...' : 'Variance note'}
                            className="mt-1 w-full rounded border border-slate-300 px-2 py-1 text-[11px]"
                          />
                        )}
                      </td>
                      <td className="px-2 py-2.5 text-center">
                        {ln.isExtraItem && (
                          <button
                            type="button"
                            onClick={() => handleRemoveExtra(ln.lineId)}
                            className="rounded p-1 text-rose-500 hover:bg-rose-50"
                            title="Remove extra item"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {/* Add Extra Arrival Item */}
          <div className="flex flex-wrap items-end gap-2 rounded-xl border border-slate-200 bg-slate-50 p-3">
            <div className="flex-1 min-w-[200px]">
              <label className="block text-[11px] font-semibold text-slate-600">
                Add Unordered Extra Item on Arrival (Catalog)
                <select
                  value={extraProductId}
                  onChange={(e) => setExtraProductId(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs"
                >
                  <option value="">— Select catalog product (or type custom) —</option>
                  {products.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.sku} · {p.name} (Stock: {p.stock})
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <div className="w-52">
              <label className="block text-[11px] font-semibold text-slate-600">
                Or Custom Extra Item Name
                <input
                  type="text"
                  value={extraCustomName}
                  onChange={(e) => setExtraCustomName(e.target.value)}
                  placeholder="Free sample / promo item"
                  className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs"
                />
              </label>
            </div>
            <button
              type="button"
              onClick={handleAddExtraItem}
              className="inline-flex items-center gap-1 rounded-lg bg-slate-800 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-900"
            >
              <Plus className="h-3.5 w-3.5" />
              Add Extra
            </button>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label className="block text-xs font-medium text-slate-600">
              Receipt / Delivery Note
              <input
                type="text"
                value={note}
                onChange={(e) => setNote(e.target.value)}
                placeholder="Driver name, seal #, condition notes..."
                className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
              />
            </label>
            {mode === 'post_receipt' && (
              <label className="flex items-center gap-2 rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2 text-xs text-slate-700 cursor-pointer self-end h-[40px]">
                <input
                  type="checkbox"
                  checked={markAsPartial}
                  onChange={(e) => setMarkAsPartial(e.target.checked)}
                />
                <span>Keep PO open as <strong>Partially Received</strong> (expecting remaining units)</span>
              </label>
            )}
          </div>

          {/* Maker-Checker SoD & Admin Override Panel (on post_receipt) */}
          {mode === 'post_receipt' && isSelfMaker && (
            <div className="rounded-xl border border-amber-300 bg-amber-50 p-4 space-y-2.5">
              <div className="flex items-start gap-2.5 text-amber-900">
                <ShieldAlert className="mt-0.5 h-5 w-5 shrink-0 text-amber-600" />
                <div className="text-xs">
                  <div className="font-bold">Separation of Duties (Maker = Checker Detected)</div>
                  <p className="mt-0.5 text-amber-800">
                    You staged this PO/receipt. Normally a second Checker must verify and post inventory.
                    {canOverrideRole
                      ? ' As Owner/Admin, you may invoke an Audited Admin Override with a written reason.'
                      : ' Ask a different Manager, Admin, or Owner to post this receipt.'}
                  </p>
                </div>
              </div>
              {canOverrideRole && (
                <div className="space-y-2 pl-7">
                  <label className="inline-flex items-center gap-2 text-xs font-semibold text-amber-900 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={adminOverride}
                      onChange={(e) => setAdminOverride(e.target.checked)}
                    />
                    <span>Enable Audited Admin Override (permanently recorded in PO Audit Log)</span>
                  </label>
                  {adminOverride && (
                    <input
                      type="text"
                      value={overrideReason}
                      onChange={(e) => setOverrideReason(e.target.value)}
                      placeholder="Mandatory override reason (min 5 characters)..."
                      className="w-full rounded-lg border border-amber-400 bg-white px-3 py-2 text-xs text-slate-900"
                    />
                  )}
                </div>
              )}
            </div>
          )}

          {/* Summary Strip */}
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-slate-900 px-5 py-3.5 text-white">
            <div className="flex flex-wrap items-center gap-5 text-xs">
              <div>
                <div className="text-slate-400">Ordered Total</div>
                <div className="font-bold">{formatMoney(validation.orderedTotal, store.currency)}</div>
              </div>
              <div>
                <div className="text-slate-400">Received Total</div>
                <div className="text-base font-bold text-emerald-400">
                  {formatMoney(validation.receivedTotal, store.currency)}
                </div>
              </div>
              <div>
                <div className="text-slate-400">Bonus / FOC Units</div>
                <div className="font-bold text-sky-300">+{validation.totalBonusUnits}</div>
              </div>
              <div>
                <div className="text-slate-400">Target Status</div>
                <div className="font-bold uppercase tracking-wide text-amber-300">
                  {mode === 'stage_receive' ? 'pending_receive_check' : validation.recommendedStatus}
                </div>
              </div>
            </div>
            {validation.valid ? (
              <span className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-500/20 px-3 py-1 text-xs font-semibold text-emerald-300">
                <CheckCircle2 className="h-4 w-4" />
                Ready to {mode === 'post_receipt' ? 'Post' : 'Stage'}
              </span>
            ) : (
              <span className="inline-flex items-center gap-1.5 rounded-lg bg-rose-500/20 px-3 py-1 text-xs font-semibold text-rose-200">
                <AlertTriangle className="h-4 w-4" />
                {validation.errors.length} validation issue(s)
              </span>
            )}
          </div>
        </div>

        {/* Footer */}
        <div className="flex items-center justify-end gap-2 border-t border-slate-200 bg-slate-50 px-6 py-4">
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={saving || !validation.valid || (mode === 'post_receipt' && !sodCheck.allowed)}
            onClick={() => void handleSubmit()}
            className="inline-flex items-center gap-2 rounded-lg bg-sky-600 px-5 py-2 text-sm font-semibold text-white hover:bg-sky-700 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <PackageCheck className="h-4 w-4" />
            {saving
              ? 'Processing...'
              : mode === 'post_receipt'
                ? 'One-Click Post Receipt & Update Stock'
                : 'Stage for Receive Check'}
          </button>
        </div>
      </div>
    </div>
  );
}
