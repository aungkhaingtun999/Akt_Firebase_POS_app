const RATE_LIMIT_PREFIX = 'akt_ass_sec_rl_v1:';
const BASE_LOCK_MS = 60_000;
const MAX_LOCK_MS = 15 * 60_000;
const FREE_ATTEMPTS = 4;

export interface RateLimitState {
  failedAttempts: number;
  lockUntilMs: number;
  lastAttemptAtMs: number;
}

const memoryFallback = new Map<string, RateLimitState>();

function buildKey(scope: string): string {
  return `${RATE_LIMIT_PREFIX}${scope}`;
}

function safeRead(key: string): RateLimitState {
  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem(key);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<RateLimitState>;
        return {
          failedAttempts: typeof parsed.failedAttempts === 'number' && parsed.failedAttempts >= 0 ? parsed.failedAttempts : 0,
          lockUntilMs: typeof parsed.lockUntilMs === 'number' && parsed.lockUntilMs >= 0 ? parsed.lockUntilMs : 0,
          lastAttemptAtMs: typeof parsed.lastAttemptAtMs === 'number' && parsed.lastAttemptAtMs >= 0 ? parsed.lastAttemptAtMs : 0,
        };
      }
    }
  } catch {
    // ignore storage errors and fall back to memory map
  }
  return memoryFallback.get(key) ?? { failedAttempts: 0, lockUntilMs: 0, lastAttemptAtMs: 0 };
}

function safeWrite(key: string, state: RateLimitState): void {
  memoryFallback.set(key, state);
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(key, JSON.stringify(state));
    }
  } catch {
    // ignore storage errors
  }
}

function safeClear(key: string): void {
  memoryFallback.delete(key);
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(key);
    }
  } catch {
    // ignore storage errors
  }
}

/**
 * Progressive exponential lockout duration:
 * - Attempts 1..4: no lockout
 * - Attempt 5: 60s
 * - Attempt 6: 120s
 * - Attempt 7: 240s
 * - Attempt 8: 480s
 * - Attempt 9+: 900s (15 min cap)
 */
export function computeProgressiveLockMs(failedAttempts: number, nowMs = Date.now()): number {
  if (failedAttempts <= FREE_ATTEMPTS) return 0;
  const exponent = Math.min(4, failedAttempts - (FREE_ATTEMPTS + 1));
  const duration = Math.min(MAX_LOCK_MS, BASE_LOCK_MS * 2 ** exponent);
  return nowMs + duration;
}

export function getRateLimitStatus(scope: string, nowMs = Date.now()): {
  locked: boolean;
  remainingSeconds: number;
  failedAttempts: number;
  lockUntilMs: number;
} {
  const state = safeRead(buildKey(scope));
  const remainingMs = Math.max(0, state.lockUntilMs - nowMs);
  return {
    locked: remainingMs > 0,
    remainingSeconds: Math.ceil(remainingMs / 1000),
    failedAttempts: state.failedAttempts,
    lockUntilMs: state.lockUntilMs,
  };
}

export function recordScopedFailure(scope: string, nowMs = Date.now()): RateLimitState {
  const key = buildKey(scope);
  const current = safeRead(key);
  // Reset counter only if previous lockout expired more than 30 minutes ago
  const decayedBase =
    current.lastAttemptAtMs > 0 && nowMs - current.lastAttemptAtMs > 30 * 60_000 && current.lockUntilMs <= nowMs
      ? 0
      : current.failedAttempts;
  const nextAttempts = Math.min(100, decayedBase + 1);
  const computedLockUntil = computeProgressiveLockMs(nextAttempts, nowMs);
  const nextState: RateLimitState = {
    failedAttempts: nextAttempts,
    lockUntilMs: Math.max(current.lockUntilMs > nowMs ? current.lockUntilMs : 0, computedLockUntil),
    lastAttemptAtMs: nowMs,
  };
  safeWrite(key, nextState);
  return nextState;
}

export function clearScopedFailures(scope: string): void {
  safeClear(buildKey(scope));
}

export function buildPinRateLimitScope(storeId: string, subjectId: string): string {
  return `pin:${storeId.trim()}:${subjectId.trim()}`;
}
