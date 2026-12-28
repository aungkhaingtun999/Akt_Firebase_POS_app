import { useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Layers,
  RotateCcw,
  Search,
  ShieldCheck,
  Wand2,
} from 'lucide-react';
import { ApprovalPinModal } from './ApprovalPinModal';
import {
  BULK_FORMULA_OPTIONS,
  BULK_ROUNDING_OPTIONS,
  buildBulkPricingPreview,
  calculatePriceFloor,
  clampMinMarginPct,
  getTargetProductsForBulkPricing,
  type BulkPricingFormula,
  type BulkPricingScope,
  type BulkRoundingMode,
} from '../lib/bulkPricing';
import {
  MAX_APPROVAL_PAYLOAD_LEN,
  buildApprovalDiffRows,
  parseApprovalPayload,
  type BulkRetailPricePayloadSnapshot,
} from '../lib/approvalPolicy';
import { formatMoney } from '../lib/format';
import { useReadOnly } from '../lib/readOnly';
import { executeInlinePinBulkRetailPrice } from '../services/approvalService';
import type {
  ApprovalActor,
  ApprovalRequest,
  Category,
  Product,
  StoreMember,
  StoreSettings,
} from '../types/erp';

interface BulkRetailPricingStudioProps {
  store: StoreSettings;
  products: Product[];
  categories: Category[];
  members?: StoreMember[];
  approvalRequests?: ApprovalRequest[];
  maker?: ApprovalActor;
  ownerEmail?: string | null;
  onOpenApprovals?: () => void;
}

type PreviewFilter = 'all' | 'changed' | 'flagged' | 'manual';

export function BulkRetailPricingStudio({
  store,
  products,
  categories,
  members = [],
  approvalRequests = [],
  maker,
  ownerEmail = null,
  onOpenApprovals,
}: BulkRetailPricingStudioProps) {
  const readOnly = useReadOnly();

  const [scope, setScope] = useState<BulkPricingScope>('all');
  const [categoryId, setCategoryId] = useState<string>(categories[0]?.id ?? '');
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [pickerSearch, setPickerSearch] = useState('');
  const [pickerCategoryId, setPickerCategoryId] = useState<string>('all');

  const [formula, setFormula] = useState<BulkPricingFormula>('increase_pct');
  const [formulaValue, setFormulaValue] = useState<string>('10');
  const [rounding, setRounding] = useState<BulkRoundingMode>('none');
  const [minMarginPctInput, setMinMarginPctInput] = useState<string>('0');
  const [manualOverrides, setManualOverrides] = useState<Record<string, number | undefined>>({});

  const [previewFilter, setPreviewFilter] = useState<PreviewFilter>('all');
  const [reason, setReason] = useState('');
  const [ackBelowFloor, setAckBelowFloor] = useState(false);
  const [showApprovalModal, setShowApprovalModal] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; msg: string } | null>(null);

  const activeFormulaMeta =
    BULK_FORMULA_OPTIONS.find((opt) => opt.value === formula) ?? BULK_FORMULA_OPTIONS[0];
  const numericFormulaValue = Number.isFinite(Number(formulaValue)) ? Number(formulaValue) : 0;
  const minMarginPct = clampMinMarginPct(Number(minMarginPctInput));

  const categoryMap = useMemo(
    () => new Map(categories.map((c) => [c.id, c.name])),
    [categories],
  );

  // Pending BULK_RETAIL_PRICE approvals badge count
  const pendingBulkApprovals = useMemo(
    () =>
      approvalRequests.filter(
        (r) =>
          (r.status === 'PENDING' || r.status === 'MODIFIED') &&
          parseApprovalPayload(r.payloadJson)?.kind === 'BULK_RETAIL_PRICE',
      ),
    [approvalRequests],
  );

  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);

  const pickerFilteredProducts = useMemo(() => {
    const q = pickerSearch.trim().toLowerCase();
    return products.filter((p) => {
      if (pickerCategoryId !== 'all' && p.categoryId !== pickerCategoryId) return false;
      if (!q) return true;
      return (
        p.name.toLowerCase().includes(q) ||
        (p.nameMm?.toLowerCase().includes(q) ?? false) ||
        p.sku.toLowerCase().includes(q) ||
        (p.barcode?.toLowerCase().includes(q) ?? false)
      );
    });
  }, [products, pickerSearch, pickerCategoryId]);

  const targetProducts = useMemo(
    () =>
      getTargetProductsForBulkPricing({
        products,
        scope,
        categoryId,
        selectedProductIds: selectedIds,
      }),
    [products, scope, categoryId, selectedIds],
  );

  const preview = useMemo(
    () =>
      buildBulkPricingPreview({
        products: targetProducts,
        formula,
        formulaValue: numericFormulaValue,
        rounding,
        minMarginPct,
        manualOverrides,
      }),
    [targetProducts, formula, numericFormulaValue, rounding, minMarginPct, manualOverrides],
  );

  const visiblePreviewRows = useMemo(() => {
    switch (previewFilter) {
      case 'changed':
        return preview.rows.filter((r) => r.changed);
      case 'flagged':
        return preview.rows.filter((r) => r.belowGuardrail);
      case 'manual':
        return preview.rows.filter((r) => r.isManualOverride);
      case 'all':
      default:
        return preview.rows;
    }
  }, [preview.rows, previewFilter]);

  const scopeLabel = useMemo(() => {
    if (scope === 'category') {
      return `Category: ${categoryMap.get(categoryId) ?? 'Unselected'}`;
    }
    if (scope === 'selected') {
      return `Selected products (${selectedIds.length})`;
    }
    return 'All products';
  }, [scope, categoryId, categoryMap, selectedIds.length]);

  const changedRows = useMemo(
    () => preview.rows.filter((r) => r.changed),
    [preview.rows],
  );

  const changedManualCount = useMemo(
    () => changedRows.filter((r) => r.isManualOverride).length,
    [changedRows],
  );

  const changedBelowGuardrailCount = useMemo(
    () => changedRows.filter((r) => r.belowGuardrail).length,
    [changedRows],
  );

  const changedBelowCostCount = useMemo(
    () => changedRows.filter((r) => r.belowCost).length,
    [changedRows],
  );

  const snapshot: BulkRetailPricePayloadSnapshot = useMemo(
    () => ({
      kind: 'BULK_RETAIL_PRICE',
      scope,
      scopeLabel,
      formula,
      formulaLabel: activeFormulaMeta.label,
      formulaValue: numericFormulaValue,
      rounding,
      minMarginPct,
      totalTargets: preview.summary.targetCount,
      changeCount: changedRows.length,
      manualOverrideCount: changedManualCount,
      belowGuardrailCount: changedBelowGuardrailCount,
      belowCostCount: changedBelowCostCount,
      avgCurrentMarginPct: preview.summary.avgCurrentMarginPct,
      avgNewMarginPct: preview.summary.avgNewMarginPct,
      avgPriceDeltaPct: preview.summary.avgPriceDeltaPct,
      items: changedRows.map((r) => ({
        productId: r.product.id,
        sku: r.product.sku,
        name: r.product.name.slice(0, 120),
        cost: r.cost,
        expectedRetailPrice: r.currentPrice,
        newRetailPrice: r.newPrice,
        newMarginPct: r.newMarginPct !== null ? Math.round(r.newMarginPct * 100) / 100 : null,
        priceFloor: r.priceFloor,
        isManualOverride: r.isManualOverride,
        belowCost: r.belowCost,
        belowMinMargin: r.belowMinMargin,
      })),
      original: {
        changeCount: changedRows.length,
        avgMarginPct: preview.summary.avgCurrentMarginPct,
      },
      requested: {
        changeCount: changedRows.length,
        manualOverrideCount: changedManualCount,
        belowGuardrailCount: changedBelowGuardrailCount,
        avgMarginPct: preview.summary.avgNewMarginPct,
      },
    }),
    [
      scope,
      scopeLabel,
      formula,
      activeFormulaMeta.label,
      numericFormulaValue,
      rounding,
      minMarginPct,
      preview.summary,
      changedRows,
      changedManualCount,
      changedBelowGuardrailCount,
      changedBelowCostCount,
    ],
  );

  const payloadJson = useMemo(() => JSON.stringify(snapshot), [snapshot]);
  const payloadTooLarge = payloadJson.length > MAX_APPROVAL_PAYLOAD_LEN;
  const payloadKb = (payloadJson.length / 1024).toFixed(1);

  const modalDiffRows = useMemo(() => {
    const mockReq: ApprovalRequest = {
      id: 'preview',
      ownerId: store.id,
      tenantId: store.id,
      branchId: 'wh_main',
      actionType: 'PRICE_OVERRIDE',
      entityType: 'product',
      entityId: 'bulk_retail_pricing',
      summary: '',
      payloadJson,
      reason,
      status: 'PENDING',
      approvalMode: 'queue',
      makerUserId: maker?.userId ?? 'maker',
      makerName: maker?.name ?? 'User',
      makerRole: maker?.role ?? 'cashier',
      idempotencyKey: 'preview',
      createdAtMs: Date.now(),
      expiresAtMs: Date.now() + 3600 * 1000,
    };
    return buildApprovalDiffRows(mockReq, store.currency);
  }, [store.id, store.currency, payloadJson, reason, maker]);

  const handleFormulaChange = (next: BulkPricingFormula) => {
    setFormula(next);
    const meta = BULK_FORMULA_OPTIONS.find((opt) => opt.value === next);
    if (meta) setFormulaValue(String(meta.defaultValue));
    setFeedback(null);
  };

  const handleManualPriceInput = (productId: string, raw: string) => {
    if (raw.trim() === '') {
      setManualOverrides((prev) => {
        const next = { ...prev };
        delete next[productId];
        return next;
      });
      return;
    }
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed < 0) return;
    setManualOverrides((prev) => ({
      ...prev,
      [productId]: Math.round(parsed),
    }));
  };

  const clearOverride = (productId: string) => {
    setManualOverrides((prev) => {
      const next = { ...prev };
      delete next[productId];
      return next;
    });
  };

  const handleSnapToFloor = () => {
    const nextOverrides: Record<string, number | undefined> = { ...manualOverrides };
    let snapped = 0;
    for (const row of preview.rows) {
      if (row.belowGuardrail && row.cost > 0) {
        const floor = calculatePriceFloor(row.cost, minMarginPct);
        nextOverrides[row.product.id] = floor;
        snapped += 1;
      }
    }
    setManualOverrides(nextOverrides);
    setAckBelowFloor(false);
    if (snapped > 0) {
      setFeedback({
        type: 'ok',
        msg: `Snapped ${snapped} product(s) up to minimum floor price (${minMarginPct}% gross margin).`,
      });
    }
  };

  const handleResetOverrides = () => {
    setManualOverrides({});
    setAckBelowFloor(false);
  };

  const toggleProductSelected = (productId: string) => {
    setSelectedIds((prev) =>
      prev.includes(productId) ? prev.filter((id) => id !== productId) : [...prev, productId],
    );
  };

  const handleSelectAllVisible = () => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      for (const p of pickerFilteredProducts) next.add(p.id);
      return Array.from(next);
    });
  };

  const handleClearSelected = () => {
    setSelectedIds([]);
  };

  const canOpenApproval =
    !readOnly &&
    Boolean(maker) &&
    changedRows.length > 0 &&
    !payloadTooLarge &&
    (changedBelowGuardrailCount === 0 || ackBelowFloor);

  const handleOpenSubmit = () => {
    setFeedback(null);
    if (!maker) {
      setFeedback({ type: 'err', msg: 'Operator session unavailable. Please refresh the app.' });
      return;
    }
    if (changedRows.length === 0) {
      setFeedback({ type: 'err', msg: 'No retail prices differ from current values.' });
      return;
    }
    if (payloadTooLarge) {
      setFeedback({
        type: 'err',
        msg: `Payload (${payloadKb} KB) exceeds the 60 KB single-approval limit. Narrow scope to one category or selected products.`,
      });
      return;
    }
    if (changedBelowGuardrailCount > 0 && !ackBelowFloor) {
      setFeedback({
        type: 'err',
        msg: 'Acknowledge below-floor / below-cost prices before submitting for Checker review.',
      });
      return;
    }
    setShowApprovalModal(true);
  };

  const effectiveSummary = `Bulk retail price update: ${changedRows.length} product(s) (${scopeLabel}, ${activeFormulaMeta.label}${changedBelowGuardrailCount > 0 ? `, ${changedBelowGuardrailCount} below floor` : ''})`;

  const approvalReasons = [
    `Updates base retailPrice for ${changedRows.length} product(s) as one atomic Maker–Checker request.`,
    ...(changedManualCount > 0
      ? [`Includes ${changedManualCount} manual per-product price override(s).`]
      : []),
    ...(changedBelowCostCount > 0
      ? [`CRITICAL: ${changedBelowCostCount} product(s) priced BELOW last cost.`]
      : []),
    ...(changedBelowGuardrailCount > changedBelowCostCount
      ? [
          `${changedBelowGuardrailCount - changedBelowCostCount} product(s) fall below the ${minMarginPct}% minimum gross margin floor.`,
        ]
      : []),
  ];

  return (
    <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
      {/* Header */}
      <div className="px-5 py-4 border-b border-slate-100 flex flex-col sm:flex-row sm:items-start justify-between gap-3">
        <div>
          <div className="flex items-center gap-2">
            <Layers className="w-4 h-4 text-teal-700" />
            <h2 className="text-sm font-semibold text-slate-900">Bulk / Global Retail Pricing</h2>
          </div>
          <p className="text-xs text-slate-500 mt-1">
            Set retail prices across all products, one category, or selected products. Changes are submitted as one Maker–Checker approval and do not activate before approval.
          </p>
          <p className="text-[11px] font-medium text-indigo-700 mt-1">
            This updates base Retail Price only. Existing approved customer-special, promotion, and wholesale rules are preserved and continue to follow the pricing engine priority.
          </p>
        </div>

        {pendingBulkApprovals.length > 0 && (
          <button
            type="button"
            onClick={onOpenApprovals}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-amber-800 bg-amber-50 border border-amber-200 hover:bg-amber-100 rounded-lg whitespace-nowrap cursor-pointer shrink-0"
          >
            <Clock className="w-3.5 h-3.5" />
            <span>{pendingBulkApprovals.length} pending approval</span>
          </button>
        )}
      </div>

      <div className="p-5 space-y-5">
        {/* Feedback banner */}
        {feedback && (
          <div
            className={`flex items-start justify-between gap-3 px-3.5 py-2.5 rounded-lg border text-xs ${
              feedback.type === 'ok'
                ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                : 'bg-red-50 border-red-200 text-red-700'
            }`}
          >
            <div className="flex items-center gap-2">
              {feedback.type === 'ok' ? (
                <CheckCircle2 className="w-4 h-4 shrink-0" />
              ) : (
                <AlertTriangle className="w-4 h-4 shrink-0" />
              )}
              <span>{feedback.msg}</span>
            </div>
            {feedback.type === 'ok' && onOpenApprovals && (
              <button
                type="button"
                onClick={onOpenApprovals}
                className="font-medium underline whitespace-nowrap cursor-pointer"
              >
                Open Approvals
              </button>
            )}
          </div>
        )}

        {/* Controls Grid */}
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-12 gap-4 text-xs">
          <div className="lg:col-span-3">
            <label className="block text-slate-600 font-medium mb-1">Apply to</label>
            <select
              value={scope}
              onChange={(e) => {
                setScope(e.target.value as BulkPricingScope);
                setFeedback(null);
              }}
              className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-slate-900"
            >
              <option value="all">All products ({products.length})</option>
              <option value="category">One category</option>
              <option value="selected">Selected products ({selectedIds.length})</option>
            </select>
          </div>

          {scope === 'category' && (
            <div className="lg:col-span-3">
              <label className="block text-slate-600 font-medium mb-1">Category</label>
              <select
                value={categoryId}
                onChange={(e) => setCategoryId(e.target.value)}
                className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-slate-900"
              >
                <option value="">Select category…</option>
                {categories.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </div>
          )}

          <div className={scope === 'category' ? 'lg:col-span-6' : 'lg:col-span-5'}>
            <label className="block text-slate-600 font-medium mb-1">Pricing formula</label>
            <select
              value={formula}
              onChange={(e) => handleFormulaChange(e.target.value as BulkPricingFormula)}
              className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-slate-900"
            >
              {BULK_FORMULA_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>

          <div className="lg:col-span-4">
            <label className="block text-slate-600 font-medium mb-1">
              {activeFormulaMeta.inputLabel}
            </label>
            <div className="relative">
              <input
                type="number"
                min={0}
                max={activeFormulaMeta.unit === '%' ? 95 : 1000000000}
                step={activeFormulaMeta.unit === '%' ? '0.5' : '50'}
                value={formulaValue}
                onChange={(e) => setFormulaValue(e.target.value)}
                className="w-full px-3 py-2 font-mono tabular-nums bg-slate-50 border border-slate-200 rounded-lg text-slate-900 pr-10"
              />
              <span className="absolute right-3 top-1/2 -translate-y-1/2 text-[11px] font-mono text-slate-400">
                {activeFormulaMeta.unit === '%' ? '%' : store.currency}
              </span>
            </div>
            <p className="text-[11px] text-slate-400 mt-1">{activeFormulaMeta.hint}</p>
          </div>

          <div className="lg:col-span-3">
            <label className="block text-slate-600 font-medium mb-1">Smart rounding</label>
            <select
              value={rounding}
              onChange={(e) => setRounding(e.target.value as BulkRoundingMode)}
              className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-slate-900"
            >
              {BULK_ROUNDING_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>

          <div className="lg:col-span-5">
            <label className="block text-slate-600 font-medium mb-1">
              Minimum gross margin (%) — price floor = cost ÷ (1 - margin)
            </label>
            <div className="relative">
              <input
                type="number"
                min={0}
                max={95}
                step="0.5"
                value={minMarginPctInput}
                onChange={(e) => {
                  setMinMarginPctInput(e.target.value);
                  setAckBelowFloor(false);
                }}
                className="w-full px-3 py-2 font-mono tabular-nums bg-slate-50 border border-slate-200 rounded-lg text-slate-900 pr-10"
              />
              <span className="absolute right-3 top-1/2 -translate-y-1/2 text-[11px] font-mono text-slate-400">
                %
              </span>
            </div>
            <p className="text-[11px] text-slate-400 mt-1">
              Rows falling below cost or this margin floor highlight in red.
            </p>
          </div>
        </div>

        {/* Per-product searchable checkbox list when "Selected products" is chosen */}
        {scope === 'selected' && (
          <div className="border border-slate-200 rounded-xl bg-slate-50/60 overflow-hidden">
            <div className="p-3 border-b border-slate-200 bg-white flex flex-col sm:flex-row sm:items-center gap-2.5">
              <div className="relative flex-1">
                <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={pickerSearch}
                  onChange={(e) => setPickerSearch(e.target.value)}
                  placeholder="Search product name, SKU, or barcode…"
                  className="w-full pl-8 pr-3 py-1.5 text-xs bg-slate-50 border border-slate-200 rounded-lg"
                />
              </div>
              <select
                value={pickerCategoryId}
                onChange={(e) => setPickerCategoryId(e.target.value)}
                className="px-2.5 py-1.5 text-xs bg-slate-50 border border-slate-200 rounded-lg"
              >
                <option value="all">All categories</option>
                {categories.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
              <div className="flex items-center gap-2 text-xs shrink-0">
                <button
                  type="button"
                  onClick={handleSelectAllVisible}
                  className="px-2.5 py-1.5 text-[11px] font-medium text-teal-700 bg-teal-50 hover:bg-teal-100 rounded-lg cursor-pointer"
                >
                  Select visible ({pickerFilteredProducts.length})
                </button>
                <button
                  type="button"
                  onClick={handleClearSelected}
                  disabled={selectedIds.length === 0}
                  className="px-2.5 py-1.5 text-[11px] font-medium text-slate-600 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg disabled:opacity-40 cursor-pointer"
                >
                  Clear ({selectedIds.length})
                </button>
              </div>
            </div>

            <div className="max-h-64 overflow-y-auto divide-y divide-slate-100">
              {pickerFilteredProducts.length === 0 ? (
                <div className="py-8 text-center text-xs text-slate-500">
                  No products match your search.
                </div>
              ) : (
                pickerFilteredProducts.map((p) => {
                  const checked = selectedSet.has(p.id);
                  const rowExact = manualOverrides[p.id];
                  const floor = calculatePriceFloor(p.lastCost, minMarginPct);
                  return (
                    <div
                      key={p.id}
                      className={`px-3 py-2 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs ${
                        checked ? 'bg-teal-50/50' : 'bg-white hover:bg-slate-50'
                      }`}
                    >
                      <label className="flex items-center gap-2.5 cursor-pointer flex-1 min-w-0">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleProductSelected(p.id)}
                          className="rounded border-slate-300 text-teal-700 focus:ring-teal-600 shrink-0"
                        />
                        <div className="min-w-0">
                          <div className="font-medium text-slate-900 truncate">{p.name}</div>
                          <div className="text-[11px] text-slate-500 font-mono truncate">
                            {p.sku}
                            {p.categoryId && categoryMap.has(p.categoryId)
                              ? ` · ${categoryMap.get(p.categoryId)}`
                              : ''}{' '}
                            · Current {formatMoney(p.retailPrice, store.currency)} · Cost{' '}
                            {formatMoney(p.lastCost, store.currency)}
                            {floor > 0 ? ` · Floor ${formatMoney(floor, store.currency)}` : ''}
                          </div>
                        </div>
                      </label>

                      {checked && (
                        <div className="flex items-center gap-1.5 pl-6 sm:pl-0 shrink-0">
                          <span className="text-[11px] text-slate-500">Exact price</span>
                          <input
                            type="number"
                            min={0}
                            step="1"
                            placeholder="Formula"
                            value={rowExact !== undefined ? String(rowExact) : ''}
                            onChange={(e) => handleManualPriceInput(p.id, e.target.value)}
                            className="w-28 px-2 py-1 text-right font-mono tabular-nums text-xs bg-white border border-teal-300 rounded-md focus:outline-none focus:ring-1 focus:ring-teal-600"
                          />
                          {rowExact !== undefined && (
                            <button
                              type="button"
                              title="Reset to formula price"
                              onClick={() => clearOverride(p.id)}
                              className="p-1 text-slate-400 hover:text-slate-700 cursor-pointer"
                            >
                              <RotateCcw className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          </div>
        )}

        {/* Price Preview Card */}
        <div className="border border-slate-200 rounded-xl overflow-hidden">
          <div className="px-4 py-3 bg-slate-50/80 border-b border-slate-200 flex flex-col lg:flex-row lg:items-center justify-between gap-2">
            <div>
              <h3 className="text-xs font-semibold text-slate-900">Price preview</h3>
              <p className="text-[11px] text-slate-500 mt-0.5 tabular-nums">
                {preview.summary.targetCount} items · {preview.summary.changedCount} price changes
                {preview.summary.manualOverrideCount > 0 && (
                  <> · <span className="text-amber-700 font-medium">{preview.summary.manualOverrideCount} manual</span></>
                )}
                {preview.summary.avgCurrentMarginPct !== null &&
                  preview.summary.avgNewMarginPct !== null && (
                    <>
                      {' '}
                      · Avg margin {preview.summary.avgCurrentMarginPct.toFixed(1)}% →{' '}
                      <span
                        className={
                          preview.summary.avgNewMarginPct < minMarginPct
                            ? 'text-red-700 font-semibold'
                            : 'text-emerald-700 font-semibold'
                        }
                      >
                        {preview.summary.avgNewMarginPct.toFixed(1)}%
                      </span>
                    </>
                  )}
                {preview.summary.avgPriceDeltaPct !== null && (
                  <>
                    {' '}
                    · Avg delta{' '}
                    <span className="font-mono font-medium text-slate-700">
                      {preview.summary.avgPriceDeltaPct >= 0 ? '+' : ''}
                      {preview.summary.avgPriceDeltaPct.toFixed(1)}%
                    </span>
                  </>
                )}
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              {(['all', 'changed', 'flagged', 'manual'] as PreviewFilter[]).map((f) => {
                const count =
                  f === 'all'
                    ? preview.summary.targetCount
                    : f === 'changed'
                      ? preview.summary.changedCount
                      : f === 'flagged'
                        ? preview.summary.belowGuardrailCount
                        : preview.summary.manualOverrideCount;
                const active = previewFilter === f;
                return (
                  <button
                    key={f}
                    type="button"
                    onClick={() => setPreviewFilter(f)}
                    className={`px-2.5 py-1 text-[11px] font-medium rounded-md border cursor-pointer transition-colors ${
                      active
                        ? f === 'flagged' && count > 0
                          ? 'bg-red-600 text-white border-red-600'
                          : 'bg-teal-700 text-white border-teal-700'
                        : f === 'flagged' && count > 0
                          ? 'bg-red-50 text-red-700 border-red-200 hover:bg-red-100'
                          : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-50'
                    }`}
                  >
                    {f === 'all'
                      ? `All (${count})`
                      : f === 'changed'
                        ? `Changed (${count})`
                        : f === 'flagged'
                          ? `Below floor (${count})`
                          : `Manual (${count})`}
                  </button>
                );
              })}

              {preview.summary.belowGuardrailCount > 0 && (
                <button
                  type="button"
                  onClick={handleSnapToFloor}
                  className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium text-emerald-700 bg-emerald-50 border border-emerald-200 hover:bg-emerald-100 rounded-md cursor-pointer"
                >
                  <Wand2 className="w-3 h-3" />
                  <span>Snap all to floor</span>
                </button>
              )}

              {preview.summary.manualOverrideCount > 0 && (
                <button
                  type="button"
                  onClick={handleResetOverrides}
                  className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium text-slate-600 bg-white border border-slate-200 hover:bg-slate-50 rounded-md cursor-pointer"
                >
                  <RotateCcw className="w-3 h-3" />
                  <span>Reset overrides</span>
                </button>
              )}
            </div>
          </div>

          <div className="max-h-96 overflow-auto">
            <table className="w-full text-xs">
              <thead className="sticky top-0 z-10 bg-slate-50 border-b border-slate-200 text-slate-500 font-medium">
                <tr>
                  <th className="text-left px-4 py-2">Product / SKU</th>
                  <th className="text-right px-3 py-2 whitespace-nowrap">Cost</th>
                  <th className="text-right px-3 py-2 whitespace-nowrap">Current Retail</th>
                  <th className="text-right px-3 py-2 whitespace-nowrap">New Retail (Editable)</th>
                  <th className="text-right px-3 py-2 whitespace-nowrap">Change</th>
                  <th className="text-right px-3 py-2 whitespace-nowrap">Floor</th>
                  <th className="text-right px-4 py-2 whitespace-nowrap">Margin %</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {visiblePreviewRows.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="py-10 text-center text-xs text-slate-500">
                      {scope === 'selected' && selectedIds.length === 0
                        ? 'Select one or more products above to preview and edit retail prices.'
                        : scope === 'category' && !categoryId
                          ? 'Choose a category above to preview prices.'
                          : 'No products match the current filter.'}
                    </td>
                  </tr>
                ) : (
                  visiblePreviewRows.map((row) => (
                    <tr
                      key={row.product.id}
                      className={
                        row.belowGuardrail
                          ? 'bg-red-50/75 hover:bg-red-50'
                          : row.isManualOverride
                            ? 'bg-amber-50/40 hover:bg-amber-50/70'
                            : 'hover:bg-slate-50/70'
                      }
                    >
                      <td className="px-4 py-2.5 min-w-[180px]">
                        <div className="font-medium text-slate-900">{row.product.name}</div>
                        <div className="text-[11px] font-mono text-slate-500 flex items-center gap-1.5">
                          <span>{row.product.sku}</span>
                          {row.isManualOverride && (
                            <span className="text-amber-700 font-semibold">MANUAL</span>
                          )}
                        </div>
                      </td>
                      <td className="px-3 py-2.5 text-right font-mono tabular-nums text-slate-500 whitespace-nowrap">
                        {formatMoney(row.cost, store.currency)}
                      </td>
                      <td className="px-3 py-2.5 text-right font-mono tabular-nums text-slate-600 whitespace-nowrap">
                        {formatMoney(row.currentPrice, store.currency)}
                      </td>
                      <td className="px-3 py-2.5 text-right whitespace-nowrap">
                        <div className="inline-flex items-center justify-end gap-1">
                          <input
                            type="number"
                            min={0}
                            step="1"
                            disabled={readOnly}
                            aria-label={`New retail price for ${row.product.name}`}
                            value={String(row.newPrice)}
                            onChange={(e) =>
                              handleManualPriceInput(row.product.id, e.target.value)
                            }
                            className={`w-28 px-2 py-1 text-right font-mono tabular-nums rounded-md border focus:outline-none focus:ring-1 ${
                              row.belowGuardrail
                                ? 'bg-white border-red-400 text-red-700 font-semibold focus:ring-red-500'
                                : row.isManualOverride
                                  ? 'bg-white border-amber-400 text-amber-900 font-semibold focus:ring-amber-500'
                                  : 'bg-white border-slate-200 text-slate-900 font-semibold focus:ring-teal-600'
                            }`}
                          />
                          {row.isManualOverride && !readOnly && (
                            <button
                              type="button"
                              title={`Reset to formula price (${formatMoney(row.formulaPrice, store.currency)})`}
                              onClick={() => clearOverride(row.product.id)}
                              className="p-1 text-amber-700 hover:text-slate-900 cursor-pointer"
                            >
                              <RotateCcw className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </div>
                      </td>
                      <td className="px-3 py-2.5 text-right font-mono tabular-nums whitespace-nowrap">
                        {row.priceDelta === 0 ? (
                          <span className="text-slate-400">—</span>
                        ) : (
                          <span className={row.priceDelta > 0 ? 'text-emerald-700' : 'text-amber-700'}>
                            {row.priceDelta > 0 ? '+' : ''}
                            {formatMoney(row.priceDelta, store.currency)}
                            {row.priceDeltaPct !== null && (
                              <span className="block text-[10px]">
                                ({row.priceDeltaPct >= 0 ? '+' : ''}
                                {row.priceDeltaPct.toFixed(1)}%)
                              </span>
                            )}
                          </span>
                        )}
                      </td>
                      <td className="px-3 py-2.5 text-right font-mono tabular-nums text-slate-500 whitespace-nowrap">
                        {row.cost > 0 ? formatMoney(row.priceFloor, store.currency) : '—'}
                      </td>
                      <td className="px-4 py-2.5 text-right font-mono tabular-nums whitespace-nowrap">
                        {row.newMarginPct === null ? (
                          <span className="text-slate-400">—</span>
                        ) : (
                          <div
                            className={
                              row.belowGuardrail
                                ? 'text-red-700 font-bold'
                                : 'text-emerald-700 font-semibold'
                            }
                          >
                            {row.newMarginPct.toFixed(1)}%
                            {row.belowCost && (
                              <span className="block text-[10px] font-bold tracking-wide text-red-700">
                                BELOW COST
                              </span>
                            )}
                            {!row.belowCost && row.belowMinMargin && (
                              <span className="block text-[10px] font-bold tracking-wide text-red-700">
                                BELOW FLOOR
                              </span>
                            )}
                          </div>
                        )}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>

          {/* Guardrail Footer Bar */}
          <div className="px-4 py-2.5 border-t border-slate-200 bg-slate-50/70 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
            <div
              className={`font-medium ${
                preview.summary.belowGuardrailCount > 0 ? 'text-red-700' : 'text-emerald-700'
              }`}
            >
              {preview.summary.belowGuardrailCount} item
              {preview.summary.belowGuardrailCount === 1 ? '' : 's'} below required cost + margin
              {preview.summary.belowCostCount > 0
                ? ` (${preview.summary.belowCostCount} below cost)`
                : ''}
            </div>
            <div className="text-[11px] text-slate-500">
              Approval required before POS changes · Payload {payloadKb} / 60 KB
            </div>
          </div>
        </div>

        {/* Maker-Checker Submission Bar */}
        {!readOnly && (
          <div className="pt-1 flex flex-col lg:flex-row lg:items-end justify-between gap-4">
            <div className="flex-1 space-y-2">
              <div className="text-xs">
                <label className="block text-slate-600 font-medium mb-1">
                  Approval reason (sent with Maker–Checker request)
                </label>
                <input
                  type="text"
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  placeholder="e.g., Supplier cost increase + Q1 retail margin rebalance"
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-slate-900"
                />
              </div>

              {changedBelowGuardrailCount > 0 && (
                <label className="flex items-start gap-2 text-xs text-red-700 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={ackBelowFloor}
                    onChange={(e) => setAckBelowFloor(e.target.checked)}
                    className="mt-0.5 rounded border-red-300 text-red-600 focus:ring-red-500"
                  />
                  <span>
                    I acknowledge {changedBelowGuardrailCount} item(s) are priced below the required cost/margin guardrail and flag this request for critical Checker review.
                  </span>
                </label>
              )}

              {payloadTooLarge && (
                <p className="text-xs text-red-700 font-medium">
                  Payload exceeds 60 KB ({payloadKb} KB). Narrow the scope to one category or selected products so all changes submit as one approval request.
                </p>
              )}
            </div>

            <button
              type="button"
              onClick={handleOpenSubmit}
              disabled={!canOpenApproval}
              className="inline-flex items-center justify-center gap-2 px-5 py-2.5 text-xs font-semibold text-white bg-teal-700 hover:bg-teal-800 rounded-lg disabled:opacity-45 disabled:cursor-not-allowed whitespace-nowrap cursor-pointer shrink-0"
            >
              <ShieldCheck className="w-4 h-4" />
              <span>
                Submit Bulk Approval ({changedRows.length})
              </span>
            </button>
          </div>
        )}
      </div>

      {/* Single Maker-Checker Approval Modal */}
      {showApprovalModal && maker && (
        <ApprovalPinModal
          store={store}
          members={members}
          ownerEmail={ownerEmail}
          maker={maker}
          branchId="wh_main"
          actionType="PRICE_OVERRIDE"
          entityType="product"
          entityId="bulk_retail_pricing"
          entityRef={`BULK-${changedRows.length}`}
          summary={effectiveSummary}
          payloadJson={payloadJson}
          reasons={approvalReasons}
          severity={changedBelowGuardrailCount > 0 ? 'critical' : 'warning'}
          diffRows={modalDiffRows}
          initialReason={reason}
          onApprovedByPin={async (checker, finalReason, checkerNote) => {
            const res = await executeInlinePinBulkRetailPrice({
              store,
              snapshot,
              reason: finalReason,
              maker,
              checker,
              checkerNote,
              payloadJson,
            });
            setShowApprovalModal(false);
            setManualOverrides({});
            setReason('');
            setAckBelowFloor(false);
            setFeedback({
              type: 'ok',
              msg: `Approved & updated ${res.updatedCount} retail price(s) via Manager PIN (${checker.name}). Audit logged.`,
            });
          }}
          onSubmittedToQueue={async () => {
            setShowApprovalModal(false);
            setManualOverrides({});
            setReason('');
            setAckBelowFloor(false);
            setFeedback({
              type: 'ok',
              msg: `Submitted ${changedRows.length} retail price change(s) as one Maker–Checker approval request.`,
            });
          }}
          onClose={() => setShowApprovalModal(false)}
        />
      )}
    </div>
  );
}
