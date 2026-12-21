import { useMemo, useState } from 'react';
import {
  AlertTriangle,
  Banknote,
  FileText,
  Pencil,
  Plus,
  RotateCcw,
  Trash2,
  X,
} from 'lucide-react';
import { useCriticalAction } from '../components/CriticalActionModal';
import { SupplierPaymentModal } from '../components/SupplierPaymentModal';
import { formatMoney } from '../lib/format';
import { isManagerUpRole } from '../lib/rbac';
import { useReadOnly } from '../lib/readOnly';
import {
  removeCustomer,
  removeSupplier,
  saveCustomer,
  saveSupplier,
  settleCustomerBalance,
} from '../services/erpService';
import {
  SUPPLIER_PAYMENT_METHOD_LABELS,
  daysOverdue,
  voidSupplierPayment,
} from '../services/supplierApService';
import type {
  ApprovalActor,
  Customer,
  CustomerTier,
  EffectiveRole,
  Purchase,
  Shift,
  StoreMember,
  StoreSettings,
  Supplier,
  SupplierPayment,
  SupplierPaymentMethod,
} from '../types/erp';

interface CustomersViewProps {
  store: StoreSettings;
  customers: Customer[];
}

export function CustomersView({ store, customers }: CustomersViewProps) {
  const confirmAction = useCriticalAction();
  const readOnly = useReadOnly();
  const [showForm, setShowForm] = useState(false);
  const [editing, setEditing] = useState<Customer | null>(null);
  const [form, setForm] = useState({ name: '', phone: '', address: '', tier: 'retail' as CustomerTier });
  const [settling, setSettling] = useState<Customer | null>(null);
  const [payAmount, setPayAmount] = useState('');

  const openNew = () => {
    setEditing(null);
    setForm({ name: '', phone: '', address: '', tier: 'retail' });
    setShowForm(true);
  };

  const openEdit = (c: Customer) => {
    setEditing(c);
    setForm({
      name: c.name,
      phone: c.phone ?? '',
      address: c.address ?? '',
      tier: c.tier,
    });
    setShowForm(true);
  };

  const submitForm = async (e: React.FormEvent) => {
    e.preventDefault();
    if (readOnly) return;
    if (editing && editing.tier !== form.tier) {
      const check = await confirmAction({
        severity: 'warning',
        title: `Change Customer Tier: ${editing.name}`,
        description: 'Changing a customer pricing tier automatically changes their eligible prices and discounts at POS.',
        target: editing.name,
        action: 'UPDATE_CUSTOMER_TIER',
        entity: 'customer',
        storeId: store.id,
        beforeAfter: `tier: ${editing.tier} → ${form.tier}`,
        confirmLabel: 'Confirm Tier Change',
      });
      if (!check.confirmed) return;
    }
    await saveCustomer(store.id, { id: editing?.id, ...form });
    setShowForm(false);
  };

  const submitSettle = async (e: React.FormEvent) => {
    e.preventDefault();
    if (readOnly || !settling) return;
    const amount = Number(payAmount) || 0;
    const nextBal = Math.max(0, settling.balance - amount);
    const check = await confirmAction({
      severity: 'warning',
      title: `Record Customer Payment: ${settling.name}`,
      description: 'Confirm the payment amount received before reducing the customer receivable balance.',
      target: settling.name,
      action: 'SETTLE_CUSTOMER_BALANCE',
      entity: 'customer',
      storeId: store.id,
      beforeAfter: `receivable: ${formatMoney(settling.balance, store.currency)} → ${formatMoney(nextBal, store.currency)} (-${formatMoney(amount, store.currency)})`,
      confirmLabel: 'Confirm Payment Received',
    });
    if (!check.confirmed) return;
    await settleCustomerBalance(store.id, settling, amount);
    setSettling(null);
    setPayAmount('');
  };

  return (
    <div className="space-y-4">
      <div className="bg-white border border-slate-200 rounded-xl p-4 flex items-center justify-between">
        <div>
          <h2 className="text-sm font-semibold text-slate-900">Customers</h2>
          <p className="text-xs text-slate-500">Track retail, wholesale, VIP pricing tiers, and receivables.</p>
        </div>
        {!readOnly && (
          <button
            onClick={openNew}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-lg cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>Add Customer</span>
          </button>
        )}
      </div>

      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-medium text-slate-500">
                <th className="text-left px-4 py-2.5">Name</th>
                <th className="text-left px-4 py-2.5">Phone</th>
                <th className="text-left px-4 py-2.5">Tier</th>
                <th className="text-right px-4 py-2.5">Points</th>
                <th className="text-right px-4 py-2.5">Total Spent</th>
                <th className="text-right px-4 py-2.5">Receivable</th>
                <th className="text-right px-4 py-2.5">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {customers.length === 0 ? (
                <tr>
                  <td colSpan={7} className="py-12 text-center text-xs text-slate-500">
                    No customers yet.
                  </td>
                </tr>
              ) : (
                customers.map((c) => (
                  <tr key={c.id} className="hover:bg-slate-50/70">
                    <td className="px-4 py-3 text-xs font-medium text-slate-900">
                      <div>{c.name}</div>
                      {c.address && <div className="text-[11px] text-slate-500 font-normal">{c.address}</div>}
                    </td>
                    <td className="px-4 py-3 font-mono text-xs text-slate-600">{c.phone || '—'}</td>
                    <td className="px-4 py-3 text-xs capitalize text-slate-600">{c.tier}</td>
                    <td className="px-4 py-3 text-right font-mono text-xs tabular-nums text-slate-600">
                      {c.points}
                    </td>
                    <td className="px-4 py-3 text-right font-mono text-xs tabular-nums text-slate-900">
                      {formatMoney(c.totalSpent, store.currency)}
                    </td>
                    <td
                      className={`px-4 py-3 text-right font-mono text-xs tabular-nums font-medium ${
                        c.balance > 0 ? 'text-amber-700' : 'text-slate-500'
                      }`}
                    >
                      {formatMoney(c.balance, store.currency)}
                    </td>
                    <td className="px-4 py-3 text-right">
                      {readOnly ? (
                        <span className="text-[11px] text-slate-400">View only</span>
                      ) : (
                        <div className="inline-flex items-center gap-1">
                          {c.balance > 0 && (
                            <button
                              onClick={() => {
                                setSettling(c);
                                setPayAmount(String(c.balance));
                              }}
                              title="Record payment"
                              className="p-1.5 text-teal-700 hover:bg-teal-50 rounded cursor-pointer"
                            >
                              <Banknote className="w-3.5 h-3.5" />
                            </button>
                          )}
                          <button onClick={() => openEdit(c)} className="p-1.5 text-slate-500 hover:text-slate-900 rounded cursor-pointer">
                            <Pencil className="w-3.5 h-3.5" />
                          </button>
                          <button
                            onClick={async () => {
                              const check = await confirmAction({
                                severity: 'critical',
                                title: `Delete Customer: ${c.name}`,
                                description: 'Removing this customer permanently deletes their directory profile and remaining receivable tracking.',
                                target: c.name,
                                action: 'DELETE_CUSTOMER',
                                entity: 'customer',
                                storeId: store.id,
                                beforeAfter: `balance=${formatMoney(c.balance, store.currency)}, points=${c.points} → DELETED`,
                                requireKeyword: 'DELETE',
                                confirmLabel: 'Delete Customer',
                              });
                              if (!check.confirmed) return;
                              void removeCustomer(store.id, c.id);
                            }}
                            className="p-1.5 text-slate-400 hover:text-red-700 rounded cursor-pointer"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      )}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {showForm && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
          <form onSubmit={submitForm} className="bg-white border border-slate-200 rounded-xl w-full max-w-md overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between">
              <h3 className="text-sm font-semibold">{editing ? 'Edit Customer' : 'Add Customer'}</h3>
              <button type="button" onClick={() => setShowForm(false)} className="cursor-pointer"><X className="w-4 h-4" /></button>
            </div>
            <div className="p-5 space-y-3 text-xs">
              <input required placeholder="Full name *" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg" />
              <input placeholder="Phone" value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg font-mono" />
              <input placeholder="Address" value={form.address} onChange={(e) => setForm({ ...form, address: e.target.value })} className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg" />
              <select value={form.tier} onChange={(e) => setForm({ ...form, tier: e.target.value as CustomerTier })} className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg">
                <option value="retail">Retail</option>
                <option value="wholesale">Wholesale</option>
                <option value="vip">VIP</option>
              </select>
            </div>
            <div className="px-5 py-3.5 border-t border-slate-200 flex justify-end gap-2">
              <button type="button" onClick={() => setShowForm(false)} className="px-4 py-2 text-xs border border-slate-200 rounded-lg cursor-pointer">Cancel</button>
              <button type="submit" className="px-4 py-2 text-xs text-white bg-teal-700 hover:bg-teal-800 rounded-lg cursor-pointer">Save</button>
            </div>
          </form>
        </div>
      )}

      {settling && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
          <form onSubmit={submitSettle} className="bg-white border border-slate-200 rounded-xl w-full max-w-sm overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between">
              <h3 className="text-sm font-semibold">Receive Payment</h3>
              <button type="button" onClick={() => setSettling(null)} className="cursor-pointer"><X className="w-4 h-4" /></button>
            </div>
            <div className="p-5 space-y-3 text-xs">
              <p className="text-slate-600">{settling.name} owes <span className="font-mono font-semibold">{formatMoney(settling.balance, store.currency)}</span>.</p>
              <input type="number" min={1} max={settling.balance} required value={payAmount} onChange={(e) => setPayAmount(e.target.value)} className="w-full px-3 py-2 font-mono bg-slate-50 border border-slate-200 rounded-lg" />
            </div>
            <div className="px-5 py-3.5 border-t border-slate-200 flex justify-end gap-2">
              <button type="button" onClick={() => setSettling(null)} className="px-4 py-2 text-xs border border-slate-200 rounded-lg cursor-pointer">Cancel</button>
              <button type="submit" className="px-4 py-2 text-xs text-white bg-teal-700 rounded-lg cursor-pointer">Record</button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}

interface SuppliersViewProps {
  store: StoreSettings;
  suppliers: Supplier[];
  purchases?: Purchase[];
  supplierPayments?: SupplierPayment[];
  shifts?: Shift[];
  members?: StoreMember[];
  maker?: ApprovalActor;
  currentRole?: EffectiveRole;
  onOpenApprovals?: () => void;
}

export function SuppliersView({
  store,
  suppliers,
  purchases = [],
  supplierPayments = [],
  shifts = [],
  members = [],
  maker,
  currentRole = 'owner',
  onOpenApprovals,
}: SuppliersViewProps) {
  const confirmAction = useCriticalAction();
  const readOnly = useReadOnly();
  const [tab, setTab] = useState<'suppliers' | 'invoices' | 'history'>('suppliers');
  const [showForm, setShowForm] = useState(false);
  const [editing, setEditing] = useState<Supplier | null>(null);
  const [form, setForm] = useState({
    name: '',
    contactName: '',
    phone: '',
    address: '',
    paymentTermsDays: 0,
    preferredPaymentMethod: 'cash' as SupplierPaymentMethod,
    isActive: true,
  });
  const [payingSupplier, setPayingSupplier] = useState<Supplier | null>(null);
  const [statementSupplier, setStatementSupplier] = useState<Supplier | null>(null);
  const [voidingPayment, setVoidingPayment] = useState<SupplierPayment | null>(null);
  const [voidReason, setVoidReason] = useState('');
  const [refundIntoCurrentDrawer, setRefundIntoCurrentDrawer] = useState(false);
  const [busyVoid, setBusyVoid] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; msg: string } | null>(null);

  // Payment history filters
  const [histSupplierFilter, setHistSupplierFilter] = useState('all');
  const [histMethodFilter, setHistMethodFilter] = useState('all');
  const [histSearch, setHistSearch] = useState('');

  const activeShift = useMemo(
    () => shifts.find((s) => s.status === 'open') ?? null,
    [shifts],
  );

  const effectiveMaker: ApprovalActor = maker ?? {
    userId: store.ownerId,
    name: 'Store Operator',
    email: '',
    role: currentRole,
  };

  const canVoidPayment = isManagerUpRole(currentRole) && !readOnly;

  const openPosBySupplier = useMemo(() => {
    const map = new Map<string, Purchase[]>();
    for (const po of purchases) {
      if (po.status === 'cancelled' || po.total - po.paidAmount <= 0) continue;
      const list = map.get(po.supplierId) ?? [];
      list.push(po);
      map.set(po.supplierId, list);
    }
    return map;
  }, [purchases]);

  const openInvoices = useMemo(
    () =>
      purchases
        .filter((po) => po.status !== 'cancelled' && po.total - po.paidAmount > 0)
        .sort((a, b) => (a.dueDate || a.purchaseDate).localeCompare(b.dueDate || b.purchaseDate)),
    [purchases],
  );

  const filteredHistory = useMemo(() => {
    const q = histSearch.trim().toLowerCase();
    return [...supplierPayments]
      .filter((p) => histSupplierFilter === 'all' || p.supplierId === histSupplierFilter)
      .filter(
        (p) =>
          histMethodFilter === 'all' ||
          p.parts.some((pt) => pt.method === histMethodFilter),
      )
      .filter(
        (p) =>
          !q ||
          p.paymentNo.toLowerCase().includes(q) ||
          p.supplierName.toLowerCase().includes(q) ||
          (p.note || '').toLowerCase().includes(q),
      )
      .sort((a, b) => b.createdAtMs - a.createdAtMs);
  }, [supplierPayments, histSupplierFilter, histMethodFilter, histSearch]);

  const totalPayable = useMemo(
    () => suppliers.reduce((acc, s) => acc + Math.max(0, Number(s.balance) || 0), 0),
    [suppliers],
  );
  const totalCredit = useMemo(
    () => suppliers.reduce((acc, s) => acc + Math.max(0, Number(s.creditBalance) || 0), 0),
    [suppliers],
  );
  const overdueInvoicesCount = useMemo(
    () => openInvoices.filter((po) => daysOverdue(po.dueDate) > 0).length,
    [openInvoices],
  );

  const openNew = () => {
    setEditing(null);
    setForm({
      name: '',
      contactName: '',
      phone: '',
      address: '',
      paymentTermsDays: 0,
      preferredPaymentMethod: 'cash',
      isActive: true,
    });
    setShowForm(true);
  };

  const openEdit = (s: Supplier) => {
    setEditing(s);
    setForm({
      name: s.name,
      contactName: s.contactName ?? '',
      phone: s.phone ?? '',
      address: s.address ?? '',
      paymentTermsDays: s.paymentTermsDays ?? 0,
      preferredPaymentMethod: s.preferredPaymentMethod ?? 'cash',
      isActive: s.isActive !== false,
    });
    setShowForm(true);
  };

  const submitForm = async (e: React.FormEvent) => {
    e.preventDefault();
    if (readOnly) return;
    await saveSupplier(store.id, { id: editing?.id, ...form });
    setShowForm(false);
  };

  const handleConfirmVoid = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!voidingPayment || !canVoidPayment) return;
    setBusyVoid(true);
    setFeedback(null);
    try {
      await voidSupplierPayment({
        storeId: store.id,
        payment: voidingPayment,
        reason: voidReason,
        actor: effectiveMaker,
        currentOpenShiftId: activeShift?.id,
        refundIntoCurrentDrawer,
      });
      setFeedback({
        type: 'ok',
        msg: `Voided ${voidingPayment.paymentNo}. Supplier balance and allocated invoices restored.`,
      });
      setVoidingPayment(null);
      setVoidReason('');
      setRefundIntoCurrentDrawer(false);
    } catch (err) {
      setFeedback({
        type: 'err',
        msg: err instanceof Error ? err.message : 'Failed to void supplier payment.',
      });
    } finally {
      setBusyVoid(false);
    }
  };

  const voidOrigShift = voidingPayment?.shiftId
    ? shifts.find((s) => s.id === voidingPayment.shiftId)
    : undefined;
  const voidOrigShiftClosed = Boolean(
    voidingPayment && voidingPayment.cashFromDrawer > 0 && voidOrigShift?.status === 'closed',
  );

  // Statement modal ledger
  const statementData = useMemo(() => {
    if (!statementSupplier) return null;
    const pos = purchases.filter((p) => p.supplierId === statementSupplier.id && p.status !== 'cancelled');
    const pays = supplierPayments.filter((p) => p.supplierId === statementSupplier.id);
    const totalPaid = pays
      .filter((p) => p.status === 'posted')
      .reduce((acc, p) => acc + p.totalAmount, 0);
    const rows = [
      ...pos.map((po) => ({
        date: po.purchaseDate,
        ts:
          po.createdAt && typeof po.createdAt === 'object' && 'seconds' in po.createdAt
            ? (po.createdAt as { seconds: number }).seconds * 1000
            : 0,
        ref: po.poNumber + (po.supplierInvoiceNo ? ` (${po.supplierInvoiceNo})` : ''),
        kind: 'Purchase / GRN',
        debit: po.total,
        credit: po.paidAmount > 0 && pays.length === 0 ? po.paidAmount : 0,
        status: po.paymentStatus,
        voided: false,
      })),
      ...pays.map((pay) => ({
        date: pay.paymentDate,
        ts: pay.createdAtMs,
        ref: pay.paymentNo,
        kind: `Payment (${pay.parts.map((pt) => pt.method.toUpperCase()).join(' + ')})`,
        debit: 0,
        credit: pay.status === 'posted' ? pay.totalAmount : 0,
        status: pay.status,
        voided: pay.status === 'voided',
      })),
    ].sort((a, b) => b.date.localeCompare(a.date) || b.ts - a.ts);
    return { pos, pays, totalPaid, rows };
  }, [statementSupplier, purchases, supplierPayments]);

  return (
    <div className="space-y-4">
      {/* Header + KPIs */}
      <div className="bg-white border border-slate-200 rounded-xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold text-slate-900">
            Suppliers & Accounts Payable
          </h2>
          <p className="text-xs text-slate-500">
            Payable: <span className="font-mono font-semibold text-amber-800">{formatMoney(totalPayable, store.currency)}</span>
            {totalCredit > 0 && (
              <>
                {' '}· Advances/Credits: <span className="font-mono font-semibold text-emerald-700">{formatMoney(totalCredit, store.currency)}</span>
              </>
            )}
            {overdueInvoicesCount > 0 && (
              <span className="ml-2 inline-flex items-center gap-1 px-1.5 py-0.5 text-[10px] font-semibold bg-red-50 text-red-700 border border-red-200 rounded">
                <AlertTriangle className="w-3 h-3" />
                {overdueInvoicesCount} overdue invoice{overdueInvoicesCount > 1 ? 's' : ''}
              </span>
            )}
          </p>
        </div>
        <div className="flex items-center gap-2">
          {onOpenApprovals && (
            <button
              type="button"
              onClick={onOpenApprovals}
              className="px-3 py-2 text-xs font-medium text-slate-700 bg-slate-50 border border-slate-200 hover:bg-slate-100 rounded-lg cursor-pointer"
            >
              Approvals Queue
            </button>
          )}
          {!readOnly && (
            <button
              onClick={openNew}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-lg cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Add Supplier</span>
            </button>
          )}
        </div>
      </div>

      {/* Tabs */}
      <div className="bg-white border border-slate-200 rounded-xl p-2 flex flex-wrap items-center gap-1.5">
        <button
          onClick={() => setTab('suppliers')}
          className={`px-3 py-1.5 text-xs font-medium rounded-md cursor-pointer ${
            tab === 'suppliers' ? 'bg-teal-700 text-white' : 'text-slate-600 hover:bg-slate-100'
          }`}
        >
          Suppliers ({suppliers.length})
        </button>
        <button
          onClick={() => setTab('invoices')}
          className={`px-3 py-1.5 text-xs font-medium rounded-md cursor-pointer ${
            tab === 'invoices' ? 'bg-teal-700 text-white' : 'text-slate-600 hover:bg-slate-100'
          }`}
        >
          Open Invoices / AP ({openInvoices.length})
        </button>
        <button
          onClick={() => setTab('history')}
          className={`px-3 py-1.5 text-xs font-medium rounded-md cursor-pointer ${
            tab === 'history' ? 'bg-teal-700 text-white' : 'text-slate-600 hover:bg-slate-100'
          }`}
        >
          Payment History ({supplierPayments.length})
        </button>
      </div>

      {feedback && (
        <div
          className={`px-4 py-2.5 text-xs rounded-xl border ${
            feedback.type === 'ok'
              ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
              : 'bg-red-50 border-red-200 text-red-700'
          }`}
        >
          {feedback.msg}
        </div>
      )}

      {/* Tab 1: Suppliers Master */}
      {tab === 'suppliers' && (
        <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-medium text-slate-500">
                  <th className="text-left px-4 py-2.5">Company</th>
                  <th className="text-left px-4 py-2.5">Contact</th>
                  <th className="text-left px-4 py-2.5">Terms / Method</th>
                  <th className="text-right px-4 py-2.5">Total Purchased</th>
                  <th className="text-right px-4 py-2.5">Credit / Adv</th>
                  <th className="text-right px-4 py-2.5">Payable</th>
                  <th className="text-right px-4 py-2.5">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {suppliers.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="py-12 text-center text-xs text-slate-500">
                      No suppliers yet.
                    </td>
                  </tr>
                ) : (
                  suppliers.map((s) => {
                    const sOpen = openPosBySupplier.get(s.id) ?? [];
                    const hasOverdue = sOpen.some((po) => daysOverdue(po.dueDate) > 0);
                    return (
                      <tr key={s.id} className="hover:bg-slate-50/70">
                        <td className="px-4 py-3 text-xs font-medium text-slate-900">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <span>{s.name}</span>
                            {s.isActive === false && (
                              <span className="px-1.5 py-0.5 text-[10px] bg-slate-100 text-slate-500 border border-slate-200 rounded">
                                Inactive
                              </span>
                            )}
                            {hasOverdue && (
                              <span className="px-1.5 py-0.5 text-[10px] font-semibold bg-red-50 text-red-700 border border-red-200 rounded">
                                Overdue
                              </span>
                            )}
                          </div>
                          {s.address && <div className="text-[11px] text-slate-500 font-normal">{s.address}</div>}
                        </td>
                        <td className="px-4 py-3 text-xs text-slate-600">
                          <div>{s.contactName || '—'}</div>
                          {s.phone && <div className="font-mono text-[11px] text-slate-500">{s.phone}</div>}
                        </td>
                        <td className="px-4 py-3 text-xs text-slate-600">
                          <div className="font-medium">
                            {(s.paymentTermsDays ?? 0) > 0 ? `Net ${s.paymentTermsDays}` : 'COD'}
                          </div>
                          <div className="text-[10px] text-slate-400">
                            {SUPPLIER_PAYMENT_METHOD_LABELS[s.preferredPaymentMethod ?? 'cash']}
                          </div>
                        </td>
                        <td className="px-4 py-3 text-right font-mono text-xs tabular-nums text-slate-900">
                          {formatMoney(s.totalPurchased, store.currency)}
                        </td>
                        <td className="px-4 py-3 text-right font-mono text-xs tabular-nums text-emerald-700">
                          {(s.creditBalance ?? 0) > 0
                            ? formatMoney(s.creditBalance ?? 0, store.currency)
                            : '—'}
                        </td>
                        <td
                          className={`px-4 py-3 text-right font-mono text-xs tabular-nums font-semibold ${
                            s.balance > 0 ? 'text-amber-700' : 'text-slate-500'
                          }`}
                        >
                          {formatMoney(s.balance, store.currency)}
                        </td>
                        <td className="px-4 py-3 text-right whitespace-nowrap">
                          <div className="inline-flex items-center gap-1">
                            <button
                              onClick={() => setStatementSupplier(s)}
                              title="Supplier Statement"
                              className="p-1.5 text-slate-600 hover:bg-slate-100 rounded cursor-pointer"
                            >
                              <FileText className="w-3.5 h-3.5" />
                            </button>
                            {!readOnly && (
                              <>
                                <button
                                  onClick={() => {
                                    setFeedback(null);
                                    setPayingSupplier(s);
                                  }}
                                  title="Record Supplier Payment / Advance"
                                  className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium text-teal-800 bg-teal-50 border border-teal-200 hover:bg-teal-100 rounded cursor-pointer"
                                >
                                  <Banknote className="w-3.5 h-3.5" />
                                  <span>Pay</span>
                                </button>
                                <button
                                  onClick={() => openEdit(s)}
                                  title="Edit supplier"
                                  className="p-1.5 text-slate-500 hover:text-slate-900 rounded cursor-pointer"
                                >
                                  <Pencil className="w-3.5 h-3.5" />
                                </button>
                                <button
                                  onClick={async () => {
                                    const check = await confirmAction({
                                      severity: 'critical',
                                      title: `Delete Supplier: ${s.name}`,
                                      description: 'Removing this supplier permanently deletes their profile and payable tracking record.',
                                      target: s.name,
                                      action: 'DELETE_SUPPLIER',
                                      entity: 'supplier',
                                      storeId: store.id,
                                      beforeAfter: `payable=${formatMoney(s.balance, store.currency)}, totalPurchased=${formatMoney(s.totalPurchased, store.currency)} → DELETED`,
                                      requireKeyword: 'DELETE',
                                      confirmLabel: 'Delete Supplier',
                                    });
                                    if (!check.confirmed) return;
                                    void removeSupplier(store.id, s.id);
                                  }}
                                  title="Delete supplier"
                                  className="p-1.5 text-slate-400 hover:text-red-700 rounded cursor-pointer"
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                </button>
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
      )}

      {/* Tab 2: Open Invoices / AP */}
      {tab === 'invoices' && (
        <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="bg-slate-50/70 border-b border-slate-200 text-slate-500">
                <tr>
                  <th className="text-left px-4 py-2.5 font-medium">PO / GRN</th>
                  <th className="text-left px-4 py-2.5 font-medium">Supplier / Inv #</th>
                  <th className="text-left px-4 py-2.5 font-medium">Purchase Date</th>
                  <th className="text-left px-4 py-2.5 font-medium">Due Date</th>
                  <th className="text-right px-4 py-2.5 font-medium">Total</th>
                  <th className="text-right px-4 py-2.5 font-medium">Paid</th>
                  <th className="text-right px-4 py-2.5 font-medium">Unpaid</th>
                  <th className="text-right px-4 py-2.5 font-medium">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {openInvoices.length === 0 ? (
                  <tr>
                    <td colSpan={8} className="py-12 text-center text-slate-500">
                      All supplier purchase invoices are settled.
                    </td>
                  </tr>
                ) : (
                  openInvoices.map((po) => {
                    const unpaid = Math.max(0, po.total - po.paidAmount);
                    const overdue = daysOverdue(po.dueDate);
                    const sup = suppliers.find((s) => s.id === po.supplierId);
                    return (
                      <tr key={po.id} className="hover:bg-slate-50">
                        <td className="px-4 py-3 font-mono font-medium text-slate-900">
                          <div>{po.poNumber}</div>
                          {po.grnNumber && <div className="text-[10px] font-normal text-slate-500">{po.grnNumber}</div>}
                        </td>
                        <td className="px-4 py-3 text-slate-700">
                          <div>{po.supplierName}</div>
                          {po.supplierInvoiceNo && (
                            <div className="text-[10px] font-mono text-slate-500">Inv: {po.supplierInvoiceNo}</div>
                          )}
                        </td>
                        <td className="px-4 py-3 tabular-nums text-slate-600">{po.purchaseDate}</td>
                        <td className="px-4 py-3 tabular-nums">
                          {po.dueDate ? (
                            <div className="flex items-center gap-1.5">
                              <span className={overdue > 0 ? 'text-red-700 font-semibold' : 'text-slate-600'}>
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
                        <td className="px-4 py-3 text-right font-mono tabular-nums">{formatMoney(po.total, store.currency)}</td>
                        <td className="px-4 py-3 text-right font-mono tabular-nums text-slate-500">{formatMoney(po.paidAmount, store.currency)}</td>
                        <td className="px-4 py-3 text-right font-mono tabular-nums font-semibold text-amber-800">
                          {formatMoney(unpaid, store.currency)}
                        </td>
                        <td className="px-4 py-3 text-right">
                          {!readOnly && sup && (
                            <button
                              onClick={() => setPayingSupplier(sup)}
                              className="px-2.5 py-1 text-[11px] font-medium text-teal-800 bg-teal-50 border border-teal-200 hover:bg-teal-100 rounded cursor-pointer"
                            >
                              Settle
                            </button>
                          )}
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Tab 3: Payment History */}
      {tab === 'history' && (
        <div className="space-y-3">
          <div className="bg-white border border-slate-200 rounded-xl p-3 flex flex-wrap items-center gap-2 text-xs">
            <input
              value={histSearch}
              onChange={(e) => setHistSearch(e.target.value)}
              placeholder="Search payment no, supplier, note..."
              className="flex-1 min-w-[200px] px-3 py-1.5 bg-slate-50 border border-slate-200 rounded-lg"
            />
            <select
              value={histSupplierFilter}
              onChange={(e) => setHistSupplierFilter(e.target.value)}
              className="px-3 py-1.5 bg-slate-50 border border-slate-200 rounded-lg"
            >
              <option value="all">All Suppliers</option>
              {suppliers.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
            <select
              value={histMethodFilter}
              onChange={(e) => setHistMethodFilter(e.target.value)}
              className="px-3 py-1.5 bg-slate-50 border border-slate-200 rounded-lg"
            >
              <option value="all">All Methods</option>
              {(Object.keys(SUPPLIER_PAYMENT_METHOD_LABELS) as SupplierPaymentMethod[]).map((m) => (
                <option key={m} value={m}>
                  {SUPPLIER_PAYMENT_METHOD_LABELS[m]}
                </option>
              ))}
            </select>
          </div>
          <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead className="bg-slate-50/70 border-b border-slate-200 text-slate-500">
                  <tr>
                    <th className="text-left px-4 py-2.5 font-medium">Payment # / Date</th>
                    <th className="text-left px-4 py-2.5 font-medium">Supplier</th>
                    <th className="text-left px-4 py-2.5 font-medium">Tenders & Source</th>
                    <th className="text-left px-4 py-2.5 font-medium">Status / By</th>
                    <th className="text-right px-4 py-2.5 font-medium">Drawer Out</th>
                    <th className="text-right px-4 py-2.5 font-medium">Total</th>
                    <th className="text-right px-4 py-2.5 font-medium">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {filteredHistory.length === 0 ? (
                    <tr>
                      <td colSpan={7} className="py-12 text-center text-slate-500">
                        No supplier payments recorded yet.
                      </td>
                    </tr>
                  ) : (
                    filteredHistory.map((pay) => (
                      <tr key={pay.id} className={pay.status === 'voided' ? 'bg-slate-50/60 text-slate-400' : 'hover:bg-slate-50'}>
                        <td className="px-4 py-3 font-mono whitespace-nowrap">
                          <div className={pay.status === 'voided' ? 'line-through' : 'font-medium text-slate-900'}>
                            {pay.paymentNo}
                          </div>
                          <div className="text-[10px] text-slate-500">{pay.paymentDate}</div>
                        </td>
                        <td className="px-4 py-3">
                          <div className={pay.status === 'voided' ? 'line-through' : 'text-slate-900 font-medium'}>
                            {pay.supplierName}
                          </div>
                          {pay.allocations.length > 0 && (
                            <div className="text-[10px] text-slate-500 font-mono">
                              {pay.allocations.map((a) => a.poNumber).join(', ')}
                            </div>
                          )}
                        </td>
                        <td className="px-4 py-3">
                          <div className="space-y-0.5">
                            {pay.parts.map((pt, i) => (
                              <div key={i} className="text-[11px]">
                                <span className="font-medium">{SUPPLIER_PAYMENT_METHOD_LABELS[pt.method]}</span>
                                {pt.method === 'cash' && (
                                  <span className="ml-1 text-[10px] text-slate-500">({pt.fundingSource})</span>
                                )}
                                <span className="ml-1.5 font-mono">{formatMoney(pt.amount, store.currency)}</span>
                                {pt.ref && <span className="ml-1 text-[10px] font-mono text-slate-400">#{pt.ref}</span>}
                              </div>
                            ))}
                          </div>
                        </td>
                        <td className="px-4 py-3">
                          <span
                            className={`inline-block px-1.5 py-0.5 text-[10px] font-semibold rounded border ${
                              pay.status === 'posted'
                                ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                                : 'bg-red-50 text-red-700 border-red-200'
                            }`}
                          >
                            {pay.status.toUpperCase()}
                          </span>
                          <div className="text-[10px] text-slate-500 mt-0.5">
                            {pay.createdByName || pay.createdByEmail || '—'}
                          </div>
                          {pay.status === 'voided' && pay.voidReason && (
                            <div className="text-[10px] text-red-600">Void: {pay.voidReason}</div>
                          )}
                        </td>
                        <td className="px-4 py-3 text-right font-mono tabular-nums">
                          {pay.cashFromDrawer > 0 ? (
                            <span className="text-amber-800">
                              -{formatMoney(pay.cashFromDrawer, store.currency)}
                            </span>
                          ) : (
                            '—'
                          )}
                        </td>
                        <td className={`px-4 py-3 text-right font-mono tabular-nums font-semibold ${pay.status === 'voided' ? 'line-through' : 'text-slate-900'}`}>
                          {formatMoney(pay.totalAmount, store.currency)}
                        </td>
                        <td className="px-4 py-3 text-right">
                          {pay.status === 'posted' && canVoidPayment && (
                            <button
                              onClick={() => {
                                setVoidingPayment(pay);
                                setVoidReason('');
                                setRefundIntoCurrentDrawer(Boolean(activeShift && pay.cashFromDrawer > 0));
                              }}
                              title="Void / Reverse payment"
                              className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium text-red-700 bg-red-50 border border-red-200 hover:bg-red-100 rounded cursor-pointer"
                            >
                              <RotateCcw className="w-3 h-3" />
                              <span>Void</span>
                            </button>
                          )}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* Supplier Create/Edit Modal */}
      {showForm && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
          <form onSubmit={submitForm} className="bg-white border border-slate-200 rounded-xl w-full max-w-md overflow-hidden shadow-xl">
            <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between">
              <h3 className="text-sm font-semibold">{editing ? 'Edit Supplier' : 'Add Supplier'}</h3>
              <button type="button" onClick={() => setShowForm(false)} className="cursor-pointer"><X className="w-4 h-4" /></button>
            </div>
            <div className="p-5 space-y-3 text-xs">
              <input required placeholder="Company name *" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg" />
              <input placeholder="Contact person" value={form.contactName} onChange={(e) => setForm({ ...form, contactName: e.target.value })} className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg" />
              <input placeholder="Phone" value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg font-mono" />
              <input placeholder="Address" value={form.address} onChange={(e) => setForm({ ...form, address: e.target.value })} className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg" />
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-slate-600 mb-1">Payment Terms (Days)</label>
                  <select
                    value={form.paymentTermsDays}
                    onChange={(e) => setForm({ ...form, paymentTermsDays: Number(e.target.value) || 0 })}
                    className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg"
                  >
                    <option value={0}>COD (0 days)</option>
                    <option value={7}>Net 7</option>
                    <option value={15}>Net 15</option>
                    <option value={30}>Net 30</option>
                    <option value={45}>Net 45</option>
                    <option value={60}>Net 60</option>
                  </select>
                </div>
                <div>
                  <label className="block text-slate-600 mb-1">Preferred Method</label>
                  <select
                    value={form.preferredPaymentMethod}
                    onChange={(e) =>
                      setForm({ ...form, preferredPaymentMethod: e.target.value as SupplierPaymentMethod })
                    }
                    className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg"
                  >
                    <option value="cash">Cash</option>
                    <option value="bank">Bank Transfer</option>
                    <option value="kbzpay">KBZPay</option>
                    <option value="wavepay">WavePay</option>
                    <option value="ayapay">AYA Pay</option>
                    <option value="cbpay">CB Pay</option>
                  </select>
                </div>
              </div>
              <label className="flex items-center gap-2 pt-1 cursor-pointer">
                <input
                  type="checkbox"
                  checked={form.isActive}
                  onChange={(e) => setForm({ ...form, isActive: e.target.checked })}
                />
                <span className="text-slate-700">Active supplier</span>
              </label>
            </div>
            <div className="px-5 py-3.5 border-t border-slate-200 flex justify-end gap-2">
              <button type="button" onClick={() => setShowForm(false)} className="px-4 py-2 text-xs border border-slate-200 rounded-lg cursor-pointer">Cancel</button>
              <button type="submit" className="px-4 py-2 text-xs text-white bg-teal-700 hover:bg-teal-800 rounded-lg cursor-pointer">Save</button>
            </div>
          </form>
        </div>
      )}

      {/* Rich Mixed Supplier Payment Modal */}
      {payingSupplier && (
        <SupplierPaymentModal
          store={store}
          supplier={payingSupplier}
          openPurchases={openPosBySupplier.get(payingSupplier.id) ?? []}
          activeShift={activeShift}
          members={members}
          maker={effectiveMaker}
          onSuccess={(msg) => setFeedback({ type: 'ok', msg })}
          onClose={() => setPayingSupplier(null)}
        />
      )}

      {/* Supplier Statement Modal */}
      {statementSupplier && statementData && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
          <div className="bg-white border border-slate-200 rounded-xl w-full max-w-2xl max-h-[90vh] flex flex-col overflow-hidden shadow-xl">
            <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between">
              <div>
                <h3 className="text-sm font-semibold text-slate-900">
                  Supplier Statement — {statementSupplier.name}
                </h3>
                <p className="text-[11px] text-slate-500">
                  Terms: {(statementSupplier.paymentTermsDays ?? 0) > 0 ? `Net ${statementSupplier.paymentTermsDays}` : 'COD'} · Preferred: {SUPPLIER_PAYMENT_METHOD_LABELS[statementSupplier.preferredPaymentMethod ?? 'cash']}
                </p>
              </div>
              <button onClick={() => setStatementSupplier(null)} className="p-1 text-slate-500 hover:text-slate-900 cursor-pointer">
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-5 overflow-y-auto space-y-4 text-xs">
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg">
                  <div className="text-[10px] text-slate-500">Total Purchases</div>
                  <div className="text-sm font-semibold font-mono">{formatMoney(statementSupplier.totalPurchased, store.currency)}</div>
                </div>
                <div className="p-3 bg-emerald-50/60 border border-emerald-200 rounded-lg">
                  <div className="text-[10px] text-emerald-800">Payments Posted</div>
                  <div className="text-sm font-semibold font-mono text-emerald-800">{formatMoney(statementData.totalPaid, store.currency)}</div>
                </div>
                <div className="p-3 bg-amber-50/70 border border-amber-200 rounded-lg">
                  <div className="text-[10px] text-amber-800">Open Payable</div>
                  <div className="text-sm font-semibold font-mono text-amber-900">{formatMoney(statementSupplier.balance, store.currency)}</div>
                </div>
                <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg">
                  <div className="text-[10px] text-slate-500">Credit / Advance</div>
                  <div className="text-sm font-semibold font-mono text-teal-800">{formatMoney(statementSupplier.creditBalance ?? 0, store.currency)}</div>
                </div>
              </div>
              <div className="border border-slate-200 rounded-lg overflow-x-auto">
                <table className="w-full text-[11px]">
                  <thead className="bg-slate-50 border-b border-slate-200 text-slate-500">
                    <tr>
                      <th className="text-left px-3 py-2 font-medium">Date</th>
                      <th className="text-left px-3 py-2 font-medium">Ref</th>
                      <th className="text-left px-3 py-2 font-medium">Type</th>
                      <th className="text-right px-3 py-2 font-medium">Purchase (+)</th>
                      <th className="text-right px-3 py-2 font-medium">Paid (-)</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {statementData.rows.length === 0 ? (
                      <tr>
                        <td colSpan={5} className="py-8 text-center text-slate-400">
                          No purchase or payment history yet.
                        </td>
                      </tr>
                    ) : (
                      statementData.rows.map((r, i) => (
                        <tr key={i} className={r.voided ? 'text-slate-400 line-through' : ''}>
                          <td className="px-3 py-2 tabular-nums whitespace-nowrap">{r.date}</td>
                          <td className="px-3 py-2 font-mono">{r.ref}</td>
                          <td className="px-3 py-2">{r.kind} {r.voided ? '(VOIDED)' : ''}</td>
                          <td className="px-3 py-2 text-right font-mono tabular-nums">
                            {r.debit > 0 ? formatMoney(r.debit, store.currency) : '—'}
                          </td>
                          <td className="px-3 py-2 text-right font-mono tabular-nums text-emerald-700">
                            {r.credit > 0 ? formatMoney(r.credit, store.currency) : '—'}
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </div>
            <div className="px-5 py-3 border-t border-slate-200 flex justify-end">
              <button onClick={() => setStatementSupplier(null)} className="px-4 py-2 text-xs border border-slate-200 rounded-lg cursor-pointer">
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Void / Reversal Modal */}
      {voidingPayment && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
          <form onSubmit={handleConfirmVoid} className="bg-white border border-slate-200 rounded-xl w-full max-w-md overflow-hidden shadow-xl">
            <div className="px-5 py-4 border-b border-red-200 bg-red-50 flex items-center justify-between">
              <h3 className="text-sm font-semibold text-red-900">
                Void / Reverse {voidingPayment.paymentNo}
              </h3>
              <button type="button" onClick={() => setVoidingPayment(null)} className="cursor-pointer"><X className="w-4 h-4 text-red-700" /></button>
            </div>
            <div className="p-5 space-y-3 text-xs">
              <p className="text-slate-700">
                This non-destructive reversal marks <strong>{voidingPayment.paymentNo}</strong> as{' '}
                <strong>VOIDED</strong>, restores{' '}
                <strong className="font-mono">{formatMoney(voidingPayment.totalAmount, store.currency)}</strong>{' '}
                to <strong>{voidingPayment.supplierName}</strong>'s payable balance, and reopens allocated invoices.
              </p>
              {voidOrigShiftClosed && (
                <div className="p-3 bg-amber-50 border border-amber-200 rounded-lg space-y-2 text-[11px] text-amber-900">
                  <div>
                    Original shift is already <strong>closed</strong> (Z-Report stays locked).
                  </div>
                  {activeShift ? (
                    <label className="flex items-start gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={refundIntoCurrentDrawer}
                        onChange={(e) => setRefundIntoCurrentDrawer(e.target.checked)}
                        className="mt-0.5"
                      />
                      <span>
                        Return <strong className="font-mono">{formatMoney(voidingPayment.cashFromDrawer, store.currency)}</strong> cash into the currently open shift as a Reversal Pay In.
                      </span>
                    </label>
                  ) : (
                    <div>No shift is open right now; cash reversal will be noted as Safe / Bank return.</div>
                  )}
                </div>
              )}
              <div>
                <label className="block text-slate-600 mb-1">Reversal Reason (min 5 chars) *</label>
                <textarea
                  required
                  minLength={5}
                  rows={2}
                  value={voidReason}
                  onChange={(e) => setVoidReason(e.target.value)}
                  placeholder="e.g. Entered wrong transfer ref / duplicate payment"
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg"
                />
              </div>
            </div>
            <div className="px-5 py-3.5 border-t border-slate-200 flex justify-end gap-2">
              <button type="button" onClick={() => setVoidingPayment(null)} className="px-4 py-2 text-xs border border-slate-200 rounded-lg cursor-pointer">Cancel</button>
              <button
                type="submit"
                disabled={busyVoid || voidReason.trim().length < 5}
                className="px-4 py-2 text-xs font-medium text-white bg-red-600 hover:bg-red-700 disabled:opacity-50 rounded-lg cursor-pointer"
              >
                {busyVoid ? 'Reversing...' : 'Confirm Void & Reverse'}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
