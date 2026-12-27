import { useMemo, useState } from 'react';
import { Calculator, Pencil, Plus, Trash2, X } from 'lucide-react';
import { useCriticalAction } from '../components/CriticalActionModal';
import {
  BULK_FORMULA_OPTIONS,
  BULK_ROUNDING_OPTIONS,
  buildBulkPricingPreview,
  getTargetProductsForBulkPricing,
  type BulkPricingFormula,
  type BulkPricingScope,
  type BulkRoundingMode,
} from '../lib/bulkPricing';
import { submitBulkRetailPriceApproval } from '../services/approvalService';
import { formatMoney, todayIsoDate } from '../lib/format';
import { evaluateProductPrice } from '../lib/pricingEngine';
import { useReadOnly } from '../lib/readOnly';
import { removePricingRule, savePricingRule } from '../services/erpAdvancedService';
import type {
  ApprovalActor,
  Category,
  CustomerTier,
  PricingDiscountType,
  PricingRule,
  PricingRuleScope,
  PricingRuleType,
  PricingTier,
  Product,
  StoreSettings,
} from '../types/erp';

interface PricingViewProps {
  store: StoreSettings;
  rules: PricingRule[];
  products: Product[];
  categories: Category[];
  branchId: string;
  maker: ApprovalActor;
}

export function PricingView({ store, rules, products, categories, branchId, maker }: PricingViewProps) {
  const confirmAction = useCriticalAction();
  const readOnly = useReadOnly();
  const [showModal, setShowModal] = useState(false);
  const [editing, setEditing] = useState<PricingRule | null>(null);
  const [saving, setSaving] = useState(false);

  // Maker-side bulk retail pricing approval draft. This never writes product prices directly.
  const [bulkScope, setBulkScope] = useState<BulkPricingScope>('all');
  const [bulkCategoryId, setBulkCategoryId] = useState('');
  const [bulkSelectedIds, setBulkSelectedIds] = useState<string[]>([]);
  const [bulkFormula, setBulkFormula] = useState<BulkPricingFormula>('increase_pct');
  const [bulkFormulaValue, setBulkFormulaValue] = useState(10);
  const [bulkRounding, setBulkRounding] = useState<BulkRoundingMode>('none');
  const [bulkMinMargin, setBulkMinMargin] = useState(20);
  const [bulkOverrides, setBulkOverrides] = useState<Record<string, number | undefined>>({});
  const [bulkReason, setBulkReason] = useState('');
  const [bulkSubmitting, setBulkSubmitting] = useState(false);
  const [bulkError, setBulkError] = useState<string | null>(null);
  const [bulkNotice, setBulkNotice] = useState<string | null>(null);

  const bulkTargets = useMemo(
    () => getTargetProductsForBulkPricing({
      products,
      scope: bulkScope,
      categoryId: bulkCategoryId,
      selectedProductIds: bulkSelectedIds,
    }),
    [products, bulkScope, bulkCategoryId, bulkSelectedIds],
  );
  const bulkPreview = useMemo(
    () => buildBulkPricingPreview({
      products: bulkTargets,
      formula: bulkFormula,
      formulaValue: bulkFormulaValue,
      rounding: bulkRounding,
      minMarginPct: bulkMinMargin,
      manualOverrides: bulkOverrides,
    }),
    [bulkTargets, bulkFormula, bulkFormulaValue, bulkRounding, bulkMinMargin, bulkOverrides],
  );
  const bulkFormulaOption = BULK_FORMULA_OPTIONS.find((option) => option.value === bulkFormula) ?? BULK_FORMULA_OPTIONS[0];
  const bulkCanSubmit =
    !readOnly &&
    Boolean(branchId) &&
    bulkReason.trim().length >= 5 &&
    bulkPreview.summary.changedCount > 0 &&
    bulkPreview.summary.belowGuardrailCount === 0 &&
    bulkPreview.rows.length <= 100 &&
    Number.isFinite(bulkFormulaValue) &&
    Number.isFinite(bulkMinMargin) &&
    Object.values(bulkOverrides).every((value) => value === undefined || (Number.isFinite(value) && value >= 0 && value <= 1000000000)) &&
    bulkPreview.rows.every((row) => Number.isFinite(row.newPrice) && row.newPrice >= 0 && row.newPrice <= 1000000000);

  const toggleBulkProduct = (productId: string) => {
    setBulkSelectedIds((current) =>
      current.includes(productId)
        ? current.filter((id) => id !== productId)
        : [...current, productId],
    );
  };

  const handleBulkSubmit = async () => {
    if (!bulkCanSubmit || bulkSubmitting) return;
    setBulkSubmitting(true);
    setBulkError(null);
    setBulkNotice(null);
    try {
      const changedItems = bulkPreview.rows
        .filter((row) => row.changed)
        .map((row) => ({ product: row.product, nextRetailPrice: row.newPrice }));
      const request = await submitBulkRetailPriceApproval({
        store,
        branchId,
        maker,
        items: changedItems,
        reason: bulkReason,
      });
      setBulkNotice(`Approval request ${request.id} submitted for ${changedItems.length} product(s). Prices remain unchanged until a Checker approves.`);
      setBulkReason('');
      setBulkOverrides({});
    } catch (error) {
      setBulkError(error instanceof Error ? error.message : 'Unable to submit bulk pricing approval.');
    } finally {
      setBulkSubmitting(false);
    }
  };

  const [form, setForm] = useState({
    name: '',
    ruleType: 'volume' as PricingRuleType,
    scope: 'all' as PricingRuleScope,
    targetId: '',
    customerTier: 'all' as 'all' | CustomerTier,
    minQty: 1,
    discountType: 'percent' as PricingDiscountType,
    discountValue: 5,
    startDate: '',
    endDate: '',
    priority: 10,
    isActive: true,
  });

  // Live price simulator state
  const [simProductId, setSimProductId] = useState(products[0]?.id ?? '');
  const [simQty, setSimQty] = useState(5);
  const [simTier, setSimTier] = useState<CustomerTier>('retail');
  const [simDate, setSimDate] = useState(todayIsoDate());

  const simProduct = products.find((p) => p.id === simProductId) ?? products[0] ?? null;
  const simResult = useMemo(() => {
    if (!simProduct) return null;
    const pricingTier: PricingTier = simTier === 'wholesale' ? 'wholesale' : 'retail';
    return evaluateProductPrice({
      product: simProduct,
      qty: simQty,
      pricingTier,
      customerTier: simTier,
      rules,
      dateIso: simDate,
    });
  }, [simProduct, simQty, simTier, simDate, rules]);

  const openNew = () => {
    setEditing(null);
    setForm({
      name: '',
      ruleType: 'volume',
      scope: 'all',
      targetId: '',
      customerTier: 'all',
      minQty: 5,
      discountType: 'percent',
      discountValue: 10,
      startDate: '',
      endDate: '',
      priority: 10,
      isActive: true,
    });
    setShowModal(true);
  };

  const openEdit = (r: PricingRule) => {
    setEditing(r);
    setForm({
      name: r.name,
      ruleType: r.ruleType,
      scope: r.scope,
      targetId: r.targetId ?? '',
      customerTier: r.customerTier,
      minQty: r.minQty,
      discountType: r.discountType,
      discountValue: r.discountValue,
      startDate: r.startDate ?? '',
      endDate: r.endDate ?? '',
      priority: r.priority,
      isActive: r.isActive,
    });
    setShowModal(true);
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (readOnly || !form.name.trim()) return;
    if (editing || form.isActive) {
      const discountLabel =
        form.discountType === 'percent'
          ? `${form.discountValue}%`
          : formatMoney(form.discountValue, store.currency);
      const check = await confirmAction({
        severity: 'warning',
        title: editing ? `Update Pricing Rule: ${editing.name}` : `Activate Pricing Rule: ${form.name}`,
        description: 'Active pricing rules automatically apply discounts at POS checkout and impact gross margin.',
        target: form.name,
        action: editing ? 'UPDATE_PRICING_RULE' : 'CREATE_ACTIVE_PRICING_RULE',
        entity: 'pricingRule',
        storeId: store.id,
        beforeAfter: `type=${form.ruleType}, tier=${form.customerTier}, minQty=${form.minQty}, discount=${discountLabel}, active=${form.isActive ? 'yes' : 'no'}`,
        confirmLabel: editing ? 'Confirm Rule Update' : 'Activate Rule',
      });
      if (!check.confirmed) return;
    }
    setSaving(true);
    try {
      await savePricingRule(store.id, {
        id: editing?.id,
        ...form,
      });
      setShowModal(false);
    } finally {
      setSaving(false);
    }
  };

  const targetLabel = (r: PricingRule) => {
    if (r.scope === 'all') return 'All Products';
    if (r.scope === 'category') {
      return `Category: ${categories.find((c) => c.id === r.targetId)?.name ?? r.targetId ?? '—'}`;
    }
    return `Product: ${products.find((p) => p.id === r.targetId)?.name ?? r.targetId ?? '—'}`;
  };

  return (
    <div className="space-y-6">
      <div className="bg-white border border-slate-200 rounded-xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold text-slate-900">Dynamic Pricing Engine</h2>
          <p className="text-xs text-slate-500">
            Configure volume breaks, promotional date windows, and customer-tier discounts applied automatically in POS.
          </p>
        </div>
        {!readOnly && (
          <button
            onClick={openNew}
            className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-lg whitespace-nowrap cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>New Rule</span>
          </button>
        )}
      </div>


      {/* Bulk Retail Pricing Maker — request only; Checker transaction applies prices atomically. */}
      <section className="bg-white border border-slate-200 rounded-xl p-4 sm:p-5 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h3 className="text-sm font-semibold text-slate-900">Bulk Retail Pricing · Maker Request</h3>
            <p className="text-xs text-slate-500 mt-1">Build and preview a price batch. Submitting creates an approval request; it does not change product prices.</p>
          </div>
          <span className="text-[11px] font-medium rounded-full px-2.5 py-1 bg-amber-50 text-amber-800 border border-amber-200">Checker approval required</span>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs">
          <label className="space-y-1">
            <span className="block text-slate-600">Product Scope</span>
            <select value={bulkScope} onChange={(e) => setBulkScope(e.target.value as BulkPricingScope)} className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg">
              <option value="all">All Products</option>
              <option value="category">By Category</option>
              <option value="selected">Select Products</option>
            </select>
          </label>
          {bulkScope === 'category' && (
            <label className="space-y-1">
              <span className="block text-slate-600">Category</span>
              <select value={bulkCategoryId} onChange={(e) => setBulkCategoryId(e.target.value)} className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg">
                <option value="">Choose category…</option>
                {categories.map((category) => <option key={category.id} value={category.id}>{category.name}</option>)}
              </select>
            </label>
          )}
          <label className="space-y-1">
            <span className="block text-slate-600">Pricing Formula</span>
            <select value={bulkFormula} onChange={(e) => setBulkFormula(e.target.value as BulkPricingFormula)} className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg">
              {BULK_FORMULA_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
            </select>
          </label>
          <label className="space-y-1">
            <span className="block text-slate-600">{bulkFormulaOption.inputLabel}</span>
            <input type="number" min={0} max={bulkFormula === 'target_margin_pct' ? 95 : 1000000000} step="any" value={bulkFormulaValue} onChange={(e) => setBulkFormulaValue(Number(e.target.value))} className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg font-mono" />
          </label>
          <label className="space-y-1">
            <span className="block text-slate-600">Price Rounding</span>
            <select value={bulkRounding} onChange={(e) => setBulkRounding(e.target.value as BulkRoundingMode)} className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg">
              {BULK_ROUNDING_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
            </select>
          </label>
          <label className="space-y-1">
            <span className="block text-slate-600">Minimum Gross Margin / Price Floor (%)</span>
            <input type="number" min={0} max={95} step="0.5" value={bulkMinMargin} onChange={(e) => setBulkMinMargin(Number(e.target.value))} className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg font-mono" />
          </label>
        </div>
        <p className="text-[11px] text-slate-500">Formula: {bulkFormulaOption.hint}. The price floor is calculated from each product's current cost. Prices below cost or below the requested margin are blocked from submission.</p>

        {bulkScope === 'selected' && (
          <div className="border border-slate-200 rounded-lg overflow-hidden">
            <div className="px-3 py-2 bg-slate-50 flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-slate-700">Choose products ({bulkSelectedIds.length} selected)</span>
              <button type="button" onClick={() => setBulkSelectedIds(bulkSelectedIds.length === products.length ? [] : products.map((product) => product.id))} className="text-xs text-teal-700 hover:underline">{bulkSelectedIds.length === products.length ? 'Clear all' : 'Select all'}</button>
            </div>
            <div className="max-h-44 overflow-y-auto divide-y divide-slate-100">
              {products.map((product) => (
                <label key={product.id} className="px-3 py-2 flex items-center gap-2 text-xs cursor-pointer hover:bg-slate-50">
                  <input type="checkbox" checked={bulkSelectedIds.includes(product.id)} onChange={() => toggleBulkProduct(product.id)} />
                  <span className="min-w-0 flex-1 truncate">{product.name} <span className="text-slate-400">({product.sku})</span></span>
                  <span className="font-mono text-slate-500">{formatMoney(product.retailPrice, store.currency)}</span>
                </label>
              ))}
            </div>
          </div>
        )}

        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
          <div className="rounded-lg bg-slate-50 p-3"><div className="text-[11px] text-slate-500">Target Products</div><div className="text-lg font-semibold tabular-nums">{bulkPreview.summary.targetCount}</div></div>
          <div className="rounded-lg bg-slate-50 p-3"><div className="text-[11px] text-slate-500">Price Changes</div><div className="text-lg font-semibold tabular-nums">{bulkPreview.summary.changedCount}</div></div>
          <div className="rounded-lg bg-slate-50 p-3"><div className="text-[11px] text-slate-500">Manual Overrides</div><div className="text-lg font-semibold tabular-nums">{bulkPreview.summary.manualOverrideCount}</div></div>
          <div className="rounded-lg bg-slate-50 p-3"><div className="text-[11px] text-slate-500">Below Guardrail</div><div className={`text-lg font-semibold tabular-nums ${bulkPreview.summary.belowGuardrailCount ? 'text-red-700' : 'text-emerald-700'}`}>{bulkPreview.summary.belowGuardrailCount}</div></div>
        </div>

        {bulkPreview.rows.length > 0 && (
          <div className="border border-slate-200 rounded-lg overflow-hidden">
            <div className="px-3 py-2 bg-slate-50 text-xs font-medium text-slate-700">Before / After Price Preview · Manual Override per Product</div>
            <div className="overflow-x-auto max-h-[420px]">
              <table className="w-full text-xs min-w-[760px]">
                <thead className="sticky top-0 bg-white border-b border-slate-200 text-slate-500">
                  <tr>
                    <th className="text-left px-3 py-2">Product</th>
                    <th className="text-right px-3 py-2">Current</th>
                    <th className="text-right px-3 py-2">Cost / Floor</th>
                    <th className="text-right px-3 py-2">Formula</th>
                    <th className="text-right px-3 py-2">New Price / Override</th>
                    <th className="text-right px-3 py-2">New Margin</th>
                    <th className="text-left px-3 py-2">Guardrail</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {bulkPreview.rows.map((row) => (
                    <tr key={row.product.id} className={row.belowGuardrail ? 'bg-red-50/60' : ''}>
                      <td className="px-3 py-2"><div className="font-medium text-slate-800">{row.product.name}</div><div className="text-[10px] text-slate-400">{row.product.sku}</div></td>
                      <td className="px-3 py-2 text-right font-mono">{formatMoney(row.currentPrice, store.currency)}</td>
                      <td className="px-3 py-2 text-right font-mono"><div>{formatMoney(row.cost, store.currency)}</div><div className="text-[10px] text-slate-400">Floor {formatMoney(row.priceFloor, store.currency)}</div></td>
                      <td className="px-3 py-2 text-right font-mono">{formatMoney(row.formulaPrice, store.currency)}</td>
                      <td className="px-3 py-2 text-right">
                        <input aria-label={`Manual retail price for ${row.product.name}`} type="number" min={0} max={1000000000} step="1" placeholder={String(row.formulaPrice)} value={bulkOverrides[row.product.id] ?? ''} onChange={(e) => setBulkOverrides((current) => ({ ...current, [row.product.id]: e.target.value === '' ? undefined : Number(e.target.value) }))} className="w-32 text-right px-2 py-1 font-mono border border-slate-200 rounded" />
                        <div className="text-[10px] text-slate-500 mt-1">{formatMoney(row.newPrice, store.currency)}{row.isManualOverride ? ' · Manual' : ''}</div>
                      </td>
                      <td className="px-3 py-2 text-right font-mono">{row.newMarginPct === null ? '—' : `${row.newMarginPct.toFixed(1)}%`}</td>
                      <td className="px-3 py-2">{row.belowGuardrail ? <span className="text-red-700 font-medium">{row.belowCost ? 'Below cost' : 'Below margin floor'}</span> : <span className="text-emerald-700">Pass</span>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {bulkPreview.rows.length > 100 && <p className="text-xs text-red-700">Batch limit exceeded: select no more than 100 products per approval request.</p>}
        {bulkPreview.summary.belowGuardrailCount > 0 && <p className="text-xs text-red-700">Guardrail blocked: increase prices or adjust the formula / rounding / minimum margin. Below-cost and below-floor rows cannot be submitted.</p>}
        <label className="block space-y-1 text-xs">
          <span className="text-slate-600">Reason for Approval (required, at least 5 characters)</span>
          <textarea value={bulkReason} onChange={(e) => setBulkReason(e.target.value)} maxLength={400} rows={2} placeholder="Explain why these retail prices need to change…" className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg" />
        </label>
        {bulkError && <p role="alert" className="text-xs text-red-700">{bulkError}</p>}
        {bulkNotice && <p role="status" className="text-xs text-emerald-700">{bulkNotice}</p>}
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 pt-3">
          <p className="text-[11px] text-slate-500">Only changed products are submitted. A Checker must approve; the batch executes atomically.</p>
          <button type="button" onClick={() => void handleBulkSubmit()} disabled={!bulkCanSubmit || bulkSubmitting} className="px-4 py-2 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-lg disabled:opacity-40 disabled:cursor-not-allowed">
            {bulkSubmitting ? 'Submitting…' : 'Submit Maker Approval Request'}
          </button>
        </div>
      </section>

      {/* Rules Table */}
      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-medium text-slate-500">
                <th className="text-left px-4 py-2.5">Rule Name</th>
                <th className="text-left px-4 py-2.5">Type</th>
                <th className="text-left px-4 py-2.5">Applies To</th>
                <th className="text-left px-4 py-2.5">Tier</th>
                <th className="text-right px-4 py-2.5">Min Qty</th>
                <th className="text-right px-4 py-2.5">Discount</th>
                <th className="text-left px-4 py-2.5">Schedule</th>
                <th className="text-left px-4 py-2.5">Status</th>
                <th className="text-right px-4 py-2.5">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {rules.length === 0 ? (
                <tr>
                  <td colSpan={9} className="py-12 text-center text-xs text-slate-500">
                    No pricing rules yet. Create a volume discount, VIP rate, or seasonal promotion.
                  </td>
                </tr>
              ) : (
                rules
                  .slice()
                  .sort((a, b) => b.priority - a.priority)
                  .map((r) => (
                    <tr key={r.id} className="hover:bg-slate-50/70">
                      <td className="px-4 py-3 text-xs font-medium text-slate-900">
                        {r.name}
                        <span className="ml-2 text-[11px] font-mono text-slate-400">
                          P{r.priority}
                        </span>
                      </td>
                      <td className="px-4 py-3 text-xs capitalize text-slate-600">{r.ruleType}</td>
                      <td className="px-4 py-3 text-xs text-slate-600">{targetLabel(r)}</td>
                      <td className="px-4 py-3 text-xs capitalize text-slate-600">{r.customerTier}</td>
                      <td className="px-4 py-3 text-right font-mono text-xs tabular-nums text-slate-700">
                        {r.minQty}+
                      </td>
                      <td className="px-4 py-3 text-right font-mono text-xs tabular-nums font-medium text-emerald-700">
                        {r.discountType === 'percent'
                          ? `${r.discountValue}%`
                          : formatMoney(r.discountValue, store.currency)}
                      </td>
                      <td className="px-4 py-3 text-xs text-slate-500 tabular-nums">
                        {r.startDate || r.endDate
                          ? `${r.startDate || 'Any'} → ${r.endDate || 'Any'}`
                          : 'Always'}
                      </td>
                      <td className="px-4 py-3 text-xs font-medium">
                        <span className={r.isActive ? 'text-emerald-700' : 'text-slate-400'}>
                          {r.isActive ? 'Active' : 'Paused'}
                        </span>
                      </td>
                      <td className="px-4 py-3 text-right">
                        {readOnly ? (
                          <span className="text-[11px] text-slate-400">View only</span>
                        ) : (
                          <div className="inline-flex items-center gap-1">
                            <button
                              onClick={() => openEdit(r)}
                              className="p-1.5 text-slate-500 hover:text-slate-900 rounded cursor-pointer"
                            >
                              <Pencil className="w-3.5 h-3.5" />
                            </button>
                            <button
                              onClick={async () => {
                                const check = await confirmAction({
                                  severity: 'critical',
                                  title: `Delete Pricing Rule: ${r.name}`,
                                  description: 'Deleting this rule removes its automatic discount from POS immediately.',
                                  target: r.name,
                                  action: 'DELETE_PRICING_RULE',
                                  entity: 'pricingRule',
                                  storeId: store.id,
                                  beforeAfter: `discount=${r.discountType === 'percent' ? `${r.discountValue}%` : formatMoney(r.discountValue, store.currency)} → DELETED`,
                                  requireKeyword: 'DELETE',
                                  confirmLabel: 'Delete Rule',
                                });
                                if (!check.confirmed) return;
                                void removePricingRule(store.id, r);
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

      {/* Live Price Simulator */}
      <div className="bg-white border border-slate-200 rounded-xl p-6 space-y-4">
        <div className="flex items-center gap-2">
          <Calculator className="w-4 h-4 text-teal-700" />
          <h3 className="text-sm font-semibold text-slate-900">Price & Margin Simulator</h3>
        </div>
        {products.length === 0 ? (
          <p className="text-xs text-slate-500">Add products first to simulate dynamic pricing rules.</p>
        ) : (
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-end">
            <div className="lg:col-span-4 text-xs">
              <label className="block text-slate-600 mb-1">Product</label>
              <select
                value={simProduct?.id ?? ''}
                onChange={(e) => setSimProductId(e.target.value)}
                className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg"
              >
                {products.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </div>
            <div className="lg:col-span-2 text-xs">
              <label className="block text-slate-600 mb-1">Quantity</label>
              <input
                type="number"
                min={1}
                value={simQty}
                onChange={(e) => setSimQty(Math.max(1, Number(e.target.value) || 1))}
                className="w-full px-3 py-2 font-mono bg-slate-50 border border-slate-200 rounded-lg"
              />
            </div>
            <div className="lg:col-span-3 text-xs">
              <label className="block text-slate-600 mb-1">Customer Tier</label>
              <select
                value={simTier}
                onChange={(e) => setSimTier(e.target.value as CustomerTier)}
                className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg"
              >
                <option value="retail">Retail</option>
                <option value="wholesale">Wholesale</option>
                <option value="vip">VIP</option>
              </select>
            </div>
            <div className="lg:col-span-3 text-xs">
              <label className="block text-slate-600 mb-1">Sale Date</label>
              <input
                type="date"
                value={simDate}
                onChange={(e) => setSimDate(e.target.value)}
                className="w-full px-3 py-2 font-mono bg-slate-50 border border-slate-200 rounded-lg"
              />
            </div>

            {simProduct && simResult && (
              <div className="lg:col-span-12 grid grid-cols-2 sm:grid-cols-4 gap-4 pt-4 border-t border-slate-100 text-xs">
                <div>
                  <div className="text-slate-500">Base Unit Price</div>
                  <div className="font-mono tabular-nums font-medium text-slate-900 text-sm mt-0.5">
                    {formatMoney(simResult.baseUnitPrice, store.currency)}
                  </div>
                </div>
                <div>
                  <div className="text-slate-500">Auto Discount / Unit</div>
                  <div className="font-mono tabular-nums font-medium text-emerald-700 text-sm mt-0.5">
                    -{formatMoney(simResult.discountPerUnit, store.currency)}
                  </div>
                </div>
                <div>
                  <div className="text-slate-500">Final Unit / Total</div>
                  <div className="font-mono tabular-nums font-semibold text-slate-900 text-sm mt-0.5">
                    {formatMoney(simResult.finalUnitPrice, store.currency)} ({formatMoney(simResult.lineTotal, store.currency)})
                  </div>
                </div>
                <div>
                  <div className="text-slate-500">Est. Unit Margin vs Cost</div>
                  <div
                    className={`font-mono tabular-nums font-semibold text-sm mt-0.5 ${
                      simResult.finalUnitPrice >= simProduct.lastCost ? 'text-emerald-700' : 'text-red-700'
                    }`}
                  >
                    {simResult.finalUnitPrice > 0
                      ? `${(((simResult.finalUnitPrice - simProduct.lastCost) / simResult.finalUnitPrice) * 100).toFixed(1)}%`
                      : '—'}
                  </div>
                  <div className="text-[11px] text-slate-500 truncate">
                    {simResult.appliedRule ? `Rule: ${simResult.appliedRule.name}` : 'No rule matched'}
                  </div>
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Add / Edit Rule Modal */}
      {showModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
          <form
            onSubmit={handleSave}
            className="bg-white border border-slate-200 rounded-xl w-full max-w-lg max-h-[90vh] flex flex-col overflow-hidden"
          >
            <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between">
              <h3 className="text-sm font-semibold text-slate-900">
                {editing ? 'Edit Pricing Rule' : 'New Pricing Rule'}
              </h3>
              <button type="button" onClick={() => setShowModal(false)} className="cursor-pointer">
                <X className="w-4 h-4 text-slate-500" />
              </button>
            </div>
            <div className="p-5 overflow-y-auto grid grid-cols-2 gap-3.5 text-xs">
              <div className="col-span-2">
                <label className="block text-slate-600 mb-1">Rule Name *</label>
                <input
                  required
                  value={form.name}
                  onChange={(e) => setForm({ ...form, name: e.target.value })}
                  placeholder="Bulk Buy 5+ (10% Off)"
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg"
                />
              </div>
              <div>
                <label className="block text-slate-600 mb-1">Rule Type</label>
                <select
                  value={form.ruleType}
                  onChange={(e) => setForm({ ...form, ruleType: e.target.value as PricingRuleType })}
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg"
                >
                  <option value="volume">Volume Break</option>
                  <option value="promo">Promotion</option>
                  <option value="tier">Customer Tier</option>
                </select>
              </div>
              <div>
                <label className="block text-slate-600 mb-1">Customer Tier</label>
                <select
                  value={form.customerTier}
                  onChange={(e) => setForm({ ...form, customerTier: e.target.value as 'all' | CustomerTier })}
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg"
                >
                  <option value="all">All Customers</option>
                  <option value="retail">Retail</option>
                  <option value="wholesale">Wholesale</option>
                  <option value="vip">VIP</option>
                </select>
              </div>
              <div>
                <label className="block text-slate-600 mb-1">Applies To</label>
                <select
                  value={form.scope}
                  onChange={(e) =>
                    setForm({ ...form, scope: e.target.value as PricingRuleScope, targetId: '' })
                  }
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg"
                >
                  <option value="all">All Products</option>
                  <option value="category">Specific Category</option>
                  <option value="product">Specific Product</option>
                </select>
              </div>
              {form.scope === 'category' && (
                <div>
                  <label className="block text-slate-600 mb-1">Category</label>
                  <select
                    required
                    value={form.targetId}
                    onChange={(e) => setForm({ ...form, targetId: e.target.value })}
                    className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg"
                  >
                    <option value="">Select...</option>
                    {categories.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}
                      </option>
                    ))}
                  </select>
                </div>
              )}
              {form.scope === 'product' && (
                <div>
                  <label className="block text-slate-600 mb-1">Product</label>
                  <select
                    required
                    value={form.targetId}
                    onChange={(e) => setForm({ ...form, targetId: e.target.value })}
                    className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg"
                  >
                    <option value="">Select...</option>
                    {products.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                </div>
              )}
              <div>
                <label className="block text-slate-600 mb-1">Minimum Quantity</label>
                <input
                  type="number"
                  min={1}
                  value={form.minQty}
                  onChange={(e) => setForm({ ...form, minQty: Math.max(1, Number(e.target.value) || 1) })}
                  className="w-full px-3 py-2 font-mono bg-slate-50 border border-slate-200 rounded-lg"
                />
              </div>
              <div>
                <label className="block text-slate-600 mb-1">Priority (higher wins)</label>
                <input
                  type="number"
                  min={0}
                  max={1000}
                  value={form.priority}
                  onChange={(e) => setForm({ ...form, priority: Number(e.target.value) || 0 })}
                  className="w-full px-3 py-2 font-mono bg-slate-50 border border-slate-200 rounded-lg"
                />
              </div>
              <div>
                <label className="block text-slate-600 mb-1">Discount Type</label>
                <select
                  value={form.discountType}
                  onChange={(e) =>
                    setForm({ ...form, discountType: e.target.value as PricingDiscountType })
                  }
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg"
                >
                  <option value="percent">Percentage (%)</option>
                  <option value="fixed">Fixed per unit</option>
                </select>
              </div>
              <div>
                <label className="block text-slate-600 mb-1">Discount Value</label>
                <input
                  type="number"
                  min={0}
                  step="0.5"
                  value={form.discountValue}
                  onChange={(e) => setForm({ ...form, discountValue: Number(e.target.value) || 0 })}
                  className="w-full px-3 py-2 font-mono bg-slate-50 border border-slate-200 rounded-lg"
                />
              </div>
              <div>
                <label className="block text-slate-600 mb-1">Start Date (optional)</label>
                <input
                  type="date"
                  value={form.startDate}
                  onChange={(e) => setForm({ ...form, startDate: e.target.value })}
                  className="w-full px-3 py-2 font-mono bg-slate-50 border border-slate-200 rounded-lg"
                />
              </div>
              <div>
                <label className="block text-slate-600 mb-1">End Date (optional)</label>
                <input
                  type="date"
                  value={form.endDate}
                  onChange={(e) => setForm({ ...form, endDate: e.target.value })}
                  className="w-full px-3 py-2 font-mono bg-slate-50 border border-slate-200 rounded-lg"
                />
              </div>
              <label className="col-span-2 flex items-center gap-2 text-slate-700 cursor-pointer pt-1">
                <input
                  type="checkbox"
                  checked={form.isActive}
                  onChange={(e) => setForm({ ...form, isActive: e.target.checked })}
                />
                <span>Rule is active in POS</span>
              </label>
            </div>
            <div className="px-5 py-3.5 border-t border-slate-200 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowModal(false)}
                className="px-4 py-2 text-xs border border-slate-200 rounded-lg cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={saving}
                className="px-4 py-2 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-lg cursor-pointer"
              >
                {saving ? 'Saving...' : 'Save Rule'}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
