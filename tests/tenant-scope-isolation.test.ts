import assert from 'node:assert/strict';
import test from 'node:test';
import { filterSameTenantDocs, isValidEntityId } from '../src/lib/resilience';

test('tenant listener filtering rejects documents owned by another tenant', () => {
  const docs = [
    { id: 'a1', ownerId: 'store_alpha', value: 'alpha' },
    { id: 'b1', ownerId: 'store_beta', value: 'beta' },
    { id: 'missing-owner', value: 'unknown' },
  ];
  assert.deepEqual(filterSameTenantDocs('store_alpha', docs), [docs[0]]);
});

test('tenant listener filtering fails closed for invalid store IDs', () => {
  const docs = [{ id: 'a1', ownerId: 'store_alpha' }];
  assert.deepEqual(filterSameTenantDocs('../store_alpha', docs), []);
  assert.equal(isValidEntityId('../store_alpha'), false);
  assert.equal(isValidEntityId('store_alpha'), true);
});

test('tenant listener filtering does not mutate source snapshots', () => {
  const docs = Object.freeze([
    Object.freeze({ id: 'a1', ownerId: 'store_alpha' }),
    Object.freeze({ id: 'b1', ownerId: 'store_beta' }),
  ]);
  const filtered = filterSameTenantDocs('store_alpha', docs);
  assert.equal(filtered.length, 1);
  assert.equal(docs.length, 2);
});
