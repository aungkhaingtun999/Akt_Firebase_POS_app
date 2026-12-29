import { auth } from '../lib/firebase';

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

const TENANT_2FA_API_URL = String(import.meta.env.VITE_OWNER_2FA_API_URL || '').replace(/\/$/, '');

async function tenantTwoFactorRequest<T>(
  path: string,
  storeId: string,
  payload?: Record<string, unknown>,
  method: 'GET' | 'POST' = 'POST',
): Promise<T> {
  const user = auth.currentUser;
  if (!user) throw new Error('Sign in before using Tenant 2FA.');
  if (!TENANT_2FA_API_URL || !/^https:\/\//i.test(TENANT_2FA_API_URL)) {
    throw new Error('Tenant 2FA server is not configured. Access remains locked.');
  }
  if (!storeId || !/^[A-Za-z0-9_-]{1,128}$/.test(storeId)) {
    throw new Error('A valid Store ID is required for Tenant 2FA.');
  }
  if (user.uid.length > 128) throw new Error('A valid Firebase user ID is required.');
  const token = await user.getIdToken();
  const requestUrl = method === 'GET' ? TENANT_2FA_API_URL + path + '?storeId=' + encodeURIComponent(storeId) : TENANT_2FA_API_URL + path;
  const response = await fetch(requestUrl, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(method === 'POST' ? { body: JSON.stringify({ ...(payload || {}), storeId }) } : {}),
    cache: 'no-store',
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(typeof result.error === 'string' ? result.error : `Tenant 2FA request failed (${response.status}).`);
  }
  return result as T;
}

export async function getTenantTwoFactorStatus(storeId: string, uid: string): Promise<TenantTwoFactorStatus> {
  if (auth.currentUser?.uid !== uid) throw new Error('The signed-in Tenant account changed. Sign in again.');
  const result = await tenantTwoFactorRequest<TenantTwoFactorStatus>('/v1/tenant/status', storeId, undefined, 'GET');
  return result.enabled ? result : { ...result, verified: true, expiresAtMs: 0 };
}

export async function beginTenantTotpEnrollment(storeId: string, uid: string, _email = ''): Promise<TenantTotpEnrollment> {
  if (auth.currentUser?.uid !== uid) throw new Error('The signed-in Tenant account changed. Sign in again.');
  return tenantTwoFactorRequest<TenantTotpEnrollment>('/v1/tenant/enrollment/start', storeId);
}

export async function confirmTenantTotpEnrollment(storeId: string, uid: string, code: string): Promise<TenantTotpEnrollmentResult> {
  if (auth.currentUser?.uid !== uid) throw new Error('The signed-in Tenant account changed. Sign in again.');
  return tenantTwoFactorRequest<TenantTotpEnrollmentResult>('/v1/tenant/enrollment/confirm', storeId, { code });
}

export async function verifyTenantTotp(storeId: string, uid: string, code: string): Promise<TenantTwoFactorSession> {
  if (auth.currentUser?.uid !== uid) throw new Error('The signed-in Tenant account changed. Sign in again.');
  return tenantTwoFactorRequest<TenantTwoFactorSession>('/v1/tenant/verify', storeId, { code });
}

export async function disableTenantTotp(storeId: string, uid: string, code: string): Promise<{ enabled: false }> {
  if (auth.currentUser?.uid !== uid) throw new Error('The signed-in Tenant account changed. Sign in again.');
  return tenantTwoFactorRequest<{ enabled: false }>('/v1/tenant/disable', storeId, { code });
}

export async function regenerateTenantRecoveryCodes(storeId: string, uid: string, code: string): Promise<{ recoveryCodes: string[] }> {
  if (auth.currentUser?.uid !== uid) throw new Error('The signed-in Tenant account changed. Sign in again.');
  return tenantTwoFactorRequest<{ recoveryCodes: string[] }>('/v1/tenant/recovery/regenerate', storeId, { code });
}
