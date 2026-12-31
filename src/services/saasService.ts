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
import { tenantEmailLockId, assertTenantOwnerEmailUnchanged } from '../lib/tenantEmail';
import { assertTenantStoreIdIsFresh, getTenantLicenseDeletionDecision, shouldDeleteTenantSignupRequest } from '../lib/tenantLicenseDeletion';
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
  return doc(db, 'tenantEmails', tenantEmailLockId(email));
}


export function emailToLockKey(email: string): string {
  return email
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '_')
    .slice(0, 120);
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

    // Pre-approved paid/starter licenses remain an App Owner-controlled path.
    const preApproved = await findPreApprovedLicenseByEmail(normalizedEmail);
    if (preApproved) return preApproved;

    // A Trial can only be issued by the trusted, verified-Google Cloud Callable.
    if (!syncManager.isEffectivelyOnline()) return null;
    const result = await withTimeout(
      initializeTenantTrialLicenseCallable(
        storeName.trim().slice(0, 120) || 'Akt_A_SS Store',
      ),
      12000,
    );
    if (!result?.license || typeof result.license !== 'object') return null;
    return {
      id: storeId,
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
  const cleanStoreId = input.storeId.trim();
  const normalizedEmail = input.ownerEmail.trim().toLowerCase().slice(0, 120);
  const ref = licenseRef(cleanStoreId);

  if (input.isEdit) {
    // Owner identity changes require the separate reviewed recovery workflow.
    assertTenantOwnerEmailUnchanged(input.previousOwnerEmail ?? '', normalizedEmail);
  }

  // Check known legacy and canonical licenses before attempting the atomic create.
  try {
    const dupQuery = query(
      collection(db, 'tenantLicenses'),
      where('ownerEmail', '==', normalizedEmail),
      limit(5),
    );
    const dupSnap = await getDocs(dupQuery);
    const conflicting = dupSnap.docs.find((d) => d.id !== cleanStoreId);
    if (conflicting) throw new DuplicateTenantEmailError(normalizedEmail);
  } catch (err) {
    if (err instanceof DuplicateTenantEmailError) throw err;
    console.warn('Could not verify duplicate tenant email via query:', err);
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
      await updateDoc(ref, base);
    } else {
      const ownerEmailLockId = tenantEmailLockId(normalizedEmail);
      if (!ownerEmailLockId) throw new Error('A valid owner email is required for a tenant lock.');
      const lockRef = tenantEmailLockRef(normalizedEmail);
      await runTransaction(db, async (tx) => {
        const storeRootRef = doc(db, 'stores', cleanStoreId);
        const retiredStoreIdRef = doc(db, 'retiredTenantStoreIds', cleanStoreId);
        const [existingLicense, existingLock, existingStoreRoot, retiredStoreId] = await Promise.all([
          tx.get(ref),
          tx.get(lockRef),
          tx.get(storeRootRef),
          tx.get(retiredStoreIdRef),
        ]);
        assertTenantStoreIdIsFresh({
          isEdit: false,
          licenseExists: existingLicense.exists(),
          storeRootExists: existingStoreRoot.exists(),
          storeIdRetired: retiredStoreId.exists(),
        });
        if (existingLock.exists()) {
          throw new DuplicateTenantEmailError(normalizedEmail);
        }
        tx.set(ref, {
          storeId: cleanStoreId,
          ...base,
          createdAt: serverTimestamp(),
        });
        tx.set(lockRef, {
          storeId: cleanStoreId,
          ownerEmail: normalizedEmail,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      });
    }
  } catch (error) {
    if (error instanceof DuplicateTenantEmailError) throw error;
    if (
      error instanceof Error &&
      (error.message.includes('cannot be changed in a normal license edit') ||
        error.message.includes('already exists'))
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
    await updateDoc(licenseRef(storeId), {
      status,
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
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
}

export interface DeleteTenantLicenseResult {
  membersSuspended: number;
  invitesDeleted: number;
  sessionsRevoked: number;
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

  try {
    const licRef = licenseRef(cleanStoreId);
    const liveSnap = await getDocFromServer(licRef);
    const prevData = liveSnap.exists() ? (liveSnap.data() as Partial<TenantLicense>) : {};
    if (!liveSnap.exists()) {
      // A stale UI action must never release an email lock without its license.
      return { membersSuspended: 0, invitesDeleted: 0, sessionsRevoked: 0 };
    }
    const prevStatus = String(prevData.status || 'unknown');
    const prevPlan = String(prevData.plan || 'unknown');
    const licenseOwnerEmail = String(prevData.ownerEmail || '').trim().toLowerCase();
    if (!targetEmail || targetEmail !== licenseOwnerEmail) {
      throw new Error('Owner email does not match the tenant license. Refusing deletion.');
    }
    const effectiveOwnerEmail = targetEmail;

    // Gather related docs before committing so we can batch atomically when <= 400 ops
    const [membersSnap, invitesSnap, sessionsSnap] = await Promise.all([
      getDocsFromServer(collection(db, 'stores', cleanStoreId, 'members')).catch(() => null),
      getDocsFromServer(query(collection(db, 'storeInvites'), where('storeId', '==', cleanStoreId))).catch(() => null),
      getDocsFromServer(query(collection(db, 'userSessions'), where('storeId', '==', cleanStoreId))).catch(() => null),
    ]);

    const memberRefs = (membersSnap?.docs ?? [])
      .filter((d) => (d.data() as { status?: string }).status !== 'suspended')
      .map((d) => d.ref);
    const inviteRefs = (invitesSnap?.docs ?? []).map((d) => d.ref);
    const sessionRefs = (sessionsSnap?.docs ?? []).map((d) => d.ref);

    // Phase 1: Soft-disable license + immutable audit log + first chunk of revocations in one atomic batch
    const MAX_BATCH = 400;
    const primaryBatch = writeBatch(db);
    primaryBatch.update(licRef, {
      status: 'deleted',
      syncEnabled: false,
      deletedAtMs: nowMs,
      revokedAtMs: nowMs,
      ...(adminEmailClean ? { deletedByEmail: adminEmailClean } : {}),
      deleteReason: cleanReason,
      updatedAt: serverTimestamp(),
    });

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
        beforeAfter: `plan=${prevPlan}, status=${prevStatus} → deleted (syncEnabled=false, members=${memberRefs.length}, invites=${inviteRefs.length}, sessions=${sessionRefs.length})`.slice(0, 300),
        ...(adminEmailClean ? { actorEmail: adminEmailClean } : {}),
        createdAt: serverTimestamp(),
      });
    }

    const overflowOps: Array<(b: ReturnType<typeof writeBatch>) => void> = [];
    let opsInPrimary = 2;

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

    // Release only this tenant's license/email lock and completed approval request.
    // Keep retained business data untouched and permanently retire this Store ID.
    await runTransaction(db, async (transaction) => {
      const finalLicenseSnap = await transaction.get(licRef);
      if (!finalLicenseSnap.exists()) return;
      const licenseOwnerEmail = String(finalLicenseSnap.data().ownerEmail ?? '').trim().toLowerCase();
      const normalizedOwnerEmail = targetEmail;
      const emailLockRef = tenantEmailLockRef(normalizedOwnerEmail);
      const signupRequestRef = doc(db, 'signupRequests', emailToLockKey(normalizedOwnerEmail));
      const retiredStoreIdRef = doc(db, 'retiredTenantStoreIds', cleanStoreId);
      const [emailLockSnap, signupRequestSnap, retiredStoreIdSnap] = await Promise.all([
        transaction.get(emailLockRef),
        transaction.get(signupRequestRef),
        transaction.get(retiredStoreIdRef),
      ]);
      if (retiredStoreIdSnap.exists()) {
        throw new Error('This Store ID is already retired. Refusing duplicate tenant deletion.');
      }
      const decision = getTenantLicenseDeletionDecision({
        storeId: cleanStoreId,
        ownerEmail: normalizedOwnerEmail,
        licenseOwnerEmail,
        emailLockStoreId: emailLockSnap.exists()
          ? String(emailLockSnap.data().storeId ?? '')
          : null,
        emailLockOwnerEmail: emailLockSnap.exists()
          ? String(emailLockSnap.data().ownerEmail ?? '')
          : null,
        licenseExists: true,
      });
      if (!decision.deleteLicense) return;
      transaction.delete(licRef);
      if (decision.deleteEmailLock) transaction.delete(emailLockRef);
      if (shouldDeleteTenantSignupRequest({
        requestExists: signupRequestSnap.exists(),
        requestStatus: String(signupRequestSnap.data()?.status ?? ''),
        requestOwnerEmail: String(signupRequestSnap.data()?.ownerEmail ?? ''),
        requestAssignedStoreId: String(signupRequestSnap.data()?.assignedStoreId ?? ''),
        ownerEmail: normalizedOwnerEmail,
        storeId: cleanStoreId,
      })) {
        transaction.delete(signupRequestRef);
      }
      transaction.set(retiredStoreIdRef, {
        storeId: cleanStoreId,
        ownerEmail: normalizedOwnerEmail,
        retiredAt: serverTimestamp(),
      });
    });

    return { membersSuspended, invitesDeleted, sessionsRevoked };
  } catch (error) {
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
  const email = ownerEmail.trim().toLowerCase();
  if (!email) return null;
  try {
    const q = query(
      collection(db, 'tenantLicenses'),
      where('ownerEmail', '==', email),
      limit(1),
    );
    const snap =
      typeof navigator !== 'undefined' && navigator.onLine
        ? await withTimeout(
            syncManager.runWithTemporaryNetwork(() => getDocsFromServer(q)),
            6000,
          ).catch(() => withTimeout(getDocs(q), 3000))
        : await withTimeout(getDocs(q), 3000);
    if (snap.empty) return null;
    const d = snap.docs[0];
    return { id: d.id, ...(d.data() as Omit<TenantLicense, 'id'>) };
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
