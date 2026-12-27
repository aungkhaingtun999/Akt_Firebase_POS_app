import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';

const STORAGE_KEY = 'akt_ass_durable_offline_queue_v1';
const values = new Map();
let failWrites = false;

const storage = {
  getItem(key) {
    return values.has(key) ? values.get(key) : null;
  },
  setItem(key, value) {
    if (failWrites) throw new Error('QuotaExceededError');
    values.set(key, String(value));
  },
  removeItem(key) {
    values.delete(key);
  },
  clear() {
    values.clear();
  },
};

Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: storage });
Object.defineProperty(globalThis, 'navigator', {
  configurable: true,
  value: { onLine: true },
});
Object.defineProperty(globalThis, 'window', {
  configurable: true,
  value: {
    addEventListener() {},
    setTimeout,
    clearTimeout,
  },
});

const [{ DurableOfflineQueue }, { syncManager }, { firestoreCircuitBreaker }] = await Promise.all([
  import('../src/lib/offlineQueue.ts'),
  import('../src/lib/syncManager.ts'),
  import('../src/lib/resilience.ts'),
]);

before(async () => {
  await syncManager.setManualOffline(false);
  firestoreCircuitBreaker.reset();
  values.clear();
  failWrites = false;
});

after(async () => {
  await syncManager.setManualOffline(false);
  firestoreCircuitBreaker.reset();
  failWrites = false;
});

function operation(idempotencyKey) {
  return {
    idempotencyKey,
    storeId: 'offline_queue_test_store',
    kind: 'test_sale',
    label: `Sale ${idempotencyKey}`,
    payload: { idempotencyKey, total: 100 },
  };
}

function makeTestQueue() {
  const queue = new DurableOfflineQueue();
  queue.setActiveStore('offline_queue_test_store');
  return queue;
}

test('enqueue fails closed and rolls back memory when local storage write fails', () => {
  const queue = makeTestQueue();
  failWrites = true;
  assert.throws(() => queue.enqueue(operation('storage-failure')), /cannot be safely queued|QuotaExceededError/i);
  assert.equal(queue.getStats().total, 0);
  failWrites = false;
});

test('failed persistence restores an evicted dead-letter item instead of losing it', () => {
  const full = Array.from({ length: 200 }, (_, index) => ({
    ...operation(`existing-${index}`),
    createdAtMs: Date.now(),
    attempts: 5,
    nextRetryAtMs: 0,
    status: index === 0 ? 'dead_letter' : 'pending',
  }));
  values.set(STORAGE_KEY, JSON.stringify(full));
  const queue = makeTestQueue();

  failWrites = true;
  assert.throws(() => queue.enqueue(operation('new-sale')), /cannot be safely queued|QuotaExceededError/i);
  failWrites = false;

  assert.equal(queue.getStats().total, 200);
  assert.equal(queue.getAll()[0].idempotencyKey, 'existing-0');
  assert.equal(queue.getAll()[0].status, 'dead_letter');
  assert.equal(queue.getAll().some((item) => item.idempotencyKey === 'new-sale'), false);
});

test('queued sale survives queue reconstruction as a browser-restart persistence check', () => {
  values.clear();
  const firstInstance = makeTestQueue();
  firstInstance.enqueue(operation('restart-sale'));

  const restoredInstance = makeTestQueue();
  assert.equal(restoredInstance.getStats().pending, 1);
  assert.equal(restoredInstance.getAll()[0].idempotencyKey, 'restart-sale');
  assert.deepEqual(restoredInstance.getAll()[0].payload, { idempotencyKey: 'restart-sale', total: 100 });
});

test('offline queue does not replay while offline and replays once after reconnect', async () => {
  values.clear();
  await syncManager.setManualOffline(true);
  const queue = makeTestQueue();
  queue.enqueue(operation('reconnect-sale'));
  let replayCount = 0;
  queue.registerHandler('test_sale', async () => {
    replayCount += 1;
  });

  const offlineResult = await queue.flush();
  assert.equal(offlineResult.replayed, 0);
  assert.equal(replayCount, 0);
  assert.equal(queue.getStats().pending, 1);

  await syncManager.setManualOffline(false);
  const onlineResult = await queue.flush();
  assert.equal(onlineResult.replayed, 1);
  assert.equal(replayCount, 1);
  assert.equal(queue.getStats().total, 0);
});

test('offline queue scopes enqueue, statistics and replay to the active tenant', async () => {
  values.clear();
  const queue = new DurableOfflineQueue();
  queue.setActiveStore(null);
  queue.enqueue(operation('tenant-a-sale'));
  queue.enqueue({
    ...operation('tenant-b-sale'),
    storeId: 'offline_queue_other_store',
  });

  const replayed = [];
  queue.registerHandler('test_sale', async (op) => {
    replayed.push(op.storeId);
  });
  queue.setActiveStore('offline_queue_test_store');
  assert.throws(
    () => queue.enqueue({ ...operation('cross-tenant-enqueue'), storeId: 'offline_queue_other_store' }),
    /cross-tenant/i,
  );
  assert.equal(queue.getStoreStats('offline_queue_test_store').total, 1);
  assert.equal(queue.getStoreStats('offline_queue_other_store').total, 1);

  const firstFlush = await queue.flush();
  assert.equal(firstFlush.replayed, 1);
  assert.deepEqual(replayed, ['offline_queue_test_store']);
  assert.equal(queue.getStoreStats('offline_queue_other_store').total, 1);

  queue.setActiveStore('offline_queue_other_store');
  const secondFlush = await queue.flush();
  assert.equal(secondFlush.replayed, 1);
  assert.deepEqual(replayed, ['offline_queue_test_store', 'offline_queue_other_store']);
  assert.equal(queue.getStats().total, 0);
});

test('duplicate idempotency key is not inserted twice', () => {
  values.clear();
  const queue = makeTestQueue();
  const first = queue.enqueue(operation('duplicate-sale'));
  const second = queue.enqueue(operation('duplicate-sale'));

  assert.equal(first.enqueued, true);
  assert.equal(second.duplicate, true);
  assert.equal(queue.getStats().total, 1);
});

test('transient replay failure stays pending with backoff and can succeed on a later retry', async () => {
  values.clear();
  await syncManager.setManualOffline(true);
  const queue = makeTestQueue();
  queue.enqueue(operation('transient-retry-sale'));
  let calls = 0;
  let recover = false;

  queue.registerHandler('test_sale', async () => {
    calls += 1;
    if (!recover) {
      await syncManager.setManualOffline(true);
      const error = new Error('temporary Firestore outage');
      error.code = 'unavailable';
      throw error;
    }
  });

  await syncManager.setManualOffline(false);
  const firstAttempt = await queue.flush();
  assert.equal(firstAttempt.failed, 1);
  assert.equal(calls, 3, 'transient handler is retried within the bounded attempt policy');
  assert.equal(queue.getStats().pending, 1);
  assert.equal(queue.getStats().deadLetter, 0);

  recover = true;
  const pending = queue.getAll()[0];
  pending.nextRetryAtMs = 0;
  await syncManager.setManualOffline(false);
  const retry = await queue.flush();
  assert.equal(retry.replayed, 1);
  assert.equal(queue.getStats().total, 0);
});

test('batch replay groups only the active tenant and removes committed companion operations', async () => {
  values.clear();
  const queue = new DurableOfflineQueue();
  queue.setActiveStore(null);
  queue.enqueue({ ...operation('audit-a1'), kind: 'test_audit', payload: { storeId: 'offline_queue_test_store' } });
  queue.enqueue({
    ...operation('audit-b1'),
    storeId: 'offline_queue_other_store',
    kind: 'test_audit',
    payload: { storeId: 'offline_queue_other_store' },
  });
  queue.enqueue({ ...operation('audit-a2'), kind: 'test_audit', payload: { storeId: 'offline_queue_test_store' } });

  const calls = [];
  queue.registerBatchHandler('test_audit', async (ops) => {
    calls.push(ops.map((op) => op.idempotencyKey));
  });

  queue.setActiveStore('offline_queue_test_store');
  const first = await queue.flush();
  assert.equal(first.replayed, 2);
  assert.deepEqual(calls, [['audit-a1', 'audit-a2']]);
  assert.equal(queue.getStoreStats('offline_queue_other_store').total, 1);

  queue.setActiveStore('offline_queue_other_store');
  const second = await queue.flush();
  assert.equal(second.replayed, 1);
  assert.deepEqual(calls[1], ['audit-b1']);
  assert.equal(queue.getStats().total, 0);
});

test('batch replay permanent failure dead-letters every operation and supports manual retry', async () => {
  values.clear();
  await syncManager.setManualOffline(true);
  const queue = makeTestQueue();
  queue.enqueue({ ...operation('audit-fail-1'), kind: 'test_audit' });
  queue.enqueue({ ...operation('audit-fail-2'), kind: 'test_audit' });
  let shouldFail = true;
  let batchCalls = 0;
  queue.registerBatchHandler('test_audit', async (ops) => {
    batchCalls += 1;
    assert.equal(ops.length, 2);
    if (shouldFail) {
      const error = new Error('permission denied');
      error.code = 'permission-denied';
      throw error;
    }
  });

  await syncManager.setManualOffline(false);
  const failed = await queue.flush();
  assert.equal(failed.failed, 2);
  assert.equal(queue.getStats().deadLetter, 2);

  shouldFail = false;
  await syncManager.setManualOffline(true);
  queue.retryDeadLetters();
  await syncManager.setManualOffline(false);
  const retried = await queue.flush();
  assert.equal(retried.replayed, 2);
  assert.equal(batchCalls, 2);
  assert.equal(queue.getStats().total, 0);
});

test('permanent replay failure becomes dead letter and can be manually retried', async () => {
  values.clear();
  await syncManager.setManualOffline(true);
  const queue = makeTestQueue();
  queue.enqueue(operation('dead-letter-sale'));
  let rejectPermanently = true;

  queue.registerHandler('test_sale', async () => {
    if (rejectPermanently) {
      const error = new Error('permission denied');
      error.code = 'permission-denied';
      throw error;
    }
  });

  await syncManager.setManualOffline(false);
  const failed = await queue.flush();
  assert.equal(failed.failed, 1);
  assert.equal(queue.getStats().deadLetter, 1);

  rejectPermanently = false;
  await syncManager.setManualOffline(true);
  queue.retryDeadLetters();
  assert.equal(queue.getStats().pending, 1);
  await syncManager.setManualOffline(false);
  const retried = await queue.flush();
  assert.equal(retried.replayed, 1);
  assert.equal(queue.getStats().total, 0);
});
