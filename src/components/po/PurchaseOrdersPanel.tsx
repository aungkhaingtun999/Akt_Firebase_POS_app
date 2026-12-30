import { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ClipboardCheck,
  Edit3,
  FileSpreadsheet,
  PackageCheck,
  Plus,
  Printer,
  RotateCcw,
  Send,
  ShieldAlert,
  X,
  XCircle,
} from 'lucide-react';
import { formatMoney } from '../../lib/format';
import { useReadOnly } from '../../lib/readOnly';
import {
  PO_STATUS_LABELS,
  evaluatePoSoD,
  isPoTerminalStatus,
  type PoStatus,
  type PurchaseOrder,
} from '../../lib/purchaseOrder';
import {
  cancelPo,
  decidePoApproval,
  returnPoToDraft,
  submitPoForApproval,
  subscribePurchaseOrders,
} from '../../services/purchaseOrderService';
import type {
  ApprovalActor,
  Product,
  Shift,
  StoreSettings,
  Supplier,
  Warehouse,
} from '../../types/erp';
import { PoDraftModal } from './PoDraftModal';
import { PoImportModal } from './PoImportModal';
import { PoPrintModal, type PoPrintSheet } from './PoPrintModal';
import { PoReceiveVarianceModal } from './PoReceiveVarianceModal';

interface PurchaseOrdersPanelProps {
  store: StoreSettings;
  suppliers: Supplier[];
  warehouses: Warehouse[];
  products: Product[];
  shifts: Shift[];
  actor: ApprovalActor;
}

const STATUS_BADGE_CLASSES: Record<PoStatus, string> = {
  draft: 'bg-slate-100 text-slate-700',
  pending_checker: 'bg-amber-100 text-amber-800',
  approved: 'bg-sky-100 text-sky-800',
  rejected: 'bg-rose-100 text-rose-800',
  pending_receive_check: 'bg-indigo-100 text-indigo-800',
  partially_received: 'bg-cyan-100 text-cyan-800',
  completed: 'bg-emerald-100 text-emerald-800',
  completed_variance: 'bg-orange-100 text-orange-800',
  cancelled: 'bg-slate-200 text-slate-500 line-through',
};

const FILTER_OPTIONS: { id: 'all' | PoStatus; label: string }[] = [
  { id: 'all', label: 'All POs' },
  { id: 'draft', label: 'Draft' },
  { id: 'pending_checker', label: 'Pending Checker' },
  { id: 'approved', label: 'Approved' },
  { id: 'pending_receive_check', label: 'Pending Receive' },
  { id: 'partially_received', label: 'Partial' },
  { id: 'completed', label: 'Completed' },
  { id: 'completed_variance', label: 'Variance' },
  { id: 'rejected', label: 'Rejected' },
  { id: 'cancelled', label: 'Cancelled' },
];

export function PurchaseOrdersPanel({
  store,
  suppliers,
  warehouses,
  products,
  shifts,
  actor,
}: PurchaseOrdersPanelProps) {
  const readOnly = useReadOnly();
  const [orders, setOrders] = useState<PurchaseOrder[]>([]);
  const [loading, setLoading] = useState(true);
  const [statusFilter, setStatusFilter] = useState<'all' | PoStatus>('all');
  const [search, setSearch] = useState('');
  const [notice, setNotice] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  // Modals
  const [showDraftModal, setShowDraftModal] = useState(false);
  const [editingPo, setEditingPo] = useState<PurchaseOrder | null>(null);
  const [showImportModal, setShowImportModal] = useState(false);
  const [receiveModal, setReceiveModal] = useState<{
    po: PurchaseOrder;
    mode: 'stage_receive' | 'post_receipt';
  } | null>(null);
  const [printModal, setPrintModal] = useState<{
    po: PurchaseOrder;
    sheet: PoPrintSheet;
  } | null>(null);
  const [decisionModal, setDecisionModal] = useState<{
    po: PurchaseOrder;
    decision: 'approve' | 'reject';
  } | null>(null);
  const [decisionComment, setDecisionComment] = useState('');
  const [adminOverride, setAdminOverride] = useState(false);
  const [overrideReason, setOverrideReason] = useState('');
  const [cancelModalPo, setCancelModalPo] = useState<PurchaseOrder | null>(null);
  const [cancelReason, setCancelReason] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);

  useEffect(() => {
    setLoading(true);
    const unsub = subscribePurchaseOrders(
      store.id,
      (list) => {
        setOrders(list);
        setLoading(false);
      },
      (err) => {
        setNotice({ type: 'err', text: err.message });
        setLoading(false);
      },
    );
    return () => unsub();
  }, [store.id]);

  const counts = useMemo(() => {
    const map: Record<string, number> = { all: orders.length };
    let openValue = 0;
    let pendingCheckCount = 0;
    let varianceCount = 0;
    for (const o of orders) {
      map[o.status] = (map[o.status] || 0) + 1;
      if (!isPoTerminalStatus(o.status)) openValue += o.orderedTotal || 0;
      if (o.status === 'pending_checker' || o.status === 'pending_receive_check') {
        pendingCheckCount += 1;
      }
      if (o.status === 'completed_variance' || o.hasVariance) varianceCount += 1;
    }
    return { map, openValue, pendingCheckCount, varianceCount };
  }, [orders]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return orders.filter((o) => {
      if (statusFilter !== 'all' && o.status !== statusFilter) return false;
      if (!q) return true;
      return (
        o.poNumber.toLowerCase().includes(q) ||
        (o.grnNumber || '').toLowerCase().includes(q) ||
        o.supplierName.toLowerCase().includes(q) ||
        o.makerName.toLowerCase().includes(q)
      );
    });
  }, [orders, statusFilter, search]);

  const showMsg = (type: 'ok' | 'err', text: string) => {
    setNotice({ type, text });
  };

  const handleSubmitCheck = async (po: PurchaseOrder) => {
    setBusyId(po.id);
    try {
      await submitPoForApproval({ storeId: store.id, poId: po.id, actor });
      showMsg('ok', `PO ${po.poNumber} submitted for Checker approval (zero stock modified).`);
    } catch (err) {
      showMsg('err', err instanceof Error ? err.message : 'Failed to submit PO.');
    } finally {
      setBusyId(null);
    }
  };

  const handleReturnDraft = async (po: PurchaseOrder) => {
    setBusyId(po.id);
    try {
      await returnPoToDraft({ storeId: store.id, poId: po.id, actor });
      showMsg('ok', `PO ${po.poNumber} returned to Draft for maker revision.`);
    } catch (err) {
      showMsg('err', err instanceof Error ? err.message : 'Failed to return PO to draft.');
    } finally {
      setBusyId(null);
    }
  };

  const handleConfirmDecision = async () => {
    if (!decisionModal) return;
    setBusyId(decisionModal.po.id);
    try {
      const res = await decidePoApproval({
        storeId: store.id,
        poId: decisionModal.po.id,
        decision: decisionModal.decision,
        checker: actor,
        comment: decisionComment,
        adminOverride,
        overrideReason,
      });
      showMsg(
        'ok',
        `PO ${decisionModal.po.poNumber} ${
          decisionModal.decision === 'approve' ? 'approved' : 'rejected'
        }${res.isOverride ? ' [Audited Admin Override]' : ''} — zero stock modified.`,
      );
      setDecisionModal(null);
      setDecisionComment('');
      setAdminOverride(false);
      setOverrideReason('');
    } catch (err) {
      showMsg('err', err instanceof Error ? err.message : 'Decision failed.');
    } finally {
      setBusyId(null);
    }
  };

  const handleConfirmCancel = async () => {
    if (!cancelModalPo) return;
    setBusyId(cancelModalPo.id);
    try {
      await cancelPo({
        storeId: store.id,
        poId: cancelModalPo.id,
        reason: cancelReason,
        actor,
      });
      showMsg('ok', `PO ${cancelModalPo.poNumber} cancelled and locked.`);
      setCancelModalPo(null);
      setCancelReason('');
    } catch (err) {
      showMsg('err', err instanceof Error ? err.message : 'Cancel failed.');
    } finally {
      setBusyId(null);
    }
  };

  const canOverrideRole = ['owner', 'admin'].includes((actor.role || '').toLowerCase());
  const decisionSod = decisionModal
    ? evaluatePoSoD({
        makerId: decisionModal.po.makerId,
        checkerId: actor.userId,
        checkerRole: actor.role,
        adminOverride,
        overrideReason,
        actionLabel: `${decisionModal.decision} this Purchase Order`,
      })
    : null;

  return (
    <div className="space-y-4">
      {/* KPI Strip */}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <div className="text-xs font-medium text-slate-500">Total Purchase Orders</div>
          <div className="mt-1 text-2xl font-bold text-slate-900">{orders.length}</div>
          <div className="mt-0.5 text-[11px] text-slate-400">No stock changed until GRN post</div>
        </div>
        <div className="rounded-xl border border-amber-200 bg-amber-50 p-4">
          <div className="text-xs font-medium text-amber-800">Awaiting Checker</div>
          <div className="mt-1 text-2xl font-bold text-amber-900">{counts.pendingCheckCount}</div>
          <div className="mt-0.5 text-[11px] text-amber-700">Order + Receive approvals</div>
        </div>
        <div className="rounded-xl border border-sky-200 bg-sky-50 p-4">
          <div className="text-xs font-medium text-sky-800">Open Pipeline Value</div>
          <div className="mt-1 text-xl font-bold text-sky-900">
            {formatMoney(counts.openValue, store.currency)}
          </div>
          <div className="mt-0.5 text-[11px] text-sky-700">Draft through Receive Check</div>
        </div>
        <div className="rounded-xl border border-orange-200 bg-orange-50 p-4">
          <div className="text-xs font-medium text-orange-800">Variance POs</div>
          <div className="mt-1 text-2xl font-bold text-orange-900">{counts.varianceCount}</div>
          <div className="mt-0.5 text-[11px] text-orange-700">Short, over, FOC, or extra</div>
        </div>
      </div>

      {/* Notice */}
      {notice && (
        <div
          className={`flex items-center justify-between gap-2 rounded-xl border px-4 py-3 text-sm ${
            notice.type === 'ok'
              ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
              : 'border-rose-200 bg-rose-50 text-rose-800'
          }`}
        >
          <span className="flex items-center gap-2">
            {notice.type === 'ok' ? (
              <CheckCircle2 className="h-4 w-4 shrink-0" />
            ) : (
              <AlertTriangle className="h-4 w-4 shrink-0" />
            )}
            {notice.text}
          </span>
          <button type="button" onClick={() => setNotice(null)} className="rounded p-1 hover:bg-black/5">
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {/* Action Bar */}
      <div className="flex flex-col gap-3 rounded-xl border border-slate-200 bg-white p-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex flex-wrap items-center gap-2">
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search PO #, GRN #, supplier, maker..."
            className="w-64 rounded-lg border border-slate-300 px-3 py-2 text-xs text-slate-900"
          />
          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value as 'all' | PoStatus)}
            className="rounded-lg border border-slate-300 bg-white px-2.5 py-2 text-xs font-medium text-slate-700"
          >
            {FILTER_OPTIONS.map((opt) => (
              <option key={opt.id} value={opt.id}>
                {opt.label} ({counts.map[opt.id] || 0})
              </option>
            ))}
          </select>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={readOnly || suppliers.length === 0}
            onClick={() => setShowImportModal(true)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-600 bg-emerald-50 px-3.5 py-2 text-xs font-semibold text-emerald-700 hover:bg-emerald-100 disabled:opacity-50"
          >
            <FileSpreadsheet className="h-4 w-4" />
            Bulk Import Excel/CSV
          </button>
          <button
            type="button"
            disabled={readOnly || suppliers.length === 0}
            onClick={() => {
              setEditingPo(null);
              setShowDraftModal(true);
            }}
            className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3.5 py-2 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
          >
            <Plus className="h-4 w-4" />
            New PO Draft
          </button>
        </div>
      </div>

      {/* PO Table */}
      <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white">
        <table className="w-full text-left text-xs">
          <thead className="border-b border-slate-200 bg-slate-50 text-[11px] font-semibold uppercase text-slate-500">
            <tr>
              <th className="px-4 py-3">PO / GRN</th>
              <th className="px-3 py-3">Supplier / Warehouse</th>
              <th className="px-3 py-3">Status & Policy</th>
              <th className="px-3 py-3">Maker / Checker</th>
              <th className="px-3 py-3 text-right">Ordered / Received</th>
              <th className="px-4 py-3 text-right">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {loading ? (
              <tr>
                <td colSpan={6} className="px-4 py-10 text-center text-slate-400">
                  Loading Purchase Orders...
                </td>
              </tr>
            ) : filtered.length === 0 ? (
              <tr>
                <td colSpan={6} className="px-4 py-10 text-center text-slate-500">
                  No Purchase Orders match your filter. Create a PO Draft or import an Excel/CSV sheet to get started.
                </td>
              </tr>
            ) : (
              filtered.map((po) => {
                const isBusy = busyId === po.id;
                const terminal = isPoTerminalStatus(po.status);
                return (
                  <tr key={po.id} className="hover:bg-slate-50/70">
                    <td className="px-4 py-3">
                      <div className="font-mono font-bold text-slate-900">{po.poNumber}</div>
                      {po.grnNumber && (
                        <div className="font-mono text-[11px] text-emerald-700">{po.grnNumber}</div>
                      )}
                      <div className="text-[11px] text-slate-400">
                        {po.items.length} line(s) · Rev {po.revision} ·{' '}
                        {po.sourceType === 'bulk_import' ? 'Import' : 'Manual'}
                      </div>
                    </td>
                    <td className="px-3 py-3">
                      <div className="font-semibold text-slate-900">{po.supplierName}</div>
                      <div className="text-[11px] text-slate-500">{po.warehouseName || po.warehouseId}</div>
                    </td>
                    <td className="px-3 py-3">
                      <div className="flex flex-wrap items-center gap-1">
                        <span
                          className={`inline-block rounded-md px-2 py-0.5 text-[11px] font-semibold ${STATUS_BADGE_CLASSES[po.status]}`}
                        >
                          {PO_STATUS_LABELS[po.status]}
                        </span>
                        {po.hasVariance && (
                          <span className="rounded bg-orange-100 px-1.5 py-0.5 text-[10px] font-bold text-orange-800">
                            VAR
                          </span>
                        )}
                        {(po.adminOverride || po.receiveAdminOverride) && (
                          <span className="rounded bg-amber-200 px-1.5 py-0.5 text-[10px] font-bold text-amber-900">
                            OVERRIDE
                          </span>
                        )}
                      </div>
                      <div className="mt-1 text-[10px] uppercase tracking-wide text-slate-400">
                        Cost: {po.costPolicy}
                      </div>
                    </td>
                    <td className="px-3 py-3 text-[11px]">
                      <div className="text-slate-700">
                        <span className="text-slate-400">M:</span> {po.makerName}
                      </div>
                      <div className="text-slate-700">
                        <span className="text-slate-400">C:</span> {po.checkerName || '—'}
                      </div>
                    </td>
                    <td className="px-3 py-3 text-right">
                      <div className="font-semibold text-slate-900">
                        {formatMoney(po.orderedTotal, store.currency)}
                      </div>
                      <div className="text-[11px] text-slate-500">
                        Rcv: {formatMoney(po.receivedTotal, store.currency)}
                      </div>
                    </td>
                    <td className="px-4 py-3">
                      <div className="flex flex-wrap items-center justify-end gap-1.5">
                        {/* Draft / Rejected */}
                        {(po.status === 'draft' || po.status === 'rejected') && !readOnly && (
                          <>
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => {
                                setEditingPo(po);
                                setShowDraftModal(true);
                              }}
                              className="inline-flex items-center gap-1 rounded-md border border-slate-300 bg-white px-2 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-50"
                              title="Edit PO Draft"
                            >
                              <Edit3 className="h-3 w-3" />
                              Edit
                            </button>
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => void handleSubmitCheck(po)}
                              className="inline-flex items-center gap-1 rounded-md bg-amber-600 px-2 py-1 text-[11px] font-semibold text-white hover:bg-amber-700"
                            >
                              <Send className="h-3 w-3" />
                              Submit
                            </button>
                          </>
                        )}

                        {/* Pending Checker */}
                        {po.status === 'pending_checker' && !readOnly && (
                          <>
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => {
                                setDecisionModal({ po, decision: 'approve' });
                                setAdminOverride(false);
                                setOverrideReason('');
                                setDecisionComment('');
                              }}
                              className="inline-flex items-center gap-1 rounded-md bg-emerald-600 px-2 py-1 text-[11px] font-semibold text-white hover:bg-emerald-700"
                            >
                              <ClipboardCheck className="h-3 w-3" />
                              Approve
                            </button>
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => {
                                setDecisionModal({ po, decision: 'reject' });
                                setAdminOverride(false);
                                setOverrideReason('');
                                setDecisionComment('');
                              }}
                              className="inline-flex items-center gap-1 rounded-md bg-rose-600 px-2 py-1 text-[11px] font-semibold text-white hover:bg-rose-700"
                            >
                              <XCircle className="h-3 w-3" />
                              Reject
                            </button>
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => void handleReturnDraft(po)}
                              className="inline-flex items-center gap-1 rounded-md border border-slate-300 bg-white px-2 py-1 text-[11px] font-semibold text-slate-600 hover:bg-slate-50"
                              title="Return to Draft for revision"
                            >
                              <RotateCcw className="h-3 w-3" />
                            </button>
                          </>
                        )}

                        {/* Approved / Partially Received -> Stage for Receive Check */}
                        {(po.status === 'approved' || po.status === 'partially_received') && !readOnly && (
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => setReceiveModal({ po, mode: 'stage_receive' })}
                            className="inline-flex items-center gap-1 rounded-md bg-indigo-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-indigo-700"
                          >
                            <PackageCheck className="h-3 w-3" />
                            Receive & Check
                          </button>
                        )}

                        {/* Pending Receive Check -> One-Click Post GRN */}
                        {po.status === 'pending_receive_check' && !readOnly && (
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => setReceiveModal({ po, mode: 'post_receipt' })}
                            className="inline-flex items-center gap-1 rounded-md bg-sky-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-sky-700"
                          >
                            <PackageCheck className="h-3 w-3" />
                            Post GRN
                          </button>
                        )}

                        {/* Cancel non-terminal */}
                        {!terminal && po.status !== 'partially_received' && !readOnly && (
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => {
                              setCancelModalPo(po);
                              setCancelReason('');
                            }}
                            className="rounded-md border border-rose-200 px-2 py-1 text-[11px] font-semibold text-rose-600 hover:bg-rose-50"
                            title="Cancel PO"
                          >
                            Cancel
                          </button>
                        )}

                        {/* Print menu button */}
                        <button
                          type="button"
                          onClick={() =>
                            setPrintModal({
                              po,
                              sheet:
                                po.status === 'completed' || po.status === 'completed_variance' || po.status === 'partially_received'
                                  ? 'grn'
                                  : 'po',
                            })
                          }
                          className="inline-flex items-center gap-1 rounded-md border border-slate-300 bg-white px-2 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-50"
                          title="Print PO / GRN / Variance / Audit"
                        >
                          <Printer className="h-3 w-3" />
                          Print
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      {/* Create / Edit Draft Modal */}
      {showDraftModal && (
        <PoDraftModal
          store={store}
          suppliers={suppliers}
          warehouses={warehouses}
          products={products}
          maker={actor}
          editingPo={editingPo}
          onClose={() => {
            setShowDraftModal(false);
            setEditingPo(null);
          }}
          onSaved={(msg) => {
            setShowDraftModal(false);
            setEditingPo(null);
            showMsg('ok', msg);
          }}
        />
      )}

      {/* Bulk Excel/CSV Import Modal */}
      {showImportModal && (
        <PoImportModal
          store={store}
          suppliers={suppliers}
          warehouses={warehouses}
          products={products}
          maker={actor}
          onClose={() => setShowImportModal(false)}
          onCreated={(poNumber) => {
            setShowImportModal(false);
            showMsg(
              'ok',
              `Imported Excel/CSV into PO Draft ${poNumber} with exact-match receipt defaults (zero stock modified).`,
            );
          }}
        />
      )}

      {/* Receive / Variance / Atomic GRN Modal */}
      {receiveModal && (
        <PoReceiveVarianceModal
          store={store}
          po={receiveModal.po}
          products={products}
          shifts={shifts}
          actor={actor}
          mode={receiveModal.mode}
          onClose={() => setReceiveModal(null)}
          onSuccess={(msg) => {
            setReceiveModal(null);
            showMsg('ok', msg);
          }}
        />
      )}

      {/* Print Preview Modal */}
      {printModal && (
        <PoPrintModal
          store={store}
          po={printModal.po}
          initialSheet={printModal.sheet}
          onClose={() => setPrintModal(null)}
        />
      )}

      {/* Approve / Reject Decision Modal with SoD & Audited Admin Override */}
      {decisionModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4 backdrop-blur-xs">
          <div className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-6 shadow-2xl space-y-4">
            <div className="flex items-start justify-between">
              <div>
                <h3 className="text-base font-bold text-slate-900">
                  {decisionModal.decision === 'approve' ? 'Approve' : 'Reject'} PO {decisionModal.po.poNumber}
                </h3>
                <p className="text-xs text-slate-500">
                  Maker: {decisionModal.po.makerName} · Ordered Total:{' '}
                  {formatMoney(decisionModal.po.orderedTotal, store.currency)}
                </p>
              </div>
              <button type="button" onClick={() => setDecisionModal(null)} className="text-slate-400 hover:text-slate-700">
                <X className="h-5 w-5" />
              </button>
            </div>

            {decisionModal.po.makerId === actor.userId && (
              <div className="rounded-xl border border-amber-300 bg-amber-50 p-3 text-xs space-y-2">
                <div className="flex items-start gap-2 text-amber-900 font-semibold">
                  <ShieldAlert className="h-4 w-4 shrink-0 text-amber-600 mt-0.5" />
                  <span>Separation of Duties: You are the Maker of this PO.</span>
                </div>
                {canOverrideRole ? (
                  <>
                    <label className="flex items-center gap-2 text-amber-900 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={adminOverride}
                        onChange={(e) => setAdminOverride(e.target.checked)}
                      />
                      <span>Invoke Audited Admin Override</span>
                    </label>
                    {adminOverride && (
                      <input
                        type="text"
                        value={overrideReason}
                        onChange={(e) => setOverrideReason(e.target.value)}
                        placeholder="Mandatory override reason (min 5 chars)..."
                        className="w-full rounded-lg border border-amber-400 bg-white px-3 py-1.5 text-xs"
                      />
                    )}
                  </>
                ) : (
                  <p className="text-amber-800">A different Checker must approve or reject this PO.</p>
                )}
              </div>
            )}

            <label className="block text-xs font-medium text-slate-600">
              Checker Comment (Optional)
              <input
                type="text"
                value={decisionComment}
                onChange={(e) => setDecisionComment(e.target.value)}
                placeholder="Approved per supplier quote..."
                className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
              />
            </label>

            <div className="text-[11px] text-slate-500">
              No-Stock-On-Create Guard: Approving a PO will <strong>not</strong> alter inventory until goods arrive and GRN is posted.
            </div>

            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setDecisionModal(null)}
                className="rounded-lg border border-slate-300 px-4 py-2 text-xs font-semibold text-slate-700"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={busyId === decisionModal.po.id || (decisionSod ? !decisionSod.allowed : false)}
                onClick={() => void handleConfirmDecision()}
                className={`rounded-lg px-4 py-2 text-xs font-semibold text-white disabled:opacity-50 ${
                  decisionModal.decision === 'approve' ? 'bg-emerald-600 hover:bg-emerald-700' : 'bg-rose-600 hover:bg-rose-700'
                }`}
              >
                Confirm {decisionModal.decision === 'approve' ? 'Approval' : 'Rejection'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Cancel PO Modal */}
      {cancelModalPo && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4 backdrop-blur-xs">
          <div className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-6 shadow-2xl space-y-4">
            <h3 className="text-base font-bold text-slate-900">Cancel PO {cancelModalPo.poNumber}</h3>
            <p className="text-xs text-slate-500">
              Cancelling permanently locks this PO against receipt posting and logs an immutable audit entry.
            </p>
            <input
              type="text"
              value={cancelReason}
              onChange={(e) => setCancelReason(e.target.value)}
              placeholder="Cancellation reason (min 3 characters)..."
              className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setCancelModalPo(null)}
                className="rounded-lg border border-slate-300 px-4 py-2 text-xs font-semibold text-slate-700"
              >
                Keep Open
              </button>
              <button
                type="button"
                disabled={cancelReason.trim().length < 3 || busyId === cancelModalPo.id}
                onClick={() => void handleConfirmCancel()}
                className="rounded-lg bg-rose-600 px-4 py-2 text-xs font-semibold text-white disabled:opacity-50"
              >
                Confirm Cancel
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
