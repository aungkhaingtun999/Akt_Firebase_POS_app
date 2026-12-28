import { doc, getDocFromServer } from 'firebase/firestore';
import { httpsCallable } from 'firebase/functions';
import { db, functions } from '../lib/firebase';

export interface TenantTwoFactorStatus {
  enabled: boolean;
  verified: boolean;
  expiresAtMs: number;
}

export interface TenantTotpEnrollment {
  secret: string;
  otpauthUrl: string;
  expiresAtMs: number;
}

export interface TenantTotpEnrollmentResult {
  enabled: true;
  recoveryCodes: string[];
  sessionExpiresAtMs: number;
}

export interface TenantTwoFactorSession {
  verified: true;
  expiresAtMs: number;
}

function invoke<TRequest, TResponse>(name: string, payload: TRequest): Promise<TResponse> {
  const callable = httpsCallable<TRequest, TResponse>(functions, name, { timeout: 30_000 });
  return callable(payload).then((result) => result.data);
}

function storePayload(storeId: string): { storeId: string } {
  const normalized = storeId.trim();
  if (!normalized || normalized.length > 128 || !/^[A-Za-z0-9_-]+$/.test(normalized)) {
    throw new Error('A valid Store ID is required for Tenant 2FA.');
  }
  return { storeId: normalized };
}

function codePayload(storeId: string, code: string): { storeId: string; code: string } {
  const normalized = code.trim();
  if (normalized.length < 6 || normalized.length > 64) {
    throw new Error('Enter a valid authenticator or recovery code.');
  }
  return { ...storePayload(storeId), code: normalized };
}

export async function getTenantTwoFactorStatus(storeId: string, uid: string): Promise<TenantTwoFactorStatus> {
  const normalizedStoreId = storePayload(storeId).storeId;
  if (!uid || uid.length > 128) throw new Error('A valid Firebase user ID is required.');
  const status = await getDocFromServer(doc(db, 'tenantUserSecurity', uid));
  if (status.data()?.totpEnabled !== true) return { enabled: false, verified: true, expiresAtMs: 0 };
  return invoke<{ storeId: string }, TenantTwoFactorStatus>('getTenantTwoFactorSessionStatus', { storeId: normalizedStoreId });
}

export function beginTenantTotpEnrollment(storeId: string): Promise<TenantTotpEnrollment> {
  return invoke<{ storeId: string }, TenantTotpEnrollment>('beginTenantTotpEnrollment', storePayload(storeId));
}

export function confirmTenantTotpEnrollment(
  storeId: string,
  code: string,
): Promise<TenantTotpEnrollmentResult> {
  return invoke<{ storeId: string; code: string }, TenantTotpEnrollmentResult>('confirmTenantTotpEnrollment', codePayload(storeId, code));
}

export function verifyTenantTotp(storeId: string, code: string): Promise<TenantTwoFactorSession> {
  return invoke<{ storeId: string; code: string }, TenantTwoFactorSession>('verifyTenantTotp', codePayload(storeId, code));
}

export function disableTenantTotp(storeId: string, code: string): Promise<{ enabled: false }> {
  return invoke<{ storeId: string; code: string }, { enabled: false }>('disableTenantTotp', codePayload(storeId, code));
}

export function regenerateTenantRecoveryCodes(
  storeId: string,
  code: string,
): Promise<{ recoveryCodes: string[] }> {
  return invoke<{ storeId: string; code: string }, { recoveryCodes: string[] }>('regenerateTenantRecoveryCodes', codePayload(storeId, code));
}
