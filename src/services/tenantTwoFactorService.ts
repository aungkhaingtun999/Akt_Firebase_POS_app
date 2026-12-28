import { httpsCallable } from 'firebase/functions';
import { functions } from '../lib/firebase';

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

export function getTenantTwoFactorStatus(storeId: string): Promise<TenantTwoFactorStatus> {
  return invoke('getTenantTwoFactorSessionStatus', storePayload(storeId));
}

export function beginTenantTotpEnrollment(storeId: string): Promise<TenantTotpEnrollment> {
  return invoke('beginTenantTotpEnrollment', storePayload(storeId));
}

export function confirmTenantTotpEnrollment(
  storeId: string,
  code: string,
): Promise<TenantTotpEnrollmentResult> {
  return invoke('confirmTenantTotpEnrollment', codePayload(storeId, code));
}

export function verifyTenantTotp(storeId: string, code: string): Promise<TenantTwoFactorSession> {
  return invoke('verifyTenantTotp', codePayload(storeId, code));
}

export function disableTenantTotp(storeId: string, code: string): Promise<{ enabled: false }> {
  return invoke('disableTenantTotp', codePayload(storeId, code));
}

export function regenerateTenantRecoveryCodes(
  storeId: string,
  code: string,
): Promise<{ recoveryCodes: string[] }> {
  return invoke('regenerateTenantRecoveryCodes', codePayload(storeId, code));
}
