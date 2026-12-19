import { useState } from 'react';
import { Plus, Trash2, X } from 'lucide-react';
import { formatMoney } from '../lib/format';
import { useReadOnly } from '../lib/readOnly';
import { receivePurchase } from '../services/erpService';
import type {
  Product,
  Purchase,
  StoreSettings,
  Supplier,
  Warehouse,
} from '../types/erp';

interface PurchasesViewProps {
  store: StoreSettings;
  purchases: Purchase[];
  suppliers: Supplier[];
  warehouses: Warehouse[];
  products: Product[];
}

export function PurchasesView({
  store,
  purchases,
  suppliers,
  warehouses,
  products,
}: PurchasesViewProps) {
  const readOnly = useReadOnly();
  const [showModal, setShowModal] = useState(false);
  const [supplierId, setSupplierId] = useState(suppliers[0]?.id ?? '');
  const [warehouseId, setWarehouseId] = useState(
    warehouses.find((w) => w.isDefault)?.id ?? warehouses[0]?.id ?? 'wh_main',
  );
  const [lines, setLines] = useState<
    { productId: string; qty: number; unitCost: number; batchNo?: string; expiryDate?: string }[]
  >([]);
  const [paidInput, setPaidInput] = useState('');
  const [note, setNote] = useState('');
  const [saving, setSaving] = useState(false);

  const openModal = () => {
    setSupplierId(suppliers[0]?.id ?? '');
    setWarehouseId(warehouses.find((w) => w.isDefault)?.id ?? warehouses[0]?.id ?? 'wh_main');
    const first = products[0];
    setLines(
      first
        ? [{ productId: first.id, qty: 10, unitCost: first.lastCost, batchNo: '', expiryDate: '' }]
        : [],
    );
    setPaidInput('');
    setNote('');
    setShowModal(true);
  };

  const total = lines.reduce((acc, l) => acc + l.qty * l.unitCost, 0);

  const handleReceive = async (e: React.FormEvent) => {
    e.preventDefault();
    if (readOnly) return;
    const supplier = suppliers.find((s) => s.id === supplierId);
    const warehouse = warehouses.find((w) => w.id === warehouseId);
    if (!supplier || !warehouse || lines.length === 0) return;

    const validItems = lines
      .map((l) => {
        const product = products.find((p) => p.id === l.productId);
        return product
          ? {
              product,
              qty: l.qty,
              unitCost: l.unitCost,
              batchNo: l.batchNo?.trim() || undefined,
              expiryDate: l.expiryDate?.trim() || undefined,
            }
          : null;
      })
      .filter(
        (
          x,
        ): x is {
          product: Product;
          qty: number;
          unitCost: number;
          batchNo: string | undefined;
          expiryDate: string | undefined;
        } => x !== null,
      );

    if (validItems.length === 0) return;
    setSaving(true);
    try {
      await receivePurchase({
        storeId: store.id,
        supplier,
        warehouse,
        items: validItems,
        paidAmount: paidInput.trim() === '' ? total : Math.max(0, Number(paidInput) || 0),
        note,
      });
      setShowModal(false);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-4">
      <div className="bg-white border border-slate-200 rounded-xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold text-slate-900">Purchase Orders</h2>
          <p className="text-xs text-slate-500">
            Receiving stock creates a new {store.stockMethod ?? 'FIFO'} cost layer with optional batch & expiry dates.
          </p>
        </div>
        {!readOnly && (
          <button
            onClick={openModal}
            disabled={suppliers.length === 0 || products.length === 0}
            className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 disabled:opacity-50 rounded-lg whitespace-nowrap cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>Receive Purchase</span>
          </button>
        )}
      </div>

      {!readOnly && (suppliers.length === 0 || products.length === 0) && (
        <div className="bg-amber-50 border border-amber-200 rounded-xl p-4 text-xs text-amber-800">
          Add at least one supplier and one product before receiving a purchase order.
        </div>
      )}

      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-medium text-slate-500">
                <th className="text-left px-4 py-2.5">PO Number</th>
                <th className="text-left px-4 py-2.5">Date</th>
                <th className="text-left px-4 py-2.5">Supplier</th>
                <th className="text-right px-4 py-2.5">Items</th>
                <th className="text-left px-4 py-2.5">Payment</th>
                <th className="text-right px-4 py-2.5">Total</th>
                <th className="text-right px-4 py-2.5">Paid</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {purchases.length === 0 ? (
                <tr>
                  <td colSpan={7} className="py-14 text-center text-xs text-slate-500">
                    No purchase orders recorded yet.
                  </td>
                </tr>
              ) : (
                purchases.map((po) => (
                  <tr key={po.id} className="hover:bg-slate-50/70">
                    <td className="px-4 py-3 font-mono text-xs font-medium text-slate-900">
                      {po.poNumber}
                    </td>
                    <td className="px-4 py-3 text-xs text-slate-600 tabular-nums">
                      {po.purchaseDate}
                    </td>
                    <td className="px-4 py-3 text-xs text-slate-700">{po.supplierName || '—'}</td>
                    <td className="px-4 py-3 text-right font-mono text-xs tabular-nums text-slate-600">
                      {po.items.reduce((acc, i) => acc + i.qty, 0)}
                    </td>
                    <td className="px-4 py-3 text-xs capitalize font-medium">
                      <span
                        className={
                          po.paymentStatus === 'paid'
                            ? 'text-emerald-700'
                            : po.paymentStatus === 'partial'
                              ? 'text-amber-700'
                              : 'text-red-700'
                        }
                      >
                        {po.paymentStatus}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-right font-mono text-xs tabular-nums font-medium text-slate-900">
                      {formatMoney(po.total, store.currency)}
                    </td>
                    <td className="px-4 py-3 text-right font-mono text-xs tabular-nums text-slate-600">
                      {formatMoney(po.paidAmount, store.currency)}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {showModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
          <form
            onSubmit={handleReceive}
            className="bg-white border border-slate-200 rounded-xl w-full max-w-2xl max-h-[90vh] flex flex-col overflow-hidden"
          >
            <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between">
              <h3 className="text-sm font-semibold text-slate-900">Receive Purchase Order</h3>
              <button
                type="button"
                onClick={() => setShowModal(false)}
                className="p-1 text-slate-500 hover:text-slate-900 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-5 overflow-y-auto space-y-4 text-xs">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-slate-600 mb-1">Supplier *</label>
                  <select
                    required
                    value={supplierId}
                    onChange={(e) => setSupplierId(e.target.value)}
                    className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg"
                  >
                    {suppliers.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-slate-600 mb-1">Warehouse *</label>
                  <select
                    required
                    value={warehouseId}
                    onChange={(e) => setWarehouseId(e.target.value)}
                    className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg"
                  >
                    {warehouses.map((w) => (
                      <option key={w.id} value={w.id}>
                        {w.name}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <span className="font-medium text-slate-700">Order Items</span>
                  <button
                    type="button"
                    onClick={() => {
                      const p = products[0];
                      if (p) {
                        setLines([
                          ...lines,
                          { productId: p.id, qty: 1, unitCost: p.lastCost, batchNo: '', expiryDate: '' },
                        ]);
                      }
                    }}
                    className="text-xs font-medium text-teal-700 hover:text-teal-800 cursor-pointer"
                  >
                    + Add Line
                  </button>
                </div>
                {lines.map((line, idx) => (
                  <div key={idx} className="p-2.5 bg-slate-50/70 border border-slate-200 rounded-lg space-y-2">
                    <div className="grid grid-cols-12 gap-2 items-center">
                      <select
                        value={line.productId}
                        onChange={(e) => {
                          const p = products.find((item) => item.id === e.target.value);
                          setLines(
                            lines.map((l, i) =>
                              i === idx
                                ? {
                                    ...l,
                                    productId: e.target.value,
                                    unitCost: p?.lastCost ?? l.unitCost,
                                  }
                                : l,
                            ),
                          );
                        }}
                        className="col-span-6 px-2.5 py-2 bg-white border border-slate-200 rounded-lg"
                      >
                        {products.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.name}
                          </option>
                        ))}
                      </select>
                      <input
                        type="number"
                        min={1}
                        value={line.qty}
                        onChange={(e) =>
                          setLines(
                            lines.map((l, i) =>
                              i === idx
                                ? { ...l, qty: Math.max(1, Number(e.target.value) || 1) }
                                : l,
                            ),
                          )
                        }
                        className="col-span-2 px-2 py-2 font-mono text-right bg-white border border-slate-200 rounded-lg"
                      />
                      <input
                        type="number"
                        min={0}
                        value={line.unitCost}
                        onChange={(e) =>
                          setLines(
                            lines.map((l, i) =>
                              i === idx
                                ? { ...l, unitCost: Math.max(0, Number(e.target.value) || 0) }
                                : l,
                            ),
                          )
                        }
                        className="col-span-3 px-2 py-2 font-mono text-right bg-white border border-slate-200 rounded-lg"
                      />
                      <button
                        type="button"
                        onClick={() => setLines(lines.filter((_, i) => i !== idx))}
                        className="col-span-1 flex justify-center text-slate-400 hover:text-red-700 cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      <input
                        type="text"
                        placeholder="Batch / Lot No (optional)"
                        value={line.batchNo ?? ''}
                        onChange={(e) =>
                          setLines(
                            lines.map((l, i) => (i === idx ? { ...l, batchNo: e.target.value } : l)),
                          )
                        }
                        className="px-2.5 py-1.5 font-mono text-[11px] bg-white border border-slate-200 rounded-md"
                      />
                      <div className="flex items-center gap-1.5">
                        <span className="text-[10px] text-slate-500 shrink-0">Exp:</span>
                        <input
                          type="date"
                          value={line.expiryDate ?? ''}
                          onChange={(e) =>
                            setLines(
                              lines.map((l, i) =>
                                i === idx ? { ...l, expiryDate: e.target.value } : l,
                              ),
                            )
                          }
                          className="w-full px-2 py-1.5 font-mono text-[11px] bg-white border border-slate-200 rounded-md"
                        />
                      </div>
                    </div>
                  </div>
                ))}
              </div>

              <div className="grid grid-cols-2 gap-3 pt-2 border-t border-slate-200">
                <div>
                  <label className="block text-slate-600 mb-1">
                    Paid Amount (leave blank for full)
                  </label>
                  <input
                    type="number"
                    min={0}
                    max={total}
                    value={paidInput}
                    onChange={(e) => setPaidInput(e.target.value)}
                    placeholder={String(total)}
                    className="w-full px-3 py-2 font-mono bg-slate-50 border border-slate-200 rounded-lg"
                  />
                </div>
                <div>
                  <label className="block text-slate-600 mb-1">Note</label>
                  <input
                    value={note}
                    onChange={(e) => setNote(e.target.value)}
                    placeholder="Supplier invoice ref..."
                    className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg"
                  />
                </div>
              </div>

              <div className="flex justify-between items-center text-sm font-semibold">
                <span>PO Total</span>
                <span className="font-mono">{formatMoney(total, store.currency)}</span>
              </div>
            </div>
            <div className="px-5 py-3.5 border-t border-slate-200 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowModal(false)}
                className="px-4 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-lg cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={saving || lines.length === 0}
                className="px-4 py-2 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-lg cursor-pointer"
              >
                {saving ? 'Receiving...' : `Receive into ${store.stockMethod ?? 'FIFO'} Stock`}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
