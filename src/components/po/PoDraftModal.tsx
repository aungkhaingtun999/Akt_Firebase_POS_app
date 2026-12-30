import { useMemo, useState } from 'react';
import { AlertTriangle, ClipboardList, Plus, Trash2, X } from 'lucide-react';
import { formatMoney, todayIsoDate } from '../../lib/format';
import {
  PO_COST_POLICY_LABELS,
  computePoTotals,
  createStagedPoLine,
  type PoCostPolicy,
  type PurchaseOrder,
  type PurchaseOrderLine,
} from '../../lib/purchaseOrder';
import { createPoDraft, updatePoDraft } from '../../services/purchaseOrderService';
import type { ApprovalActor, Product, StoreSettings, Supplier, Warehouse } from '../../types/erp';

interface PoDraftModalProps {
  store: StoreSettings;
  suppliers: Supplier[];
  warehouses: Warehouse[];
  products: Product[];
  maker: ApprovalActor;
  editingPo?: PurchaseOrder | null;
  onClose: () => void;
  onSaved: (message: string) => void;
}

export function PoDraftModal({
  store,
  suppliers,
  warehouses,
  products,
  maker,
  editingPo,
  onClose,
  onSaved,
}: PoDraftModalProps) {
  const [supplierId, setSupplierId] = useState(editingPo?.supplierId || suppliers[0]?.id || '');
  const [warehouseId, setWarehouseId] = useState(
    editingPo?.warehouseId || warehouses.find((w) => w.isDefault)?.id || warehouses[0]?.id || 'wh_main',
  );
  const [costPolicy, setCostPolicy] = useState<PoCostPolicy>(editingPo?.costPolicy || 'wac');
  const [expectedDate, setExpectedDate] = useState(editingPo?.expectedDate || todayIsoDate());
  const [note, setNote] = useState(editingPo?.note || '');
  const [lines, setLines] = useState<PurchaseOrderLine[]>(() =>
    editingPo ? editingPo.items.map((l) => ({ ...l })) : [],
  );
  const [selectedProductId, setSelectedProductId] = useState('');
  const [customSku, setCustomSku] = useState('');
  const [customName, setCustomName] = useState('');
  const [customCost, setCustomCost] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const totals = useMemo(() => computePoTotals(lines), [lines]);

  const handleAddProduct = () => {
    const product = products.find((p) => p.id === selectedProductId);
    if (!product) return;
    setError(null);
    const existing = lines.find((l) => l.productId === product.id);
    if (existing) {
      setLines((prev) =>
        prev.map((l) =>
          l.lineId === existing.lineId
            ? { ...l, orderedQty: l.orderedQty + 1, receivedQty: l.orderedQty + 1 }
            : l,
        ),
      );
    } else {
      setLines((prev) => [
        ...prev,
        createStagedPoLine({
          product,
          orderedQty: 1,
          unitCostOrdered: product.lastCost || 0,
        }),
      ]);
    }
    setSelectedProductId('');
  };

  const handleAddNewItem = () => {
    if (!customName.trim()) {
      setError('Enter a name for the new/unlisted item.');
      return;
    }
    setError(null);
    setLines((prev) => [
      ...prev,
      createStagedPoLine({
        sku: customSku.trim() || `NEW-${Date.now().toString().slice(-4)}`,
        productName: customName.trim(),
        unit: 'pcs',
        orderedQty: 1,
        unitCostOrdered: Math.max(0, Number(customCost) || 0),
      }),
    ]);
    setCustomSku('');
    setCustomName('');
    setCustomCost('');
  };

  const updateLine = (lineId: string, patch: Partial<PurchaseOrderLine>) => {
    setLines((prev) =>
      prev.map((l) => {
        if (l.lineId !== lineId) return l;
        const next = { ...l, ...patch };
        if (patch.orderedQty !== undefined) {
          next.receivedQty = Math.max(0, Number(patch.orderedQty) || 0);
        }
        if (patch.unitCostOrdered !== undefined) {
          next.unitCostReceived = Math.max(0, Number(patch.unitCostOrdered) || 0);
        }
        return next;
      }),
    );
  };

  const handleSave = async () => {
    setError(null);
    const supplier = suppliers.find((s) => s.id === supplierId);
    const warehouse = warehouses.find((w) => w.id === warehouseId);
    if (!supplier || !warehouse) {
      setError('Please select a supplier and warehouse.');
      return;
    }
    if (!lines.length) {
      setError('Add at least one item to the Purchase Order draft.');
      return;
    }
    setSaving(true);
    try {
      if (editingPo) {
        await updatePoDraft({
          storeId: store.id,
          poId: editingPo.id,
          items: lines,
          costPolicy,
          expectedDate,
          note,
          actor: maker,
        });
        onSaved(`Updated PO Draft ${editingPo.poNumber} (no stock mutated).`);
      } else {
        const { poNumber } = await createPoDraft({
          storeId: store.id,
          supplier,
          warehouse,
          currency: store.currency,
          items: lines,
          costPolicy,
          sourceType: 'manual',
          expectedDate,
          note,
          maker,
        });
        onSaved(`Created PO Draft ${poNumber} (no stock mutated).`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save PO draft.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4 backdrop-blur-xs">
      <div className="flex max-h-[92vh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xl">
        <div className="flex items-center justify-between border-b border-slate-200 px-6 py-4">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-slate-100 text-slate-800">
              <ClipboardList className="h-5 w-5" />
            </div>
            <div>
              <h2 className="text-lg font-bold text-slate-900">
                {editingPo ? `Edit PO Draft — ${editingPo.poNumber}` : 'Create New PO Draft'}
              </h2>
              <p className="text-xs text-slate-500">
                Strict No-Stock-On-Create Guard: saving drafts or approvals never modifies inventory quantities.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-2 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto px-6 py-5 space-y-4">
          {error && (
            <div className="flex items-center gap-2 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700">
              <AlertTriangle className="h-4 w-4 shrink-0" />
              <span>{error}</span>
            </div>
          )}

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <label className="block text-xs font-medium text-slate-600">
              Supplier
              <select
                value={supplierId}
                disabled={Boolean(editingPo)}
                onChange={(e) => setSupplierId(e.target.value)}
                className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm disabled:bg-slate-100"
              >
                {suppliers.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="block text-xs font-medium text-slate-600">
              Warehouse
              <select
                value={warehouseId}
                disabled={Boolean(editingPo)}
                onChange={(e) => setWarehouseId(e.target.value)}
                className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm disabled:bg-slate-100"
              >
                {warehouses.map((w) => (
                  <option key={w.id} value={w.id}>
                    {w.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="block text-xs font-medium text-slate-600">
              Cost Policy
              <select
                value={costPolicy}
                onChange={(e) => setCostPolicy(e.target.value as PoCostPolicy)}
                className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
              >
                <option value="wac">{PO_COST_POLICY_LABELS.wac}</option>
                <option value="last_cost">{PO_COST_POLICY_LABELS.last_cost}</option>
              </select>
            </label>
            <label className="block text-xs font-medium text-slate-600">
              Expected Date
              <input
                type="date"
                value={expectedDate}
                onChange={(e) => setExpectedDate(e.target.value)}
                className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
              />
            </label>
          </div>

          {/* Add Catalog Product */}
          <div className="flex flex-wrap items-end gap-2 rounded-xl border border-slate-200 bg-slate-50 p-3">
            <label className="flex-1 min-w-[220px] block text-[11px] font-semibold text-slate-600">
              Add Existing Catalog Product
              <select
                value={selectedProductId}
                onChange={(e) => setSelectedProductId(e.target.value)}
                className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-2.5 py-2 text-xs"
              >
                <option value="">— Select product —</option>
                {products.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.sku} · {p.name} (Stock: {p.stock}, Cost: {formatMoney(p.lastCost, store.currency)})
                  </option>
                ))}
              </select>
            </label>
            <button
              type="button"
              disabled={!selectedProductId}
              onClick={handleAddProduct}
              className="inline-flex items-center gap-1 rounded-lg bg-slate-900 px-3 py-2 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-40"
            >
              <Plus className="h-3.5 w-3.5" />
              Add Line
            </button>
          </div>

          {/* Add New/Unlisted Item */}
          <div className="grid grid-cols-1 gap-2 rounded-xl border border-dashed border-amber-300 bg-amber-50/50 p-3 sm:grid-cols-12 sm:items-end">
            <label className="sm:col-span-3 block text-[11px] font-semibold text-amber-800">
              New Item SKU
              <input
                type="text"
                value={customSku}
                onChange={(e) => setCustomSku(e.target.value)}
                placeholder="Optional SKU"
                className="mt-1 w-full rounded-lg border border-amber-300 bg-white px-2.5 py-1.5 text-xs"
              />
            </label>
            <label className="sm:col-span-5 block text-[11px] font-semibold text-amber-800">
              New Product Name (Flagged)
              <input
                type="text"
                value={customName}
                onChange={(e) => setCustomName(e.target.value)}
                placeholder="Unlisted item name"
                className="mt-1 w-full rounded-lg border border-amber-300 bg-white px-2.5 py-1.5 text-xs"
              />
            </label>
            <label className="sm:col-span-2 block text-[11px] font-semibold text-amber-800">
              Est. Cost
              <input
                type="number"
                min={0}
                value={customCost}
                onChange={(e) => setCustomCost(e.target.value)}
                placeholder="0"
                className="mt-1 w-full rounded-lg border border-amber-300 bg-white px-2.5 py-1.5 text-xs"
              />
            </label>
            <button
              type="button"
              onClick={handleAddNewItem}
              className="sm:col-span-2 rounded-lg bg-amber-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-amber-700"
            >
              + New Flag
            </button>
          </div>

          {/* Lines Table */}
          <div className="overflow-x-auto rounded-xl border border-slate-200">
            <table className="w-full text-left text-xs">
              <thead className="bg-slate-100 text-[11px] font-semibold uppercase text-slate-600">
                <tr>
                  <th className="px-3 py-2">Item</th>
                  <th className="px-2 py-2 text-right">Ordered Qty</th>
                  <th className="px-2 py-2 text-right">Unit Cost ({store.currency})</th>
                  <th className="px-2 py-2 text-right">Line Total</th>
                  <th className="px-2 py-2"></th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {lines.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="px-3 py-6 text-center text-slate-400">
                      No line items added yet.
                    </td>
                  </tr>
                ) : (
                  lines.map((ln) => (
                    <tr key={ln.lineId}>
                      <td className="px-3 py-2">
                        <div className="font-semibold text-slate-900">{ln.productName}</div>
                        <div className="text-[11px] text-slate-500">
                          <span className="font-mono">{ln.sku}</span>
                          {ln.isNewProduct && (
                            <span className="ml-1.5 rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-bold text-amber-800">
                              NEW
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="px-2 py-2 text-right">
                        <input
                          type="number"
                          min={1}
                          value={ln.orderedQty}
                          onChange={(e) =>
                            updateLine(ln.lineId, { orderedQty: Math.max(1, Number(e.target.value) || 1) })
                          }
                          className="w-20 rounded border border-slate-300 px-2 py-1 text-right text-xs font-semibold"
                        />
                      </td>
                      <td className="px-2 py-2 text-right">
                        <input
                          type="number"
                          min={0}
                          value={ln.unitCostOrdered}
                          onChange={(e) =>
                            updateLine(ln.lineId, { unitCostOrdered: Math.max(0, Number(e.target.value) || 0) })
                          }
                          className="w-28 rounded border border-slate-300 px-2 py-1 text-right text-xs"
                        />
                      </td>
                      <td className="px-2 py-2 text-right font-semibold text-slate-900">
                        {formatMoney(ln.orderedQty * ln.unitCostOrdered, store.currency)}
                      </td>
                      <td className="px-2 py-2 text-center">
                        <button
                          type="button"
                          onClick={() => setLines((prev) => prev.filter((x) => x.lineId !== ln.lineId))}
                          className="rounded p-1 text-rose-500 hover:bg-rose-50"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>

          <label className="block text-xs font-medium text-slate-600">
            Order Note
            <input
              type="text"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="Delivery instructions, payment terms..."
              className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
            />
          </label>
        </div>

        <div className="flex items-center justify-between border-t border-slate-200 bg-slate-50 px-6 py-4">
          <div className="text-sm font-bold text-slate-900">
            Ordered Total: {formatMoney(totals.orderedTotal, store.currency)}
            <span className="ml-2 text-xs font-normal text-slate-500">
              ({totals.totalOrderedUnits} units · zero stock changed)
            </span>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={saving || !lines.length}
              onClick={() => void handleSave()}
              className="rounded-lg bg-slate-900 px-5 py-2 text-sm font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
            >
              {saving ? 'Saving...' : editingPo ? 'Update Draft' : 'Save PO Draft'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
