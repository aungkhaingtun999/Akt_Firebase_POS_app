import type { Product } from '../types/erp';

export type BulkPricingScope = 'all' | 'category' | 'selected';

export type BulkPricingFormula =
  | 'increase_pct'
  | 'decrease_pct'
  | 'increase_fixed'
  | 'decrease_fixed'
  | 'target_margin_pct'
  | 'markup_cost_pct'
  | 'set_exact';

export type BulkRoundingMode =
  | 'none'
  | 'nearest_50'
  | 'nearest_100'
  | 'nearest_500'
  | 'charm_900';

export const BULK_FORMULA_OPTIONS: ReadonlyArray<{
  value: BulkPricingFormula;
  label: string;
  inputLabel: string;
  unit: '%' | 'amount';
  defaultValue: number;
  hint: string;
}> = [
  {
    value: 'increase_pct',
    label: 'Increase current retail by %',
    inputLabel: 'Adjustment (%)',
    unit: '%',
    defaultValue: 10,
    hint: 'new = current × (1 + pct ÷ 100)',
  },
  {
    value: 'decrease_pct',
    label: 'Decrease current retail by %',
    inputLabel: 'Reduction (%)',
    unit: '%',
    defaultValue: 5,
    hint: 'new = current × (1 - pct ÷ 100)',
  },
  {
    value: 'increase_fixed',
    label: 'Increase current retail by fixed amount',
    inputLabel: 'Add Amount',
    unit: 'amount',
    defaultValue: 500,
    hint: 'new = current + amount',
  },
  {
    value: 'decrease_fixed',
    label: 'Decrease current retail by fixed amount',
    inputLabel: 'Subtract Amount',
    unit: 'amount',
    defaultValue: 500,
    hint: 'new = max(0, current - amount)',
  },
  {
    value: 'target_margin_pct',
    label: 'Target gross margin % (from cost)',
    inputLabel: 'Target Margin (%)',
    unit: '%',
    defaultValue: 25,
    hint: 'new = cost ÷ (1 - margin ÷ 100)',
  },
  {
    value: 'markup_cost_pct',
    label: 'Markup over cost %',
    inputLabel: 'Markup (%)',
    unit: '%',
    defaultValue: 30,
    hint: 'new = cost × (1 + markup ÷ 100)',
  },
  {
    value: 'set_exact',
    label: 'Set exact retail price',
    inputLabel: 'Exact Retail Price',
    unit: 'amount',
    defaultValue: 0,
    hint: 'Sets the exact same retail price for targeted items',
  },
];

export const BULK_ROUNDING_OPTIONS: ReadonlyArray<{
  value: BulkRoundingMode;
  label: string;
}> = [
  { value: 'none', label: 'Exact (No rounding)' },
  { value: 'nearest_50', label: 'Nearest 50' },
  { value: 'nearest_100', label: 'Nearest 100' },
  { value: 'nearest_500', label: 'Nearest 500' },
  { value: 'charm_900', label: 'Charm ending (…900)' },
];

export function clampMinMarginPct(raw: number): number {
  if (!Number.isFinite(raw)) return 0;
  return Math.max(0, Math.min(95, raw));
}

/**
 * Computes minimum safe retail price floor using exact gross margin formula:
 * floor = cost ÷ (1 - minMarginPct / 100)
 * Rounded UP (ceil) so the resulting margin is guaranteed >= minMarginPct.
 */
export function calculatePriceFloor(cost: number, minMarginPct: number): number {
  const safeCost = Math.max(0, Number.isFinite(cost) ? cost : 0);
  if (safeCost <= 0) return 0;
  const safeMargin = clampMinMarginPct(minMarginPct);
  if (safeMargin <= 0) return Math.ceil(safeCost);
  return Math.ceil(safeCost / (1 - safeMargin / 100));
}

/**
 * Calculates gross margin percentage: (price - cost) / price * 100.
 * Returns null when price <= 0 (undefined margin).
 */
export function calculateGrossMarginPct(price: number, cost: number): number | null {
  if (!Number.isFinite(price) || price <= 0) return null;
  const safeCost = Math.max(0, Number.isFinite(cost) ? cost : 0);
  return ((price - safeCost) / price) * 100;
}

export function applyPriceRounding(price: number, mode: BulkRoundingMode): number {
  const safe = Math.max(0, Number.isFinite(price) ? price : 0);
  if (safe === 0) return 0;
  switch (mode) {
    case 'nearest_50':
      return Math.max(0, Math.round(safe / 50) * 50);
    case 'nearest_100':
      return Math.max(0, Math.round(safe / 100) * 100);
    case 'nearest_500':
      return Math.max(0, Math.round(safe / 500) * 500);
    case 'charm_900': {
      if (safe < 1000) return Math.round(safe / 100) * 100;
      const base = Math.floor(safe / 1000) * 1000;
      const lower = base - 100;
      const same = base + 900;
      const chosen = Math.abs(safe - same) <= Math.abs(safe - lower) ? same : lower;
      return Math.max(0, chosen);
    }
    case 'none':
    default:
      return Math.round(safe);
  }
}

export function computeFormulaPrice(
  product: Pick<Product, 'retailPrice' | 'lastCost'>,
  formula: BulkPricingFormula,
  value: number,
  rounding: BulkRoundingMode = 'none',
): number {
  const current = Math.max(0, Number.isFinite(product.retailPrice) ? product.retailPrice : 0);
  const cost = Math.max(0, Number.isFinite(product.lastCost) ? product.lastCost : 0);
  const safeVal = Number.isFinite(value) ? value : 0;

  let raw = current;
  switch (formula) {
    case 'increase_pct':
      raw = current * (1 + Math.max(0, safeVal) / 100);
      break;
    case 'decrease_pct':
      raw = current * (1 - Math.min(100, Math.max(0, safeVal)) / 100);
      break;
    case 'increase_fixed':
      raw = current + Math.max(0, safeVal);
      break;
    case 'decrease_fixed':
      raw = Math.max(0, current - Math.max(0, safeVal));
      break;
    case 'target_margin_pct': {
      if (cost <= 0) {
        raw = current;
      } else {
        const target = Math.max(0, Math.min(95, safeVal));
        raw = target <= 0 ? cost : cost / (1 - target / 100);
      }
      break;
    }
    case 'markup_cost_pct':
      raw = cost <= 0 ? current : cost * (1 + Math.max(0, safeVal) / 100);
      break;
    case 'set_exact':
      raw = Math.max(0, safeVal);
      break;
  }

  return applyPriceRounding(Math.max(0, raw), rounding);
}

export interface BulkPricingPreviewRow {
  product: Product;
  currentPrice: number;
  formulaPrice: number;
  newPrice: number;
  isManualOverride: boolean;
  cost: number;
  priceFloor: number;
  currentMarginPct: number | null;
  newMarginPct: number | null;
  priceDelta: number;
  priceDeltaPct: number | null;
  belowCost: boolean;
  belowMinMargin: boolean;
  belowGuardrail: boolean;
  changed: boolean;
}

export interface BulkPricingSummary {
  targetCount: number;
  changedCount: number;
  manualOverrideCount: number;
  belowCostCount: number;
  belowMinMarginCount: number;
  belowGuardrailCount: number;
  avgCurrentMarginPct: number | null;
  avgNewMarginPct: number | null;
  avgPriceDeltaPct: number | null;
}

export interface BulkPricingPreviewResult {
  rows: BulkPricingPreviewRow[];
  summary: BulkPricingSummary;
}

export function getTargetProductsForBulkPricing(params: {
  products: Product[];
  scope: BulkPricingScope;
  categoryId: string;
  selectedProductIds: readonly string[];
}): Product[] {
  const { products, scope, categoryId, selectedProductIds } = params;
  if (scope === 'category') {
    return categoryId ? products.filter((p) => p.categoryId === categoryId) : [];
  }
  if (scope === 'selected') {
    const idSet = new Set(selectedProductIds);
    return products.filter((p) => idSet.has(p.id));
  }
  return products;
}

export function buildBulkPricingPreview(params: {
  products: Product[];
  formula: BulkPricingFormula;
  formulaValue: number;
  rounding: BulkRoundingMode;
  minMarginPct: number;
  manualOverrides: Record<string, number | undefined>;
}): BulkPricingPreviewResult {
  const { products, formula, formulaValue, rounding, minMarginPct, manualOverrides } = params;
  const safeMinMargin = clampMinMarginPct(minMarginPct);

  let changedCount = 0;
  let manualOverrideCount = 0;
  let belowCostCount = 0;
  let belowMinMarginCount = 0;
  let belowGuardrailCount = 0;

  let currentPriceSum = 0;
  let newPriceSum = 0;
  const currentMargins: number[] = [];
  const newMargins: number[] = [];

  const rows: BulkPricingPreviewRow[] = products.map((product) => {
    const currentPrice = Math.max(0, Math.round(Number(product.retailPrice) || 0));
    const cost = Math.max(0, Number(product.lastCost) || 0);
    const formulaPrice = computeFormulaPrice(product, formula, formulaValue, rounding);
    const rawManual = manualOverrides[product.id];
    const hasManual = rawManual !== undefined && Number.isFinite(rawManual);
    const newPrice = hasManual ? Math.max(0, Math.round(rawManual)) : formulaPrice;

    const priceFloor = calculatePriceFloor(cost, safeMinMargin);
    const currentMarginPct = cost > 0 ? calculateGrossMarginPct(currentPrice, cost) : null;
    const newMarginPct = cost > 0 ? calculateGrossMarginPct(newPrice, cost) : null;

    const priceDelta = newPrice - currentPrice;
    const priceDeltaPct = currentPrice > 0 ? (priceDelta / currentPrice) * 100 : null;

    const belowCost = cost > 0 && newPrice < cost;
    // Compare against exact floor so rounding never hides a violation
    const belowMinMargin =
      cost > 0 && safeMinMargin > 0 && (newPrice < priceFloor || (newMarginPct !== null && newMarginPct + 1e-9 < safeMinMargin));
    const belowGuardrail = belowCost || belowMinMargin;
    const changed = newPrice !== currentPrice;

    if (changed) changedCount += 1;
    if (hasManual) manualOverrideCount += 1;
    if (belowCost) belowCostCount += 1;
    if (belowMinMargin) belowMinMarginCount += 1;
    if (belowGuardrail) belowGuardrailCount += 1;

    currentPriceSum += currentPrice;
    newPriceSum += newPrice;
    if (currentMarginPct !== null) currentMargins.push(currentMarginPct);
    if (newMarginPct !== null) newMargins.push(newMarginPct);

    return {
      product,
      currentPrice,
      formulaPrice,
      newPrice,
      isManualOverride: hasManual,
      cost,
      priceFloor,
      currentMarginPct,
      newMarginPct,
      priceDelta,
      priceDeltaPct,
      belowCost,
      belowMinMargin,
      belowGuardrail,
      changed,
    };
  });

  const avg = (nums: number[]) =>
    nums.length > 0 ? nums.reduce((acc, v) => acc + v, 0) / nums.length : null;

  return {
    rows,
    summary: {
      targetCount: rows.length,
      changedCount,
      manualOverrideCount,
      belowCostCount,
      belowMinMarginCount,
      belowGuardrailCount,
      avgCurrentMarginPct: avg(currentMargins),
      avgNewMarginPct: avg(newMargins),
      avgPriceDeltaPct:
        currentPriceSum > 0 ? ((newPriceSum - currentPriceSum) / currentPriceSum) * 100 : null,
    },
  };
}
