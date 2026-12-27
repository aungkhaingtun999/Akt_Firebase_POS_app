import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  applyPriceRounding,
  buildBulkPricingPreview,
  calculateGrossMarginPct,
  calculatePriceFloor,
  clampMinMarginPct,
  computeFormulaPrice,
  getTargetProductsForBulkPricing,
} from '../src/lib/bulkPricing';
import type { Product } from '../src/types/erp';

function product(overrides: Partial<Product> & Pick<Product, 'id' | 'sku' | 'name'>): Product {
  return {
    ownerId: 'store_test',
    categoryId: 'cat_1',
    unit: 'pcs',
    retailPrice: 10000,
    wholesalePrice: 9000,
    lastCost: 7000,
    stock: 20,
    minStock: 5,
    isActive: true,
    ...overrides,
  };
}

test('price floor protects the requested gross margin', () => {
  assert.equal(calculatePriceFloor(7000, 30), 10000);
  assert.equal(calculatePriceFloor(0, 30), 0);
  assert.equal(clampMinMarginPct(99), 95);
  const floor = calculatePriceFloor(3333, 20);
  assert.ok((calculateGrossMarginPct(floor, 3333) ?? 0) >= 20);
});

test('rounding modes produce deterministic prices', () => {
  assert.equal(applyPriceRounding(3249, 'none'), 3249);
  assert.equal(applyPriceRounding(3230, 'nearest_50'), 3250);
  assert.equal(applyPriceRounding(3260, 'nearest_100'), 3300);
  assert.equal(applyPriceRounding(3260, 'nearest_500'), 3500);
  assert.equal(applyPriceRounding(3850, 'charm_900'), 3900);
});

test('all seven bulk pricing formulas calculate expected prices', () => {
  const p = product({ id: 'p1', sku: 'S1', name: 'Tea', retailPrice: 3200, lastCost: 2000 });
  assert.equal(computeFormulaPrice(p, 'increase_pct', 10), 3520);
  assert.equal(computeFormulaPrice(p, 'decrease_pct', 10), 2880);
  assert.equal(computeFormulaPrice(p, 'increase_fixed', 500), 3700);
  assert.equal(computeFormulaPrice(p, 'decrease_fixed', 5000), 0);
  assert.equal(computeFormulaPrice(p, 'target_margin_pct', 20), 2500);
  assert.equal(computeFormulaPrice(p, 'markup_cost_pct', 50), 3000);
  assert.equal(computeFormulaPrice(p, 'set_exact', 4900), 4900);
});

test('bulk scope selection filters all, category, and selected products', () => {
  const list = [
    product({ id: 'p1', sku: 'A', name: 'A', categoryId: 'cat_a' }),
    product({ id: 'p2', sku: 'B', name: 'B', categoryId: 'cat_b' }),
    product({ id: 'p3', sku: 'C', name: 'C', categoryId: 'cat_a' }),
  ];
  assert.equal(getTargetProductsForBulkPricing({ products: list, scope: 'all', categoryId: '', selectedProductIds: [] }).length, 3);
  assert.deepEqual(getTargetProductsForBulkPricing({ products: list, scope: 'category', categoryId: 'cat_a', selectedProductIds: [] }).map(p => p.id), ['p1', 'p3']);
  assert.deepEqual(getTargetProductsForBulkPricing({ products: list, scope: 'selected', categoryId: '', selectedProductIds: ['p2'] }).map(p => p.id), ['p2']);
});

test('manual overrides and below-cost / minimum-margin guardrails are flagged', () => {
  const preview = buildBulkPricingPreview({
    products: [
      product({ id: 'p1', sku: 'TEA', name: 'Tea', retailPrice: 3200, lastCost: 2500 }),
      product({ id: 'p2', sku: 'OIL', name: 'Oil', retailPrice: 15000, lastCost: 10000 }),
      product({ id: 'p3', sku: 'CUP', name: 'Cup', retailPrice: 5000, lastCost: 3000 }),
    ],
    formula: 'increase_pct',
    formulaValue: 10,
    rounding: 'none',
    minMarginPct: 25,
    manualOverrides: { p1: 2400, p3: 3900 },
  });
  assert.equal(preview.rows[0].belowCost, true);
  assert.equal(preview.rows[0].belowGuardrail, true);
  assert.equal(preview.rows[2].belowMinMargin, true);
  assert.equal(preview.rows[2].priceFloor, 4000);
  assert.equal(preview.summary.belowCostCount, 1);
  assert.equal(preview.summary.belowGuardrailCount, 2);
});
