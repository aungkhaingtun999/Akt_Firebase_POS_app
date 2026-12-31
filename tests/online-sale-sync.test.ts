import assert from 'node:assert/strict';
import fs from 'node:fs';
import { afterEach, describe, it } from 'node:test';
import { offlineQueue } from '../src/lib/offlineQueue';
import { firestoreCircuitBreaker } from '../src/lib/resilience';

const STORE_A = 'store_online_sync_a';
const STORE_B = 'store_online_sync_b';

function clearQueueForTests() {
  for (const item of offlineQueue.getAll()) {
    offlineQueue.remove(item.idempotencyKey);
  }
  offlineQueue.setCanFlushGuard(null);
  offlineQueue.setActiveStore(null);
  firestoreCircuitBreaker.reset();
}

describe('online-first checkout & durable offline queue sync', () => {
  afterEach(() => {
    clearQueueForTests();
  });

  it('skips flush without burning attempts when canFlushGuard returns false', async () => {
    let calls = 0;
    offlineQueue.registerHandler('test_guard_op', async () => {
      calls += 1;
    });
    offlineQueue.setActiveStore(STORE_A);
    offlineQueue.enqueue({
      idempotencyKey: 'guard_key_1',
      storeId: STORE_A,
      kind: 'test_guard_op',
      label: 'Test guarded sale',
      payload: { total: 1000 },
    });

    offlineQueue.setCanFlushGuard(() => false);
    const res = await offlineQueue.flush({ force: true, storeId: STORE_A });
    assert.equal(res.replayed, 0);
    assert.equal(res.failed, 0);
    assert.equal(calls, 0);
    const item = offlineQueue.getAll().find((x) => x.idempotencyKey === 'guard_key_1');
    assert.ok(item);
    assert.equal(item.attempts, 0);
    assert.equal(item.status, 'pending');
  });

  it('scopes getDeadLetters strictly to the requested storeId', async () => {
    offlineQueue.registerHandler('test_dl_op', async () => {
      throw new Error('Validation failed: warehouse missing');
    });

    offlineQueue.setActiveStore(STORE_A);
    offlineQueue.enqueue({
      idempotencyKey: 'dl_a_1',
      storeId: STORE_A,
      kind: 'test_dl_op',
      label: 'Store A sale',
      payload: {},
    });
    await offlineQueue.flush({ force: true, storeId: STORE_A });

    offlineQueue.setActiveStore(STORE_B);
    offlineQueue.enqueue({
      idempotencyKey: 'dl_b_1',
      storeId: STORE_B,
      kind: 'test_dl_op',
      label: 'Store B sale',
      payload: {},
    });
    await offlineQueue.flush({ force: true, storeId: STORE_B });

    const deadA = offlineQueue.getDeadLetters(STORE_A);
    const deadB = offlineQueue.getDeadLetters(STORE_B);
    assert.equal(deadA.length, 1);
    assert.equal(deadA[0].idempotencyKey, 'dl_a_1');
    assert.match(deadA[0].lastError ?? '', /warehouse missing/);
    assert.equal(deadB.length, 1);
    assert.equal(deadB[0].idempotencyKey, 'dl_b_1');
  });

  it('revives dead-letter items on flush({ force: true, retryDeadLetters: true }) and surfaces lastError on failure', async () => {
    let shouldFail = true;
    offlineQueue.registerHandler('test_revive_op', async () => {
      if (shouldFail) {
        throw new Error('Permission denied on sales write');
      }
    });

    offlineQueue.setActiveStore(STORE_A);
    offlineQueue.enqueue({
      idempotencyKey: 'revive_key_1',
      storeId: STORE_A,
      kind: 'test_revive_op',
      label: 'INV-REVIVE',
      payload: {},
    });

    const first = await offlineQueue.flush({ force: true, storeId: STORE_A });
    assert.equal(first.failed, 1);
    assert.match(first.lastError ?? '', /Permission denied/);
    assert.equal(offlineQueue.getDeadLetters(STORE_A).length, 1);

    // Retry while still failing surfaces lastError cleanly
    const second = await offlineQueue.flush({ force: true, retryDeadLetters: true, storeId: STORE_A });
    assert.equal(second.failed, 1);
    assert.match(second.lastError ?? '', /Permission denied/);
    assert.equal(offlineQueue.getDeadLetters(STORE_A).length, 1);

    // Once healthy, force+retryDeadLetters drains it completely
    shouldFail = false;
    const third = await offlineQueue.flush({ force: true, retryDeadLetters: true, storeId: STORE_A });
    assert.equal(third.replayed, 1);
    assert.equal(third.failed, 0);
    assert.equal(offlineQueue.getDeadLetters(STORE_A).length, 0);
  });

  it('enforces online-first sale checkout, sync flusher ordering, and platform admin audit mirror skip', () => {
    const syncMgr = fs.readFileSync('src/lib/syncManager.ts', 'utf8');
    const recIdx = syncMgr.indexOf('this.recordSnapshotsInSync();');
    const flushIdx = syncMgr.indexOf('this.queueFlusher({');
    assert.ok(recIdx > -1 && flushIdx > recIdx, 'syncManager must flush offlineQueue after recordSnapshotsInSync');
    assert.match(syncMgr, /retryDeadLetters:\s*!opts\?\.silent/);

    const erp = fs.readFileSync('src/services/erpService.ts', 'utf8');
    assert.match(erp, /offlineQueue\.setCanFlushGuard\(\(\) => syncManager\.isEffectivelyOnline\(\)\)/);
    assert.match(erp, /syncManager\.registerQueueFlusher\(/);
    assert.match(erp, /if \(!syncManager\.isEffectivelyOnline\(\)\) \{\s*if \(replayMode\)/);
    assert.match(erp, /fifoLots:\s*\[\]/);
    assert.match(erp, /errCode === 'unavailable' \|\|\s*errCode === 'deadline-exceeded'/);

    const gov = fs.readFileSync('src/services/ownerGovernanceService.ts', 'utf8');
    assert.match(gov, /!isPlatformAdminEmail\(auth\.currentUser\?\.email\)/);

    const syncCtrl = fs.readFileSync('src/components/SyncStatusControl.tsx', 'utf8');
    assert.match(syncCtrl, /offlineQueue\.getDeadLetters\(storeId \?\? undefined\)/);
    assert.match(syncCtrl, /offlineQueue\.retryDeadLetters\(storeId \?\? undefined\)/);
  });
});
