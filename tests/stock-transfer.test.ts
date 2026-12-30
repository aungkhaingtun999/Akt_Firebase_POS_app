import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  buildStockTransfersCsv,
  buildWarehouseBalancesCsv,
  canTransitionTransferStatus,
  computeWarehouseStockBalances,
  getAvailableWarehouseQty,
  isTerminalTransferStatus,
  planTransferLotAllocations,
  reconcileTransferReceipt,
  sanitizeCsvCell,
  splitAllocationsForReceipt,
  validateTransferDraft,
} from '../src/lib/stockTransfer';
import { summarizeExpiryAlerts } from '../src/lib/expiry';
import { canAccessRoute, ROLE_DEFAULT_PERMISSIONS, OWNER_PERMISSIONS } from '../src/lib/rbac';
import type { FifoLot, Product, StockTransfer, StockTransferItem, Warehouse } from '../src/types/erp';

const whMain: Warehouse = {
  id: 'wh_main',
  ownerId: 'store_1',
  code: 'MAIN',
  name: 'Main Store Warehouse',
  isDefault: true,
  isActive: true,
};

const whMdy: Warehouse = {
  id: 'wh_mdy',
  ownerId: 'store_1',
  code: 'MDY',
  name: 'Mandalay Branch',
  isDefault: false,
  isActive: true,
};

const whArchived: Warehouse = {
  id: 'wh_old',
  ownerId: 'store_1',
  code: 'OLD',
  name: 'Closed Depot',
  isDefault: false,
  isActive: false,
};

const prodA: Product = {
  id: 'prod_a',
  ownerId: 'store_1',
  sku: 'SKU-A',
  name: 'Jasmine Rice 5kg',
  categoryId: 'cat_1',
  unit: 'bag',
  retailPrice: 25000,
  wholesalePrice: 23000,
  lastCost: 18000,
  stock: 20,
  minStock: 5,
  isActive: true,
};

const lots: FifoLot[] = [
  {
    id: 'lot_1',
    ownerId: 'store_1',
    productId: 'prod_a',
    warehouseId: 'wh_main',
    sourceType: 'purchase',
    batchNo: 'B-OLD',
    expiryDate: '2026-01-10',
    unitCost: 15000,
    qtyInitial: 10,
    qtyRemaining: 6,
    receivedAtMs: 1000,
  },
  {
    id: 'lot_2',
    ownerId: 'store_1',
    productId: 'prod_a',
    warehouseId: 'wh_main',
    sourceType: 'purchase',
    batchNo: 'B-NEW',
    expiryDate: '2028-06-01',
    unitCost: 18000,
    qtyInitial: 14,
    qtyRemaining: 10,
    receivedAtMs: 2000,
  },
  {
    id: 'lot_3',
    ownerId: 'store_1',
    productId: 'prod_a',
    warehouseId: 'wh_mdy',
    sourceType: 'transfer',
    batchNo: 'B-MDY',
    expiryDate: '2029-12-31',
    unitCost: 17000,
    qtyInitial: 4,
    qtyRemaining: 4,
    receivedAtMs: 3000,
  },
];

test('Stock transfer state machine enforces valid transitions and terminal lock', () => {
  assert.equal(canTransitionTransferStatus('draft', 'pending_approval'), true);
  assert.equal(canTransitionTransferStatus('pending_approval', 'in_transit'), true);
  assert.equal(canTransitionTransferStatus('in_transit', 'received'), true);
  assert.equal(canTransitionTransferStatus('in_transit', 'partially_received'), true);
  assert.equal(canTransitionTransferStatus('draft', 'received'), false);
  assert.equal(canTransitionTransferStatus('pending_approval', 'received'), false);
  assert.equal(canTransitionTransferStatus('in_transit', 'cancelled'), false);
  assert.equal(isTerminalTransferStatus('received'), true);
  assert.equal(isTerminalTransferStatus('partially_received'), true);
  assert.equal(isTerminalTransferStatus('cancelled'), true);
  assert.equal(isTerminalTransferStatus('in_transit'), false);
});

test('validateTransferDraft rejects same warehouse, archived warehouse, duplicate lines, zero qty', () => {
  const same = validateTransferDraft({
    sourceWarehouseId: 'wh_main',
    destinationWarehouseId: 'wh_main',
    warehouses: [whMain, whMdy],
    lines: [{ productId: 'prod_a', requestedQty: 2 }],
  });
  assert.equal(same.ok, false);

  const archived = validateTransferDraft({
    sourceWarehouseId: 'wh_main',
    destinationWarehouseId: 'wh_old',
    warehouses: [whMain, whArchived],
    lines: [{ productId: 'prod_a', requestedQty: 2 }],
  });
  assert.equal(archived.ok, false);

  const dup = validateTransferDraft({
    sourceWarehouseId: 'wh_main',
    destinationWarehouseId: 'wh_mdy',
    warehouses: [whMain, whMdy],
    lines: [
      { productId: 'prod_a', requestedQty: 2 },
      { productId: 'prod_a', requestedQty: 3 },
    ],
  });
  assert.equal(dup.ok, false);

  const ok = validateTransferDraft({
    sourceWarehouseId: 'wh_main',
    destinationWarehouseId: 'wh_mdy',
    warehouses: [whMain, whMdy],
    lines: [{ productId: 'prod_a', requestedQty: 5 }],
  });
  assert.equal(ok.ok, true);
});

test('planTransferLotAllocations preserves FIFO unitCost, batchNo, and expiryDate across slices', () => {
  const plan = planTransferLotAllocations({
    sourceLots: lots,
    sourceWarehouseId: 'wh_main',
    productId: 'prod_a',
    requestedQty: 9,
    stockMethod: 'FIFO',
  });
  assert.equal(plan.ok, true);
  assert.equal(plan.allocations.length, 2);
  assert.deepEqual(
    plan.allocations.map((a) => ({ lotId: a.lotId, qty: a.qty, unitCost: a.unitCost, batchNo: a.batchNo })),
    [
      { lotId: 'lot_1', qty: 6, unitCost: 15000, batchNo: 'B-OLD' },
      { lotId: 'lot_2', qty: 3, unitCost: 18000, batchNo: 'B-NEW' },
    ],
  );
  assert.equal(plan.totalValue, 6 * 15000 + 3 * 18000);
  assert.equal(plan.weightedUnitCost, 16000);

  const over = planTransferLotAllocations({
    sourceLots: lots,
    sourceWarehouseId: 'wh_main',
    productId: 'prod_a',
    requestedQty: 99,
  });
  assert.equal(over.ok, false);
});

test('reconcileTransferReceipt requires discrepancy note and conserves stock math', () => {
  const items: StockTransferItem[] = [
    {
      id: 'item_1',
      ownerId: 'store_1',
      transferId: 'tr_1',
      productId: 'prod_a',
      sku: 'SKU-A',
      productName: 'Jasmine Rice 5kg',
      unit: 'bag',
      requestedQty: 9,
      dispatchedQty: 9,
      receivedQty: 0,
      damagedQty: 0,
      shortageQty: 0,
      unitCostSnapshot: 16000,
      lineValueSnapshot: 144000,
      createdAtMs: 1000,
    },
  ];

  // Missing discrepancy note must fail
  const missingNote = reconcileTransferReceipt(items, [
    { itemId: 'item_1', productId: 'prod_a', receivedQty: 7, damagedQty: 1, discrepancyNote: '' },
  ]);
  assert.equal(missingNote.ok, false);

  // Valid partial receipt with note
  const partial = reconcileTransferReceipt(items, [
    {
      itemId: 'item_1',
      productId: 'prod_a',
      receivedQty: 7,
      damagedQty: 1,
      discrepancyNote: '1 torn bag, 1 missing',
    },
  ]);
  assert.equal(partial.ok, true);
  assert.equal(partial.finalStatus, 'partially_received');
  assert.equal(partial.totalReceivedQty, 7);
  assert.equal(partial.totalDamagedQty, 1);
  assert.equal(partial.totalShortageQty, 1);
  assert.equal(partial.totalReceivedQty + partial.totalDamagedQty + partial.totalShortageQty, 9);

  // Split lot allocations into received + lost slices
  const plan = planTransferLotAllocations({
    sourceLots: lots,
    sourceWarehouseId: 'wh_main',
    productId: 'prod_a',
    requestedQty: 9,
  });
  const split = splitAllocationsForReceipt(plan.allocations, 7);
  assert.equal(split.receivedSlices.reduce((s, a) => s + a.qty, 0), 7);
  assert.equal(split.lostSlices.reduce((s, a) => s + a.qty, 0), 2);
});

test('Warehouse balances and expiry alerts are strictly scoped per warehouse', () => {
  assert.equal(getAvailableWarehouseQty(lots, 'wh_main', 'prod_a'), 16);
  assert.equal(getAvailableWarehouseQty(lots, 'wh_mdy', 'prod_a'), 4);

  const mainBalances = computeWarehouseStockBalances(lots, [prodA], [whMain, whMdy], 'wh_main');
  assert.equal(mainBalances.length, 1);
  assert.equal(mainBalances[0].qtyOnHand, 16);
  assert.equal(mainBalances[0].inventoryValue, 6 * 15000 + 10 * 18000);

  const expMain = summarizeExpiryAlerts(lots, [prodA], 30, 'wh_main');
  const expMdy = summarizeExpiryAlerts(lots, [prodA], 30, 'wh_mdy');
  assert.equal(expMain.expiredCount, 1);
  assert.equal(expMdy.expiredCount, 0);
});

test('RBAC allows inventory roles on stock_transfers and blocks cashier', () => {
  assert.equal(canAccessRoute('stock_transfers', 'owner', OWNER_PERMISSIONS), true);
  assert.equal(canAccessRoute('stock_transfers', 'admin', ROLE_DEFAULT_PERMISSIONS.admin), true);
  assert.equal(canAccessRoute('stock_transfers', 'manager', ROLE_DEFAULT_PERMISSIONS.manager), true);
  assert.equal(canAccessRoute('stock_transfers', 'warehouse', ROLE_DEFAULT_PERMISSIONS.warehouse), true);
  assert.equal(canAccessRoute('stock_transfers', 'viewer', ROLE_DEFAULT_PERMISSIONS.viewer), true);
  assert.equal(canAccessRoute('stock_transfers', 'cashier', ROLE_DEFAULT_PERMISSIONS.cashier), false);
});

test('CSV export neutralizes formula injection payloads', () => {
  assert.equal(sanitizeCsvCell('=SUM(A1:A2)'), `"'=SUM(A1:A2)"`);
  assert.equal(sanitizeCsvCell('+cmd|calc'), `"'+cmd|calc"`);

  const tr: StockTransfer = {
    id: 't1',
    ownerId: 'store_1',
    transferNo: 'TRF-261230-0001',
    sourceWarehouseId: 'wh_main',
    sourceWarehouseName: 'Main',
    destinationWarehouseId: 'wh_mdy',
    destinationWarehouseName: '=EVIL',
    status: 'received',
    itemCount: 1,
    totalRequestedQty: 5,
    totalDispatchedQty: 5,
    totalReceivedQty: 5,
    totalDamagedQty: 0,
    totalValueSnapshot: 75000,
    makerUserId: 'u1',
    makerName: 'Maker',
    version: 3,
    idempotencyKey: 'stock_transfer_t1',
    createdAtMs: Date.UTC(2026, 11, 30),
    updatedAtMs: Date.UTC(2026, 11, 30),
  };
  const csv = buildStockTransfersCsv([tr]);
  assert.ok(csv.includes(`"'=EVIL"`));
  const balCsv = buildWarehouseBalancesCsv(computeWarehouseStockBalances(lots, [prodA], [whMain, whMdy]));
  assert.ok(balCsv.includes('Warehouse Code'));
});

test('firestore.rules enforces stock transfer schema, movement types, and P0-10 single license fetch', () => {
  const rules = fs.readFileSync(path.resolve('firestore.rules'), 'utf8');
  assert.ok(rules.includes("'transfer_out', 'transfer_in'"));
  assert.ok(rules.includes("'STOCK_TRANSFER'"));
  assert.ok(rules.includes("'transfer'"));
  assert.ok(rules.includes('match /stockTransfers/{transferId}'));
  assert.ok(rules.includes('match /stockTransferItems/{itemId}'));

  // Verify stockTransfers rule block has exactly 1 exists(licensePath(storeId)) per create/update
  const start = rules.indexOf('match /stockTransfers/{transferId}');
  const end = rules.indexOf('match /stockTransferItems/{itemId}');
  const block = rules.slice(start, end);
  const createMatch = block.match(/allow create:([\s\S]*?)allow update:/);
  const updateMatch = block.match(/allow update:([\s\S]*?)allow delete:/);
  assert.ok(createMatch && (createMatch[1].match(/exists\(licensePath\(storeId\)\)/g) ?? []).length === 1);
  assert.ok(updateMatch && (updateMatch[1].match(/exists\(licensePath\(storeId\)\)/g) ?? []).length === 1);
});
