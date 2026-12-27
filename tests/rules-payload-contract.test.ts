import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  buildDiscountComplianceSummary,
  buildTaxExemptionSummary,
  calculateDiscountAndTax,
} from '../src/lib/discount-tax';

const RULES = fs.readFileSync('firestore.rules', 'utf8');
const ERP_SVC = fs.readFileSync('src/services/erpService.ts', 'utf8');

function extractRuleFn(name: string): { hasAll: string[]; hasOnly: string[]; body: string } {
  const re = new RegExp(`function ${name}\\b[\\s\\S]*?\\n    \\}`);
  const m = RULES.match(re);
  assert.ok(m, `Expected function ${name} in firestore.rules`);
  const body = m[0];
  const hasAllM = body.match(/hasAll\(\[(.*?)\]\)/);
  const hasOnlyM = body.match(/hasOnly\(\[(.*?)\]\)/);
  return {
    body,
    hasAll: hasAllM ? [...hasAllM[1].matchAll(/'([^']+)'/g)].map((x) => x[1]) : [],
    hasOnly: hasOnlyM ? [...hasOnlyM[1].matchAll(/'([^']+)'/g)].map((x) => x[1]) : [],
  };
}

test('all core Firestore validation functions have complete, duplicate-free hasAll/hasOnly lists', () => {
  for (const fnName of [
    'isValidStore',
    'isValidSale',
    'isValidMovement',
    'isValidAuditLog',
    'isValidFifoLot',
    'isValidRefund',
    'isValidProduct',
    'isValidCustomer',
  ]) {
    const r = extractRuleFn(fnName);
    const missing = r.hasAll.filter((k) => !r.hasOnly.includes(k));
    const dupes = r.hasOnly.filter((k, idx) => r.hasOnly.indexOf(k) !== idx);
    assert.deepEqual(missing, [], `${fnName} hasAll keys missing from hasOnly`);
    assert.deepEqual(dupes, [], `${fnName} has duplicate keys in hasOnly`);
  }
});

test('diagnoseCheckoutPermission sale hasOnly list matches firestore.rules isValidSale identically', () => {
  const saleRule = extractRuleFn('isValidSale');
  const diagBlock = ERP_SVC.match(/checkKeys\(\s*'sale',[\s\S]*?\);/);
  assert.ok(diagBlock, 'Expected checkKeys("sale", ...) in erpService.ts');
  const lists = [...diagBlock[0].matchAll(/\[(.*?)\]/g)].map((m) =>
    [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]),
  );
  assert.equal(lists.length, 2, 'Expected hasAll and hasOnly arrays in diagnoseCheckoutPermission');
  assert.deepEqual(lists[0], saleRule.hasAll, 'diagnoseCheckoutPermission hasAll drifted from isValidSale');
  assert.deepEqual(lists[1], saleRule.hasOnly, 'diagnoseCheckoutPermission hasOnly drifted from isValidSale');
});

test('Store update affectedKeys whitelist includes all discount/tax settings fields', () => {
  const storeRule = extractRuleFn('isValidStore');
  for (const field of ['taxRate', 'taxMode', 'taxLabel', 'taxRegistrationNo']) {
    assert.ok(storeRule.hasOnly.includes(field), `isValidStore missing ${field}`);
  }
  const updateBlock = RULES.match(/match \/stores\/\{storeId\}[\s\S]*?allow update:[\s\S]*?allow delete:/);
  assert.ok(updateBlock);
  for (const field of ['taxRate', 'taxMode', 'taxLabel', 'taxRegistrationNo']) {
    assert.ok(updateBlock[0].includes(`'${field}'`), `stores allow update missing ${field}`);
  }
  // Ensure updateStoreSettings Pick type also includes them
  const fnMatch = ERP_SVC.match(/export async function updateStoreSettings[\s\S]*?\n\)/);
  assert.ok(fnMatch);
  for (const field of ['taxRate', 'taxMode', 'taxLabel', 'taxRegistrationNo']) {
    assert.ok(fnMatch[0].includes(`'${field}'`), `updateStoreSettings missing ${field}`);
  }
});

test('Sale payloads across tax-exclusive, tax-inclusive, % discount, and tax-exempt satisfy isValidSale contract', () => {
  const saleRule = extractRuleFn('isValidSale');
  const scenarios = [
    calculateDiscountAndTax({
      subtotal: 4500,
      items: [{ unitPrice: 4500, qty: 1, discount: 0 }],
      orderDiscountValue: 0,
      orderDiscountType: 'amount',
      taxRate: 5,
      taxMode: 'exclusive',
      taxLabel: 'Commercial Tax',
      taxExempt: false,
    }),
    calculateDiscountAndTax({
      subtotal: 20000,
      items: [{ unitPrice: 10000, qty: 2, discount: 1000 }],
      orderDiscountValue: 10,
      orderDiscountType: 'percent',
      discountReason: 'VIP promo',
      taxRate: 7,
      taxMode: 'inclusive',
      taxLabel: 'VAT',
      taxExempt: false,
    }),
    calculateDiscountAndTax({
      subtotal: 15000,
      items: [{ unitPrice: 15000, qty: 1, discount: 0 }],
      orderDiscountValue: 0,
      orderDiscountType: 'amount',
      taxRate: 5,
      taxMode: 'exclusive',
      taxLabel: 'Commercial Tax',
      taxExempt: true,
      taxExemptReason: 'Diplomatic exemption cert #99',
    }),
  ];

  for (const calc of scenarios) {
    const payload: Record<string, unknown> = {
      ownerId: 'store_ucq88o_vba6j6',
      invoiceNo: 'INV-261226-1000',
      idempotencyKey: 'possale_b1933f9497684fbb8b8ed1d63db0acd2',
      warehouseId: 'wh_main',
      customerName: 'Walk-in Customer',
      cashierName: 'Aung',
      cashierEmail: 'aungkhaingtun1@gmail.com',
      pricingTier: 'retail',
      saleType: 'retail',
      items: [
        {
          productId: 'prod_1',
          sku: 'NX-TEA-01',
          name: 'Shan Green Tea 50g',
          qty: 1,
          unitPrice: 4500,
          discount: 0,
          lineTotal: 4500,
          unitCogs: 2500,
          lineCogs: 2500,
        },
      ],
      subtotal: calc.subtotal,
      lineDiscountTotal: calc.lineDiscountTotal,
      discountAmount: calc.orderDiscountAmount,
      discountType: calc.discountType,
      discountValue: calc.discountValue,
      ...(calc.discountReason ? { discountReason: calc.discountReason } : {}),
      taxRate: calc.effectiveTaxRate,
      taxMode: calc.taxMode,
      taxLabel: calc.taxLabel,
      taxableAmount: calc.taxableAmount,
      taxExempt: calc.taxExempt,
      ...(calc.taxExempt && calc.taxExemptReason ? { taxExemptReason: calc.taxExemptReason } : {}),
      taxAmount: calc.taxAmount,
      total: calc.total,
      totalCogs: 2500,
      grossProfit: Math.round((calc.taxExempt ? calc.netAfterDiscount : calc.taxableAmount) - 2500),
      refundedAmount: 0,
      paymentMethod: 'cash',
      cashReceived: calc.total,
      changeGiven: 0,
      status: 'completed',
      saleDate: '2026-12-26',
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const keys = Object.keys(payload);
    assert.deepEqual(
      saleRule.hasAll.filter((k) => !keys.includes(k)),
      [],
      'Missing required Sale key',
    );
    assert.deepEqual(
      keys.filter((k) => !saleRule.hasOnly.includes(k)),
      [],
      'Unexpected Sale key rejected by hasOnly',
    );
    for (const [k, v] of Object.entries(payload)) {
      assert.notEqual(v, undefined, `Field ${k} must not be undefined`);
      if (typeof v === 'number') assert.ok(Number.isFinite(v), `Field ${k} must be finite`);
    }
    assert.ok(Number(payload.discountAmount) <= Number(payload.subtotal));
    assert.ok(Number(payload.refundedAmount) <= Number(payload.total));
    assert.ok(Number(payload.taxRate) >= 0 && Number(payload.taxRate) <= 50);
    assert.ok(['exclusive', 'inclusive'].includes(String(payload.taxMode)));
    assert.ok(['amount', 'percent'].includes(String(payload.discountType)));

    // Compliance audit summaries must always fit within isValidAuditLog 300-char limit
    const discAudit = buildDiscountComplianceSummary('INV-261226-1000', calc);
    const taxExAudit = buildTaxExemptionSummary('INV-261226-1000', calc);
    assert.ok(discAudit.length >= 1 && discAudit.length <= 300);
    assert.ok(taxExAudit.length >= 1 && taxExAudit.length <= 300);
  }
});

test('cleanItems in erpService.ts never spreads unexpected properties onto SaleItem payloads', () => {
  const fn = ERP_SVC.match(/const cleanItems: SaleItem\[\] = items\.map\(\(item\) => \(\{[\s\S]*?\}\)\);/);
  assert.ok(fn, 'Expected cleanItems mapping in erpService.ts');
  assert.ok(!fn[0].includes('...item'), 'cleanItems must explicitly pick fields rather than spreading ...item');
});

test('processRefund supports legacy-compatible movement/version fallback and matches diagnoseRefundPermission rules contract', () => {
  const refundFn = ERP_SVC.match(/export async function processRefund[\s\S]*$/);
  assert.ok(refundFn, 'Expected processRefund in erpService.ts');
  assert.ok(refundFn[0].includes('includeExtendedMovementMeta: false'));
  assert.ok(refundFn[0].includes('legacyVersionCompat: true'));

  const saleRule = extractRuleFn('isValidSale');
  const refundDiag = ERP_SVC.match(/async function diagnoseRefundPermission[\s\S]*?\/\/ Refund Processing/);
  assert.ok(refundDiag, 'Expected diagnoseRefundPermission in erpService.ts');
  const saleAllM = refundDiag[0].match(/const saleHasAll = \[([^\]]+)\];/);
  const saleOnlyM = refundDiag[0].match(/const saleHasOnly = \[([^\]]+)\];/);
  assert.ok(saleAllM && saleOnlyM);
  assert.deepEqual(
    [...saleAllM[1].matchAll(/'([^']+)'/g)].map((x) => x[1]),
    saleRule.hasAll,
  );
  assert.deepEqual(
    [...saleOnlyM[1].matchAll(/'([^']+)'/g)].map((x) => x[1]),
    saleRule.hasOnly,
  );

  // Verify exact checkout scenario from live report (18,500 + 5% excl. tax = 19,425)
  const liveCalc = calculateDiscountAndTax({
    subtotal: 18500,
    items: [{ unitPrice: 18500, qty: 1, discount: 0 }],
    orderDiscountValue: 0,
    orderDiscountType: 'amount',
    taxRate: 5,
    taxMode: 'exclusive',
    taxLabel: 'Commercial Tax',
    taxExempt: false,
  });
  assert.equal(liveCalc.taxableAmount, 18500);
  assert.equal(liveCalc.taxAmount, 925);
  assert.equal(liveCalc.total, 19425);
});

test('sales:update validates mutated/immutable fields without re-running full isValidSale', () => {
  const salesMatch = RULES.match(/match \/sales\/\{saleId\}[\s\S]*?allow delete:/);
  assert.ok(salesMatch, 'Expected match /sales/{saleId} block');
  const updateClause = salesMatch[0].match(/allow update:[\s\S]*?allow delete:/);
  assert.ok(updateClause, 'Expected allow update clause in sales rules');
  assert.equal(updateClause[0].includes('isValidSale('), false, 'sales:update must not re-evaluate full 43-field isValidSale');
  for (const guard of ['ownerId', 'invoiceNo', 'total', 'createdAt', 'updatedAt', 'refundedAmount', 'affectedKeys().hasOnly']) {
    assert.ok(updateClause[0].includes(guard), `sales:update must enforce ${guard}`);
  }
});
