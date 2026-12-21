import { useMemo, useState } from 'react';
import { AlertTriangle, Plus, ShieldCheck, Trash2, Wand2, X } from 'lucide-react';
import { ApprovalPinModal } from './ApprovalPinModal';
import {
  evaluateSupplierPaymentApproval,
  resolveApprovalPolicy,
  type DiffRow,
  type SupplierPaymentPayloadSnapshot,
} from '../lib/approvalPolicy';
import { formatMoney, todayIsoDate } from '../lib/format';
import {
  SUPPLIER_PAYMENT_METHOD_LABELS,
  daysOverdue,
  executeInlinePinSupplierPayment,
  normalizeAllocations,
  normalizePaymentParts,
  recordSupplierPayment,
} from '../services/supplierApService';
import type {
  ApprovalActor,
  CashFundingSource,
  Purchase,
  Shift,
  StoreMember,
  StoreSettings,
  Supplier,
  SupplierPaymentAllocation,
  SupplierPaymentMethod,
  SupplierPaymentPart,
} from '../types/erp';

interface SupplierPaymentModalProps {
  store: StoreSettings;
  supplier: Supplier;
  openPurchases: Purchase[];
  activeShift: Shift | null;
  members: StoreMember[];
  maker: ApprovalActor;
  onSuccess: (message: string) => void;
  onClose: () => void;
}

const ALL_METHODS: SupplierPaymentMethod[] = [
  'cash',
  'bank',
  'kbzpay',
  'wavepay',
  'ayapay',
  'cbpay',
  'credit_note',
];

interface DraftPart {
  id: string;
  method: SupplierPaymentMethod;
  amount: string;
  fundingSource: CashFundingSource;
  ref: string;
}

export function SupplierPaymentModal({
  store,
  supplier,
  openPurchases,
  activeShift,
  members,
  maker,
  onSuccess,
  onClose,
}: SupplierPaymentModalProps) {
  const defaultMethod: SupplierPaymentMethod =
    supplier.preferredPaymentMethod && supplier.preferredPaymentMethod !== 'credit_note'
      ? supplier.preferredPaymentMethod
      : 'cash';

  const sortedOpenPos = useMemo(
    () =>
      [...openPurchases]
        .filter((p) => p.status !== 'cancelled' && p.total - p.paidAmount > 0)
        .sort((a, b) => {
          const da = a.dueDate || a.purchaseDate || '9999-12-31';
          const db = b.dueDate || b.purchaseDate || '9999-12-31';
          return da.localeCompare(db);
        }),
    [openPurchases],
  );

  const [paymentDate, setPaymentDate] = useState(todayIsoDate());
  const [note, setNote] = useState('');
  const [parts, setParts] = useState<DraftPart[]>([
    {
      id: 'p1',
      method: defaultMethod,
      amount: supplier.balance > 0 ? String(Math.round(supplier.balance)) : '',
      fundingSource: defaultMethod === 'cash' ? (activeShift ? 'DRAWER' : 'SAFE') : 'BANK',
      ref: '',
    },
  ]);
  const [allocMap, setAllocMap] = useState<Record<string, string>>(() => {
    const init: Record<string, string> = {};
    for (const po of sortedOpenPos) {
      init[po.id] = String(Math.max(0, Math.round(po.total - po.paidAmount)));
    }
    return init;
  });
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Maker-Checker gate state
  const [approvalGate, setApprovalGate] = useState<{
    reasons: string[];
    severity: 'warning' | 'critical';
    payload: SupplierPaymentPayloadSnapshot;
    cleanParts: SupplierPaymentPart[];
    cleanAllocs: SupplierPaymentAllocation[];
    diffRows: DiffRow[];
  } | null>(null);

  const creditAvailable = Math.max(0, Math.round(supplier.creditBalance ?? 0));

  const parsedParts: SupplierPaymentPart[] = useMemo(
    () =>
      normalizePaymentParts(
        parts.map((p) => ({
          method: p.method,
          amount: Number(p.amount) || 0,
          fundingSource: p.fundingSource,
          ref: p.ref,
        })),
      ),
    [parts],
  );

  const totalAmount = useMemo(
    () => parsedParts.reduce((acc, p) => acc + p.amount, 0),
    [parsedParts],
  );
  const cashFromDrawer = useMemo(
    () =>
      parsedParts
        .filter((p) => p.method === 'cash' && p.fundingSource === 'DRAWER')
        .reduce((acc, p) => acc + p.amount, 0),
    [parsedParts],
  );
  const creditNoteUsed = useMemo(
    () =>
      parsedParts
        .filter((p) => p.method === 'credit_note')
        .reduce((acc, p) => acc + p.amount, 0),
    [parsedParts],
  );

  const parsedAllocs: SupplierPaymentAllocation[] = useMemo(
    () =>
      normalizeAllocations(
        sortedOpenPos.map((po) => ({
          purchaseId: po.id,
          poNumber: po.poNumber,
          amount: Math.min(
            Math.max(0, Math.round(po.total - po.paidAmount)),
            Math.max(0, Number(allocMap[po.id]) || 0),
          ),
        })),
      ),
    [sortedOpenPos, allocMap],
  );

  const allocatedTotal = useMemo(
    () => parsedAllocs.reduce((acc, a) => acc + a.amount, 0),
    [parsedAllocs],
  );

  const overpayment = Math.max(0, totalAmount - Math.max(0, Math.round(supplier.balance)));
  const unallocated = Math.max(0, totalAmount - allocatedTotal);
  const missingShift = cashFromDrawer > 0 && !activeShift;

  const policy = useMemo(() => resolveApprovalPolicy(store.approvalPolicy), [store.approvalPolicy]);
  const approvalEval = useMemo(
    () => evaluateSupplierPaymentApproval(policy, totalAmount, cashFromDrawer),
    [policy, totalAmount, cashFromDrawer],
  );

  const handleAddPart = () => {
    if (parts.length >= 6) return;
    const rem = Math.max(0, Math.round(supplier.balance) - totalAmount);
    setParts((prev) => [
      ...prev,
      {
        id: `p_${Date.now()}_${prev.length}`,
        method: 'bank',
        amount: rem > 0 ? String(rem) : '',
        fundingSource: 'BANK',
        ref: '',
      },
    ]);
  };

  const handleFillRest = (idx: number) => {
    const otherSum = parts.reduce((acc, p, i) => (i === idx ? acc : acc + (Number(p.amount) || 0)), 0);
    const target = Math.max(allocatedTotal, Math.round(supplier.balance));
    const rem = Math.max(0, target - otherSum);
    setParts((prev) => prev.map((p, i) => (i === idx ? { ...p, amount: String(rem) } : p)));
  };

  const handleAutoAllocate = () => {
    let remaining = totalAmount;
    const next: Record<string, string> = {};
    for (const po of sortedOpenPos) {
      const unpaid = Math.max(0, Math.round(po.total - po.paidAmount));
      if (remaining <= 0) {
        next[po.id] = '0';
      } else {
        const take = Math.min(unpaid, remaining);
        next[po.id] = String(take);
        remaining -= take;
      }
    }
    setAllocMap(next);
  };

  const handleClearAllocations = () => {
    const next: Record<string, string> = {};
    for (const po of sortedOpenPos) next[po.id] = '0';
    setAllocMap(next);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    if (parsedParts.length === 0 || totalAmount <= 0) {
      setError('Enter at least one payment method with a positive amount.');
      return;
    }
    if (creditNoteUsed > creditAvailable) {
      setError(
        `Credit note amount (${formatMoney(creditNoteUsed, store.currency)}) exceeds available supplier credit (${formatMoney(creditAvailable, store.currency)}).`,
      );
      return;
    }
    if (creditNoteUsed > Math.max(0, Math.round(supplier.balance))) {
      setError('Supplier credit note cannot exceed the open payable balance.');
      return;
    }
    if (allocatedTotal > totalAmount) {
      setError(
        `Allocated PO total (${formatMoney(allocatedTotal, store.currency)}) exceeds total payment (${formatMoney(totalAmount, store.currency)}). Click Auto-Allocate or reduce PO amounts.`,
      );
      return;
    }
    if (missingShift) {
      setError(
        'No open cash register shift found. Open a shift in Cash Shifts first or switch Cash Funding Source to Safe / Petty Cash.',
      );
      return;
    }

    if (approvalEval.requiresApproval) {
      const nextBalance = Math.max(0, Math.round(supplier.balance) - totalAmount);
      const payload: SupplierPaymentPayloadSnapshot = {
        kind: 'SUPPLIER_PAYMENT',
        supplierId: supplier.id,
        supplierName: supplier.name,
        paymentDate,
        totalAmount,
        cashFromDrawer,
        ...(cashFromDrawer > 0 && activeShift ? { shiftId: activeShift.id } : {}),
        parts: parsedParts.map((p) => ({
          method: p.method,
          amount: p.amount,
          fundingSource: p.fundingSource,
          ...(p.ref ? { ref: p.ref } : {}),
        })),
        allocations: parsedAllocs,
        ...(note.trim() ? { note: note.trim() } : {}),
        expectedBalance: Math.round(supplier.balance),
        expectedCreditBalance: creditAvailable,
        original: {
          balance: Math.round(supplier.balance),
          creditBalance: creditAvailable,
        },
        requested: {
          totalAmount,
          cashFromDrawer,
          nextBalance,
        },
      };
      const diffRows: DiffRow[] = [
        {
          label: 'Supplier Payable',
          before: formatMoney(supplier.balance, store.currency),
          after: formatMoney(nextBalance, store.currency),
          highlight: 'warning',
        },
        {
          label: 'Payment Total',
          before: formatMoney(0, store.currency),
          after: formatMoney(totalAmount, store.currency),
          highlight: cashFromDrawer > 0 ? 'danger' : 'warning',
        },
        {
          label: 'POS Drawer Pay Out',
          before: formatMoney(0, store.currency),
          after:
            cashFromDrawer > 0
              ? `-${formatMoney(cashFromDrawer, store.currency)}`
              : 'None (Bank / Safe)',
          highlight: cashFromDrawer > 0 ? 'danger' : 'neutral',
        },
        {
          label: 'PO Allocations',
          before: `${sortedOpenPos.length} open PO(s)`,
          after: `${parsedAllocs.length} allocated (${formatMoney(allocatedTotal, store.currency)})`,
          highlight: 'neutral',
        },
      ];
      setApprovalGate({
        reasons: approvalEval.reasons,
        severity: approvalEval.severity,
        payload,
        cleanParts: parsedParts,
        cleanAllocs: parsedAllocs,
        diffRows,
      });
      return;
    }

    setSubmitting(true);
    try {
      const res = await recordSupplierPayment({
        storeId: store.id,
        supplierId: supplier.id,
        paymentDate,
        parts: parsedParts,
        allocations: parsedAllocs,
        shiftId: cashFromDrawer > 0 ? activeShift?.id : undefined,
        note: note.trim() || undefined,
        actor: maker,
        expectedBalance: Math.round(supplier.balance),
        expectedCreditBalance: creditAvailable,
      });
      onSuccess(
        `Posted ${res.paymentNo} (${formatMoney(totalAmount, store.currency)})${
          cashFromDrawer > 0 ? ` · Drawer Pay Out -${formatMoney(cashFromDrawer, store.currency)}` : ''
        }`,
      );
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to record supplier payment.');
    } finally {
      setSubmitting(false);
    }
  };

  if (approvalGate) {
    return (
      <ApprovalPinModal
        store={store}
        members={members}
        maker={maker}
        branchId="wh_main"
        actionType="SUPPLIER_PAYMENT"
        entityType="supplier_payment"
        entityId={supplier.id}
        entityRef={supplier.name}
        summary={`${supplier.name} · ${formatMoney(approvalGate.payload.totalAmount, store.currency)}`}
        payloadJson={JSON.stringify(approvalGate.payload)}
        reasons={approvalGate.reasons}
        severity={approvalGate.severity}
        diffRows={approvalGate.diffRows}
        initialReason={note.trim()}
        onApprovedByPin={async (checker, reason, checkerNote) => {
          const res = await executeInlinePinSupplierPayment({
            store,
            branchId: 'wh_main',
            input: {
              storeId: store.id,
              supplierId: supplier.id,
              paymentDate,
              parts: approvalGate.cleanParts,
              allocations: approvalGate.cleanAllocs,
              shiftId: cashFromDrawer > 0 ? activeShift?.id : undefined,
              note: note.trim() || reason,
              actor: maker,
              expectedBalance: Math.round(supplier.balance),
              expectedCreditBalance: creditAvailable,
            },
            payloadJson: JSON.stringify(approvalGate.payload),
            reason,
            maker,
            checker,
            checkerNote,
          });
          setApprovalGate(null);
          onSuccess(
            `PIN-approved & posted ${res.paymentNo} (${formatMoney(totalAmount, store.currency)})`,
          );
          onClose();
        }}
        onSubmittedToQueue={async (req) => {
          setApprovalGate(null);
          onSuccess(
            `Submitted ${req.entityRef || supplier.name} payment (${formatMoney(totalAmount, store.currency)}) to Approvals queue.`,
          );
          onClose();
        }}
        onClose={() => setApprovalGate(null)}
      />
    );
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
      <form
        onSubmit={handleSubmit}
        className="bg-white border border-slate-200 rounded-xl w-full max-w-3xl max-h-[92vh] flex flex-col overflow-hidden shadow-xl"
      >
        <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between">
          <div>
            <h3 className="text-sm font-semibold text-slate-900">
              Record Supplier Payment — {supplier.name}
            </h3>
            <p className="text-[11px] text-slate-500 mt-0.5">
              Payable:{' '}
              <span className="font-mono font-semibold text-amber-800">
                {formatMoney(supplier.balance, store.currency)}
              </span>
              {creditAvailable > 0 && (
                <>
                  {' '}
                  · Available Credit:{' '}
                  <span className="font-mono font-semibold text-emerald-700">
                    {formatMoney(creditAvailable, store.currency)}
                  </span>
                </>
              )}
              {activeShift ? (
                <span className="ml-2 text-teal-700">· Shift Open</span>
              ) : (
                <span className="ml-2 text-slate-400">· No Open Shift</span>
              )}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1 text-slate-500 hover:text-slate-900 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 overflow-y-auto space-y-4 text-xs">
          {/* Date & Note */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div>
              <label className="block text-slate-600 mb-1">Payment Date *</label>
              <input
                type="date"
                required
                value={paymentDate}
                onChange={(e) => setPaymentDate(e.target.value)}
                className="w-full px-3 py-2 font-mono bg-slate-50 border border-slate-200 rounded-lg"
              />
            </div>
            <div className="sm:col-span-2">
              <label className="block text-slate-600 mb-1">Payment Note</label>
              <input
                value={note}
                onChange={(e) => setNote(e.target.value)}
                placeholder="Voucher no, delivery receipt, or transfer remark..."
                className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg"
              />
            </div>
          </div>

          {/* Mixed Tender Lines */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <span className="font-semibold text-slate-800">
                Payment Tenders (supports split / mixed payment)
              </span>
              {parts.length < 6 && (
                <button
                  type="button"
                  onClick={handleAddPart}
                  className="inline-flex items-center gap-1 text-xs font-medium text-teal-700 hover:text-teal-800 cursor-pointer"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>Add Method</span>
                </button>
              )}
            </div>

            {parts.map((part, idx) => (
              <div
                key={part.id}
                className="p-3 bg-slate-50 border border-slate-200 rounded-lg space-y-2"
              >
                <div className="grid grid-cols-12 gap-2 items-center">
                  <select
                    value={part.method}
                    onChange={(e) => {
                      const nextMethod = e.target.value as SupplierPaymentMethod;
                      setParts((prev) =>
                        prev.map((p, i) =>
                          i === idx
                            ? {
                                ...p,
                                method: nextMethod,
                                fundingSource:
                                  nextMethod === 'cash'
                                    ? activeShift
                                      ? 'DRAWER'
                                      : 'SAFE'
                                    : nextMethod === 'credit_note'
                                      ? 'SAFE'
                                      : 'BANK',
                              }
                            : p,
                        ),
                      );
                    }}
                    className="col-span-5 sm:col-span-4 px-2.5 py-2 bg-white border border-slate-200 rounded-lg"
                  >
                    {ALL_METHODS.map((m) => (
                      <option
                        key={m}
                        value={m}
                        disabled={m === 'credit_note' && creditAvailable <= 0}
                      >
                        {SUPPLIER_PAYMENT_METHOD_LABELS[m]}
                        {m === 'credit_note' ? ` (${formatMoney(creditAvailable, store.currency)})` : ''}
                      </option>
                    ))}
                  </select>
                  <input
                    type="number"
                    min={0}
                    placeholder="Amount"
                    value={part.amount}
                    onChange={(e) =>
                      setParts((prev) =>
                        prev.map((p, i) => (i === idx ? { ...p, amount: e.target.value } : p)),
                      )
                    }
                    className="col-span-4 sm:col-span-3 px-2.5 py-2 font-mono text-right bg-white border border-slate-200 rounded-lg"
                  />
                  <button
                    type="button"
                    onClick={() => handleFillRest(idx)}
                    className="col-span-2 sm:col-span-1 px-1.5 py-2 text-[11px] font-medium text-teal-700 bg-white border border-teal-200 hover:bg-teal-50 rounded-lg cursor-pointer"
                    title="Auto-fill remaining balance"
                  >
                    Rest
                  </button>
                  <input
                    type="text"
                    placeholder="Ref / Txn #"
                    value={part.ref}
                    onChange={(e) =>
                      setParts((prev) =>
                        prev.map((p, i) => (i === idx ? { ...p, ref: e.target.value } : p)),
                      )
                    }
                    className="col-span-10 sm:col-span-3 px-2.5 py-2 font-mono bg-white border border-slate-200 rounded-lg"
                  />
                  <button
                    type="button"
                    disabled={parts.length === 1}
                    onClick={() => setParts((prev) => prev.filter((_, i) => i !== idx))}
                    className="col-span-2 sm:col-span-1 flex justify-center text-slate-400 hover:text-red-700 disabled:opacity-30 cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>

                {part.method === 'cash' && (
                  <div className="flex flex-wrap items-center gap-3 text-[11px]">
                    <span className="text-slate-500">Cash Funding Source:</span>
                    <label className="inline-flex items-center gap-1.5 cursor-pointer">
                      <input
                        type="radio"
                        name={`src_${part.id}`}
                        checked={part.fundingSource === 'DRAWER'}
                        onChange={() =>
                          setParts((prev) =>
                            prev.map((p, i) => (i === idx ? { ...p, fundingSource: 'DRAWER' } : p)),
                          )
                        }
                      />
                      <span className="font-medium text-amber-800">
                        POS Cash Drawer (auto Pay Out)
                      </span>
                    </label>
                    <label className="inline-flex items-center gap-1.5 cursor-pointer">
                      <input
                        type="radio"
                        name={`src_${part.id}`}
                        checked={part.fundingSource === 'SAFE'}
                        onChange={() =>
                          setParts((prev) =>
                            prev.map((p, i) => (i === idx ? { ...p, fundingSource: 'SAFE' } : p)),
                          )
                        }
                      />
                      <span className="text-slate-700">Back-Office Safe / Petty Cash</span>
                    </label>
                  </div>
                )}
              </div>
            ))}
          </div>

          {/* Open Invoice Allocation */}
          {sortedOpenPos.length > 0 && (
            <div className="space-y-2 pt-2 border-t border-slate-200">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-semibold text-slate-800">
                  Allocate to Open Purchase Invoices ({sortedOpenPos.length})
                </span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={handleAutoAllocate}
                    className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium text-teal-800 bg-teal-50 border border-teal-200 hover:bg-teal-100 rounded-md cursor-pointer"
                  >
                    <Wand2 className="w-3 h-3" />
                    <span>Auto-Allocate (Oldest First)</span>
                  </button>
                  <button
                    type="button"
                    onClick={handleClearAllocations}
                    className="px-2 py-1 text-[11px] text-slate-500 hover:text-slate-800 cursor-pointer"
                  >
                    Clear
                  </button>
                </div>
              </div>
              <div className="border border-slate-200 rounded-lg overflow-x-auto">
                <table className="w-full text-[11px]">
                  <thead className="bg-slate-50 border-b border-slate-200 text-slate-500">
                    <tr>
                      <th className="text-left px-3 py-2 font-medium">PO / Invoice</th>
                      <th className="text-left px-3 py-2 font-medium">Due Date</th>
                      <th className="text-right px-3 py-2 font-medium">Unpaid</th>
                      <th className="text-right px-3 py-2 font-medium w-36">Apply Amount</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {sortedOpenPos.map((po) => {
                      const unpaid = Math.max(0, Math.round(po.total - po.paidAmount));
                      const overdue = daysOverdue(po.dueDate);
                      return (
                        <tr key={po.id}>
                          <td className="px-3 py-2 font-mono">
                            <div className="font-medium text-slate-900">{po.poNumber}</div>
                            {po.supplierInvoiceNo && (
                              <div className="text-[10px] text-slate-500">
                                Inv: {po.supplierInvoiceNo}
                              </div>
                            )}
                          </td>
                          <td className="px-3 py-2 tabular-nums whitespace-nowrap">
                            {po.dueDate ? (
                              <span className={overdue > 0 ? 'text-red-700 font-semibold' : 'text-slate-600'}>
                                {po.dueDate}
                                {overdue > 0 ? ` (${overdue}d overdue)` : ''}
                              </span>
                            ) : (
                              <span className="text-slate-400">{po.purchaseDate}</span>
                            )}
                          </td>
                          <td className="px-3 py-2 text-right font-mono tabular-nums text-slate-700">
                            {formatMoney(unpaid, store.currency)}
                          </td>
                          <td className="px-3 py-2 text-right">
                            <input
                              type="number"
                              min={0}
                              max={unpaid}
                              value={allocMap[po.id] ?? '0'}
                              onChange={(e) =>
                                setAllocMap((prev) => ({ ...prev, [po.id]: e.target.value }))
                              }
                              className="w-28 px-2 py-1 text-right font-mono bg-slate-50 border border-slate-200 rounded"
                            />
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* Summary Totals */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 pt-2 border-t border-slate-200">
            <div className="p-2.5 bg-slate-50 border border-slate-200 rounded-lg">
              <div className="text-[10px] text-slate-500">Total Payment</div>
              <div className="text-sm font-semibold font-mono text-slate-900">
                {formatMoney(totalAmount, store.currency)}
              </div>
            </div>
            <div className="p-2.5 bg-amber-50/70 border border-amber-200 rounded-lg">
              <div className="text-[10px] text-amber-800">Drawer Pay Out</div>
              <div className="text-sm font-semibold font-mono text-amber-900">
                {cashFromDrawer > 0 ? `-${formatMoney(cashFromDrawer, store.currency)}` : 'None'}
              </div>
            </div>
            <div className="p-2.5 bg-slate-50 border border-slate-200 rounded-lg">
              <div className="text-[10px] text-slate-500">Allocated to POs</div>
              <div className="text-sm font-semibold font-mono text-slate-900">
                {formatMoney(allocatedTotal, store.currency)}
              </div>
            </div>
            <div className="p-2.5 bg-emerald-50/60 border border-emerald-200 rounded-lg">
              <div className="text-[10px] text-emerald-800">
                {overpayment > 0 ? 'Advance Credit' : 'Unallocated'}
              </div>
              <div className="text-sm font-semibold font-mono text-emerald-800">
                {formatMoney(overpayment > 0 ? overpayment : unallocated, store.currency)}
              </div>
            </div>
          </div>

          {overpayment > 0 && (
            <div className="p-2.5 bg-emerald-50 border border-emerald-200 rounded-lg text-[11px] text-emerald-800">
              Payment exceeds current payable by{' '}
              <strong className="font-mono">{formatMoney(overpayment, store.currency)}</strong>.
              The excess will be saved as Supplier Credit / Advance Balance for future purchases.
            </div>
          )}

          {missingShift && (
            <div className="flex items-start gap-2 p-2.5 bg-amber-50 border border-amber-200 rounded-lg text-[11px] text-amber-800">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>
                No open register shift is active. Open a shift in Cash Shifts first or switch Cash Funding Source to <strong>Back-Office Safe / Petty Cash</strong>.
              </span>
            </div>
          )}

          {approvalEval.requiresApproval && (
            <div className="flex items-start gap-2 p-2.5 bg-amber-50 border border-amber-300 rounded-lg text-[11px] text-amber-900">
              <ShieldCheck className="w-4 h-4 shrink-0 mt-0.5 text-amber-700" />
              <span>
                <strong>Maker-Checker Required:</strong> {approvalEval.reasons[0]} Clicking{' '}
                <strong>Continue to Approval</strong> will open Manager PIN / Queue submission.
              </span>
            </div>
          )}

          {error && (
            <div className="p-2.5 text-[11px] text-red-700 bg-red-50 border border-red-200 rounded-lg">
              {error}
            </div>
          )}
        </div>

        <div className="px-5 py-3.5 border-t border-slate-200 flex justify-end gap-2 bg-slate-50/70">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-lg cursor-pointer"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={submitting || totalAmount <= 0 || missingShift}
            className={`px-4 py-2 text-xs font-medium text-white rounded-lg disabled:opacity-50 cursor-pointer ${
              approvalEval.requiresApproval
                ? 'bg-amber-600 hover:bg-amber-700'
                : 'bg-teal-700 hover:bg-teal-800'
            }`}
          >
            {submitting
              ? 'Posting...'
              : approvalEval.requiresApproval
                ? 'Continue to Approval'
                : 'Post Supplier Payment'}
          </button>
        </div>
      </form>
    </div>
  );
}
