import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  Ban,
  CheckCircle2,
  Clock,
  CloudOff,
  PackageCheck,
  RotateCcw,
  ShieldAlert,
  X,
} from 'lucide-react';
import { formatMoney } from '../lib/format';
import { resolveSyncConflict } from '../services/erpService';
import type {
  CurrencyCode,
  FifoLot,
  Product,
  StockMethod,
  SyncConflict,
  SyncConflictResolution,
  Warehouse,
} from '../types/erp';

interface SyncConflictsPanelProps {
  storeId: string;
  conflicts: SyncConflict[];
  currency: CurrencyCode;
  canResolve: boolean;
  actorEmail?: string;
  warehouses: Warehouse[];
  products: Product[];
  fifoLots: FifoLot[];
  stockMethod: StockMethod;
  onNotice?: (message: string, tone?: 'info' | 'error' | 'success') => void;
}

const REASON_LABELS: Record<string, string> = {
  OVERSELL_STOCK: 'Insufficient Stock',
  EXPIRED_OR_SHORT_LOT: 'Expired / Short Lot',
  MISSING_ENTITY: 'Missing Item / Warehouse',
  IDEMPOTENCY_CONFLICT: 'Duplicate Key Conflict',
  VALIDATION_FAILED: 'Validation Failed',
  DATA_INTEGRITY: 'Stock Integrity',
};

const RESOLUTION_LABELS: Record<SyncConflictResolution, { label: string; className: string }> = {
  void: {
    label: 'Voided',
    className: 'bg-slate-100 text-slate-700 border-slate-200',
  },
  fulfill_from_stock: {
    label: 'Fulfilled from Stock',
    className: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  },
  partial_refund: {
    label: 'Partial Refund',
    className: 'bg-amber-50 text-amber-800 border-amber-200',
  },
};

export const SyncConflictsPanel: React.FC<SyncConflictsPanelProps> = ({
  storeId,
  conflicts,
  currency,
  canResolve,
  actorEmail,
  warehouses,
  products,
  fifoLots,
  stockMethod,
  onNotice,
}) => {
  const [filter, setFilter] = useState<'open' | 'resolved' | 'all'>('open');
  const [activeConflict, setActiveConflict] = useState<SyncConflict | null>(null);
  const [activeAction, setActiveAction] = useState<SyncConflictResolution>('void');
  const [note, setNote] = useState('');
  const [refundAmount, setRefundAmount] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');

  const openCount = useMemo(
    () => conflicts.filter((c) => c.status === 'open').length,
    [conflicts],
  );
  const resolvedCount = useMemo(
    () => conflicts.filter((c) => c.status === 'resolved').length,
    [conflicts],
  );

  const visibleConflicts = useMemo(() => {
    if (filter === 'all') return conflicts;
    return conflicts.filter((c) => c.status === filter);
  }, [conflicts, filter]);

  const openModal = (conflict: SyncConflict, action: SyncConflictResolution) => {
    setActiveConflict(conflict);
    setActiveAction(action);
    setNote('');
    setRefundAmount(
      action === 'partial_refund' ? String(Math.max(1, Math.round(conflict.total / 2))) : '',
    );
    setErrorMsg('');
  };

  const closeModal = () => {
    if (submitting) return;
    setActiveConflict(null);
    setErrorMsg('');
  };

  const handleConfirm = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeConflict) return;
    setErrorMsg('');
    if (note.trim().length < 3) {
      setErrorMsg('Please enter a reason note (at least 3 characters) for the audit log.');
      return;
    }

    let parsedRefund: number | undefined;
    if (activeAction === 'partial_refund') {
      parsedRefund = Math.round(Number(refundAmount));
      if (!Number.isFinite(parsedRefund) || parsedRefund <= 0 || parsedRefund > activeConflict.total) {
        setErrorMsg(`Enter a refund amount between 1 and ${formatMoney(activeConflict.total, currency)}.`);
        return;
      }
    }

    setSubmitting(true);
    try {
      const result = await resolveSyncConflict({
        storeId,
        conflict: activeConflict,
        resolution: activeAction,
        note,
        refundAmount: parsedRefund,
        actorEmail,
        warehouses,
        products,
        fifoLots,
        stockMethod,
      });
      const label = RESOLUTION_LABELS[activeAction].label;
      onNotice?.(
        result.resolvedSaleId
          ? `${activeConflict.invoiceNo} resolved (${label}).`
          : `${activeConflict.invoiceNo} marked as ${label}.`,
        'success',
      );
      setActiveConflict(null);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to resolve conflict.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white px-4 py-3 shadow-xs">
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setFilter('open')}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition ${
              filter === 'open'
                ? 'bg-amber-600 text-white'
                : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
            }`}
          >
            Open
            <span className="rounded-md bg-black/15 px-1.5 py-0.5 text-[11px] font-bold">
              {openCount}
            </span>
          </button>
          <button
            type="button"
            onClick={() => setFilter('resolved')}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition ${
              filter === 'resolved'
                ? 'bg-slate-900 text-white'
                : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
            }`}
          >
            Resolved ({resolvedCount})
          </button>
          <button
            type="button"
            onClick={() => setFilter('all')}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition ${
              filter === 'all'
                ? 'bg-slate-900 text-white'
                : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
            }`}
          >
            All ({conflicts.length})
          </button>
        </div>
        {!canResolve && openCount > 0 && (
          <div className="inline-flex items-center gap-1.5 rounded-lg border border-amber-200 bg-amber-50 px-3 py-1.5 text-xs font-medium text-amber-800">
            <ShieldAlert className="h-3.5 w-3.5 shrink-0" />
            Owner or Manager review required to resolve conflicts.
          </div>
        )}
      </div>

      {visibleConflicts.length === 0 ? (
        <div className="rounded-xl border border-slate-200 bg-white px-6 py-12 text-center shadow-xs">
          <CheckCircle2 className="mx-auto mb-2.5 h-8 w-8 text-emerald-500" />
          <p className="text-sm font-semibold text-slate-800">
            {filter === 'open' ? 'No open sync conflicts' : 'No conflicts in this view'}
          </p>
          <p className="mt-1 text-xs text-slate-500">
            Aborted offline sales caused by oversell or lot validation errors appear here with full audit tracking.
          </p>
        </div>
      ) : (
        <div className="space-y-3">
          {visibleConflicts.map((conflict) => {
            const isOpen = conflict.status === 'open';
            const reasonLabel = REASON_LABELS[conflict.reasonCode] || conflict.reasonCode;
            const resMeta = conflict.resolution ? RESOLUTION_LABELS[conflict.resolution] : null;
            return (
              <div
                key={conflict.id}
                className={`rounded-xl border bg-white p-4 shadow-xs transition ${
                  isOpen ? 'border-amber-200' : 'border-slate-200'
                }`}
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0 flex-1 space-y-1.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-sm font-bold text-slate-900">
                        {conflict.invoiceNo}
                      </span>
                      <span
                        className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-semibold ${
                          isOpen
                            ? 'border-amber-200 bg-amber-50 text-amber-800'
                            : 'border-emerald-200 bg-emerald-50 text-emerald-700'
                        }`}
                      >
                        {isOpen ? (
                          <AlertTriangle className="h-3 w-3" />
                        ) : (
                          <CheckCircle2 className="h-3 w-3" />
                        )}
                        {isOpen ? reasonLabel : resMeta?.label || 'Resolved'}
                      </span>
                      {conflict.localOnly && (
                        <span className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-600">
                          <CloudOff className="h-3 w-3" />
                          Local Only
                        </span>
                      )}
                      <span className="inline-flex items-center gap-1 text-[11px] text-slate-500">
                        <Clock className="h-3 w-3" />
                        {new Date(conflict.createdAtMs).toLocaleString()}
                      </span>
                    </div>

                    <p className="text-xs font-medium text-rose-700">{conflict.errorMessage}</p>

                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-600">
                      <span>
                        Customer:{' '}
                        <strong className="text-slate-800">
                          {conflict.customerName || 'Walk-in'}
                        </strong>
                      </span>
                      <span>
                        Payment:{' '}
                        <strong className="uppercase text-slate-800">
                          {conflict.paymentMethod}
                        </strong>
                      </span>
                      <span>
                        Items:{' '}
                        <strong className="text-slate-800">
                          {conflict.items.map((i) => `${i.name} ×${i.qty}`).join(', ')}
                        </strong>
                      </span>
                    </div>

                    {conflict.status === 'resolved' && (
                      <div className="mt-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-700">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-semibold text-slate-900">
                            {resMeta?.label || conflict.resolution}
                          </span>
                          {conflict.refundAmount !== undefined && (
                            <span className="font-semibold text-amber-800">
                              Refund: {formatMoney(conflict.refundAmount, currency)}
                            </span>
                          )}
                          {conflict.resolvedSaleId && (
                            <span className="font-mono text-[11px] text-emerald-700">
                              Sale: {conflict.resolvedSaleId}
                            </span>
                          )}
                          {conflict.resolvedByEmail && (
                            <span className="text-slate-500">by {conflict.resolvedByEmail}</span>
                          )}
                          {conflict.resolvedAtMs && (
                            <span className="text-slate-400">
                              · {new Date(conflict.resolvedAtMs).toLocaleString()}
                            </span>
                          )}
                        </div>
                        {conflict.resolutionNote && (
                          <p className="mt-1 text-slate-600">Note: {conflict.resolutionNote}</p>
                        )}
                      </div>
                    )}
                  </div>

                  <div className="flex flex-col items-end gap-2">
                    <div className="text-right">
                      <div className="text-[11px] font-medium uppercase tracking-wide text-slate-400">
                        Sale Total
                      </div>
                      <div className="text-base font-bold text-slate-900">
                        {formatMoney(conflict.total, currency)}
                      </div>
                    </div>

                    {isOpen && canResolve && (
                      <div className="flex flex-wrap justify-end gap-1.5">
                        <button
                          type="button"
                          onClick={() => openModal(conflict, 'fulfill_from_stock')}
                          className="inline-flex items-center gap-1 rounded-lg border border-teal-200 bg-teal-50 px-2.5 py-1.5 text-xs font-semibold text-teal-800 hover:bg-teal-100"
                        >
                          <PackageCheck className="h-3.5 w-3.5" />
                          Fulfill from Stock
                        </button>
                        <button
                          type="button"
                          onClick={() => openModal(conflict, 'partial_refund')}
                          className="inline-flex items-center gap-1 rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-xs font-semibold text-amber-800 hover:bg-amber-100"
                        >
                          <RotateCcw className="h-3.5 w-3.5" />
                          Partial Refund
                        </button>
                        <button
                          type="button"
                          onClick={() => openModal(conflict, 'void')}
                          className="inline-flex items-center gap-1 rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-1.5 text-xs font-semibold text-rose-700 hover:bg-rose-100"
                        >
                          <Ban className="h-3.5 w-3.5" />
                          Void
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {activeConflict && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4 backdrop-blur-xs">
          <div className="w-full max-w-md rounded-2xl border border-slate-200 bg-white shadow-xl">
            <div className="flex items-center justify-between border-b border-slate-100 px-5 py-4">
              <div>
                <h3 className="text-sm font-bold text-slate-900">
                  {activeAction === 'void' && 'Void Sync Conflict'}
                  {activeAction === 'fulfill_from_stock' && 'Fulfill from Live Stock'}
                  {activeAction === 'partial_refund' && 'Record Partial Refund'}
                </h3>
                <p className="font-mono text-xs text-slate-500">
                  {activeConflict.invoiceNo} · {formatMoney(activeConflict.total, currency)}
                </p>
              </div>
              <button
                type="button"
                onClick={closeModal}
                className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
                aria-label="Close modal"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <form onSubmit={handleConfirm} className="space-y-4 px-5 py-4">
              <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
                {activeAction === 'void' &&
                  'Marks this aborted offline sale as voided with an audit log entry. No server stock is deducted.'}
                {activeAction === 'fulfill_from_stock' &&
                  'Runs an atomic Firestore checkout transaction against current live warehouse stock and FIFO/FEFO lots. Fails safely if stock is still short.'}
                {activeAction === 'partial_refund' &&
                  'Records the refund amount against this conflict and writes an audit log entry (updating any matching server sale if present).'}
              </div>

              {activeAction === 'partial_refund' && (
                <div>
                  <label className="mb-1 block text-xs font-semibold text-slate-700">
                    Refund Amount ({currency})
                  </label>
                  <input
                    type="number"
                    min={1}
                    max={activeConflict.total}
                    step={1}
                    required
                    value={refundAmount}
                    onChange={(e) => setRefundAmount(e.target.value)}
                    className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-teal-600 focus:outline-none"
                    placeholder={`Max ${activeConflict.total}`}
                  />
                </div>
              )}

              <div>
                <label className="mb-1 block text-xs font-semibold text-slate-700">
                  Resolution Note (required for audit log)
                </label>
                <textarea
                  rows={3}
                  required
                  minLength={3}
                  maxLength={400}
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-teal-600 focus:outline-none"
                  placeholder="Describe why this resolution was chosen..."
                />
              </div>

              {errorMsg && (
                <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs font-medium text-rose-700">
                  {errorMsg}
                </div>
              )}

              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={closeModal}
                  disabled={submitting}
                  className="rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={submitting}
                  className={`rounded-lg px-4 py-2 text-xs font-semibold text-white transition disabled:opacity-60 ${
                    activeAction === 'void'
                      ? 'bg-rose-600 hover:bg-rose-700'
                      : activeAction === 'partial_refund'
                        ? 'bg-amber-600 hover:bg-amber-700'
                        : 'bg-teal-700 hover:bg-teal-800'
                  }`}
                >
                  {submitting ? 'Processing…' : 'Confirm Resolution'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
