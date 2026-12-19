import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocFromCache,
  getDocFromServer,
  serverTimestamp,
  setDoc,
  updateDoc,
  writeBatch,
} from 'firebase/firestore';
import {
  OperationType,
  commitOfflineSafe,
  db,
  handleFirestoreError,
} from '../lib/firebase';
import { syncManager } from '../lib/syncManager';
import { SAAS_PLANS, isPlatformAdminEmail } from '../lib/saas';
import type {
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
      return { id: snap.id, ...(snap.data() as Omit<TenantLicense, 'id'>) };
    }
    // Platform admin's own store doesn't need a restricting trial license
    if (isPlatformAdminEmail(ownerEmail)) {
      return null;
    }
    const trialExpiresAtMs = Date.now() + 14 * DAY_MS;
    const payload = {
      storeId,
      ownerEmail: ownerEmail.trim().toLowerCase().slice(0, 120),
      storeName: storeName.trim().slice(0, 120) || 'NEXORA Store',
      plan: 'trial' as const,
      status: 'trial' as const,
      monthlyFee: 0,
      maxProducts: SAAS_PLANS.trial.maxProducts,
      maxUsers: SAAS_PLANS.trial.maxUsers,
      expiresAtMs: trialExpiresAtMs,
      syncEnabled: false,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };
    await commitOfflineSafe(setDoc(ref, payload), 'Initialize trial license');
    return {
      id: storeId,
      ...payload,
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
      await setDoc(ref, {
        storeId: input.storeId.trim(),
        ...base,
        createdAt: serverTimestamp(),
      });
    }
  } catch (error) {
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
