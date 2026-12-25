import test from 'node:test';
import assert from 'node:assert/strict';
import {
  chunkForBatch,
  computeBackoffDelayMs,
  createDoubleTapGuard,
  generateIdempotencyKey,
  retryWithBackoff,
  type RetryInfo,
} from '../src/lib/resilience.ts';
import { offlineQueue } from '../src/lib/offlineQueue.ts';

test('DoubleTapGuard blocks rapid taps within 300-500ms window and allows after expiry', () => {
  const guardLow = createDoubleTapGuard(50); // clamped to 300ms
  assert.equal(guardLow.tryAcquire(1000), true);
  assert.equal(guardLow.tryAcquire(1299), false);
  assert.equal(guardLow.remainingMs(1200), 100);
  assert.equal(guardLow.tryAcquire(1300), true);

  const guardHigh = createDoubleTapGuard(2000); // clamped to 500ms
  assert.equal(guardHigh.tryAcquire(5000), true);
  assert.equal(guardHigh.tryAcquire(5499), false);
  assert.equal(guardHigh.tryAcquire(5500), true);

  const guard400 = createDoubleTapGuard(400);
  assert.equal(guard400.tryAcquire(100), true);
  assert.equal(guard400.tryAcquire(499), false);
  guard400.reset();
  assert.equal(guard400.tryAcquire(499), true);
});

test('computeBackoffDelayMs enforces exponential growth, jitter bounds, and max cap', () => {
  assert.equal(computeBackoffDelayMs(1, 100, 1000, false), 100);
  assert.equal(computeBackoffDelayMs(2, 100, 1000, false), 200);
  assert.equal(computeBackoffDelayMs(3, 100, 1000, false), 400);
  assert.equal(computeBackoffDelayMs(10, 100, 1000, false), 1000);

  for (let i = 0; i < 40; i += 1) {
    const d = computeBackoffDelayMs(3, 100, 1000, true);
    // exp = 400 => range [floor(400*0.25)=100, 400+100-1=499]
    assert.ok(d >= 100 && d < 500, `Expected jittered delay in [100, 500), got ${d}`);
  }
});

test('retryWithBackoff emits onRetry metadata and stops after maxAttempts', async () => {
  const retryEvents: RetryInfo[] = [];
  let calls = 0;

  const { value, attempts } = await retryWithBackoff(
    async () => {
      calls += 1;
      if (calls < 3) {
        const err = new Error('temporary conflict') as Error & { code: string };
        err.code = 'aborted';
        throw err;
      }
      return 'ok';
    },
    {
      maxAttempts: 4,
      baseDelayMs: 20,
      maxDelayMs: 60,
      jitter: false,
      onRetry: (info) => retryEvents.push(info),
    },
  );

  assert.equal(value, 'ok');
  assert.equal(attempts, 3);
  assert.equal(retryEvents.length, 2);
  assert.equal(retryEvents[0].attempt, 1);
  assert.equal(retryEvents[0].maxAttempts, 4);
  assert.equal(retryEvents[0].code, 'aborted');
  assert.equal(retryEvents[1].attempt, 2);
});

test('chunkForBatch safely splits writes under Firestore 500-op ceiling', () => {
  const items = Array.from({ length: 1000 }, (_, i) => i);
  const chunks = chunkForBatch(items, 450);
  assert.deepEqual(
    chunks.map((c) => c.length),
    [450, 450, 100],
  );
  const clamped = chunkForBatch(items, 999);
  assert.deepEqual(
    clamped.map((c) => c.length),
    [500, 500],
  );
});

test('offlineQueue deduplicates UUID keys, flushes batchable ops together, and handles dead-letter retry', async () => {
  const storeId = 'store_cg_test';
  const k1 = generateIdempotencyKey('cg_bat');
  const k2 = generateIdempotencyKey('cg_bat');
  const kFail = generateIdempotencyKey('cg_fail');

  // Ensure clean keys
  for (const k of [k1, k2, kFail]) offlineQueue.remove(k);

  const first = offlineQueue.enqueue({
    idempotencyKey: k1,
    storeId,
    kind: 'test_batch_kind',
    label: 'Batch 1',
    payload: { n: 1 },
  });
  const dup = offlineQueue.enqueue({
    idempotencyKey: k1,
    storeId,
    kind: 'test_batch_kind',
    label: 'Batch 1 dup',
    payload: { n: 1 },
  });
  offlineQueue.enqueue({
    idempotencyKey: k2,
    storeId,
    kind: 'test_batch_kind',
    label: 'Batch 2',
    payload: { n: 2 },
  });

  assert.equal(first.enqueued, true);
  assert.equal(dup.enqueued, false);
  assert.equal(dup.duplicate, true);
  assert.equal(offlineQueue.getStoreStats(storeId).pending, 2);

  const batchCalls: string[][] = [];
  offlineQueue.registerBatchHandler('test_batch_kind', async (ops) => {
    batchCalls.push(ops.map((o) => o.idempotencyKey));
  });

  const flushed = await offlineQueue.flush({ force: true });
  assert.equal(flushed.replayed, 2);
  assert.equal(batchCalls.length, 1);
  assert.equal(batchCalls[0].length, 2);
  assert.equal(offlineQueue.getStoreStats(storeId).total, 0);

  // Dead-letter & retry flow for non-transient failure
  let shouldPass = false;
  offlineQueue.registerHandler('test_fail_kind', async () => {
    if (!shouldPass) {
      const err = new Error('permission-denied') as Error & { code: string };
      err.code = 'permission-denied';
      throw err;
    }
  });
  offlineQueue.enqueue({
    idempotencyKey: kFail,
    storeId,
    kind: 'test_fail_kind',
    label: 'Fail once',
    payload: {},
  });

  await offlineQueue.flush({ force: true });
  assert.equal(offlineQueue.getStoreStats(storeId).deadLetter, 1);

  shouldPass = true;
  offlineQueue.retryDeadLetters(storeId);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(offlineQueue.getStoreStats(storeId).total, 0);
});
