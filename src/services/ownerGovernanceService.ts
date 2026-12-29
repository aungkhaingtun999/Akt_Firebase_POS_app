import { collection, doc, getDocFromServer, serverTimestamp, setDoc } from 'firebase/firestore';
import {
  OperationType,
  auth,
  commitOfflineSafe,
  db,
  handleFirestoreError,
} from '../lib/firebase';
import type { OwnerChangeLog, OwnerSecurityConfig } from '../types/erp';

const OWNER_2FA_API_URL = String(import.meta.env.VITE_OWNER_2FA_API_URL || '').replace(/\\/$/, '');

async function ownerTwoFactorRequest<T>(path: string, method: 'GET' | 'POST' = 'POST', payload?: unknown): Promise<T> {
  const currentUser = auth.currentUser;
  if (!currentUser) throw new Error('Sign in before using Platform Owner 2FA.');
  if (!OWNER_2FA_API_URL || !/^https:\\/\\//i.test(OWNER_2FA_API_URL)) {
    throw new Error('Platform Owner 2FA service is not configured. Access remains locked.');
  }
  const token = await currentUser.getIdToken();
  const response = await fetch(`${OWNER_2FA_API_URL}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}) },
    ...(method === 'POST' ? { body: JSON.stringify(payload ?? {}) } : {}),
    cache: 'no-store',
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(typeof result.error === 'string' ? result.error : `Owner 2FA request failed (${response.status}).`);
  return result as T;
}

function securityDocRef(ownerUid: string) {
  return doc(db, 'ownerSecurity', ownerUid);
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Operation timed out after ${ms}ms`)), ms);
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

export async function fetchOwnerSecurity(ownerUid: string): Promise<OwnerSecurityConfig | null> {
  if (!ownerUid || auth.currentUser?.uid !== ownerUid) {
    throw new Error('Owner security verification requires the matching authenticated UID.');
  }
  const ref = securityDocRef(ownerUid);
  try {
    // Migrate legacy public secret material through the trusted Render API before
    // reading the public status document. No secret is read or moved client-side.
    await withTimeout(migrateOwnerTwoFactorState(), 15000);
    const snap = await withTimeout(getDocFromServer(ref), 10000);
    if (!snap.exists()) return null;
    return { id: snap.id, ...(snap.data() as Omit<OwnerSecurityConfig, 'id'>) };
  } catch (err) {
    console.error('Could not verify owner 2FA security config from server:', err);
    throw err;
  }
}

export interface OwnerTotpEnrollment {
  totpSecret: string;
  recoveryCodes: string[];
  expiresAtMs: number;
}

export async function migrateOwnerTwoFactorState(): Promise<void> {
  await ownerTwoFactorRequest<{ migrated: boolean }>('/v1/owner/migrate');
}

export interface OwnerTotpResult {
  verified: boolean;
  failedAttempts: number;
  lockUntilMs: number;
  expiresAtMs?: number;
}

export async function beginOwnerTotpEnrollment(): Promise<OwnerTotpEnrollment> {
  return ownerTwoFactorRequest<OwnerTotpEnrollment>('/v1/owner/enrollment/start');
}

export interface OwnerTotpRekeyResult {
  started: boolean;
  failedAttempts: number;
  lockUntilMs: number;
  totpSecret?: string;
  recoveryCodes?: string[];
  expiresAtMs?: number;
}

export async function beginOwnerTotpRekey(currentCode: string): Promise<OwnerTotpRekeyResult> {
  return ownerTwoFactorRequest<OwnerTotpRekeyResult>('/v1/owner/rekey/start', 'POST', { currentCode });
}

export async function confirmOwnerTotpEnrollment(code: string): Promise<OwnerTotpResult> {
  return ownerTwoFactorRequest<OwnerTotpResult>('/v1/owner/enrollment/confirm', 'POST', { code });
}

export async function verifyOwnerTotp(code: string, method: 'totp' | 'recovery'): Promise<OwnerTotpResult> {
  return ownerTwoFactorRequest<OwnerTotpResult>('/v1/owner/verify', 'POST', { code, method });
}

export async function fetchOwnerTwoFactorSessionStatus(): Promise<{ verified: boolean; expiresAtMs: number }> {
  return ownerTwoFactorRequest<{ verified: boolean; expiresAtMs: number }>('/v1/owner/status', 'GET');
}

export async function disableOwnerTotp(code: string, method: 'totp' | 'recovery' = 'totp'): Promise<boolean> {
  return (await ownerTwoFactorRequest<{ disabled: boolean }>('/v1/owner/disable', 'POST', { code, method })).disabled;
}

export interface OwnerRecoveryRotationResult {
  regenerated: boolean;
  failedAttempts: number;
  lockUntilMs: number;
  recoveryCodes: string[];
}

export async function regenerateOwnerRecoveryCodes(code: string): Promise<OwnerRecoveryRotationResult> {
  return ownerTwoFactorRequest<OwnerRecoveryRotationResult>('/v1/owner/recovery/regenerate', 'POST', { code });
}

export interface LogOwnerChangeInput {
  ownerUid: string;
  storeId?: string;
  action: string;
  severity: 'warning' | 'critical';
  entity: string;
  target: string;
  comment: string;
  beforeAfter?: string;
}

export async function logOwnerChange(input: LogOwnerChangeInput): Promise<void> {
  const cleanComment = input.comment.trim().slice(0, 500);
  if (cleanComment.length < 5) return;
  const payload: Record<string, unknown> = {
    ownerUid: input.ownerUid,
    action: input.action.trim().slice(0, 80),
    severity: input.severity,
    entity: input.entity.trim().slice(0, 64),
    target: input.target.trim().slice(0, 140) || 'System',
    comment: cleanComment,
    createdAt: serverTimestamp(),
  };
  if (input.storeId?.trim()) payload.storeId = input.storeId.trim();
  if (input.beforeAfter?.trim()) payload.beforeAfter = input.beforeAfter.trim().slice(0, 300);
  if (auth.currentUser?.email) payload.actorEmail = auth.currentUser.email.slice(0, 120);

  try {
    await commitOfflineSafe(
      setDoc(doc(collection(db, 'ownerChangeLogs')), payload),
      `Governance log: ${input.action}`,
    );
    // Mirror critical actions into store auditLogs when storeId is present
    if (input.storeId?.trim()) {
      const storeAudit: Record<string, unknown> = {
        ownerId: input.storeId.trim(),
        action: input.action.trim().slice(0, 64),
        entity: input.entity.trim().slice(0, 64),
        entityRef: input.target.trim().slice(0, 80),
        summary: `[${input.severity.toUpperCase()}] ${cleanComment}`.slice(0, 300),
        createdAt: serverTimestamp(),
      };
      if (auth.currentUser?.email) storeAudit.actorEmail = auth.currentUser.email.slice(0, 120);
      await commitOfflineSafe(
        setDoc(doc(collection(db, 'stores', input.storeId.trim(), 'auditLogs')), storeAudit),
        `Audit mirror: ${input.action}`,
      );
    }
  } catch (err) {
    console.warn('Could not write owner change log:', err);
  }
}

export function sortOwnerLogsDesc(logs: OwnerChangeLog[]): OwnerChangeLog[] {
  const getSec = (val: unknown): number => {
    if (val && typeof val === 'object' && 'seconds' in val && typeof (val as { seconds?: unknown }).seconds === 'number') {
      return (val as { seconds: number }).seconds;
    }
    return 0;
  };
  return [...logs].sort((a, b) => getSec(b.createdAt) - getSec(a.createdAt));
}
