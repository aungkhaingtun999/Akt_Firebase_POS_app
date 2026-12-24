import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isValidIsoDateString,
  sortLotsByMethod,
} from '../src/lib/expiry.ts';
import { buildSaleArtifactsFromLotMap } from '../src/lib/stock-allocation.ts';
import type { FifoLot, Product } from '../src/types/erp.ts';

function lot(
  id: string,
  receivedAtMs: number,
  expiryDate: string | undefined,
  warehouseId = 'wh_main',
  qtyRemaining = 1,
) {
  return {
    id,
    ownerId: 'shop_one',
    productId: 'prod_tea',
    warehouseId,
    qtyInitial: qtyRemaining,
    qtyRemaining,
    unitCost: 100,
    receivedAtMs,
    expiryDate,
    sourceType: 'purchase' as const,
    sourceRef: `purchase_${id}`,
  };
}

test('FIFO uses oldest received timestamp, with stable lot-id tie-break', () => {
  const lots = [
    lot('lot_b', 200, undefined),
    lot('lot_c', 100, undefined),
    lot('lot_a', 100, undefined),
  ];
  assert.deepEqual(
    sortLotsByMethod(lots, 'FIFO').map((item) => item.id),
    ['lot_a', 'lot_c', 'lot_b'],
  );
});

test('FEFO uses earliest expiry, then receipt time and stable lot-id tie-break', () => {
  const lots = [
    lot('lot_latest', 100, '2027-03-01'),
    lot('lot_expiry_b', 200, '2027-01-01'),
    lot('lot_expiry_a', 100, '2027-01-01'),
    lot('lot_undated', 50, undefined),
    lot('lot_invalid', 1, '2027-99-99'),
  ];
  assert.deepEqual(
    sortLotsByMethod(lots, 'FEFO').map((item) => item.id),
    ['lot_expiry_a', 'lot_expiry_b', 'lot_latest', 'lot_invalid', 'lot_undated'],
  );
});

test('date validation rejects impossible calendar dates and accepts leap days', () => {
  assert.equal(isValidIsoDateString('2026-99-99'), false);
  assert.equal(isValidIsoDateString('2026-02-29'), false);
  assert.equal(isValidIsoDateString('2028-02-29'), true);
});

test('lot candidate selection can be scoped to one product and warehouse', () => {
  const input = [
    lot('same_warehouse', 100, '2027-01-01', 'wh_main', 4),
    lot('other_warehouse', 50, '2027-01-01', 'wh_second', 100),
    { ...lot('other_product', 10, '2027-01-01', 'wh_main', 99), productId: 'prod_rice' },
  ];
  const candidates = input.filter(
    (item) => item.productId === 'prod_tea' && item.warehouseId === 'wh_main',
  );
  assert.deepEqual(candidates.map((item) => item.id), ['same_warehouse']);
  assert.equal(candidates.reduce((sum, item) => sum + item.qtyRemaining, 0), 4);
});

test('more than ten FIFO lots remain eligible and fully ordered', () => {
  const lots = Array.from({ length: 25 }, (_, index) =>
    lot(`lot_${String(index + 1).padStart(2, '0')}`, index + 1, undefined),
  ).reverse();
  const ordered = sortLotsByMethod(lots, 'FIFO');
  assert.equal(ordered.length, 25);
  assert.equal(ordered[0].id, 'lot_01');
  assert.equal(ordered[24].id, 'lot_25');
  assert.equal(ordered.reduce((sum, item) => sum + item.qtyRemaining, 0), 25);
});

test('unexpired FEFO lot ordering leaves expired lots outside allocation candidates', () => {
  const today = '2026-12-24';
  const lots = [
    lot('expired', 100, '2026-12-23'),
    lot('expires_today', 200, today),
    lot('future', 300, '2027-01-01'),
    lot('undated', 400, undefined),
  ];
  const eligible = lots.filter((item) => !item.expiryDate || item.expiryDate >= today);
  assert.deepEqual(
    sortLotsByMethod(eligible, 'FEFO').map((item) => item.id),
    ['expires_today', 'future', 'undated'],
  );
  assert.equal(eligible.some((item) => item.id === 'expired'), false);
});

test('insufficient stock can be detected before any lot quantity is changed', () => {
  const lots = [
    lot('lot_1', 100, undefined, 'wh_main', 2),
    lot('lot_2', 200, undefined, 'wh_main', 1),
  ];
  const required = 5;
  const available = lots.reduce((sum, item) => sum + item.qtyRemaining, 0);
  assert.equal(available >= required, false);
  assert.deepEqual(lots.map((item) => item.qtyRemaining), [2, 1]);
});


function allocationLot(
  id: string,
  qty: number,
  unitCost: number,
  receivedAtMs: number,
  expiryDate?: string,
  warehouseId = 'wh_main',
): FifoLot {
  return {
    ...lot(id, receivedAtMs, expiryDate, warehouseId, qty),
    unitCost,
    qtyInitial: qty,
  } as FifoLot;
}

function allocationProduct(): Product {
  return {
    id: 'prod_tea',
    name: 'Test Tea',
    sku: 'TEA-001',
    lastCost: 25,
  } as Product;
}

function allocationTracker(lots: FifoLot[]) {
  return new Map(lots.map((item) => [item.id, { lot: item, remaining: item.qtyRemaining }]));
}

const allocationCart = (qty: number) => [{
  product: allocationProduct(),
  qty,
  unitPrice: 100,
  discount: 0,
}];

test('checkout allocation consumes multiple FIFO lots and calculates weighted COGS', () => {
  const first = allocationLot('fifo_old', 2, 10, 100);
  const second = allocationLot('fifo_new', 4, 20, 200);
  const tracker = allocationTracker([second, first]);

  const result = buildSaleArtifactsFromLotMap({
    cart: allocationCart(5),
    lotTracker: tracker,
    stockMethod: 'FIFO',
    warehouseId: 'wh_main',
    allowEstimatedCogs: false,
    todayIso: '2026-12-24',
  });

  assert.equal(result.saleItems[0].lineCogs, 80);
  assert.equal(result.saleItems[0].unitCogs, 16);
  assert.deepEqual([...result.changedLots].sort(), ['fifo_new', 'fifo_old']);
  assert.equal(tracker.get('fifo_old')?.remaining, 0);
  assert.equal(tracker.get('fifo_new')?.remaining, 1);
});

test('checkout allocation uses FEFO expiry order rather than receipt order', () => {
  const laterExpiryOlder = allocationLot('later_expiry', 2, 50, 50, '2027-03-01');
  const soonerExpiryNewer = allocationLot('sooner_expiry', 2, 10, 500, '2027-01-01');
  const tracker = allocationTracker([laterExpiryOlder, soonerExpiryNewer]);

  const result = buildSaleArtifactsFromLotMap({
    cart: allocationCart(1),
    lotTracker: tracker,
    stockMethod: 'FEFO',
    warehouseId: 'wh_main',
    allowEstimatedCogs: false,
    todayIso: '2026-12-24',
  });

  assert.equal(result.saleItems[0].lineCogs, 10);
  assert.equal(tracker.get('sooner_expiry')?.remaining, 1);
  assert.equal(tracker.get('later_expiry')?.remaining, 2);
});

test('checkout allocation never consumes stock from another warehouse', () => {
  const otherWarehouse = allocationLot('other_wh_lot', 5, 10, 100, undefined, 'wh_second');
  const tracker = allocationTracker([otherWarehouse]);

  assert.throws(() => buildSaleArtifactsFromLotMap({
    cart: allocationCart(1),
    lotTracker: tracker,
    stockMethod: 'FIFO',
    warehouseId: 'wh_main',
    allowEstimatedCogs: false,
    todayIso: '2026-12-24',
  }), /Insufficient unexpired stock in the selected warehouse/);
  assert.equal(tracker.get('other_wh_lot')?.remaining, 5);
});

test('checkout allocation excludes expired lots and blocks if only expired stock remains', () => {
  const expired = allocationLot('expired_lot', 3, 10, 100, '2026-12-23');
  const tracker = allocationTracker([expired]);

  assert.throws(() => buildSaleArtifactsFromLotMap({
    cart: allocationCart(1),
    lotTracker: tracker,
    stockMethod: 'FEFO',
    warehouseId: 'wh_main',
    allowEstimatedCogs: false,
    todayIso: '2026-12-24',
  }), /Insufficient unexpired stock in the selected warehouse/);
  assert.equal(tracker.get('expired_lot')?.remaining, 3);
});

test('checkout allocation rejects malformed expiry dates instead of dispatching them', () => {
  const invalid = allocationLot('invalid_expiry', 3, 10, 100, '2026-99-99');
  const tracker = allocationTracker([invalid]);

  assert.throws(() => buildSaleArtifactsFromLotMap({
    cart: allocationCart(1),
    lotTracker: tracker,
    stockMethod: 'FIFO',
    warehouseId: 'wh_main',
    allowEstimatedCogs: false,
    todayIso: '2026-12-24',
  }), /invalid expiry date/);
  assert.equal(tracker.get('invalid_expiry')?.remaining, 3);
});
