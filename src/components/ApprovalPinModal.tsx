import { useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  KeyRound,
  Send,
  ShieldCheck,
  X,
} from 'lucide-react';
import { isSelfApproval, type DiffRow } from '../lib/approvalPolicy';
import {
  createApprovalRequest,
  getCheckerCandidates,
  verifyCheckerPin,
  type CheckerCandidate,
} from '../services/approvalService';
import type {
  ApprovalActionType,
  ApprovalActor,
  ApprovalEntityType,
  ApprovalRequest,
  StoreMember,
  StoreSettings,
} from '../types/erp';

export interface ApprovalPinModalProps {
  store: StoreSettings;
  members: StoreMember[];
  ownerEmail?: string | null;
  maker: ApprovalActor;
  branchId: string;
  actionType: ApprovalActionType;
  entityType: ApprovalEntityType;
  entityId: string;
  entityRef?: string;
  summary: string;
  payloadJson: string;
  reasons: string[];
  severity: 'warning' | 'critical';
  diffRows: DiffRow[];
  initialReason?: string;
  allowInlinePin?: boolean;
  allowQueue?: boolean;
  onApprovedByPin: (
    checker: ApprovalActor,
    reason: string,
    checkerNote: string,
  ) => Promise<void> | void;
  onSubmittedToQueue: (request: ApprovalRequest) => Promise<void> | void;
  onClose: () => void;
}

const ACTION_LABELS: Record<ApprovalActionType, string> = {
  VOID: 'Receipt Void / Cancel',
  DISCOUNT: 'Discount Override',
  STOCK_ADJUSTMENT: 'Stock Adjustment',
  PRICE_OVERRIDE: 'Price Override',
  SUPPLIER_PAYMENT: 'Supplier Payment',
  BATCH_IMPORT: 'Batch Import',
  PURCHASE_RECEIVE: 'Purchase Receive / GRN',
  BULK_RETAIL_PRICE: 'Bulk Retail Pricing',
};

export function ApprovalPinModal({
  store,
  members,
  ownerEmail,
  maker,
  branchId,
  actionType,
  entityType,
  entityId,
  entityRef,
  summary,
  payloadJson,
  reasons,
  severity,
  diffRows,
  initialReason = '',
  allowInlinePin = true,
  allowQueue = true,
  onApprovedByPin,
  onSubmittedToQueue,
  onClose,
}: ApprovalPinModalProps) {
  const candidates = useMemo(
    () => (allowInlinePin ? getCheckerCandidates(store, members, ownerEmail) : []),
    [allowInlinePin, store, members, ownerEmail],
  );
  const eligibleCandidates = useMemo(
    () => candidates.filter((c) => !isSelfApproval(maker.userId, c.userId)),
    [candidates, maker.userId],
  );

  const canUsePinTab = allowInlinePin && eligibleCandidates.length > 0;
  const [mode, setMode] = useState<'pin' | 'queue'>(
    canUsePinTab || !allowQueue ? 'pin' : 'queue',
  );
  const [selectedCandidateId, setSelectedCandidateId] = useState<string>(
    eligibleCandidates[0]?.id ?? candidates[0]?.id ?? '',
  );
  const [pin, setPin] = useState('');
  const [reason, setReason] = useState(initialReason);
  const [checkerNote, setCheckerNote] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [queuedReq, setQueuedReq] = useState<ApprovalRequest | null>(null);

  const selectedCandidate: CheckerCandidate | undefined = candidates.find(
    (c) => c.id === selectedCandidateId,
  );
  const selectedIsSelf = selectedCandidate
    ? isSelfApproval(maker.userId, selectedCandidate.userId)
    : false;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    const cleanReason = reason.trim();
    if (cleanReason.length < 5) {
      setError('Please enter a mandatory reason (at least 5 characters).');
      return;
    }

    setSubmitting(true);
    try {
      if (mode === 'pin') {
        if (!selectedCandidate) {
          setError('No authorized Checker with PIN is selected.');
          return;
        }
        if (selectedIsSelf) {
          setError(
            'Separation of Duties: Maker cannot approve their own request. Pick another Manager/Owner or submit to the Approval Queue.',
          );
          return;
        }
        const checker = await verifyCheckerPin({
          store,
          candidate: selectedCandidate,
          pin,
          makerUserId: maker.userId,
        });
        await onApprovedByPin(checker, cleanReason, checkerNote.trim());
        return;
      }

      const req = await createApprovalRequest({
        store,
        branchId,
        actionType,
        entityType,
        entityId,
        entityRef,
        summary,
        payloadJson,
        reason: cleanReason,
        maker,
      });
      setQueuedReq(req);
      await onSubmittedToQueue(req);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Approval request failed.');
    } finally {
      setSubmitting(false);
    }
  };

  if (queuedReq) {
    return (
      <div className="fixed inset-0 z-[70] flex items-center justify-center bg-slate-900/60 p-4">
        <div className="bg-white border border-slate-200 rounded-xl w-full max-w-md overflow-hidden shadow-xl">
          <div className="p-6 text-center space-y-3">
            <div className="w-12 h-12 rounded-full bg-amber-50 border border-amber-200 text-amber-700 flex items-center justify-center mx-auto">
              <CheckCircle2 className="w-6 h-6" />
            </div>
            <h3 className="text-base font-semibold text-slate-900">
              Pending Approval Submitted
            </h3>
            <p className="text-xs text-slate-600 leading-relaxed">
              Your <span className="font-semibold">{ACTION_LABELS[actionType]}</span> request has
              been added to the Maker-Checker Approval Queue for review by a different Manager,
              Admin, or Owner.
            </p>
            <div className="bg-slate-50 border border-slate-200 rounded-lg p-3 text-left text-[11px] space-y-1 font-mono text-slate-600">
              <div>
                Ref: <span className="text-slate-900 font-semibold">{queuedReq.entityRef || queuedReq.id.slice(0, 10)}</span>
              </div>
              <div>
                Status: <span className="text-amber-700 font-semibold">PENDING</span>
              </div>
              <div>
                Maker: <span className="text-slate-900">{maker.name} ({maker.role})</span>
              </div>
            </div>
            <button
              type="button"
              onClick={onClose}
              className="w-full py-2.5 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-lg cursor-pointer"
            >
              Done
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="fixed inset-0 z-[70] flex items-center justify-center bg-slate-900/60 p-4">
      <form
        onSubmit={handleSubmit}
        className="bg-white border border-slate-200 rounded-xl w-full max-w-lg max-h-[92vh] flex flex-col overflow-hidden shadow-xl"
      >
        {/* Header */}
        <div
          className={`px-5 py-4 border-b flex items-start justify-between gap-3 ${
            severity === 'critical'
              ? 'bg-red-50 border-red-200'
              : 'bg-amber-50 border-amber-200'
          }`}
        >
          <div className="flex items-start gap-2.5 min-w-0">
            <div
              className={`w-8 h-8 rounded-lg flex items-center justify-center shrink-0 ${
                severity === 'critical'
                  ? 'bg-red-100 text-red-700'
                  : 'bg-amber-100 text-amber-800'
              }`}
            >
              <ShieldCheck className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <h3 className="text-sm font-semibold text-slate-900">
                Maker-Checker Approval Required
              </h3>
              <p className="text-[11px] text-slate-600 mt-0.5 truncate">
                {ACTION_LABELS[actionType]} · {summary}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1 text-slate-500 hover:text-slate-900 cursor-pointer shrink-0"
            aria-label="Close approval dialog"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <div className="p-5 overflow-y-auto space-y-4 text-xs">
          {/* Policy Trigger Reasons */}
          {reasons.length > 0 && (
            <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg space-y-1">
              <div className="flex items-center gap-1.5 font-semibold text-slate-800 text-[11px]">
                <AlertTriangle className="w-3.5 h-3.5 text-amber-600 shrink-0" />
                <span>Why approval is required</span>
              </div>
              <ul className="list-disc list-inside text-[11px] text-slate-600 space-y-0.5">
                {reasons.map((r, i) => (
                  <li key={i}>{r}</li>
                ))}
              </ul>
            </div>
          )}

          {/* Before / After Diff Preview */}
          {diffRows.length > 0 && (
            <div className="border border-slate-200 rounded-lg overflow-hidden">
              <div className="px-3 py-1.5 bg-slate-50 border-b border-slate-200 text-[11px] font-semibold text-slate-700">
                Before / After Impact
              </div>
              <div className="divide-y divide-slate-100">
                {diffRows.map((row, idx) => (
                  <div key={idx} className="px-3 py-2 grid grid-cols-12 gap-2 items-center text-[11px]">
                    <span className="col-span-4 text-slate-600 font-medium truncate">
                      {row.label}
                    </span>
                    <span className="col-span-4 font-mono text-slate-500 truncate text-right">
                      {row.before}
                    </span>
                    <span
                      className={`col-span-4 font-mono font-semibold truncate text-right ${
                        row.highlight === 'danger'
                          ? 'text-red-700'
                          : row.highlight === 'warning'
                            ? 'text-amber-700'
                            : 'text-slate-900'
                      }`}
                    >
                      → {row.after}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Mode Tabs */}
          <div className="grid grid-cols-2 gap-1 p-1 bg-slate-100 rounded-lg">
            <button
              type="button"
              onClick={() => {
                setError(null);
                setMode('pin');
              }}
              className={`inline-flex items-center justify-center gap-1.5 py-2 text-xs font-medium rounded-md transition-colors cursor-pointer ${
                mode === 'pin'
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <KeyRound className="w-3.5 h-3.5" />
              <span>Manager PIN Override</span>
            </button>
            <button
              type="button"
              disabled={!allowQueue}
              onClick={() => {
                if (!allowQueue) return;
                setError(null);
                setMode('queue');
              }}
              className={`inline-flex items-center justify-center gap-1.5 py-2 text-xs font-medium rounded-md transition-colors disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer ${
                mode === 'queue'
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <Clock className="w-3.5 h-3.5" />
              <span>{allowQueue ? 'Submit to Queue' : 'Queue (File > 60 KB)'}</span>
            </button>
          </div>
          {!allowQueue && (
            <div className="p-2.5 bg-amber-50 border border-amber-200 rounded-lg text-[11px] text-amber-800">
              This batch file exceeds the 60 KB queue payload limit. Ask an authorized Manager, Admin, or Owner to approve via <strong>Manager PIN Override</strong> for immediate audited execution.
            </div>
          )}

          {mode === 'pin' && (
            <div className="space-y-3 p-3.5 border border-slate-200 rounded-lg bg-slate-50/60">
              {eligibleCandidates.length === 0 ? (
                <div className="text-[11px] text-amber-800 bg-amber-50 border border-amber-200 rounded-lg p-2.5">
                  No other authorized Checker with a configured PIN is available on this device
                  (Separation of Duties blocks self-approval). Switch to{' '}
                  <button
                    type="button"
                    onClick={() => setMode('queue')}
                    className="font-semibold underline cursor-pointer"
                  >
                    Submit to Queue
                  </button>{' '}
                  so a Manager or Owner can approve from their device.
                </div>
              ) : (
                <>
                  <div>
                    <label className="block text-[11px] font-medium text-slate-700 mb-1">
                      Authorized Checker (must differ from Maker: {maker.name})
                    </label>
                    <select
                      value={selectedCandidateId}
                      onChange={(e) => {
                        setSelectedCandidateId(e.target.value);
                        setError(null);
                      }}
                      className="w-full px-3 py-2 text-xs bg-white border border-slate-200 rounded-lg"
                    >
                      {candidates.map((c) => {
                        const isSelf = isSelfApproval(maker.userId, c.userId);
                        return (
                          <option key={c.id} value={c.id} disabled={isSelf}>
                            {c.name} ({c.role.toUpperCase()}){isSelf ? ' — Maker (Cannot self-approve)' : ''}
                          </option>
                        );
                      })}
                    </select>
                  </div>
                  <div>
                    <label className="block text-[11px] font-medium text-slate-700 mb-1">
                      Checker PIN (salted verification)
                    </label>
                    <input
                      type="password"
                      inputMode="numeric"
                      autoComplete="off"
                      value={pin}
                      onChange={(e) => setPin(e.target.value)}
                      placeholder="Enter authorized Checker PIN"
                      className="w-full px-3 py-2 text-xs font-mono bg-white border border-slate-200 rounded-lg"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-medium text-slate-700 mb-1">
                      Checker Note (optional)
                    </label>
                    <input
                      type="text"
                      value={checkerNote}
                      onChange={(e) => setCheckerNote(e.target.value)}
                      placeholder="Optional note recorded in immutable audit trail"
                      className="w-full px-3 py-2 text-xs bg-white border border-slate-200 rounded-lg"
                    />
                  </div>
                </>
              )}
            </div>
          )}

          {mode === 'queue' && (
            <div className="p-3 bg-teal-50/70 border border-teal-200 rounded-lg text-[11px] text-teal-900">
              This request will be saved as <strong>PENDING</strong> and routed to the{' '}
              <strong>Approvals</strong> queue. Once a different Manager, Admin, or Owner approves
              it, the change executes atomically with stale-state protection.
            </div>
          )}

          {/* Mandatory Reason */}
          <div>
            <label className="block text-[11px] font-medium text-slate-700 mb-1">
              Reason (mandatory, min 5 characters) *
            </label>
            <textarea
              rows={2}
              required
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="Explain why this high-risk action is needed..."
              className="w-full px-3 py-2 text-xs bg-white border border-slate-200 rounded-lg focus:outline-none focus:border-teal-700"
            />
          </div>

          {error && (
            <div className="p-2.5 text-[11px] text-red-700 bg-red-50 border border-red-200 rounded-lg">
              {error}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-5 py-3.5 border-t border-slate-200 bg-slate-50/70 flex items-center justify-between gap-2">
          <div className="text-[10px] text-slate-500">
            Maker: <span className="font-medium text-slate-700">{maker.name}</span> ({maker.role})
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="px-3.5 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={submitting || (mode === 'pin' && (eligibleCandidates.length === 0 || !pin.trim()))}
              className={`inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white rounded-lg disabled:opacity-50 cursor-pointer ${
                mode === 'pin'
                  ? severity === 'critical'
                    ? 'bg-red-600 hover:bg-red-700'
                    : 'bg-amber-600 hover:bg-amber-700'
                  : 'bg-teal-700 hover:bg-teal-800'
              }`}
            >
              {mode === 'pin' ? (
                <>
                  <KeyRound className="w-3.5 h-3.5" />
                  <span>{submitting ? 'Verifying...' : 'Verify PIN & Approve'}</span>
                </>
              ) : (
                <>
                  <Send className="w-3.5 h-3.5" />
                  <span>{submitting ? 'Submitting...' : 'Submit for Approval'}</span>
                </>
              )}
            </button>
          </div>
        </div>
      </form>
    </div>
  );
}
