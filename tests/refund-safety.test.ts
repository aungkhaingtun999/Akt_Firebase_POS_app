import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import {
  buildRefundPlanFromQuantities,
  computeRemainingRestockLines,
  computeSaleRefundState,
  resolveRefundDocId,
  validateRefundSubmission,
} from '../src/lib/refund';
import type { Refund, Sale } from '../src/types/erp';

function makeSale(overrides: Partial<Sale> = {}): Sale {
  return {
    id: 'sale_1',
    ownerId: 'store_a',
    invoiceNo: 'INV-0001',
    warehouseId: 'wh_main',
    pricingTier: 'retail',
    items: [
      {
        productId: 'p1',
        sku: 'SKU-1',
        name: 'Jasmine Rice',
        qty: 2,
        unitPrice: 5000,
        discount: 0,
        lineTotal: 10000,
        unitCogs: 3500,
        lineCogs: 7000,
      },
      {
        productId: 'p2',
        sku: 'SKU-2',
        name: 'Shan Tea',
        qty: 1,
        unitPrice: 4000,
        discount: 0,
        lineTotal: 4000,
        unitCogs: 2500,
        lineCogs: 2500,
      },
    ],
    subtotal: 14000,
    discountAmount: 0,
    taxAmount: 0,
    total: 14000,
    totalCogs: 9500,
    grossProfit: 4500,
    refundedAmount: 0,
    paymentMethod: 'cash',
    status: 'completed',
    saleDate: '2026-12-25',
    ...overrides,
  };
}

function makeRefund(overrides: Partial<Refund> = {}): Refund {
  return {
    id: 'ref_1',
    ownerId: 'store_a',
    saleId: 'sale_1',
    invoiceNo: 'INV-0001',
    items: [
      {
        productId: 'p1',
        name: 'Jasmine Rice',
        qty: 1,
        unitPrice: 5000,
        amount: 5000,
      },
    ],
    refundAmount: 5000,
    restock: true,
    reason: 'Returned 1 bag',
    ...overrides,
  };
}

test('USD refund planning preserves cents across sequential partial refunds', () => {
  const sale = makeSale({
    subtotal: 10.5,
    discountAmount: 0,
    taxAmount: 0,
    total: 10.5,
    totalCogs: 5,
    grossProfit: 5.5,
    items: [{
      productId: 'p1',
      sku: 'USD-1',
      name: 'USD Test Item',
      qty: 2,
      unitPrice: 5.25,
      discount: 0,
      lineTotal: 10.5,
      unitCogs: 2.5,
      lineCogs: 5,
    }],
  });

  const firstState = computeSaleRefundState(sale, [], 'USD');
  assert.equal(firstState.saleTotal, 10.5);
  assert.equal(firstState.remainingAmount, 10.5);
  const firstPlan = buildRefundPlanFromQuantities(firstState, { p1: 1 });
  assert.ok(firstPlan);
  assert.equal(firstPlan.totalRefund, 5.25);
  assert.equal(firstPlan.newRefundedAmount, 5.25);
  assert.equal(validateRefundSubmission(firstState, firstPlan.items).totalRefund, 5.25);

  const prior = makeRefund({
    saleId: sale.id,
    items: firstPlan.items,
    refundAmount: 5.25,
  });
  const partialSale = makeSale({
    ...sale,
    status: 'partial_refund',
    refundedAmount: 5.25,
  });
  const secondState = computeSaleRefundState(partialSale, [prior], 'USD');
  assert.equal(secondState.remainingAmount, 5.25);
  assert.equal(secondState.lineMap.get('p1')?.remainingQty, 1);
  const secondPlan = buildRefundPlanFromQuantities(secondState, { p1: 1 });
  assert.ok(secondPlan);
  assert.equal(secondPlan.totalRefund, 5.25);
  assert.equal(secondPlan.newRefundedAmount, 10.5);
  assert.equal(secondPlan.newStatus, 'refunded');
});

test('full refund transitions sale to refunded and blocks second refund', () => {
  const sale = makeSale();
  const state1 = computeSaleRefundState(sale, []);
  assert.equal(state1.canRefund, true);
  assert.equal(state1.remainingAmount, 14000);

  const plan = buildRefundPlanFromQuantities(state1, { p1: 2, p2: 1 });
  assert.ok(plan);
  assert.equal(plan.totalRefund, 14000);
  assert.equal(plan.newRefundedAmount, 14000);
  assert.equal(plan.newStatus, 'refunded');

  const validated = validateRefundSubmission(state1, plan.items);
  assert.equal(validated.newStatus, 'refunded');

  // Attempt second refund after sale is marked refunded
  const refundedSale = makeSale({ status: 'refunded', refundedAmount: 14000 });
  const priorRefund = makeRefund({ items: plan.items, refundAmount: 14000 });
  const state2 = computeSaleRefundState(refundedSale, [priorRefund]);
  assert.equal(state2.canRefund, false);
  assert.equal(state2.remainingAmount, 0);
  assert.throws(() => validateRefundSubmission(state2, plan.items), /already been refunded/i);
});

test('partial refund subtracts already-refunded item qty and blocks double refunding same item', () => {
  const sale = makeSale({ status: 'partial_refund', refundedAmount: 5000 });
  const prior = makeRefund({
    items: [{ productId: 'p1', name: 'Jasmine Rice', qty: 1, unitPrice: 5000, amount: 5000 }],
    refundAmount: 5000,
  });

  const state = computeSaleRefundState(sale, [prior]);
  assert.equal(state.canRefund, true);
  assert.equal(state.remainingAmount, 9000);
  assert.equal(state.lineMap.get('p1')?.alreadyRefundedQty, 1);
  assert.equal(state.lineMap.get('p1')?.remainingQty, 1);
  assert.equal(state.lineMap.get('p2')?.remainingQty, 1);

  // Trying to refund 2 of p1 again must throw!
  assert.throws(
    () =>
      validateRefundSubmission(state, [
        { productId: 'p1', name: 'Jasmine Rice', qty: 2, unitPrice: 5000, amount: 10000 },
      ]),
    /Only 1 remaining refundable/i,
  );

  // Refunding the remaining 1 of p1 and 1 of p2 completes the refund cleanly
  const finalPlan = buildRefundPlanFromQuantities(state, { p1: 1, p2: 1 });
  assert.ok(finalPlan);
  assert.equal(finalPlan.totalRefund, 9000);
  assert.equal(finalPlan.newRefundedAmount, 14000);
  assert.equal(finalPlan.newStatus, 'refunded');
  assert.doesNotThrow(() => validateRefundSubmission(state, finalPlan.items));
});

test('tax and order-level discount reconcile to exact remainingAmount so sale never gets stuck in partial_refund', () => {
  // Tax case: subtotal 10000 + tax 500 = total 10500
  const taxedSale = makeSale({
    items: [
      {
        productId: 'p1',
        sku: 'SKU-1',
        name: 'Jasmine Rice',
        qty: 2,
        unitPrice: 5000,
        discount: 0,
        lineTotal: 10000,
        unitCogs: 3500,
        lineCogs: 7000,
      },
    ],
    subtotal: 10000,
    taxAmount: 500,
    total: 10500,
  });
  const taxState = computeSaleRefundState(taxedSale, []);
  const fullTaxPlan = buildRefundPlanFromQuantities(taxState, { p1: 2 });
  assert.ok(fullTaxPlan);
  assert.equal(fullTaxPlan.totalRefund, 10500);
  assert.equal(fullTaxPlan.newStatus, 'refunded');

  // Partial then remaining on taxed sale
  const partialTaxPlan = buildRefundPlanFromQuantities(taxState, { p1: 1 });
  assert.ok(partialTaxPlan);
  assert.equal(partialTaxPlan.totalRefund, 5000);
  assert.equal(partialTaxPlan.newStatus, 'partial_refund');

  const afterPartialState = computeSaleRefundState(
    { ...taxedSale, status: 'partial_refund', refundedAmount: 5000 },
    [makeRefund({ items: partialTaxPlan.items, refundAmount: 5000 })],
  );
  const restTaxPlan = buildRefundPlanFromQuantities(afterPartialState, { p1: 1 });
  assert.ok(restTaxPlan);
  assert.equal(restTaxPlan.totalRefund, 5500);
  assert.equal(restTaxPlan.newRefundedAmount, 10500);
  assert.equal(restTaxPlan.newStatus, 'refunded');

  // Order discount case: subtotal 10000 - discount 2000 = total 8000
  const discSale = makeSale({
    items: [
      {
        productId: 'p1',
        sku: 'SKU-1',
        name: 'Jasmine Rice',
        qty: 2,
        unitPrice: 5000,
        discount: 0,
        lineTotal: 10000,
        unitCogs: 3500,
        lineCogs: 7000,
      },
    ],
    subtotal: 10000,
    discountAmount: 2000,
    total: 8000,
  });
  const discState = computeSaleRefundState(discSale, []);
  const discPlan = buildRefundPlanFromQuantities(discState, { p1: 1 });
  assert.ok(discPlan);
  assert.equal(discPlan.totalRefund, 4000);
  assert.equal(discPlan.newStatus, 'partial_refund');
});

test('voided sale and stale refundedAmount cannot be refunded again', () => {
  const voided = makeSale({ status: 'voided', refundedAmount: 14000 });
  const voidState = computeSaleRefundState(voided, []);
  assert.equal(voidState.canRefund, false);
  assert.throws(
    () =>
      validateRefundSubmission(voidState, [
        { productId: 'p1', name: 'Jasmine Rice', qty: 1, unitPrice: 5000, amount: 5000 },
      ]),
    /already been voided/i,
  );

  // Even if legacy sale.refundedAmount is stale (0), prior refund docs summing to total block refund
  const staleSale = makeSale({ status: 'completed', refundedAmount: 0, total: 10000 });
  const staleState = computeSaleRefundState(staleSale, [
    makeRefund({ refundAmount: 10000, items: [{ productId: 'p1', name: 'Jasmine Rice', qty: 2, unitPrice: 5000, amount: 10000 }] }),
  ]);
  assert.equal(staleState.canRefund, false);
  assert.equal(staleState.remainingAmount, 0);
  assert.throws(
    () =>
      validateRefundSubmission(staleState, [
        { productId: 'p2', name: 'Shan Tea', qty: 1, unitPrice: 4000, amount: 4000 },
      ]),
    /already been fully refunded/i,
  );
});

test('duplicate productId lines aggregate accurately and void restock skips already-restocked qty', () => {
  const dupSale = makeSale({
    items: [
      {
        productId: 'p1',
        sku: 'SKU-1',
        name: 'Jasmine Rice',
        qty: 2,
        unitPrice: 5000,
        discount: 0,
        lineTotal: 10000,
        unitCogs: 3000,
        lineCogs: 6000,
      },
      {
        productId: 'p1',
        sku: 'SKU-1',
        name: 'Jasmine Rice',
        qty: 3,
        unitPrice: 5000,
        discount: 0,
        lineTotal: 15000,
        unitCogs: 4000,
        lineCogs: 12000,
      },
    ],
    subtotal: 25000,
    total: 25000,
    totalCogs: 18000,
    grossProfit: 7000,
  });

  const priorRestocked = makeRefund({
    restock: true,
    refundAmount: 10000,
    items: [{ productId: 'p1', name: 'Jasmine Rice', qty: 2, unitPrice: 5000, amount: 10000 }],
  });

  const state = computeSaleRefundState(dupSale, [priorRestocked]);
  assert.equal(state.lines.length, 1);
  assert.equal(state.lines[0].soldQty, 5);
  assert.equal(state.lines[0].alreadyRefundedQty, 2);
  assert.equal(state.lines[0].remainingQty, 3);

  const restockAfterPartial = computeRemainingRestockLines(dupSale, [priorRestocked]);
  assert.equal(restockAfterPartial.length, 1);
  assert.equal(restockAfterPartial[0].qty, 3);
  assert.equal(restockAfterPartial[0].unitCost, 3600);

  // Prior refund with restock=false must still allow restocking all 5 on void
  const priorNoRestock = makeRefund({
    restock: false,
    refundAmount: 10000,
    items: [{ productId: 'p1', name: 'Jasmine Rice', qty: 2, unitPrice: 5000, amount: 10000 }],
  });
  const restockIfNotRestocked = computeRemainingRestockLines(dupSale, [priorNoRestock]);
  assert.equal(restockIfNotRestocked[0].qty, 5);
});

test('client cannot inflate a refund line amount above the live sale calculation', () => {
  const sale = makeSale();
  const state = computeSaleRefundState(sale, []);
  assert.throws(
    () => validateRefundSubmission(state, [
      { productId: 'p1', name: 'Jasmine Rice', qty: 1, unitPrice: 9000, amount: 9000 },
    ]),
    /does not match the remaining sale balance/i,
  );
});

test('resolveRefundDocId produces deterministic safe IDs for idempotency retries', () => {
  const first = resolveRefundDocId('ref_abc-123');
  const second = resolveRefundDocId('ref_abc-123');
  assert.equal(first.refundDocId, second.refundDocId);
  assert.match(first.refundDocId, /^[a-zA-Z0-9_-]+$/);

  const auto1 = resolveRefundDocId();
  const auto2 = resolveRefundDocId();
  assert.notEqual(auto1.refundDocId, auto2.refundDocId);
});

test('firestore.rules enforces monotonic refundedAmount, exact status transitions, and balanced braces', () => {
  const rules = readFileSync(resolve(process.cwd(), 'firestore.rules'), 'utf8');
  assert.match(rules, /incoming\(\)\.refundedAmount > existing\(\)\.refundedAmount/);
  assert.match(rules, /incoming\(\)\.refundedAmount <= existing\(\)\.total/);
  assert.match(rules, /incoming\(\)\.refundedAmount >= existing\(\)\.total[\s\S]*?'refunded'[\s\S]*?'partial_refund'/);
  assert.match(rules, /data\.refundAmount is number && data\.refundAmount > 0/);
  assert.match(rules, /!\(existing\(\)\.status in \['refunded', 'voided'\]\)/);

  let depth = 0;
  for (const ch of rules) {
    if (ch === '{') depth += 1;
    if (ch === '}') depth -= 1;
    assert.ok(depth >= 0, 'Unbalanced closing brace in firestore.rules');
  }
  assert.equal(depth, 0, 'Unbalanced opening brace in firestore.rules');
});
