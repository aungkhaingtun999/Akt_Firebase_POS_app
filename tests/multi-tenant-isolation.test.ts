import assert from 'node:assert/strict';
import fs from 'node:fs';
import { afterEach, describe, it } from 'node:test';
import { offlineQueue } from '../src/lib/offlineQueue';
import { offlineStockCache } from '../src/lib/offlineStockCache';
import {
  assertTenantScope,
  filterSameTenantDocs,
  getActiveTenantScope,
  setActiveTenantScope,
} from '../src/lib/resilience';
import { syncConflictsStore } from '../src/lib/syncConflicts';

const TENANT_A = 'store_tenant_alpha';
const TENANT_B = 'store_tenant_beta';

describe('strict multi-tenant isolation', () => {
  afterEach(() => {
    setActiveTenantScope(null);
    offlineQueue.setActiveStore(null);
    offlineStockCache.clearStore(TENANT_A);
    offlineStockCache.clearStore(TENANT_B);
    syncConflictsStore.clearStore(TENANT_A);
    syncConflictsStore.clearStore(TENANT_B);
    for (const op of offlineQueue.getAll()) {
      if (op.storeId === TENANT_A || op.storeId === TENANT_B) {
        offlineQueue.remove(op.idempotencyKey);
      }
    }
  });

  it('assertTenantScope blocks invalid and cross-tenant storeIds once workspace is bound', () => {
    assert.throws(() => assertTenantScope(''), /Invalid or missing/);
    assert.throws(() => assertTenantScope('../other'), /Invalid or missing/);
    assert.throws(() => assertTenantScope('store/with/slash'), /Invalid or missing/);

    setActiveTenantScope(TENANT_A);
    assert.equal(getActiveTenantScope(), TENANT_A);
    assert.equal(assertTenantScope(TENANT_A), TENANT_A);
    assert.throws(() => assertTenantScope(TENANT_B), /Cross-tenant access blocked/);

    setActiveTenantScope(null);
    assert.equal(getActiveTenantScope(), null);
    assert.equal(assertTenantScope(TENANT_B), TENANT_B);
  });

  it('filterSameTenantDocs strips any document with missing or mismatched ownerId', () => {
    const docs = [
      { id: '1', ownerId: TENANT_A, name: 'Alpha item' },
      { id: '2', ownerId: TENANT_B, name: 'Beta leak' },
      { id: '3', ownerId: undefined, name: 'Orphan item' },
    ];
    const filtered = filterSameTenantDocs(TENANT_A, docs);
    assert.deepEqual(
      filtered.map((d) => d.id),
      ['1'],
    );
  });

  it('offlineQueue isolates enqueue and flush strictly to the active tenant', async () => {
    const replayedKeys: string[] = [];
    offlineQueue.registerHandler('mt_test_op', async (op) => {
      replayedKeys.push(`${op.storeId}:${op.idempotencyKey}`);
    });

    offlineQueue.setActiveStore(TENANT_A);
    offlineQueue.enqueue({
      idempotencyKey: 'mt_op_a',
      storeId: TENANT_A,
      kind: 'mt_test_op',
      label: 'Alpha op',
      payload: {},
    });
    assert.throws(
      () =>
        offlineQueue.enqueue({
          idempotencyKey: 'mt_op_cross',
          storeId: TENANT_B,
          kind: 'mt_test_op',
          label: 'Cross-tenant op',
          payload: {},
        }),
      /Cross-tenant offline enqueue blocked/,
    );

    // Switch active tenant to TENANT_B and verify TENANT_A op is NOT flushed
    offlineQueue.setActiveStore(TENANT_B);
    offlineQueue.enqueue({
      idempotencyKey: 'mt_op_b',
      storeId: TENANT_B,
      kind: 'mt_test_op',
      label: 'Beta op',
      payload: {},
    });

    await offlineQueue.flush({ force: true });
    assert.deepEqual(replayedKeys, [`${TENANT_B}:mt_op_b`]);
    assert.equal(offlineQueue.getStoreStats(TENANT_A).pending, 1);
    assert.equal(offlineQueue.getStoreStats(TENANT_B).total, 0);
  });

  it('offlineStockCache and syncConflictsStore isolate snapshots and conflicts per tenant', () => {
    offlineStockCache.saveServerSnapshot(
      TENANT_A,
      [
        {
          id: 'p_a',
          ownerId: TENANT_A,
          sku: 'A1',
          name: 'Alpha Tea',
          categoryId: 'cat_1',
          unit: 'pcs',
          retailPrice: 1000,
          wholesalePrice: 900,
          lastCost: 500,
          stock: 20,
          minStock: 2,
          isActive: true,
        },
      ],
      [],
    );
    const betaOverlay = offlineStockCache.applyOverlay(TENANT_B, [], []);
    assert.equal(betaOverlay.products.length, 0);

    syncConflictsStore.upsertLocalConflict({
      id: 'cnf_alpha',
      ownerId: TENANT_A,
      idempotencyKey: 'idem_alpha',
      invoiceNo: 'INV-A',
      warehouseId: 'wh_main',
      pricingTier: 'retail',
      paymentMethod: 'cash',
      total: 1000,
      items: [{ productId: 'p_a', sku: 'A1', name: 'Alpha Tea', qty: 1, unitPrice: 1000, discount: 0 }],
      reasonCode: 'OVERSELL_STOCK',
      errorMessage: 'Short stock',
      status: 'open',
      salePayloadJson: '{}',
      createdAtMs: 1000,
    });
    assert.equal(syncConflictsStore.getConflicts(TENANT_A).length, 1);
    assert.equal(syncConflictsStore.getConflicts(TENANT_B).length, 0);
  });

  it('firestore.rules enforces fail-closed license checks, ownerId == storeId on every tenant subcollection, and balanced braces', () => {
    const rules = fs.readFileSync('firestore.rules', 'utf8');

    // Global default-deny safety net
    assert.match(rules, /match \/\{document=\*\*\}\s*\{\s*allow read, write: if false;/);

    // isTenantOperational must fail closed (never allow missing license)
    const opFn = rules.match(/function isTenantOperational\(storeId\)\s*\{[\s\S]*?\n    \}/);
    assert.ok(opFn, 'isTenantOperational helper must exist');
    assert.doesNotMatch(opFn[0], /!exists\(licensePath\(storeId\)\)/);

    // Tenant ownership helpers must exist and normalize ownerEmail casing
    assert.match(rules, /function isDocInTenant\(storeId\)/);
    assert.match(rules, /function isMissingOrInTenant\(storeId\)/);
    assert.match(rules, /lic\.ownerEmail\.lower\(\) == authEmailLower\(\)/);
    assert.match(rules, /get\(licensePath\(storeId\)\)\.data\.ownerEmail\.lower\(\) == authEmailLower\(\)/);

    // Governance log must validate referenced storeId membership
    assert.match(rules, /\(!\('storeId' in incoming\(\)\) \|\| isStoreMember\(incoming\(\)\.storeId\)\)/);

    // Remote scanner scan event must verify active license and parent ownerId == storeId
    assert.match(rules, /get\(remoteScannerPath\(storeId, sessionId\)\)\.data\.ownerId == storeId/);

    // Every single store subcollection must enforce isMissingOrInTenant(storeId) on get and isDocInTenant(storeId) on delete
    const getCount = (rules.match(/isMissingOrInTenant\(storeId\)/g) ?? []).length;
    const docCount = (rules.match(/isDocInTenant\(storeId\)/g) ?? []).length;
    assert.ok(getCount >= 22, `Expected >=22 tenant get guards, found ${getCount}`);
    assert.ok(docCount >= 40, `Expected >=40 tenant update/delete guards, found ${docCount}`);

    // Ensure braces are strictly balanced across the entire rules file
    let depth = 0;
    for (const ch of rules) {
      if (ch === '{') depth++;
      else if (ch === '}') depth--;
      assert.ok(depth >= 0, 'Unmatched closing brace in firestore.rules');
    }
    assert.equal(depth, 0, 'Unclosed brace in firestore.rules');
  });
});
