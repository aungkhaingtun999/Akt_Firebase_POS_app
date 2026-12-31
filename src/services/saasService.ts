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
  db,
  handleFirestoreError,
} from '../lib/firebase';
import { syncManager } from '../lib/syncManager';
import { SAAS_PLANS, SAAS_PLAN_ORDER, isPlatformAdminEmail, type SaasPlanConfig } from '../lib/saas';
import { assertTenantOwnerEmailUnchanged } from '../lib/tenantEmail';
import { canDeleteTenantRootAfterCleanup } from '../lib/tenantCleanup';
import {
  getTenantLicenseDeletionDecision,
  shouldDeleteTenantSignupRequest,
  assertTenantStoreIdIsFresh,
} from '../lib/tenantLicenseDeletion';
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
  const { storeId, ownerEmail } = params;
  if (!storeId || !ownerEmail) return null;
  const normalizedEmail = ownerEmail.trim().toLowerCase().slice(0, 120);
  const ref = licenseRef(storeId);
  try {
    // Use cached license data only when the app is genuinely offline.
    // An online server-read failure must fail closed rather than authorize stale cache.
    const snap = !syncManager.isEffectivelyOnline()
      ? await withTimeout(getDocFromCache(ref), 2500)
      : await withTimeout(getDocFromServer(ref), 5000);
    if (snap.exists()) {
      const data = snap.data() as Omit<TenantLicense, 'id'>;
      const licenseEmail = String(data.ownerEmail ?? '').trim().toLowerCase();
      const licenseStoreId = String(data.storeId ?? '').trim();
      if (snap.id !== storeId || licenseStoreId !== storeId || licenseEmail !== normalizedEmail) {
        console.warn('Tenant license identity mismatch; refusing workspace authorization.');
        return null;
      }
      return { id: snap.id, ...data };
    }
    if (isPlatformAdminEmail(normalizedEmail)) return null;

    // Pre-approved paid/starter licenses remain an App Owner-controlled path.
    const preApproved = await findPreApprovedLicenseByEmail(normalizedEmail);
    if (preApproved) return preApproved;

    // New Trial licenses are never self-provisioned at login. Only an App Owner-approved
    // signup request may create a tenant license. Existing approved licenses remain usable.
    return null;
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
  approvalRequestId?: string;
  approvalPlan?: SubscriptionPlan;
  approvalNote?: string;
}

export async function saveTenantLicense(input: SaveTenantLicenseInput): Promise<void> {
  if (input.plan === 'trial' || input.status === 'trial') {
    throw new Error('Trial subscriptions are discontinued. Assign a paid plan to activate this tenant.');
  }
  const cleanStoreId = input.storeId.trim();
  const normalizedEmail = input.ownerEmail.trim().toLowerCase().slice(0, 120);
  const ref = licenseRef(cleanStoreId);

  if (input.isEdit && input.approvalRequestId) {
    throw new Error('A signup request can only be approved while creating its tenant license.');
  }

  // Bind an approval to the exact pending request. Do not allow a stale or
  // mismatched request ID to approve one email while provisioning another.
  if (input.approvalRequestId) {
    if (!input.approvalPlan || input.approvalPlan !== input.plan) {
      throw new Error('The approved signup plan does not match the tenant license plan.');
    }
    const approvalSnap = await getDocFromServer(
      doc(db, 'signupRequests', input.approvalRequestId),
    );
    if (!approvalSnap.exists()) {
      throw new Error('The signup request no longer exists. Refresh the request queue.');
    }
    const approval = approvalSnap.data();
    if (approval.status !== 'pending') {
      throw new Error('This signup request is no longer pending. Refresh the request queue.');
    }
    if (
      String(approval.ownerEmail ?? '').trim().toLowerCase() !== normalizedEmail ||
      String(approval.storeName ?? '').trim() !== input.storeName.trim()
    ) {
      throw new Error('The signup request does not match the tenant email and store name being approved.');
    }
  }

  if (input.isEdit) {
    // Owner identity changes require the separate reviewed recovery workflow.
    assertTenantOwnerEmailUnchanged(input.previousOwnerEmail ?? '', normalizedEmail);
  }

  // Fail closed if duplicate checks cannot reach the server. Never create a license
  // when email ownership cannot be verified.
  if (!input.isEdit) {
    const tenantEmailRef = doc(db, 'tenantEmails', emailToLockKey(normalizedEmail));
    const [legacyMatches, normalizedMatches, tenantEmailSnap] = await Promise.all([
      getDocsFromServer(query(
        collection(db, 'tenantLicenses'),
        where('ownerEmail', '==', normalizedEmail),
        limit(5),
      )),
      getDocsFromServer(query(
        collection(db, 'tenantLicenses'),
        where('ownerEmailNormalized', '==', normalizedEmail),
        limit(5),
      )),
      getDocFromServer(tenantEmailRef),
    ]);
    const conflicting = [...legacyMatches.docs, ...normalizedMatches.docs]
      .find((d) => d.id !== cleanStoreId);
    if (conflicting) throw new DuplicateTenantEmailError(normalizedEmail);
    if (
      (tenantEmailSnap.exists() && (
        String(tenantEmailSnap.data().storeId ?? '') !== cleanStoreId ||
        String(tenantEmailSnap.data().ownerEmail ?? '').trim().toLowerCase() !== normalizedEmail
      ))
    ) {
      throw new DuplicateTenantEmailError(normalizedEmail);
    }
  }

  // A new signup must receive a never-used Store ID. Retained data under an
  // old Store ID must not become reachable by a re-registered email.
  if (!input.isEdit) {
    const [existingLicense, existingStoreRoot, retiredStoreId] = await Promise.all([
      getDocFromServer(ref),
      getDocFromServer(doc(db, 'stores', cleanStoreId)),
      getDocFromServer(doc(db, 'retiredTenantStoreIds', cleanStoreId)),
    ]);
    assertTenantStoreIdIsFresh({
      isEdit: false,
      licenseExists: existingLicense.exists(),
      storeRootExists: existingStoreRoot.exists(),
      storeIdRetired: retiredStoreId.exists(),
    });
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
      const batch = writeBatch(db);
      batch.update(ref, base);
      await batch.commit();
    } else {
      // Atomically validate the Store ID namespace and create the tenant.
      // A preflight read alone is insufficient: concurrent approvals could
      // otherwise both pass the check before either writes the license.
      await runTransaction(db, async (transaction) => {
        const storeRootRef = doc(db, 'stores', cleanStoreId);
        const retiredStoreIdRef = doc(db, 'retiredTenantStoreIds', cleanStoreId);
        const tenantEmailRef = doc(db, 'tenantEmails', emailToLockKey(normalizedEmail));
        const [licenseSnap, storeRootSnap, retiredStoreIdSnap, tenantEmailSnap] =
          await Promise.all([
            transaction.get(ref),
            transaction.get(storeRootRef),
            transaction.get(retiredStoreIdRef),
            transaction.get(tenantEmailRef),
          ]);

        assertTenantStoreIdIsFresh({
          isEdit: false,
          licenseExists: licenseSnap.exists(),
          storeRootExists: storeRootSnap.exists(),
          storeIdRetired: retiredStoreIdSnap.exists(),
        });

        if (tenantEmailSnap.exists()) {
          const mappedStoreId = String(tenantEmailSnap.data().storeId ?? '');
          const mappedEmail = String(tenantEmailSnap.data().ownerEmail ?? '').trim().toLowerCase();
          if (mappedStoreId !== cleanStoreId || mappedEmail !== normalizedEmail) {
            throw new DuplicateTenantEmailError(normalizedEmail);
          }
        }

        const approvalRef = input.approvalRequestId
          ? doc(db, 'signupRequests', input.approvalRequestId)
          : null;
        const approvalSnap = approvalRef ? await transaction.get(approvalRef) : null;
        if (approvalRef) {
          if (!input.approvalPlan) {
            throw new Error('An approved signup request must include its assigned plan.');
          }
          if (!approvalSnap?.exists() || approvalSnap.data().status !== 'pending') {
            throw new Error('The signup request is no longer pending. Refresh the request queue.');
          }
          const approval = approvalSnap.data();
          if (
            String(approval.ownerEmail ?? '').trim().toLowerCase() !== normalizedEmail ||
            String(approval.storeName ?? '').trim() !== input.storeName.trim()
          ) {
            throw new Error('The signup request does not match the tenant email and store name being approved.');
          }
        }

        // All transaction reads are complete; writes begin only below.
        transaction.set(ref, {
          storeId: cleanStoreId,
          ...base,
          createdAt: serverTimestamp(),
        });

        if (!tenantEmailSnap.exists()) {
          transaction.set(tenantEmailRef, {
            storeId: cleanStoreId,
            ownerEmail: normalizedEmail,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        }

        if (approvalRef) {
          transaction.update(approvalRef, {
            status: 'approved',
            assignedPlan: input.approvalPlan,
            assignedStoreId: cleanStoreId,
            note: (input.approvalNote ?? '').trim().slice(0, 240),
            updatedAt: serverTimestamp(),
          });
        }
      });
    }
  } catch (error) {
    if (error instanceof DuplicateTenantEmailError) throw error;
    if (error instanceof Error && error.message.includes('cannot be changed in a normal license edit')) {
      throw error;
    }
    const msg = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
    if (msg.includes('already-exists')) {
      throw new DuplicateTenantEmailError(normalizedEmail);
    }
    const code =
      error && typeof error === 'object' && 'code' in error
        ? String((error as { code?: unknown }).code)
        : '';
    if (code === 'permission-denied' || msg.includes('permission-denied')) {
      try {
        const mapping = await getDocFromServer(
          doc(db, 'tenantEmails', emailToLockKey(normalizedEmail)),
        );
        if (mapping.exists() && String(mapping.data().storeId ?? '') !== cleanStoreId) {
          throw new DuplicateTenantEmailError(normalizedEmail);
        }
      } catch (mappingError) {
        if (mappingError instanceof DuplicateTenantEmailError) throw mappingError;
        // Keep the original permission error; do not mislabel it as a duplicate.
      }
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
  if (plan === 'trial') throw new Error('Trial subscriptions are discontinued. Choose a paid plan to renew access.');
  const cfg = planConfig ?? SAAS_PLANS[plan];
  const baseStart = Math.max(Date.now(), license.expiresAtMs);
  const newExpiresAtMs = baseStart + Math.max(1, monthsAdded) * (cfg.durationDays ?? 30) * DAY_MS;

  try {
    const batch = writeBatch(db);
    batch.update(licenseRef(license.storeId), {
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
      storeName: license.storeName.slice(0, 120),
      ownerEmail: license.ownerEmail.slice(0, 120),
      plan,
      monthsAdded: Math.max(1, Math.min(60, Math.round(monthsAdded))),
      amount: Math.max(0, Math.round(amount)),
      paymentMethod,
      newExpiresAtMs,
      createdAt: serverTimestamp(),
    };
    if (paymentRef?.trim()) payPayload.paymentRef = paymentRef.trim().slice(0, 80);
    if (note?.trim()) payPayload.note = note.trim().slice(0, 240);

    batch.set(doc(collection(db, 'tenantPayments')), payPayload);
    await batch.commit();
    return newExpiresAtMs;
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

export async function deleteTenantLicense(storeId: string, ownerEmail: string): Promise<void> {
  const cleanStoreId = storeId.trim();
  if (!cleanStoreId) throw new Error('A valid Store ID is required to delete a tenant license.');
  try {
    // Read and delete the license and matching email lock transactionally.
    // Owner identity must be supplied by the caller; never infer it from the target record.
    await runTransaction(db, async (transaction) => {
      const licenseDocument = licenseRef(cleanStoreId);
      const licenseSnap = await transaction.get(licenseDocument);
      if (!licenseSnap.exists()) return;

      const licenseData = licenseSnap.data();
      const normalizedEmail = String(ownerEmail ?? '').trim().toLowerCase();
      const emailLockRef = normalizedEmail
        ? doc(db, 'tenantEmails', emailToLockKey(normalizedEmail))
        : null;
      const signupRequestRef = normalizedEmail
        ? doc(db, 'signupRequests', emailToLockKey(normalizedEmail))
        : null;
      const emailLockSnap = emailLockRef
        ? await transaction.get(emailLockRef)
        : null;
      const signupRequestSnap = signupRequestRef
        ? await transaction.get(signupRequestRef)
        : null;
      const retiredStoreIdRef = doc(db, 'retiredTenantStoreIds', cleanStoreId);
      const retiredStoreIdSnap = await transaction.get(retiredStoreIdRef);
      if (retiredStoreIdSnap.exists()) {
        throw new Error('This Store ID is already retired. Refusing tenant deletion/reuse.');
      }
      const decision = getTenantLicenseDeletionDecision({
        storeId: cleanStoreId,
        ownerEmail: normalizedEmail,
        licenseOwnerEmail: String(licenseData.ownerEmail ?? ''),
        emailLockStoreId: emailLockSnap?.exists()
          ? String(emailLockSnap.data().storeId ?? '')
          : null,
        emailLockOwnerEmail: emailLockSnap?.exists()
          ? String(emailLockSnap.data().ownerEmail ?? '')
          : null,
        licenseExists: true,
      });
      if (!decision.deleteLicense) return;
      transaction.delete(licenseDocument);
      transaction.set(retiredStoreIdRef, {
        storeId: cleanStoreId,
        ownerEmail: normalizedEmail,
        retiredAt: serverTimestamp(),
      });
      if (decision.deleteEmailLock && emailLockRef && emailLockSnap) {
        transaction.delete(emailLockRef);
      }
      if (
        signupRequestRef &&
        signupRequestSnap &&
        shouldDeleteTenantSignupRequest({
          requestExists: signupRequestSnap.exists(),
          requestStatus: String(signupRequestSnap.data()?.status ?? ''),
          requestOwnerEmail: String(signupRequestSnap.data()?.ownerEmail ?? ''),
          requestAssignedStoreId: String(signupRequestSnap.data()?.assignedStoreId ?? ''),
          ownerEmail: normalizedEmail,
          storeId: cleanStoreId,
        })
      ) {
        transaction.delete(signupRequestRef);
      }
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, `tenantLicenses/${cleanStoreId}`);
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
    // An unreadable invite collection is not proof that no invites exist.
    // Treat every read/delete failure as an incomplete cleanup and retain the root.
    const msg = err instanceof Error ? err.message : 'invite cleanup error';
    errors.push(`storeInvites: ${msg}`);
  }

  // Never remove the tenant root while any child collection or invite cleanup
  // failed. Keeping the root makes the incomplete state visible and permits a
  // safe retry instead of leaving an apparently deleted tenant with orphan data.
  if (!canDeleteTenantRootAfterCleanup(errors)) {
    onProgress?.({
      current: totalSteps,
      total: totalSteps,
      label: 'Cleanup incomplete. Store root retained; resolve errors and retry.',
      percent: 98,
    });
    return {
      deletedDocs,
      collectionsCleared,
      invitesDeleted,
      storeDocDeleted: false,
      errors,
    };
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
    // Online authorization must be based on a server-confirmed license.
    // Cache is consulted only while effectively offline; callers separately gate
    // offline workspace use and sync authorization.
    const snap = syncManager.isEffectivelyOnline()
      ? await withTimeout(
          syncManager.runWithTemporaryNetwork(() => getDocsFromServer(q)),
          6000,
        )
      : await withTimeout(getDocs(q), 3000);
    if (snap.empty) return null;
    const d = snap.docs[0];
    const data = d.data() as Omit<TenantLicense, 'id'>;
    const licenseEmail = String(data.ownerEmail ?? '').trim().toLowerCase();
    const licenseStoreId = String(data.storeId ?? '').trim();
    if (licenseEmail !== email || !licenseStoreId || d.id !== licenseStoreId) {
      console.warn('Pre-approved tenant license identity mismatch; refusing authorization.');
      return null;
    }
    return { id: d.id, ...data };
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
    return ref.id;
  } catch (error) {
    const code =
      error && typeof error === 'object' && 'code' in error
        ? String((error as { code?: unknown }).code)
        : '';
    const msg = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
    // Public signup requests use deterministic email-key IDs and create-only rules.
    // A repeated create can be denied as permission-denied, but that code can also
    // signal a real rules/auth problem, so report it as ambiguous rather than duplicate.
    // The client cannot read another request's PII because get/list remain App Owner-only.
    if (code === 'already-exists' || msg.includes('already-exists')) {
      throw new DuplicateSignupRequestError();
    }
    if (code === 'permission-denied' || msg.includes('permission-denied')) {
      // Firestore create-only rules also return permission-denied for an existing
      // deterministic request document, but the same code can indicate a genuine
      // rules/auth/payload problem. Do not mislabel every permission failure as duplicate.
      throw new Error(
        'Firestore rejected this sign-up request. It may already be submitted, or access is blocked by the current security rules. Please do not submit repeatedly; contact the App Owner to check the existing request. (လျှောက်လွှာတင်ပြီးသားဖြစ်နိုင်သလို လုံခြုံရေးခွင့်ပြုချက်ကြောင့်လည်း ဖြစ်နိုင်ပါသည်။ ထပ်ခါထပ်ခါ မတင်ဘဲ App Owner ထံ စစ်ဆေးပေးရန် ဆက်သွယ်ပါ။)',
      );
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

export async function saveSaasPlanConfig(plan: SaasPlanConfig): Promise<void> {
  const ref = doc(db, 'saasPlans', plan.id);
  const payload = {
    id: plan.id,
    label: plan.label.trim().slice(0, 60) || SAAS_PLANS[plan.id].label,
    labelMm: plan.labelMm.trim().slice(0, 80) || SAAS_PLANS[plan.id].labelMm,
    monthlyFeeMmk: Math.max(0, Math.min(100000000, Math.round(Number(plan.monthlyFeeMmk) || 0))),
    maxProducts: Math.max(1, Math.min(1000000, Math.round(Number(plan.maxProducts) || 100))),
    maxUsers: Math.max(1, Math.min(10000, Math.round(Number(plan.maxUsers) || 1))),
    durationDays: Math.max(1, Math.min(3650, Math.round(Number(plan.durationDays) || (plan.id === 'trial' ? 14 : 30)))),
    summary: plan.summary.trim().slice(0, 240),
    updatedAt: serverTimestamp(),
  };
  try {
    await setDoc(ref, payload);
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `saasPlans/${plan.id}`);
  }
}

export async function resetSaasPlansToDefault(): Promise<void> {
  try {
    const batch = writeBatch(db);
    for (const id of SAAS_PLAN_ORDER) {
      const p = SAAS_PLANS[id];
      batch.set(doc(db, 'saasPlans', id), {
        id: p.id,
        label: p.label,
        labelMm: p.labelMm,
        monthlyFeeMmk: p.monthlyFeeMmk,
        maxProducts: p.maxProducts,
        maxUsers: p.maxUsers,
        durationDays: p.durationDays ?? (id === 'trial' ? 14 : 30),
        summary: p.summary,
        updatedAt: serverTimestamp(),
      });
    }
    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, 'saasPlans');
  }
}
