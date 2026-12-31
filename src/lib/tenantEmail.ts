import type { SubscriptionStatus, TenantLicense } from '../types/erp';

export const TENANT_EMAIL_LOCKS_COLLECTION = 'tenantEmails';
export const LEGACY_TENANT_EMAIL_LOCK_COLLECTION = 'tenantLicenseEmailLocks';
export const STORE_ID_REGISTRY_COLLECTION = 'storeIdRegistry';

export const SAFE_STORE_ID_REGEX = /^[a-zA-Z0-9_-]{1,128}$/;

export function normalizeTenantEmail(email: string): string {
  return email.trim().toLowerCase().slice(0, 120);
}

export function tenantEmailLockId(email: string): string {
  const normalized = normalizeTenantEmail(email);
  if (!normalized || !/[a-z0-9]/.test(normalized)) return '';
  return normalized.replace(/[^a-z0-9]/g, '_').slice(0, 120);
}

export function assertTenantOwnerEmailUnchanged(
  previousOwnerEmail: string,
  nextOwnerEmail: string,
): void {
  const previous = normalizeTenantEmail(previousOwnerEmail);
  const next = normalizeTenantEmail(nextOwnerEmail);
  if (previous && previous !== next) {
    throw new Error(
      `Tenant owner email (${previous}) cannot be changed in a normal license edit. Use the reviewed recovery workflow instead.`,
    );
  }
}

/**
 * Generates a permanently unique, UID-independent Store ID.
 * Uses a base36 timestamp prefix plus 12 cryptographically random alphanumeric chars.
 */
export function generatePermanentStoreId(nowMs: number = Date.now()): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const tsPart = Math.max(0, Math.floor(nowMs)).toString(36).slice(-6);
  const bytes = new Uint8Array(12);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  let suffix = '';
  for (let i = 0; i < bytes.length; i += 1) {
    suffix += alphabet[bytes[i] % alphabet.length];
  }
  return `store_${tsPart}_${suffix.slice(0, 6)}_${suffix.slice(6)}`;
}

/**
 * Ensures a newly assigned Store ID is structurally valid and never reuses
 * a Firebase UID or any previously assigned Store ID.
 */
export function assertIndependentStoreId(
  storeId: string,
  forbiddenIds: ReadonlyArray<string | null | undefined> = [],
): string {
  const clean = storeId.trim();
  if (!SAFE_STORE_ID_REGEX.test(clean)) {
    throw new Error(
      `Invalid Store ID "${clean}". Use 1-128 alphanumeric, underscore, or dash characters.`,
    );
  }
  const normalizedForbidden = new Set(
    forbiddenIds
      .map((id) => (id ?? '').trim())
      .filter((id) => id.length > 0),
  );
  if (normalizedForbidden.has(clean)) {
    throw new Error(
      `Store ID "${clean}" cannot be reused or match a Firebase UID or previously deleted tenant.`,
    );
  }
  return clean;
}

export interface TenantEmailLockRecord {
  storeId: string;
  ownerEmail: string;
  status?: SubscriptionStatus;
  generation?: number;
  previousStoreIds?: string[];
  deletedAtMs?: number;
  deletedByEmail?: string;
}

export type EmailLockDecision =
  | {
      allowed: true;
      mode: 'create_fresh';
      nextGeneration: 1;
      previousStoreIds: string[];
    }
  | {
      allowed: true;
      mode: 'reregister_after_delete';
      previousStoreId: string;
      nextGeneration: number;
      previousStoreIds: string[];
    }
  | {
      allowed: false;
      reason: 'invalid_email' | 'duplicate_active_lock' | 'deleted_requires_approval' | 'store_id_reused';
      existingStoreId?: string;
      message: string;
    };

/**
 * Unified email-lock state machine governing initial registration,
 * duplicate prevention, and App Owner-approved re-registration after deletion.
 */
export function evaluateTenantEmailLock(params: {
  email: string;
  newStoreId: string;
  existingLock: TenantEmailLockRecord | null | undefined;
  existingLicense: Pick<TenantLicense, 'storeId' | 'status'> | null | undefined;
  allowReRegistrationForDeletedTenant?: boolean;
}): EmailLockDecision {
  const normalizedEmail = normalizeTenantEmail(params.email);
  if (!normalizedEmail || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(normalizedEmail)) {
    return {
      allowed: false,
      reason: 'invalid_email',
      message: 'A valid normalized owner email address is required.',
    };
  }

  const lock = params.existingLock;
  if (!lock) {
    return {
      allowed: true,
      mode: 'create_fresh',
      nextGeneration: 1,
      previousStoreIds: [],
    };
  }

  const oldStoreId = String(lock.storeId || '').trim();
  const prevHistory = Array.isArray(lock.previousStoreIds)
    ? lock.previousStoreIds.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
    : [];
  const nextHistory = Array.from(new Set([...prevHistory, ...(oldStoreId ? [oldStoreId] : [])])).slice(-20);

  if (params.newStoreId.trim() === oldStoreId || nextHistory.includes(params.newStoreId.trim())) {
    return {
      allowed: false,
      reason: 'store_id_reused',
      existingStoreId: oldStoreId,
      message: `Store ID "${params.newStoreId}" was previously assigned and can never be reused.`,
    };
  }

  // Only allow re-registration when the linked previous tenant license is explicitly soft-deleted
  const licenseIsDeleted =
    Boolean(params.existingLicense) &&
    params.existingLicense?.storeId === oldStoreId &&
    params.existingLicense?.status === 'deleted';

  if (!licenseIsDeleted) {
    return {
      allowed: false,
      reason: 'duplicate_active_lock',
      existingStoreId: oldStoreId,
      message: `Email "${normalizedEmail}" is already assigned to tenant "${oldStoreId}". Duplicate ownership is blocked.`,
    };
  }

  if (!params.allowReRegistrationForDeletedTenant) {
    return {
      allowed: false,
      reason: 'deleted_requires_approval',
      existingStoreId: oldStoreId,
      message: `Email "${normalizedEmail}" belonged to deleted tenant "${oldStoreId}". Explicit App Owner approval is required to issue a new independent store.`,
    };
  }

  const prevGen =
    typeof lock.generation === 'number' && Number.isFinite(lock.generation) && lock.generation >= 1
      ? Math.floor(lock.generation)
      : 1;

  return {
    allowed: true,
    mode: 'reregister_after_delete',
    previousStoreId: oldStoreId,
    nextGeneration: prevGen + 1,
    previousStoreIds: nextHistory,
  };
}

/**
 * Selects the authoritative license for an owner email when historical deleted
 * records coexist with a newly approved independent tenant store.
 * - Prefers active > trial > suspended > expired over deleted.
 * - Returns the deleted license ONLY when no non-deleted record exists so the
 *   login guard immediately rejects deleted-only accounts.
 */
export function selectAuthoritativeLicenseForEmail(
  licenses: ReadonlyArray<TenantLicense>,
): TenantLicense | null {
  if (licenses.length === 0) return null;
  const priority: Record<SubscriptionStatus, number> = {
    active: 5,
    trial: 4,
    suspended: 3,
    expired: 2,
    deleted: 1,
  };
  const sorted = [...licenses].sort((a, b) => {
    const pDiff = (priority[b.status] ?? 0) - (priority[a.status] ?? 0);
    if (pDiff !== 0) return pDiff;
    const bTs = Number(b.deletedAtMs || b.expiresAtMs || 0);
    const aTs = Number(a.deletedAtMs || a.expiresAtMs || 0);
    return bTs - aTs;
  });
  return sorted[0];
}

/**
 * Validates whether a cached localStorage workspace snapshot may be used during
 * offline cold boot without restoring access to a deleted or mismatched tenant.
 */
export function isCacheAuthorizedForUser(
  cached: {
    email?: string | null;
    storeId?: string | null;
    license?: Pick<TenantLicense, 'status' | 'expiresAtMs' | 'syncEnabled'> | null;
  } | null | undefined,
  userEmail: string,
): { allowed: boolean; reason?: 'missing_cache' | 'email_mismatch' | 'invalid_store_id' | 'deleted' } {
  if (!cached) return { allowed: false, reason: 'missing_cache' };
  const normUser = normalizeTenantEmail(userEmail);
  const normCached = normalizeTenantEmail(cached.email || '');
  if (!normUser || !normCached || normUser !== normCached) {
    return { allowed: false, reason: 'email_mismatch' };
  }
  const sid = (cached.storeId || '').trim();
  if (!SAFE_STORE_ID_REGEX.test(sid)) {
    return { allowed: false, reason: 'invalid_store_id' };
  }
  if (cached.license?.status === 'deleted') {
    return { allowed: false, reason: 'deleted' };
  }
  return { allowed: true };
}
