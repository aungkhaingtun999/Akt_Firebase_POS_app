import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  applyPriceRounding,
  buildBulkPricingPreview,
  calculateGrossMarginPct,
  calculatePriceFloor,
  clampMinMarginPct,
  computeFormulaPrice,
  getTargetProductsForBulkPricing,
} from '../src/lib/bulkPricing';
import {
  buildApprovalDiffRows,
  type BulkRetailPricePayloadSnapshot,
} from '../src/lib/approvalPolicy';
import type { ApprovalRequest, Product } from '../src/types/erp';

function makeProduct(overrides: Partial<Product> & { id: string; sku: string; name: string }): Product {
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

test('calculatePriceFloor computes cost / (1 - margin%) rounded up', () => {
  assert.equal(calculatePriceFloor(7000, 0), 7000);
  // 7000 / 0.7 = 10000
  assert.equal(calculatePriceFloor(7000, 30), 10000);
  // 7500 / 0.75 = 10000
  assert.equal(calculatePriceFloor(7500, 25), 10000);
  // Guaranteed ceil so margin >= target
  const floor = calculatePriceFloor(3333, 20);
  assert.equal(floor, Math.ceil(3333 / 0.8));
  const actualMargin = calculateGrossMarginPct(floor, 3333);
  assert.ok(actualMargin !== null && actualMargin >= 20);
  // Zero cost returns zero floor
  assert.equal(calculatePriceFloor(0, 30), 0);
  // Margin clamped safely at 95%
  assert.equal(clampMinMarginPct(99), 95);
  assert.equal(clampMinMarginPct(-10), 0);
});

test('applyPriceRounding handles all rounding modes accurately', () => {
  assert.equal(applyPriceRounding(3249, 'none'), 3249);
  assert.equal(applyPriceRounding(3230, 'nearest_50'), 3250);
  assert.equal(applyPriceRounding(3260, 'nearest_100'), 3300);
  assert.equal(applyPriceRounding(3240, 'nearest_500'), 3000);
  assert.equal(applyPriceRounding(3260, 'nearest_500'), 3500);
  assert.equal(applyPriceRounding(3850, 'charm_900'), 3900);
  assert.equal(applyPriceRounding(3100, 'charm_900'), 2900);
  assert.equal(applyPriceRounding(0, 'nearest_500'), 0);
});

test('computeFormulaPrice supports all 7 pricing formulas', () => {
  const p = makeProduct({ id: 'p1', sku: 'S1', name: 'Tea', retailPrice: 3200, lastCost: 2000 });
  assert.equal(computeFormulaPrice(p, 'increase_pct', 10), 3520);
  assert.equal(computeFormulaPrice(p, 'decrease_pct', 10), 2880);
  assert.equal(computeFormulaPrice(p, 'increase_fixed', 500), 3700);
  assert.equal(computeFormulaPrice(p, 'decrease_fixed', 5000), 0);
  // target margin 20% from cost 2000 -> 2000 / 0.8 = 2500
  assert.equal(computeFormulaPrice(p, 'target_margin_pct', 20), 2500);
  // markup 50% over cost 2000 -> 3000
  assert.equal(computeFormulaPrice(p, 'markup_cost_pct', 50), 3000);
  assert.equal(computeFormulaPrice(p, 'set_exact', 4900), 4900);
});

test('getTargetProductsForBulkPricing filters by all, category, and selected', () => {
  const list = [
    makeProduct({ id: 'p1', sku: 'A', name: 'A', categoryId: 'cat_a' }),
    makeProduct({ id: 'p2', sku: 'B', name: 'B', categoryId: 'cat_b' }),
    makeProduct({ id: 'p3', sku: 'C', name: 'C', categoryId: 'cat_a' }),
  ];
  assert.equal(
    getTargetProductsForBulkPricing({ products: list, scope: 'all', categoryId: '', selectedProductIds: [] }).length,
    3,
  );
  assert.deepEqual(
    getTargetProductsForBulkPricing({ products: list, scope: 'category', categoryId: 'cat_a', selectedProductIds: [] }).map((p) => p.id),
    ['p1', 'p3'],
  );
  assert.deepEqual(
    getTargetProductsForBulkPricing({ products: list, scope: 'selected', categoryId: '', selectedProductIds: ['p2'] }).map((p) => p.id),
    ['p2'],
  );
});

test('buildBulkPricingPreview supports manual overrides and red guardrail flags', () => {
  const products = [
    makeProduct({ id: 'p1', sku: 'TEA', name: 'Green Tea', retailPrice: 3200, lastCost: 2500 }),
    makeProduct({ id: 'p2', sku: 'OIL', name: 'Sesame Oil', retailPrice: 15000, lastCost: 10000 }),
    makeProduct({ id: 'p3', sku: 'CUP', name: 'Cup', retailPrice: 5000, lastCost: 3000 }),
  ];

  const preview = buildBulkPricingPreview({
    products,
    formula: 'increase_pct',
    formulaValue: 10,
    rounding: 'none',
    minMarginPct: 25,
    manualOverrides: {
      p1: 2400, // below cost!
      p3: 3900, // above cost (3000) but margin 23.1% < 25% floor (4000)
    },
  });

  const [r1, r2, r3] = preview.rows;
  assert.equal(r1.isManualOverride, true);
  assert.equal(r1.newPrice, 2400);
  assert.equal(r1.belowCost, true);
  assert.equal(r1.belowMinMargin, true);
  assert.equal(r1.belowGuardrail, true);

  assert.equal(r2.isManualOverride, false);
  assert.equal(r2.newPrice, 16500);
  assert.equal(r2.belowGuardrail, false);
  assert.ok(r2.newMarginPct !== null && Math.abs(r2.newMarginPct - ((16500 - 10000) / 16500) * 100) < 0.01);

  assert.equal(r3.isManualOverride, true);
  assert.equal(r3.newPrice, 3900);
  assert.equal(r3.belowCost, false);
  assert.equal(r3.belowMinMargin, true);
  assert.equal(r3.belowGuardrail, true);
  assert.equal(r3.priceFloor, 4000);

  assert.equal(preview.summary.targetCount, 3);
  assert.equal(preview.summary.changedCount, 3);
  assert.equal(preview.summary.manualOverrideCount, 2);
  assert.equal(preview.summary.belowCostCount, 1);
  assert.equal(preview.summary.belowMinMarginCount, 2);
  assert.equal(preview.summary.belowGuardrailCount, 2);
});

test('buildApprovalDiffRows renders BULK_RETAIL_PRICE with flags and overflow summary', () => {
  const items = Array.from({ length: 15 }, (_, idx) => ({
    productId: `p_${idx}`,
    sku: `SKU-${idx}`,
    name: `Item ${idx}`,
    cost: 1000,
    expectedRetailPrice: 1200,
    newRetailPrice: idx === 0 ? 900 : idx === 1 ? 1100 : 1500,
    newMarginPct: idx === 0 ? -11.1 : idx === 1 ? 9.1 : 33.3,
    priceFloor: 1334,
    isManualOverride: idx === 0 || idx === 1,
    belowCost: idx === 0,
    belowMinMargin: idx <= 1,
  }));

  const snap: BulkRetailPricePayloadSnapshot = {
    kind: 'BULK_RETAIL_PRICE',
    scope: 'all',
    scopeLabel: 'All products',
    formula: 'increase_pct',
    formulaLabel: 'Increase current retail by %',
    formulaValue: 10,
    rounding: 'none',
    minMarginPct: 25,
    totalTargets: 15,
    changeCount: 15,
    manualOverrideCount: 2,
    belowGuardrailCount: 2,
    belowCostCount: 1,
    avgCurrentMarginPct: 16.7,
    avgNewMarginPct: 28.1,
    avgPriceDeltaPct: 19.4,
    items,
    original: { changeCount: 15, avgMarginPct: 16.7 },
    requested: { changeCount: 15, manualOverrideCount: 2, belowGuardrailCount: 2, avgMarginPct: 28.1 },
  };

  const req: ApprovalRequest = {
    id: 'req_1',
    ownerId: 'store_test',
    tenantId: 'store_test',
    branchId: 'wh_main',
    actionType: 'PRICE_OVERRIDE',
    entityType: 'product',
    entityId: 'bulk_retail_pricing',
    summary: 'Bulk retail price update',
    payloadJson: JSON.stringify(snap),
    reason: 'Seasonal margin rebalance',
    status: 'PENDING',
    approvalMode: 'queue',
    makerUserId: 'op_1',
    makerName: 'Maker',
    makerRole: 'cashier',
    idempotencyKey: 'idem_1',
    createdAtMs: Date.now(),
    expiresAtMs: Date.now() + 3600000,
  };

  const rows = buildApprovalDiffRows(req, 'MMK');
  assert.ok(rows.length >= 16); // 3 summary rows + 12 item rows + 1 overflow row
  assert.equal(rows[0].label, 'Scope & Formula');
  assert.equal(rows[2].highlight, 'danger');
  assert.ok(rows[3].after.includes('BELOW COST'));
  assert.ok(rows[3].after.includes('MANUAL'));
  assert.ok(rows[4].after.includes('BELOW FLOOR'));
  assert.equal(rows[rows.length - 1].label, 'Additional Products');
  assert.ok(rows[rows.length - 1].before.includes('3 more item(s)'));
});

test('firestore.rules permits PRICE_OVERRIDE approvalRequests and retailPrice product updates', () => {
  const rules = fs.readFileSync('firestore.rules', 'utf8');
  assert.match(rules, /'PRICE_OVERRIDE'/);
  assert.match(rules, /hasOnly\(\[[^\]]*'retailPrice'[^\]]*'version'[^\]]*'updatedAt'\]\)/);
});
