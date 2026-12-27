import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  allocateOrderDiscountAndTaxToLines,
  allocateProportionally,
  assertBalancedJournal,
  buildGrnJournalEntry,
  buildRefundJournalEntry,
  buildReversalJournalEntry,
  buildSaleJournalEntry,
  buildShiftVarianceJournalEntry,
  buildStockAdjustmentJournalEntry,
  buildSupplierPaymentJournalEntry,
  buildVoidReversalJournalEntry,
  computeMultiTenderSettlement,
  reconcileAccountingState,
  roundHalfAwayFromZero,
} from '../src/lib/accounting';
import { calculateDiscountAndTax } from '../src/lib/discount-tax';
import type { JournalEntry, Sale } from '../src/types/erp';

const STORE_ID = 'store_audit_test';

function assertEntryBalanced(entry: ReturnType<typeof buildSaleJournalEntry>, label: string) {
  assert.ok(entry, `${label} should return a journal entry`);
  const { totalDebit, totalCredit } = assertBalancedJournal(entry.lines);
  assert.equal(totalDebit, entry.totalDebit, `${label} totalDebit matches sum of lines`);
  assert.equal(totalCredit, entry.totalCredit, `${label} totalCredit matches sum of lines`);
  assert.equal(totalDebit, totalCredit, `${label} DR must equal CR`);
  assert.ok(entry.lines.length >= 2 && entry.lines.length <= 40, `${label} line count in [2,40]`);
  assert.match(entry.entryDate, /^\d{4}-\d{2}-\d{2}$/, `${label} entryDate YYYY-MM-DD`);
}

test('roundHalfAwayFromZero uses deterministic symmetric half-away rounding', () => {
  assert.equal(roundHalfAwayFromZero(1.5), 2);
  assert.equal(roundHalfAwayFromZero(2.5), 3);
  assert.equal(roundHalfAwayFromZero(-1.5), -2);
  assert.equal(roundHalfAwayFromZero(-2.5), -3);
  assert.equal(roundHalfAwayFromZero(0), 0);
  assert.equal(roundHalfAwayFromZero(-0), 0);
  assert.equal(roundHalfAwayFromZero(10.499), 10);
});

test('allocateProportionally guarantees exact sum with Largest-Remainder Method', () => {
  const equal = allocateProportionally(100, [1, 1, 1]);
  assert.deepEqual(equal, [34, 33, 33]);
  assert.equal(equal.reduce((a, b) => a + b, 0), 100);

  const weighted = allocateProportionally(1001, [1500, 3500, 5000]);
  assert.equal(weighted.reduce((a, b) => a + b, 0), 1001);

  const negative = allocateProportionally(-100, [1, 1, 1]);
  assert.equal(negative.reduce((a, b) => a + b, 0), -100);
});

test('allocateOrderDiscountAndTaxToLines reconciles vertically for exclusive and inclusive tax', () => {
  const exclCalc = calculateDiscountAndTax({
    subtotal: 29000,
    items: [
      { unitPrice: 10000, qty: 1, discount: 1000 },
      { unitPrice: 20000, qty: 1, discount: 0 },
    ],
    orderDiscountType: 'percent',
    orderDiscountValue: 10,
    taxRate: 5,
    taxMode: 'exclusive',
  });
  const exclLines = allocateOrderDiscountAndTaxToLines({
    items: [
      { productId: 'p1', unitPrice: 10000, qty: 1, discount: 1000 },
      { productId: 'p2', unitPrice: 20000, qty: 1, discount: 0 },
    ],
    orderDiscountAmount: exclCalc.orderDiscountAmount,
    taxableAmount: exclCalc.taxableAmount,
    taxAmount: exclCalc.taxAmount,
    taxMode: 'exclusive',
    taxExempt: false,
    total: exclCalc.total,
  });
  assert.equal(exclLines.reduce((s, l) => s + l.billDiscountShare, 0), exclCalc.orderDiscountAmount);
  assert.equal(exclLines.reduce((s, l) => s + l.taxShare, 0), exclCalc.taxAmount);
  assert.equal(exclLines.reduce((s, l) => s + l.finalLineTotal, 0), exclCalc.total);

  const inclCalc = calculateDiscountAndTax({
    subtotal: 10000,
    items: [
      { unitPrice: 3333, qty: 1 },
      { unitPrice: 6667, qty: 1 },
    ],
    orderDiscountType: 'amount',
    orderDiscountValue: 500,
    taxRate: 5,
    taxMode: 'inclusive',
  });
  const inclLines = allocateOrderDiscountAndTaxToLines({
    items: [
      { productId: 'a', unitPrice: 3333, qty: 1 },
      { productId: 'b', unitPrice: 6667, qty: 1 },
    ],
    orderDiscountAmount: inclCalc.orderDiscountAmount,
    taxableAmount: inclCalc.taxableAmount,
    taxAmount: inclCalc.taxAmount,
    taxMode: 'inclusive',
    taxExempt: false,
    total: inclCalc.total,
  });
  assert.equal(inclLines.reduce((s, l) => s + l.taxShare, 0), inclCalc.taxAmount);
  assert.equal(inclLines.reduce((s, l) => s + l.taxableShare, 0), inclCalc.taxableAmount);
  assert.equal(inclLines.reduce((s, l) => s + l.finalLineTotal, 0), inclCalc.total);
});

test('computeMultiTenderSettlement enforces cash tender, change, and split rules', () => {
  // Reject underpaid cash
  assert.throws(
    () =>
      computeMultiTenderSettlement({
        total: 10000,
        paymentMethod: 'cash',
        cashReceived: 9500,
        hasCustomer: false,
      }),
    /less than grand total/i,
  );

  // Overpaid cash calculates change & net drawer amount
  const cashOk = computeMultiTenderSettlement({
    total: 15225,
    paymentMethod: 'cash',
    cashReceived: 20000,
    hasCustomer: false,
  });
  assert.equal(cashOk.changeGiven, 4775);
  assert.equal(cashOk.netCashDrawer, 15225);

  // Split: cash + KBZPay with cash change
  const splitOk = computeMultiTenderSettlement({
    total: 25000,
    paymentMethod: 'split',
    splitPayments: [
      { method: 'kbzpay', amount: 15000, ref: 'KBZ-1' },
      { method: 'cash', amount: 12000 },
    ],
    hasCustomer: false,
  });
  assert.equal(splitOk.digitalTotal, 15000);
  assert.equal(splitOk.grossCashTendered, 12000);
  assert.equal(splitOk.changeGiven, 2000);
  assert.equal(splitOk.netCashDrawer, 10000);
  assert.equal(splitOk.totalCollectedNet, 25000);

  // Reject non-cash overpayment
  assert.throws(
    () =>
      computeMultiTenderSettlement({
        total: 20000,
        paymentMethod: 'split',
        splitPayments: [
          { method: 'kbzpay', amount: 22000 },
          { method: 'cash', amount: 1000 },
        ],
        hasCustomer: false,
      }),
    /cannot exceed/i,
  );

  // Reject credit without customer
  assert.throws(
    () =>
      computeMultiTenderSettlement({
        total: 20000,
        paymentMethod: 'split',
        splitPayments: [
          { method: 'cash', amount: 10000 },
          { method: 'credit', amount: 10000 },
        ],
        hasCustomer: false,
      }),
    /customer/i,
  );
});

test('all double-entry journal builders emit strictly balanced DR === CR entries', () => {
  const settlement = computeMultiTenderSettlement({
    total: 19950,
    paymentMethod: 'split',
    splitPayments: [
      { method: 'cash', amount: 10000 },
      { method: 'kbzpay', amount: 6000 },
      { method: 'credit', amount: 5000 },
    ],
    hasCustomer: true,
  });

  const saleJe = buildSaleJournalEntry({
    storeId: STORE_ID,
    saleId: 'sale_1',
    invoiceNo: 'INV-001',
    saleDate: '2026-12-27',
    settlement,
    grossExTaxRevenue: 20000,
    orderDiscountAmount: 1000,
    taxAmount: 950,
    totalCogs: 12000,
    idempotencyKey: 'idem_1',
    actorEmail: 'cashier@example.com',
  });
  assertEntryBalanced(saleJe, 'sale');

  const refundJe = buildRefundJournalEntry({
    storeId: STORE_ID,
    refundId: 'ref_1',
    saleId: 'sale_1',
    invoiceNo: 'INV-001',
    refundDate: '2026-12-27',
    refundAmount: 5000,
    taxPortion: 238,
    refundMethod: 'cash',
    restockCogs: 3000,
    reason: 'Defective',
    idempotencyKey: 'idem_ref_1',
  });
  assertEntryBalanced(refundJe, 'refund');

  const voidSale: Pick<Sale, 'id' | 'invoiceNo' | 'total' | 'refundedAmount' | 'taxAmount' | 'paymentMethod' | 'splitPayments' | 'saleDate'> = {
    id: 'sale_1',
    invoiceNo: 'INV-001',
    total: 19950,
    refundedAmount: 5000,
    taxAmount: 950,
    paymentMethod: 'split',
    splitPayments: [
      { method: 'cash', amount: 8950 },
      { method: 'kbzpay', amount: 6000 },
      { method: 'credit', amount: 5000 },
    ],
    saleDate: '2026-12-27',
  };
  const voidJe = buildVoidReversalJournalEntry({
    storeId: STORE_ID,
    sale: voidSale,
    restockCogs: 9000,
    voidReason: 'Entered twice',
    approvalRequestId: 'apr_1',
  });
  assertEntryBalanced(voidJe, 'void_reversal');

  const grnJe = buildGrnJournalEntry({
    storeId: STORE_ID,
    purchaseId: 'po_1',
    poNumber: 'PO-001',
    grnNumber: 'GRN-001',
    purchaseDate: '2026-12-27',
    total: 100000,
    paidAmount: 40000,
    paidMethod: 'cash',
    fundingSource: 'DRAWER',
    shiftId: 'shift_1',
    supplierName: 'Golden Rice Co',
  });
  assertEntryBalanced(grnJe, 'grn');

  const supPayJe = buildSupplierPaymentJournalEntry({
    storeId: STORE_ID,
    paymentId: 'pay_1',
    paymentNo: 'SUPPAY-001',
    paymentDate: '2026-12-27',
    supplierName: 'Golden Rice Co',
    parts: [
      { method: 'cash', amount: 25000, fundingSource: 'SAFE' },
      { method: 'bank', amount: 40000, fundingSource: 'BANK' },
    ],
    totalAmount: 65000,
    creditAdded: 5000,
    idempotencyKey: 'idem_sp_1',
  });
  assertEntryBalanced(supPayJe, 'supplier_payment');

  const adjIn = buildStockAdjustmentJournalEntry({
    storeId: STORE_ID,
    productId: 'p1',
    sku: 'SKU-1',
    direction: 'in',
    qty: 5,
    unitCost: 1200,
    note: 'Found during count',
    refNo: 'ADJ-IN',
    entryDate: '2026-12-27',
    idempotencyKey: 'adj_in_1',
  });
  assertEntryBalanced(adjIn, 'stock_adjust_in');

  const adjOut = buildStockAdjustmentJournalEntry({
    storeId: STORE_ID,
    productId: 'p1',
    sku: 'SKU-1',
    direction: 'out',
    qty: 2,
    unitCost: 1200,
    note: 'Damaged bottle',
    refNo: 'ADJ-OUT',
    entryDate: '2026-12-27',
    idempotencyKey: 'adj_out_1',
  });
  assertEntryBalanced(adjOut, 'stock_adjust_out');

  const shiftVarShort = buildShiftVarianceJournalEntry({
    storeId: STORE_ID,
    shiftId: 'shift_1',
    variance: -1500,
    closeDate: '2026-12-27',
    note: 'Short drawer',
  });
  assertEntryBalanced(shiftVarShort, 'shift_variance_short');

  const shiftVarOver = buildShiftVarianceJournalEntry({
    storeId: STORE_ID,
    shiftId: 'shift_2',
    variance: 500,
    closeDate: '2026-12-27',
    note: 'Over drawer',
  });
  assertEntryBalanced(shiftVarOver, 'shift_variance_over');

  const reversal = buildReversalJournalEntry({
    storeId: STORE_ID,
    original: { id: 'je_orig', ...saleJe! } as JournalEntry,
    reason: 'Audit correction',
    entryDate: '2026-12-27',
  });
  assertEntryBalanced(reversal, 'manual_reversal');
  assert.equal(reversal!.reversesEntryId, 'je_orig');
});

test('reconcileAccountingState detects balanced vs mismatched subledgers and Z-report variance', () => {
  const saleJe = buildSaleJournalEntry({
    storeId: STORE_ID,
    saleId: 's1',
    invoiceNo: 'INV-1',
    saleDate: '2026-12-27',
    settlement: computeMultiTenderSettlement({
      total: 10500,
      paymentMethod: 'cash',
      cashReceived: 10500,
      hasCustomer: false,
    }),
    grossExTaxRevenue: 10000,
    orderDiscountAmount: 0,
    taxAmount: 500,
    totalCogs: 6000,
    idempotencyKey: 'k1',
  })!;
  const grnJe = buildGrnJournalEntry({
    storeId: STORE_ID,
    purchaseId: 'po1',
    poNumber: 'PO-1',
    grnNumber: 'GRN-1',
    purchaseDate: '2026-12-27',
    total: 6000,
    paidAmount: 0,
    supplierName: 'Sup A',
  })!;

  const balanced = reconcileAccountingState({
    journalEntries: [
      { id: 'je1', ...saleJe } as JournalEntry,
      { id: 'je2', ...grnJe } as JournalEntry,
    ],
    sales: [
      {
        id: 's1',
        ownerId: STORE_ID,
        invoiceNo: 'INV-1',
        warehouseId: 'wh_main',
        customerName: 'Walk-in',
        pricingTier: 'retail',
        saleType: 'retail',
        items: [],
        subtotal: 10000,
        discountAmount: 0,
        taxAmount: 500,
        total: 10500,
        totalCogs: 6000,
        grossProfit: 4000,
        refundedAmount: 0,
        paymentMethod: 'cash',
        cashReceived: 10500,
        changeGiven: 0,
        status: 'completed',
        saleDate: '2026-12-27',
      },
    ],
    refunds: [],
    purchases: [
      {
        id: 'po1',
        ownerId: STORE_ID,
        poNumber: 'PO-1',
        supplierId: 'sup1',
        supplierName: 'Sup A',
        warehouseId: 'wh_main',
        items: [],
        total: 6000,
        paidAmount: 0,
        paymentStatus: 'credit',
        status: 'received',
        purchaseDate: '2026-12-27',
      },
    ],
    products: [],
    fifoLots: [],
    movements: [],
    shifts: [],
    cashDrawerTransactions: [],
  });
  assert.equal(balanced.glImbalance, 0);
  assert.equal(balanced.mismatchCount, 0);

  // Inject Z-report shortage without variance GL entry -> mismatch flagged
  const mismatched = reconcileAccountingState({
    journalEntries: [{ id: 'je1', ...saleJe } as JournalEntry],
    sales: [],
    refunds: [],
    purchases: [],
    products: [],
    fifoLots: [],
    movements: [],
    shifts: [
      {
        id: 'sh1',
        ownerId: STORE_ID,
        cashierEmail: 'alice@example.com',
        openingCash: 10000,
        cashSalesTotal: 10500,
        expectedCash: 20500,
        actualCash: 19000,
        variance: -1500,
        status: 'closed',
        openedAtMs: 1,
        closedAtMs: 2,
      },
    ],
    cashDrawerTransactions: [],
  });
  assert.ok(mismatched.mismatchCount > 0, 'Expected reconciliation mismatch to be flagged');
});

test('firestore.rules enforces immutable balanced double-entry journalEntries with single-fetch license check', () => {
  const rules = fs.readFileSync(path.join(process.cwd(), 'firestore.rules'), 'utf8');
  assert.ok(rules.includes('function isValidJournalEntry(data, storeId)'), 'missing isValidJournalEntry');
  assert.ok(rules.includes('data.totalCredit == data.totalDebit'), 'missing DR === CR check');
  const matchIdx = rules.indexOf('match /journalEntries/{entryId}');
  assert.ok(matchIdx > -1, 'missing match /journalEntries/{entryId}');
  const block = rules.slice(matchIdx, matchIdx + 900);
  assert.ok(block.includes('allow update: if false;'), 'journalEntries must forbid update');
  assert.equal(
    (block.match(/exists\(licensePath\(storeId\)\)/g) || []).length,
    1,
    'journalEntries create must have exactly 1 exists(licensePath(storeId))',
  );
  assert.ok(block.includes('isSyncAndOwnerOrRole('), 'journalEntries must use isSyncAndOwnerOrRole');

  // Balanced braces check
  let depth = 0;
  for (const ch of rules) {
    if (ch === '{') depth += 1;
    else if (ch === '}') depth -= 1;
  }
  assert.equal(depth, 0, 'firestore.rules braces must be balanced');
});
