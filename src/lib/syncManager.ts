import type { EffectiveRole, StoreInvite, StoreMember, StoreSettings, TenantLicense } from '../types/erp';

export type SyncStatus = 'synced' | 'syncing' | 'offline' | 'pending' | 'error' | 'unauthorized';

export interface SyncQueueItem {
  id: string;
  label: string;
  createdAt: number;
  status: 'pending' | 'synced' | 'failed';
  error?: string;
}

export interface SyncState {
  browserOnline: boolean;
  manualOffline: boolean;
  syncAuthorized: boolean;
  syncAuthReason: string | null;
  isEffectivelyOnline: boolean;
  syncStatus: SyncStatus;
  persistenceReady: boolean;
  pendingCollections: string[];
  fromCacheCollections: string[];
  pendingCount: number;
  recentOps: SyncQueueItem[];
  lastSyncedAt: number | null;
  lastError: string | null;
  isManualSyncing: boolean;
}

const MANUAL_OFFLINE_KEY = 'nexora_manual_offline';
const LAST_SYNCED_KEY = 'nexora_last_synced_at';
const SYNC_LOG_KEY = 'nexora_sync_log_v1';
const WORKSPACE_CACHE_KEY = 'nexora_workspace_cache_v1';
const MAX_RECENT_OPS = 25;

type Listener = (state: SyncState) => void;

function readStorageBool(key: string): boolean {
  try {
    return localStorage.getItem(key) === '1';
  } catch {
    return false;
  }
}

function readStorageNumber(key: string): number | null {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

function readRecentOps(): SyncQueueItem[] {
  try {
    const raw = localStorage.getItem(SYNC_LOG_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.slice(0, MAX_RECENT_OPS).map((item) => ({
      id: String(item.id ?? ''),
      label: String(item.label ?? 'Update'),
      createdAt: Number(item.createdAt ?? Date.now()),
      status: item.status === 'failed' ? 'failed' : item.status === 'pending' ? 'pending' : 'synced',
      error: typeof item.error === 'string' ? item.error : undefined,
    }));
  } catch {
    return [];
  }
}

function saveRecentOps(ops: SyncQueueItem[]) {
  try {
    localStorage.setItem(SYNC_LOG_KEY, JSON.stringify(ops.slice(0, MAX_RECENT_OPS)));
  } catch {
    // ignore storage quota errors
  }
}

class SyncManager {
  private browserOnline = typeof navigator !== 'undefined' ? navigator.onLine : true;
  private manualOffline = readStorageBool(MANUAL_OFFLINE_KEY);
  private syncAuthorized = true;
  private syncAuthReason: string | null = null;
  private persistenceReady = false;
  private pendingCollections = new Set<string>();
  private fromCacheCollections = new Set<string>();
  private recentOps: SyncQueueItem[] = readRecentOps();
  private lastSyncedAt: number | null = readStorageNumber(LAST_SYNCED_KEY);
  private lastError: string | null = null;
  private isManualSyncing = false;
  private listeners = new Set<Listener>();
  private networkController: {
    enable: () => Promise<void>;
    disable: () => Promise<void>;
    waitForSync: () => Promise<void>;
  } | null = null;
  private queueFlusher:
    | ((opts: { force?: boolean; retryDeadLetters?: boolean }) => Promise<{
        replayed: number;
        failed: number;
        remaining: number;
        lastError?: string;
      }>)
    | null = null;
  private authorizationValidator: (() => Promise<boolean>) | null = null;
  private networkEnabled = true;
  private networkChain: Promise<void> = Promise.resolve();
  private opCounter = 0;

  constructor() {
    if (typeof window !== 'undefined') {
      window.addEventListener('online', () => {
        this.browserOnline = true;
        this.emit();
        if (!this.manualOffline && this.syncAuthorized) {
          void this.triggerManualSync({ silent: true });
        }
      });
      window.addEventListener('offline', () => {
        this.browserOnline = false;
        this.emit();
      });
    }
  }

  private queueNetworkToggle(enable: boolean): Promise<void> {
    if (!this.networkController) return Promise.resolve();
    if (this.networkEnabled === enable) return Promise.resolve();
    this.networkEnabled = enable;
    const ctrl = this.networkController;
    this.networkChain = this.networkChain
      .catch(() => {})
      .then(async () => {
        try {
          if (enable) {
            await ctrl.enable();
          } else {
            await ctrl.disable();
          }
        } catch {
          // ignore network toggle errors
        }
      });
    return this.networkChain;
  }

  registerNetworkController(ctrl: {
    enable: () => Promise<void>;
    disable: () => Promise<void>;
    waitForSync: () => Promise<void>;
  }) {
    this.networkController = ctrl;
    this.networkEnabled = true;
    if (this.manualOffline || !this.syncAuthorized) {
      void this.queueNetworkToggle(false);
    }
  }

  registerQueueFlusher(
    fn: (opts: { force?: boolean; retryDeadLetters?: boolean }) => Promise<{
      replayed: number;
      failed: number;
      remaining: number;
      lastError?: string;
    }>,
  ) {
    this.queueFlusher = fn;
  }

  registerAuthorizationValidator(fn: (() => Promise<boolean>) | null) {
    this.authorizationValidator = fn;
  }

  setSyncAuthorized(
    authorized: boolean,
    reason?: string | null,
    opts?: { skipNetwork?: boolean },
  ) {
    const nextReason = authorized ? null : (reason ?? 'Cloud sync is not authorized for this tenant.');
    const changed = this.syncAuthorized !== authorized || this.syncAuthReason !== nextReason;
    this.syncAuthorized = authorized;
    this.syncAuthReason = nextReason;
    if (changed) {
      if (authorized) {
        this.lastError = null;
      }
      this.emit();
    }
    if (opts?.skipNetwork || !this.networkController) return;
    if (!authorized) {
      void this.queueNetworkToggle(false);
    } else if (!this.manualOffline && this.browserOnline) {
      void this.queueNetworkToggle(true);
    }
  }

  async runWithTemporaryNetwork<T>(fn: () => Promise<T>): Promise<T> {
    if (!this.networkController) return fn();
    const shouldStayDisabled = this.manualOffline || !this.syncAuthorized;
    if (shouldStayDisabled) {
      await this.queueNetworkToggle(true);
    }
    try {
      return await fn();
    } finally {
      if (this.manualOffline || !this.syncAuthorized) {
        await this.queueNetworkToggle(false);
      }
    }
  }

  isSyncAuthorized(): boolean {
    return this.syncAuthorized;
  }

  setPersistenceReady(ready: boolean) {
    if (this.persistenceReady === ready) return;
    this.persistenceReady = ready;
    this.emit();
  }

  isManualOffline(): boolean {
    return this.manualOffline;
  }

  isEffectivelyOnline(): boolean {
    return this.browserOnline && !this.manualOffline && this.syncAuthorized;
  }

  async awaitNetworkReady(): Promise<void> {
    if (!this.networkController) return;
    if (this.isEffectivelyOnline() && !this.networkEnabled) {
      await this.queueNetworkToggle(true);
      return;
    }
    await this.networkChain;
  }

  reportCollectionMeta(collectionKey: string, hasPendingWrites: boolean, fromCache: boolean) {
    let changed = false;
    if (hasPendingWrites && !this.pendingCollections.has(collectionKey)) {
      this.pendingCollections.add(collectionKey);
      changed = true;
    } else if (!hasPendingWrites && this.pendingCollections.has(collectionKey)) {
      this.pendingCollections.delete(collectionKey);
      changed = true;
    }
    if (fromCache && !this.fromCacheCollections.has(collectionKey)) {
      this.fromCacheCollections.add(collectionKey);
      changed = true;
    } else if (!fromCache && this.fromCacheCollections.has(collectionKey)) {
      this.fromCacheCollections.delete(collectionKey);
      changed = true;
    }
    if (changed) {
      this.emit();
    }
  }

  clearCollectionMeta() {
    if (this.pendingCollections.size === 0 && this.fromCacheCollections.size === 0) return;
    this.pendingCollections.clear();
    this.fromCacheCollections.clear();
    this.emit();
  }

  recordSnapshotsInSync() {
    if (!this.isEffectivelyOnline()) return;
    // Mark all pending ops as synced once Firestore confirms server snapshot sync
    let opsChanged = false;
    const updatedOps = this.recentOps.map((op) => {
      if (op.status === 'pending') {
        opsChanged = true;
        return { ...op, status: 'synced' as const };
      }
      return op;
    });
    if (opsChanged) {
      this.recentOps = updatedOps;
      saveRecentOps(this.recentOps);
    }
    this.lastSyncedAt = Date.now();
    this.lastError = null;
    try {
      localStorage.setItem(LAST_SYNCED_KEY, String(this.lastSyncedAt));
    } catch {
      // ignore
    }
    this.emit();
  }

  enqueueOp(label: string): string {
    this.opCounter += 1;
    const id = `op_${Date.now()}_${this.opCounter}`;
    const item: SyncQueueItem = {
      id,
      label: label.slice(0, 80),
      createdAt: Date.now(),
      status: 'pending',
    };
    this.recentOps = [item, ...this.recentOps].slice(0, MAX_RECENT_OPS);
    saveRecentOps(this.recentOps);
    this.emit();
    return id;
  }

  markOpSynced(id: string) {
    let found = false;
    this.recentOps = this.recentOps.map((op) => {
      if (op.id === id) {
        found = true;
        return { ...op, status: 'synced' as const, error: undefined };
      }
      return op;
    });
    if (found) {
      this.lastSyncedAt = Date.now();
      try {
        localStorage.setItem(LAST_SYNCED_KEY, String(this.lastSyncedAt));
      } catch {
        // ignore
      }
      saveRecentOps(this.recentOps);
      this.emit();
    }
  }

  markOpFailed(id: string, error: string) {
    const clean = error.slice(0, 180);
    let found = false;
    this.recentOps = this.recentOps.map((op) => {
      if (op.id === id) {
        found = true;
        return { ...op, status: 'failed' as const, error: clean };
      }
      return op;
    });
    this.lastError = clean;
    if (found) {
      saveRecentOps(this.recentOps);
    }
    this.emit();
  }

  clearSyncLog() {
    this.recentOps = this.recentOps.filter((op) => op.status === 'pending');
    this.lastError = null;
    saveRecentOps(this.recentOps);
    this.emit();
  }

  async setManualOffline(offline: boolean): Promise<void> {
    if (!offline && !this.syncAuthorized) {
      this.lastError = this.syncAuthReason || 'Cloud sync is locked by the App Owner.';
      this.emit();
      return;
    }
    this.manualOffline = offline;
    try {
      localStorage.setItem(MANUAL_OFFLINE_KEY, offline ? '1' : '0');
    } catch {
      // ignore
    }
    this.emit();
    if (!this.networkController) return;
    try {
      if (offline) {
        await this.queueNetworkToggle(false);
      } else {
        await this.queueNetworkToggle(true);
        await this.triggerManualSync({ silent: true });
      }
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      this.emit();
    }
  }

  async triggerManualSync(opts?: { silent?: boolean }): Promise<boolean> {
    if (!this.networkController) return false;
    if (!this.syncAuthorized) {
      if (!opts?.silent) {
        this.lastError = this.syncAuthReason || 'Cloud sync is locked by the App Owner.';
        this.emit();
      }
      return false;
    }
    if (!this.browserOnline) {
      if (!opts?.silent) {
        this.lastError = 'No internet connection. Changes stay safely saved on this device.';
        this.emit();
      }
      return false;
    }

    if (this.manualOffline) {
      this.manualOffline = false;
      try {
        localStorage.setItem(MANUAL_OFFLINE_KEY, '0');
      } catch {
        // ignore
      }
    }

    this.isManualSyncing = true;
    this.lastError = null;
    this.emit();

    try {
      await this.queueNetworkToggle(true);
      if (this.authorizationValidator) {
        const stillAuthorized = await this.authorizationValidator();
        if (!stillAuthorized) {
          this.lastError = this.syncAuthReason || 'Tenant access revoked or unauthorized.';
          return false;
        }
      }
      await Promise.race([
        this.networkController.waitForSync(),
        new Promise<void>((_, reject) =>
          setTimeout(() => reject(new Error('Sync timed out — server unreachable.')), 12000),
        ),
      ]);
      this.recordSnapshotsInSync();
      if (this.queueFlusher) {
        const res = await this.queueFlusher({
          force: true,
          retryDeadLetters: !opts?.silent,
        });
        if (res.failed > 0 && res.lastError) {
          this.lastError = res.lastError;
        }
      }
      return true;
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : 'Unable to reach cloud server.';
      return false;
    } finally {
      this.isManualSyncing = false;
      this.emit();
    }
  }

  getState(): SyncState {
    const effectivelyOnline = this.isEffectivelyOnline();
    const pendingOpsCount = this.recentOps.filter((op) => op.status === 'pending').length;
    const pendingCount = Math.max(pendingOpsCount, this.pendingCollections.size);

    let syncStatus: SyncStatus = 'synced';
    if (!this.syncAuthorized) {
      syncStatus = 'unauthorized';
    } else if (!effectivelyOnline) {
      syncStatus = 'offline';
    } else if (this.isManualSyncing) {
      syncStatus = 'syncing';
    } else if (pendingCount > 0) {
      syncStatus = 'pending';
    } else if (this.lastError) {
      syncStatus = 'error';
    } else {
      syncStatus = 'synced';
    }

    return {
      browserOnline: this.browserOnline,
      manualOffline: this.manualOffline,
      syncAuthorized: this.syncAuthorized,
      syncAuthReason: this.syncAuthReason,
      isEffectivelyOnline: effectivelyOnline,
      syncStatus,
      persistenceReady: this.persistenceReady,
      pendingCollections: Array.from(this.pendingCollections),
      fromCacheCollections: Array.from(this.fromCacheCollections),
      pendingCount,
      recentOps: this.recentOps,
      lastSyncedAt: this.lastSyncedAt,
      lastError: this.lastError,
      isManualSyncing: this.isManualSyncing,
    };
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    listener(this.getState());
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit() {
    const snapshot = this.getState();
    for (const listener of this.listeners) {
      listener(snapshot);
    }
  }
}

export const syncManager = new SyncManager();

// Lightweight workspace cache for instant offline cold reloads
export interface CachedWorkspace {
  uid: string;
  email: string;
  storeId: string;
  store: StoreSettings;
  license: TenantLicense | null;
  accountRole: EffectiveRole;
  accountMember: StoreMember | null;
  invites: StoreInvite[];
  cachedAt: number;
}

export function saveWorkspaceCache(entry: Omit<CachedWorkspace, 'cachedAt'>) {
  try {
    let license = entry.license;
    if (!license) {
      const prev = loadWorkspaceCache(entry.uid, entry.storeId);
      if (
        prev?.license &&
        prev.email.trim().toLowerCase() === entry.email.trim().toLowerCase()
      ) {
        license = prev.license;
      }
    }
    const payload: CachedWorkspace = { ...entry, license, cachedAt: Date.now() };
    localStorage.setItem(WORKSPACE_CACHE_KEY, JSON.stringify(payload));
  } catch {
    // ignore storage quota errors
  }
}

export function loadWorkspaceCache(uid: string, storeId?: string | null): CachedWorkspace | null {
  try {
    const raw = localStorage.getItem(WORKSPACE_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as CachedWorkspace;
    if (!parsed || parsed.uid !== uid || !parsed.store) return null;
    if (storeId && parsed.storeId !== storeId) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function clearWorkspaceCache() {
  try {
    localStorage.removeItem(WORKSPACE_CACHE_KEY);
  } catch {
    // ignore
  }
}

export function formatRelativeSyncTime(ts: number | null): string {
  if (!ts) return 'Not yet synced';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 10) return 'Just now';
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  return new Date(ts).toLocaleString();
}
