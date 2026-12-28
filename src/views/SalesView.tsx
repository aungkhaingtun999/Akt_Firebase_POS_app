import { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, Ban, Check, Clock, Copy, Download, Printer, RotateCcw, Search, X } from 'lucide-react';
import { ApprovalPinModal } from '../components/ApprovalPinModal';
import { useCriticalAction } from '../components/CriticalActionModal';
import { SyncConflictsPanel } from '../components/SyncConflictsPanel';
import {
  buildApprovalDiffRows,
  buildVoidPayloadSnapshot,
  evaluateVoidApproval,
  resolveApprovalPolicy,
} from '../lib/approvalPolicy';
import {
  exportToCsv,
  formatMoney,
  formatPaymentSummary,
  formatTimestamp,
} from '../lib/format';
import { useReadOnly } from '../lib/readOnly';
import { buildRefundPlanFromQuantities, computeSaleRefundState } from '../lib/refund';
import { createDoubleTapGuard, generateIdempotencyKey } from '../lib/resilience';
import { executeInlinePinVoid } from '../services/approvalService';
import { fetchSaleRefundsFromServer, processRefund } from '../services/erpService';
import type {
  ApprovalActor,
  ApprovalRequest,
  FifoLot,
  Product,
  Refund,
  Sale,
  StoreMember,
  StoreSettings,
  SyncConflict,
  Warehouse,
} from '../types/erp';

interface SalesViewProps {
  store: StoreSettings;
  sales: Sale[];
  refunds: Refund[];
  products: Product[];
  fifoLots?: FifoLot[];
  warehouses?: Warehouse[];
  syncConflicts?: SyncConflict[];
  canResolveConflicts?: boolean;
  actorEmail?: string;
  initialTab?: 'history' | 'conflicts';
  approvalRequests?: ApprovalRequest[];
  members?: StoreMember[];
  maker?: ApprovalActor;
  onOpenApprovals?: () => void;
  onViewReceipt: (sale: Sale) => void;
}

export function SalesView({
  store,
  sales,
  refunds,
  products,
  fifoLots = [],
  warehouses = [],
  syncConflicts = [],
  canResolveConflicts = false,
  actorEmail,
  initialTab = 'history',
  approvalRequests = [],
  members = [],
  maker,
  onOpenApprovals,
  onViewReceipt,
}: SalesViewProps) {
  const confirmAction = useCriticalAction();
  const readOnly = useReadOnly();
  const [activeTab, setActiveTab] = useState<'history' | 'conflicts'>(initialTab);
  const [search, setSearch] = useState('');
  useEffect(() => {
    setActiveTab(initialTab);
  }, [initialTab]);
  const openConflictCount = useMemo(
    () => syncConflicts.filter((c) => c.status === 'open').length,
    [syncConflicts],
  );
  const [statusFilter, setStatusFilter] = useState<
    'all' | 'completed' | 'partial_refund' | 'refunded' | 'voided'
  >('all');
  const [saleTypeFilter, setSaleTypeFilter] = useState<'all' | 'retail' | 'wholesale'>('all');
  const [refundTarget, setRefundTarget] = useState<Sale | null>(null);
  const [refundQty, setRefundQty] = useState<Record<string, number>>({});
  const [restock, setRestock] = useState(true);
  const [reason, setReason] = useState('');
  const [processing, setProcessing] = useState(false);
  const [refundError, setRefundError] = useState<string | null>(null);
  const [copiedRefundError, setCopiedRefundError] = useState(false);
  const [hasCachedApproval, setHasCachedApproval] = useState(false);
  const [serverRefundsForTarget, setServerRefundsForTarget] = useState<{
    saleId: string;
    items: Refund[];
  } | null>(null);
  const [loadingRefundHistory, setLoadingRefundHistory] = useState(false);
  const [refundHistoryError, setRefundHistoryError] = useState<string | null>(null);
  const refundLockRef = useRef(false);
  const refundTapGuardRef = useRef(createDoubleTapGuard(400));
  const refundIdempotencyKeyRef = useRef<string | null>(null);
  const approvedRefundRef = useRef<{ fingerprint: string; comment: string } | null>(null);
  const refundFetchSeqRef = useRef(0);

  const [voidDraft, setVoidDraft] = useState<{ sale: Sale; restock: boolean; reason: string } | null>(null);
  const [voidApprovalTarget, setVoidApprovalTarget] = useState<{
    sale: Sale;
    restock: boolean;
    reason: string;
    payloadJson: string;
    reasons: string[];
  } | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  const pendingVoidSaleIds = useMemo(() => {
    const s = new Set<string>();
    for (const r of approvalRequests) {
      if ((r.status === 'PENDING' || r.status === 'MODIFIED') && r.actionType === 'VOID') s.add(r.entityId);
    }
    return s;
  }, [approvalRequests]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return sales.filter((s) => {
      if (statusFilter !== 'all' && s.status !== statusFilter) return false;
      const mode = s.saleType || s.pricingTier;
      if (saleTypeFilter !== 'all' && mode !== saleTypeFilter) return false;
      if (!q) return true;
      return (
        s.invoiceNo.toLowerCase().includes(q) ||
        (s.customerName?.toLowerCase().includes(q) ?? false) ||
        formatPaymentSummary(s.paymentMethod, s.splitPayments).toLowerCase().includes(q) ||
        mode.includes(q)
      );
    });
  }, [sales, search, statusFilter, saleTypeFilter]);

  const refundStateBySaleId = useMemo(() => {
    const map = new Map<string, ReturnType<typeof computeSaleRefundState>>();
    for (const s of sales) {
      map.set(s.id, computeSaleRefundState(s, refunds));
    }
    return map;
  }, [sales, refunds]);

  const liveRefundTarget = useMemo(() => {
    if (!refundTarget) return null;
    return sales.find((s) => s.id === refundTarget.id) ?? refundTarget;
  }, [refundTarget, sales]);

  const activeRefundState = useMemo(() => {
    if (!liveRefundTarget) return null;
    const mergedMap = new Map<string, Refund>();
    for (const r of refunds) {
      if (r.saleId === liveRefundTarget.id) mergedMap.set(r.id, r);
    }
    if (serverRefundsForTarget && serverRefundsForTarget.saleId === liveRefundTarget.id) {
      for (const r of serverRefundsForTarget.items) {
        if (r.saleId === liveRefundTarget.id) mergedMap.set(r.id, r);
      }
    }
    return computeSaleRefundState(liveRefundTarget, Array.from(mergedMap.values()));
  }, [liveRefundTarget, refunds, serverRefundsForTarget]);

  // Keep modal quantities strictly clamped to live remainingQty even if server history loads or updates mid-session
  useEffect(() => {
    if (!activeRefundState) return;
    setRefundQty((prev) => {
      let changed = false;
      const next: Record<string, number> = {};
      for (const line of activeRefundState.lines) {
        const cur = prev[line.productId];
        const clamped = cur === undefined ? line.remainingQty : Math.min(line.remainingQty, Math.max(0, Math.floor(cur)));
        next[line.productId] = clamped;
        if (clamped !== cur) changed = true;
      }
      return changed ? next : prev;
    });
  }, [activeRefundState]);

  const formatRefundErrorMessage = (err: unknown): string => {
    const raw = err instanceof Error ? err.message : String(err ?? 'Refund failed. Please try again.');
    try {
      const parsed = JSON.parse(raw) as { error?: string; path?: string };
      if (parsed && typeof parsed.error === 'string') {
        if (!parsed.path) return parsed.error;
        const [pathPart, diagPart] = parsed.path.split(' | diag: ');
        return diagPart
          ? `${parsed.error}\ndiag: ${diagPart}\n${pathPart}`
          : `${parsed.error}\n${pathPart}`;
      }
    } catch {
      // Plain error message
    }
    return raw;
  };

  const resetApprovedRefund = () => {
    approvedRefundRef.current = null;
    setHasCachedApproval(false);
    refundIdempotencyKeyRef.current = generateIdempotencyKey('ref');
  };

  const closeRefundModal = () => {
    if (refundLockRef.current) return;
    refundFetchSeqRef.current += 1;
    setRefundTarget(null);
    setServerRefundsForTarget(null);
    setLoadingRefundHistory(false);
    setRefundHistoryError(null);
    setRefundError(null);
    approvedRefundRef.current = null;
    setHasCachedApproval(false);
    refundIdempotencyKeyRef.current = null;
  };

  const openRefund = (sale: Sale) => {
    if (pendingVoidSaleIds.has(sale.id)) {
      setToast(`Cannot refund ${sale.invoiceNo} while a Void approval request is pending.`);
      return;
    }
    const state = refundStateBySaleId.get(sale.id) ?? computeSaleRefundState(sale, refunds);
    if (!state.canRefund && !state.hasRefundHistoryMismatch) {
      setToast(`${sale.invoiceNo} has no remaining refundable balance or items.`);
      return;
    }
    const initial: Record<string, number> = {};
    for (const line of state.lines) {
      initial[line.productId] = line.remainingQty;
    }
    refundIdempotencyKeyRef.current = generateIdempotencyKey('ref');
    approvedRefundRef.current = null;
    setHasCachedApproval(false);
    setRefundQty(initial);
    setRestock(true);
    setReason('');
    setRefundError(null);
    setRefundHistoryError(null);
    setServerRefundsForTarget(null);
    setRefundTarget(sale);

    // Fetch authoritative prior refunds directly from server (bypasses global limit(150) & stale cache)
    const seq = refundFetchSeqRef.current + 1;
    refundFetchSeqRef.current = seq;
    setLoadingRefundHistory(true);
    void fetchSaleRefundsFromServer(store.id, sale.id)
      .then((serverRefunds) => {
        if (refundFetchSeqRef.current !== seq) return;
        setServerRefundsForTarget({ saleId: sale.id, items: serverRefunds });
        setLoadingRefundHistory(false);
      })
      .catch((err) => {
        if (refundFetchSeqRef.current !== seq) return;
        setLoadingRefundHistory(false);
        setRefundHistoryError(
          `Could not verify prior refund records from server: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
  };

  const refundPlan = useMemo(() => {
    if (!activeRefundState) return null;
    return buildRefundPlanFromQuantities(activeRefundState, refundQty);
  }, [activeRefundState, refundQty]);

  const refundTotalPreview = refundPlan?.totalRefund ?? 0;

  const handleRefundSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (readOnly || !liveRefundTarget || !activeRefundState) return;
    if (refundLockRef.current || !refundTapGuardRef.current.tryAcquire()) return;

    if (pendingVoidSaleIds.has(liveRefundTarget.id)) {
      setRefundError('Cannot refund this sale while a Void approval request is pending.');
      return;
    }
    if (loadingRefundHistory) {
      setRefundError('Please wait while prior refund history is verified from the server.');
      return;
    }
    if (refundHistoryError) {
      setRefundError(refundHistoryError);
      return;
    }
    if (activeRefundState.hasRefundHistoryMismatch) {
      setRefundError(
        `Refund blocked: invoice shows ${formatMoney(activeRefundState.liveRefundedAmount, store.currency)} refunded, but loaded refund history only shows ${formatMoney(activeRefundState.priorRefundSum, store.currency)}.`,
      );
      return;
    }
    if (!activeRefundState.canRefund) {
      setRefundError('This sale has already been fully refunded or voided.');
      return;
    }
    if (!refundPlan || refundPlan.items.length === 0 || refundPlan.totalRefund <= 0) {
      setRefundError('Select at least one remaining item to refund.');
      return;
    }

    const totalRefundAmount = refundPlan.totalRefund;
    const fingerprint = JSON.stringify({
      saleId: liveRefundTarget.id,
      items: refundPlan.items.map((i) => [i.productId, i.qty, i.amount]),
      restock,
      reason: reason.trim(),
    });
    refundLockRef.current = true;
    setRefundError(null);

    try {
      let approvalComment: string;
      if (approvedRefundRef.current && approvedRefundRef.current.fingerprint === fingerprint) {
        approvalComment = approvedRefundRef.current.comment;
      } else {
        const check = await confirmAction({
          severity: 'critical',
          title: `Issue Refund: ${liveRefundTarget.invoiceNo}`,
          description:
            'Refunding reverses revenue and gross profit permanently and records a refund entry in the immutable audit log.',
          target: `${liveRefundTarget.invoiceNo} (${refundPlan.items.length} item${refundPlan.items.length === 1 ? '' : 's'})`,
          action: 'PROCESS_REFUND',
          entity: 'sale',
          storeId: store.id,
          beforeAfter: `refund=${formatMoney(totalRefundAmount, store.currency)}, restock=${restock ? 'yes' : 'no'}, status=${refundPlan.newStatus}`,
          requireKeyword: 'REFUND',
          confirmLabel: 'Approve Refund',
        });
        if (!check.confirmed) return;
        approvalComment = check.comment;
        approvedRefundRef.current = { fingerprint, comment: approvalComment };
        setHasCachedApproval(true);
      }

      const finalReason = reason.trim() ? `${reason.trim()} — ${approvalComment}` : approvalComment;
      const idempotencyKey = refundIdempotencyKeyRef.current ?? generateIdempotencyKey('ref');
      refundIdempotencyKeyRef.current = idempotencyKey;

      setProcessing(true);
      const result = await processRefund({
        storeId: store.id,
        sale: liveRefundTarget,
        products,
        refundItems: refundPlan.items,
        restock,
        reason: finalReason,
        idempotencyKey,
      });
      setRefundTarget(null);
      setRefundError(null);
      approvedRefundRef.current = null;
      setHasCachedApproval(false);
      refundIdempotencyKeyRef.current = null;
      setToast(
        result.alreadyProcessed
          ? `Refund for ${liveRefundTarget.invoiceNo} was already processed (duplicate blocked).`
          : `Refunded ${formatMoney(result.refundAmount, store.currency)} on ${liveRefundTarget.invoiceNo} (${result.newStatus === 'refunded' ? 'Fully Refunded' : 'Partial Refund'}).`,
      );
    } catch (err) {
      setRefundError(formatRefundErrorMessage(err));
    } finally {
      setProcessing(false);
      refundLockRef.current = false;
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2 border-b border-slate-200 pb-2">
        <button
          type="button"
          onClick={() => setActiveTab('history')}
          className={`px-3.5 py-2 text-xs font-semibold rounded-lg transition cursor-pointer ${
            activeTab === 'history'
              ? 'bg-slate-900 text-white'
              : 'bg-white border border-slate-200 text-slate-600 hover:bg-slate-50'
          }`}
        >
          Sales History ({sales.length})
        </button>
        <button
          type="button"
          onClick={() => setActiveTab('conflicts')}
          className={`inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold rounded-lg transition cursor-pointer ${
            activeTab === 'conflicts'
              ? 'bg-amber-600 text-white'
              : openConflictCount > 0
                ? 'bg-amber-50 border border-amber-300 text-amber-900 hover:bg-amber-100'
                : 'bg-white border border-slate-200 text-slate-600 hover:bg-slate-50'
          }`}
        >
          {openConflictCount > 0 && <AlertTriangle className="w-3.5 h-3.5" />}
          Sync Conflicts
          {openConflictCount > 0 && (
            <span className="rounded-md bg-black/15 px-1.5 py-0.5 text-[10px] font-bold">
              {openConflictCount}
            </span>
          )}
        </button>
      </div>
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
      {activeTab === 'conflicts' ? (
        <SyncConflictsPanel
          storeId={store.id}
          conflicts={syncConflicts}
          currency={store.currency}
          canResolve={canResolveConflicts && !readOnly}
          actorEmail={actorEmail}
          warehouses={warehouses}
          products={products}
          fifoLots={fifoLots}
          stockMethod={store.stockMethod || 'FIFO'}
          onNotice={(msg) => setToast(msg)}
        />
      ) : (
        <>
      {pendingVoidSaleIds.size > 0 && (
        <div className="px-4 py-2.5 text-xs bg-amber-50 border border-amber-200 text-amber-900 rounded-xl flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Clock className="w-4 h-4 text-amber-600 shrink-0" />
            <span>
              <strong>{pendingVoidSaleIds.size}</strong> receipt void request(s) pending Maker-Checker approval.
            </span>
          </div>
          {onOpenApprovals && (
            <button
              type="button"
              onClick={onOpenApprovals}
              className="px-2.5 py-1 text-[11px] font-medium bg-amber-600 text-white rounded hover:bg-amber-700 cursor-pointer"
            >
              Open Approvals
            </button>
          )}
        </div>
      )}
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
            value={saleTypeFilter}
            onChange={(e) => setSaleTypeFilter(e.target.value as typeof saleTypeFilter)}
            className="px-3 py-2 text-sm bg-slate-50 border border-slate-200 rounded-lg"
          >
            <option value="all">All Sale Types</option>
            <option value="retail">Retail</option>
            <option value="wholesale">Wholesale</option>
          </select>
          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value as typeof statusFilter)}
            className="px-3 py-2 text-sm bg-slate-50 border border-slate-200 rounded-lg"
          >
            <option value="all">All Statuses</option>
            <option value="completed">Completed</option>
            <option value="partial_refund">Partial Refund</option>
            <option value="refunded">Refunded</option>
            <option value="voided">Voided</option>
          </select>
        </div>
        <button
          onClick={() =>
            exportToCsv(
              'akt_a_ss-sales.csv',
              ['Invoice', 'Date', 'Sale Type', 'Manual Override', 'Customer', 'Payment', 'Subtotal', 'Item Disc', 'Order Disc', 'Disc Type', 'Disc Reason', 'Taxable', 'Tax Rate %', 'Tax Mode', 'Tax Exempt', 'Tax Exempt Reason', 'Tax', 'Total', 'COGS', 'Gross Profit', 'Refunded', 'Status'],
              filtered.map((s) => {
                const itemDisc =
                  typeof s.lineDiscountTotal === 'number'
                    ? s.lineDiscountTotal
                    : (s.items || []).reduce((acc, it) => acc + Math.max(0, Number(it.discount) || 0), 0);
                return [
                  s.invoiceNo,
                  s.saleDate,
                  s.saleType || s.pricingTier,
                  s.manualModeOverride ? 'yes' : 'no',
                  s.customerName || 'Walk-in',
                  formatPaymentSummary(s.paymentMethod, s.splitPayments),
                  s.subtotal,
                  itemDisc,
                  s.discountAmount,
                  s.discountType || 'amount',
                  s.discountReason || '',
                  s.taxExempt ? 0 : (s.taxableAmount ?? Math.max(0, s.subtotal - s.discountAmount)),
                  s.taxExempt ? 0 : (s.taxRate ?? ''),
                  s.taxMode || 'exclusive',
                  s.taxExempt ? 'yes' : 'no',
                  s.taxExemptReason || '',
                  s.taxAmount,
                  s.total,
                  s.totalCogs,
                  s.grossProfit,
                  s.refundedAmount,
                  s.status,
                ];
              }),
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
                <th className="text-left px-4 py-2.5">Type</th>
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
                  <td colSpan={10} className="py-14 text-center text-xs text-slate-500">
                    No matching sales invoices.
                  </td>
                </tr>
              ) : (
                filtered.map((s) => {
                  const saleMode = s.saleType || s.pricingTier;
                  return (
                  <tr key={s.id} className="hover:bg-slate-50/70">
                    <td className="px-4 py-3 font-mono text-xs font-medium text-slate-900">
                      {s.invoiceNo}
                    </td>
                    <td className="px-4 py-3 text-xs text-slate-600 tabular-nums">{s.saleDate}</td>
                    <td className="px-4 py-3 text-xs">
                      <span
                        className={`inline-flex items-center gap-1 px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wide rounded border ${
                          saleMode === 'wholesale'
                            ? 'bg-amber-50 text-amber-800 border-amber-300'
                            : 'bg-teal-50 text-teal-800 border-teal-200'
                        }`}
                      >
                        {saleMode}
                        {s.manualModeOverride ? ' *' : ''}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-xs text-slate-700">
                      {s.customerName || 'Walk-in'}
                    </td>
                    <td className="px-4 py-3 text-xs text-slate-600">
                      {formatPaymentSummary(s.paymentMethod, s.splitPayments)}
                    </td>
                    <td className="px-4 py-3 text-xs font-medium">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span
                          className={
                            s.status === 'completed'
                              ? 'text-emerald-700'
                              : s.status === 'partial_refund'
                                ? 'text-amber-700'
                                : s.status === 'voided'
                                  ? 'text-slate-500'
                                  : 'text-red-700'
                          }
                        >
                          {s.status === 'completed'
                            ? 'Completed'
                            : s.status === 'partial_refund'
                              ? `Partial (-${formatMoney(s.refundedAmount, store.currency)})`
                              : s.status === 'voided'
                                ? 'Voided'
                                : 'Refunded'}
                        </span>
                        {pendingVoidSaleIds.has(s.id) && (
                          <span className="px-1.5 py-0.5 text-[10px] font-semibold bg-amber-100 text-amber-800 border border-amber-200 rounded">
                            Pending Void
                          </span>
                        )}
                      </div>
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
                        {!readOnly && s.status !== 'refunded' && s.status !== 'voided' && (
                          <>
                            {((refundStateBySaleId.get(s.id)?.canRefund ?? true) ||
                              Boolean(refundStateBySaleId.get(s.id)?.hasRefundHistoryMismatch)) &&
                              !pendingVoidSaleIds.has(s.id) && (
                              <button
                                onClick={() => openRefund(s)}
                                title={`Issue refund (remaining: ${formatMoney(refundStateBySaleId.get(s.id)?.remainingAmount ?? Math.max(0, s.total - s.refundedAmount), store.currency)})`}
                                className="p-1.5 text-slate-500 hover:text-amber-700 rounded cursor-pointer"
                              >
                                <RotateCcw className="w-3.5 h-3.5" />
                              </button>
                            )}
                            {maker && !pendingVoidSaleIds.has(s.id) && (
                              <button
                                onClick={() => setVoidDraft({ sale: s, restock: true, reason: '' })}
                                title="Void / Cancel receipt (Maker-Checker)"
                                className="p-1.5 text-slate-500 hover:text-red-700 rounded cursor-pointer"
                              >
                                <Ban className="w-3.5 h-3.5" />
                              </button>
                            )}
                          </>
                        )}
                      </div>
                    </td>
                  </tr>
                  );
                })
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

      {liveRefundTarget && activeRefundState && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
          <form
            onSubmit={handleRefundSubmit}
            className="bg-white border border-slate-200 rounded-xl w-full max-w-md max-h-[90vh] flex flex-col overflow-hidden"
          >
            <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between shrink-0">
              <h3 className="text-sm font-semibold text-slate-900">
                Refund {liveRefundTarget.invoiceNo}
              </h3>
              <button
                type="button"
                onClick={closeRefundModal}
                disabled={processing}
                className="p-1 text-slate-500 hover:text-slate-900 disabled:opacity-40 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-5 space-y-4 text-xs overflow-y-auto flex-1">
              <div className="flex items-center justify-between px-3 py-2 rounded-lg bg-slate-50 border border-slate-200 text-slate-600">
                <span>
                  Sale: <strong className="font-mono text-slate-900">{formatMoney(activeRefundState.saleTotal, store.currency)}</strong>
                  {activeRefundState.effectiveRefundedAmount > 0 && (
                    <> · Already refunded: <strong className="font-mono text-amber-700">{formatMoney(activeRefundState.effectiveRefundedAmount, store.currency)}</strong></>
                  )}
                </span>
                <span className="font-mono font-semibold text-slate-900">
                  Left: {formatMoney(activeRefundState.remainingAmount, store.currency)}
                </span>
              </div>

              {loadingRefundHistory && (
                <div className="p-2.5 bg-slate-50 border border-slate-200 rounded-lg text-slate-600 flex items-center gap-2">
                  <Clock className="w-3.5 h-3.5 animate-pulse text-teal-700 shrink-0" />
                  <span>Verifying prior refund history from server...</span>
                </div>
              )}

              {refundHistoryError && !loadingRefundHistory && (
                <div className="p-3 bg-red-50 border border-red-200 rounded-lg text-red-800">
                  {refundHistoryError}
                </div>
              )}

              {activeRefundState.hasRefundHistoryMismatch && !loadingRefundHistory && (
                <div className="p-3 bg-red-50 border border-red-200 rounded-lg text-red-800">
                  Refund blocked to prevent over-refunding: invoice shows{' '}
                  <strong>{formatMoney(activeRefundState.liveRefundedAmount, store.currency)}</strong> already refunded,
                  but loaded refund records only total{' '}
                  <strong>{formatMoney(activeRefundState.priorRefundSum, store.currency)}</strong>. Check Refund History before proceeding.
                </div>
              )}

              {!activeRefundState.canRefund && !activeRefundState.hasRefundHistoryMismatch && !loadingRefundHistory && (
                <div className="p-3 bg-amber-50 border border-amber-200 rounded-lg text-amber-900">
                  This invoice has already been fully refunded or voided and cannot be refunded again.
                </div>
              )}

              <div className="divide-y divide-slate-100 border border-slate-200 rounded-lg max-h-60 overflow-y-auto">
                {activeRefundState.lines.map((line) => (
                  <div key={line.productId} className="p-3 flex items-center justify-between gap-3">
                    <div>
                      <div className="font-medium text-slate-900">{line.name}</div>
                      <div className="text-slate-500">
                        Sold: {line.soldQty}
                        {line.alreadyRefundedQty > 0 && (
                          <span className="text-amber-700"> · Refunded: {line.alreadyRefundedQty}</span>
                        )}
                        {' · '}Remaining:{' '}
                        <span className={line.remainingQty > 0 ? 'font-semibold text-slate-800' : 'text-red-600'}>
                          {line.remainingQty}
                        </span>
                      </div>
                    </div>
                    <input
                      type="number"
                      min={0}
                      max={line.remainingQty}
                      step={1}
                      disabled={line.remainingQty <= 0 || processing || !activeRefundState.canRefund}
                      value={line.remainingQty <= 0 ? 0 : Math.min(line.remainingQty, refundQty[line.productId] ?? 0)}
                      onChange={(e) => {
                        setRefundError(null);
                        if (approvedRefundRef.current) resetApprovedRefund();
                        setRefundQty({
                          ...refundQty,
                          [line.productId]: Math.min(
                            line.remainingQty,
                            Math.max(0, Math.floor(Number(e.target.value) || 0)),
                          ),
                        });
                      }}
                      className="w-16 px-2 py-1 text-right font-mono bg-slate-50 border border-slate-200 rounded disabled:opacity-50"
                    />
                  </div>
                ))}
              </div>
              <label className="flex items-center gap-2 text-slate-700 cursor-pointer">
                <input
                  type="checkbox"
                  checked={restock}
                  disabled={processing}
                  onChange={(e) => {
                    setRefundError(null);
                    if (approvedRefundRef.current) resetApprovedRefund();
                    setRestock(e.target.checked);
                  }}
                />
                <span>Return refunded quantities back into FIFO inventory</span>
              </label>
              <div>
                <label className="block text-slate-600 mb-1">
                  Return Note (optional — required comment asked next)
                </label>
                <input
                  value={reason}
                  disabled={processing}
                  onChange={(e) => {
                    setRefundError(null);
                    if (approvedRefundRef.current) resetApprovedRefund();
                    setReason(e.target.value);
                  }}
                  placeholder="Damaged item, wrong size, customer changed mind..."
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg disabled:opacity-50"
                />
              </div>
              <div className="flex justify-between items-center pt-2 border-t border-slate-200 font-semibold text-sm">
                <span>
                  Refund Amount
                  {refundPlan && (
                    <span className="ml-2 text-[10px] font-medium uppercase tracking-wide text-slate-500">
                      ({refundPlan.newStatus === 'refunded' ? 'Full final refund' : 'Partial'})
                    </span>
                  )}
                </span>
                <span className="font-mono text-red-700">
                  {formatMoney(refundTotalPreview, store.currency)}
                </span>
              </div>
            </div>
            <div className="px-5 py-3.5 border-t border-slate-200 space-y-2">
              {refundError && (
                <div className="px-3 py-2 text-[11px] bg-red-50 border border-red-200 rounded-lg text-red-800 space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium">Error</span>
                    <button
                      type="button"
                      onClick={() => {
                        void navigator.clipboard?.writeText(refundError).then(() => {
                          setCopiedRefundError(true);
                          setTimeout(() => setCopiedRefundError(false), 1800);
                        }).catch(() => {});
                      }}
                      className="inline-flex items-center gap-1 px-1.5 py-0.5 text-[10px] font-medium text-red-700 bg-white border border-red-200 rounded hover:bg-red-100 shrink-0 cursor-pointer"
                    >
                      {copiedRefundError ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                      {copiedRefundError ? 'Copied' : 'Copy'}
                    </button>
                  </div>
                  <div className="break-words whitespace-pre-line max-h-40 overflow-y-auto font-mono leading-snug">
                    {refundError}
                  </div>
                </div>
              )}
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={closeRefundModal}
                  disabled={processing}
                  className="px-4 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-lg disabled:opacity-50 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={
                    processing ||
                    loadingRefundHistory ||
                    Boolean(refundHistoryError) ||
                    activeRefundState.hasRefundHistoryMismatch ||
                    !activeRefundState.canRefund ||
                    refundTotalPreview <= 0
                  }
                  className="px-4 py-2 text-xs font-medium text-white bg-red-600 hover:bg-red-700 disabled:opacity-50 rounded-lg cursor-pointer"
                >
                  {processing
                    ? 'Processing...'
                    : loadingRefundHistory
                      ? 'Verifying...'
                      : hasCachedApproval
                        ? 'Retry Refund'
                        : 'Confirm Refund'}
                </button>
              </div>
            </div>
          </form>
        </div>
      )}
      {voidDraft && maker && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const policy = resolveApprovalPolicy(store.approvalPolicy, voidDraft.sale.warehouseId);
              const evalRes = evaluateVoidApproval(policy, voidDraft.sale);
              const snap = buildVoidPayloadSnapshot(voidDraft.sale, voidDraft.restock);
              setVoidApprovalTarget({
                sale: voidDraft.sale,
                restock: voidDraft.restock,
                reason: voidDraft.reason,
                payloadJson: JSON.stringify(snap),
                reasons: evalRes.reasons.length
                  ? evalRes.reasons
                  : [`Receipt void for ${voidDraft.sale.invoiceNo} requires Checker sign-off.`],
              });
              setVoidDraft(null);
            }}
            className="bg-white border border-slate-200 rounded-xl w-full max-w-md overflow-hidden"
          >
            <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between">
              <h3 className="text-sm font-semibold text-slate-900">
                Void Receipt {voidDraft.sale.invoiceNo}
              </h3>
              <button
                type="button"
                onClick={() => setVoidDraft(null)}
                className="p-1 text-slate-500 hover:text-slate-900 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-5 space-y-4 text-xs">
              <div className="p-3 bg-red-50 border border-red-200 rounded-lg text-red-800">
                Voiding permanently cancels <strong>{voidDraft.sale.invoiceNo}</strong> (
                {formatMoney(voidDraft.sale.total, store.currency)}), reverses customer credit/points,
                and logs an immutable Maker-Checker approval record.
              </div>
              <label className="flex items-center gap-2 text-slate-700 cursor-pointer">
                <input
                  type="checkbox"
                  checked={voidDraft.restock}
                  onChange={(e) => setVoidDraft({ ...voidDraft, restock: e.target.checked })}
                />
                <span>Return sold quantities back to FIFO/FEFO inventory</span>
              </label>
              <div>
                <label className="block text-slate-600 mb-1">Void Reason *</label>
                <input
                  required
                  minLength={5}
                  value={voidDraft.reason}
                  onChange={(e) => setVoidDraft({ ...voidDraft, reason: e.target.value })}
                  placeholder="Wrong customer, duplicate bill, cashier mistake..."
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg"
                />
              </div>
            </div>
            <div className="px-5 py-3.5 border-t border-slate-200 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setVoidDraft(null)}
                className="px-4 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-lg cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                className="px-4 py-2 text-xs font-medium text-white bg-red-600 hover:bg-red-700 rounded-lg cursor-pointer"
              >
                Continue to Approval
              </button>
            </div>
          </form>
        </div>
      )}

      {voidApprovalTarget && maker && (
        <ApprovalPinModal
          store={store}
          members={members}
          maker={maker}
          branchId={voidApprovalTarget.sale.warehouseId}
          actionType="VOID"
          entityType="sale"
          entityId={voidApprovalTarget.sale.id}
          entityRef={voidApprovalTarget.sale.invoiceNo}
          summary={`Void ${voidApprovalTarget.sale.invoiceNo} (${formatMoney(voidApprovalTarget.sale.total, store.currency)})`}
          payloadJson={voidApprovalTarget.payloadJson}
          reasons={voidApprovalTarget.reasons}
          severity="critical"
          initialReason={voidApprovalTarget.reason}
          diffRows={buildApprovalDiffRows(
            {
              id: 'preview',
              ownerId: store.id,
              tenantId: store.id,
              branchId: voidApprovalTarget.sale.warehouseId,
              actionType: 'VOID',
              entityType: 'sale',
              entityId: voidApprovalTarget.sale.id,
              summary: '',
              payloadJson: voidApprovalTarget.payloadJson,
              reason: voidApprovalTarget.reason,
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
            await executeInlinePinVoid({
              store,
              sale: voidApprovalTarget.sale,
              restock: voidApprovalTarget.restock,
              reason: finalReason,
              maker,
              checker,
              checkerNote,
              payloadJson: voidApprovalTarget.payloadJson,
            });
            setToast(`Voided ${voidApprovalTarget.sale.invoiceNo} (approved by ${checker.name} via PIN).`);
            setVoidApprovalTarget(null);
          }}
          onSubmittedToQueue={() => {
            setToast(`Submitted void request for ${voidApprovalTarget.sale.invoiceNo} to Approval Queue.`);
          }}
          onClose={() => setVoidApprovalTarget(null)}
        />
      )}
        </>
      )}
    </div>
  );
}
