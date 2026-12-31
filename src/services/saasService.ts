import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocFromCache,
  getDocFromServer,
  getDocs,
  getDocsFromServer,
  limit,
  orderBy,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
} from 'firebase/firestore';
import {
  OperationType,
  auth,
  db,
  handleFirestoreError,
  initializeTenantTrialLicenseCallable,
} from '../lib/firebase';
import { syncManager } from '../lib/syncManager';
import { SAAS_PLANS, isPlatformAdminEmail, type SaasPlanConfig } from '../lib/saas';
import {
  STORE_ID_REGISTRY_COLLECTION,
  TENANT_EMAIL_LOCKS_COLLECTION,
  assertIndependentStoreId,
  assertTenantOwnerEmailUnchanged,
  evaluateTenantEmailLock,
  normalizeTenantEmail,
  selectAuthoritativeLicenseForEmail,
  tenantEmailLockId,
  type TenantEmailLockRecord,
} from '../lib/tenantEmail.ts';
import { STORE_BACKUP_COLLECTIONS, type BackupProgress } from './backupService';
import type {
  SignupRequest,
  SignupRequestStatus,
  SubscriptionPlan,
  SubscriptionStatus,
  TenantLicense,
  TenantPayment,
} from '../types/erp';

const DAY_MS = 86400000;

function licenseRef(storeId: string) {
  return doc(db, 'tenantLicenses', storeId);
}

function tenantEmailLockRef(email: string) {
  return doc(db, TENANT_EMAIL_LOCKS_COLLECTION, tenantEmailLockId(email));
}

function storeIdRegistryRef(storeId: string) {
  return doc(db, STORE_ID_REGISTRY_COLLECTION, storeId);
}

export function emailToLockKey(email: string): string {
  return tenantEmailLockId(email);
}

export class DuplicateSignupRequestError extends Error {
  constructor(message?: string) {
    super(
      message ||
        'A sign-up request with this email has already been submitted. ဤ Email ဖြင့် စာရင်းသွင်းလျှောက်လွှာ တင်ထားပြီးဖြစ်ပါသည်။',
    );
    this.name = 'DuplicateSignupRequestError';
  }
}

export class DuplicateTenantEmailError extends Error {
  constructor(email: string) {
    super(
      `This email (${email}) is already assigned to another tenant store. Duplicate tenants for the same email are blocked. (ဤ Email ဖြင့် Tenant အကောင့် ဖွင့်ထားပြီးဖြစ်ပါသည်။)`,
    );
    this.name = 'DuplicateTenantEmailError';
  }
}

export class DeletedTenantReRegistrationError extends Error {
  constructor(email: string, previousStoreId?: string) {
    super(
      `This email (${email}) previously belonged to a deleted tenant${previousStoreId ? ` (${previousStoreId})` : ''}. Explicit App Owner approval is required to create a new independent store.`,
    );
    this.name = 'DeletedTenantReRegistrationError';
  }
}

export class StoreIdAlreadyUsedError extends Error {
  constructor(storeId: string) {
    super(
      `Store ID "${storeId}" has already been issued and can never be reused. Generate a brand-new Store ID.`,
    );
    this.name = 'StoreIdAlreadyUsedError';
  }
}

const SUBMITTED_SIGNUPS_KEY = 'akt_ass_submitted_signups_v1';

function readSubmittedSignups(): string[] {
  try {
    const raw = localStorage.getItem(SUBMITTED_SIGNUPS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x) => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function recordSubmittedSignup(email: string) {
  try {
    const normalized = email.trim().toLowerCase();
    const list = readSubmittedSignups();
    if (!list.includes(normalized)) {
      localStorage.setItem(SUBMITTED_SIGNUPS_KEY, JSON.stringify([...list, normalized].slice(-50)));
    }
  } catch {
    // ignore storage quota errors
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out after ${ms}ms`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

export async function ensureTenantTrialLicense(params: {
  storeId: string;
  storeName: string;
  ownerEmail: string;
}): Promise<TenantLicense | null> {
  const { storeId, storeName, ownerEmail } = params;
  if (!storeId || !ownerEmail) return null;
  const normalizedEmail = ownerEmail.trim().toLowerCase().slice(0, 120);
  const ref = licenseRef(storeId);
  try {
    // Preserve cached license access for already-enrolled tenants while offline.
    let snap = null;
    if (!syncManager.isEffectivelyOnline()) {
      try {
        snap = await withTimeout(getDocFromCache(ref), 2500);
      } catch {
        return null;
      }
    } else {
      try {
        snap = await withTimeout(getDoc(ref), 5000);
      } catch {
        try {
          snap = await withTimeout(getDocFromCache(ref), 2500);
        } catch {
          snap = null;
        }
      }
    }
    if (snap && snap.exists()) {
      return { id: snap.id, ...(snap.data() as Omit<TenantLicense, 'id'>) };
    }
    if (isPlatformAdminEmail(normalizedEmail)) return null;

    // Pre-approved paid/starter/deleted licenses take precedence over trial provisioning.
    // Never auto-provision a trial for an email tied to a deleted tenant.
    const preApproved = await findPreApprovedLicenseByEmail(normalizedEmail);
    if (preApproved) return preApproved;

    // A Trial can only be issued by the trusted, verified-Google Cloud Callable.
    // Client-side direct trial-license creation is strictly blocked in firestore.rules.
    if (!syncManager.isEffectivelyOnline()) return null;
    const result = await withTimeout(
      initializeTenantTrialLicenseCallable(
        storeName.trim().slice(0, 120) || 'Akt_A_SS Store',
      ),
      12000,
    );
    if (!result?.license || typeof result.license !== 'object') return null;
    const issuedId =
      typeof result.license.storeId === 'string' && result.license.storeId.trim()
        ? result.license.storeId.trim()
        : storeId;
    return {
      id: issuedId,
      ...(result.license as Omit<TenantLicense, 'id'>),
    };
  } catch (error) {
    console.warn('Could not load/init tenant license:', error);
    return null;
  }
}

export async function fetchTenantLicense(storeId: string): Promise<TenantLicense | null> {
  try {
    const snap = !syncManager.isEffectivelyOnline()
      ? await getDocFromCache(licenseRef(storeId))
      : await getDoc(licenseRef(storeId));
    if (!snap.exists()) return null;
    return { id: snap.id, ...(snap.data() as Omit<TenantLicense, 'id'>) };
  } catch (error) {
    console.warn('Could not fetch tenant license:', error);
    return null;
  }
}


export interface SaveTenantLicenseInput {
  isEdit?: boolean;
  previousOwnerEmail?: string;
  allowReRegistration?: boolean;
  storeId: string;
  ownerEmail: string;
  storeName: string;
  plan: SubscriptionPlan;
  status: SubscriptionStatus;
  monthlyFee: number;
  maxProducts: number;
  maxUsers: number;
  expiresAtMs: number;
  syncEnabled?: boolean;
  contactPhone?: string;
  note?: string;
}

export async function saveTenantLicense(input: SaveTenantLicenseInput): Promise<void> {
  const actorUid = auth.currentUser?.uid || '';
  const actorEmail = normalizeTenantEmail(auth.currentUser?.email || '');
  const normalizedEmail = normalizeTenantEmail(input.ownerEmail);
  const cleanStoreId = input.isEdit
    ? input.storeId.trim()
    : assertIndependentStoreId(input.storeId, [actorUid]);
  const ref = licenseRef(cleanStoreId);

  if (input.isEdit) {
    // Owner identity changes require the separate reviewed recovery workflow.
    assertTenantOwnerEmailUnchanged(input.previousOwnerEmail ?? '', normalizedEmail);
  }

  // Check existing licenses for this email before attempting the atomic transaction.
  if (!input.isEdit) {
    try {
      const dupQuery = query(
        collection(db, 'tenantLicenses'),
        where('ownerEmail', '==', normalizedEmail),
        limit(10),
      );
      const dupSnap = await getDocsFromServer(dupQuery).catch(() => getDocs(dupQuery));
      const sameIdDoc = dupSnap.docs.find((d) => d.id === cleanStoreId);
      if (sameIdDoc) throw new StoreIdAlreadyUsedError(cleanStoreId);
      const activeConflict = dupSnap.docs.find((d) => {
        const st = (d.data() as { status?: string }).status;
        return d.id !== cleanStoreId && st !== 'deleted';
      });
      if (activeConflict) throw new DuplicateTenantEmailError(normalizedEmail);
      const deletedMatch = dupSnap.docs.find(
        (d) => (d.data() as { status?: string }).status === 'deleted',
      );
      if (deletedMatch && !input.allowReRegistration) {
        throw new DeletedTenantReRegistrationError(normalizedEmail, deletedMatch.id);
      }
    } catch (err) {
      if (
        err instanceof DuplicateTenantEmailError ||
        err instanceof DeletedTenantReRegistrationError ||
        err instanceof StoreIdAlreadyUsedError
      ) {
        throw err;
      }
      console.warn('Could not verify duplicate tenant email via query:', err);
    }
  }

  try {
    const base: Record<string, unknown> = {
      ownerEmail: normalizedEmail,
      storeName: input.storeName.trim().slice(0, 120) || 'Tenant Store',
      plan: input.plan,
      status: input.status,
      monthlyFee: Math.max(0, Math.round(Number(input.monthlyFee) || 0)),
      maxProducts: Math.max(1, Math.round(Number(input.maxProducts) || 200)),
      maxUsers: Math.max(1, Math.round(Number(input.maxUsers) || 3)),
      expiresAtMs: Math.max(Date.now() - 365 * DAY_MS, Math.round(input.expiresAtMs)),
      updatedAt: serverTimestamp(),
    };
    if (input.syncEnabled !== undefined) {
      base.syncEnabled = Boolean(input.syncEnabled);
    } else if (!input.isEdit) {
      base.syncEnabled = false;
    }
    if (input.contactPhone !== undefined) {
      base.contactPhone = input.contactPhone.trim().slice(0, 40);
    }
    if (input.note !== undefined) {
      base.note = input.note.trim().slice(0, 240);
    }

    if (input.isEdit) {
      const lockRef = tenantEmailLockRef(normalizedEmail);
      await runTransaction(db, async (tx) => {
        const [liveLicSnap, lockSnap] = await Promise.all([
          tx.get(ref),
          tx.get(lockRef),
        ]);
        if (!liveLicSnap.exists()) {
          throw new Error(`Tenant license "${cleanStoreId}" no longer exists.`);
        }
        const liveLic = liveLicSnap.data() as Partial<TenantLicense>;
        if (liveLic.status === 'deleted' && input.status !== 'deleted') {
          throw new DeletedTenantReRegistrationError(normalizedEmail, cleanStoreId);
        }
        tx.update(ref, base);
        if (lockSnap.exists()) {
          const lockData = lockSnap.data() as TenantEmailLockRecord;
          if (lockData.storeId === cleanStoreId && input.status === 'deleted') {
            tx.update(lockRef, {
              status: 'deleted',
              deletedAtMs: Date.now(),
              ...(actorEmail ? { deletedByEmail: actorEmail } : {}),
              updatedAt: serverTimestamp(),
            });
          }
        }
      });
    } else {
      const ownerEmailLockId = tenantEmailLockId(normalizedEmail);
      if (!ownerEmailLockId) throw new Error('A valid owner email is required for a tenant lock.');
      const lockRef = tenantEmailLockRef(normalizedEmail);
      const regRef = storeIdRegistryRef(cleanStoreId);

      await runTransaction(db, async (tx) => {
        const [existingLicense, existingRegistry, existingLock] = await Promise.all([
          tx.get(ref),
          tx.get(regRef),
          tx.get(lockRef),
        ]);

        if (existingRegistry.exists() || existingLicense.exists()) {
          throw new StoreIdAlreadyUsedError(cleanStoreId);
        }

        let linkedLicense: Pick<TenantLicense, 'storeId' | 'status'> | null = null;
        let lockData: TenantEmailLockRecord | null = null;
        if (existingLock.exists()) {
          lockData = existingLock.data() as TenantEmailLockRecord;
          const oldLicId = String(lockData.storeId || '').trim();
          if (oldLicId) {
            const oldLicSnap = await tx.get(licenseRef(oldLicId));
            if (oldLicSnap.exists()) {
              const oldData = oldLicSnap.data() as Partial<TenantLicense>;
              linkedLicense = {
                storeId: oldLicSnap.id,
                status: (oldData.status || 'active') as SubscriptionStatus,
              };
            }
          }
        }

        const decision = evaluateTenantEmailLock({
          email: normalizedEmail,
          newStoreId: cleanStoreId,
          existingLock: lockData,
          existingLicense: linkedLicense,
          allowReRegistrationForDeletedTenant: input.allowReRegistration,
        });

        if (!decision.allowed) {
          if (decision.reason === 'store_id_reused') {
            throw new StoreIdAlreadyUsedError(cleanStoreId);
          }
          if (decision.reason === 'deleted_requires_approval') {
            throw new DeletedTenantReRegistrationError(normalizedEmail, decision.existingStoreId);
          }
          if (decision.reason === 'duplicate_active_lock') {
            throw new DuplicateTenantEmailError(normalizedEmail);
          }
          throw new Error(decision.message);
        }

        tx.set(ref, {
          storeId: cleanStoreId,
          ...base,
          createdAt: serverTimestamp(),
        });

        tx.set(regRef, {
          storeId: cleanStoreId,
          ownerEmail: normalizedEmail,
          generation: decision.nextGeneration,
          source:
            decision.mode === 'reregister_after_delete'
              ? 'owner_reregister'
              : 'owner_approved',
          allocatedAtMs: Date.now(),
          ...(actorEmail ? { createdByEmail: actorEmail } : {}),
          createdAt: serverTimestamp(),
        });

        if (decision.mode === 'create_fresh') {
          tx.set(lockRef, {
            storeId: cleanStoreId,
            ownerEmail: normalizedEmail,
            status: input.status,
            generation: 1,
            previousStoreIds: [],
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        } else {
          tx.update(lockRef, {
            storeId: cleanStoreId,
            status: input.status,
            generation: decision.nextGeneration,
            previousStoreIds: decision.previousStoreIds,
            updatedAt: serverTimestamp(),
          });
        }

        if (actorUid) {
          const auditRef = doc(collection(db, 'ownerChangeLogs'));
          tx.set(auditRef, {
            ownerUid: actorUid,
            storeId: cleanStoreId,
            action:
              decision.mode === 'reregister_after_delete'
                ? 'SAAS_REREGISTER_TENANT_APPROVED'
                : 'SAAS_CREATE_TENANT_APPROVED',
            severity: 'critical',
            entity: 'tenantLicense',
            target: normalizedEmail.slice(0, 140),
            comment: (
              input.note?.trim() ||
              (decision.mode === 'reregister_after_delete'
                ? `Approved new independent store ${cleanStoreId} for deleted-tenant email.`
                : `Approved new tenant store ${cleanStoreId}.`)
            ).slice(0, 500),
            beforeAfter:
              decision.mode === 'reregister_after_delete'
                ? `deletedStore=${decision.previousStoreId} -> newStore=${cleanStoreId} (gen=${decision.nextGeneration}, plan=${input.plan})`.slice(0, 300)
                : `NEW -> store=${cleanStoreId} (gen=1, plan=${input.plan}, status=${input.status})`.slice(0, 300),
            ...(actorEmail ? { actorEmail } : {}),
            createdAt: serverTimestamp(),
          });
        }
      });
    }
  } catch (error) {
    if (
      error instanceof DuplicateTenantEmailError ||
      error instanceof DeletedTenantReRegistrationError ||
      error instanceof StoreIdAlreadyUsedError
    ) {
      throw error;
    }
    if (
      error instanceof Error &&
      (error.message.includes('cannot be changed in a normal license edit') ||
        error.message.includes('already exists') ||
        error.message.includes('cannot be reused'))
    ) {
      throw error;
    }
    const code =
      error && typeof error === 'object' && 'code' in error
        ? String((error as { code?: unknown }).code)
        : '';
    if (!input.isEdit && code === 'already-exists') {
      throw new DuplicateTenantEmailError(normalizedEmail);
    }
    handleFirestoreError(
      error,
      input.isEdit ? OperationType.UPDATE : OperationType.CREATE,
      `tenantLicenses/${cleanStoreId}`,
    );
  }
}

export interface RenewLicenseInput {
  license: TenantLicense;
  plan: SubscriptionPlan;
  planConfig?: SaasPlanConfig;
  monthsAdded: number;
  amount: number;
  paymentMethod: TenantPayment['paymentMethod'];
  paymentRef?: string;
  note?: string;
}

export async function renewTenantLicense(input: RenewLicenseInput): Promise<number> {
  const { license, plan, planConfig, monthsAdded, amount, paymentMethod, paymentRef, note } = input;
  const cfg = planConfig ?? SAAS_PLANS[plan];
  const safeMonths = Math.max(1, Math.min(60, Math.round(monthsAdded)));
  const addedMs = safeMonths * (cfg.durationDays ?? 30) * DAY_MS;
  const payDocRef = doc(collection(db, 'tenantPayments'));

  try {
    const updatedExpiry = await runTransaction(db, async (tx) => {
      const licRef = licenseRef(license.storeId);
      const liveSnap = await tx.get(licRef);
      if (!liveSnap.exists()) {
        throw new Error(`Tenant license "${license.storeId}" no longer exists.`);
      }
      const liveData = liveSnap.data() as Partial<TenantLicense>;
      const liveExpiry = Number(liveData.expiresAtMs) || 0;
      const baseStart = Math.max(Date.now(), liveExpiry);
      const newExpiresAtMs = baseStart + addedMs;

      tx.update(licRef, {
        plan,
        status: 'active',
        monthlyFee: cfg.monthlyFeeMmk,
        maxProducts: cfg.maxProducts,
        maxUsers: cfg.maxUsers,
        expiresAtMs: newExpiresAtMs,
        updatedAt: serverTimestamp(),
      });

      const payPayload: Record<string, unknown> = {
        storeId: license.storeId,
        storeName: String(liveData.storeName || license.storeName).slice(0, 120),
        ownerEmail: String(liveData.ownerEmail || license.ownerEmail).slice(0, 120),
        plan,
        monthsAdded: safeMonths,
        amount: Math.max(0, Math.round(amount)),
        paymentMethod,
        newExpiresAtMs,
        createdAt: serverTimestamp(),
      };
      if (paymentRef?.trim()) payPayload.paymentRef = paymentRef.trim().slice(0, 80);
      if (note?.trim()) payPayload.note = note.trim().slice(0, 240);

      tx.set(payDocRef, payPayload);
      return newExpiresAtMs;
    });
    return updatedExpiry;
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `tenantLicenses/${license.storeId}`);
  }
}

export async function setTenantStatus(
  storeId: string,
  status: SubscriptionStatus,
): Promise<void> {
  try {
    await runTransaction(db, async (tx) => {
      const licRef = licenseRef(storeId);
      const snap = await tx.get(licRef);
      if (!snap.exists()) {
        throw new Error(`Tenant license "${storeId}" no longer exists.`);
      }
      const data = snap.data() as Partial<TenantLicense>;
      if (data.status === 'deleted' && status !== 'deleted') {
        throw new DeletedTenantReRegistrationError(
          String(data.ownerEmail || ''),
          storeId,
        );
      }
      tx.update(licRef, {
        status,
        ...(status === 'deleted' ? { syncEnabled: false, deletedAtMs: Date.now(), revokedAtMs: Date.now() } : {}),
        updatedAt: serverTimestamp(),
      });
      if (status === 'deleted' && typeof data.ownerEmail === 'string' && data.ownerEmail.trim()) {
        const lockRef = tenantEmailLockRef(data.ownerEmail);
        const lockSnap = await tx.get(lockRef);
        if (lockSnap.exists() && (lockSnap.data() as { storeId?: string }).storeId === storeId) {
          tx.update(lockRef, {
            status: 'deleted',
            deletedAtMs: Date.now(),
            updatedAt: serverTimestamp(),
          });
        }
      }
    });
  } catch (error) {
    if (error instanceof DeletedTenantReRegistrationError) throw error;
    handleFirestoreError(error, OperationType.UPDATE, `tenantLicenses/${storeId}`);
  }
}

export async function fetchTenantLicenseFromServer(storeId: string): Promise<TenantLicense | null> {
  const snap = await getDocFromServer(licenseRef(storeId));
  if (!snap.exists()) return null;
  return { id: snap.id, ...(snap.data() as Omit<TenantLicense, 'id'>) };
}

export async function setTenantSyncEnabled(
  storeId: string,
  syncEnabled: boolean,
): Promise<void> {
  try {
    await updateDoc(licenseRef(storeId), {
      syncEnabled: Boolean(syncEnabled),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `tenantLicenses/${storeId}`);
  }
}

export interface DeleteTenantLicenseOptions {
  adminEmail?: string | null;
  reason?: string;
  lockDocId?: string;
}

export interface DeleteTenantLicenseResult {
  membersSuspended: number;
  invitesDeleted: number;
  sessionsRevoked: number;
  locksSynced: number;
  lockWarnings: string[];
}

const VALID_DOC_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const ALLOWED_TENANT_EMAIL_KEYS = new Set([
  'storeId',
  'ownerEmail',
  'status',
  'generation',
  'previousStoreIds',
  'deletedAtMs',
  'deletedByEmail',
  'createdAt',
  'updatedAt',
]);

function checkTenantEmailDocCompatibility(
  docId: string,
  data: Record<string, unknown>,
): string | null {
  if (!VALID_DOC_ID_RE.test(docId)) {
    return `Lock doc "${docId}" has an invalid ID for firestore.rules (only letters, numbers, "_" and "-" allowed).`;
  }
  const extraKeys = Object.keys(data).filter((k) => !ALLOWED_TENANT_EMAIL_KEYS.has(k));
  if (extraKeys.length > 0) {
    return `Lock doc "${docId}" has legacy unsupported field(s): ${extraKeys.join(', ')}.`;
  }
  if (!('createdAt' in data) || !data.createdAt) {
    return `Lock doc "${docId}" is missing required createdAt timestamp.`;
  }
  if (!('ownerEmail' in data) || typeof data.ownerEmail !== 'string') {
    return `Lock doc "${docId}" is missing required ownerEmail string.`;
  }
  if (!('storeId' in data) || typeof data.storeId !== 'string') {
    return `Lock doc "${docId}" is missing required storeId string.`;
  }
  return null;
}

/**
 * Atomic "Soft Disable + Revoke" for Tenant Store deletion:
 * 1. Marks tenantLicenses/{storeId} as status='deleted' with syncEnabled=false and revocation metadata.
 * 2. Preserves tenantEmails lock and payment receipts for forensic integrity & anti-re-enrollment.
 * 3. Suspends all store member documents (stores/{storeId}/members/*).
 * 4. Deletes pending/active storeInvites referencing this storeId.
 * 5. Immediately deletes active userSessions lock docs for users belonging to this storeId.
 * 6. Writes an immutable audit log entry in ownerChangeLogs.
 */
export async function deleteTenantLicense(
  storeId: string,
  ownerEmail?: string,
  options?: DeleteTenantLicenseOptions,
): Promise<DeleteTenantLicenseResult> {
  const cleanStoreId = storeId.trim();
  const actorUid = auth.currentUser?.uid;
  const adminEmailClean = (options?.adminEmail || auth.currentUser?.email || '').trim().toLowerCase().slice(0, 120);
  const rawReason = (options?.reason || 'Tenant store deleted and access revoked by platform admin.').trim();
  const cleanReason = (rawReason.length >= 5 ? rawReason : 'Tenant store deleted and revoked by admin.').slice(0, 500);
  const nowMs = Date.now();
  const targetEmail = (ownerEmail || '').trim().toLowerCase();

  let membersSuspended = 0;
  let invitesDeleted = 0;
  let sessionsRevoked = 0;
  let locksSynced = 0;
  const lockWarnings: string[] = [];

  try {
    const licRef = licenseRef(cleanStoreId);
    const liveSnap = await getDocFromServer(licRef);
    const prevData = liveSnap.exists() ? (liveSnap.data() as Partial<TenantLicense>) : {};
    const prevStatus = String(prevData.status || 'unknown');
    // Fail closed before reading or mutating any tenant authorization records.
    if (liveSnap.exists() && targetEmail && normalizeTenantEmail(String(prevData.ownerEmail || '')) !== normalizeTenantEmail(targetEmail)) {
      throw new Error('Owner email does not match the tenant license. No tenant records were changed.');
    }
    const prevPlan = String(prevData.plan || 'unknown');
    const effectiveOwnerEmail = (targetEmail || String(prevData.ownerEmail || '')).trim().toLowerCase();

    const canonicalLockId = effectiveOwnerEmail ? tenantEmailLockId(effectiveOwnerEmail) : '';
    const emailLockRef = canonicalLockId ? tenantEmailLockRef(effectiveOwnerEmail) : null;
    const explicitLockId = (options?.lockDocId || '').trim();
    const explicitLockRef =
      explicitLockId && explicitLockId !== canonicalLockId
        ? doc(db, TENANT_EMAIL_LOCKS_COLLECTION, explicitLockId)
        : null;
    const regRef = storeIdRegistryRef(cleanStoreId);
    const [
      membersSnap,
      invitesSnap,
      sessionsSnap,
      canonicalLockSnap,
      explicitLockSnap,
      locksByStoreSnap,
      locksByEmailSnap,
      regSnap,
    ] = await Promise.all([
      getDocsFromServer(collection(db, 'stores', cleanStoreId, 'members')).catch(() => null),
      getDocsFromServer(query(collection(db, 'storeInvites'), where('storeId', '==', cleanStoreId))).catch(() => null),
      getDocsFromServer(query(collection(db, 'userSessions'), where('storeId', '==', cleanStoreId))).catch(() => null),
      emailLockRef ? getDocFromServer(emailLockRef).catch(() => null) : Promise.resolve(null),
      explicitLockRef ? getDocFromServer(explicitLockRef).catch(() => null) : Promise.resolve(null),
      getDocsFromServer(
        query(collection(db, TENANT_EMAIL_LOCKS_COLLECTION), where('storeId', '==', cleanStoreId), limit(10)),
      ).catch(() => null),
      effectiveOwnerEmail
        ? getDocsFromServer(
            query(collection(db, TENANT_EMAIL_LOCKS_COLLECTION), where('ownerEmail', '==', effectiveOwnerEmail), limit(10)),
          ).catch(() => null)
        : Promise.resolve(null),
      getDocFromServer(regRef).catch(() => null),
    ]);

    const memberRefs = (membersSnap?.docs ?? [])
      .filter((d) => (d.data() as { status?: string }).status !== 'suspended')
      .map((d) => d.ref);
    const inviteRefs = (invitesSnap?.docs ?? []).map((d) => d.ref);
    const sessionRefs = (sessionsSnap?.docs ?? []).map((d) => d.ref);

    // Collect every matching tenantEmails doc (canonical ID, explicit legacy ID, by storeId, and by ownerEmail)
    const matchedLockDocs = new Map<
      string,
      { id: string; ref: ReturnType<typeof doc>; data: Record<string, unknown> }
    >();
    const addLockSnap = (snap: { id: string; ref: ReturnType<typeof doc>; data: () => unknown } | null) => {
      if (!snap) return;
      const data = (snap.data() ?? {}) as Record<string, unknown>;
      matchedLockDocs.set(snap.id, { id: snap.id, ref: snap.ref, data });
    };
    if (canonicalLockSnap && canonicalLockSnap.exists()) addLockSnap(canonicalLockSnap);
    if (explicitLockSnap && explicitLockSnap.exists()) addLockSnap(explicitLockSnap);
    for (const d of locksByStoreSnap?.docs ?? []) addLockSnap(d);
    for (const d of locksByEmailSnap?.docs ?? []) addLockSnap(d);

    const lockDocsToUpdate: Array<{ id: string; ref: ReturnType<typeof doc> }> = [];
    for (const entry of matchedLockDocs.values()) {
      const docStoreId = String(entry.data.storeId || '').trim();
      const docStatus = String(entry.data.status || '');
      if (docStoreId !== cleanStoreId) {
        if (docStatus !== 'deleted') {
          lockWarnings.push(
            `Lock doc "${entry.id}" points to a different storeId "${docStoreId}" (status="${docStatus}").`,
          );
        }
        continue;
      }
      if (docStatus === 'deleted') {
        locksSynced += 1;
        continue;
      }
      const compatErr = checkTenantEmailDocCompatibility(entry.id, entry.data);
      if (compatErr) {
        lockWarnings.push(compatErr);
        continue;
      }
      lockDocsToUpdate.push({ id: entry.id, ref: entry.ref });
    }

    const hasAnyCanonicalOrMatchedLock = matchedLockDocs.size > 0;
    const shouldCreateLock = Boolean(
      emailLockRef && effectiveOwnerEmail && !hasAnyCanonicalOrMatchedLock,
    );
    const shouldCreateRegistry = Boolean(!regSnap || !regSnap.exists());

    // Phase 1: Soft-disable license + email-lock sync + permanent Store ID registry + immutable audit log + first chunk of revocations
    const MAX_BATCH = 400;
    const primaryBatch = writeBatch(db);
    if (liveSnap.exists()) {
      primaryBatch.update(licRef, {
        status: 'deleted',
        syncEnabled: false,
        deletedAtMs: nowMs,
        revokedAtMs: nowMs,
        ...(adminEmailClean ? { deletedByEmail: adminEmailClean } : {}),
        deleteReason: cleanReason,
        updatedAt: serverTimestamp(),
      });
    } else if (effectiveOwnerEmail) {
      primaryBatch.set(licRef, {
        storeId: cleanStoreId,
        ownerEmail: effectiveOwnerEmail,
        storeName: 'Deleted Tenant Store',
        plan: 'trial',
        status: 'deleted',
        monthlyFee: 0,
        maxProducts: 1,
        maxUsers: 1,
        expiresAtMs: nowMs,
        syncEnabled: false,
        deletedAtMs: nowMs,
        revokedAtMs: nowMs,
        ...(adminEmailClean ? { deletedByEmail: adminEmailClean } : {}),
        deleteReason: cleanReason,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }

    for (const target of lockDocsToUpdate) {
      primaryBatch.update(target.ref, {
        status: 'deleted',
        deletedAtMs: nowMs,
        ...(adminEmailClean ? { deletedByEmail: adminEmailClean } : {}),
        updatedAt: serverTimestamp(),
      });
      locksSynced += 1;
    }

    if (shouldCreateLock && emailLockRef) {
      primaryBatch.set(emailLockRef, {
        storeId: cleanStoreId,
        ownerEmail: effectiveOwnerEmail,
        status: 'deleted',
        generation: 1,
        previousStoreIds: [],
        deletedAtMs: nowMs,
        ...(adminEmailClean ? { deletedByEmail: adminEmailClean } : {}),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      locksSynced += 1;
    }

    if (shouldCreateRegistry && effectiveOwnerEmail) {
      primaryBatch.set(regRef, {
        storeId: cleanStoreId,
        ownerEmail: effectiveOwnerEmail,
        generation: 1,
        source: 'owner_approved',
        allocatedAtMs: nowMs,
        ...(adminEmailClean ? { createdByEmail: adminEmailClean } : {}),
        createdAt: serverTimestamp(),
      });
    }

    if (actorUid) {
      const logRef = doc(collection(db, 'ownerChangeLogs'));
      primaryBatch.set(logRef, {
        ownerUid: actorUid,
        storeId: cleanStoreId,
        action: 'SAAS_DELETE_TENANT_REVOKED',
        severity: 'critical',
        entity: 'tenantLicense',
        target: (effectiveOwnerEmail || cleanStoreId).slice(0, 140),
        comment: cleanReason,
        beforeAfter: `plan=${prevPlan}, status=${prevStatus} → deleted (syncEnabled=false, locksUpdated=${lockDocsToUpdate.length}, lockSyncedTotal=${locksSynced}, members=${memberRefs.length}, invites=${inviteRefs.length}, sessions=${sessionRefs.length})`.slice(0, 300),
        ...(adminEmailClean ? { actorEmail: adminEmailClean } : {}),
        createdAt: serverTimestamp(),
      });
    }

    const overflowOps: Array<(b: ReturnType<typeof writeBatch>) => void> = [];
    let opsInPrimary =
      2 + lockDocsToUpdate.length + (shouldCreateLock ? 1 : 0) + (shouldCreateRegistry ? 1 : 0);

    for (const ref of memberRefs) {
      if (opsInPrimary < MAX_BATCH) {
        primaryBatch.update(ref, { status: 'suspended', updatedAt: serverTimestamp() });
        opsInPrimary += 1;
      } else {
        overflowOps.push((b) => b.update(ref, { status: 'suspended', updatedAt: serverTimestamp() }));
      }
      membersSuspended += 1;
    }

    for (const ref of inviteRefs) {
      if (opsInPrimary < MAX_BATCH) {
        primaryBatch.delete(ref);
        opsInPrimary += 1;
      } else {
        overflowOps.push((b) => b.delete(ref));
      }
      invitesDeleted += 1;
    }

    for (const ref of sessionRefs) {
      if (opsInPrimary < MAX_BATCH) {
        primaryBatch.delete(ref);
        opsInPrimary += 1;
      } else {
        overflowOps.push((b) => b.delete(ref));
      }
      sessionsRevoked += 1;
    }

    await primaryBatch.commit();

    // Commit any overflow revocation operations in bounded chunks
    for (let i = 0; i < overflowOps.length; i += MAX_BATCH) {
      const chunkBatch = writeBatch(db);
      const slice = overflowOps.slice(i, i + MAX_BATCH);
      for (const apply of slice) apply(chunkBatch);
      await chunkBatch.commit();
    }

    return { membersSuspended, invitesDeleted, sessionsRevoked, locksSynced, lockWarnings };
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Owner email does not match the tenant license.')) {
      throw error;
    }
    handleFirestoreError(error, OperationType.UPDATE, `tenantLicenses/${cleanStoreId}`);
  }
}

export interface PurgeTenantDataResult {
  deletedDocs: number;
  collectionsCleared: number;
  invitesDeleted: number;
  storeDocDeleted: boolean;
  errors: string[];
}

export async function purgeTenantStoreData(
  storeId: string,
  onProgress?: (progress: BackupProgress) => void,
): Promise<PurgeTenantDataResult> {
  const cleanStoreId = storeId.trim();
  let deletedDocs = 0;
  let collectionsCleared = 0;
  let invitesDeleted = 0;
  let storeDocDeleted = false;
  const errors: string[] = [];

  const totalSteps = STORE_BACKUP_COLLECTIONS.length + 2;
  const DELETE_CHUNK = 400;

  for (let i = 0; i < STORE_BACKUP_COLLECTIONS.length; i += 1) {
    const colName = STORE_BACKUP_COLLECTIONS[i];
    onProgress?.({
      current: i + 1,
      total: totalSteps,
      label: `Clearing ${colName} (${i + 1}/${STORE_BACKUP_COLLECTIONS.length})...`,
      percent: Math.round(((i + 1) / totalSteps) * 100),
    });
    try {
      const snap = await getDocsFromServer(collection(db, 'stores', cleanStoreId, colName));
      if (snap.empty) continue;
      for (let j = 0; j < snap.docs.length; j += DELETE_CHUNK) {
        const batch = writeBatch(db);
        const slice = snap.docs.slice(j, j + DELETE_CHUNK);
        for (const d of slice) {
          batch.delete(d.ref);
        }
        await batch.commit();
        deletedDocs += slice.length;
      }
      collectionsCleared += 1;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'delete error';
      errors.push(`${colName}: ${msg}`);
    }
  }

  onProgress?.({
    current: STORE_BACKUP_COLLECTIONS.length + 1,
    total: totalSteps,
    label: 'Clearing pending staff invites...',
    percent: Math.round(((STORE_BACKUP_COLLECTIONS.length + 1) / totalSteps) * 100),
  });
  try {
    const invSnap = await getDocsFromServer(
      query(collection(db, 'storeInvites'), where('storeId', '==', cleanStoreId)),
    );
    if (!invSnap.empty) {
      for (let j = 0; j < invSnap.docs.length; j += DELETE_CHUNK) {
        const batch = writeBatch(db);
        const slice = invSnap.docs.slice(j, j + DELETE_CHUNK);
        for (const d of slice) {
          batch.delete(d.ref);
        }
        await batch.commit();
        invitesDeleted += slice.length;
        deletedDocs += slice.length;
      }
    }
  } catch (err) {
    // Non-fatal if there are no invites or invite read rule is scoped
    const msg = err instanceof Error ? err.message : 'invite cleanup error';
    if (!msg.toLowerCase().includes('permission')) {
      errors.push(`storeInvites: ${msg}`);
    }
  }

  onProgress?.({
    current: totalSteps,
    total: totalSteps,
    label: 'Removing root store document...',
    percent: 98,
  });
  try {
    const rootRef = doc(db, 'stores', cleanStoreId);
    const rootSnap = await getDocFromServer(rootRef);
    if (rootSnap.exists()) {
      await deleteDoc(rootRef);
      storeDocDeleted = true;
      deletedDocs += 1;
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'root delete error';
    errors.push(`store root: ${msg}`);
  }

  onProgress?.({
    current: totalSteps,
    total: totalSteps,
    label: 'Cloud data cleanup complete.',
    percent: 100,
  });

  return {
    deletedDocs,
    collectionsCleared,
    invitesDeleted,
    storeDocDeleted,
    errors,
  };
}

export async function findPreApprovedLicenseByEmail(
  ownerEmail: string,
): Promise<TenantLicense | null> {
  const email = normalizeTenantEmail(ownerEmail);
  if (!email) return null;
  try {
    const q = query(
      collection(db, 'tenantLicenses'),
      where('ownerEmail', '==', email),
      limit(10),
    );
    const snap =
      typeof navigator !== 'undefined' && navigator.onLine
        ? await withTimeout(
            syncManager.runWithTemporaryNetwork(() => getDocsFromServer(q)),
            6000,
          ).catch(() => withTimeout(getDocs(q), 3000))
        : await withTimeout(getDocs(q), 3000);
    if (snap.empty) return null;
    const candidates = snap.docs.map((d) => ({
      id: d.id,
      ...(d.data() as Omit<TenantLicense, 'id'>),
    }));
    return selectAuthoritativeLicenseForEmail(candidates);
  } catch (error) {
    console.warn('Could not check pre-approved license:', error);
    return null;
  }
}

export interface SubmitSignupRequestInput {
  storeName: string;
  ownerEmail: string;
  contactPhone?: string;
}

export async function submitSignupRequest(
  input: SubmitSignupRequestInput,
): Promise<string> {
  const storeName = input.storeName.trim().slice(0, 120);
  const ownerEmail = input.ownerEmail.trim().toLowerCase().slice(0, 120);
  const contactPhone = (input.contactPhone ?? '').trim().slice(0, 40);

  if (storeName.length < 2) {
    throw new Error('Store Name must be at least 2 characters.');
  }
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(ownerEmail)) {
    throw new Error('Please enter a valid Google email address.');
  }

  // Deterministic document ID per email guarantees server-side duplicate rejection
  const requestId = emailToLockKey(ownerEmail);
  const ref = doc(db, 'signupRequests', requestId);
  const payload: Record<string, unknown> = {
    storeName,
    ownerEmail,
    status: 'pending',
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };
  if (contactPhone) {
    payload.contactPhone = contactPhone;
  }

  try {
    await setDoc(ref, payload);
    recordSubmittedSignup(ownerEmail);
    return ref.id;
  } catch (error) {
    const code =
      error && typeof error === 'object' && 'code' in error
        ? String((error as { code?: unknown }).code)
        : '';
    const msg = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
    // Since public rules allow create (never update) on deterministic emailKey doc IDs,
    // a permission-denied error on a valid payload indicates this email already requested access.
    if (
      code === 'permission-denied' ||
      msg.includes('permission-denied') ||
      msg.includes('missing or insufficient permissions') ||
      readSubmittedSignups().includes(ownerEmail)
    ) {
      recordSubmittedSignup(ownerEmail);
      throw new DuplicateSignupRequestError();
    }
    handleFirestoreError(error, OperationType.CREATE, `signupRequests/${ref.id}`);
  }
}

export async function fetchSignupRequestsFromServer(): Promise<SignupRequest[]> {
  try {
    const q = query(
      collection(db, 'signupRequests'),
      orderBy('createdAt', 'desc'),
      limit(200),
    );
    const snap = await getDocsFromServer(q);
    return snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<SignupRequest, 'id'>) }));
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, 'signupRequests');
  }
}

export async function updateSignupRequestStatus(params: {
  requestId: string;
  status: SignupRequestStatus;
  assignedPlan?: SubscriptionPlan;
  assignedStoreId?: string;
  note?: string;
}): Promise<void> {
  const ref = doc(db, 'signupRequests', params.requestId);
  const payload: Record<string, unknown> = {
    status: params.status,
    updatedAt: serverTimestamp(),
  };
  if (params.assignedPlan) payload.assignedPlan = params.assignedPlan;
  if (params.assignedStoreId?.trim()) payload.assignedStoreId = params.assignedStoreId.trim().slice(0, 128);
  if (params.note !== undefined) payload.note = params.note.trim().slice(0, 240);
  try {
    await updateDoc(ref, payload);
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `signupRequests/${params.requestId}`);
  }
}

export async function deleteSignupRequest(requestId: string): Promise<void> {
  try {
    await deleteDoc(doc(db, 'signupRequests', requestId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, `signupRequests/${requestId}`);
  }
}

export interface StoredTenantEmailLock extends TenantEmailLockRecord {
  id: string;
}

/**
 * Reads the currently signed-in user's own tenantEmails lock doc from the server.
 * Permitted by firestore.rules when emailKey == authEmailKey().
 */
export async function fetchOwnTenantEmailLock(
  ownerEmail: string,
): Promise<StoredTenantEmailLock | null> {
  const normalized = normalizeTenantEmail(ownerEmail);
  const lockId = tenantEmailLockId(normalized);
  if (!lockId) return null;
  try {
    const snap = await withTimeout(
      syncManager.runWithTemporaryNetwork(() =>
        getDocFromServer(doc(db, TENANT_EMAIL_LOCKS_COLLECTION, lockId)),
      ),
      5000,
    );
    if (!snap.exists()) return null;
    return {
      id: snap.id,
      ...(snap.data() as TenantEmailLockRecord),
    };
  } catch {
    return null;
  }
}

/**
 * Platform Admin audit read of all canonical tenantEmails lock documents.
 */
export async function fetchAllTenantEmailLocksFromServer(): Promise<StoredTenantEmailLock[]> {
  try {
    const snap = await getDocsFromServer(
      query(collection(db, TENANT_EMAIL_LOCKS_COLLECTION), limit(500)),
    );
    return snap.docs.map((d) => ({
      id: d.id,
      ...(d.data() as TenantEmailLockRecord),
    }));
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, TENANT_EMAIL_LOCKS_COLLECTION);
  }
}

export interface EnforceDeletedComplianceResult {
  storeId: string;
  ownerEmail: string;
  tombstoneCreated: boolean;
  lockSynced: boolean;
  locksSynced: number;
  lockWarnings: string[];
  registrySecured: boolean;
  membersSuspended: number;
  invitesDeleted: number;
  sessionsRevoked: number;
}

/**
 * Brings ANY legacy, partially deleted, or hard-deleted tenant account into full compliance
 * with the current rules:
 * - Creates or updates tenantLicenses/{storeId} to status='deleted', syncEnabled=false.
 * - Creates or updates ALL matching tenantEmails docs (canonical ID, legacy ID, storeId, ownerEmail) to status='deleted'.
 * - Creates permanent storeIdRegistry/{storeId} entry if missing.
 * - Suspends active store members, deletes invites, deletes active userSessions.
 * - Writes an immutable SAAS_ENFORCE_DELETED_TENANT_RULE audit record.
 */
export async function enforceDeletedTenantCompliance(params: {
  ownerEmail: string;
  storeId?: string;
  lockDocId?: string;
  adminEmail?: string | null;
  reason?: string;
}): Promise<EnforceDeletedComplianceResult> {
  const ownerEmail = normalizeTenantEmail(params.ownerEmail);
  const lockId = tenantEmailLockId(ownerEmail);
  if (!ownerEmail || !lockId) {
    throw new Error('Please enter a valid tenant owner email address.');
  }
  const actorEmail = normalizeTenantEmail(params.adminEmail || auth.currentUser?.email || '');
  const cleanReason = (
    params.reason?.trim() ||
    'Enforced deleted-tenant security compliance rule (license tombstone, email lock, registry, and session revocation).'
  ).slice(0, 500);

  let targetStoreId = (params.storeId || '').trim();
  const explicitLockId = (params.lockDocId || '').trim();
  if (!targetStoreId && explicitLockId) {
    const expSnap = await getDocFromServer(doc(db, TENANT_EMAIL_LOCKS_COLLECTION, explicitLockId)).catch(() => null);
    if (expSnap && expSnap.exists()) {
      targetStoreId = String((expSnap.data() as { storeId?: string }).storeId || '').trim();
    }
  }
  if (!targetStoreId) {
    const lockRef = doc(db, TENANT_EMAIL_LOCKS_COLLECTION, lockId);
    const lockSnap = await getDocFromServer(lockRef).catch(() => null);
    if (lockSnap && lockSnap.exists()) {
      targetStoreId = String((lockSnap.data() as { storeId?: string }).storeId || '').trim();
    }
  }
  if (!targetStoreId) {
    const byEmailSnap = await getDocsFromServer(
      query(collection(db, TENANT_EMAIL_LOCKS_COLLECTION), where('ownerEmail', '==', ownerEmail), limit(10)),
    ).catch(() => null);
    if (byEmailSnap && !byEmailSnap.empty) {
      const activeOrFirst =
        byEmailSnap.docs.find((d) => (d.data() as { status?: string }).status !== 'deleted') ??
        byEmailSnap.docs[0];
      targetStoreId = String((activeOrFirst.data() as { storeId?: string }).storeId || '').trim();
    }
  }
  if (!targetStoreId) {
    const licSnap = await getDocsFromServer(
      query(collection(db, 'tenantLicenses'), where('ownerEmail', '==', ownerEmail), limit(10)),
    ).catch(() => null);
    if (licSnap && !licSnap.empty) {
      const deletedDoc = licSnap.docs.find((d) => (d.data() as { status?: string }).status === 'deleted');
      targetStoreId = (deletedDoc ?? licSnap.docs[0]).id;
    }
  }
  if (!targetStoreId) {
    // Fallback deterministic tombstone store ID for legacy hard-deleted accounts whose original storeId was lost
    targetStoreId = `deleted_legacy_${lockId.slice(0, 60)}`;
  }

  const licSnap = await getDocFromServer(licenseRef(targetStoreId)).catch(() => null);
  const regSnap = await getDocFromServer(storeIdRegistryRef(targetStoreId)).catch(() => null);
  const tombstoneCreated = !(licSnap && licSnap.exists());
  const registrySecured = !(regSnap && regSnap.exists());

  const res = await deleteTenantLicense(targetStoreId, ownerEmail, {
    adminEmail: actorEmail,
    reason: cleanReason,
    lockDocId: explicitLockId || undefined,
  });

  const actorUid = auth.currentUser?.uid;
  if (actorUid) {
    try {
      await setDoc(doc(collection(db, 'ownerChangeLogs')), {
        ownerUid: actorUid,
        storeId: targetStoreId,
        action: 'SAAS_ENFORCE_DELETED_TENANT_RULE',
        severity: 'critical',
        entity: 'tenantLicense',
        target: ownerEmail.slice(0, 140),
        comment: cleanReason,
        beforeAfter: `tombstoneCreated=${tombstoneCreated}, registrySecured=${registrySecured}, locksSynced=${res.locksSynced}, warnings=${res.lockWarnings.length}, members=${res.membersSuspended}, invites=${res.invitesDeleted}, sessions=${res.sessionsRevoked}`.slice(0, 300),
        ...(actorEmail ? { actorEmail } : {}),
        createdAt: serverTimestamp(),
      });
    } catch {
      // Non-fatal: primary SAAS_DELETE_TENANT_REVOKED audit log was already committed atomically
    }
  }

  return {
    storeId: targetStoreId,
    ownerEmail,
    tombstoneCreated,
    lockSynced: res.locksSynced > 0 && res.lockWarnings.length === 0,
    locksSynced: res.locksSynced,
    lockWarnings: res.lockWarnings,
    registrySecured,
    membersSuspended: res.membersSuspended,
    invitesDeleted: res.invitesDeleted,
    sessionsRevoked: res.sessionsRevoked,
  };
}

