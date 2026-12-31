import assert from 'node:assert/strict';
import fs from 'node:fs';
import { beforeEach, describe, it } from 'node:test';
import { offlineStockCache } from '../src/lib/offlineStockCache';
import { isSyncConflictError, syncConflictsStore } from '../src/lib/syncConflicts';
import { DurableOfflineQueue } from '../src/lib/offlineQueue';
import type { FifoLot, Product, SyncConflict } from '../src/types/erp';

const STORE_ID = 'store_test_offline';

function makeProduct(overrides: Partial<Product> = {}): Product {
  return {
    id: 'prod_rice',
    ownerId: STORE_ID,
    sku: 'RICE-01',
    name: 'Jasmine Rice',
    categoryId: 'cat_food',
    unit: 'bag',
    retailPrice: 24000,
    wholesalePrice: 22000,
    lastCost: 17000,
    stock: 10,
    minStock: 2,
    isActive: true,
    ...overrides,
  };
}

function makeLot(overrides: Partial<FifoLot> = {}): FifoLot {
  return {
    id: 'lot_1',
    ownerId: STORE_ID,
    productId: 'prod_rice',
    warehouseId: 'wh_main',
    sourceType: 'purchase',
    unitCost: 16000,
    qtyInitial: 10,
    qtyRemaining: 6,
    receivedAtMs: 1000,
    sourceRef: 'PO-1',
    ...overrides,
  };
}

function makeConflict(overrides: Partial<SyncConflict> = {}): SyncConflict {
  return {
    id: 'cnf_1',
    ownerId: STORE_ID,
    idempotencyKey: 'idem_1',
    invoiceNo: 'INV-001',
    warehouseId: 'wh_main',
    pricingTier: 'retail',
    paymentMethod: 'cash',
    total: 48000,
    items: [
      {
        productId: 'prod_rice',
        sku: 'RICE-01',
        name: 'Jasmine Rice',
        qty: 2,
        unitPrice: 24000,
        discount: 0,
      },
    ],
    reasonCode: 'OVERSELL_STOCK',
    errorMessage: 'Insufficient stock in the selected warehouse for Jasmine Rice.',
    status: 'open',
    salePayloadJson: '{}',
    createdAtMs: 1000,
    ...overrides,
  };
}

describe('DurableOfflineQueue storage recovery', () => {
  it('fails closed and preserves unreadable queue data instead of overwriting it', async () => {
    const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    const rawQueue = '{not-valid-json';
    let writes = 0;
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: () => rawQueue,
        setItem: () => { writes += 1; },
        removeItem: () => undefined,
      },
    });

    try {
      const queue = new DurableOfflineQueue();
      assert.match(queue.getStorageError() || '', /Offline queue data is unreadable/i);
      assert.throws(
        () => queue.enqueue({
          idempotencyKey: 'idem_storage_recovery',
          storeId: STORE_ID,
          kind: 'pos_sale',
          label: 'Sale INV-RECOVERY',
          payload: { invoiceNo: 'INV-RECOVERY' },
        }),
        /Offline queue data is unreadable/i,
      );
      const flushResult = await queue.flush();
      assert.equal(flushResult.failed, 1);
      assert.equal(writes, 0, 'unreadable durable data must never be overwritten');
    } finally {
      if (original) Object.defineProperty(globalThis, 'localStorage', original);
      else Reflect.deleteProperty(globalThis, 'localStorage');
    }
  });
});

describe('offlineStockCache', () => {
  beforeEach(() => {
    offlineStockCache.clearStore(STORE_ID);
    offlineStockCache.resetMemoryForTests();
  });

  it('persists server snapshot and never overwrites populated cache with empty array', () => {
    const product = makeProduct({ stock: 10 });
    const lot = makeLot({ qtyRemaining: 10 });
    offlineStockCache.saveServerSnapshot(STORE_ID, [product], [lot]);

    // Simulate offline cold start returning empty arrays from Firestore memory cache
    offlineStockCache.saveServerSnapshot(STORE_ID, [], []);
    const overlay = offlineStockCache.applyOverlay(STORE_ID, [], []);
    assert.equal(overlay.fromLocalSnapshot, true);
    assert.equal(overlay.products.length, 1);
    assert.equal(overlay.products[0].stock, 10);
    assert.equal(overlay.fifoLots[0].qtyRemaining, 10);
  });

  it('deducts product and FIFO lots immediately on offline sale reservation without double deduction on release', () => {
    const product = makeProduct({ stock: 10 });
    const lotOld = makeLot({ id: 'lot_old', qtyRemaining: 4, unitCost: 15000, receivedAtMs: 1000 });
    const lotNew = makeLot({ id: 'lot_new', qtyRemaining: 6, unitCost: 17000, receivedAtMs: 2000 });
    offlineStockCache.saveServerSnapshot(STORE_ID, [product], [lotOld, lotNew]);

    offlineStockCache.reserveOfflineSale({
      storeId: STORE_ID,
      idempotencyKey: 'idem_sale_1',
      warehouseId: 'wh_main',
      stockMethod: 'FIFO',
      cart: [{ product, qty: 6, unitPrice: 24000, discount: 0 }],
      baseProducts: [product],
      baseLots: [lotOld, lotNew],
      todayIso: '2026-12-25',
      invoiceNo: 'INV-100',
    });

    const afterOffline = offlineStockCache.applyOverlay(STORE_ID, [product], [lotOld, lotNew]);
    assert.equal(afterOffline.pendingSaleCount, 1);
    assert.equal(afterOffline.products[0].stock, 4);
    assert.equal(afterOffline.fifoLots.find((l) => l.id === 'lot_old')?.qtyRemaining, 0);
    assert.equal(afterOffline.fifoLots.find((l) => l.id === 'lot_new')?.qtyRemaining, 4);

    // Server later commits the sale transaction and emits updated server docs
    const serverProduct = makeProduct({ stock: 4 });
    const serverLotOld = makeLot({ id: 'lot_old', qtyRemaining: 0, unitCost: 15000, receivedAtMs: 1000 });
    const serverLotNew = makeLot({ id: 'lot_new', qtyRemaining: 4, unitCost: 17000, receivedAtMs: 2000 });
    offlineStockCache.releaseReservation(STORE_ID, 'idem_sale_1');

    const afterCommit = offlineStockCache.applyOverlay(STORE_ID, [serverProduct], [serverLotOld, serverLotNew]);
    assert.equal(afterCommit.pendingSaleCount, 0);
    assert.equal(afterCommit.products[0].stock, 4);
    assert.equal(afterCommit.fifoLots.find((l) => l.id === 'lot_new')?.qtyRemaining, 4);
  });

  it('does not double-deduct when a second offline sale receives already-overlaid POS stock arrays', () => {
    const product = makeProduct({ stock: 10 });
    const lot = makeLot({ id: 'lot_only', qtyRemaining: 10 });
    offlineStockCache.saveServerSnapshot(STORE_ID, [product], [lot]);

    offlineStockCache.reserveOfflineSale({
      storeId: STORE_ID,
      idempotencyKey: 'idem_overlay_a',
      warehouseId: 'wh_main',
      stockMethod: 'FIFO',
      cart: [{ product, qty: 2, unitPrice: 24000, discount: 0 }],
      baseProducts: [product],
      baseLots: [lot],
      todayIso: '2026-12-25',
    });

    const firstOverlay = offlineStockCache.applyOverlay(STORE_ID, [product], [lot]);
    assert.equal(firstOverlay.products[0].stock, 8);
    assert.equal(firstOverlay.fifoLots[0].qtyRemaining, 8);

    // This is the shape passed from POS after App applies the local reservation overlay.
    const overlaidProduct = firstOverlay.products[0];
    const overlaidLot = firstOverlay.fifoLots[0];
    offlineStockCache.reserveOfflineSale({
      storeId: STORE_ID,
      idempotencyKey: 'idem_overlay_b',
      warehouseId: 'wh_main',
      stockMethod: 'FIFO',
      cart: [{ product: overlaidProduct, qty: 3, unitPrice: 24000, discount: 0 }],
      baseProducts: [overlaidProduct],
      baseLots: [overlaidLot],
      todayIso: '2026-12-25',
    });

    const afterSecond = offlineStockCache.applyOverlay(STORE_ID, [product], [lot]);
    assert.equal(afterSecond.pendingSaleCount, 2);
    assert.equal(afterSecond.products[0].stock, 5);
    assert.equal(afterSecond.fifoLots[0].qtyRemaining, 5);
  });

  it('guards against oversell locally including across consecutive pending offline sales', () => {
    const product = makeProduct({ stock: 5 });
    const lot = makeLot({ id: 'lot_only', qtyRemaining: 5 });
    offlineStockCache.saveServerSnapshot(STORE_ID, [product], [lot]);

    offlineStockCache.reserveOfflineSale({
      storeId: STORE_ID,
      idempotencyKey: 'idem_a',
      warehouseId: 'wh_main',
      stockMethod: 'FIFO',
      cart: [{ product, qty: 3, unitPrice: 24000, discount: 0 }],
      baseProducts: [product],
      baseLots: [lot],
      todayIso: '2026-12-25',
    });

    assert.throws(
      () =>
        offlineStockCache.reserveOfflineSale({
          storeId: STORE_ID,
          idempotencyKey: 'idem_b',
          warehouseId: 'wh_main',
          stockMethod: 'FIFO',
          cart: [{ product, qty: 3, unitPrice: 24000, discount: 0 }],
          baseProducts: [product],
          baseLots: [lot],
          todayIso: '2026-12-25',
        }),
      /Insufficient offline stock/i,
    );

    // Remaining available stock must still be 2 (failed sale left no reservation)
    const state = offlineStockCache.applyOverlay(STORE_ID, [product], [lot]);
    assert.equal(state.products[0].stock, 2);
    assert.equal(state.pendingSaleCount, 1);
  });
});

describe('syncConflicts classification & store', () => {
  beforeEach(() => {
    syncConflictsStore.clearStore(STORE_ID);
    syncConflictsStore.resetMemoryForTests();
  });

  it('classifies oversell and expired-lot failures as conflicts, excluding transient and permission errors', () => {
    assert.equal(
      isSyncConflictError(new Error('Insufficient stock in the selected warehouse for Rice.')).reasonCode,
      'OVERSELL_STOCK',
    );
    assert.equal(
      isSyncConflictError(new Error('Insufficient unexpired stock in the selected warehouse for Tea.')).reasonCode,
      'EXPIRED_OR_SHORT_LOT',
    );
    assert.equal(
      isSyncConflictError(new Error('Product prod_x no longer exists.')).reasonCode,
      'MISSING_ENTITY',
    );
    assert.equal(
      isSyncConflictError(Object.assign(new Error('unavailable'), { code: 'unavailable' })).isConflict,
      false,
    );
    assert.equal(
      isSyncConflictError(Object.assign(new Error('permission denied'), { code: 'permission-denied' })).isConflict,
      false,
    );
  });

  it('fails closed when local conflict persistence fails without caching an undurable conflict', () => {
    const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    const failingStorage = {
      getItem: () => null,
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
      removeItem: () => undefined,
    };
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: failingStorage,
    });

    try {
      assert.throws(
        () => syncConflictsStore.upsertLocalConflict(makeConflict({ id: 'cnf_storage_failure', localOnly: true })),
        /Sync conflict could not be saved safely.*QuotaExceededError/i,
      );
      assert.equal(
        syncConflictsStore.getConflicts(STORE_ID).some((conflict) => conflict.id === 'cnf_storage_failure'),
        false,
        'an undurable conflict must not be exposed as safely recorded',
      );
    } finally {
      if (original) Object.defineProperty(globalThis, 'localStorage', original);
      else Reflect.deleteProperty(globalThis, 'localStorage');
    }
  });

  it('deduplicates and prefers resolved cloud state over stale open local conflict', () => {
    syncConflictsStore.upsertLocalConflict(makeConflict({ id: 'cnf_1', status: 'open', localOnly: true }));
    syncConflictsStore.upsertLocalConflict(makeConflict({ id: 'cnf_local', status: 'open', localOnly: true }));

    const merged = syncConflictsStore.mergeCloudAndLocalConflicts(STORE_ID, [
      makeConflict({
        id: 'cnf_1',
        status: 'resolved',
        resolution: 'void',
        resolutionNote: 'Cancelled after stock audit',
        resolvedByEmail: 'owner@example.com',
        resolvedAtMs: 5000,
      }),
    ]);

    assert.equal(merged.length, 2);
    const c1 = merged.find((c) => c.id === 'cnf_1');
    const cLocal = merged.find((c) => c.id === 'cnf_local');
    assert.equal(c1?.status, 'resolved');
    assert.equal(c1?.localOnly, false);
    assert.equal(cLocal?.status, 'open');
    assert.equal(cLocal?.localOnly, true);
  });

  it('enforces valid syncConflicts rules in firestore.rules with balanced braces and single-fetch license helper', () => {
    const rules = fs.readFileSync('firestore.rules', 'utf8');
    assert.match(rules, /function isValidSyncConflict\(data, storeId\)/);
    assert.match(rules, /match \/syncConflicts\/\{conflictId\}/);
    assert.match(
      rules,
      /isSyncAndOwnerOrRole\(storeId, get\(licensePath\(storeId\)\)\.data, \['admin', 'manager'\]\)/,
    );
    assert.match(
      rules,
      /affectedKeys\(\)\.hasOnly\(\['status', 'resolution', 'resolutionNote', 'resolvedByEmail', 'resolvedSaleId', 'resolvedAtMs', 'updatedAt'\]\)/,
    );

    // Ensure braces are balanced across the entire rules file
    let depth = 0;
    for (const ch of rules) {
      if (ch === '{') depth++;
      else if (ch === '}') depth--;
      assert.ok(depth >= 0, 'Unmatched closing brace in firestore.rules');
    }
    assert.equal(depth, 0, 'Unclosed brace in firestore.rules');
  });
});
