import { useState } from 'react';
import { Banknote, Pencil, Plus, Trash2, X } from 'lucide-react';
import { useCriticalAction } from '../components/CriticalActionModal';
import { formatMoney } from '../lib/format';
import { useReadOnly } from '../lib/readOnly';
import {
  removeCustomer,
  removeSupplier,
  saveCustomer,
  saveSupplier,
  settleCustomerBalance,
  settleSupplierBalance,
} from '../services/erpService';
import type {
  Customer,
  CustomerTier,
  StoreSettings,
  Supplier,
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
}

export function SuppliersView({ store, suppliers }: SuppliersViewProps) {
  const confirmAction = useCriticalAction();
  const readOnly = useReadOnly();
  const [showForm, setShowForm] = useState(false);
  const [editing, setEditing] = useState<Supplier | null>(null);
  const [form, setForm] = useState({ name: '', contactName: '', phone: '', address: '' });
  const [settling, setSettling] = useState<Supplier | null>(null);
  const [payAmount, setPayAmount] = useState('');

  const openNew = () => {
    setEditing(null);
    setForm({ name: '', contactName: '', phone: '', address: '' });
    setShowForm(true);
  };

  const openEdit = (s: Supplier) => {
    setEditing(s);
    setForm({
      name: s.name,
      contactName: s.contactName ?? '',
      phone: s.phone ?? '',
      address: s.address ?? '',
    });
    setShowForm(true);
  };

  const submitForm = async (e: React.FormEvent) => {
    e.preventDefault();
    if (readOnly) return;
    await saveSupplier(store.id, { id: editing?.id, ...form });
    setShowForm(false);
  };

  const submitSettle = async (e: React.FormEvent) => {
    e.preventDefault();
    if (readOnly || !settling) return;
    const amount = Number(payAmount) || 0;
    const nextBal = Math.max(0, settling.balance - amount);
    const check = await confirmAction({
      severity: 'warning',
      title: `Pay Supplier Balance: ${settling.name}`,
      description: 'Confirm the payout amount before reducing the supplier payable balance.',
      target: settling.name,
      action: 'SETTLE_SUPPLIER_BALANCE',
      entity: 'supplier',
      storeId: store.id,
      beforeAfter: `payable: ${formatMoney(settling.balance, store.currency)} → ${formatMoney(nextBal, store.currency)} (-${formatMoney(amount, store.currency)})`,
      confirmLabel: 'Confirm Supplier Payment',
    });
    if (!check.confirmed) return;
    await settleSupplierBalance(store.id, settling, amount);
    setSettling(null);
    setPayAmount('');
  };

  return (
    <div className="space-y-4">
      <div className="bg-white border border-slate-200 rounded-xl p-4 flex items-center justify-between">
        <div>
          <h2 className="text-sm font-semibold text-slate-900">Suppliers</h2>
          <p className="text-xs text-slate-500">Manage vendors, contacts, total purchases, and payable balances.</p>
        </div>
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

      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-medium text-slate-500">
                <th className="text-left px-4 py-2.5">Company</th>
                <th className="text-left px-4 py-2.5">Contact</th>
                <th className="text-left px-4 py-2.5">Phone</th>
                <th className="text-right px-4 py-2.5">Total Purchased</th>
                <th className="text-right px-4 py-2.5">Payable</th>
                <th className="text-right px-4 py-2.5">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {suppliers.length === 0 ? (
                <tr>
                  <td colSpan={6} className="py-12 text-center text-xs text-slate-500">
                    No suppliers yet.
                  </td>
                </tr>
              ) : (
                suppliers.map((s) => (
                  <tr key={s.id} className="hover:bg-slate-50/70">
                    <td className="px-4 py-3 text-xs font-medium text-slate-900">
                      <div>{s.name}</div>
                      {s.address && <div className="text-[11px] text-slate-500 font-normal">{s.address}</div>}
                    </td>
                    <td className="px-4 py-3 text-xs text-slate-600">{s.contactName || '—'}</td>
                    <td className="px-4 py-3 font-mono text-xs text-slate-600">{s.phone || '—'}</td>
                    <td className="px-4 py-3 text-right font-mono text-xs tabular-nums text-slate-900">
                      {formatMoney(s.totalPurchased, store.currency)}
                    </td>
                    <td
                      className={`px-4 py-3 text-right font-mono text-xs tabular-nums font-medium ${
                        s.balance > 0 ? 'text-amber-700' : 'text-slate-500'
                      }`}
                    >
                      {formatMoney(s.balance, store.currency)}
                    </td>
                    <td className="px-4 py-3 text-right">
                      {readOnly ? (
                        <span className="text-[11px] text-slate-400">View only</span>
                      ) : (
                        <div className="inline-flex items-center gap-1">
                          {s.balance > 0 && (
                            <button
                              onClick={() => {
                                setSettling(s);
                                setPayAmount(String(s.balance));
                              }}
                              title="Pay supplier"
                              className="p-1.5 text-teal-700 hover:bg-teal-50 rounded cursor-pointer"
                            >
                              <Banknote className="w-3.5 h-3.5" />
                            </button>
                          )}
                          <button onClick={() => openEdit(s)} className="p-1.5 text-slate-500 hover:text-slate-900 rounded cursor-pointer">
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
              <h3 className="text-sm font-semibold">{editing ? 'Edit Supplier' : 'Add Supplier'}</h3>
              <button type="button" onClick={() => setShowForm(false)} className="cursor-pointer"><X className="w-4 h-4" /></button>
            </div>
            <div className="p-5 space-y-3 text-xs">
              <input required placeholder="Company name *" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg" />
              <input placeholder="Contact person" value={form.contactName} onChange={(e) => setForm({ ...form, contactName: e.target.value })} className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg" />
              <input placeholder="Phone" value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg font-mono" />
              <input placeholder="Address" value={form.address} onChange={(e) => setForm({ ...form, address: e.target.value })} className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg" />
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
              <h3 className="text-sm font-semibold">Pay Supplier Balance</h3>
              <button type="button" onClick={() => setSettling(null)} className="cursor-pointer"><X className="w-4 h-4" /></button>
            </div>
            <div className="p-5 space-y-3 text-xs">
              <p className="text-slate-600">Payable to {settling.name}: <span className="font-mono font-semibold">{formatMoney(settling.balance, store.currency)}</span>.</p>
              <input type="number" min={1} max={settling.balance} required value={payAmount} onChange={(e) => setPayAmount(e.target.value)} className="w-full px-3 py-2 font-mono bg-slate-50 border border-slate-200 rounded-lg" />
            </div>
            <div className="px-5 py-3.5 border-t border-slate-200 flex justify-end gap-2">
              <button type="button" onClick={() => setSettling(null)} className="px-4 py-2 text-xs border border-slate-200 rounded-lg cursor-pointer">Cancel</button>
              <button type="submit" className="px-4 py-2 text-xs text-white bg-teal-700 rounded-lg cursor-pointer">Pay</button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
