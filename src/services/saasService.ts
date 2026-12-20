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
  commitOfflineSafe,
  db,
  handleFirestoreError,
  initializeTenantTrialLicenseCallable,
} from '../lib/firebase';
import { syncManager } from '../lib/syncManager';
import { normalizeTenantEmail, tenantEmailLockId, assertTenantOwnerEmailUnchanged } from '../lib/tenantEmail.js';
import { SAAS_PLANS, isPlatformAdminEmail } from '../lib/saas';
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

export async function ensureTenantTrialLicense(params: {
  storeId: string;
  storeName: string;
  ownerEmail: string;
}): Promise<TenantLicense | null> {
  const { storeId, storeName, ownerEmail } = params;
  if (!storeId || !ownerEmail) return null;
  const ref = licenseRef(storeId);
  try {
    let snap;
    if (!syncManager.isEffectivelyOnline()) {
      snap = await getDocFromCache(ref);
    } else {
      try {
        snap = await getDoc(ref);
      } catch (err) {
        try {
          snap = await getDocFromCache(ref);
        } catch {
          throw err;
        }
      }
    }
    if (snap.exists()) {
      const existing = { id: snap.id, ...(snap.data() as Omit<TenantLicense, 'id'>) };
      if (normalizeTenantEmail(existing.ownerEmail) !== normalizeTenantEmail(ownerEmail)) {
        throw new Error(
          'The existing tenant license email does not match the signed-in Google account. App Owner review is required; no new workspace was created.',
        );
      }
      return existing;
    }
    // Platform admin's own store doesn't need a restricting trial license
    if (isPlatformAdminEmail(ownerEmail)) {
      return null;
    }
    // Check if the App Owner already pre-approved a license for this verified email
    if (syncManager.isEffectivelyOnline()) {
      const preApproved = await findPreApprovedLicenseByEmail(ownerEmail);
      if (preApproved) {
        return preApproved;
      }
    }
    // New Trial issuance is an online-only trusted backend operation.
    // Never queue a license write in IndexedDB: the backend derives owner identity
    // from the verified Firebase Auth token and atomically creates the email lock.
    if (!syncManager.isEffectivelyOnline()) {
      return null;
    }
    const response = await initializeTenantTrialLicenseCallable(storeName);
    const license = response.license as Omit<TenantLicense, 'id'>;
    return { id: storeId, ...license };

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
  const ref = licenseRef(input.storeId.trim());
  try {
    const base: Record<string, unknown> = {
      ownerEmail: input.ownerEmail.trim().toLowerCase().slice(0, 120),
      ownerEmailNormalized: normalizeTenantEmail(input.ownerEmail),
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
      // Owner email changes must use a separately reviewed recovery workflow.
      // A normal edit must never bypass the immutable per-email authorization lock.
      const currentLicense = await getDocFromServer(ref);
      if (!currentLicense.exists()) {
        throw new Error('Cannot edit a tenant license that no longer exists.');
      }
      assertTenantOwnerEmailUnchanged(
        currentLicense.data().ownerEmail,
        base.ownerEmail,
      );
      // Preserve the exact stored value for legacy casing/whitespace records;
      // Rules enforce byte-for-byte immutability on every license update.
      base.ownerEmail = currentLicense.data().ownerEmail;
      // Do not mutate/backfill legacy index fields during ordinary plan edits.
      delete base.ownerEmailNormalized;
      await updateDoc(ref, base);
    } else {
      // Use bounded exact-match lookups only; do not download the full
      // tenantLicenses collection for each App Owner approval.
      // Legacy mixed-case/whitespace records are handled by the explicit
      // paginated audit/recovery workflow, never by an unbounded UI query.
      const normalizedEmail = normalizeTenantEmail(base.ownerEmail);
      const [normalizedMatches, exactMatches] = await Promise.all([
        getDocsFromServer(query(
          collection(db, 'tenantLicenses'),
          where('ownerEmailNormalized', '==', normalizedEmail),
          limit(2),
        )),
        getDocsFromServer(query(
          collection(db, 'tenantLicenses'),
          where('ownerEmail', '==', normalizedEmail),
          limit(2),
        )),
      ]);
      const matchedIds = new Set([
        ...normalizedMatches.docs,
        ...exactMatches.docs,
      ].filter((licenseDoc) =>
        normalizeTenantEmail(licenseDoc.data().ownerEmail) === normalizedEmail,
      ).map((licenseDoc) => licenseDoc.id));
      if ([...matchedIds].some((existingId) => existingId !== input.storeId.trim())) {
        throw new Error(
          `A tenant license already exists for ${normalizedEmail}. Duplicate authorization is blocked.`,
        );
      }
      if (matchedIds.size > 1) {
        throw new Error(
          `Multiple legacy tenant licenses match ${normalizedEmail}. App Owner review is required.`,
        );
      }
      // A deterministic per-email lock document makes this check atomic:
      // concurrent App Owner approvals for the same normalized email cannot
      // both create a tenant license.
      const emailKey = tenantEmailLockId(base.ownerEmail);
      if (!emailKey) {
        throw new Error('A valid owner email is required before creating a tenant license.');
      }
      base.ownerEmailLockId = emailKey;
      const emailLockRef = doc(db, 'tenantLicenseEmailLocks', emailKey);
      await runTransaction(db, async (transaction) => {
        const [lockSnap, licenseSnap] = await Promise.all([
          transaction.get(emailLockRef),
          transaction.get(ref),
        ]);
        if (lockSnap.exists()) {
          const lockedStoreId = String(lockSnap.data().storeId ?? 'unknown');
          throw new Error(
            `A tenant authorization already exists for ${base.ownerEmail} (${lockedStoreId}). Duplicate authorization is blocked.`,
          );
        }
        if (licenseSnap.exists()) {
          throw new Error(`Store ID ${input.storeId.trim()} already has a tenant license.`);
        }
        transaction.set(emailLockRef, {
          ownerEmail: base.ownerEmail,
          storeId: input.storeId.trim(),
          createdAt: serverTimestamp(),
        });
        transaction.set(ref, {
          storeId: input.storeId.trim(),
          ...base,
          createdAt: serverTimestamp(),
        });
      });
    }
  } catch (error) {
    if (
      error instanceof Error &&
      (error.message.includes('Duplicate authorization is blocked') ||
        error.message.includes('already has a tenant license') ||
        error.message.includes('Owner Google Email cannot be changed') ||
        error.message.includes('Cannot edit a tenant license that no longer exists'))
    ) {
      throw error;
    }
    handleFirestoreError(
      error,
      input.isEdit ? OperationType.UPDATE : OperationType.CREATE,
      `tenantLicenses/${input.storeId}`,
    );
  }
}

export interface RenewLicenseInput {
  license: TenantLicense;
  plan: SubscriptionPlan;
  monthsAdded: number;
  amount: number;
  paymentMethod: TenantPayment['paymentMethod'];
  paymentRef?: string;
  note?: string;
}

export async function renewTenantLicense(input: RenewLicenseInput): Promise<number> {
  const { license, plan, monthsAdded, amount, paymentMethod, paymentRef, note } = input;
  const cfg = SAAS_PLANS[plan];
  const baseStart = Math.max(Date.now(), license.expiresAtMs);
  const newExpiresAtMs = baseStart + Math.max(1, monthsAdded) * 30 * DAY_MS;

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

export async function deleteTenantLicense(storeId: string): Promise<void> {
  try {
    await deleteDoc(licenseRef(storeId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, `tenantLicenses/${storeId}`);
  }
}

export async function findPreApprovedLicenseByEmail(
  ownerEmail: string,
): Promise<TenantLicense | null> {
  const email = ownerEmail.trim().toLowerCase();
  if (!email) return null;
  try {
    // Resolve legacy duplicate license rows against their actual store workspace.
    // Never choose a license solely because its plan is paid: that can route an
    // owner to a stale Store ID whose workspace no longer exists.
    const q = query(
      collection(db, 'tenantLicenses'),
      where('ownerEmail', '==', email),
      limit(50),
    );
    const snap = await getDocs(q);
    if (snap.empty) return null;

    const matches = snap.docs.map(
      (d) => ({ id: d.id, ...(d.data() as Omit<TenantLicense, 'id'>) }),
    ).filter((license) =>
      license.ownerEmail?.trim().toLowerCase() === email
      && license.expiresAtMs > Date.now()
      && (
        (['starter', 'business', 'enterprise'].includes(license.plan)
          && license.status === 'active'
          && license.monthlyFee > 0)
        || (license.plan === 'trial'
          && license.status === 'trial'
          && license.monthlyFee === 0)
      ),
    );

    if (matches.length === 0) return null;

    // A workspace is the operational tenant identity. Prefer the only valid
    // license whose stores/{storeId} document exists, irrespective of plan.
    // If multiple workspaces exist, require App Owner review rather than guess.
    const workspaceChecks = await Promise.all(matches.map(async (license) => {
      const workspace = await getDoc(doc(db, 'stores', license.id));
      return workspace.exists() ? license : null;
    }));
    const workspaceMatches = workspaceChecks.filter(
      (license): license is TenantLicense => license !== null,
    );

    if (workspaceMatches.length > 1) {
      throw new Error(
        'Multiple tenant licenses have existing store workspaces for this owner email; manual App Owner review is required.',
      );
    }
    if (workspaceMatches.length === 1) return workspaceMatches[0];

    // No matching workspace exists. Preserve the previous deterministic
    // preference only to show the existing fail-closed recovery message.
    const activePaidMatches = matches.filter((license) =>
      ['starter', 'business', 'enterprise'].includes(license.plan)
      && license.status === 'active'
      && license.monthlyFee > 0,
    );
    if (activePaidMatches.length > 1) {
      throw new Error('Multiple active paid tenant licenses match this owner email; manual App Owner review is required.');
    }
    if (activePaidMatches.length === 1) return activePaidMatches[0];

    const activeTrialMatches = matches.filter((license) =>
      license.plan === 'trial'
      && license.status === 'trial'
      && license.monthlyFee === 0,
    );
    if (activeTrialMatches.length > 1) {
      throw new Error('Multiple active Trial tenant licenses match this owner email; manual App Owner review is required.');
    }
    return activeTrialMatches[0] ?? null;
  } catch (error) {
    console.warn('Could not check pre-approved license:', error);
    throw error;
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

  const ref = doc(collection(db, 'signupRequests'));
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
