import {
  computeBackoffDelayMs,
  firestoreCircuitBreaker,
  isTransientError,
  retryWithBackoff,
  runtimeMonitor,
} from './resilience';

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

export interface OfflineQueueStats {
  pending: number;
  replaying: number;
  deadLetter: number;
  total: number;
}

class DurableOfflineQueue {
  private items: DurableQueuedOp[] = [];
  private activeStoreId: string | null = null;
  private handlers = new Map<string, QueueReplayHandler>();
  private batchHandlers = new Map<string, QueueBatchReplayHandler>();
  private replaying = false;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private listeners = new Set<() => void>();
  private canFlushGuard: (() => boolean) | null = null;

  setCanFlushGuard(fn: (() => boolean) | null): void {
    this.canFlushGuard = fn;
  }

  setActiveStore(storeId: string | null): void {
    this.activeStoreId = storeId && storeId.trim() ? storeId.trim() : null;
  }

  getActiveStore(): string | null {
    return this.activeStoreId;
  }

  constructor() {
    this.load();
    if (typeof window !== 'undefined') {
      window.addEventListener('online', () => {
        void this.flush();
      });
    }
    this.scheduleNextRetry();
  }

  private load(): void {
    try {
      const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(STORAGE_KEY) : null;
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        this.items = parsed.slice(0, MAX_QUEUE_SIZE).filter(
          (x): x is DurableQueuedOp =>
            Boolean(x && typeof x.idempotencyKey === 'string' && typeof x.kind === 'string'),
        );
      }
    } catch {
      this.items = [];
    }
  }

  private save(): void {
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(this.items.slice(0, MAX_QUEUE_SIZE)));
      }
    } catch {
      // ignore storage quota errors gracefully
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

  private clearRetryTimer(): void {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  private scheduleNextRetry(): void {
    this.clearRetryTimer();
    if (typeof window === 'undefined') return;
    const pending = this.items.filter((i) => i.status === 'pending');
    if (pending.length === 0) return;
    const soonest = pending.reduce((min, i) => Math.min(min, i.nextRetryAtMs), Infinity);
    const delay = Math.max(500, Math.min(30000, soonest - Date.now()));
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (typeof navigator === 'undefined' || navigator.onLine) {
        void this.flush();
      } else {
        this.scheduleNextRetry();
      }
    }, delay);
  }

  registerHandler(kind: string, handler: QueueReplayHandler): void {
    this.handlers.set(kind, handler);
  }

  /**
   * Registers a batch replay handler for non-transactional companion operations
   * so multiple queued entries commit together via Firestore writeBatch.
   */
  registerBatchHandler(kind: string, handler: QueueBatchReplayHandler): void {
    this.batchHandlers.set(kind, handler);
  }

  isFlushing(): boolean {
    return this.replaying;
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
    if (!input.storeId || !/^[a-zA-Z0-9_-]{1,128}$/.test(input.storeId)) {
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
    if (this.items.length >= MAX_QUEUE_SIZE) {
      // Drop oldest dead-letter item first to keep live sales safe
      const dlIdx = this.items.findIndex((i) => i.status === 'dead_letter');
      if (dlIdx >= 0) {
        this.items.splice(dlIdx, 1);
      } else {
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
    this.save();
    this.emit();
    this.scheduleNextRetry();
    return { enqueued: true, duplicate: false, size: this.items.length };
  }

  getAll(): DurableQueuedOp[] {
    return [...this.items];
  }

  getStats(): OfflineQueueStats {
    return this.computeStats(this.items);
  }

  getStoreStats(storeId: string): OfflineQueueStats {
    return this.computeStats(this.items.filter((i) => i.storeId === storeId));
  }

  getDeadLetters(storeId?: string): DurableQueuedOp[] {
    const scope = storeId ?? this.activeStoreId ?? undefined;
    return this.items.filter(
      (i) => i.status === 'dead_letter' && (!scope || i.storeId === scope),
    );
  }

  private computeStats(list: DurableQueuedOp[]): OfflineQueueStats {
    let pending = 0;
    let replaying = 0;
    let deadLetter = 0;
    for (const item of list) {
      if (item.status === 'dead_letter') deadLetter += 1;
      else if (item.status === 'replaying') replaying += 1;
      else pending += 1;
    }
    return { pending, replaying, deadLetter, total: list.length };
  }

  retryDeadLetters(storeId?: string): void {
    const scopeStoreId = storeId ?? this.activeStoreId ?? undefined;
    let changed = false;
    for (const item of this.items) {
      if (item.status === 'dead_letter' && (!scopeStoreId || item.storeId === scopeStoreId)) {
        item.status = 'pending';
        item.attempts = 0;
        item.nextRetryAtMs = Date.now();
        item.lastError = undefined;
        changed = true;
      }
    }
    if (changed) {
      this.save();
      this.emit();
      void this.flush({ force: true, storeId: scopeStoreId });
    }
  }

  remove(idempotencyKey: string): void {
    const before = this.items.length;
    this.items = this.items.filter((i) => i.idempotencyKey !== idempotencyKey);
    if (this.items.length !== before) {
      this.save();
      this.emit();
      this.scheduleNextRetry();
    }
  }

  private markItemFailed(item: DurableQueuedOp, err: unknown): void {
    item.attempts += 1;
    item.lastError = err instanceof Error ? err.message.slice(0, 180) : 'Replay failed';
    if (item.attempts >= MAX_ATTEMPTS || !isTransientError(err)) {
      item.status = 'dead_letter';
    } else {
      item.status = 'pending';
      item.nextRetryAtMs = Date.now() + computeBackoffDelayMs(item.attempts, 1000, 30000, true);
    }
  }

  async flush(opts?: {
    force?: boolean;
    retryDeadLetters?: boolean;
    storeId?: string;
  }): Promise<{ replayed: number; failed: number; remaining: number; lastError?: string }> {
    if (this.replaying) return { replayed: 0, failed: 0, remaining: this.items.length };
    if (this.canFlushGuard && !this.canFlushGuard()) {
      this.scheduleNextRetry();
      return { replayed: 0, failed: 0, remaining: this.items.length };
    }
    if (!opts?.force && !firestoreCircuitBreaker.canExecute()) {
      this.scheduleNextRetry();
      return { replayed: 0, failed: 0, remaining: this.items.length };
    }
    this.clearRetryTimer();
    this.replaying = true;
    let replayed = 0;
    let failed = 0;
    let lastError: string | undefined;

    try {
      const scopeStoreId = opts?.storeId ?? this.activeStoreId ?? undefined;
      if (opts?.retryDeadLetters) {
        let revived = false;
        for (const item of this.items) {
          if (item.status === 'dead_letter' && (!scopeStoreId || item.storeId === scopeStoreId)) {
            item.status = 'pending';
            item.attempts = 0;
            item.nextRetryAtMs = Date.now();
            item.lastError = undefined;
            revived = true;
          }
        }
        if (revived) {
          this.save();
          this.emit();
        }
      }

      const now = Date.now();
      const due = this.items.filter(
        (item) =>
          item.status !== 'dead_letter' &&
          (!scopeStoreId || item.storeId === scopeStoreId) &&
          (opts?.force || item.nextRetryAtMs <= now),
      );
      if (due.length === 0) {
        return { replayed: 0, failed: 0, remaining: this.items.length };
      }

      // 1. Flush batchable kinds together in one writeBatch per kind+storeId
      const handledKeys = new Set<string>();
      const batchGroups = new Map<string, DurableQueuedOp[]>();
      for (const item of due) {
        if (!this.batchHandlers.has(item.kind)) continue;
        const gk = `${item.kind}::${item.storeId}`;
        const list = batchGroups.get(gk) ?? [];
        list.push(item);
        batchGroups.set(gk, list);
      }
      for (const group of batchGroups.values()) {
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
          const doneKeys = new Set(group.map((g) => g.idempotencyKey));
          this.items = this.items.filter((i) => !doneKeys.has(i.idempotencyKey));
          replayed += group.length;
        } catch (err) {
          failed += group.length;
          lastError = err instanceof Error ? err.message.slice(0, 180) : 'Replay failed';
          for (const item of group) {
            this.markItemFailed(item, err);
          }
          firestoreCircuitBreaker.recordFailure(err);
          if (!opts?.force && !firestoreCircuitBreaker.canExecute()) break;
        }
      }

      // 2. Flush transactional / per-item kinds sequentially preserving FIFO order
      for (const item of due) {
        if (handledKeys.has(item.idempotencyKey)) continue;
        if (!this.items.some((i) => i.idempotencyKey === item.idempotencyKey)) continue;
        const handler = this.handlers.get(item.kind);
        if (!handler) continue;

        item.status = 'replaying';
        this.emit();
        try {
          await retryWithBackoff(() => handler(item), {
            maxAttempts: 3,
            baseDelayMs: 200,
            maxDelayMs: 2500,
            jitter: true,
          });
          firestoreCircuitBreaker.recordSuccess();
          this.items = this.items.filter((i) => i.idempotencyKey !== item.idempotencyKey);
          replayed += 1;
        } catch (err) {
          failed += 1;
          lastError = err instanceof Error ? err.message.slice(0, 180) : 'Replay failed';
          this.markItemFailed(item, err);
          firestoreCircuitBreaker.recordFailure(err);
          if (!opts?.force && !firestoreCircuitBreaker.canExecute()) break;
        }
      }
      this.save();
      this.emit();
    } finally {
      this.replaying = false;
      this.scheduleNextRetry();
    }
    return { replayed, failed, remaining: this.items.length, lastError };
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }
}

export const offlineQueue = new DurableOfflineQueue();

