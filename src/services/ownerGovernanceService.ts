import { collection, doc, getDocFromServer, serverTimestamp, setDoc } from 'firebase/firestore';
import { httpsCallable } from 'firebase/functions';
import {
  OperationType,
  auth,
  commitOfflineSafe,
  db,
  functions,
  handleFirestoreError,
} from '../lib/firebase';
import type { OwnerChangeLog, OwnerSecurityConfig } from '../types/erp';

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
    // Do not invoke Cloud Functions during ordinary sign-in. The public status
    // document can be read directly when it contains no legacy secret material.
    // If legacy secrets remain in this document, Firestore Rules deny the read
    // and the Platform Owner stays fail-closed until a trusted migration backend
    // is available. No client-side secret migration or security bypass is used.
    const snap = await withTimeout(getDocFromServer(ref), 10000);
    if (!snap.exists()) return null;
    return { id: snap.id, ...(snap.data() as Omit<OwnerSecurityConfig, 'id'>) };
  } catch (err: unknown) {
    // Firebase errors can contain request metadata. Log only a bounded error
    // code; never dump full error objects into the browser console.
    const code = typeof err === 'object' && err !== null && 'code' in err
      && typeof (err as { code?: unknown }).code === 'string'
      ? (err as { code: string }).code.slice(0, 100)
      : 'unknown';
    console.error('Could not verify owner 2FA security config from server:', { code });
    throw err;
  }
}

export interface OwnerTotpEnrollment {
  totpSecret: string;
  recoveryCodes: string[];
  expiresAtMs: number;
}

export async function migrateOwnerTwoFactorState(): Promise<void> {
  const callable = httpsCallable<void, { migrated: boolean }>(functions, 'migrateOwnerTwoFactorState');
  await callable();
}

export interface OwnerTotpResult {
  verified: boolean;
  failedAttempts: number;
  lockUntilMs: number;
  expiresAtMs?: number;
}

export async function beginOwnerTotpEnrollment(): Promise<OwnerTotpEnrollment> {
  const callable = httpsCallable<void, OwnerTotpEnrollment>(functions, 'beginOwnerTotpEnrollment');
  return (await callable()).data;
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
  const callable = httpsCallable<{ currentCode: string }, OwnerTotpRekeyResult>(functions, 'beginOwnerTotpRekey');
  return (await callable({ currentCode })).data;
}

export async function confirmOwnerTotpEnrollment(code: string): Promise<OwnerTotpResult> {
  const callable = httpsCallable<{ code: string }, OwnerTotpResult>(functions, 'confirmOwnerTotpEnrollment');
  return (await callable({ code })).data;
}

export async function verifyOwnerTotp(code: string, method: 'totp' | 'recovery'): Promise<OwnerTotpResult> {
  const callable = httpsCallable<{ code: string; method: 'totp' | 'recovery' }, OwnerTotpResult>(functions, 'verifyOwnerTotp');
  return (await callable({ code, method })).data;
}

export async function fetchOwnerTwoFactorSessionStatus(): Promise<{ verified: boolean; expiresAtMs: number }> {
  const callable = httpsCallable<void, { verified: boolean; expiresAtMs: number }>(functions, 'getOwnerTwoFactorSessionStatus');
  return (await callable()).data;
}

export async function disableOwnerTotp(code: string, method: 'totp' | 'recovery' = 'totp'): Promise<boolean> {
  const callable = httpsCallable<{ code: string; method: 'totp' | 'recovery' }, { disabled: boolean }>(functions, 'disableOwnerTotp');
  return (await callable({ code, method })).data.disabled;
}

export interface OwnerRecoveryRotationResult {
  regenerated: boolean;
  failedAttempts: number;
  lockUntilMs: number;
  recoveryCodes: string[];
}

export async function regenerateOwnerRecoveryCodes(code: string): Promise<OwnerRecoveryRotationResult> {
  const callable = httpsCallable<{ code: string }, OwnerRecoveryRotationResult>(functions, 'regenerateOwnerRecoveryCodes');
  return (await callable({ code })).data;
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
