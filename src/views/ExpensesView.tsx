import { useMemo, useState } from 'react';
import { Download, Pencil, Plus, Trash2 } from 'lucide-react';
import { useCriticalAction } from '../components/CriticalActionModal';
import {
  PAYMENT_METHOD_LABELS,
  exportToCsv,
  formatMoney,
  todayIsoDate,
} from '../lib/format';
import { useReadOnly } from '../lib/readOnly';
import { removeExpense, saveExpense } from '../services/erpAdvancedService';
import type { Expense, ExpenseCategory, StoreSettings } from '../types/erp';

interface ExpensesViewProps {
  store: StoreSettings;
  expenses: Expense[];
}

const CATEGORIES: ExpenseCategory[] = [
  'rent',
  'salary',
  'utility',
  'delivery',
  'marketing',
  'packaging',
  'other',
];

const PAYMENT_OPTIONS: Expense['paymentMethod'][] = [
  'cash',
  'kbzpay',
  'wavepay',
  'ayapay',
  'cbpay',
  'bank',
];

export function ExpensesView({ store, expenses }: ExpensesViewProps) {
  const confirmAction = useCriticalAction();
  const readOnly = useReadOnly();
  const [filterCat, setFilterCat] = useState<'all' | ExpenseCategory>('all');
  const [editingId, setEditingId] = useState<string | undefined>();
  const [category, setCategory] = useState<ExpenseCategory>('rent');
  const [title, setTitle] = useState('');
  const [amount, setAmount] = useState('');
  const [expenseDate, setExpenseDate] = useState(todayIsoDate());
  const [paymentMethod, setPaymentMethod] = useState<Expense['paymentMethod']>('cash');
  const [note, setNote] = useState('');
  const [saving, setSaving] = useState(false);

  const filtered = useMemo(() => {
    const rows =
      filterCat === 'all' ? expenses : expenses.filter((e) => e.category === filterCat);
    return [...rows].sort((a, b) => b.expenseDate.localeCompare(a.expenseDate));
  }, [expenses, filterCat]);

  const totalAmount = useMemo(
    () => filtered.reduce((acc, e) => acc + e.amount, 0),
    [filtered],
  );

  const thisMonthPrefix = todayIsoDate().slice(0, 7);
  const thisMonthTotal = useMemo(
    () =>
      expenses
        .filter((e) => e.expenseDate.startsWith(thisMonthPrefix))
        .reduce((acc, e) => acc + e.amount, 0),
    [expenses, thisMonthPrefix],
  );

  const resetForm = () => {
    setEditingId(undefined);
    setCategory('rent');
    setTitle('');
    setAmount('');
    setExpenseDate(todayIsoDate());
    setPaymentMethod('cash');
    setNote('');
  };

  const handleEdit = (exp: Expense) => {
    setEditingId(exp.id);
    setCategory(exp.category);
    setTitle(exp.title);
    setAmount(String(exp.amount));
    setExpenseDate(exp.expenseDate);
    setPaymentMethod(exp.paymentMethod);
    setNote(exp.note ?? '');
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (readOnly) return;
    const numericAmount = Number(amount);
    if (!title.trim() || !Number.isFinite(numericAmount) || numericAmount <= 0) return;
    if (editingId) {
      const prev = expenses.find((x) => x.id === editingId);
      const check = await confirmAction({
        severity: 'warning',
        title: `Modify Expense: ${prev?.title ?? title}`,
        description: 'Editing an existing expense changes historical profit & loss figures. Explain why this entry is being corrected.',
        target: prev?.title ?? title,
        action: 'UPDATE_EXPENSE',
        entity: 'expense',
        storeId: store.id,
        beforeAfter: prev
          ? `amount: ${formatMoney(prev.amount, store.currency)} → ${formatMoney(numericAmount, store.currency)}, category: ${prev.category} → ${category}`
          : `amount: ${formatMoney(numericAmount, store.currency)}`,
        confirmLabel: 'Confirm Expense Edit',
      });
      if (!check.confirmed) return;
    }
    setSaving(true);
    try {
      await saveExpense(store.id, {
        id: editingId,
        category,
        title,
        amount: numericAmount,
        expenseDate,
        paymentMethod,
        note,
      });
      resetForm();
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (exp: Expense) => {
    if (readOnly) return;
    const check = await confirmAction({
      severity: 'critical',
      title: `Delete Expense: ${exp.title}`,
      description: 'Deleting this expense removes it permanently and increases recorded net profit.',
      target: `${exp.title} (${exp.expenseDate})`,
      action: 'DELETE_EXPENSE',
      entity: 'expense',
      storeId: store.id,
      beforeAfter: `amount=${formatMoney(exp.amount, store.currency)}, category=${exp.category} → DELETED`,
      requireKeyword: 'DELETE',
      confirmLabel: 'Delete Expense',
    });
    if (!check.confirmed) return;
    await removeExpense(store.id, exp);
    if (editingId === exp.id) resetForm();
  };

  return (
    <div className="space-y-5">
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <div className="bg-white border border-slate-200 rounded-xl p-5">
          <div className="text-xs text-slate-500">This Month Expenses</div>
          <div className="text-xl font-semibold text-slate-900 font-mono tabular-nums mt-1">
            {formatMoney(thisMonthTotal, store.currency)}
          </div>
        </div>
        <div className="bg-white border border-slate-200 rounded-xl p-5">
          <div className="text-xs text-slate-500">Filtered Total</div>
          <div className="text-xl font-semibold text-teal-700 font-mono tabular-nums mt-1">
            {formatMoney(totalAmount, store.currency)}
          </div>
        </div>
        <div className="bg-white border border-slate-200 rounded-xl p-5">
          <div className="text-xs text-slate-500">Recorded Entries</div>
          <div className="text-xl font-semibold text-slate-900 font-mono tabular-nums mt-1">
            {filtered.length}
          </div>
        </div>
      </div>

      {!readOnly && (
        <form
          onSubmit={handleSubmit}
          className="bg-white border border-slate-200 rounded-xl p-5 space-y-4 text-xs"
        >
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-semibold text-slate-900">
            {editingId ? 'Edit Expense Entry' : 'Record Operating Expense'}
          </h2>
          {editingId && (
            <button
              type="button"
              onClick={resetForm}
              className="text-xs text-slate-500 hover:text-slate-800 cursor-pointer"
            >
              Cancel Edit
            </button>
          )}
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-3">
          <div>
            <label className="block text-slate-600 mb-1">Category</label>
            <select
              value={category}
              onChange={(e) => setCategory(e.target.value as ExpenseCategory)}
              className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg capitalize"
            >
              {CATEGORIES.map((c) => (
                <option key={c} value={c} className="capitalize">
                  {c}
                </option>
              ))}
            </select>
          </div>
          <div className="lg:col-span-2">
            <label className="block text-slate-600 mb-1">Description *</label>
            <input
              required
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="e.g. Shop Electricity Bill"
              className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg"
            />
          </div>
          <div>
            <label className="block text-slate-600 mb-1">Amount ({store.currency}) *</label>
            <input
              required
              type="number"
              min={1}
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              placeholder="0"
              className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg font-mono"
            />
          </div>
          <div>
            <label className="block text-slate-600 mb-1">Date</label>
            <input
              required
              type="date"
              value={expenseDate}
              onChange={(e) => setExpenseDate(e.target.value)}
              className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg"
            />
          </div>
          <div>
            <label className="block text-slate-600 mb-1">Method</label>
            <select
              value={paymentMethod}
              onChange={(e) => setPaymentMethod(e.target.value as Expense['paymentMethod'])}
              className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg"
            >
              {PAYMENT_OPTIONS.map((m) => (
                <option key={m} value={m}>
                  {PAYMENT_METHOD_LABELS[m]}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="flex flex-col sm:flex-row gap-3 items-stretch sm:items-end">
          <div className="flex-1">
            <label className="block text-slate-600 mb-1">Note (optional)</label>
            <input
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="Receipt number or payee details"
              className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg"
            />
          </div>
          <button
            type="submit"
            disabled={saving}
            className="inline-flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-lg cursor-pointer shrink-0"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>{saving ? 'Saving...' : editingId ? 'Update Expense' : 'Add Expense'}</span>
          </button>
        </div>
      </form>
      )}

      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        <div className="px-5 py-3.5 border-b border-slate-200 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              onClick={() => setFilterCat('all')}
              className={`px-2.5 py-1 text-xs rounded-md border cursor-pointer ${
                filterCat === 'all'
                  ? 'bg-slate-900 border-slate-900 text-white'
                  : 'bg-white border-slate-200 text-slate-600'
              }`}
            >
              All
            </button>
            {CATEGORIES.map((c) => (
              <button
                key={c}
                onClick={() => setFilterCat(c)}
                className={`px-2.5 py-1 text-xs rounded-md border capitalize cursor-pointer ${
                  filterCat === c
                    ? 'bg-teal-700 border-teal-700 text-white'
                    : 'bg-white border-slate-200 text-slate-600'
                }`}
              >
                {c}
              </button>
            ))}
          </div>
          <button
            onClick={() =>
              exportToCsv(
                `akt_a_ss_expenses_${todayIsoDate()}.csv`,
                ['Date', 'Category', 'Title', 'Method', 'Amount', 'Note'],
                filtered.map((e) => [
                  e.expenseDate,
                  e.category,
                  e.title,
                  PAYMENT_METHOD_LABELS[e.paymentMethod],
                  e.amount,
                  e.note ?? '',
                ]),
              )
            }
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 border border-slate-200 rounded-lg hover:bg-slate-50 cursor-pointer shrink-0"
          >
            <Download className="w-3.5 h-3.5" />
            <span>Export CSV</span>
          </button>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead className="bg-slate-50 border-b border-slate-200 text-slate-500">
              <tr>
                <th className="text-left px-4 py-2.5 font-medium">Date</th>
                <th className="text-left px-4 py-2.5 font-medium">Category</th>
                <th className="text-left px-4 py-2.5 font-medium">Description</th>
                <th className="text-left px-4 py-2.5 font-medium">Method</th>
                <th className="text-right px-4 py-2.5 font-medium">Amount</th>
                <th className="text-right px-4 py-2.5 font-medium">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {filtered.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-4 py-10 text-center text-slate-400">
                    No operating expenses recorded yet.
                  </td>
                </tr>
              ) : (
                filtered.map((exp) => (
                  <tr key={exp.id} className="hover:bg-slate-50">
                    <td className="px-4 py-2.5 font-mono text-slate-600">{exp.expenseDate}</td>
                    <td className="px-4 py-2.5 capitalize text-slate-700">{exp.category}</td>
                    <td className="px-4 py-2.5">
                      <div className="font-medium text-slate-900">{exp.title}</div>
                      {exp.note && <div className="text-[11px] text-slate-400">{exp.note}</div>}
                    </td>
                    <td className="px-4 py-2.5 text-slate-600">
                      {PAYMENT_METHOD_LABELS[exp.paymentMethod]}
                    </td>
                    <td className="px-4 py-2.5 text-right font-mono tabular-nums font-medium text-slate-900">
                      {formatMoney(exp.amount, store.currency)}
                    </td>
                    <td className="px-4 py-2.5 text-right">
                      {readOnly ? (
                        <span className="text-[11px] text-slate-400">View only</span>
                      ) : (
                        <div className="inline-flex items-center gap-1">
                          <button
                            onClick={() => handleEdit(exp)}
                            className="p-1 text-slate-400 hover:text-teal-700 cursor-pointer"
                            aria-label="Edit expense"
                          >
                            <Pencil className="w-3.5 h-3.5" />
                          </button>
                          <button
                            onClick={() => void handleDelete(exp)}
                            className="p-1 text-slate-400 hover:text-red-600 cursor-pointer"
                            aria-label="Delete expense"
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
    </div>
  );
}
