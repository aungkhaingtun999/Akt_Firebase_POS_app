import { useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowDownRight,
  ArrowUpRight,
  Camera,
  Clock,
  RefreshCw,
  ScanBarcode,
  SlidersHorizontal,
  X,
} from 'lucide-react';
import { ApprovalPinModal } from '../components/ApprovalPinModal';
import { CameraBarcodeScannerModal } from '../components/CameraBarcodeScannerModal';
import { useCriticalAction } from '../components/CriticalActionModal';
import {
  buildApprovalDiffRows,
  buildStockAdjustPayloadSnapshot,
  evaluateStockAdjustmentApproval,
  resolveApprovalPolicy,
} from '../lib/approvalPolicy';
import {
  getDaysUntilExpiry,
  getExpiryStatus,
  sortLotsByMethod,
  summarizeExpiryAlerts,
} from '../lib/expiry';
import { formatMoney, formatNumber, formatTimestamp } from '../lib/format';
import { useReadOnly } from '../lib/readOnly';
import { recordInlinePinApproval } from '../services/approvalService';
import { adjustStock, reconcileProductStock } from '../services/erpService';
import type {
  ApprovalActor,
  ApprovalRequest,
  FifoLot,
  InventoryMovement,
  Product,
  StockAdjustmentCategory,
  StoreMember,
  StoreSettings,
  Warehouse,
} from '../types/erp';

interface InventoryViewProps {
  store: StoreSettings;
  products: Product[];
  warehouses: Warehouse[];
  fifoLots: FifoLot[];
  movements: InventoryMovement[];
  approvalRequests?: ApprovalRequest[];
  members?: StoreMember[];
  maker?: ApprovalActor;
  onOpenApprovals?: () => void;
  onOpenBarcodes?: () => void;
}

const ADJUST_CATEGORIES: { value: StockAdjustmentCategory; label: string }[] = [
  { value: 'damage', label: 'Damage' },
  { value: 'write_off', label: 'Write-Off' },
  { value: 'shrinkage', label: 'Shrinkage / Loss' },
  { value: 'recount', label: 'Physical Recount' },
  { value: 'bonus', label: 'Supplier Bonus' },
  { value: 'correction', label: 'Manual Correction' },
];

export function InventoryView({
  store,
  products,
  warehouses,
  fifoLots,
  movements,
  approvalRequests = [],
  members = [],
  maker,
  onOpenApprovals,
  onOpenBarcodes,
}: InventoryViewProps) {
  const confirmAction = useCriticalAction();
  const readOnly = useReadOnly();
  const [tab, setTab] = useState<'lots' | 'movements'>('lots');
  const [showAdjust, setShowAdjust] = useState(false);
  const [productId, setProductId] = useState(products[0]?.id ?? '');
  const [warehouseId, setWarehouseId] = useState(warehouses[0]?.id ?? 'wh_main');
  const [direction, setDirection] = useState<'in' | 'out'>('in');
  const [category, setCategory] = useState<StockAdjustmentCategory>('recount');
  const [qty, setQty] = useState(1);
  const [unitCost, setUnitCost] = useState(0);
  const [batchNo, setBatchNo] = useState('');
  const [mfgDate, setMfgDate] = useState('');
  const [expiryDate, setExpiryDate] = useState('');
  const [note, setNote] = useState('');
  const [saving, setSaving] = useState(false);
  const [reconcilingId, setReconcilingId] = useState<string | null>(null);
  const [scanOpen, setScanOpen] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [adjustApprovalTarget, setAdjustApprovalTarget] = useState<{
    product: Product;
    warehouseId: string;
    direction: 'in' | 'out';
    category: StockAdjustmentCategory;
    qty: number;
    unitCost: number;
    batchNo?: string;
    mfgDate?: string;
    expiryDate?: string;
    note: string;
    payloadJson: string;
    reasons: string[];
    severity: 'warning' | 'critical';
  } | null>(null);

  const stockMethod = store.stockMethod ?? 'FIFO';
  const alertDays = store.expiryAlertDays ?? 30;
  const pendingAdjustCount = useMemo(
    () =>
      approvalRequests.filter(
        (r) => r.status === 'PENDING' && r.actionType === 'STOCK_ADJUSTMENT',
      ).length,
    [approvalRequests],
  );

  const valuation = useMemo(() => {
    const activeLots = fifoLots.filter((l) => l.qtyRemaining > 0);
    const totalValue = activeLots.reduce((acc, l) => acc + l.qtyRemaining * l.unitCost, 0);
    const totalUnits = activeLots.reduce((acc, l) => acc + l.qtyRemaining, 0);
    return { activeLots, totalValue, totalUnits };
  }, [fifoLots]);

  const expiryAlerts = useMemo(
    () => summarizeExpiryAlerts(fifoLots, products, alertDays),
    [fifoLots, products, alertDays],
  );

  const sortedLots = useMemo(
    () => sortLotsByMethod(fifoLots, stockMethod),
    [fifoLots, stockMethod],
  );

  const stockMismatches = useMemo(() => {
    const lotSumByProduct = new Map<string, number>();
    for (const lot of fifoLots) {
      const rem = Number(lot.qtyRemaining);
      if (!Number.isFinite(rem) || rem <= 0) continue;
      lotSumByProduct.set(lot.productId, (lotSumByProduct.get(lot.productId) ?? 0) + rem);
    }
    return products
      .map((product) => {
        const lotStock = lotSumByProduct.get(product.id) ?? 0;
        const productStock = Number(product.stock) || 0;
        const diff = Math.round((productStock - lotStock) * 1000000) / 1000000;
        return { product, productStock, lotStock, diff };
      })
      .filter((row) => Math.abs(row.diff) > 0.000001);
  }, [products, fifoLots]);

  const handleReconcile = async (
    product: Product,
    target: 'match_product' | 'match_lots',
  ) => {
    if (readOnly || reconcilingId) return;
    const defaultWhId =
      warehouses.find((w) => w.isDefault)?.id ?? warehouses[0]?.id ?? 'wh_main';
    setReconcilingId(`${product.id}:${target}`);
    try {
      const res = await reconcileProductStock({
        storeId: store.id,
        product,
        fifoLots,
        target,
        stockMethod,
        defaultWarehouseId: defaultWhId,
      });
      if (res.changed) {
        setToast(
          `Reconciled ${product.name}: Product ${res.afterProduct} · FIFO Lots ${res.afterLots}`,
        );
      } else {
        setToast(`${product.name} is already balanced.`);
      }
    } catch (err) {
      setToast(
        err instanceof Error ? `Reconcile failed: ${err.message}` : 'Reconcile failed.',
      );
    } finally {
      setReconcilingId(null);
    }
  };

  const prodName = (id: string) => products.find((p) => p.id === id)?.name ?? id;

  const openAdjust = () => {
    const first = products[0];
    setProductId(first?.id ?? '');
    setUnitCost(first?.lastCost ?? 0);
    setWarehouseId(warehouses.find((w) => w.isDefault)?.id ?? warehouses[0]?.id ?? 'wh_main');
    setDirection('in');
    setCategory('recount');
    setQty(1);
    setBatchNo('');
    setMfgDate('');
    setExpiryDate('');
    setNote('');
    setShowAdjust(true);
  };

  const handleAdjust = async (e: React.FormEvent) => {
    e.preventDefault();
    if (readOnly) return;
    const product = products.find((p) => p.id === productId);
    if (!product) return;
    const isOut = direction === 'out';
    const nextStock = isOut ? Math.max(0, product.stock - qty) : product.stock + qty;
    const effectiveCost = isOut ? product.lastCost : unitCost;
    const policy = resolveApprovalPolicy(store.approvalPolicy, warehouseId);
    const evalRes = evaluateStockAdjustmentApproval(policy, {
      direction,
      qty,
      unitCost: effectiveCost,
      category,
    });

    if (evalRes.requiresApproval && maker) {
      const snap = buildStockAdjustPayloadSnapshot({
        product,
        warehouseId,
        direction,
        qty,
        unitCost: effectiveCost,
        category,
        batchNo: direction === 'in' ? batchNo.trim() || undefined : undefined,
        mfgDate: direction === 'in' ? mfgDate.trim() || undefined : undefined,
        expiryDate: direction === 'in' ? expiryDate.trim() || undefined : undefined,
      });
      setAdjustApprovalTarget({
        product,
        warehouseId,
        direction,
        category,
        qty,
        unitCost: effectiveCost,
        batchNo: direction === 'in' ? batchNo.trim() || undefined : undefined,
        mfgDate: direction === 'in' ? mfgDate.trim() || undefined : undefined,
        expiryDate: direction === 'in' ? expiryDate.trim() || undefined : undefined,
        note: note.trim(),
        payloadJson: JSON.stringify(snap),
        reasons: evalRes.reasons,
        severity: evalRes.severity,
      });
      setShowAdjust(false);
      return;
    }

    const check = await confirmAction({
      severity: isOut ? 'critical' : 'warning',
      title: isOut
        ? `Deduct Stock: ${product.name}`
        : `Add Manual Stock: ${product.name}`,
      description: isOut
        ? 'Manual stock deduction reduces live inventory and records a write-off/adjustment in the FIFO ledger.'
        : 'Manual stock addition creates a new FIFO cost layer and increases available inventory.',
      target: `${product.name} (${product.sku})`,
      action: isOut ? 'STOCK_ADJUST_OUT' : 'STOCK_ADJUST_IN',
      entity: 'inventory',
      storeId: store.id,
      beforeAfter: `category=${category}, stock: ${product.stock} → ${nextStock} ${product.unit} (${isOut ? '-' : '+'}${qty})`,
      requireKeyword: isOut ? 'ADJUST' : undefined,
      confirmLabel: isOut ? 'Confirm Stock Deduction' : 'Confirm Stock Addition',
    });
    if (!check.confirmed) return;

    const finalNote = `${category}: ${note.trim() ? `${note.trim()} — ${check.comment}` : check.comment}`;
    setSaving(true);
    try {
      await adjustStock({
        storeId: store.id,
        product,
        warehouseId,
        fifoLots,
        direction,
        qty,
        unitCost: effectiveCost,
        stockMethod,
        batchNo: direction === 'in' ? batchNo.trim() || undefined : undefined,
        mfgDate: direction === 'in' ? mfgDate.trim() || undefined : undefined,
        expiryDate: direction === 'in' ? expiryDate.trim() || undefined : undefined,
        note: finalNote,
      });
      setShowAdjust(false);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-4">
      {toast && (
        <div className="px-4 py-2.5 text-xs bg-emerald-50 border border-emerald-200 text-emerald-800 rounded-xl flex items-center justify-between gap-2">
          <span>{toast}</span>
          <button
            type="button"
            onClick={() => setToast(null)}
            className="text-emerald-700 hover:text-emerald-900 cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}
      {pendingAdjustCount > 0 && (
        <div className="px-4 py-2.5 text-xs bg-amber-50 border border-amber-200 text-amber-900 rounded-xl flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Clock className="w-4 h-4 text-amber-600 shrink-0" />
            <span>
              <strong>{pendingAdjustCount}</strong> stock adjustment request(s) awaiting Maker-Checker approval.
            </span>
          </div>
          {onOpenApprovals && (
            <button
              type="button"
              onClick={onOpenApprovals}
              className="px-2.5 py-1 text-[11px] font-medium bg-amber-600 text-white rounded hover:bg-amber-700 cursor-pointer"
            >
              Review Queue
            </button>
          )}
        </div>
      )}
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
        <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-1">
          <div className="flex items-center justify-between text-xs text-slate-500">
            <span>{stockMethod} Inventory Valuation</span>
            <span className="px-1.5 py-0.5 text-[10px] font-mono font-semibold bg-teal-50 text-teal-800 border border-teal-200 rounded">
              {stockMethod}
            </span>
          </div>
          <div className="text-2xl font-semibold font-mono tabular-nums text-slate-900">
            {formatMoney(valuation.totalValue, store.currency)}
          </div>
          <div className="text-xs text-slate-500">
            {formatNumber(valuation.totalUnits)} units · {valuation.activeLots.length} open lots
          </div>
        </div>
        <div
          className={`border rounded-xl p-5 space-y-1 ${
            expiryAlerts.expiredCount > 0
              ? 'bg-red-50/70 border-red-200'
              : 'bg-white border-slate-200'
          }`}
        >
          <div className="flex items-center justify-between text-xs text-slate-600">
            <span>Expired Stock Alarm</span>
            {expiryAlerts.expiredCount > 0 && (
              <AlertTriangle className="w-4 h-4 text-red-600" />
            )}
          </div>
          <div
            className={`text-2xl font-semibold font-mono tabular-nums ${
              expiryAlerts.expiredCount > 0 ? 'text-red-700' : 'text-slate-900'
            }`}
          >
            {formatNumber(expiryAlerts.expiredCount)}
          </div>
          <div className="text-xs text-slate-500">
            {formatNumber(expiryAlerts.expiredUnits)} units past expiry date
          </div>
        </div>
        <div
          className={`border rounded-xl p-5 space-y-1 ${
            expiryAlerts.expiringSoonCount > 0
              ? 'bg-amber-50/70 border-amber-200'
              : 'bg-white border-slate-200'
          }`}
        >
          <div className="flex items-center justify-between text-xs text-slate-600">
            <span>Expiring Soon (&le;{alertDays}d)</span>
            {expiryAlerts.expiringSoonCount > 0 && (
              <AlertTriangle className="w-4 h-4 text-amber-600" />
            )}
          </div>
          <div
            className={`text-2xl font-semibold font-mono tabular-nums ${
              expiryAlerts.expiringSoonCount > 0 ? 'text-amber-700' : 'text-slate-900'
            }`}
          >
            {formatNumber(expiryAlerts.expiringSoonCount)}
          </div>
          <div className="text-xs text-slate-500">
            {formatNumber(expiryAlerts.expiringSoonUnits)} units approaching expiry
          </div>
        </div>
        <div className="bg-white border border-slate-200 rounded-xl p-5 flex flex-col justify-between gap-2">
          <div className="text-xs text-slate-500">
            {readOnly ? 'Barcode Labels (Local)' : 'Stock Actions & Barcodes'}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {!readOnly && (
              <button
                onClick={openAdjust}
                disabled={products.length === 0}
                className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 disabled:opacity-50 rounded-lg cursor-pointer"
              >
                <SlidersHorizontal className="w-3.5 h-3.5" />
                <span>Adjust Stock</span>
              </button>
            )}
            {onOpenBarcodes && (
              <button
                onClick={onOpenBarcodes}
                disabled={products.length === 0}
                className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 disabled:opacity-50 rounded-lg cursor-pointer"
              >
                <ScanBarcode className="w-3.5 h-3.5" />
                <span>Barcodes</span>
              </button>
            )}
          </div>
        </div>
      </div>

      {!readOnly && stockMismatches.length > 0 && (
        <div className="bg-amber-50/90 border border-amber-200 rounded-xl p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-xs text-amber-900">
              <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
              <span>
                <strong>{stockMismatches.length}</strong> product(s) have a mismatch between Product Stock and {stockMethod} Lots.
              </span>
            </div>
            <span className="text-[11px] text-amber-800">
              Choose which figure is accurate to sync both sides with an audit log.
            </span>
          </div>
          <div className="divide-y divide-amber-200/70 bg-white/80 border border-amber-200/70 rounded-lg overflow-hidden">
            {stockMismatches.map(({ product, productStock, lotStock, diff }) => {
              const busyProduct = reconcilingId === `${product.id}:match_product`;
              const busyLots = reconcilingId === `${product.id}:match_lots`;
              return (
                <div
                  key={product.id}
                  className="px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs"
                >
                  <div className="min-w-0">
                    <div className="font-medium text-slate-900 truncate">
                      {product.name}
                    </div>
                    <div className="text-[11px] text-slate-600 font-mono tabular-nums">
                      Product: <strong>{formatNumber(productStock)}</strong> · {stockMethod} Lots:{' '}
                      <strong>{formatNumber(lotStock)}</strong>{' '}
                      <span className="text-amber-700">
                        ({diff > 0 ? `+${diff}` : diff})
                      </span>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      disabled={Boolean(reconcilingId)}
                      onClick={() => handleReconcile(product, 'match_product')}
                      className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium bg-teal-700 text-white rounded hover:bg-teal-800 disabled:opacity-50 cursor-pointer"
                    >
                      <RefreshCw className={`w-3 h-3 ${busyProduct ? 'animate-spin' : ''}`} />
                      <span>Use Product ({formatNumber(productStock)})</span>
                    </button>
                    <button
                      type="button"
                      disabled={Boolean(reconcilingId)}
                      onClick={() => handleReconcile(product, 'match_lots')}
                      className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium bg-white text-slate-800 border border-slate-300 rounded hover:bg-slate-50 disabled:opacity-50 cursor-pointer"
                    >
                      <RefreshCw className={`w-3 h-3 ${busyLots ? 'animate-spin' : ''}`} />
                      <span>Use Lots ({formatNumber(lotStock)})</span>
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        <div className="px-5 py-3 border-b border-slate-200 flex items-center gap-2">
          <button
            onClick={() => setTab('lots')}
            className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer ${
              tab === 'lots'
                ? 'bg-teal-700 text-white'
                : 'text-slate-600 hover:bg-slate-100'
            }`}
          >
            {stockMethod} Cost Layers ({valuation.activeLots.length})
          </button>
          <button
            onClick={() => setTab('movements')}
            className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer ${
              tab === 'movements'
                ? 'bg-teal-700 text-white'
                : 'text-slate-600 hover:bg-slate-100'
            }`}
          >
            Movement Ledger ({movements.length})
          </button>
          <span className="ml-auto text-[11px] text-slate-500">
            Dispatch order: <strong className="text-slate-800">{stockMethod}</strong>
          </span>
        </div>

        {tab === 'lots' ? (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-medium text-slate-500">
                  <th className="text-left px-4 py-2.5">Product</th>
                  <th className="text-left px-4 py-2.5">Source / Ref</th>
                  <th className="text-left px-4 py-2.5">Batch / Expire</th>
                  <th className="text-right px-4 py-2.5">Unit Cost</th>
                  <th className="text-right px-4 py-2.5">Remaining / Init</th>
                  <th className="text-right px-4 py-2.5">Layer Value</th>
                  <th className="text-right px-4 py-2.5">Received</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {sortedLots.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="py-12 text-center text-xs text-slate-500">
                      No cost batches yet. Receive a purchase order or add opening stock.
                    </td>
                  </tr>
                ) : (
                  sortedLots.map((lot) => {
                    const expStatus = getExpiryStatus(lot.expiryDate, alertDays);
                    const daysLeft = getDaysUntilExpiry(lot.expiryDate);
                    const rowTone =
                      lot.qtyRemaining > 0 && expStatus === 'expired'
                        ? 'bg-red-50/50 hover:bg-red-50'
                        : lot.qtyRemaining > 0 && expStatus === 'expiring_soon'
                          ? 'bg-amber-50/40 hover:bg-amber-50/80'
                          : 'hover:bg-slate-50/70';
                    return (
                      <tr key={lot.id} className={rowTone}>
                        <td className="px-4 py-2.5 text-xs font-medium text-slate-900">
                          {prodName(lot.productId)}
                        </td>
                        <td className="px-4 py-2.5 text-xs text-slate-600">
                          <div className="capitalize">{lot.sourceType}</div>
                          {lot.sourceRef && (
                            <div className="font-mono text-[10px] text-slate-400">{lot.sourceRef}</div>
                          )}
                        </td>
                        <td className="px-4 py-2.5 text-xs">
                          {!lot.batchNo && !lot.expiryDate ? (
                            <span className="text-slate-300">—</span>
                          ) : (
                            <div className="space-y-0.5">
                              {lot.batchNo && (
                                <div className="font-mono text-[10px] text-slate-500">{lot.batchNo}</div>
                              )}
                              {lot.expiryDate && (
                                <span
                                  className={`inline-block font-mono text-[10px] px-1.5 py-0.5 rounded border ${
                                    expStatus === 'expired'
                                      ? 'bg-red-100 text-red-800 border-red-300 font-semibold'
                                      : expStatus === 'expiring_soon'
                                        ? 'bg-amber-100 text-amber-900 border-amber-300 font-semibold'
                                        : 'bg-slate-50 text-slate-600 border-slate-200'
                                  }`}
                                >
                                  {lot.expiryDate}
                                  {expStatus === 'expired'
                                    ? ' · EXPIRED'
                                    : expStatus === 'expiring_soon' && daysLeft !== null
                                      ? ` · ${daysLeft}d`
                                      : ''}
                                </span>
                              )}
                            </div>
                          )}
                        </td>
                        <td className="px-4 py-2.5 text-right font-mono text-xs tabular-nums text-slate-700">
                          {formatMoney(lot.unitCost, store.currency)}
                        </td>
                        <td className="px-4 py-2.5 text-right font-mono text-xs tabular-nums font-medium text-slate-900">
                          {lot.qtyRemaining} / {lot.qtyInitial}
                        </td>
                        <td className="px-4 py-2.5 text-right font-mono text-xs tabular-nums text-slate-900">
                          {formatMoney(lot.qtyRemaining * lot.unitCost, store.currency)}
                        </td>
                        <td className="px-4 py-2.5 text-right text-xs text-slate-500 tabular-nums">
                          {formatTimestamp(lot.receivedAtMs)}
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-medium text-slate-500">
                  <th className="text-left px-4 py-2.5">Date</th>
                  <th className="text-left px-4 py-2.5">Product</th>
                  <th className="text-left px-4 py-2.5">Type</th>
                  <th className="text-left px-4 py-2.5">Ref</th>
                  <th className="text-right px-4 py-2.5">Qty Change</th>
                  <th className="text-right px-4 py-2.5">Unit Cost</th>
                  <th className="text-left px-4 py-2.5">Note</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {movements.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="py-12 text-center text-xs text-slate-500">
                      No stock movements recorded yet.
                    </td>
                  </tr>
                ) : (
                  movements.map((m) => (
                    <tr key={m.id} className="hover:bg-slate-50/70">
                      <td className="px-4 py-2.5 text-xs text-slate-500 tabular-nums">
                        {formatTimestamp(m.createdAt)}
                      </td>
                      <td className="px-4 py-2.5 text-xs font-medium text-slate-900">
                        {m.productName}
                      </td>
                      <td className="px-4 py-2.5 text-xs capitalize text-slate-600">
                        {m.type.replace('_', ' ')}
                      </td>
                      <td className="px-4 py-2.5 text-xs font-mono text-slate-500">
                        {m.refNo || '—'}
                      </td>
                      <td
                        className={`px-4 py-2.5 text-right font-mono text-xs tabular-nums font-medium ${
                          m.qtyChange > 0 ? 'text-emerald-700' : 'text-red-700'
                        }`}
                      >
                        <span className="inline-flex items-center gap-0.5">
                          {m.qtyChange > 0 ? (
                            <ArrowUpRight className="w-3 h-3" />
                          ) : (
                            <ArrowDownRight className="w-3 h-3" />
                          )}
                          {m.qtyChange > 0 ? `+${m.qtyChange}` : m.qtyChange}
                        </span>
                      </td>
                      <td className="px-4 py-2.5 text-right font-mono text-xs tabular-nums text-slate-600">
                        {formatMoney(m.unitCost, store.currency)}
                      </td>
                      <td className="px-4 py-2.5 text-xs text-slate-500">{m.note || '—'}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {showAdjust && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
          <form
            onSubmit={handleAdjust}
            className="bg-white border border-slate-200 rounded-xl w-full max-w-md overflow-hidden"
          >
            <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between">
              <h3 className="text-sm font-semibold text-slate-900">Adjust Stock</h3>
              <button
                type="button"
                onClick={() => setShowAdjust(false)}
                className="p-1 text-slate-500 hover:text-slate-900 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-5 space-y-3 text-xs">
              <div>
                <label className="block text-slate-600 mb-1">Product</label>
                <div className="flex items-center gap-1.5">
                  <select
                    value={productId}
                    onChange={(e) => {
                      setProductId(e.target.value);
                      const p = products.find((item) => item.id === e.target.value);
                      if (p) setUnitCost(p.lastCost);
                    }}
                    className="flex-1 min-w-0 px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg"
                  >
                    {products.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name} (Stock: {p.stock})
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    onClick={() => setScanOpen(true)}
                    title="Scan product barcode with camera"
                    className="p-2 text-teal-800 bg-teal-50 border border-teal-200 hover:bg-teal-100 rounded-lg shrink-0 cursor-pointer"
                  >
                    <Camera className="w-4 h-4" />
                  </button>
                </div>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-slate-600 mb-1">Direction</label>
                  <select
                    value={direction}
                    onChange={(e) => {
                      const next = e.target.value as 'in' | 'out';
                      setDirection(next);
                      setCategory(next === 'out' ? 'damage' : 'recount');
                    }}
                    className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg"
                  >
                    <option value="in">Stock In (+)</option>
                    <option value="out">Stock Out (-)</option>
                  </select>
                </div>
                <div>
                  <label className="block text-slate-600 mb-1">Quantity</label>
                  <input
                    type="number"
                    min={1}
                    required
                    value={qty}
                    onChange={(e) => setQty(Math.max(1, Number(e.target.value) || 1))}
                    className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg font-mono"
                  />
                </div>
              </div>
              <div>
                <label className="block text-slate-600 mb-1">Adjustment Category</label>
                <select
                  value={category}
                  onChange={(e) => setCategory(e.target.value as StockAdjustmentCategory)}
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg"
                >
                  {ADJUST_CATEGORIES.map((c) => (
                    <option key={c.value} value={c.value}>
                      {c.label}
                    </option>
                  ))}
                </select>
              </div>
              {direction === 'in' && (
                <>
                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className="block text-slate-600 mb-1">Unit Cost ({stockMethod} layer)</label>
                      <input
                        type="number"
                        min={0}
                        value={unitCost}
                        onChange={(e) => setUnitCost(Math.max(0, Number(e.target.value) || 0))}
                        className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg font-mono"
                      />
                    </div>
                    <div>
                      <label className="block text-slate-600 mb-1">Batch / Lot No</label>
                      <input
                        value={batchNo}
                        onChange={(e) => setBatchNo(e.target.value)}
                        placeholder="Optional batch"
                        className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg font-mono"
                      />
                    </div>
                  </div>
                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className="block text-slate-600 mb-1">Mfg Date</label>
                      <input
                        type="date"
                        value={mfgDate}
                        onChange={(e) => setMfgDate(e.target.value)}
                        className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg font-mono"
                      />
                    </div>
                    <div>
                      <label className="block text-slate-600 mb-1">Expire Date</label>
                      <input
                        type="date"
                        value={expiryDate}
                        onChange={(e) => setExpiryDate(e.target.value)}
                        className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg font-mono"
                      />
                    </div>
                  </div>
                </>
              )}
              <div>
                <label className="block text-slate-600 mb-1">Reason / Note</label>
                <input
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  placeholder="Damaged, recount, bonus stock..."
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg"
                />
              </div>
            </div>
            <div className="px-5 py-3.5 border-t border-slate-200 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowAdjust(false)}
                className="px-4 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-lg cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={saving}
                className="px-4 py-2 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-lg cursor-pointer"
              >
                {saving ? 'Applying...' : 'Apply Adjustment'}
              </button>
            </div>
          </form>
        </div>
      )}
      {adjustApprovalTarget && maker && (
        <ApprovalPinModal
          store={store}
          members={members}
          maker={maker}
          branchId={adjustApprovalTarget.warehouseId}
          actionType="STOCK_ADJUSTMENT"
          entityType="product"
          entityId={adjustApprovalTarget.product.id}
          entityRef={adjustApprovalTarget.product.sku}
          summary={`${adjustApprovalTarget.direction === 'out' ? '-' : '+'}${adjustApprovalTarget.qty} ${adjustApprovalTarget.product.unit} ${adjustApprovalTarget.product.name} (${adjustApprovalTarget.category.replace('_', ' ')})`}
          payloadJson={adjustApprovalTarget.payloadJson}
          reasons={adjustApprovalTarget.reasons}
          severity={adjustApprovalTarget.severity}
          initialReason={adjustApprovalTarget.note}
          diffRows={buildApprovalDiffRows(
            {
              id: 'preview',
              ownerId: store.id,
              tenantId: store.id,
              branchId: adjustApprovalTarget.warehouseId,
              actionType: 'STOCK_ADJUSTMENT',
              entityType: 'product',
              entityId: adjustApprovalTarget.product.id,
              summary: '',
              payloadJson: adjustApprovalTarget.payloadJson,
              reason: adjustApprovalTarget.note,
              status: 'PENDING',
              approvalMode: 'queue',
              makerUserId: maker.userId,
              makerName: maker.name,
              makerRole: maker.role,
              idempotencyKey: 'preview',
              createdAtMs: Date.now(),
              expiresAtMs: Date.now() + 86400000,
            },
            store.currency,
          )}
          onApprovedByPin={async (checker, finalReason, checkerNote) => {
            await adjustStock({
              storeId: store.id,
              product: adjustApprovalTarget.product,
              warehouseId: adjustApprovalTarget.warehouseId,
              fifoLots,
              direction: adjustApprovalTarget.direction,
              qty: adjustApprovalTarget.qty,
              unitCost: adjustApprovalTarget.unitCost,
              stockMethod,
              batchNo: adjustApprovalTarget.batchNo,
              mfgDate: adjustApprovalTarget.mfgDate,
              expiryDate: adjustApprovalTarget.expiryDate,
              note: `${adjustApprovalTarget.category}: ${finalReason} (PIN approved by ${checker.name})`,
            });
            await recordInlinePinApproval({
              store,
              branchId: adjustApprovalTarget.warehouseId,
              actionType: 'STOCK_ADJUSTMENT',
              entityType: 'product',
              entityId: adjustApprovalTarget.product.id,
              entityRef: adjustApprovalTarget.product.sku,
              summary: `${adjustApprovalTarget.direction === 'out' ? '-' : '+'}${adjustApprovalTarget.qty} ${adjustApprovalTarget.product.unit} ${adjustApprovalTarget.product.name}`,
              payloadJson: adjustApprovalTarget.payloadJson,
              reason: finalReason,
              maker,
              checker,
              checkerNote,
              markExecuted: true,
            });
            setToast(`Stock adjustment applied (approved by ${checker.name} via PIN).`);
            setAdjustApprovalTarget(null);
          }}
          onSubmittedToQueue={() => {
            setToast(
              `Stock adjustment for ${adjustApprovalTarget.product.name} submitted to Approval Queue.`,
            );
          }}
          onClose={() => setAdjustApprovalTarget(null)}
        />
      )}
      {scanOpen && (
        <CameraBarcodeScannerModal
          mode="single"
          title="Scan Product for Stock Adjustment"
          onScan={(code) => {
            const norm = code.trim().toLowerCase();
            const match = products.find(
              (p) => p.barcode?.toLowerCase() === norm || p.sku.toLowerCase() === norm,
            );
            if (!match) {
              setToast(`No product found for barcode/SKU: ${code}`);
              return { code, message: 'Product not found', status: 'warn' };
            }
            setProductId(match.id);
            setUnitCost(match.lastCost);
            return { code, message: `Selected: ${match.name}`, status: 'ok' };
          }}
          onClose={() => setScanOpen(false)}
        />
      )}
    </div>
  );
}
