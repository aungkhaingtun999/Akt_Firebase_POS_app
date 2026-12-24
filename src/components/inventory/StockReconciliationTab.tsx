import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ClipboardCheck,
  History,
  KeyRound,
  Lock,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  X,
} from 'lucide-react';
import { ApprovalPinModal } from '../ApprovalPinModal';
import { formatMoney, formatNumber, formatTimestamp } from '../../lib/format';
import {
  analyzeProductStockDiscrepancy,
  buildReconciliationPreview,
  roundQty,
  timestampToMs,
} from '../../lib/stockLedger';
import { syncManager } from '../../lib/syncManager';
import { recordInlinePinApproval } from '../../services/approvalService';
import {
  fetchProductFullStockAudit,
  reconcileProductStock,
  type ProductFullStockAudit,
  type ReconcileProductStockResult,
} from '../../services/erpService';
import type {
  ApprovalActor,
  AuditLog,
  FifoLot,
  InventoryMovement,
  Product,
  StoreMember,
  StoreSettings,
  Warehouse,
} from '../../types/erp';

interface StockReconciliationTabProps {
  store: StoreSettings;
  products: Product[];
  warehouses: Warehouse[];
  fifoLots: FifoLot[];
  movements: InventoryMovement[];
  auditLogs: AuditLog[];
  members?: StoreMember[];
  maker?: ApprovalActor;
  readOnly?: boolean;
  onReconciled?: (message: string) => void;
}

type ReconTarget = 'match_product' | 'match_lots' | 'physical';
type FilterMode = 'all' | 'mismatched' | 'balanced';

function makeSessionKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `recon_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
  }
  return `recon_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function isApproverRole(role?: string): boolean {
  return role === 'owner' || role === 'admin' || role === 'manager';
}

export function StockReconciliationTab({
  store,
  products,
  warehouses,
  fifoLots,
  movements,
  auditLogs,
  members = [],
  maker,
  readOnly = false,
  onReconciled,
}: StockReconciliationTabProps) {
  const stockMethod = store.stockMethod ?? 'FIFO';
  const alertDays = store.expiryAlertDays ?? 30;
  const defaultWarehouseId =
    warehouses.find((w) => w.isDefault)?.id ?? warehouses[0]?.id ?? 'wh_main';

  const [search, setSearch] = useState('');
  const [filterMode, setFilterMode] = useState<FilterMode>('all');
  const [physicalCounts, setPhysicalCounts] = useState<Record<string, string>>({});

  // Workbench modal state
  const [activeProductId, setActiveProductId] = useState<string | null>(null);
  const [liveAudit, setLiveAudit] = useState<ProductFullStockAudit | null>(null);
  const [loadingAudit, setLoadingAudit] = useState(false);
  const [auditError, setAuditError] = useState<string | null>(null);
  const [workbenchTab, setWorkbenchTab] = useState<'movements' | 'audits'>('movements');
  const [target, setTarget] = useState<ReconTarget>('match_product');
  const [reason, setReason] = useState('');
  const [confirmKeyword, setConfirmKeyword] = useState('');
  const [idempotencyKey, setIdempotencyKey] = useState<string>('');
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [result, setResult] = useState<ReconcileProductStockResult | null>(null);
  const [showPinModal, setShowPinModal] = useState(false);
  const [isOnline, setIsOnline] = useState(() => syncManager.isEffectivelyOnline());

  useEffect(() => {
    const syncStatus = () => setIsOnline(syncManager.isEffectivelyOnline());
    const id = window.setInterval(syncStatus, 2500);
    window.addEventListener('online', syncStatus);
    window.addEventListener('offline', syncStatus);
    return () => {
      window.clearInterval(id);
      window.removeEventListener('online', syncStatus);
      window.removeEventListener('offline', syncStatus);
    };
  }, []);

  // Overview table analysis using snapshot props
  const overviewRows = useMemo(() => {
    return products.map((product) =>
      analyzeProductStockDiscrepancy({
        product,
        fifoLots,
        movements,
        auditLogs,
        alertDays,
      }),
    );
  }, [products, fifoLots, movements, auditLogs, alertDays]);

  const kpis = useMemo(() => {
    let balanced = 0;
    let mismatched = 0;
    let expiredUnits = 0;
    let totalValuation = 0;
    for (const row of overviewRows) {
      if (row.isBalanced) balanced += 1;
      else mismatched += 1;
      expiredUnits = roundQty(expiredUnits + row.expiredUnits);
      totalValuation += row.valuationLots;
    }
    return { balanced, mismatched, expiredUnits, totalValuation };
  }, [overviewRows]);

  const filteredRows = useMemo(() => {
    const q = search.trim().toLowerCase();
    return overviewRows.filter((row) => {
      if (filterMode === 'mismatched' && row.isBalanced) return false;
      if (filterMode === 'balanced' && !row.isBalanced) return false;
      if (q) {
        const hay = `${row.product.name} ${row.product.sku} ${row.product.barcode || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [overviewRows, filterMode, search]);

  const recentReconAudits = useMemo(() => {
    return auditLogs
      .filter((l) => l.action === 'RECONCILE_STOCK' || l.action === 'STOCK_DRIFT_WARN')
      .sort((a, b) => timestampToMs(b.createdAt) - timestampToMs(a.createdAt))
      .slice(0, 15);
  }, [auditLogs]);

  const activeProduct = useMemo(
    () => (activeProductId ? products.find((p) => p.id === activeProductId) ?? null : null),
    [activeProductId, products],
  );

  const loadLiveAudit = useCallback(
    async (prodId: string) => {
      setLoadingAudit(true);
      setAuditError(null);
      try {
        const data = await fetchProductFullStockAudit(store.id, prodId);
        setLiveAudit(data);
      } catch (err) {
        setAuditError(
          err instanceof Error ? err.message : 'Unable to fetch full server audit.',
        );
        setLiveAudit(null);
      } finally {
        setLoadingAudit(false);
      }
    },
    [store.id],
  );

  const openWorkbench = (productId: string) => {
    setActiveProductId(productId);
    setLiveAudit(null);
    setAuditError(null);
    setWorkbenchTab('movements');
    setTarget('match_product');
    setReason('');
    setConfirmKeyword('');
    setSubmitError(null);
    setResult(null);
    setShowPinModal(false);
    setIdempotencyKey(makeSessionKey());
    void loadLiveAudit(productId);
  };

  const closeWorkbench = () => {
    if (submitting) return;
    setActiveProductId(null);
    setShowPinModal(false);
  };

  const parsedPhysical = useMemo(() => {
    if (!activeProductId) return null;
    const raw = (physicalCounts[activeProductId] ?? '').trim();
    if (raw === '') return null;
    const num = Number(raw);
    if (!Number.isFinite(num) || num < 0) return null;
    return roundQty(num);
  }, [activeProductId, physicalCounts]);

  const activeAnalysis = useMemo(() => {
    if (!activeProduct) return null;
    const effectiveProduct = liveAudit?.product ?? activeProduct;
    const effectiveLots = liveAudit?.fifoLots ?? fifoLots;
    const effectiveMovs = liveAudit?.movements ?? movements;
    return analyzeProductStockDiscrepancy({
      product: effectiveProduct,
      fifoLots: effectiveLots,
      movements: effectiveMovs,
      auditLogs,
      alertDays,
    });
  }, [activeProduct, liveAudit, fifoLots, movements, auditLogs, alertDays]);

  const effectiveTargetStock = useMemo(() => {
    if (!activeAnalysis) return 0;
    if (target === 'match_lots') return activeAnalysis.fifoLotStock;
    if (target === 'physical' && parsedPhysical !== null) return parsedPhysical;
    return activeAnalysis.productStock;
  }, [activeAnalysis, target, parsedPhysical]);

  const preview = useMemo(() => {
    if (!activeAnalysis) return null;
    return buildReconciliationPreview({
      analysis: activeAnalysis,
      targetStock: effectiveTargetStock,
      fifoLots: liveAudit?.fifoLots ?? fifoLots,
      stockMethod,
      defaultWarehouseId,
    });
  }, [activeAnalysis, effectiveTargetStock, liveAudit, fifoLots, stockMethod, defaultWarehouseId]);

  const warehouseName = (id: string) =>
    warehouses.find((w) => w.id === id)?.name || id;

  const hasChangesToApply = Boolean(
    preview &&
      (Math.abs(preview.deltaProduct) >= 0.000001 ||
        Math.abs(preview.deltaLots) >= 0.000001 ||
        Math.abs(preview.deltaLedger) >= 0.000001),
  );

  const canDirectApprove = isApproverRole(maker?.role);
  const keywordOk = confirmKeyword.trim().toUpperCase() === 'RECONCILE';
  const reasonOk = reason.trim().length >= 5;
  const physicalTargetValid = target !== 'physical' || parsedPhysical !== null;

  const executeReconcile = async (approver?: ApprovalActor, overrideReason?: string) => {
    if (!activeProduct || !activeAnalysis || !preview || readOnly || submitting) return;
    if (!syncManager.isEffectivelyOnline()) {
      setSubmitError('Stock reconciliation requires an online connection.');
      return;
    }
    const cleanReason = (overrideReason ?? reason).trim();
    if (cleanReason.length < 5) {
      setSubmitError('Reason must be at least 5 characters.');
      return;
    }
    const effectiveApprover = approver ?? maker;
    setSubmitting(true);
    setSubmitError(null);
    try {
      const res = await reconcileProductStock({
        storeId: store.id,
        product: liveAudit?.product ?? activeProduct,
        fifoLots: liveAudit?.fifoLots ?? fifoLots,
        target,
        targetStockOverride: effectiveTargetStock,
        physicalCount: parsedPhysical ?? undefined,
        reason: cleanReason,
        idempotencyKey: idempotencyKey || makeSessionKey(),
        approvedByEmail: effectiveApprover?.email,
        approvedByName: effectiveApprover?.name,
        approvedByRole: effectiveApprover?.role,
        stockMethod,
        defaultWarehouseId,
      });
      setResult(res);
      await loadLiveAudit(activeProduct.id);
      if (onReconciled) {
        onReconciled(
          res.duplicate
            ? `Reconciliation ${res.refNo} was already processed (duplicate prevented).`
            : res.allThreeMatched
              ? `Reconciled ${activeProduct.name}: Product ${res.verifiedProduct} · FIFO ${res.verifiedLots} · Ledger ${res.verifiedLedger}`
              : `Reconciled ${activeProduct.name} — live check flagged remaining drift.`,
        );
      }
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : 'Reconciliation failed.');
    } finally {
      setSubmitting(false);
    }
  };

  const handlePrimaryApproveClick = () => {
    setSubmitError(null);
    if (!isOnline) {
      setSubmitError('Switch online before running reconciliation.');
      return;
    }
    if (!physicalTargetValid) {
      setSubmitError('Enter a valid non-negative Physical Count first.');
      return;
    }
    if (!reasonOk) {
      setSubmitError('Enter a reconciliation reason (at least 5 characters).');
      return;
    }
    if (!keywordOk) {
      setSubmitError('Type RECONCILE to confirm this audited stock adjustment.');
      return;
    }
    if (!hasChangesToApply) {
      setSubmitError('Product Stock, FIFO Lots, and Ledger already match the selected target.');
      return;
    }
    if (canDirectApprove) {
      void executeReconcile();
    } else if (maker) {
      setShowPinModal(true);
    } else {
      setSubmitError('Signed-in staff identity is required to approve reconciliation.');
    }
  };

  return (
    <div className="p-4 sm:p-5 space-y-4">
      {/* 3-Way Health KPI Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <div className="bg-emerald-50/60 border border-emerald-200 rounded-lg p-3.5">
          <div className="flex items-center justify-between text-[11px] text-emerald-700">
            <span>Balanced (3-Way OK)</span>
            <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" />
          </div>
          <div className="text-xl font-semibold font-mono tabular-nums text-emerald-900 mt-1">
            {formatNumber(kpis.balanced)}
          </div>
          <div className="text-[10px] text-emerald-700/80">
            Product = {stockMethod} Lots = Ledger
          </div>
        </div>
        <div
          className={`border rounded-lg p-3.5 ${
            kpis.mismatched > 0
              ? 'bg-amber-50/80 border-amber-200'
              : 'bg-white border-slate-200'
          }`}
        >
          <div className="flex items-center justify-between text-[11px] text-slate-600">
            <span>Discrepancies Found</span>
            {kpis.mismatched > 0 && <AlertTriangle className="w-3.5 h-3.5 text-amber-600" />}
          </div>
          <div
            className={`text-xl font-semibold font-mono tabular-nums mt-1 ${
              kpis.mismatched > 0 ? 'text-amber-800' : 'text-slate-900'
            }`}
          >
            {formatNumber(kpis.mismatched)}
          </div>
          <div className="text-[10px] text-slate-500">
            Requires review &amp; approval
          </div>
        </div>
        <div className="bg-white border border-slate-200 rounded-lg p-3.5">
          <div className="text-[11px] text-slate-500">Expired Hold Units</div>
          <div
            className={`text-xl font-semibold font-mono tabular-nums mt-1 ${
              kpis.expiredUnits > 0 ? 'text-red-700' : 'text-slate-900'
            }`}
          >
            {formatNumber(kpis.expiredUnits)}
          </div>
          <div className="text-[10px] text-slate-500">Excluded from POS dispatch</div>
        </div>
        <div className="bg-white border border-slate-200 rounded-lg p-3.5">
          <div className="text-[11px] text-slate-500">Open Lot Valuation</div>
          <div className="text-xl font-semibold font-mono tabular-nums text-slate-900 mt-1">
            {formatMoney(kpis.totalValuation, store.currency)}
          </div>
          <div className="text-[10px] text-slate-500">
            Snapshot across {products.length} products
          </div>
        </div>
      </div>

      {/* Guardrail Notice */}
      <div className="px-3.5 py-2.5 bg-slate-50 border border-slate-200 rounded-lg flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-600">
        <div className="flex items-center gap-2">
          <Lock className="w-3.5 h-3.5 text-teal-700 shrink-0" />
          <span>
            <strong>Safe Guardrails Active:</strong> No auto-edits without approval · FIFO lots are
            never deleted · Historical ledger entries are immutable.
          </span>
        </div>
        <span className="text-[10px] text-slate-500">
          Live table uses snapshot; clicking <strong>Inspect &amp; Reconcile</strong> loads full
          server history.
        </span>
      </div>

      {/* Search & Filter */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="relative flex-1 min-w-[200px] max-w-sm">
          <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search product, SKU, or barcode..."
            className="w-full pl-8 pr-3 py-1.5 text-xs bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:border-teal-700"
          />
        </div>
        <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-lg text-[11px] font-medium">
          {(
            [
              { id: 'all', label: `All (${overviewRows.length})` },
              { id: 'mismatched', label: `Mismatch (${kpis.mismatched})` },
              { id: 'balanced', label: `Balanced (${kpis.balanced})` },
            ] as const
          ).map((f) => (
            <button
              key={f.id}
              type="button"
              onClick={() => setFilterMode(f.id)}
              className={`px-2.5 py-1 rounded-md transition-colors cursor-pointer ${
                filterMode === f.id
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              {f.label}
            </button>
          ))}
        </div>
      </div>

      {/* Product 3-Way Table */}
      <div className="border border-slate-200 rounded-lg overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50 text-[11px] font-medium text-slate-500">
                <th className="text-left px-3 py-2.5">Product</th>
                <th className="text-right px-3 py-2.5 whitespace-nowrap">Product Stock</th>
                <th className="text-right px-3 py-2.5 whitespace-nowrap">{stockMethod} Lots</th>
                <th className="text-right px-3 py-2.5 whitespace-nowrap">Ledger Net</th>
                <th className="text-right px-3 py-2.5 whitespace-nowrap">Physical Count</th>
                <th className="text-right px-3 py-2.5 whitespace-nowrap">Variance</th>
                <th className="text-center px-3 py-2.5 whitespace-nowrap">Status</th>
                <th className="text-right px-3 py-2.5 whitespace-nowrap">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-xs">
              {filteredRows.length === 0 ? (
                <tr>
                  <td colSpan={8} className="py-12 text-center text-xs text-slate-500">
                    No products match the current filter.
                  </td>
                </tr>
              ) : (
                filteredRows.map((row) => {
                  const physStr = physicalCounts[row.product.id] ?? '';
                  const physVal =
                    physStr.trim() !== '' && Number.isFinite(Number(physStr)) && Number(physStr) >= 0
                      ? roundQty(Number(physStr))
                      : null;
                  const physDiff =
                    physVal !== null ? roundQty(physVal - row.productStock) : null;
                  return (
                    <tr
                      key={row.product.id}
                      className={row.isBalanced ? 'hover:bg-slate-50/70' : 'bg-amber-50/30 hover:bg-amber-50/60'}
                    >
                      <td className="px-3 py-2.5">
                        <div className="font-medium text-slate-900">{row.product.name}</div>
                        <div className="font-mono text-[10px] text-slate-400">
                          {row.product.sku} · {row.activeLotCount} open lot(s)
                        </div>
                      </td>
                      <td className="px-3 py-2.5 text-right font-mono tabular-nums font-medium text-slate-900">
                        {formatNumber(row.productStock)}
                      </td>
                      <td className="px-3 py-2.5 text-right font-mono tabular-nums text-slate-700">
                        {formatNumber(row.fifoLotStock)}
                      </td>
                      <td className="px-3 py-2.5 text-right font-mono tabular-nums text-slate-700">
                        {formatNumber(row.ledgerNetStock)}
                      </td>
                      <td className="px-3 py-2.5 text-right">
                        <input
                          type="number"
                          min={0}
                          step="any"
                          placeholder="Count"
                          value={physStr}
                          disabled={readOnly}
                          onChange={(e) =>
                            setPhysicalCounts((prev) => ({
                              ...prev,
                              [row.product.id]: e.target.value,
                            }))
                          }
                          className="w-20 px-2 py-1 text-right text-xs font-mono bg-white border border-slate-200 rounded focus:outline-none focus:border-teal-700 disabled:opacity-50"
                        />
                      </td>
                      <td className="px-3 py-2.5 text-right font-mono text-[11px] tabular-nums whitespace-nowrap">
                        <div
                          className={
                            Math.abs(row.productVsLots) > 0.000001
                              ? 'text-red-700 font-semibold'
                              : 'text-slate-400'
                          }
                        >
                          P-L: {row.productVsLots > 0 ? `+${row.productVsLots}` : row.productVsLots}
                        </div>
                        {physDiff !== null && (
                          <div
                            className={
                              Math.abs(physDiff) > 0.000001
                                ? 'text-amber-700 font-semibold'
                                : 'text-emerald-700'
                            }
                          >
                            Phys: {physDiff > 0 ? `+${physDiff}` : physDiff}
                          </div>
                        )}
                      </td>
                      <td className="px-3 py-2.5 text-center whitespace-nowrap">
                        {row.isBalanced ? (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-medium bg-emerald-50 text-emerald-800 border border-emerald-200 rounded">
                            <CheckCircle2 className="w-3 h-3" />
                            Balanced
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-medium bg-amber-100 text-amber-900 border border-amber-300 rounded">
                            <AlertTriangle className="w-3 h-3" />
                            Mismatch
                          </span>
                        )}
                      </td>
                      <td className="px-3 py-2.5 text-right whitespace-nowrap">
                        <button
                          type="button"
                          onClick={() => openWorkbench(row.product.id)}
                          className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-[11px] font-medium text-teal-800 bg-teal-50 border border-teal-200 hover:bg-teal-100 rounded-lg cursor-pointer"
                        >
                          <ClipboardCheck className="w-3.5 h-3.5" />
                          <span>Inspect &amp; Reconcile</span>
                        </button>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Recent Reconciliation & Drift Audit Trail */}
      {recentReconAudits.length > 0 && (
        <div className="border border-slate-200 rounded-lg overflow-hidden">
          <div className="px-3.5 py-2.5 bg-slate-50 border-b border-slate-200 flex items-center gap-2 text-xs font-semibold text-slate-800">
            <History className="w-3.5 h-3.5 text-teal-700" />
            <span>Recent Reconciliation &amp; Drift Audit Log</span>
          </div>
          <div className="divide-y divide-slate-100 text-[11px]">
            {recentReconAudits.map((log) => (
              <div
                key={log.id}
                className="px-3.5 py-2 flex flex-wrap items-start justify-between gap-2 hover:bg-slate-50/70"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <span
                      className={`px-1.5 py-0.5 text-[9px] font-mono font-semibold rounded border ${
                        log.action === 'RECONCILE_STOCK'
                          ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                          : 'bg-amber-50 text-amber-800 border-amber-200'
                      }`}
                    >
                      {log.action}
                    </span>
                    {log.entityRef && (
                      <span className="font-mono text-[10px] text-slate-500">{log.entityRef}</span>
                    )}
                  </div>
                  <div className="text-slate-700 mt-0.5">{log.summary}</div>
                </div>
                <div className="text-right text-[10px] text-slate-500 shrink-0">
                  <div>{log.actorEmail || 'System'}</div>
                  <div className="tabular-nums">{formatTimestamp(log.createdAt)}</div>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Reconciliation Workbench Modal */}
      {activeProduct && activeAnalysis && preview && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 p-3 sm:p-4">
          <div className="bg-white border border-slate-200 rounded-xl w-full max-w-4xl max-h-[92vh] flex flex-col overflow-hidden shadow-xl">
            {/* Header */}
            <div className="px-5 py-4 border-b border-slate-200 flex items-start justify-between gap-3 bg-slate-50/70">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="text-sm font-semibold text-slate-900 truncate">
                    Stock Reconciliation Workbench — {activeProduct.name}
                  </h3>
                  <span
                    className={`px-2 py-0.5 text-[10px] font-medium rounded border ${
                      liveAudit?.fromServer
                        ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                        : 'bg-amber-50 text-amber-800 border-amber-200'
                    }`}
                  >
                    {loadingAudit
                      ? 'Fetching Server...'
                      : liveAudit?.fromServer
                        ? 'Live Server Audit'
                        : 'Local Snapshot'}
                  </span>
                </div>
                <p className="text-[11px] text-slate-500 mt-0.5 font-mono">
                  SKU: {activeProduct.sku} · Method: {stockMethod} · Session:{' '}
                  {idempotencyKey.slice(-8).toUpperCase()}
                </p>
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  disabled={loadingAudit || submitting}
                  onClick={() => void loadLiveAudit(activeProduct.id)}
                  className="p-1.5 text-slate-500 hover:text-slate-900 hover:bg-slate-200/70 rounded-lg cursor-pointer"
                  title="Reload live server data"
                >
                  <RefreshCw className={`w-4 h-4 ${loadingAudit ? 'animate-spin' : ''}`} />
                </button>
                <button
                  type="button"
                  onClick={closeWorkbench}
                  className="p-1.5 text-slate-500 hover:text-slate-900 hover:bg-slate-200/70 rounded-lg cursor-pointer"
                  aria-label="Close workbench"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            {/* Body */}
            <div className="p-5 overflow-y-auto space-y-4 text-xs">
              {auditError && (
                <div className="p-2.5 bg-amber-50 border border-amber-200 rounded-lg text-[11px] text-amber-800 flex items-center gap-2">
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                  <span>{auditError}</span>
                </div>
              )}

              {!isOnline && (
                <div className="p-2.5 bg-red-50 border border-red-200 rounded-lg text-[11px] text-red-800 flex items-center gap-2">
                  <ShieldAlert className="w-3.5 h-3.5 shrink-0" />
                  <span>
                    Offline mode active. Reconciliation requires an active online connection to
                    protect multi-user stock accuracy.
                  </span>
                </div>
              )}

              {/* Post-Reconciliation Verification Result */}
              {result && (
                <div
                  className={`p-4 rounded-xl border space-y-2 ${
                    result.allThreeMatched
                      ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                      : 'bg-amber-50 border-amber-300 text-amber-900'
                  }`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2 font-semibold text-xs">
                      {result.allThreeMatched ? (
                        <CheckCircle2 className="w-4 h-4 text-emerald-600" />
                      ) : (
                        <AlertTriangle className="w-4 h-4 text-amber-600" />
                      )}
                      <span>
                        {result.duplicate
                          ? `Duplicate Request Blocked (${result.refNo})`
                          : result.allThreeMatched
                            ? `Post-Reconciliation Server Verification Passed (${result.refNo})`
                            : `Verification Detected Remaining Drift (${result.refNo})`}
                      </span>
                    </div>
                  </div>
                  <div className="grid grid-cols-3 gap-2 pt-1 font-mono text-[11px]">
                    <div className="bg-white/80 border border-current/15 rounded-lg p-2">
                      <div className="text-[10px] opacity-75">Verified Product</div>
                      <div className="font-semibold text-sm">
                        {formatNumber(result.verifiedProduct)}
                      </div>
                    </div>
                    <div className="bg-white/80 border border-current/15 rounded-lg p-2">
                      <div className="text-[10px] opacity-75">Verified {stockMethod} Lots</div>
                      <div className="font-semibold text-sm">
                        {formatNumber(result.verifiedLots)}
                      </div>
                    </div>
                    <div className="bg-white/80 border border-current/15 rounded-lg p-2">
                      <div className="text-[10px] opacity-75">Verified Ledger Net</div>
                      <div className="font-semibold text-sm">
                        {formatNumber(result.verifiedLedger)}
                      </div>
                    </div>
                  </div>
                </div>
              )}

              {/* 4-Card 3-Way + Physical Status */}
              <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
                <div className="p-3 rounded-lg border border-slate-200 bg-slate-50/70">
                  <div className="text-[10px] uppercase tracking-wide text-slate-500">
                    Product Stock
                  </div>
                  <div className="text-xl font-semibold font-mono tabular-nums text-slate-900 mt-0.5">
                    {formatNumber(activeAnalysis.productStock)}
                  </div>
                </div>
                <div className="p-3 rounded-lg border border-slate-200 bg-slate-50/70">
                  <div className="text-[10px] uppercase tracking-wide text-slate-500">
                    {stockMethod} Lot Total
                  </div>
                  <div className="text-xl font-semibold font-mono tabular-nums text-slate-900 mt-0.5">
                    {formatNumber(activeAnalysis.fifoLotStock)}
                  </div>
                  <div className="text-[10px] text-slate-500">
                    Δ vs Prod:{' '}
                    <span
                      className={
                        Math.abs(activeAnalysis.productVsLots) > 0.000001
                          ? 'text-red-700 font-semibold'
                          : ''
                      }
                    >
                      {activeAnalysis.productVsLots > 0
                        ? `+${activeAnalysis.productVsLots}`
                        : activeAnalysis.productVsLots}
                    </span>
                  </div>
                </div>
                <div className="p-3 rounded-lg border border-slate-200 bg-slate-50/70">
                  <div className="text-[10px] uppercase tracking-wide text-slate-500">
                    Ledger Net Total
                  </div>
                  <div className="text-xl font-semibold font-mono tabular-nums text-slate-900 mt-0.5">
                    {formatNumber(activeAnalysis.ledgerNetStock)}
                  </div>
                  <div className="text-[10px] text-slate-500">
                    Δ vs Prod:{' '}
                    <span
                      className={
                        Math.abs(activeAnalysis.productVsLedger) > 0.000001
                          ? 'text-amber-700 font-semibold'
                          : ''
                      }
                    >
                      {activeAnalysis.productVsLedger > 0
                        ? `+${activeAnalysis.productVsLedger}`
                        : activeAnalysis.productVsLedger}
                    </span>
                  </div>
                </div>
                <div className="p-3 rounded-lg border border-teal-200 bg-teal-50/50">
                  <label className="block text-[10px] uppercase tracking-wide text-teal-800 mb-1">
                    Physical Count
                  </label>
                  <input
                    type="number"
                    min={0}
                    step="any"
                    value={physicalCounts[activeProduct.id] ?? ''}
                    disabled={readOnly || submitting}
                    onChange={(e) => {
                      const val = e.target.value;
                      setPhysicalCounts((prev) => ({ ...prev, [activeProduct.id]: val }));
                      if (val.trim() !== '' && Number.isFinite(Number(val))) {
                        setTarget('physical');
                      }
                    }}
                    placeholder="Enter count..."
                    className="w-full px-2.5 py-1 text-sm font-mono font-semibold bg-white border border-teal-300 rounded focus:outline-none focus:border-teal-700"
                  />
                </div>
              </div>

              {/* Root-Cause Diagnostics */}
              {activeAnalysis.causes.length > 0 && (
                <div className="border border-slate-200 rounded-lg p-3.5 space-y-2 bg-white">
                  <div className="text-[11px] font-semibold text-slate-800 flex items-center gap-1.5">
                    <AlertTriangle className="w-3.5 h-3.5 text-amber-600" />
                    <span>Root-Cause Diagnostics</span>
                  </div>
                  <div className="space-y-1.5">
                    {activeAnalysis.causes.map((c, idx) => (
                      <div
                        key={idx}
                        className={`p-2 rounded border text-[11px] ${
                          c.severity === 'critical'
                            ? 'bg-red-50/70 border-red-200 text-red-900'
                            : c.severity === 'warning'
                              ? 'bg-amber-50/70 border-amber-200 text-amber-900'
                              : 'bg-slate-50 border-slate-200 text-slate-700'
                        }`}
                      >
                        <div className="font-semibold">{c.title}</div>
                        <div className="opacity-85 mt-0.5">{c.detail}</div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Target Stock Selector */}
              {!readOnly && !result && (
                <div className="space-y-2">
                  <div className="text-[11px] font-semibold text-slate-800">
                    1. Select Authoritative Target Stock
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                    <button
                      type="button"
                      onClick={() => setTarget('match_product')}
                      className={`p-3 text-left rounded-lg border transition-colors cursor-pointer ${
                        target === 'match_product'
                          ? 'border-teal-700 bg-teal-50/70 text-teal-950'
                          : 'border-slate-200 bg-white hover:bg-slate-50 text-slate-700'
                      }`}
                    >
                      <div className="text-[10px] uppercase tracking-wide opacity-75">
                        Match Product Stock
                      </div>
                      <div className="text-base font-mono font-semibold mt-0.5">
                        {formatNumber(activeAnalysis.productStock)}
                      </div>
                    </button>
                    <button
                      type="button"
                      onClick={() => setTarget('match_lots')}
                      className={`p-3 text-left rounded-lg border transition-colors cursor-pointer ${
                        target === 'match_lots'
                          ? 'border-teal-700 bg-teal-50/70 text-teal-950'
                          : 'border-slate-200 bg-white hover:bg-slate-50 text-slate-700'
                      }`}
                    >
                      <div className="text-[10px] uppercase tracking-wide opacity-75">
                        Match {stockMethod} Lot Total
                      </div>
                      <div className="text-base font-mono font-semibold mt-0.5">
                        {formatNumber(activeAnalysis.fifoLotStock)}
                      </div>
                    </button>
                    <button
                      type="button"
                      disabled={parsedPhysical === null}
                      onClick={() => setTarget('physical')}
                      className={`p-3 text-left rounded-lg border transition-colors disabled:opacity-45 disabled:cursor-not-allowed cursor-pointer ${
                        target === 'physical'
                          ? 'border-teal-700 bg-teal-50/70 text-teal-950'
                          : 'border-slate-200 bg-white hover:bg-slate-50 text-slate-700'
                      }`}
                    >
                      <div className="text-[10px] uppercase tracking-wide opacity-75">
                        Use Physical Count
                      </div>
                      <div className="text-base font-mono font-semibold mt-0.5">
                        {parsedPhysical !== null ? formatNumber(parsedPhysical) : 'Enter above'}
                      </div>
                    </button>
                  </div>
                </div>
              )}

              {/* Reconciliation Preview */}
              {!result && (
                <div className="border border-slate-200 rounded-lg overflow-hidden">
                  <div className="px-3.5 py-2 bg-slate-50 border-b border-slate-200 flex items-center justify-between text-[11px] font-semibold text-slate-800">
                    <span>2. Reconciliation Impact Preview (Before → After)</span>
                    <span className="font-mono text-slate-600">
                      Est. Valuation Impact:{' '}
                      <strong
                        className={
                          preview.valuationImpact > 0
                            ? 'text-emerald-700'
                            : preview.valuationImpact < 0
                              ? 'text-red-700'
                              : 'text-slate-700'
                        }
                      >
                        {preview.valuationImpact > 0 ? '+' : ''}
                        {formatMoney(preview.valuationImpact, store.currency)}
                      </strong>
                    </span>
                  </div>
                  <div className="p-3.5 space-y-3">
                    <div className="grid grid-cols-3 gap-2 text-[11px] font-mono">
                      <div className="p-2 bg-slate-50 border border-slate-200 rounded">
                        <div className="text-[10px] font-sans text-slate-500">Product Stock</div>
                        <div>
                          {formatNumber(activeAnalysis.productStock)} →{' '}
                          <strong className="text-slate-900">
                            {formatNumber(preview.targetStock)}
                          </strong>
                        </div>
                        <div className="text-[10px] text-slate-500">
                          Δ {preview.deltaProduct > 0 ? `+${preview.deltaProduct}` : preview.deltaProduct}
                        </div>
                      </div>
                      <div className="p-2 bg-slate-50 border border-slate-200 rounded">
                        <div className="text-[10px] font-sans text-slate-500">
                          {stockMethod} Lots
                        </div>
                        <div>
                          {formatNumber(activeAnalysis.fifoLotStock)} →{' '}
                          <strong className="text-slate-900">
                            {formatNumber(preview.targetStock)}
                          </strong>
                        </div>
                        <div className="text-[10px] text-slate-500">
                          Δ {preview.deltaLots > 0 ? `+${preview.deltaLots}` : preview.deltaLots}
                        </div>
                      </div>
                      <div className="p-2 bg-slate-50 border border-slate-200 rounded">
                        <div className="text-[10px] font-sans text-slate-500">Ledger Net</div>
                        <div>
                          {formatNumber(activeAnalysis.ledgerNetStock)} →{' '}
                          <strong className="text-slate-900">
                            {formatNumber(preview.targetStock)}
                          </strong>
                        </div>
                        <div className="text-[10px] text-slate-500">
                          Δ {preview.deltaLedger > 0 ? `+${preview.deltaLedger}` : preview.deltaLedger}
                        </div>
                      </div>
                    </div>

                    {preview.newLotToCreate && (
                      <div className="p-2.5 bg-emerald-50/70 border border-emerald-200 rounded text-[11px] text-emerald-900">
                        Will <strong>create 1 adjustment lot</strong> (+
                        {formatNumber(preview.newLotToCreate.qty)}) in{' '}
                        {warehouseName(preview.newLotToCreate.warehouseId)} at{' '}
                        {formatMoney(preview.newLotToCreate.unitCost, store.currency)}/unit.
                      </div>
                    )}

                    {preview.lotDeductions.length > 0 && (
                      <div className="space-y-1">
                        <div className="text-[10px] font-semibold text-slate-600">
                          {stockMethod} Lots to Reduce (qtyRemaining only — lots are NEVER deleted):
                        </div>
                        <div className="border border-slate-200 rounded divide-y divide-slate-100 text-[11px] font-mono">
                          {preview.lotDeductions.map((d) => (
                            <div
                              key={d.lotId}
                              className="px-2.5 py-1.5 flex items-center justify-between gap-2"
                            >
                              <span className="text-slate-700 truncate">
                                {d.batchNo || d.sourceRef || d.lotId.slice(0, 10)} ·{' '}
                                <span className="font-sans text-slate-500">
                                  {warehouseName(d.warehouseId)}
                                </span>
                              </span>
                              <span className="shrink-0">
                                {formatNumber(d.beforeRemaining)} →{' '}
                                <strong className="text-red-700">
                                  {formatNumber(d.afterRemaining)}
                                </strong>{' '}
                                <span className="text-slate-400">(-{formatNumber(d.deductQty)})</span>
                              </span>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}

                    {preview.movementToAppend && (
                      <div className="p-2.5 bg-blue-50/60 border border-blue-200 rounded text-[11px] text-blue-900">
                        Will <strong>append 1 immutable ledger entry</strong> (
                        <span className="font-mono">
                          {preview.movementToAppend.type}:{' '}
                          {preview.movementToAppend.qtyChange > 0 ? '+' : ''}
                          {preview.movementToAppend.qtyChange}
                        </span>
                        ) to align Ledger Net without editing history.
                      </div>
                    )}

                    {!hasChangesToApply && (
                      <div className="p-2.5 bg-emerald-50 border border-emerald-200 rounded text-[11px] text-emerald-800 flex items-center gap-2">
                        <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                        <span>
                          Product Stock, {stockMethod} Lots, and Movement Ledger all match{' '}
                          <strong>{formatNumber(preview.targetStock)}</strong>. No adjustment needed.
                        </span>
                      </div>
                    )}
                  </div>
                </div>
              )}

              {/* Approval Controls */}
              {!readOnly && !result && hasChangesToApply && (
                <div className="border border-amber-200 bg-amber-50/50 rounded-lg p-3.5 space-y-3">
                  <div className="flex items-center justify-between gap-2 text-[11px] font-semibold text-amber-900">
                    <span className="flex items-center gap-1.5">
                      <ShieldCheck className="w-4 h-4 text-amber-700" />
                      <span>3. Mandatory Approval &amp; Audit Sign-Off</span>
                    </span>
                    <span className="text-[10px] font-normal text-amber-800">
                      {canDirectApprove
                        ? `Direct approval enabled (${maker?.role})`
                        : 'Manager/Owner PIN required'}
                    </span>
                  </div>
                  <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5">
                    <div className="md:col-span-2">
                      <label className="block text-[10px] font-medium text-slate-700 mb-1">
                        Reconciliation Reason (min 5 characters) *
                      </label>
                      <input
                        type="text"
                        value={reason}
                        onChange={(e) => setReason(e.target.value)}
                        placeholder="e.g. Verified shelf count after historical sale drift..."
                        className="w-full px-3 py-2 text-xs bg-white border border-slate-200 rounded-lg focus:outline-none focus:border-teal-700"
                      />
                    </div>
                    <div>
                      <label className="block text-[10px] font-medium text-slate-700 mb-1">
                        Type <span className="font-mono font-bold">RECONCILE</span> to confirm *
                      </label>
                      <input
                        type="text"
                        value={confirmKeyword}
                        onChange={(e) => setConfirmKeyword(e.target.value)}
                        placeholder="RECONCILE"
                        className="w-full px-3 py-2 text-xs font-mono bg-white border border-slate-200 rounded-lg focus:outline-none focus:border-teal-700"
                      />
                    </div>
                  </div>
                </div>
              )}

              {submitError && (
                <div className="p-2.5 bg-red-50 border border-red-200 rounded-lg text-[11px] text-red-700">
                  {submitError}
                </div>
              )}

              {/* Transaction History & Audit Sub-Tabs */}
              <div className="border border-slate-200 rounded-lg overflow-hidden">
                <div className="px-3 py-2 bg-slate-50 border-b border-slate-200 flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => setWorkbenchTab('movements')}
                    className={`px-2.5 py-1 text-[11px] font-medium rounded cursor-pointer ${
                      workbenchTab === 'movements'
                        ? 'bg-white text-slate-900 shadow-xs'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    Recent Movements ({activeAnalysis.recentMovements.length})
                  </button>
                  <button
                    type="button"
                    onClick={() => setWorkbenchTab('audits')}
                    className={`px-2.5 py-1 text-[11px] font-medium rounded cursor-pointer ${
                      workbenchTab === 'audits'
                        ? 'bg-white text-slate-900 shadow-xs'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    Related Audit Logs ({activeAnalysis.relatedAudits.length})
                  </button>
                </div>
                {workbenchTab === 'movements' ? (
                  <div className="max-h-48 overflow-y-auto divide-y divide-slate-100 text-[11px]">
                    {activeAnalysis.recentMovements.length === 0 ? (
                      <div className="py-6 text-center text-slate-400">
                        No movements recorded for this product.
                      </div>
                    ) : (
                      activeAnalysis.recentMovements.map((m) => (
                        <div
                          key={m.id}
                          className="px-3 py-1.5 flex items-center justify-between gap-2"
                        >
                          <div className="min-w-0">
                            <span className="font-medium capitalize text-slate-800">
                              {m.type.replace('_', ' ')}
                            </span>{' '}
                            <span className="font-mono text-[10px] text-slate-400">
                              {m.refNo || '—'}
                            </span>
                            {m.note && (
                              <span className="text-slate-500 ml-1.5 truncate">{m.note}</span>
                            )}
                          </div>
                          <div className="flex items-center gap-3 shrink-0 font-mono tabular-nums">
                            <span
                              className={
                                m.qtyChange > 0 ? 'text-emerald-700 font-semibold' : 'text-red-700 font-semibold'
                              }
                            >
                              {m.qtyChange > 0 ? `+${m.qtyChange}` : m.qtyChange}
                            </span>
                            <span className="text-[10px] text-slate-400">
                              {formatTimestamp(m.createdAt)}
                            </span>
                          </div>
                        </div>
                      ))
                    )}
                  </div>
                ) : (
                  <div className="max-h-48 overflow-y-auto divide-y divide-slate-100 text-[11px]">
                    {activeAnalysis.relatedAudits.length === 0 ? (
                      <div className="py-6 text-center text-slate-400">
                        No audit logs referencing this product yet.
                      </div>
                    ) : (
                      activeAnalysis.relatedAudits.map((a) => (
                        <div key={a.id} className="px-3 py-1.5 space-y-0.5">
                          <div className="flex items-center justify-between gap-2">
                            <span
                              className={`px-1.5 py-0.5 text-[9px] font-mono font-semibold rounded border ${
                                a.action === 'RECONCILE_STOCK'
                                  ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                                  : a.action === 'STOCK_DRIFT_WARN'
                                    ? 'bg-amber-50 text-amber-800 border-amber-200'
                                    : 'bg-slate-100 text-slate-700 border-slate-200'
                              }`}
                            >
                              {a.action}
                            </span>
                            <span className="text-[10px] text-slate-400 tabular-nums">
                              {formatTimestamp(a.createdAt)}
                            </span>
                          </div>
                          <div className="text-slate-700">{a.summary}</div>
                        </div>
                      ))
                    )}
                  </div>
                )}
              </div>
            </div>

            {/* Footer */}
            <div className="px-5 py-3.5 border-t border-slate-200 bg-slate-50/70 flex flex-wrap items-center justify-between gap-2">
              <div className="text-[10px] text-slate-500">
                Actor:{' '}
                <span className="font-medium text-slate-700">
                  {maker?.name || maker?.email || 'Unknown'}
                </span>{' '}
                ({maker?.role || 'staff'})
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={closeWorkbench}
                  disabled={submitting}
                  className="px-3.5 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg cursor-pointer"
                >
                  {result ? 'Close' : 'Cancel'}
                </button>
                {!readOnly && !result && (
                  <button
                    type="button"
                    disabled={submitting || !isOnline || !hasChangesToApply}
                    onClick={handlePrimaryApproveClick}
                    className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 disabled:opacity-50 rounded-lg cursor-pointer"
                  >
                    {canDirectApprove ? (
                      <ShieldCheck className="w-3.5 h-3.5" />
                    ) : (
                      <KeyRound className="w-3.5 h-3.5" />
                    )}
                    <span>
                      {submitting
                        ? 'Reconciling & Verifying...'
                        : canDirectApprove
                          ? 'Approve & Reconcile'
                          : 'Request Manager PIN Approval'}
                    </span>
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Manager PIN Override for non-manager staff */}
      {showPinModal && activeProduct && activeAnalysis && preview && maker && (
        <ApprovalPinModal
          store={store}
          members={members}
          maker={maker}
          branchId={defaultWarehouseId}
          actionType="STOCK_ADJUSTMENT"
          entityType="product"
          entityId={activeProduct.id}
          entityRef={activeProduct.sku}
          summary={`3-Way Stock Reconciliation: ${activeProduct.name} → ${preview.targetStock}`}
          payloadJson={JSON.stringify({
            productId: activeProduct.id,
            targetStock: preview.targetStock,
            deltaProduct: preview.deltaProduct,
            deltaLots: preview.deltaLots,
            deltaLedger: preview.deltaLedger,
            physicalCount: parsedPhysical,
            idempotencyKey,
          })}
          reasons={[
            'Non-manager staff requires Manager/Owner PIN verification to reconcile 3-way stock records.',
          ]}
          severity="critical"
          initialReason={reason}
          allowQueue={false}
          diffRows={[
            {
              label: 'Product Stock',
              before: String(activeAnalysis.productStock),
              after: String(preview.targetStock),
              highlight: Math.abs(preview.deltaProduct) > 0.000001 ? 'warning' : undefined,
            },
            {
              label: `${stockMethod} Lot Total`,
              before: String(activeAnalysis.fifoLotStock),
              after: String(preview.targetStock),
              highlight: Math.abs(preview.deltaLots) > 0.000001 ? 'danger' : undefined,
            },
            {
              label: 'Ledger Net',
              before: String(activeAnalysis.ledgerNetStock),
              after: String(preview.targetStock),
              highlight: Math.abs(preview.deltaLedger) > 0.000001 ? 'warning' : undefined,
            },
          ]}
          onApprovedByPin={async (checker, finalReason, checkerNote) => {
            setShowPinModal(false);
            await executeReconcile(checker, finalReason);
            await recordInlinePinApproval({
              store,
              branchId: defaultWarehouseId,
              actionType: 'STOCK_ADJUSTMENT',
              entityType: 'product',
              entityId: activeProduct.id,
              entityRef: activeProduct.sku,
              summary: `3-Way Stock Reconciliation: ${activeProduct.name} → ${preview.targetStock}`,
              payloadJson: JSON.stringify({
                productId: activeProduct.id,
                targetStock: preview.targetStock,
                idempotencyKey,
              }),
              reason: finalReason,
              maker,
              checker,
              checkerNote,
              markExecuted: true,
            });
          }}
          onSubmittedToQueue={() => {
            setShowPinModal(false);
          }}
          onClose={() => setShowPinModal(false)}
        />
      )}
    </div>
  );
}
