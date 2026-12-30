import { useMemo, useState } from 'react';
import {
  AlertTriangle,
  Ban,
  CheckCircle2,
  Clock,
  History,
  Info,
  KeyRound,
  PencilLine,
  Save,
  ShieldCheck,
  SlidersHorizontal,
  XCircle,
} from 'lucide-react';
import { EditApprovalRequestModal } from '../components/EditApprovalRequestModal';
import {
  DEFAULT_APPROVAL_POLICY,
  buildApprovalDiffRows,
  canActAsCheckerRole,
  canMakerModifyRequest,
  isOpenApprovalStatus,
  isSelfApproval,
  parseApprovalPayload,
  parseRevisionHistory,
  resolveApprovalPolicy,
} from '../lib/approvalPolicy';
import { formatTimestamp } from '../lib/format';
import { useReadOnly } from '../lib/readOnly';
import {
  approveAndExecuteRequest,
  cancelApprovalRequest,
  expireApprovalRequest,
  rejectApprovalRequest,
  saveApprovalPolicy,
} from '../services/approvalService';
import type {
  ApprovalActionType,
  ApprovalActor,
  ApprovalPolicy,
  ApprovalRequest,
  ApprovalStatus,
  ApprovalThresholdConfig,
  Category,
  Customer,
  EffectiveRole,
  FifoLot,
  Product,
  Sale,
  StoreSettings,
  Supplier,
  Warehouse,
} from '../types/erp';

interface ApprovalsViewProps {
  store: StoreSettings;
  warehouses: Warehouse[];
  sales: Sale[];
  products: Product[];
  categories?: Category[];
  customers?: Customer[];
  suppliers?: Supplier[];
  fifoLots: FifoLot[];
  requests: ApprovalRequest[];
  currentActor: ApprovalActor;
  currentRole: EffectiveRole;
  isOwnerOrAdmin: boolean;
  onOpenPosWithCart?: () => void;
  onPolicySaved: (policy: ApprovalPolicy) => void;
}

const ACTION_BADGE: Record<ApprovalActionType, { label: string; cls: string }> = {
  VOID: { label: 'Receipt Void', cls: 'bg-red-50 text-red-700 border-red-200' },
  DISCOUNT: { label: 'Discount', cls: 'bg-amber-50 text-amber-800 border-amber-200' },
  STOCK_ADJUSTMENT: { label: 'Stock Adj', cls: 'bg-orange-50 text-orange-800 border-orange-200' },
  PRICE_OVERRIDE: { label: 'Price Override', cls: 'bg-purple-50 text-purple-800 border-purple-200' },
  SUPPLIER_PAYMENT: { label: 'Supplier Pay', cls: 'bg-teal-50 text-teal-800 border-teal-200' },
  BATCH_IMPORT: { label: 'Batch Import', cls: 'bg-sky-50 text-sky-800 border-sky-200' },
  PURCHASE_RECEIVE: { label: 'Receive GRN', cls: 'bg-indigo-50 text-indigo-800 border-indigo-200' },
  STOCK_TRANSFER: { label: 'Stock Transfer', cls: 'bg-cyan-50 text-cyan-800 border-cyan-200' },
};

const STATUS_BADGE: Record<ApprovalStatus, string> = {
  PENDING: 'bg-amber-50 text-amber-800 border-amber-200',
  MODIFIED: 'bg-indigo-50 text-indigo-800 border-indigo-200',
  APPROVED: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  REJECTED: 'bg-red-50 text-red-700 border-red-200',
  EXPIRED: 'bg-slate-100 text-slate-600 border-slate-200',
  CANCELLED: 'bg-slate-100 text-slate-500 border-slate-200',
};

function getStaleReason(
  req: ApprovalRequest,
  sales: Sale[],
  products: Product[],
  suppliers: Supplier[],
): string | null {
  if (!isOpenApprovalStatus(req.status)) return null;
  const payload = parseApprovalPayload(req.payloadJson);
  if (!payload) return 'Invalid payload snapshot.';

  if (payload.kind === 'VOID') {
    const sale = sales.find((s) => s.id === payload.saleId);
    if (!sale) return 'Target receipt no longer exists in loaded sales.';
    if (sale.status === 'voided' || sale.status === 'refunded') {
      return `Receipt ${sale.invoiceNo} is already ${sale.status}.`;
    }
    if (
      sale.status !== payload.expectedStatus ||
      sale.refundedAmount !== payload.expectedRefundedAmount ||
      sale.total !== payload.expectedTotal
    ) {
      return 'Receipt changed after submission. Cancel and resubmit.';
    }
  }

  if (payload.kind === 'STOCK_ADJUSTMENT') {
    const prod = products.find((p) => p.id === payload.productId);
    if (!prod) return `Product ${payload.sku} no longer exists.`;
    if (prod.stock !== payload.expectedStock) {
      return `Stock changed since submission (${payload.expectedStock} → ${prod.stock}). Cancel and resubmit.`;
    }
  }

  if (payload.kind === 'SUPPLIER_PAYMENT') {
    const sup = suppliers.find((s) => s.id === payload.supplierId);
    if (!sup) return `Supplier ${payload.supplierName} no longer exists.`;
    if (sup.balance !== payload.expectedBalance) {
      return `Supplier payable changed since submission (${payload.expectedBalance} → ${sup.balance}). Cancel and resubmit.`;
    }
  }

  if (payload.kind === 'BATCH_IMPORT' && payload.truncatedForPinOnly) {
    return 'Large file payload (>60 KB) is summary-only and must be executed via Manager PIN Override.';
  }

  if (payload.kind === 'PURCHASE_RECEIVE') {
    const sup = suppliers.find((s) => s.id === payload.supplierId);
    if (!sup) return `Supplier ${payload.supplierName} no longer exists.`;
    const missingProd = payload.items.find((it) => !products.some((p) => p.id === it.productId));
    if (missingProd) {
      return `Product ${missingProd.sku} no longer exists.`;
    }
  }

  if (payload.kind === 'STOCK_TRANSFER') {
    const missingProd = payload.items.find((it) => !products.some((p) => p.id === it.productId));
    if (missingProd) {
      return `Product ${missingProd.sku} no longer exists.`;
    }
  }

  if (payload.kind === 'BULK_RETAIL_PRICE') {
    for (const item of payload.items) {
      const prod = products.find((p) => p.id === item.productId);
      if (!prod) return `Product ${item.sku} no longer exists.`;
      const livePrice = Math.round(Number(prod.retailPrice) || 0);
      if (livePrice !== item.expectedRetailPrice) {
        return `Retail price changed for ${item.name} (${item.expectedRetailPrice} → ${livePrice}). Cancel and resubmit.`;
      }
    }
  }

  return null;
}

function formatExpiryCountdown(expiresAtMs: number): { label: string; expired: boolean } {
  const diff = expiresAtMs - Date.now();
  if (diff <= 0) return { label: 'Expired', expired: true };
  const hours = Math.floor(diff / 3600000);
  const mins = Math.floor((diff % 3600000) / 60000);
  if (hours >= 1) return { label: `${hours}h ${mins}m left`, expired: false };
  return { label: `${Math.max(1, mins)}m left`, expired: false };
}

export function ApprovalsView({
  store,
  warehouses,
  sales,
  products,
  categories = [],
  customers = [],
  suppliers = [],
  fifoLots,
  requests,
  currentActor,
  currentRole,
  isOwnerOrAdmin,
  onOpenPosWithCart,
  onPolicySaved,
}: ApprovalsViewProps) {
  const readOnly = useReadOnly();
  const [tab, setTab] = useState<'pending' | 'history' | 'policy'>('pending');
  const [actionFilter, setActionFilter] = useState<'all' | ApprovalActionType>('all');
  const [checkerNotes, setCheckerNotes] = useState<Record<string, string>>({});
  const [busyId, setBusyId] = useState<string | null>(null);
  const [editingRequest, setEditingRequest] = useState<ApprovalRequest | null>(null);
  const [expandedHistoryIds, setExpandedHistoryIds] = useState<Record<string, boolean>>({});
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; msg: string } | null>(null);

  // Policy Editor State
  const initialPolicy: ApprovalPolicy = useMemo(
    () => ({
      ...resolveApprovalPolicy(store.approvalPolicy),
      branchOverrides: store.approvalPolicy?.branchOverrides
        ? { ...store.approvalPolicy.branchOverrides }
        : {},
    }),
    [store.approvalPolicy],
  );
  const [policyDraft, setPolicyDraft] = useState<ApprovalPolicy>(initialPolicy);
  const [selectedBranchId, setSelectedBranchId] = useState<string>('__default__');
  const [savingPolicy, setSavingPolicy] = useState(false);

  const isChecker = canActAsCheckerRole(currentRole) && !readOnly;

  const pendingList = useMemo(
    () =>
      requests
        .filter((r) => isOpenApprovalStatus(r.status))
        .filter((r) => actionFilter === 'all' || r.actionType === actionFilter)
        .sort((a, b) => (b.lastModifiedAtMs ?? b.createdAtMs) - (a.lastModifiedAtMs ?? a.createdAtMs)),
    [requests, actionFilter],
  );

  const historyList = useMemo(
    () =>
      requests
        .filter((r) => !isOpenApprovalStatus(r.status))
        .filter((r) => actionFilter === 'all' || r.actionType === actionFilter)
        .sort((a, b) => (b.decidedAtMs ?? b.createdAtMs) - (a.decidedAtMs ?? a.createdAtMs)),
    [requests, actionFilter],
  );

  const handleApprove = async (req: ApprovalRequest) => {
    setFeedback(null);
    setBusyId(req.id);
    try {
      await approveAndExecuteRequest({
        store,
        request: req,
        checker: currentActor,
        checkerNote: checkerNotes[req.id] || '',
        approvalMode: 'queue',
        fifoLots,
        stockMethod: store.stockMethod ?? 'FIFO',
        products,
        categories,
        customers,
        suppliers,
      });
      setFeedback({
        type: 'ok',
        msg: `Approved & executed ${ACTION_BADGE[req.actionType].label} (${req.entityRef || req.id.slice(0, 8)}).`,
      });
    } catch (err) {
      setFeedback({
        type: 'err',
        msg: err instanceof Error ? err.message : 'Approval execution failed.',
      });
    } finally {
      setBusyId(null);
    }
  };

  const handleReject = async (req: ApprovalRequest) => {
    setFeedback(null);
    const note = (checkerNotes[req.id] || '').trim();
    if (note.length < 3) {
      setFeedback({
        type: 'err',
        msg: 'Enter a brief rejection note (at least 3 characters) before rejecting.',
      });
      return;
    }
    setBusyId(req.id);
    try {
      await rejectApprovalRequest({
        store,
        request: req,
        checker: currentActor,
        checkerNote: note,
      });
      setFeedback({
        type: 'ok',
        msg: `Rejected ${ACTION_BADGE[req.actionType].label} (${req.entityRef || req.id.slice(0, 8)}).`,
      });
    } catch (err) {
      setFeedback({
        type: 'err',
        msg: err instanceof Error ? err.message : 'Rejection failed.',
      });
    } finally {
      setBusyId(null);
    }
  };

  const handleCancel = async (req: ApprovalRequest) => {
    setFeedback(null);
    setBusyId(req.id);
    try {
      await cancelApprovalRequest({
        store,
        request: req,
        actor: currentActor,
        note: checkerNotes[req.id],
      });
      setFeedback({ type: 'ok', msg: 'Request cancelled.' });
    } catch (err) {
      setFeedback({
        type: 'err',
        msg: err instanceof Error ? err.message : 'Cancel failed.',
      });
    } finally {
      setBusyId(null);
    }
  };

  const handleMarkExpired = async (req: ApprovalRequest) => {
    setFeedback(null);
    setBusyId(req.id);
    try {
      await expireApprovalRequest(store.id, req);
      setFeedback({ type: 'ok', msg: 'Marked request as expired.' });
    } catch (err) {
      setFeedback({
        type: 'err',
        msg: err instanceof Error ? err.message : 'Failed to expire request.',
      });
    } finally {
      setBusyId(null);
    }
  };

  // Active editing config (default tenant vs specific branch override)
  const activeConfig: ApprovalThresholdConfig =
    selectedBranchId === '__default__'
      ? policyDraft
      : {
          ...policyDraft,
          ...(policyDraft.branchOverrides?.[selectedBranchId] || {}),
        };

  const branchHasOverride =
    selectedBranchId !== '__default__' &&
    Boolean(policyDraft.branchOverrides?.[selectedBranchId]);

  const updatePolicyField = <K extends keyof ApprovalThresholdConfig>(
    key: K,
    value: ApprovalThresholdConfig[K],
  ) => {
    if (selectedBranchId === '__default__') {
      setPolicyDraft((prev) => ({ ...prev, [key]: value }));
      return;
    }
    setPolicyDraft((prev) => ({
      ...prev,
      branchOverrides: {
        ...(prev.branchOverrides || {}),
        [selectedBranchId]: {
          ...(prev.branchOverrides?.[selectedBranchId] || {}),
          [key]: value,
        },
      },
    }));
  };

  const clearBranchOverride = () => {
    if (selectedBranchId === '__default__') return;
    setPolicyDraft((prev) => {
      const nextOv = { ...(prev.branchOverrides || {}) };
      delete nextOv[selectedBranchId];
      return { ...prev, branchOverrides: nextOv };
    });
  };

  const handleSavePolicy = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isOwnerOrAdmin || readOnly) return;
    setSavingPolicy(true);
    setFeedback(null);
    try {
      await saveApprovalPolicy(store.id, policyDraft);
      onPolicySaved(policyDraft);
      setFeedback({
        type: 'ok',
        msg: 'Maker-Checker policy thresholds saved and audited.',
      });
    } catch (err) {
      setFeedback({
        type: 'err',
        msg: err instanceof Error ? err.message : 'Failed to save approval policy.',
      });
    } finally {
      setSavingPolicy(false);
    }
  };

  const whName = (id: string) => warehouses.find((w) => w.id === id)?.name || id;

  return (
    <div className="space-y-4">
      {/* Header Summary Bar */}
      <div className="bg-white border border-slate-200 rounded-xl p-4 flex flex-col md:flex-row md:items-center justify-between gap-3">
        <div className="flex items-start gap-3">
          <div className="w-9 h-9 rounded-lg bg-teal-50 border border-teal-200 text-teal-700 flex items-center justify-center shrink-0">
            <ShieldCheck className="w-5 h-5" />
          </div>
          <div>
            <h2 className="text-sm font-semibold text-slate-900">
              Maker-Checker Approval Workflow
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              High-risk voids, discounts, stock adjustments, and price overrides enforce Separation of
              Duties (checker ≠ maker), atomic stale-state transactions, and immutable audit logs.
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <span
            className={`px-2.5 py-1 text-[11px] font-medium rounded-md border ${
              isChecker
                ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                : 'bg-slate-50 text-slate-600 border-slate-200'
            }`}
          >
            {isChecker ? `Checker Ready (${currentRole})` : `Maker View (${currentRole})`}
          </span>
        </div>
      </div>

      {/* Tabs + Filter */}
      <div className="bg-white border border-slate-200 rounded-xl p-3 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-1.5">
          <button
            onClick={() => setTab('pending')}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer ${
              tab === 'pending'
                ? 'bg-teal-700 text-white'
                : 'text-slate-600 hover:bg-slate-100'
            }`}
          >
            <Clock className="w-3.5 h-3.5" />
            <span>Pending Queue ({requests.filter((r) => isOpenApprovalStatus(r.status)).length})</span>
          </button>
          <button
            onClick={() => setTab('history')}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer ${
              tab === 'history'
                ? 'bg-teal-700 text-white'
                : 'text-slate-600 hover:bg-slate-100'
            }`}
          >
            <CheckCircle2 className="w-3.5 h-3.5" />
            <span>History ({requests.filter((r) => !isOpenApprovalStatus(r.status)).length})</span>
          </button>
          <button
            onClick={() => setTab('policy')}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer ${
              tab === 'policy'
                ? 'bg-teal-700 text-white'
                : 'text-slate-600 hover:bg-slate-100'
            }`}
          >
            <SlidersHorizontal className="w-3.5 h-3.5" />
            <span>Policy Rules</span>
          </button>
        </div>

        {tab !== 'policy' && (
          <select
            value={actionFilter}
            onChange={(e) => setActionFilter(e.target.value as typeof actionFilter)}
            className="px-3 py-1.5 text-xs bg-slate-50 border border-slate-200 rounded-lg"
          >
            <option value="all">All Action Types</option>
            <option value="VOID">Receipt Void</option>
            <option value="DISCOUNT">Discount</option>
            <option value="STOCK_ADJUSTMENT">Stock Adjustment</option>
            <option value="PRICE_OVERRIDE">Price Override</option>
            <option value="SUPPLIER_PAYMENT">Supplier Payment</option>
            <option value="BATCH_IMPORT">Batch Import</option>
            <option value="PURCHASE_RECEIVE">Purchase Receive (GRN)</option>
            <option value="STOCK_TRANSFER">Stock Transfer</option>
          </select>
        )}
      </div>

      {feedback && (
        <div
          className={`px-4 py-3 text-xs rounded-xl border ${
            feedback.type === 'ok'
              ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
              : 'bg-red-50 border-red-200 text-red-700'
          }`}
        >
          {feedback.msg}
        </div>
      )}

      {/* Pending & History Cards */}
      {tab !== 'policy' && (
        <div className="space-y-3">
          {(tab === 'pending' ? pendingList : historyList).length === 0 ? (
            <div className="bg-white border border-slate-200 rounded-xl py-16 text-center space-y-2">
              <ShieldCheck className="w-8 h-8 text-slate-300 mx-auto" />
              <div className="text-sm font-medium text-slate-900">
                {tab === 'pending' ? 'No pending approval requests' : 'No decision history yet'}
              </div>
              <p className="text-xs text-slate-500 max-w-md mx-auto">
                {tab === 'pending'
                  ? 'Requests submitted from POS discounts, price overrides, receipt voids, or stock adjustments will appear here for Checker review.'
                  : 'Approved, rejected, cancelled, and expired decisions are archived here permanently.'}
              </p>
            </div>
          ) : (
            (tab === 'pending' ? pendingList : historyList).map((req) => {
              const parsedPayload = parseApprovalPayload(req.payloadJson);
              const badge =
                parsedPayload?.kind === 'BULK_RETAIL_PRICE'
                  ? { label: 'Bulk Retail Price', cls: 'bg-teal-50 text-teal-800 border-teal-200' }
                  : ACTION_BADGE[req.actionType];
              const diffs = buildApprovalDiffRows(req, store.currency);
              const expiry = formatExpiryCountdown(req.expiresAtMs);
              const staleReason = getStaleReason(req, sales, products, suppliers);
              const isSelf = isSelfApproval(req.makerUserId, currentActor.userId);
              const isOpen = isOpenApprovalStatus(req.status);
              const canEdit = canMakerModifyRequest(req, currentActor.userId) && !readOnly;
              const revHistory = parseRevisionHistory(req.revisionHistoryJson);
              const showHistory = Boolean(expandedHistoryIds[req.id]);
              const canCancel =
                isOpen &&
                !readOnly &&
                (isSelf || canActAsCheckerRole(currentRole));
              const busy = busyId === req.id;

              return (
                <div
                  key={req.id}
                  className="bg-white border border-slate-200 rounded-xl overflow-hidden"
                >
                  <div className="px-5 py-3.5 border-b border-slate-100 flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2 min-w-0">
                      <span
                        className={`px-2 py-0.5 text-[11px] font-semibold rounded border ${badge.cls}`}
                      >
                        {badge.label}
                      </span>
                      <span
                        className={`px-2 py-0.5 text-[11px] font-semibold rounded border ${STATUS_BADGE[req.status]}`}
                      >
                        {req.status}
                      </span>
                      {(req.revision ?? 0) > 0 && (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-mono font-semibold bg-indigo-50 text-indigo-800 border border-indigo-200 rounded">
                          <History className="w-2.5 h-2.5" />
                          {req.status === 'PENDING' ? `Resubmitted · Rev #${req.revision}` : `Draft · Rev #${req.revision}`}
                        </span>
                      )}
                      {req.approvalMode === 'pin' && (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-mono font-semibold bg-slate-900 text-white rounded">
                          <KeyRound className="w-2.5 h-2.5" />
                          PIN OVERRIDE
                        </span>
                      )}
                      <span className="text-xs font-semibold text-slate-900 truncate">
                        {req.summary}
                      </span>
                    </div>
                    <div className="flex items-center gap-3 text-[11px] text-slate-500 shrink-0">
                      <span className="font-mono">{whName(req.branchId)}</span>
                      {isOpen ? (
                        <span
                          className={`font-mono font-medium ${
                            expiry.expired ? 'text-red-700' : 'text-amber-700'
                          }`}
                        >
                          {expiry.label}
                        </span>
                      ) : (
                        <span className="font-mono">{formatTimestamp(req.decidedAtMs ?? req.createdAtMs)}</span>
                      )}
                    </div>
                  </div>

                  <div className="p-5 grid grid-cols-1 lg:grid-cols-12 gap-4 text-xs">
                    {/* Left: Metadata & Reason */}
                    <div className="lg:col-span-5 space-y-2.5">
                      <div className="grid grid-cols-2 gap-2 text-[11px]">
                        <div className="p-2.5 bg-slate-50 border border-slate-200 rounded-lg">
                          <div className="text-slate-400">Maker</div>
                          <div className="font-semibold text-slate-900 truncate">{req.makerName}</div>
                          <div className="text-slate-500 capitalize">{req.makerRole}</div>
                        </div>
                        <div className="p-2.5 bg-slate-50 border border-slate-200 rounded-lg">
                          <div className="text-slate-400">Checker</div>
                          {req.checkerName ? (
                            <>
                              <div className="font-semibold text-slate-900 truncate">
                                {req.checkerName}
                              </div>
                              <div className="text-slate-500 capitalize">{req.checkerRole}</div>
                            </>
                          ) : (
                            <div className="text-slate-400 italic mt-1">Awaiting review</div>
                          )}
                        </div>
                      </div>
                      <div>
                        <div className="text-[11px] text-slate-400">Maker Reason</div>
                        <div className="text-xs text-slate-800 bg-slate-50 border border-slate-200 rounded-lg p-2.5 mt-0.5">
                          {req.reason}
                        </div>
                      </div>
                      {req.checkerNote && (
                        <div>
                          <div className="text-[11px] text-slate-400">Checker Note</div>
                          <div className="text-xs text-slate-700 bg-emerald-50/50 border border-emerald-200 rounded-lg p-2.5 mt-0.5">
                            {req.checkerNote}
                          </div>
                        </div>
                      )}
                      <div className="text-[10px] font-mono text-slate-400 truncate">
                        Key: {req.idempotencyKey}
                      </div>
                    </div>

                    {/* Right: Before / After Diff + Controls */}
                    <div className="lg:col-span-7 space-y-3">
                      <div className="border border-slate-200 rounded-lg overflow-hidden">
                        <div className="px-3 py-1.5 bg-slate-50 border-b border-slate-200 grid grid-cols-12 text-[10px] font-semibold text-slate-500 uppercase tracking-wide">
                          <span className="col-span-4">Field</span>
                          <span className="col-span-4 text-right">Before</span>
                          <span className="col-span-4 text-right">Requested After</span>
                        </div>
                        <div className="divide-y divide-slate-100">
                          {diffs.map((d, i) => (
                            <div
                              key={i}
                              className="px-3 py-2 grid grid-cols-12 gap-2 text-[11px] items-center"
                            >
                              <span className="col-span-4 text-slate-700 font-medium truncate">
                                {d.label}
                              </span>
                              <span className="col-span-4 text-right font-mono text-slate-500 truncate">
                                {d.before}
                              </span>
                              <span
                                className={`col-span-4 text-right font-mono font-semibold truncate ${
                                  d.highlight === 'danger'
                                    ? 'text-red-700'
                                    : d.highlight === 'warning'
                                      ? 'text-amber-700'
                                      : 'text-slate-900'
                                }`}
                              >
                                {d.after}
                              </span>
                            </div>
                          ))}
                        </div>
                      </div>

                      {staleReason && (
                        <div className="flex items-start gap-2 p-2.5 bg-red-50 border border-red-200 rounded-lg text-[11px] text-red-700">
                          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                          <span>
                            <strong>Stale State Detected:</strong> {staleReason}
                          </span>
                        </div>
                      )}

                      {revHistory.length > 0 && (
                        <div className="border border-indigo-200 rounded-lg overflow-hidden bg-indigo-50/30">
                          <button
                            type="button"
                            onClick={() =>
                              setExpandedHistoryIds((prev) => ({ ...prev, [req.id]: !prev[req.id] }))
                            }
                            className="w-full px-3 py-1.5 flex items-center justify-between text-[11px] font-semibold text-indigo-800 hover:bg-indigo-50 cursor-pointer"
                          >
                            <span className="inline-flex items-center gap-1.5">
                              <History className="w-3.5 h-3.5" />
                              <span>Revision History ({revHistory.length})</span>
                            </span>
                            <span className="font-normal text-[10px]">
                              {showHistory ? 'Hide' : 'Show'}
                            </span>
                          </button>
                          {showHistory && (
                            <div className="px-3 py-2 border-t border-indigo-200 divide-y divide-indigo-100 space-y-1.5 text-[11px]">
                              {[...revHistory].reverse().map((h) => (
                                <div key={h.revision} className="pt-1.5 first:pt-0 space-y-0.5">
                                  <div className="flex items-center justify-between gap-2">
                                    <span className="font-mono font-semibold text-indigo-900">
                                      Rev #{h.revision} · {h.fromStatus} → {h.toStatus}
                                    </span>
                                    <span className="font-mono text-[10px] text-slate-500">
                                      {formatTimestamp(h.modifiedAtMs)}
                                    </span>
                                  </div>
                                  <div className="text-slate-700">{h.modificationNote}</div>
                                  <div className="text-[10px] text-slate-500">By {h.modifiedBy}</div>
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      )}

                      {req.status === 'MODIFIED' && (
                        <div className="p-2.5 bg-indigo-50 border border-indigo-200 rounded-lg text-[11px] text-indigo-900">
                          <strong>Modification Draft:</strong> Checker approval is paused while the maker revises this request. Click <strong>Edit &amp; Resubmit</strong> when ready to send it back to <strong>PENDING</strong>.
                        </div>
                      )}

                      {isOpen && (
                        <div className="space-y-2 pt-1">
                          {isChecker && !isSelf && !expiry.expired && (
                            <input
                              type="text"
                              value={checkerNotes[req.id] || ''}
                              onChange={(e) =>
                                setCheckerNotes((prev) => ({ ...prev, [req.id]: e.target.value }))
                              }
                              placeholder="Checker note (required to reject, optional to approve)"
                              className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-lg"
                            />
                          )}
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="text-[11px] text-slate-500">
                              {isSelf && isOpen ? (
                                <span className="text-amber-700 font-medium">
                                  Separation of Duties: Another Manager/Owner must decide this.
                                </span>
                              ) : !isChecker ? (
                                <span>Waiting for Manager, Admin, or Owner approval.</span>
                              ) : null}
                            </div>
                            <div className="flex flex-wrap items-center gap-2">
                              {expiry.expired && !readOnly && (
                                <button
                                  type="button"
                                  disabled={busy}
                                  onClick={() => void handleMarkExpired(req)}
                                  className="px-3 py-1.5 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg cursor-pointer"
                                >
                                  Mark Expired
                                </button>
                              )}
                              {canEdit && (
                                <button
                                  type="button"
                                  disabled={busy}
                                  onClick={() => setEditingRequest(req)}
                                  className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-semibold text-teal-800 bg-teal-50 border border-teal-200 hover:bg-teal-100 rounded-lg cursor-pointer"
                                >
                                  <PencilLine className="w-3.5 h-3.5" />
                                  <span>{req.status === 'MODIFIED' ? 'Continue / Resubmit' : 'Edit & Resubmit'}</span>
                                </button>
                              )}
                              {canCancel && (
                                <button
                                  type="button"
                                  disabled={busy}
                                  onClick={() => void handleCancel(req)}
                                  className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium text-slate-600 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg cursor-pointer"
                                >
                                  <Ban className="w-3.5 h-3.5" />
                                  <span>Cancel</span>
                                </button>
                              )}
                              {isChecker && !isSelf && (
                                <>
                                  <button
                                    type="button"
                                    disabled={busy}
                                    onClick={() => void handleReject(req)}
                                    className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium text-red-700 bg-red-50 border border-red-200 hover:bg-red-100 rounded-lg disabled:opacity-50 cursor-pointer"
                                  >
                                    <XCircle className="w-3.5 h-3.5" />
                                    <span>Reject</span>
                                  </button>
                                  <button
                                    type="button"
                                    disabled={
                                      busy ||
                                      req.status !== 'PENDING' ||
                                      expiry.expired ||
                                      Boolean(staleReason)
                                    }
                                    onClick={() => void handleApprove(req)}
                                    className="inline-flex items-center gap-1 px-3.5 py-1.5 text-xs font-medium text-white bg-emerald-600 hover:bg-emerald-700 rounded-lg disabled:opacity-50 cursor-pointer"
                                  >
                                    <CheckCircle2 className="w-3.5 h-3.5" />
                                    <span>
                                      {busy ? 'Executing...' : 'Approve & Execute'}
                                    </span>
                                  </button>
                                </>
                              )}
                            </div>
                          </div>
                        </div>
                      )}

                      {req.status === 'APPROVED' &&
                        (req.actionType === 'DISCOUNT' || req.actionType === 'PRICE_OVERRIDE') &&
                        parseApprovalPayload(req.payloadJson)?.kind !== 'BULK_RETAIL_PRICE' &&
                        !req.executedAtMs &&
                        onOpenPosWithCart && (
                          <div className="flex items-center justify-between gap-2 p-2.5 bg-emerald-50 border border-emerald-200 rounded-lg text-[11px] text-emerald-800">
                            <span>
                              Approved for POS checkout. Cashier can complete the held order in POS.
                            </span>
                            <button
                              type="button"
                              onClick={onOpenPosWithCart}
                              className="px-2.5 py-1 text-[11px] font-medium bg-emerald-700 text-white rounded hover:bg-emerald-800 whitespace-nowrap cursor-pointer"
                            >
                              Open POS
                            </button>
                          </div>
                        )}
                    </div>
                  </div>
                </div>
              );
            })
          )}
        </div>
      )}

      {/* Policy Rules Editor */}
      {tab === 'policy' && (
        <form onSubmit={handleSavePolicy} className="space-y-4">
          <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-5">
            <div className="flex flex-wrap items-center justify-between gap-3 pb-4 border-b border-slate-100">
              <div>
                <h3 className="text-sm font-semibold text-slate-900">
                  Approval Thresholds & Separation of Duties Policy
                </h3>
                <p className="text-xs text-slate-500 mt-0.5">
                  Configure tenant defaults or branch-specific overrides. Changes are logged immutably.
                </p>
              </div>
              <div className="flex items-center gap-2">
                <select
                  value={selectedBranchId}
                  onChange={(e) => setSelectedBranchId(e.target.value)}
                  className="px-3 py-1.5 text-xs bg-slate-50 border border-slate-200 rounded-lg"
                >
                  <option value="__default__">Tenant Default (All Branches)</option>
                  {warehouses.map((w) => (
                    <option key={w.id} value={w.id}>
                      Branch: {w.name}
                      {policyDraft.branchOverrides?.[w.id] ? ' (Custom)' : ''}
                    </option>
                  ))}
                </select>
                {branchHasOverride && isOwnerOrAdmin && !readOnly && (
                  <button
                    type="button"
                    onClick={clearBranchOverride}
                    className="px-2.5 py-1.5 text-xs text-slate-600 border border-slate-200 hover:bg-slate-50 rounded-lg cursor-pointer"
                  >
                    Reset to Default
                  </button>
                )}
              </div>
            </div>

            <label className="flex items-center gap-2.5 text-xs font-medium text-slate-900 cursor-pointer">
              <input
                type="checkbox"
                checked={activeConfig.enabled}
                disabled={!isOwnerOrAdmin || readOnly}
                onChange={(e) => updatePolicyField('enabled', e.target.checked)}
              />
              <span>Enable Maker-Checker Approval Workflow</span>
            </label>

            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4 text-xs">
              <div>
                <label className="block text-slate-600 mb-1">
                  Auto-Approve Discount Up To (%)
                </label>
                <input
                  type="number"
                  min={0}
                  max={100}
                  step="0.5"
                  disabled={!isOwnerOrAdmin || readOnly}
                  value={activeConfig.discountAutoApprovePct}
                  onChange={(e) =>
                    updatePolicyField('discountAutoApprovePct', Number(e.target.value) || 0)
                  }
                  className="w-full px-3 py-2 font-mono bg-slate-50 border border-slate-200 rounded-lg"
                />
                <span className="text-[10px] text-slate-400">
                  &le; {activeConfig.discountAutoApprovePct}% auto-allowed; above requires approval
                </span>
              </div>
              <div>
                <label className="block text-slate-600 mb-1">
                  Stock Adjust Qty Threshold (units)
                </label>
                <input
                  type="number"
                  min={0}
                  disabled={!isOwnerOrAdmin || readOnly}
                  value={activeConfig.stockAdjustQtyThreshold}
                  onChange={(e) =>
                    updatePolicyField('stockAdjustQtyThreshold', Math.max(0, Number(e.target.value) || 0))
                  }
                  className="w-full px-3 py-2 font-mono bg-slate-50 border border-slate-200 rounded-lg"
                />
                <span className="text-[10px] text-slate-400">
                  0 = every manual adjustment requires approval
                </span>
              </div>
              <div>
                <label className="block text-slate-600 mb-1">
                  Stock Adjust Value Threshold ({store.currency})
                </label>
                <input
                  type="number"
                  min={0}
                  disabled={!isOwnerOrAdmin || readOnly}
                  value={activeConfig.stockAdjustValueThreshold}
                  onChange={(e) =>
                    updatePolicyField('stockAdjustValueThreshold', Math.max(0, Number(e.target.value) || 0))
                  }
                  className="w-full px-3 py-2 font-mono bg-slate-50 border border-slate-200 rounded-lg"
                />
              </div>
              <div>
                <label className="block text-slate-600 mb-1">
                  Wholesale MOQ Minimum Qty
                </label>
                <input
                  type="number"
                  min={1}
                  disabled={!isOwnerOrAdmin || readOnly}
                  value={activeConfig.wholesaleMoqMinQty}
                  onChange={(e) =>
                    updatePolicyField('wholesaleMoqMinQty', Math.max(1, Number(e.target.value) || 1))
                  }
                  className="w-full px-3 py-2 font-mono bg-slate-50 border border-slate-200 rounded-lg"
                />
              </div>
              <div>
                <label className="block text-slate-600 mb-1">
                  Supplier Payment Threshold ({store.currency})
                </label>
                <input
                  type="number"
                  min={0}
                  disabled={!isOwnerOrAdmin || readOnly}
                  value={activeConfig.supplierPaymentApprovalThreshold ?? 200000}
                  onChange={(e) =>
                    updatePolicyField(
                      'supplierPaymentApprovalThreshold',
                      Math.max(0, Number(e.target.value) || 0),
                    )
                  }
                  className="w-full px-3 py-2 font-mono bg-slate-50 border border-slate-200 rounded-lg"
                />
                <span className="text-[10px] text-slate-400">
                  0 = every supplier payment requires approval
                </span>
              </div>
              <div>
                <label className="block text-slate-600 mb-1">
                  Request Expiry (Hours)
                </label>
                <input
                  type="number"
                  min={1}
                  max={168}
                  disabled={!isOwnerOrAdmin || readOnly}
                  value={activeConfig.requestTtlHours}
                  onChange={(e) =>
                    updatePolicyField('requestTtlHours', Math.max(1, Math.min(168, Number(e.target.value) || 24)))
                  }
                  className="w-full px-3 py-2 font-mono bg-slate-50 border border-slate-200 rounded-lg"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-3 pt-2 text-xs">
              <label className="flex items-start gap-2.5 p-3 border border-slate-200 rounded-lg cursor-pointer">
                <input
                  type="checkbox"
                  checked={activeConfig.voidAlwaysRequiresApproval}
                  disabled={!isOwnerOrAdmin || readOnly}
                  onChange={(e) => updatePolicyField('voidAlwaysRequiresApproval', e.target.checked)}
                  className="mt-0.5"
                />
                <span>
                  <span className="font-semibold text-slate-900 block">Receipt Void</span>
                  <span className="text-[11px] text-slate-500">Always require Checker approval</span>
                </span>
              </label>
              <label className="flex items-start gap-2.5 p-3 border border-slate-200 rounded-lg cursor-pointer">
                <input
                  type="checkbox"
                  checked={activeConfig.belowCostAlwaysRequiresApproval}
                  disabled={!isOwnerOrAdmin || readOnly}
                  onChange={(e) =>
                    updatePolicyField('belowCostAlwaysRequiresApproval', e.target.checked)
                  }
                  className="mt-0.5"
                />
                <span>
                  <span className="font-semibold text-slate-900 block">Below-Cost Override</span>
                  <span className="text-[11px] text-slate-500">Always require Checker approval</span>
                </span>
              </label>
              <label className="flex items-start gap-2.5 p-3 border border-slate-200 rounded-lg cursor-pointer">
                <input
                  type="checkbox"
                  checked={activeConfig.wholesaleOverrideRequiresApproval}
                  disabled={!isOwnerOrAdmin || readOnly}
                  onChange={(e) =>
                    updatePolicyField('wholesaleOverrideRequiresApproval', e.target.checked)
                  }
                  className="mt-0.5"
                />
                <span>
                  <span className="font-semibold text-slate-900 block">Wholesale / MOQ Mismatch</span>
                  <span className="text-[11px] text-slate-500">
                    Require approval when walk-in buys wholesale below MOQ
                  </span>
                </span>
              </label>
              <label className="flex items-start gap-2.5 p-3 border border-slate-200 rounded-lg cursor-pointer">
                <input
                  type="checkbox"
                  checked={activeConfig.batchImportRequiresApproval !== false}
                  disabled={!isOwnerOrAdmin || readOnly}
                  onChange={(e) =>
                    updatePolicyField('batchImportRequiresApproval', e.target.checked)
                  }
                  className="mt-0.5"
                />
                <span>
                  <span className="font-semibold text-slate-900 block">Batch Import (CSV/Excel)</span>
                  <span className="text-[11px] text-slate-500">
                    Require Checker approval before importing products, customers, or suppliers
                  </span>
                </span>
              </label>
              <label className="flex items-start gap-2.5 p-3 border border-slate-200 rounded-lg cursor-pointer">
                <input
                  type="checkbox"
                  checked={activeConfig.purchaseReceiveRequiresApproval !== false}
                  disabled={!isOwnerOrAdmin || readOnly}
                  onChange={(e) =>
                    updatePolicyField('purchaseReceiveRequiresApproval', e.target.checked)
                  }
                  className="mt-0.5"
                />
                <span>
                  <span className="font-semibold text-slate-900 block">Receive into Stock (PO / GRN)</span>
                  <span className="text-[11px] text-slate-500">
                    Require Checker approval before creating GRN, FIFO/FEFO lots, AP, or drawer Pay Out
                  </span>
                </span>
              </label>
            </div>

            {isOwnerOrAdmin && !readOnly ? (
              <div className="flex items-center justify-between pt-3 border-t border-slate-100">
                <button
                  type="button"
                  onClick={() => setPolicyDraft({ ...DEFAULT_APPROVAL_POLICY, branchOverrides: {} })}
                  className="text-xs text-slate-500 hover:text-slate-900 cursor-pointer"
                >
                  Restore Recommended Defaults
                </button>
                <button
                  type="submit"
                  disabled={savingPolicy}
                  className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 disabled:opacity-50 rounded-lg cursor-pointer"
                >
                  <Save className="w-3.5 h-3.5" />
                  <span>{savingPolicy ? 'Saving...' : 'Save Policy Rules'}</span>
                </button>
              </div>
            ) : (
              <div className="text-[11px] text-slate-500 pt-2 border-t border-slate-100">
                Only the Store Owner or Admin can edit approval threshold rules.
              </div>
            )}
          </div>

          {/* Offline-First & Concurrency Note */}
          <div className="bg-slate-50 border border-slate-200 rounded-xl p-4 flex items-start gap-2.5 text-xs text-slate-600">
            <Info className="w-4 h-4 text-teal-700 shrink-0 mt-0.5" />
            <div className="space-y-1">
              <div className="font-semibold text-slate-800">
                Offline-First, Concurrency & SQL Sync Notes
              </div>
              <p className="text-[11px] leading-relaxed">
                Every request carries a unique <code className="font-mono">idempotencyKey</code>,
                original value snapshot, and terminal-state lock enforced in Firestore Security Rules
                and <code className="font-mono">runTransaction</code>. Offline devices may queue
                submissions, but approving & executing a mutation always runs atomically against
                live state to block double-approval, replay attacks, and stale-stock/receipt
                overwrites. On a SQLite + PostgreSQL stack, the same table uses UUIDv7 primary keys,{' '}
                <code className="font-mono">UNIQUE(idempotency_key)</code>,{' '}
                <code className="font-mono">CHECK(checker_user_id &lt;&gt; maker_user_id)</code>,
                and <code className="font-mono">SELECT ... FOR UPDATE</code> on approve.
              </p>
            </div>
          </div>
        </form>
      )}
      {editingRequest && (
        <EditApprovalRequestModal
          store={store}
          request={editingRequest}
          actor={currentActor}
          onSaved={({ status, revision }) => {
            setEditingRequest(null);
            setFeedback({
              type: 'ok',
              msg:
                status === 'PENDING'
                  ? `Request updated & resubmitted to Checker queue (Rev #${revision}).`
                  : `Draft modification saved (MODIFIED · Rev #${revision}). Checker approval is paused until you resubmit.`,
            });
          }}
          onClose={() => setEditingRequest(null)}
        />
      )}
    </div>
  );
}
