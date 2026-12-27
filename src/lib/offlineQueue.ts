import {
  firestoreCircuitBreaker,
  isTransientError,
  retryWithBackoff,
  runtimeMonitor,
  isValidEntityId,
} from './resilience';
import { syncManager } from './syncManager';

const STORAGE_KEY = 'akt_ass_durable_offline_queue_v1';
const MAX_QUEUE_SIZE = 200;
const MAX_ATTEMPTS = 5;

export type QueuedOpStatus = 'pending' | 'replaying' | 'dead_letter';

export interface DurableQueuedOp {
  idempotencyKey: string;
  storeId: string;
  kind: string;
  label: string;
  payload: Record<string, unknown>;
  createdAtMs: number;
  attempts: number;
  nextRetryAtMs: number;
  status: QueuedOpStatus;
  lastError?: string;
}

export type QueueReplayHandler = (op: DurableQueuedOp) => Promise<void>;
export type QueueBatchReplayHandler = (ops: DurableQueuedOp[]) => Promise<void>;

export class DurableOfflineQueue {
  private items: DurableQueuedOp[] = [];
  private activeStoreId: string | null = null;
  private handlers = new Map<string, QueueReplayHandler>();
  private batchHandlers = new Map<string, QueueBatchReplayHandler>();
  private replaying = false;
  private retryTimer: number | null = null;
  private listeners = new Set<() => void>();
  private storageLoadError: Error | null = null;

  constructor() {
    this.load();
    if (typeof window !== 'undefined') {
      window.addEventListener('online', () => {
        void this.flush();
      });
    }
  }

  private load(): void {
    // In non-browser runtimes there is no durable browser queue to restore.
    if (typeof localStorage === 'undefined') return;

    let raw: string | null;
    try {
      raw = localStorage.getItem(STORAGE_KEY);
    } catch (error) {
      const detail = error instanceof Error ? error.message : 'Storage read failed';
      this.storageLoadError = new Error(
        `Offline queue could not be loaded safely: ${detail}. Do not retry checkout until device storage is available.`,
      );
      return;
    }
    if (!raw) return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      this.storageLoadError = new Error(
        'Offline queue data is unreadable. Existing queue data was preserved; do not retry checkout until it is recovered.',
      );
      return;
    }

    const isQueuedOp = (x: unknown): x is DurableQueuedOp => {
      if (!x || typeof x !== 'object' || Array.isArray(x)) return false;
      const op = x as Record<string, unknown>;
      return (
        typeof op.idempotencyKey === 'string' &&
        op.idempotencyKey.length > 0 &&
        typeof op.storeId === 'string' &&
        op.storeId.length > 0 &&
        typeof op.kind === 'string' &&
        typeof op.label === 'string' &&
        Boolean(op.payload && typeof op.payload === 'object' && !Array.isArray(op.payload)) &&
        typeof op.createdAtMs === 'number' &&
        Number.isFinite(op.createdAtMs) &&
        typeof op.attempts === 'number' &&
        Number.isFinite(op.attempts) &&
        typeof op.nextRetryAtMs === 'number' &&
        Number.isFinite(op.nextRetryAtMs) &&
        (op.status === 'pending' || op.status === 'replaying' || op.status === 'dead_letter')
      );
    };

    if (!Array.isArray(parsed) || parsed.length > MAX_QUEUE_SIZE || !parsed.every(isQueuedOp)) {
      this.storageLoadError = new Error(
        'Offline queue data failed integrity validation. Existing queue data was preserved; do not retry checkout until it is recovered.',
      );
      return;
    }
    this.items = parsed;
  }

  getStorageError(): string | null {
    return this.storageLoadError?.message ?? null;
  }

  private assertStorageLoaded(): void {
    if (this.storageLoadError) throw this.storageLoadError;
  }

  private persistOrThrow(): void {
    if (typeof localStorage === 'undefined') {
      throw new Error('Offline sale cannot be safely queued: local storage is unavailable. Reconnect before retrying checkout.');
    }
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(this.items.slice(0, MAX_QUEUE_SIZE)));
    } catch (error) {
      const detail = error instanceof Error ? error.message : 'Storage write failed';
      throw new Error(`Offline sale cannot be safely queued: ${detail}. Free device storage or reconnect before retrying checkout.`);
    }
  }

  private save(): void {
    try {
      this.persistOrThrow();
    } catch (error) {
      // A failed background status update must not crash sync. The original
      // pending record remains durable; enqueue() itself uses persistOrThrow().
      console.error('Offline queue state could not be persisted:', error);
    }
  }

  private emit(): void {
    for (const fn of this.listeners) {
      try {
        fn();
      } catch {
        // ignore listener errors
      }
    }
  }

  setActiveStore(storeId: string | null): void {
    if (storeId === null || storeId === '') {
      this.activeStoreId = null;
      return;
    }
    if (!isValidEntityId(storeId)) {
      throw new Error('Invalid active tenant storeId for offline queue.');
    }
    this.activeStoreId = storeId;
  }

  getActiveStore(): string | null {
    return this.activeStoreId;
  }

  registerHandler(kind: string, handler: QueueReplayHandler): void {
    this.handlers.set(kind, handler);
    // Wait until the authenticated workspace is bound before replaying any tenant data.
    if (this.activeStoreId && syncManager.isEffectivelyOnline()) void this.flush();
  }

  /**
   * Registers a batch replay handler for explicitly batch-safe companion operations.
   * Transactional operations (especially POS sales) must use registerHandler().
   */
  registerBatchHandler(kind: string, handler: QueueBatchReplayHandler): void {
    this.batchHandlers.set(kind, handler);
    if (this.activeStoreId && syncManager.isEffectivelyOnline()) void this.flush();
  }

  private scheduleRetry(delayMs: number): void {
    if (typeof window === 'undefined' || this.retryTimer) return;
    this.retryTimer = window.setTimeout(() => {
      this.retryTimer = null;
      void this.flush();
    }, Math.max(250, delayMs));
  }

  /**
   * Enqueues a replayable operation idempotently (duplicate idempotencyKey is ignored).
   */
  enqueue(input: {
    idempotencyKey: string;
    storeId: string;
    kind: string;
    label: string;
    payload: Record<string, unknown>;
  }): { enqueued: boolean; duplicate: boolean; size: number } {
    this.assertStorageLoaded();
    if (!isValidEntityId(input.storeId)) {
      throw new Error('Cannot enqueue offline operation without a valid tenant storeId.');
    }
    if (this.activeStoreId && input.storeId !== this.activeStoreId) {
      throw new Error('Cross-tenant offline enqueue blocked: storeId does not match active workspace.');
    }
    const exists = this.items.some((i) => i.idempotencyKey === input.idempotencyKey);
    if (exists) {
      runtimeMonitor.recordIdempotencyHit();
      return { enqueued: false, duplicate: true, size: this.items.length };
    }
    // Keep a full rollback snapshot: enqueue may evict a dead-letter item
    // to make room, but if persistence fails neither record may be lost.
    const previousItems = this.items;
    this.items = [...previousItems];
    if (this.items.length >= MAX_QUEUE_SIZE) {
      // Drop oldest dead-letter item first to keep live sales safe
      const dlIdx = this.items.findIndex((i) => i.status === 'dead_letter');
      if (dlIdx >= 0) {
        this.items.splice(dlIdx, 1);
      } else {
        this.items = previousItems;
        throw new Error('Offline queue is full (200 operations). Please reconnect to sync.');
      }
    }
    this.items.push({
      idempotencyKey: input.idempotencyKey,
      storeId: input.storeId,
      kind: input.kind,
      label: input.label.slice(0, 120),
      payload: input.payload,
      createdAtMs: Date.now(),
      attempts: 0,
      nextRetryAtMs: Date.now(),
      status: 'pending',
    });
    try {
      // Do not report a queued sale as successful until its replay record is
      // actually persisted. Roll back the in-memory insertion on storage error.
      this.persistOrThrow();
    } catch (error) {
      this.items = previousItems;
      throw error;
    }
    this.emit();
    return { enqueued: true, duplicate: false, size: this.items.length };
  }

  getAll(): DurableQueuedOp[] {
    return [...this.items];
  }

  getStats(): { pending: number; deadLetter: number; total: number } {
    let pending = 0;
    let deadLetter = 0;
    for (const item of this.items) {
      if (item.status === 'dead_letter') deadLetter += 1;
      else pending += 1;
    }
    return { pending, deadLetter, total: this.items.length };
  }

  getStoreStats(storeId: string): { pending: number; deadLetter: number; total: number } {
    const scoped = this.items.filter((item) => item.storeId === storeId);
    let pending = 0;
    let deadLetter = 0;
    for (const item of scoped) {
      if (item.status === 'dead_letter') deadLetter += 1;
      else pending += 1;
    }
    return { pending, deadLetter, total: scoped.length };
  }

  retryDeadLetters(storeId?: string): void {
    const scopeStoreId = this.activeStoreId;
    if (!scopeStoreId || (storeId && storeId !== scopeStoreId)) return;
    let changed = false;
    for (const item of this.items) {
      if (item.status === 'dead_letter' && (!scopeStoreId || item.storeId === scopeStoreId)) {
        item.status = 'pending';
        item.attempts = 0;
        item.nextRetryAtMs = Date.now();
        changed = true;
      }
    }
    if (changed) {
      this.save();
      this.emit();
      void this.flush();
    }
  }

  remove(idempotencyKey: string): void {
    const before = this.items.length;
    this.items = this.items.filter((i) => i.idempotencyKey !== idempotencyKey);
    if (this.items.length !== before) {
      this.save();
      this.emit();
    }
  }

  async flush(): Promise<{ replayed: number; failed: number; remaining: number }> {
    if (this.storageLoadError) {
      return { replayed: 0, failed: 1, remaining: this.items.length };
    }
    if (this.replaying) return { replayed: 0, failed: 0, remaining: this.items.length };
    // Never invoke a replay handler while effectively offline: completeSale()
    // intentionally re-enqueues offline work, which must not be mistaken for
    // a successful server replay and then removed from this queue.
    if (!syncManager.isEffectivelyOnline() || !this.activeStoreId) {
      return { replayed: 0, failed: 0, remaining: this.items.length };
    }
    if (!firestoreCircuitBreaker.canExecute()) {
      this.scheduleRetry(16000);
      return { replayed: 0, failed: 0, remaining: this.items.length };
    }
    this.replaying = true;
    let replayed = 0;
    let failed = 0;

    try {
      const now = Date.now();
      const snapshot = this.items.filter((item) => item.storeId === this.activeStoreId);
      const handledKeys = new Set<string>();
      const batchGroups = new Map<string, DurableQueuedOp[]>();

      // Batch only kinds explicitly registered as safe for grouped writes.
      // Grouping includes tenant identity so operations can never cross store boundaries.
      for (const item of snapshot) {
        if (item.status === 'dead_letter' || item.nextRetryAtMs > now) continue;
        if (!this.batchHandlers.has(item.kind)) continue;
        const groupKey = `${item.kind}::${item.storeId}`;
        const group = batchGroups.get(groupKey) ?? [];
        group.push(item);
        batchGroups.set(groupKey, group);
      }

      for (const group of batchGroups.values()) {
        if (!firestoreCircuitBreaker.canExecute()) break;
        const handler = this.batchHandlers.get(group[0].kind);
        if (!handler) continue;
        for (const item of group) {
          item.status = 'replaying';
          handledKeys.add(item.idempotencyKey);
        }
        this.emit();
        try {
          await retryWithBackoff(() => handler(group), {
            maxAttempts: 3,
            baseDelayMs: 200,
            maxDelayMs: 2500,
            jitter: true,
          });
          firestoreCircuitBreaker.recordSuccess();
          const completedKeys = new Set(group.map((item) => item.idempotencyKey));
          this.items = this.items.filter((item) => !completedKeys.has(item.idempotencyKey));
          replayed += group.length;
        } catch (err) {
          failed += group.length;
          for (const item of group) {
            item.attempts += 1;
            item.lastError = err instanceof Error ? err.message.slice(0, 180) : 'Replay failed';
            if (item.attempts >= MAX_ATTEMPTS || !isTransientError(err)) {
              item.status = 'dead_letter';
            } else {
              item.status = 'pending';
              item.nextRetryAtMs = Date.now() + Math.min(30000, 1000 * Math.pow(2, item.attempts));
            }
          }
          firestoreCircuitBreaker.recordFailure(err);
        }
      }

      // Keep sales and all unregistered operations on the original sequential path.
      for (const item of snapshot) {
        if (handledKeys.has(item.idempotencyKey)) continue;
        if (!this.items.some((queued) => queued.idempotencyKey === item.idempotencyKey)) continue;
        if (!firestoreCircuitBreaker.canExecute()) break;
        if (item.status === 'dead_letter') continue;
        if (item.nextRetryAtMs > now) continue;
        const handler = this.handlers.get(item.kind);
        if (!handler) continue;

        item.status = 'replaying';
        try {
          await retryWithBackoff(() => handler(item), {
            maxAttempts: 3,
            baseDelayMs: 200,
          });
          firestoreCircuitBreaker.recordSuccess();
          this.items = this.items.filter((i) => i.idempotencyKey !== item.idempotencyKey);
          replayed += 1;
        } catch (err) {
          failed += 1;
          item.attempts += 1;
          item.lastError = err instanceof Error ? err.message.slice(0, 180) : 'Replay failed';
          if (item.attempts >= MAX_ATTEMPTS || !isTransientError(err)) {
            item.status = 'dead_letter';
          } else {
            item.status = 'pending';
            item.nextRetryAtMs = Date.now() + Math.min(30000, 1000 * Math.pow(2, item.attempts));
          }
          firestoreCircuitBreaker.recordFailure(err);
          if (!firestoreCircuitBreaker.canExecute()) break;
        }
      }
      this.save();
      this.emit();
    } finally {
      this.replaying = false;
      if (syncManager.isEffectivelyOnline()) {
        if (!firestoreCircuitBreaker.canExecute()) {
          this.scheduleRetry(16000);
        } else {
          const nextDue = this.items
            .filter((item) => item.status === 'pending')
            .reduce((next, item) => Math.min(next, item.nextRetryAtMs), Number.POSITIVE_INFINITY);
          if (Number.isFinite(nextDue)) {
            this.scheduleRetry(Math.max(250, nextDue - Date.now()));
          }
        }
      }
    }
    return { replayed, failed, remaining: this.items.length };
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }
}

export const offlineQueue = new DurableOfflineQueue();
