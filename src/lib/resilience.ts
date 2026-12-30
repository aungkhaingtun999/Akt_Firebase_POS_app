/**
 * Enterprise SaaS Resilience Core
 * Provides:
 * - Deterministic idempotency keys & document IDs
 * - Retry with exponential backoff + full jitter
 * - Token-bucket rate limiting (burst protection per tenant/action)
 * - Circuit breaker with graceful degradation (closed -> open -> half-open)
 * - Runtime metrics ring buffer (p50/p95/p99 latency, retries, conflicts, errors)
 * - Strict runtime input/payload validation & safe key sanitization
 */

export interface RetryInfo {
  attempt: number;
  maxAttempts: number;
  delayMs: number;
  code: string;
}

export interface RetryOptions {
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  jitter?: boolean;
  label?: string;
  shouldRetry?: (err: unknown, attempt: number) => boolean;
  onRetry?: (info: RetryInfo) => void;
}

/**
 * Computes exponential backoff delay with optional full jitter, capped at maxDelayMs.
 */
export function computeBackoffDelayMs(
  attempt: number,
  baseDelayMs = 150,
  maxDelayMs = 3000,
  jitter = true,
): number {
  const safeAttempt = Math.max(1, Math.floor(attempt));
  const safeBase = Math.max(20, baseDelayMs);
  const safeMax = Math.max(safeBase, maxDelayMs);
  const exp = Math.min(safeMax, safeBase * Math.pow(2, safeAttempt - 1));
  if (!jitter) return Math.round(exp);
  return Math.floor(Math.random() * exp) + Math.floor(exp * 0.25);
}

/**
 * Double-tap / key-repeat throttle guard for POS actions (defaults to 400ms within 300-500ms UX window).
 */
export class DoubleTapGuard {
  private lastAcceptedAtMs = 0;

  constructor(private readonly windowMs = 400) {}

  tryAcquire(nowMs = Date.now()): boolean {
    if (this.lastAcceptedAtMs > 0 && nowMs - this.lastAcceptedAtMs < this.windowMs) {
      return false;
    }
    this.lastAcceptedAtMs = nowMs;
    return true;
  }

  remainingMs(nowMs = Date.now()): number {
    if (this.lastAcceptedAtMs === 0) return 0;
    return Math.max(0, this.windowMs - (nowMs - this.lastAcceptedAtMs));
  }

  reset(): void {
    this.lastAcceptedAtMs = 0;
  }
}

export function createDoubleTapGuard(windowMs = 400): DoubleTapGuard {
  const clamped = Math.max(300, Math.min(500, Math.round(windowMs)));
  return new DoubleTapGuard(clamped);
}

/**
 * Splits writes into safe chunks under Firestore's 500-operation writeBatch limit.
 */
export function chunkForBatch<T>(items: readonly T[], maxChunkSize = 450): T[][] {
  const size = Math.max(1, Math.min(500, Math.floor(maxChunkSize)));
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
}

/**
 * Exponential backoff with full jitter to avoid thundering-herd retries across thousands of POS clients.
 */
export async function retryWithBackoff<T>(
  fn: (attempt: number) => Promise<T>,
  options: RetryOptions = {},
): Promise<{ value: T; attempts: number }> {
  const maxAttempts = Math.max(1, Math.min(6, options.maxAttempts ?? 4));
  const baseDelayMs = Math.max(20, options.baseDelayMs ?? 150);
  const maxDelayMs = Math.max(baseDelayMs, options.maxDelayMs ?? 3000);
  const jitter = options.jitter !== false;
  const shouldRetry = options.shouldRetry ?? isTransientError;

  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const value = await fn(attempt);
      return { value, attempts: attempt };
    } catch (err) {
      lastErr = err;
      const canRetry = attempt < maxAttempts && shouldRetry(err, attempt);
      if (!canRetry) {
        throw err;
      }
      const code = extractErrorCode(err);
      runtimeMonitor.recordRetry(code === 'aborted');
      const delay = computeBackoffDelayMs(attempt, baseDelayMs, maxDelayMs, jitter);
      options.onRetry?.({ attempt, maxAttempts, delayMs: delay, code });
      await sleep(delay);
    }
  }
  throw lastErr;
}

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfterMs: number;
}

export type CircuitState = 'closed' | 'open' | 'half-open';

export interface MonitorEvent {
  ts: number;
  op: string;
  durationMs: number;
  ok: boolean;
  code?: string;
  retries?: number;
  conflict?: boolean;
  message?: string;
}

export interface MonitorSnapshot {
  totalOps: number;
  succeeded: number;
  failed: number;
  retries: number;
  conflicts: number;
  rateLimited: number;
  idempotencyHits: number;
  circuitTrips: number;
  circuitState: CircuitState;
  errorRatePct: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  recentErrors: { ts: number; op: string; message: string }[];
  recentEvents: MonitorEvent[];
}

const VALID_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;

export function isValidEntityId(id: unknown): id is string {
  return typeof id === 'string' && VALID_ID_RE.test(id);
}

let activeTenantScopeId: string | null = null;

/**
 * Binds the currently authenticated tenant workspace ID for runtime cross-tenant isolation checks.
 * Call with null on sign-out to clear the bound context.
 */
export function setActiveTenantScope(storeId: string | null): void {
  if (storeId === null || storeId === '') {
    activeTenantScopeId = null;
    return;
  }
  if (!isValidEntityId(storeId)) {
    throw new Error('Invalid tenant store scope.');
  }
  activeTenantScopeId = storeId;
}

export function getActiveTenantScope(): string | null {
  return activeTenantScopeId;
}

export function assertTenantScope(storeId: unknown): string {
  if (!isValidEntityId(storeId)) {
    throw new Error('Invalid or missing tenant store scope.');
  }
  if (activeTenantScopeId && storeId !== activeTenantScopeId) {
    throw new Error('Cross-tenant access blocked: requested store does not match the active workspace.');
  }
  return storeId;
}

export function filterSameTenantDocs<T extends { ownerId?: unknown }>(
  storeId: string,
  docs: readonly T[],
): T[] {
  return docs.filter((item) => item && item.ownerId === storeId);
}

export function stripDangerousKeys<T extends Record<string, unknown>>(obj: T): T {
  const forbidden = new Set(['__proto__', 'constructor', 'prototype']);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (forbidden.has(k)) continue;
    out[k] = v;
  }
  return out as T;
}

export function clampFiniteNumber(
  value: unknown,
  min: number,
  max: number,
  fallback = 0,
): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

export function sanitizeText(value: unknown, maxLen: number): string {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, maxLen);
}

/**
 * Generates a collision-resistant idempotency key usable as a deterministic Firestore doc ID.
 */
export function generateIdempotencyKey(prefix = 'op'): string {
  const safePrefix = prefix.replace(/[^a-zA-Z0-9]/g, '').slice(0, 12) || 'op';
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${safePrefix}_${crypto.randomUUID().replace(/-/g, '')}`.slice(0, 96);
  }
  const rand = Math.random().toString(36).slice(2, 12);
  return `${safePrefix}_${Date.now().toString(36)}_${rand}`.slice(0, 96);
}

/**
 * Derives a safe Firestore document ID (alphanumeric, _ and -) from any idempotency key.
 */
export function toSafeDocId(key: string, prefix = 'id'): string {
  const cleaned = key.trim().replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 110);
  return cleaned.length >= 4 ? cleaned : `${prefix}_${Date.now().toString(36)}`;
}

export function extractErrorCode(err: unknown): string {
  if (err && typeof err === 'object' && 'code' in err) {
    return String((err as { code?: unknown }).code || '').toLowerCase();
  }
  const msg = err instanceof Error ? err.message : String(err ?? '');
  if (/aborted|contention|version conflict/i.test(msg)) return 'aborted';
  if (/unavailable|network|offline|timeout/i.test(msg)) return 'unavailable';
  if (/resource-exhausted|quota|429|too many/i.test(msg)) return 'resource-exhausted';
  if (/deadline-exceeded/i.test(msg)) return 'deadline-exceeded';
  if (/permission-denied|unauthorized/i.test(msg)) return 'permission-denied';
  return 'unknown';
}

export function isTransientError(err: unknown): boolean {
  const code = extractErrorCode(err);
  return (
    code === 'aborted' ||
    code === 'unavailable' ||
    code === 'deadline-exceeded' ||
    code === 'resource-exhausted' ||
    code === 'internal'
  );
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}


/**
 * Client-side token-bucket rate limiter protecting Firestore quota and LAN hosts from accidental bursts.
 */
export class TokenBucketLimiter {
  private buckets = new Map<string, { tokens: number; updatedAt: number }>();

  constructor(
    private readonly capacity: number,
    private readonly refillPerSec: number,
    private readonly maxBuckets = 500,
  ) {}

  consume(key: string, cost = 1): RateLimitResult {
    const now = Date.now();
    let bucket = this.buckets.get(key);
    if (!bucket) {
      if (this.buckets.size >= this.maxBuckets) {
        // Evict stale idle entry (Map iterates oldest-inserted first; delete+reinsert refreshes)
        const oldestKey = this.buckets.keys().next().value;
        if (oldestKey !== undefined) {
          this.buckets.delete(oldestKey);
        }
      }
      bucket = { tokens: this.capacity, updatedAt: now };
      this.buckets.set(key, bucket);
    } else {
      const elapsedSec = Math.max(0, (now - bucket.updatedAt) / 1000);
      bucket.tokens = Math.min(this.capacity, bucket.tokens + elapsedSec * this.refillPerSec);
      bucket.updatedAt = now;
      // Refresh insertion order for lightweight LRU eviction
      this.buckets.delete(key);
      this.buckets.set(key, bucket);
    }

    if (bucket.tokens >= cost) {
      bucket.tokens -= cost;
      return { allowed: true, remaining: Math.floor(bucket.tokens), retryAfterMs: 0 };
    }

    const deficit = cost - bucket.tokens;
    const retryAfterMs = Math.ceil((deficit / this.refillPerSec) * 1000);
    runtimeMonitor.recordRateLimit();
    return { allowed: false, remaining: 0, retryAfterMs };
  }

  reset(key?: string): void {
    if (key) {
      this.buckets.delete(key);
    } else {
      this.buckets.clear();
    }
  }
}

/**
 * Circuit Breaker to shed load gracefully during backend outages / Firestore quota exhaustion.
 */
export class CircuitBreaker {
  private state: CircuitState = 'closed';
  private consecutiveFailures = 0;
  private openedAtMs = 0;
  private halfOpenProbeInFlight = false;

  constructor(
    private readonly failureThreshold = 5,
    private readonly resetTimeoutMs = 15000,
  ) {}

  getState(): CircuitState {
    if (this.state === 'open' && Date.now() - this.openedAtMs >= this.resetTimeoutMs) {
      this.state = 'half-open';
      this.halfOpenProbeInFlight = false;
    }
    return this.state;
  }

  canExecute(): boolean {
    const s = this.getState();
    if (s === 'closed') return true;
    if (s === 'half-open' && !this.halfOpenProbeInFlight) {
      // Allow a single recovery probe to prevent thundering-herd retries
      this.halfOpenProbeInFlight = true;
      return true;
    }
    return false;
  }

  recordSuccess(): void {
    this.consecutiveFailures = 0;
    this.state = 'closed';
    this.openedAtMs = 0;
    this.halfOpenProbeInFlight = false;
  }

  recordFailure(err?: unknown): void {
    // Only transient backend errors should trip the circuit breaker (not validation/permission errors)
    if (err !== undefined && !isTransientError(err)) {
      if (this.state === 'half-open') {
        this.halfOpenProbeInFlight = false;
      }
      return;
    }
    this.consecutiveFailures += 1;
    if (this.state === 'half-open' || this.consecutiveFailures >= this.failureThreshold) {
      if (this.state !== 'open') {
        runtimeMonitor.recordCircuitTrip();
      }
      this.state = 'open';
      this.openedAtMs = Date.now();
      this.halfOpenProbeInFlight = false;
    }
  }

  reset(): void {
    this.state = 'closed';
    this.consecutiveFailures = 0;
    this.openedAtMs = 0;
    this.halfOpenProbeInFlight = false;
  }
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[idx] * 10) / 10;
}

/**
 * Lightweight bounded in-memory telemetry buffer surfaced exclusively in SaaS Admin monitoring.
 */
class RuntimeMonitor {
  private events: MonitorEvent[] = [];
  private recentErrors: { ts: number; op: string; message: string }[] = [];
  private maxEvents = 300;
  private totalOps = 0;
  private succeeded = 0;
  private failed = 0;
  private retries = 0;
  private conflicts = 0;
  private rateLimited = 0;
  private idempotencyHits = 0;
  private circuitTrips = 0;
  private listeners = new Set<() => void>();
  private circuitStateProvider: () => CircuitState = () => 'closed';

  attachCircuit(cb: CircuitBreaker): void {
    this.circuitStateProvider = () => cb.getState();
  }

  recordOp(ev: Omit<MonitorEvent, 'ts'>): void {
    const full: MonitorEvent = { ...ev, ts: Date.now() };
    this.totalOps += 1;
    if (ev.ok) {
      this.succeeded += 1;
    } else {
      this.failed += 1;
      if (ev.message) {
        this.recentErrors.unshift({
          ts: full.ts,
          op: ev.op,
          message: ev.message.slice(0, 180),
        });
        if (this.recentErrors.length > 30) this.recentErrors.length = 30;
      }
    }
    this.events.unshift(full);
    if (this.events.length > this.maxEvents) this.events.length = this.maxEvents;
    this.notify();
  }

  recordRetry(isConflict = false): void {
    this.retries += 1;
    if (isConflict) this.conflicts += 1;
    this.notify();
  }

  recordRateLimit(): void {
    this.rateLimited += 1;
    this.notify();
  }

  recordIdempotencyHit(): void {
    this.idempotencyHits += 1;
    this.notify();
  }

  recordCircuitTrip(): void {
    this.circuitTrips += 1;
    this.notify();
  }

  getSnapshot(): MonitorSnapshot {
    const durations = this.events.map((e) => e.durationMs).sort((a, b) => a - b);
    return {
      totalOps: this.totalOps,
      succeeded: this.succeeded,
      failed: this.failed,
      retries: this.retries,
      conflicts: this.conflicts,
      rateLimited: this.rateLimited,
      idempotencyHits: this.idempotencyHits,
      circuitTrips: this.circuitTrips,
      circuitState: this.circuitStateProvider(),
      errorRatePct:
        this.totalOps > 0 ? Math.round((this.failed / this.totalOps) * 1000) / 10 : 0,
      p50Ms: percentile(durations, 50),
      p95Ms: percentile(durations, 95),
      p99Ms: percentile(durations, 99),
      recentErrors: [...this.recentErrors],
      recentEvents: this.events.slice(0, 30),
    };
  }

  reset(): void {
    this.events = [];
    this.recentErrors = [];
    this.totalOps = 0;
    this.succeeded = 0;
    this.failed = 0;
    this.retries = 0;
    this.conflicts = 0;
    this.rateLimited = 0;
    this.idempotencyHits = 0;
    this.circuitTrips = 0;
    this.notify();
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  private notify(): void {
    for (const fn of this.listeners) {
      try {
        fn();
      } catch {
        // ignore subscriber errors
      }
    }
  }
}

export const runtimeMonitor = new RuntimeMonitor();
export const firestoreCircuitBreaker = new CircuitBreaker(5, 15000);
runtimeMonitor.attachCircuit(firestoreCircuitBreaker);

// Per-tenant burst limits: 18 checkouts/bucket (refill 6/s), 40 writes/bucket (refill 15/s)
export const checkoutRateLimiter = new TokenBucketLimiter(18, 6);
export const writeRateLimiter = new TokenBucketLimiter(40, 15);

/**
 * Validates a POS sale request strictly before touching Firestore.
 */
export function validateSaleRequest(input: {
  storeId: string;
  warehouseId: string;
  items: { productId: string; qty: number; unitPrice: number; discount: number }[];
  orderDiscount: number;
  taxRate: number;
}): void {
  assertTenantScope(input.storeId);
  if (!isValidEntityId(input.warehouseId)) {
    throw new Error('Invalid warehouse selected.');
  }
  if (!Array.isArray(input.items) || input.items.length === 0) {
    throw new Error('Cannot complete a sale with an empty cart.');
  }
  if (input.items.length > 50) {
    throw new Error('A single invoice supports up to 50 line items.');
  }
  for (const item of input.items) {
    if (!isValidEntityId(item.productId)) {
      throw new Error('Cart contains an invalid product identifier.');
    }
    if (!Number.isFinite(item.qty) || item.qty < 1 || item.qty > 1000000) {
      throw new Error('Line item quantity must be between 1 and 1,000,000.');
    }
    if (!Number.isFinite(item.unitPrice) || item.unitPrice < 0 || item.unitPrice > 1000000000) {
      throw new Error('Line item unit price is out of valid range.');
    }
    if (!Number.isFinite(item.discount) || item.discount < 0) {
      throw new Error('Line item discount cannot be negative.');
    }
  }
  if (!Number.isFinite(input.orderDiscount) || input.orderDiscount < 0) {
    throw new Error('Order discount cannot be negative.');
  }
  if (!Number.isFinite(input.taxRate) || input.taxRate < 0 || input.taxRate > 50) {
    throw new Error('Tax rate must be between 0% and 50%.');
  }
}

export function validateProductPayload(input: {
  name: string;
  sku: string;
  retailPrice: number;
  wholesalePrice: number;
  lastCost: number;
  stock: number;
}): void {
  if (!sanitizeText(input.name, 140)) {
    throw new Error('Product name is required.');
  }
  if (!sanitizeText(input.sku, 64)) {
    throw new Error('Product SKU is required.');
  }
  if (!Number.isFinite(input.retailPrice) || input.retailPrice < 0 || input.retailPrice > 1000000000) {
    throw new Error('Retail price must be a non-negative valid number.');
  }
  if (!Number.isFinite(input.wholesalePrice) || input.wholesalePrice < 0 || input.wholesalePrice > 1000000000) {
    throw new Error('Wholesale price must be a non-negative valid number.');
  }
  if (!Number.isFinite(input.lastCost) || input.lastCost < 0 || input.lastCost > 1000000000) {
    throw new Error('Cost price must be a non-negative valid number.');
  }
  if (!Number.isFinite(input.stock) || input.stock < 0 || input.stock > 100000000) {
    throw new Error('Stock quantity must be a non-negative valid number.');
  }
}
