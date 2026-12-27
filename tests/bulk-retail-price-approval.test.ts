import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  isValidBulkRetailPricePayload,
  parseApprovalPayload,
  MAX_BULK_RETAIL_PRICE_ITEMS,
} from '../src/lib/approvalPolicy';

function payload(items: unknown[]) {
  return { kind: 'BULK_RETAIL_PRICE', items };
}

function row(productId: string, expectedRetailPrice = 100, nextRetailPrice = 120) {
  return { productId, sku: productId.toUpperCase(), name: 'Test Product', expectedRetailPrice, nextRetailPrice };
}

test('accepts a bounded bulk retail price snapshot with valid unique products', () => {
  const value = payload([row('p1'), row('p2', 200, 250)]);
  assert.equal(isValidBulkRetailPricePayload(value), true);
  assert.deepEqual(parseApprovalPayload(JSON.stringify(value)), value);
});

test('rejects empty, oversized, and duplicate product batches', () => {
  assert.equal(isValidBulkRetailPricePayload(payload([])), false);
  assert.equal(isValidBulkRetailPricePayload(payload(Array.from({ length: MAX_BULK_RETAIL_PRICE_ITEMS + 1 }, (_, i) => row(`p${i}`)))), false);
  assert.equal(isValidBulkRetailPricePayload(payload([row('same'), row('same')])), false);
});

test('rejects invalid identifiers, negative prices, non-finite prices, and out-of-range values', () => {
  assert.equal(isValidBulkRetailPricePayload(payload([row('../other')])), false);
  assert.equal(isValidBulkRetailPricePayload(payload([row('p1', -1, 10)])), false);
  assert.equal(isValidBulkRetailPricePayload(payload([row('p1', 10, Number.NaN)])), false);
  assert.equal(isValidBulkRetailPricePayload(payload([row('p1', 10, 1000000001)])), false);
});

test('parser rejects malformed bulk payloads instead of trusting a type cast', () => {
  assert.equal(parseApprovalPayload(JSON.stringify(payload([row('p1'), row('p1')]))), null);
  assert.equal(parseApprovalPayload(JSON.stringify({ kind: 'BULK_RETAIL_PRICE', items: 'not-an-array' })), null);
});
