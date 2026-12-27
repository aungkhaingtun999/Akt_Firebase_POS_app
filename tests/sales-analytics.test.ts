import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  aggregateDailyDetailBreakdown,
  aggregateHourlyBreakdown,
  aggregateMonthlyBreakdown,
  aggregateSalesByCashier,
  aggregateSalesByCategory,
  computePeriodComparison,
  computeSalesSummaryMetrics,
  getPreviousPeriodBounds,
} from '../src/lib/sales-analytics';
import type { Category, Product, Sale, Shift } from '../src/types/erp';

function makeSale(overrides: Partial<Sale>): Sale {
  return {
    id: 'sale_1',
    ownerId: 'store_1',
    invoiceNo: 'INV-1',
    warehouseId: 'wh_1',
    pricingTier: 'retail',
    items: [
      {
        productId: 'p1',
        sku: 'SKU-1',
        name: 'Item 1',
        qty: 1,
        unitPrice: 10000,
        discount: 0,
        lineTotal: 10000,
        unitCogs: 6000,
        lineCogs: 6000,
      },
    ],
    subtotal: 10000,
    discountAmount: 0,
    taxAmount: 500,
    taxRate: 5,
    taxMode: 'exclusive',
    taxableAmount: 10000,
    total: 10500,
    totalCogs: 6000,
    grossProfit: 4000,
    refundedAmount: 0,
    paymentMethod: 'cash',
    status: 'completed',
    saleDate: '2026-12-20',
    createdAt: { seconds: Math.floor(new Date('2026-12-20T10:15:00').getTime() / 1000), nanoseconds: 0 },
    ...overrides,
  };
}

test('computeSalesSummaryMetrics reconciles gross, discounts, tax, grand total, refunds, voids, ATV, and taxable split', () => {
  const sales: Sale[] = [
    makeSale({
      id: 's1',
      items: [{ productId: 'p1', sku: 'S1', name: 'A', qty: 1, unitPrice: 10000, discount: 1000, lineTotal: 9000, unitCogs: 5000, lineCogs: 5000 }],
      subtotal: 9000,
      lineDiscountTotal: 1000,
      discountAmount: 500,
      taxRate: 5,
      taxableAmount: 8500,
      taxAmount: 425,
      total: 8925,
      refundedAmount: 0,
    }),
    makeSale({
      id: 's2',
      subtotal: 20000,
      discountAmount: 0,
      taxExempt: true,
      taxExemptReason: 'NGO Certificate',
      taxRate: 0,
      taxableAmount: 0,
      taxAmount: 0,
      total: 20000,
      refundedAmount: 5000,
      status: 'partial_refund',
    }),
    makeSale({
      id: 's3',
      subtotal: 5000,
      taxAmount: 0,
      taxRate: 0,
      taxableAmount: 5000,
      total: 5000,
    }),
    makeSale({
      id: 's4',
      status: 'voided',
      total: 7000,
    }),
  ];

  const m = computeSalesSummaryMetrics(sales);
  assert.equal(m.transactionCount, 3);
  assert.equal(m.voidCount, 1);
  assert.equal(m.voidTotal, 7000);
  assert.equal(m.lineDiscountTotal, 1000);
  assert.equal(m.orderDiscountTotal, 500);
  assert.equal(m.totalDiscount, 1500);
  assert.equal(m.grossBeforeDiscounts, 10000 + 20000 + 5000);
  assert.equal(m.totalTax, 425);
  assert.equal(m.grandTotal, 8925 + 20000 + 5000);
  assert.equal(m.refundCount, 1);
  assert.equal(m.refundTotal, 5000);
  assert.equal(m.netSales, 33925 - 5000);
  assert.equal(m.averageTransactionValue, Math.round(33925 / 3));
  assert.equal(m.taxableSales, 8500);
  assert.equal(m.taxExemptSales, 20000);
  assert.equal(m.taxExemptCount, 1);
  assert.equal(m.nonTaxableSales, 25000);
});

test('getPreviousPeriodBounds and computePeriodComparison compute exact equal-length delta', () => {
  const prev = getPreviousPeriodBounds('2026-12-10', '2026-12-16');
  assert.deepEqual(prev?.from, '2026-12-03');
  assert.deepEqual(prev?.to, '2026-12-09');
  assert.equal(prev?.days, 7);
  assert.equal(getPreviousPeriodBounds('0000-01-01', '9999-12-31'), null);

  const cur = computeSalesSummaryMetrics([makeSale({ total: 20000, taxAmount: 1000 })]);
  const old = computeSalesSummaryMetrics([makeSale({ total: 10000, taxAmount: 500 })]);
  const cmp = computePeriodComparison(cur, old);
  const grandRow = cmp.find((r) => r.key === 'grand')!;
  assert.equal(grandRow.delta, 10000);
  assert.equal(grandRow.deltaPct, 100);
});

test('aggregateSalesByCategory and aggregateSalesByCashier handle uncategorized and shift fallbacks', () => {
  const categories: Category[] = [{ id: 'c1', ownerId: 'store_1', name: 'Tea' }];
  const products: Product[] = [
    {
      id: 'p1',
      ownerId: 'store_1',
      sku: 'T1',
      name: 'Shan Tea',
      categoryId: 'c1',
      unit: 'bag',
      retailPrice: 10000,
      wholesalePrice: 8000,
      lastCost: 6000,
      stock: 10,
      minStock: 2,
      isActive: true,
    },
  ];
  const shifts: Shift[] = [
    {
      id: 'sh1',
      ownerId: 'store_1',
      status: 'closed',
      cashierEmail: 'aye@shop.com',
      openingCash: 0,
      cashSalesTotal: 0,
      expectedCash: 0,
      openedAtMs: new Date('2026-12-20T08:00:00').getTime(),
      closedAtMs: new Date('2026-12-20T18:00:00').getTime(),
    },
  ];
  const sales: Sale[] = [
    makeSale({ id: 'a', cashierName: 'Mg Mg', cashierEmail: 'mg@shop.com', total: 10500 }),
    makeSale({
      id: 'b',
      items: [{ productId: 'unknown', sku: 'X', name: 'Other', qty: 2, unitPrice: 2000, discount: 0, lineTotal: 4000, unitCogs: 1000, lineCogs: 2000 }],
      subtotal: 4000,
      taxAmount: 0,
      total: 4000,
      totalCogs: 2000,
    }),
  ];

  const byCat = aggregateSalesByCategory(sales, products, categories);
  assert.equal(byCat[0].category, 'Tea');
  assert.equal(byCat[1].category, 'Uncategorized');

  const byCashier = aggregateSalesByCashier(sales, shifts);
  assert.equal(byCashier.length, 2);
  assert.equal(byCashier.find((r) => r.cashierEmail === 'mg@shop.com')?.transactions, 1);
  assert.equal(byCashier.find((r) => r.cashierEmail === 'aye@shop.com')?.transactions, 1);
});

test('hourly, daily, and monthly breakdowns bucket sales accurately', () => {
  const sales: Sale[] = [
    makeSale({ id: 'h1', saleDate: '2026-11-15', total: 5000, createdAt: { seconds: Math.floor(new Date('2026-11-15T09:05:00').getTime() / 1000), nanoseconds: 0 } }),
    makeSale({ id: 'h2', saleDate: '2026-12-02', total: 8000, createdAt: { seconds: Math.floor(new Date('2026-12-02T09:45:00').getTime() / 1000), nanoseconds: 0 } }),
    makeSale({ id: 'h3', saleDate: '2026-12-02', total: 1000, status: 'voided', createdAt: undefined }),
  ];

  const hourly = aggregateHourlyBreakdown(sales.filter((s) => s.status !== 'voided'));
  assert.equal(hourly.rows[9].transactions, 2);
  assert.equal(hourly.rows[9].netSales, 13000);

  const daily = aggregateDailyDetailBreakdown(sales);
  assert.equal(daily.length, 2);
  assert.equal(daily[1].voidCount, 1);

  const monthly = aggregateMonthlyBreakdown(sales);
  assert.equal(monthly.length, 2);
  assert.equal(monthly[0].month, '2026-11');
  assert.equal(monthly[1].month, '2026-12');
});

test('firestore.rules allows cashierName and cashierEmail on Sale documents', () => {
  const rules = fs.readFileSync('firestore.rules', 'utf8');
  assert.ok(rules.includes("'cashierName'"));
  assert.ok(rules.includes("'cashierEmail'"));
  assert.ok(
    rules.includes("optStr(data, 'cashierName', 120)") ||
      rules.includes("isStrMax(data.get('cashierName', ''), 120)"),
  );
  assert.ok(
    rules.includes("optStr(data, 'cashierEmail', 120)") ||
      rules.includes("isStrMax(data.get('cashierEmail', ''), 120)"),
  );
});
