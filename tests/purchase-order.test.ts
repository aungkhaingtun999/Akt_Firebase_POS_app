import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  assertPoCanPostReceipt,
  assertPoSoD,
  assertPoTransition,
  buildPoImportPreview,
  buildPoReceiptIdempotencyKey,
  canTransitionPoStatus,
  computeNextUnitCost,
  createStagedPoLine,
  evaluatePoSoD,
  isPoTerminalStatus,
  validatePoReceiptLines,
} from '../src/lib/purchaseOrder';
import type { Product } from '../src/types/erp';

const SAMPLE_CATALOG: Product[] = [
  {
    id: 'prod_1',
    ownerId: 'store_a',
    sku: 'SKU-1001',
    barcode: '8850123456789',
    name: 'Premium Coffee 250g',
    categoryId: 'cat_1',
    unit: 'bag',
    retailPrice: 8500,
    wholesalePrice: 7200,
    lastCost: 5000,
    stock: 10,
    minStock: 2,
    isActive: true,
  },
  {
    id: 'prod_2',
    ownerId: 'store_a',
    sku: 'SKU-2002',
    barcode: '8850999888777',
    name: 'Green Tea Box',
    categoryId: 'cat_1',
    unit: 'box',
    retailPrice: 4000,
    wholesalePrice: 3400,
    lastCost: 2500,
    stock: 0,
    minStock: 5,
    isActive: true,
  },
];

test('PO state machine enforces Maker-Checker lifecycle and terminal locking', () => {
  assert.equal(canTransitionPoStatus('draft', 'pending_checker'), true);
  assert.equal(canTransitionPoStatus('draft', 'approved'), false);
  assert.equal(canTransitionPoStatus('draft', 'completed'), false);
  assert.equal(canTransitionPoStatus('pending_checker', 'approved'), true);
  assert.equal(canTransitionPoStatus('pending_checker', 'rejected'), true);
  assert.equal(canTransitionPoStatus('pending_checker', 'draft'), true);
  assert.equal(canTransitionPoStatus('pending_checker', 'completed'), false);
  assert.equal(canTransitionPoStatus('rejected', 'draft'), true);
  assert.equal(canTransitionPoStatus('rejected', 'approved'), false);
  assert.equal(canTransitionPoStatus('approved', 'pending_receive_check'), true);
  assert.equal(canTransitionPoStatus('approved', 'completed'), false);
  assert.equal(canTransitionPoStatus('pending_receive_check', 'partially_received'), true);
  assert.equal(canTransitionPoStatus('pending_receive_check', 'completed'), true);
  assert.equal(canTransitionPoStatus('pending_receive_check', 'completed_variance'), true);
  assert.equal(canTransitionPoStatus('pending_receive_check', 'cancelled'), true);
  assert.equal(canTransitionPoStatus('partially_received', 'completed'), true);
  assert.equal(canTransitionPoStatus('partially_received', 'completed_variance'), true);

  // Terminal statuses cannot transition anywhere
  for (const terminal of ['completed', 'completed_variance', 'cancelled'] as const) {
    assert.equal(isPoTerminalStatus(terminal), true);
    assert.throws(() => assertPoTransition(terminal, 'draft'));
    assert.throws(() => assertPoTransition(terminal, 'pending_receive_check'));
  }
});

test('Separation of Duties rejects self-approval unless audited owner/admin override with reason', () => {
  // Different maker & checker -> allowed
  const ok = evaluatePoSoD({ makerId: 'u_maker', checkerId: 'u_checker', checkerRole: 'manager' });
  assert.equal(ok.allowed, true);
  assert.equal(ok.isOverride, false);

  // Same user, no override -> blocked
  const blocked = evaluatePoSoD({ makerId: 'u_admin', checkerId: 'u_admin', checkerRole: 'admin' });
  assert.equal(blocked.allowed, false);
  assert.throws(() => assertPoSoD({ makerId: 'u_admin', checkerId: 'u_admin', checkerRole: 'admin' }));

  // Same user, override flag but non-admin role -> blocked
  const nonAdminOverride = evaluatePoSoD({
    makerId: 'u_staff',
    checkerId: 'u_staff',
    checkerRole: 'warehouse',
    adminOverride: true,
    overrideReason: 'Emergency restock',
  });
  assert.equal(nonAdminOverride.allowed, false);

  // Same user, admin role, override with too-short reason -> blocked
  const shortReason = evaluatePoSoD({
    makerId: 'u_admin',
    checkerId: 'u_admin',
    checkerRole: 'admin',
    adminOverride: true,
    overrideReason: 'ok',
  });
  assert.equal(shortReason.allowed, false);

  // Same user, owner/admin role, valid override reason -> allowed & flagged
  const validOverride = assertPoSoD({
    makerId: 'u_owner',
    checkerId: 'u_owner',
    checkerRole: 'owner',
    adminOverride: true,
    overrideReason: 'Sole operator urgent delivery receipt',
  });
  assert.equal(validOverride.isOverride, true);
});

test('Strict No-Stock-On-Create Guard rejects receipt posting on unapproved or finalized POs', () => {
  assert.throws(() => assertPoCanPostReceipt({ poNumber: 'PO-1', status: 'draft' }), /Draft/);
  assert.throws(() => assertPoCanPostReceipt({ poNumber: 'PO-2', status: 'pending_checker' }), /Pending Checker/);
  assert.throws(() => assertPoCanPostReceipt({ poNumber: 'PO-3', status: 'rejected' }), /Rejected/);
  assert.throws(() => assertPoCanPostReceipt({ poNumber: 'PO-4', status: 'cancelled' }), /Cancelled/);
  assert.throws(() => assertPoCanPostReceipt({ poNumber: 'PO-5', status: 'approved' }), /Pending Receive Check/);
  assert.throws(() => assertPoCanPostReceipt({ poNumber: 'PO-6', status: 'completed' }), /already been finalized/);
  assert.throws(() => assertPoCanPostReceipt({ poNumber: 'PO-7', status: 'completed_variance' }), /already been finalized/);
  assert.throws(
    () => assertPoCanPostReceipt({ poNumber: 'PO-8', status: 'pending_receive_check', postedAtMs: 1700000000000 }),
    /already posted/,
  );

  // Valid states for posting
  assert.doesNotThrow(() => assertPoCanPostReceipt({ poNumber: 'PO-9', status: 'pending_receive_check' }));
  assert.doesNotThrow(() => assertPoCanPostReceipt({ poNumber: 'PO-10', status: 'partially_received', postedAtMs: 1700000000000 }));
});

test('Bulk Excel/CSV import matches barcode/SKU, handles duplicates, flags new products, and pre-stages defaults', () => {
  const headers = ['Barcode', 'SKU', 'Product Name', 'Unit', 'Ordered Qty', 'Unit Cost', 'Batch No'];
  const rows = [
    ['8850123456789', '', '', '', '10', '5200', 'B-01'],
    ['8850123456789', 'SKU-1001', '', '', '5', '5500', 'B-02'], // duplicate barcode -> consolidate
    ['', 'SKU-2002', '', '', '8', '2600', ''], // SKU fallback match
    ['9990001112223', 'SKU-NEW-9', 'New Energy Drink', 'can', '24', '900', ''], // new product flag
  ];

  const consolidated = buildPoImportPreview({
    headers,
    rows,
    catalog: SAMPLE_CATALOG,
    duplicateStrategy: 'consolidate',
  });

  assert.equal(consolidated.matchedCount, 2);
  assert.equal(consolidated.newProductCount, 1);
  assert.equal(consolidated.duplicateCount, 1);
  assert.equal(consolidated.errorCount, 0);
  assert.equal(consolidated.stagedLines.length, 3);

  const coffeeLine = consolidated.stagedLines.find((l) => l.productId === 'prod_1')!;
  assert.equal(coffeeLine.orderedQty, 15);
  assert.equal(coffeeLine.receivedQty, 15); // pre-staged exact default
  assert.equal(coffeeLine.unitCostReceived, coffeeLine.unitCostOrdered);
  assert.equal(coffeeLine.varianceReason, 'none');
  assert.equal(coffeeLine.bonusQty, 0);
  assert.equal(coffeeLine.isExtraItem, false);
  assert.equal(coffeeLine.isNewProduct, false);
  // Weighted avg cost: (10*5200 + 5*5500) / 15 = 5300
  assert.equal(coffeeLine.unitCostOrdered, 5300);

  const newLine = consolidated.stagedLines.find((l) => l.sku === 'SKU-NEW-9')!;
  assert.equal(newLine.isNewProduct, true);
  assert.equal(newLine.productId, undefined);
  assert.equal(newLine.receivedQty, 24);
  assert.equal(newLine.varianceReason, 'none');

  // Skip duplicates mode
  const skipped = buildPoImportPreview({
    headers,
    rows,
    catalog: SAMPLE_CATALOG,
    duplicateStrategy: 'skip',
  });
  const coffeeSkipped = skipped.stagedLines.find((l) => l.productId === 'prod_1')!;
  assert.equal(coffeeSkipped.orderedQty, 10);
  assert.equal(skipped.skippedCount, 1);
});

test('Variance validation enforces varianceReason on qty mismatch or extra items', () => {
  // Exact match -> completed
  const exactLine = createStagedPoLine({ product: SAMPLE_CATALOG[0], orderedQty: 10, unitCostOrdered: 5000 });
  const exactRes = validatePoReceiptLines([exactLine]);
  assert.equal(exactRes.valid, true);
  assert.equal(exactRes.hasVariance, false);
  assert.equal(exactRes.recommendedStatus, 'completed');

  // Qty mismatch with varianceReason = 'none' -> rejected
  const badShort = { ...exactLine, receivedQty: 7, varianceReason: 'none' as const };
  const badShortRes = validatePoReceiptLines([badShort]);
  assert.equal(badShortRes.valid, false);
  assert.match(badShortRes.errors[0].message, /Variance reason is required/);

  // Qty mismatch with valid reason -> completed_variance
  const goodShort = { ...exactLine, receivedQty: 7, varianceReason: 'short_delivery' as const };
  const goodShortRes = validatePoReceiptLines([goodShort]);
  assert.equal(goodShortRes.valid, true);
  assert.equal(goodShortRes.hasVariance, true);
  assert.equal(goodShortRes.recommendedStatus, 'completed_variance');

  // Qty mismatch marked as partial -> partially_received
  const partialRes = validatePoReceiptLines([goodShort], { markAsPartial: true });
  assert.equal(partialRes.valid, true);
  assert.equal(partialRes.recommendedStatus, 'partially_received');

  // Extra item without reason -> rejected
  const badExtra = createStagedPoLine({
    product: SAMPLE_CATALOG[1],
    orderedQty: 2,
    unitCostOrdered: 2500,
    isExtraItem: true,
    varianceReason: 'none',
  });
  const badExtraRes = validatePoReceiptLines([exactLine, badExtra]);
  assert.equal(badExtraRes.valid, false);

  // 'other' variance reason without note -> rejected
  const otherNoNote = { ...exactLine, receivedQty: 9, varianceReason: 'other' as const, varianceNote: '' };
  assert.equal(validatePoReceiptLines([otherNoNote]).valid, false);
});

test('Cost policy calculates Last Cost and WAC including bonus/FOC dilution safely', () => {
  // Last cost adopts received unit cost
  assert.equal(
    computeNextUnitCost({
      policy: 'last_cost',
      liveStock: 10,
      liveUnitCost: 5000,
      receivedPaidQty: 10,
      bonusQty: 0,
      receivedUnitCost: 6000,
    }),
    6000,
  );

  // WAC: (10*5000 + 10*6000) / (10 + 10) = 5500
  assert.equal(
    computeNextUnitCost({
      policy: 'wac',
      liveStock: 10,
      liveUnitCost: 5000,
      receivedPaidQty: 10,
      bonusQty: 0,
      receivedUnitCost: 6000,
    }),
    5500,
  );

  // WAC with Bonus/FOC dilution: (0*0 + 10*1000) / (0 + 10 + 2) = 833.33 -> 833
  assert.equal(
    computeNextUnitCost({
      policy: 'wac',
      liveStock: 0,
      liveUnitCost: 0,
      receivedPaidQty: 10,
      bonusQty: 2,
      receivedUnitCost: 1000,
    }),
    833,
  );

  // Idempotency key determinism
  const k1 = buildPoReceiptIdempotencyKey('store_a', 'po_123', 1);
  const k2 = buildPoReceiptIdempotencyKey('store_a', 'po_123', 1);
  const k3 = buildPoReceiptIdempotencyKey('store_a', 'po_123', 2);
  assert.equal(k1, k2);
  assert.notEqual(k1, k3);
});

test('SQL migration and Firestore rules enforce PO integrity, SoD, and zero-stock-on-create', () => {
  const sqlPath = path.resolve('migrations/003_purchase_orders.sql');
  const sql = fs.readFileSync(sqlPath, 'utf8');
  assert.match(sql, /CREATE TABLE IF NOT EXISTS purchase_orders/);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS purchase_order_items/);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS po_audit_logs/);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS stock_movements/);
  assert.match(sql, /chk_po_order_sod/);
  assert.match(sql, /chk_po_item_variance_reason/);
  assert.match(sql, /uq_po_idempotency_per_tenant/);
  assert.match(sql, /FORCE ROW LEVEL SECURITY/);
  assert.match(sql, /fn_guard_stock_movement_po_status/);

  const rulesPath = path.resolve('firestore.rules');
  const rules = fs.readFileSync(rulesPath, 'utf8');
  assert.match(rules, /match \/purchaseOrders\/\{poId\}/);
  assert.match(rules, /match \/poAuditLogs\/\{logId\}/);
  assert.match(rules, /isValidPurchaseOrder\(incoming\(\), storeId\)/);
  assert.match(rules, /incoming\(\)\.status == 'draft'/);
  assert.match(rules, /!\('postedAtMs' in incoming\(\)\)/);
  assert.match(rules, /allow update: if false;/);
});
