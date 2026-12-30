import { useMemo, useState } from 'react';
import { AlertTriangle, Clock, Plus, ShieldCheck, Trash2, X } from 'lucide-react';
import { ApprovalPinModal } from '../components/ApprovalPinModal';
import { PurchaseOrdersPanel } from '../components/po/PurchaseOrdersPanel';
import {
  MAX_APPROVAL_PAYLOAD_LEN,
  buildApprovalDiffRows,
  evaluatePurchaseReceiveApproval,
  resolveApprovalPolicy,
  type PurchaseReceivePayloadSnapshot,
} from '../lib/approvalPolicy';
import { formatMoney, todayIsoDate } from '../lib/format';
import { useReadOnly } from '../lib/readOnly';
import { executeInlinePinPurchaseReceive } from '../services/approvalService';
import { receivePurchase } from '../services/erpService';
import {
  SUPPLIER_PAYMENT_METHOD_LABELS,
  addDaysToIsoDate,
  daysOverdue,
} from '../services/supplierApService';
import type {
  ApprovalActor,
  ApprovalRequest,
  CashFundingSource,
  Product,
  Purchase,
  Shift,
  StoreMember,
  StoreSettings,
  Supplier,
  SupplierPaymentMethod,
  Warehouse,
} from '../types/erp';

interface PurchasesViewProps {
  store: StoreSettings;
  purchases: Purchase[];
  suppliers: Supplier[];
  warehouses: Warehouse[];
  products: Product[];
  shifts?: Shift[];
  approvalRequests?: ApprovalRequest[];
  members?: StoreMember[];
  maker?: ApprovalActor;
  ownerEmail?: string | null;
  onOpenApprovals?: () => void;
}

const RECEIVE_METHODS: SupplierPaymentMethod[] = [
  'cash',
  'bank',
  'kbzpay',
  'wavepay',
  'ayapay',
  'cbpay',
];

export function PurchasesView({
  store,
  purchases,
  suppliers,
  warehouses,
  products,
  shifts = [],
  approvalRequests = [],
  members = [],
  maker,
  ownerEmail,
  onOpenApprovals,
}: PurchasesViewProps) {
  const readOnly = useReadOnly();
  const [activeTab, setActiveTab] = useState<'orders' | 'grns'>('orders');
  const [showModal, setShowModal] = useState(false);
  const effectiveActor: ApprovalActor = useMemo(
    () =>
      maker ?? {
        userId: store.ownerId || 'owner',
        name: ownerEmail?.split('@')[0] || 'Owner',
        email: ownerEmail || '',
        role: 'owner',
      },
    [maker, store.ownerId, ownerEmail],
  );
  const [supplierId, setSupplierId] = useState(suppliers[0]?.id ?? '');
  const [warehouseId, setWarehouseId] = useState(
    warehouses.find((w) => w.isDefault)?.id ?? warehouses[0]?.id ?? 'wh_main',
  );
  const [lines, setLines] = useState<
    { productId: string; qty: number; unitCost: number; batchNo?: string; expiryDate?: string }[]
  >([]);
  const [paidInput, setPaidInput] = useState('');
  const [supplierInvoiceNo, setSupplierInvoiceNo] = useState('');
  const [dueDate, setDueDate] = useState('');
  const [paidMethod, setPaidMethod] = useState<SupplierPaymentMethod>('cash');
  const [fundingSource, setFundingSource] = useState<CashFundingSource>('SAFE');
  const [note, setNote] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ type: 'ok' | 'info'; text: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [pendingReceiveApproval, setPendingReceiveApproval] = useState<{
    snapshot: PurchaseReceivePayloadSnapshot;
    payloadJson: string;
    reasons: string[];
    severity: 'warning' | 'critical';
    summary: string;
    entityId: string;
    entityRef?: string;
    allowQueue: boolean;
  } | null>(null);

  const activeShift = useMemo(
    () => shifts.find((s) => s.status === 'open') ?? null,
    [shifts],
  );

  const pendingPurchaseApprovals = useMemo(
    () =>
      approvalRequests.filter(
        (r) =>
          (r.status === 'PENDING' || r.status === 'MODIFIED') &&
          r.actionType === 'PURCHASE_RECEIVE',
      ),
    [approvalRequests],
  );

  const effectivePolicy = useMemo(
    () => resolveApprovalPolicy(store.approvalPolicy, warehouseId),
    [store.approvalPolicy, warehouseId],
  );
  const requiresMakerChecker =
    effectivePolicy.enabled &&
    effectivePolicy.purchaseReceiveRequiresApproval !== false &&
    Boolean(maker);

  const applySupplierDefaults = (sup: Supplier | undefined) => {
    const terms = sup?.paymentTermsDays ?? 0;
    setDueDate(terms > 0 ? addDaysToIsoDate(todayIsoDate(), terms) : '');
    const pref = sup?.preferredPaymentMethod;
    if (pref && pref !== 'credit_note') setPaidMethod(pref);
    else setPaidMethod('cash');
  };

  const openModal = () => {
    const activeSuppliers = suppliers.filter((s) => s.isActive !== false);
    const defaultSup = activeSuppliers[0] ?? suppliers[0];
    setSupplierId(defaultSup?.id ?? '');
    setWarehouseId(warehouses.find((w) => w.isDefault)?.id ?? warehouses[0]?.id ?? 'wh_main');
    const first = products[0];
    setLines(
      first
        ? [{ productId: first.id, qty: 10, unitCost: first.lastCost, batchNo: '', expiryDate: '' }]
        : [],
    );
    setPaidInput('');
    setSupplierInvoiceNo('');
    applySupplierDefaults(defaultSup);
    setFundingSource(activeShift ? 'DRAWER' : 'SAFE');
    setNote('');
    setError(null);
    setShowModal(true);
  };

  const total = lines.reduce((acc, l) => acc + l.qty * l.unitCost, 0);
  const resolvedPaid = paidInput.trim() === '' ? total : Math.max(0, Math.min(total, Number(paidInput) || 0));
  const needsDrawerShift =
    resolvedPaid > 0 && paidMethod === 'cash' && fundingSource === 'DRAWER' && !activeShift;

  const handleReceive = async (e: React.FormEvent) => {
    e.preventDefault();
    if (readOnly) return;
    setError(null);
    const supplier = suppliers.find((s) => s.id === supplierId);
    const warehouse = warehouses.find((w) => w.id === warehouseId);
    if (!supplier || !warehouse || lines.length === 0) return;

    if (needsDrawerShift) {
      setError('No open cash register shift found. Open a shift first or choose Safe / Petty Cash.');
      return;
    }

    const validItems = lines
      .map((l) => {
        const product = products.find((p) => p.id === l.productId);
        return product
          ? {
              product,
              qty: l.qty,
              unitCost: l.unitCost,
              batchNo: l.batchNo?.trim() || undefined,
              expiryDate: l.expiryDate?.trim() || undefined,
            }
          : null;
      })
      .filter(
        (
          x,
        ): x is {
          product: Product;
          qty: number;
          unitCost: number;
          batchNo: string | undefined;
          expiryDate: string | undefined;
        } => x !== null,
      );

    if (validItems.length === 0) return;

    const totalUnits = validItems.reduce((acc, it) => acc + Math.max(1, Math.floor(it.qty)), 0);
    const resolvedSource: CashFundingSource =
      paidMethod === 'cash' ? (fundingSource === 'DRAWER' ? 'DRAWER' : 'SAFE') : 'BANK';
    const cashFromDrawer =
      resolvedPaid > 0 && paidMethod === 'cash' && resolvedSource === 'DRAWER'
        ? Math.round(resolvedPaid)
        : 0;

    const evalRes = evaluatePurchaseReceiveApproval(effectivePolicy, {
      total,
      cashFromDrawer,
      totalUnits,
    });

    if (evalRes.requiresApproval && maker) {
      const unpaidAdded = Math.max(0, Math.round(total - resolvedPaid));
      const snapshot: PurchaseReceivePayloadSnapshot = {
        kind: 'PURCHASE_RECEIVE',
        supplierId: supplier.id,
        supplierName: supplier.name,
        warehouseId: warehouse.id,
        warehouseName: warehouse.name,
        ...(supplierInvoiceNo.trim() ? { supplierInvoiceNo: supplierInvoiceNo.trim().slice(0, 64) } : {}),
        ...(dueDate ? { dueDate } : {}),
        paidAmount: Math.round(resolvedPaid),
        paidMethod,
        fundingSource: resolvedSource,
        cashFromDrawer,
        ...(cashFromDrawer > 0 && activeShift ? { shiftId: activeShift.id } : {}),
        ...(note.trim() ? { note: note.trim().slice(0, 240) } : {}),
        total: Math.round(total),
        totalUnits,
        items: validItems.map((it) => {
          const q = Math.max(1, Math.floor(it.qty));
          const c = Math.max(0, Number(it.unitCost) || 0);
          return {
            productId: it.product.id,
            sku: it.product.sku,
            name: it.product.name,
            qty: q,
            unitCost: c,
            lineTotal: Math.round(q * c),
            expectedStock: it.product.stock,
            ...(it.batchNo ? { batchNo: it.batchNo.slice(0, 64) } : {}),
            ...(it.expiryDate ? { expiryDate: it.expiryDate } : {}),
          };
        }),
        original: {
          supplierBalance: Number(supplier.balance) || 0,
          totalUnits,
        },
        requested: {
          total: Math.round(total),
          paidAmount: Math.round(resolvedPaid),
          unpaidAddedToAp: unpaidAdded,
          cashFromDrawer,
          nextSupplierBalance: (Number(supplier.balance) || 0) + unpaidAdded,
        },
      };
      const payloadJson = JSON.stringify(snapshot);
      const allowQueue = payloadJson.length <= MAX_APPROVAL_PAYLOAD_LEN;
      setPendingReceiveApproval({
        snapshot,
        payloadJson,
        reasons: evalRes.reasons,
        severity: evalRes.severity,
        summary: `Receive ${totalUnits} unit(s) from ${supplier.name} (${formatMoney(total, store.currency)})`,
        entityId: supplier.id,
        entityRef: supplierInvoiceNo.trim() || undefined,
        allowQueue,
      });
      return;
    }

    setSaving(true);
    try {
      await receivePurchase({
        storeId: store.id,
        supplier,
        warehouse,
        items: validItems,
        paidAmount: resolvedPaid,
        supplierInvoiceNo: supplierInvoiceNo.trim() || undefined,
        dueDate: dueDate || undefined,
        paidMethod,
        fundingSource: resolvedSource,
        activeShift,
        note,
      });
      setNotice({
        type: 'ok',
        text: `Received ${totalUnits} unit(s) from ${supplier.name} into ${store.stockMethod ?? 'FIFO'} stock.`,
      });
      setShowModal(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to receive purchase order.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-4">
      <div className="bg-white border border-slate-200 rounded-xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold text-slate-900">Purchase Orders &amp; GRN</h2>
          <p className="text-xs text-slate-500">
            Pre-staged Maker–Checker Purchase Orders (zero stock on create/import), arrival variance control, printable PO/GRN/Audit sheets, and direct GRN receiving.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex rounded-lg border border-slate-200 bg-slate-100 p-0.5 text-xs font-semibold">
            <button
              type="button"
              onClick={() => setActiveTab('orders')}
              className={`rounded-md px-3 py-1.5 transition cursor-pointer ${
                activeTab === 'orders'
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Purchase Orders (PO)
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('grns')}
              className={`rounded-md px-3 py-1.5 transition cursor-pointer ${
                activeTab === 'grns'
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Direct Receive / GRNs ({purchases.length})
            </button>
          </div>
          {!readOnly && activeTab === 'grns' && (
            <button
              onClick={openModal}
              disabled={suppliers.length === 0 || products.length === 0}
              className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 disabled:opacity-50 rounded-lg whitespace-nowrap cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Receive Purchase</span>
            </button>
          )}
        </div>
      </div>

      {activeTab === 'orders' ? (
        <PurchaseOrdersPanel
          store={store}
          suppliers={suppliers}
          warehouses={warehouses}
          products={products}
          shifts={shifts}
          actor={effectiveActor}
        />
      ) : (
        <div className="space-y-4">

      {notice && (
        <div
          className={`flex flex-wrap items-center justify-between gap-2 rounded-xl px-4 py-3 text-xs border ${
            notice.type === 'ok'
              ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
              : 'bg-sky-50 border-sky-200 text-sky-900'
          }`}
        >
          <span>{notice.text}</span>
          <div className="flex items-center gap-2">
            {notice.type === 'info' && onOpenApprovals && (
              <button
                type="button"
                onClick={onOpenApprovals}
                className="px-2.5 py-1 text-[11px] font-medium bg-sky-700 text-white rounded hover:bg-sky-800 cursor-pointer"
              >
                Open Approvals
              </button>
            )}
            <button
              type="button"
              onClick={() => setNotice(null)}
              className="text-current opacity-60 hover:opacity-100 cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}

      {pendingPurchaseApprovals.length > 0 && (
        <div className="bg-amber-50 border border-amber-200 rounded-xl px-4 py-3 flex flex-wrap items-center justify-between gap-2 text-xs text-amber-900">
          <div className="flex items-center gap-2">
            <Clock className="w-4 h-4 text-amber-700 shrink-0" />
            <span>
              <strong>{pendingPurchaseApprovals.length}</strong> pending Purchase Receive / GRN approval request(s) awaiting Checker review before stock is added.
            </span>
          </div>
          {onOpenApprovals && (
            <button
              type="button"
              onClick={onOpenApprovals}
              className="px-3 py-1.5 text-xs font-medium text-white bg-amber-600 hover:bg-amber-700 rounded-lg whitespace-nowrap cursor-pointer"
            >
              Review in Approvals
            </button>
          )}
        </div>
      )}

      {!readOnly && (suppliers.length === 0 || products.length === 0) && (
        <div className="bg-amber-50 border border-amber-200 rounded-xl p-4 text-xs text-amber-800">
          Add at least one supplier and one product before receiving a purchase order.
        </div>
      )}

      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-medium text-slate-500">
                <th className="text-left px-4 py-2.5">PO / GRN</th>
                <th className="text-left px-4 py-2.5">Date</th>
                <th className="text-left px-4 py-2.5">Supplier / Invoice #</th>
                <th className="text-left px-4 py-2.5">Due Date</th>
                <th className="text-right px-4 py-2.5">Items</th>
                <th className="text-left px-4 py-2.5">Payment</th>
                <th className="text-right px-4 py-2.5">Total</th>
                <th className="text-right px-4 py-2.5">Paid</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {purchases.length === 0 ? (
                <tr>
                  <td colSpan={8} className="py-14 text-center text-xs text-slate-500">
                    No purchase orders recorded yet.
                  </td>
                </tr>
              ) : (
                purchases.map((po) => {
                  const unpaid = Math.max(0, po.total - po.paidAmount);
                  const overdue = unpaid > 0 && po.status !== 'cancelled' ? daysOverdue(po.dueDate) : 0;
                  return (
                    <tr key={po.id} className="hover:bg-slate-50/70">
                      <td className="px-4 py-3 font-mono text-xs font-medium text-slate-900">
                        <div>{po.poNumber}</div>
                        {po.grnNumber && (
                          <div className="text-[10px] font-normal text-slate-500">{po.grnNumber}</div>
                        )}
                      </td>
                      <td className="px-4 py-3 text-xs text-slate-600 tabular-nums whitespace-nowrap">
                        {po.purchaseDate}
                      </td>
                      <td className="px-4 py-3 text-xs text-slate-700">
                        <div>{po.supplierName || '—'}</div>
                        {po.supplierInvoiceNo && (
                          <div className="text-[10px] font-mono text-slate-500">
                            Inv: {po.supplierInvoiceNo}
                          </div>
                        )}
                      </td>
                      <td className="px-4 py-3 text-xs tabular-nums whitespace-nowrap">
                        {po.dueDate ? (
                          <div className="flex items-center gap-1.5">
                            <span className={overdue > 0 ? 'text-red-700 font-medium' : 'text-slate-600'}>
                              {po.dueDate}
                            </span>
                            {overdue > 0 && (
                              <span className="px-1.5 py-0.5 text-[10px] font-semibold bg-red-50 text-red-700 border border-red-200 rounded">
                                {overdue}d overdue
                              </span>
                            )}
                          </div>
                        ) : (
                          <span className="text-slate-400">—</span>
                        )}
                      </td>
                      <td className="px-4 py-3 text-right font-mono text-xs tabular-nums text-slate-600">
                        {po.items.reduce((acc, i) => acc + i.qty, 0)}
                      </td>
                      <td className="px-4 py-3 text-xs capitalize font-medium">
                        <span
                          className={
                            po.paymentStatus === 'paid'
                              ? 'text-emerald-700'
                              : po.paymentStatus === 'partial'
                                ? 'text-amber-700'
                                : 'text-red-700'
                          }
                        >
                          {po.paymentStatus}
                        </span>
                      </td>
                      <td className="px-4 py-3 text-right font-mono text-xs tabular-nums font-medium text-slate-900">
                        {formatMoney(po.total, store.currency)}
                      </td>
                      <td className="px-4 py-3 text-right font-mono text-xs tabular-nums text-slate-600">
                        {formatMoney(po.paidAmount, store.currency)}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {showModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
          <form
            onSubmit={handleReceive}
            className="bg-white border border-slate-200 rounded-xl w-full max-w-2xl max-h-[92vh] flex flex-col overflow-hidden"
          >
            <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between">
              <h3 className="text-sm font-semibold text-slate-900">Receive Purchase Order / GRN</h3>
              <button
                type="button"
                onClick={() => setShowModal(false)}
                className="p-1 text-slate-500 hover:text-slate-900 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-5 overflow-y-auto space-y-4 text-xs">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-slate-600 mb-1">Supplier *</label>
                  <select
                    required
                    value={supplierId}
                    onChange={(e) => {
                      setSupplierId(e.target.value);
                      applySupplierDefaults(suppliers.find((s) => s.id === e.target.value));
                    }}
                    className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg"
                  >
                    {suppliers.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name}
                        {s.isActive === false ? ' (Inactive)' : ''}
                        {(s.paymentTermsDays ?? 0) > 0 ? ` · Net ${s.paymentTermsDays}` : ' · COD'}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-slate-600 mb-1">Warehouse *</label>
                  <select
                    required
                    value={warehouseId}
                    onChange={(e) => setWarehouseId(e.target.value)}
                    className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg"
                  >
                    {warehouses.map((w) => (
                      <option key={w.id} value={w.id}>
                        {w.name}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-slate-600 mb-1">Supplier Invoice No</label>
                  <input
                    value={supplierInvoiceNo}
                    onChange={(e) => setSupplierInvoiceNo(e.target.value)}
                    placeholder="e.g. INV-2026-041"
                    className="w-full px-3 py-2 font-mono bg-slate-50 border border-slate-200 rounded-lg"
                  />
                </div>
                <div>
                  <label className="block text-slate-600 mb-1">Payment Due Date</label>
                  <input
                    type="date"
                    value={dueDate}
                    onChange={(e) => setDueDate(e.target.value)}
                    className="w-full px-3 py-2 font-mono bg-slate-50 border border-slate-200 rounded-lg"
                  />
                </div>
              </div>

              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <span className="font-medium text-slate-700">Order Items</span>
                  <button
                    type="button"
                    onClick={() => {
                      const p = products[0];
                      if (p) {
                        setLines([
                          ...lines,
                          { productId: p.id, qty: 1, unitCost: p.lastCost, batchNo: '', expiryDate: '' },
                        ]);
                      }
                    }}
                    className="text-xs font-medium text-teal-700 hover:text-teal-800 cursor-pointer"
                  >
                    + Add Line
                  </button>
                </div>
                {lines.map((line, idx) => (
                  <div key={idx} className="p-2.5 bg-slate-50/70 border border-slate-200 rounded-lg space-y-2">
                    <div className="grid grid-cols-12 gap-2 items-center">
                      <select
                        value={line.productId}
                        onChange={(e) => {
                          const p = products.find((item) => item.id === e.target.value);
                          setLines(
                            lines.map((l, i) =>
                              i === idx
                                ? {
                                    ...l,
                                    productId: e.target.value,
                                    unitCost: p?.lastCost ?? l.unitCost,
                                  }
                                : l,
                            ),
                          );
                        }}
                        className="col-span-6 px-2.5 py-2 bg-white border border-slate-200 rounded-lg"
                      >
                        {products.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.name}
                          </option>
                        ))}
                      </select>
                      <input
                        type="number"
                        min={1}
                        value={line.qty}
                        onChange={(e) =>
                          setLines(
                            lines.map((l, i) =>
                              i === idx
                                ? { ...l, qty: Math.max(1, Number(e.target.value) || 1) }
                                : l,
                            ),
                          )
                        }
                        className="col-span-2 px-2 py-2 font-mono text-right bg-white border border-slate-200 rounded-lg"
                      />
                      <input
                        type="number"
                        min={0}
                        value={line.unitCost}
                        onChange={(e) =>
                          setLines(
                            lines.map((l, i) =>
                              i === idx
                                ? { ...l, unitCost: Math.max(0, Number(e.target.value) || 0) }
                                : l,
                            ),
                          )
                        }
                        className="col-span-3 px-2 py-2 font-mono text-right bg-white border border-slate-200 rounded-lg"
                      />
                      <button
                        type="button"
                        onClick={() => setLines(lines.filter((_, i) => i !== idx))}
                        className="col-span-1 flex justify-center text-slate-400 hover:text-red-700 cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      <input
                        type="text"
                        placeholder="Batch / Lot No (optional)"
                        value={line.batchNo ?? ''}
                        onChange={(e) =>
                          setLines(
                            lines.map((l, i) => (i === idx ? { ...l, batchNo: e.target.value } : l)),
                          )
                        }
                        className="px-2.5 py-1.5 font-mono text-[11px] bg-white border border-slate-200 rounded-md"
                      />
                      <div className="flex items-center gap-1.5">
                        <span className="text-[10px] text-slate-500 shrink-0">Exp:</span>
                        <input
                          type="date"
                          value={line.expiryDate ?? ''}
                          onChange={(e) =>
                            setLines(
                              lines.map((l, i) =>
                                i === idx ? { ...l, expiryDate: e.target.value } : l,
                              ),
                            )
                          }
                          className="w-full px-2 py-1.5 font-mono text-[11px] bg-white border border-slate-200 rounded-md"
                        />
                      </div>
                    </div>
                  </div>
                ))}
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-2 border-t border-slate-200">
                <div>
                  <label className="block text-slate-600 mb-1">
                    Paid Now (blank = full, 0 = credit)
                  </label>
                  <input
                    type="number"
                    min={0}
                    max={total}
                    value={paidInput}
                    onChange={(e) => setPaidInput(e.target.value)}
                    placeholder={String(total)}
                    className="w-full px-3 py-2 font-mono bg-slate-50 border border-slate-200 rounded-lg"
                  />
                </div>
                <div>
                  <label className="block text-slate-600 mb-1">Note</label>
                  <input
                    value={note}
                    onChange={(e) => setNote(e.target.value)}
                    placeholder="Delivery or credit note..."
                    className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg"
                  />
                </div>
                {resolvedPaid > 0 && (
                  <>
                    <div>
                      <label className="block text-slate-600 mb-1">Payment Method</label>
                      <select
                        value={paidMethod}
                        onChange={(e) => setPaidMethod(e.target.value as SupplierPaymentMethod)}
                        className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg"
                      >
                        {RECEIVE_METHODS.map((m) => (
                          <option key={m} value={m}>
                            {SUPPLIER_PAYMENT_METHOD_LABELS[m]}
                          </option>
                        ))}
                      </select>
                    </div>
                    {paidMethod === 'cash' && (
                      <div>
                        <label className="block text-slate-600 mb-1">Cash Funding Source</label>
                        <select
                          value={fundingSource}
                          onChange={(e) => setFundingSource(e.target.value as CashFundingSource)}
                          className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg"
                        >
                          <option value="DRAWER">POS Cash Drawer (auto Pay Out)</option>
                          <option value="SAFE">Back-Office Safe / Petty Cash</option>
                        </select>
                      </div>
                    )}
                  </>
                )}
              </div>

              {needsDrawerShift && (
                <div className="flex items-start gap-2 p-2.5 bg-amber-50 border border-amber-200 rounded-lg text-[11px] text-amber-800">
                  <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                  <span>
                    No open register shift is active. Open a shift in Cash Shifts first or switch Cash Funding Source to <strong>Back-Office Safe / Petty Cash</strong>.
                  </span>
                </div>
              )}

              {error && (
                <div className="p-2.5 text-[11px] text-red-700 bg-red-50 border border-red-200 rounded-lg">
                  {error}
                </div>
              )}

              <div className="flex justify-between items-center text-sm font-semibold pt-1">
                <span>PO Total</span>
                <span className="font-mono">{formatMoney(total, store.currency)}</span>
              </div>
              {resolvedPaid < total && (
                <div className="flex justify-between items-center text-xs text-amber-800">
                  <span>Added to Accounts Payable</span>
                  <span className="font-mono font-semibold">
                    {formatMoney(total - resolvedPaid, store.currency)}
                  </span>
                </div>
              )}
            </div>
            <div className="px-5 py-3.5 border-t border-slate-200 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowModal(false)}
                className="px-4 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-lg cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={saving || lines.length === 0 || needsDrawerShift}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 disabled:opacity-50 rounded-lg cursor-pointer"
              >
                {requiresMakerChecker && <ShieldCheck className="w-3.5 h-3.5" />}
                <span>
                  {saving
                    ? 'Receiving...'
                    : requiresMakerChecker
                      ? `Submit ${store.stockMethod ?? 'FIFO'} Receive for Approval`
                      : `Receive into ${store.stockMethod ?? 'FIFO'} Stock`}
                </span>
              </button>
            </div>
          </form>
        </div>
      )}

      {pendingReceiveApproval && maker && (
        <ApprovalPinModal
          store={store}
          members={members}
          ownerEmail={ownerEmail}
          maker={maker}
          branchId={pendingReceiveApproval.snapshot.warehouseId}
          actionType="PURCHASE_RECEIVE"
          entityType="purchase"
          entityId={pendingReceiveApproval.entityId}
          entityRef={pendingReceiveApproval.entityRef}
          summary={pendingReceiveApproval.summary}
          payloadJson={pendingReceiveApproval.payloadJson}
          reasons={pendingReceiveApproval.reasons}
          severity={pendingReceiveApproval.severity}
          diffRows={buildApprovalDiffRows(
            {
              id: 'preview',
              ownerId: store.id,
              tenantId: store.id,
              branchId: pendingReceiveApproval.snapshot.warehouseId,
              actionType: 'PURCHASE_RECEIVE',
              entityType: 'purchase',
              entityId: pendingReceiveApproval.entityId,
              summary: pendingReceiveApproval.summary,
              payloadJson: pendingReceiveApproval.payloadJson,
              reason: '',
              status: 'PENDING',
              approvalMode: 'queue',
              makerUserId: maker.userId,
              makerName: maker.name,
              makerRole: maker.role,
              idempotencyKey: 'preview_key',
              createdAtMs: Date.now(),
              expiresAtMs: Date.now() + 86400000,
            },
            store.currency,
          )}
          allowInlinePin={true}
          allowQueue={pendingReceiveApproval.allowQueue}
          onApprovedByPin={async (checker, reason, checkerNote) => {
            const pending = pendingReceiveApproval;
            setSaving(true);
            try {
              const res = await executeInlinePinPurchaseReceive({
                store,
                snapshot: pending.snapshot,
                reason,
                maker,
                checker,
                checkerNote,
                payloadJson: pending.payloadJson,
              });
              setNotice({
                type: 'ok',
                text: `Approved by ${checker.name} · Received ${res.poNumber} (${res.grnNumber}) — ${pending.snapshot.totalUnits} unit(s) added to ${store.stockMethod ?? 'FIFO'} stock.`,
              });
              setPendingReceiveApproval(null);
              setShowModal(false);
            } finally {
              setSaving(false);
            }
          }}
          onSubmittedToQueue={async () => {
            setNotice({
              type: 'info',
              text: `Purchase receive (${pendingReceiveApproval.snapshot.totalUnits} units from ${pendingReceiveApproval.snapshot.supplierName}) submitted to Maker-Checker Approvals Queue.`,
            });
            setPendingReceiveApproval(null);
            setShowModal(false);
          }}
          onClose={() => setPendingReceiveApproval(null)}
        />
      )}
        </div>
      )}
    </div>
  );
}
