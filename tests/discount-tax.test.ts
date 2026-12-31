import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import {
  aggregateTaxDiscountReport,
  buildDiscountComplianceSummary,
  buildTaxExemptionSummary,
  calculateDiscountAndTax,
  formatTaxDisplayLabel,
  validateDiscountAndTaxInput,
} from '../src/lib/discount-tax';
import { assertValidSaleTotals } from '../src/lib/stock-allocation';
import type { Sale } from '../src/types/erp';

test('exclusive tax calculation reconciles line discounts, percent order discount, and total', () => {
  const res = calculateDiscountAndTax({
    subtotal: 0,
    items: [
      { unitPrice: 10000, qty: 2, discount: 1000 }, // gross 20000, net 19000
      { unitPrice: 5000, qty: 1, discount: 0 }, // gross 5000, net 5000
    ],
    orderDiscountType: 'percent',
    orderDiscountValue: 10, // 10% of 24000 = 2400
    discountReason: 'VIP promo',
    taxRate: 5,
    taxMode: 'exclusive',
    taxLabel: 'Commercial Tax',
  });

  assert.equal(res.grossBeforeDiscounts, 25000);
  assert.equal(res.lineDiscountTotal, 1000);
  assert.equal(res.subtotal, 24000);
  assert.equal(res.orderDiscountAmount, 2400);
  assert.equal(res.totalDiscountAmount, 3400);
  assert.equal(res.netAfterDiscount, 21600);
  assert.equal(res.taxableAmount, 21600);
  assert.equal(res.taxAmount, 1080);
  assert.equal(res.total, 22680);
  assert.equal(res.taxableAmount + res.taxAmount, res.total);
  assert.equal(res.effectiveDiscountPct, 13.6);
  assert.equal(formatTaxDisplayLabel(res), 'Commercial Tax (5% excl.)');
});

test('THB and USD retain two-decimal currency precision while MMK stays whole-unit', () => {
  const thb = calculateDiscountAndTax({
    currency: 'THB',
    subtotal: 100.25,
    orderDiscountValue: 10.15,
    taxRate: 7,
    taxMode: 'exclusive',
  });
  assert.equal(thb.subtotal, 100.25);
  assert.equal(thb.orderDiscountAmount, 10.15);
  assert.equal(thb.taxableAmount, 90.1);
  assert.equal(thb.taxAmount, 6.31);
  assert.equal(thb.total, 96.41);

  const usd = calculateDiscountAndTax({
    currency: 'USD',
    subtotal: 105.005,
    orderDiscountValue: 0,
    taxRate: 5,
    taxMode: 'inclusive',
  });
  assert.equal(usd.subtotal, 105.01);
  assert.equal(usd.taxableAmount, 100.01);
  assert.equal(usd.taxAmount, 5);
  assert.equal(usd.total, 105.01);

  const mmk = calculateDiscountAndTax({
    currency: 'MMK',
    subtotal: 100.6,
    orderDiscountValue: 0,
    taxRate: 0,
  });
  assert.equal(mmk.subtotal, 101);
});

test('inclusive tax calculation extracts tax accurately with exact rounding invariant', () => {
  const res = calculateDiscountAndTax({
    subtotal: 10000,
    orderDiscountType: 'amount',
    orderDiscountValue: 0,
    taxRate: 7,
    taxMode: 'inclusive',
    taxLabel: 'VAT',
  });

  assert.equal(res.total, 10000);
  assert.equal(res.taxableAmount + res.taxAmount, res.total);
  assert.equal(res.taxableAmount, Math.round(10000 / 1.07));
  assert.equal(res.taxAmount, 10000 - res.taxableAmount);
  assert.equal(formatTaxDisplayLabel(res), 'VAT (7% incl.)');
  assert.doesNotThrow(() =>
    assertValidSaleTotals({
      subtotal: res.subtotal,
      discountAmount: res.orderDiscountAmount,
      taxAmount: res.taxAmount,
      total: res.total,
      totalCogs: 6000,
      taxableAmount: res.taxableAmount,
      taxMode: 'inclusive',
    }),
  );
});

test('tax-exempt calculation zeroes tax, requires reason in validation, and builds compliance log', () => {
  const invalid = validateDiscountAndTaxInput({
    subtotal: 15000,
    orderDiscountValue: 0,
    taxRate: 5,
    taxExempt: true,
    taxExemptReason: '   ',
  });
  assert.equal(invalid.valid, false);
  assert.match(invalid.errors[0], /reason is required/i);

  const valid = validateDiscountAndTaxInput({
    subtotal: 15000,
    orderDiscountValue: 0,
    taxRate: 5,
    taxExempt: true,
    taxExemptReason: 'NGO Export Certificate #99',
  });
  assert.equal(valid.valid, true);

  const res = calculateDiscountAndTax({
    subtotal: 15000,
    orderDiscountValue: 1000,
    discountReason: 'Bulk order',
    taxRate: 5,
    taxExempt: true,
    taxExemptReason: 'NGO Export Certificate #99',
  });
  assert.equal(res.effectiveTaxRate, 0);
  assert.equal(res.taxableAmount, 0);
  assert.equal(res.taxAmount, 0);
  assert.equal(res.total, 14000);
  assert.match(buildDiscountComplianceSummary('INV-1', res), /\[COMPLIANCE\] INV-1 discounts:/);
  assert.match(buildTaxExemptionSummary('INV-1', res), /NGO Export Certificate #99/);
});

test('validation blocks negative, >100% discount, discount > subtotal, and out-of-range tax rate', () => {
  assert.equal(
    validateDiscountAndTaxInput({ subtotal: 1000, orderDiscountValue: -5, taxRate: 5 }).valid,
    false,
  );
  assert.equal(
    validateDiscountAndTaxInput({
      subtotal: 1000,
      orderDiscountType: 'percent',
      orderDiscountValue: 120,
      taxRate: 5,
    }).valid,
    false,
  );
  assert.equal(
    validateDiscountAndTaxInput({
      subtotal: 1000,
      orderDiscountType: 'amount',
      orderDiscountValue: 1500,
      taxRate: 5,
    }).valid,
    false,
  );
  assert.equal(
    validateDiscountAndTaxInput({ subtotal: 1000, orderDiscountValue: 0, taxRate: 60 }).valid,
    false,
  );
});

test('aggregateTaxDiscountReport sums item + order discounts and groups by rate/mode/exempt', () => {
  const baseSale = (overrides: Partial<Sale>): Sale => ({
    id: 's1',
    ownerId: 'store_a',
    invoiceNo: 'INV-1',
    warehouseId: 'wh_1',
    pricingTier: 'retail',
    items: [
      {
        productId: 'p1',
        sku: 'SKU1',
        name: 'Item',
        qty: 1,
        unitPrice: 10000,
        discount: 0,
        lineTotal: 10000,
        unitCogs: 5000,
        lineCogs: 5000,
      },
    ],
    subtotal: 10000,
    discountAmount: 0,
    taxAmount: 0,
    total: 10000,
    totalCogs: 5000,
    grossProfit: 5000,
    refundedAmount: 0,
    paymentMethod: 'cash',
    status: 'completed',
    saleDate: '2026-12-26',
    ...overrides,
  });

  const report = aggregateTaxDiscountReport([
    baseSale({
      id: 's1',
      items: [
        {
          productId: 'p1',
          sku: 'SKU1',
          name: 'Tea',
          qty: 1,
          unitPrice: 10000,
          discount: 500,
          lineTotal: 9500,
          unitCogs: 4000,
          lineCogs: 4000,
        },
      ],
      subtotal: 9500,
      lineDiscountTotal: 500,
      discountAmount: 500,
      discountType: 'amount',
      discountReason: 'Member',
      taxRate: 5,
      taxMode: 'exclusive',
      taxLabel: 'Commercial Tax',
      taxableAmount: 9000,
      taxAmount: 450,
      total: 9450,
    }),
    baseSale({
      id: 's2',
      subtotal: 10000,
      discountAmount: 0,
      taxRate: 5,
      taxMode: 'inclusive',
      taxLabel: 'Commercial Tax',
      taxableAmount: 9524,
      taxAmount: 476,
      total: 10000,
    }),
    baseSale({
      id: 's3',
      subtotal: 8000,
      discountAmount: 800,
      discountType: 'percent',
      discountValue: 10,
      taxExempt: true,
      taxExemptReason: 'Embassy',
      taxableAmount: 0,
      taxAmount: 0,
      total: 7200,
    }),
  ]);

  assert.equal(report.lineDiscountTotal, 500);
  assert.equal(report.orderDiscountTotal, 1300);
  assert.equal(report.totalDiscountsGranted, 1800);
  assert.equal(report.discountedInvoiceCount, 2);
  assert.equal(report.percentDiscountInvoiceCount, 1);
  assert.equal(report.reasonRecordedDiscountCount, 1);
  assert.equal(report.taxableSales, 18524);
  assert.equal(report.taxExemptSales, 7200);
  assert.equal(report.taxExemptInvoiceCount, 1);
  assert.equal(report.taxCollected, 926);
  assert.equal(report.byTaxRate.length, 3);
});

test('firestore.rules validates all new discount/tax store and sale fields', () => {
  const rules = readFileSync(resolve(process.cwd(), 'firestore.rules'), 'utf8');
  for (const field of ['taxMode', 'taxLabel', 'taxRegistrationNo']) {
    assert.ok(rules.includes(`'${field}'`), `Missing ${field} in firestore.rules`);
  }
  for (const field of [
    'lineDiscountTotal',
    'discountType',
    'discountValue',
    'discountReason',
    'taxRate',
    'taxMode',
    'taxLabel',
    'taxableAmount',
    'taxExempt',
    'taxExemptReason',
  ]) {
    assert.ok(rules.includes(`'${field}'`), `Missing ${field} in firestore.rules`);
  }
});
