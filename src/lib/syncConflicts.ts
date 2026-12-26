import { extractErrorCode, isTransientError } from './resilience';
import type { SyncConflict, SyncConflictResolution } from '../types/erp';

const STORAGE_PREFIX = 'akt_ass_sync_conflicts_v1:';
const MAX_CONFLICTS = 200;

export interface ConflictClassification {
  isConflict: boolean;
  reasonCode: string;
  message: string;
}

/**
 * Distinguishes non-transient oversell/validation failures (which should route to syncConflicts
 * for owner/manager review) from transient network/contention errors (retry in offlineQueue)
 * and auth/permission errors (leave in dead_letter for access fixing).
 */
export function isSyncConflictError(err: unknown): ConflictClassification {
  const rawMsg =
    err instanceof Error
      ? err.message
      : typeof err === 'string'
        ? err
        : 'Unknown sync conflict';
  const msg = rawMsg.trim();
  const lower = msg.toLowerCase();
  const code = extractErrorCode(err);

  // Never misclassify permission/auth issues or transient outages as inventory conflicts
  if (code === 'permission-denied' || code === 'unauthenticated') {
    return { isConflict: false, reasonCode: code, message: msg };
  }
  if (isTransientError(err)) {
    return { isConflict: false, reasonCode: code || 'transient', message: msg };
  }

  if (lower.includes('insufficient unexpired stock') || lower.includes('expired')) {
    return { isConflict: true, reasonCode: 'EXPIRED_OR_SHORT_LOT', message: msg };
  }
  if (lower.includes('insufficient')) {
    return { isConflict: true, reasonCode: 'OVERSELL_STOCK', message: msg };
  }
  if (lower.includes('no longer exists') || lower.includes('could not be loaded')) {
    return { isConflict: true, reasonCode: 'MISSING_ENTITY', message: msg };
  }
  if (lower.includes('idempotency key conflict')) {
    return { isConflict: true, reasonCode: 'IDEMPOTENCY_CONFLICT', message: msg };
  }
  if (lower.includes('cannot exceed') || lower.includes('invalid sale') || lower.includes('invalid price') || lower.includes('invalid expiry')) {
    return { isConflict: true, reasonCode: 'VALIDATION_FAILED', message: msg };
  }
  if (lower.includes('stock integrity') || lower.includes('invalid ownership') || lower.includes('has invalid')) {
    return { isConflict: true, reasonCode: 'DATA_INTEGRITY', message: msg };
  }
  if (code === 'failed-precondition' || code === 'invalid-argument' || code === 'not-found' || code === 'already-exists') {
    return { isConflict: true, reasonCode: code.toUpperCase().replace(/-/g, '_'), message: msg };
  }

  return { isConflict: false, reasonCode: code || 'unknown', message: msg };
}

class LocalSyncConflictsStore {
  private memory = new Map<string, SyncConflict[]>();
  private listeners = new Set<() => void>();

  private storageKey(storeId: string): string {
    return `${STORAGE_PREFIX}${storeId}`;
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

  private load(storeId: string): SyncConflict[] {
    const cached = this.memory.get(storeId);
    if (cached) return cached;

    let loaded: SyncConflict[] = [];
    try {
      if (typeof localStorage !== 'undefined') {
        const raw = localStorage.getItem(this.storageKey(storeId));
        if (raw) {
          const parsed = JSON.parse(raw);
          if (Array.isArray(parsed)) {
            loaded = parsed.slice(0, MAX_CONFLICTS) as SyncConflict[];
          }
        }
      }
    } catch {
      loaded = [];
    }
    this.memory.set(storeId, loaded);
    return loaded;
  }

  private save(storeId: string, items: SyncConflict[]): void {
    const trimmed = [...items]
      .sort((a, b) => (b.createdAtMs || 0) - (a.createdAtMs || 0))
      .slice(0, MAX_CONFLICTS);

    // In the browser, a sync conflict must be durable before callers may
    // acknowledge the failed sale and allow its queue item to be removed.
    // Keep the in-memory snapshot unchanged when persistence fails so the
    // caller can retry without displaying a conflict that would vanish on restart.
    if (typeof localStorage !== 'undefined') {
      try {
        localStorage.setItem(this.storageKey(storeId), JSON.stringify(trimmed));
      } catch (error) {
        const detail = error instanceof Error ? error.message : 'Storage write failed';
        throw new Error(
          `Sync conflict could not be saved safely: ${detail}. Free device storage before retrying sync.`,
        );
      }
    }

    this.memory.set(storeId, trimmed);
    this.emit();
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getConflicts(storeId: string): SyncConflict[] {
    return [...this.load(storeId)];
  }

  getOpenConflictCount(storeId: string): number {
    return this.load(storeId).filter((c) => c.status === 'open').length;
  }

  upsertLocalConflict(conflict: SyncConflict): void {
    const storeId = conflict.ownerId;
    if (!storeId) return;
    const current = this.load(storeId);
    const idx = current.findIndex((c) => c.id === conflict.id);
    if (idx >= 0) {
      const next = [...current];
      const existing = next[idx];
      // Preserve resolved state if cloud or user already resolved this conflict
      if (existing.status === 'resolved' && conflict.status === 'open') {
        return;
      }
      next[idx] = { ...existing, ...conflict };
      this.save(storeId, next);
    } else {
      this.save(storeId, [conflict, ...current]);
    }
  }

  markLocalConflictResolved(
    storeId: string,
    conflictId: string,
    patch: {
      resolution: SyncConflictResolution;
      resolutionNote: string;
      refundAmount?: number;
      resolvedByEmail?: string;
      resolvedSaleId?: string;
      resolvedAtMs?: number;
      localOnly?: boolean;
    },
  ): void {
    const current = this.load(storeId);
    const idx = current.findIndex((c) => c.id === conflictId);
    if (idx < 0) return;
    const next = [...current];
    next[idx] = {
      ...next[idx],
      status: 'resolved',
      resolution: patch.resolution,
      resolutionNote: patch.resolutionNote,
      ...(patch.refundAmount !== undefined ? { refundAmount: patch.refundAmount } : {}),
      ...(patch.resolvedByEmail ? { resolvedByEmail: patch.resolvedByEmail } : {}),
      ...(patch.resolvedSaleId ? { resolvedSaleId: patch.resolvedSaleId } : {}),
      resolvedAtMs: patch.resolvedAtMs ?? Date.now(),
      ...(patch.localOnly !== undefined ? { localOnly: patch.localOnly } : {}),
    };
    this.save(storeId, next);
  }

  /**
   * Merges live Firestore syncConflicts with local durable entries.
   * Deduplicates by id, prefers resolved cloud state over stale open local state,
   * and preserves localOnly items that have not yet replicated to Firestore.
   */
  mergeCloudAndLocalConflicts(storeId: string, cloudConflicts: SyncConflict[]): SyncConflict[] {
    const localItems = this.load(storeId);
    const merged = new Map<string, SyncConflict>();

    for (const local of localItems) {
      merged.set(local.id, local);
    }

    for (const cloud of cloudConflicts) {
      const existingLocal = merged.get(cloud.id);
      if (!existingLocal) {
        merged.set(cloud.id, { ...cloud, localOnly: false });
        continue;
      }
      if (cloud.status === 'resolved' || existingLocal.status === 'open') {
        merged.set(cloud.id, { ...cloud, localOnly: false });
      } else {
        // Local resolved before cloud caught up; keep resolved view visible
        merged.set(cloud.id, existingLocal);
      }
    }

    return Array.from(merged.values()).sort(
      (a, b) => (b.createdAtMs || 0) - (a.createdAtMs || 0),
    );
  }

  clearStore(storeId: string): void {
    this.memory.delete(storeId);
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.removeItem(this.storageKey(storeId));
      }
    } catch {
      // ignore
    }
    this.emit();
  }

  resetMemoryForTests(): void {
    this.memory.clear();
  }
}

export const syncConflictsStore = new LocalSyncConflictsStore();
