import {
  collection,
  doc,
  getDoc,
  getDocFromCache,
  serverTimestamp,
  setDoc,
  updateDoc,
} from 'firebase/firestore';
import {
  OperationType,
  auth,
  commitOfflineSafe,
  db,
  handleFirestoreError,
} from '../lib/firebase';
import { syncManager } from '../lib/syncManager';
import type { RecoveryCodeEntry } from '../lib/totp';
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
  if (!ownerUid) return null;
  const ref = securityDocRef(ownerUid);
  try {
    let snap;
    if (!syncManager.isEffectivelyOnline()) {
      snap = await withTimeout(getDocFromCache(ref), 3000);
    } else {
      try {
        snap = await withTimeout(getDoc(ref), 5000);
      } catch (err) {
        try {
          snap = await withTimeout(getDocFromCache(ref), 2500);
        } catch {
          throw err;
        }
      }
    }
    if (!snap.exists()) return null;
    return { id: snap.id, ...(snap.data() as Omit<OwnerSecurityConfig, 'id'>) };
  } catch (err) {
    // Missing document in cache when offline, timeout, or permission-denied returns null cleanly
    console.warn('Could not fetch owner 2FA security config:', err);
    return null;
  }
}

export async function enableOwnerTotp(params: {
  ownerUid: string;
  email: string;
  totpSecret: string;
  recoveryCodeHashes: RecoveryCodeEntry[];
  isExistingDoc: boolean;
}): Promise<OwnerSecurityConfig> {
  const { ownerUid, email, totpSecret, recoveryCodeHashes, isExistingDoc } = params;
  const ref = securityDocRef(ownerUid);
  try {
    if (isExistingDoc) {
      await commitOfflineSafe(
        updateDoc(ref, {
          totpEnabled: true,
          totpSecret,
          recoveryCodeHashes,
          failedAttempts: 0,
          lockUntilMs: 0,
          updatedAt: serverTimestamp(),
        }),
        'Enable Owner 2FA (TOTP)',
      );
    } else {
      await commitOfflineSafe(
        setDoc(ref, {
          ownerUid,
          email: email.trim().toLowerCase().slice(0, 120),
          totpEnabled: true,
          totpSecret,
          recoveryCodeHashes,
          failedAttempts: 0,
          lockUntilMs: 0,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        }),
        'Enable Owner 2FA (TOTP)',
      );
    }
    return {
      id: ownerUid,
      ownerUid,
      email: email.trim().toLowerCase(),
      totpEnabled: true,
      totpSecret,
      recoveryCodeHashes,
      failedAttempts: 0,
      lockUntilMs: 0,
    };
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `ownerSecurity/${ownerUid}`);
  }
}

export async function updateRecoveryCodes(params: {
  ownerUid: string;
  recoveryCodeHashes: RecoveryCodeEntry[];
}): Promise<void> {
  const { ownerUid, recoveryCodeHashes } = params;
  try {
    await commitOfflineSafe(
      updateDoc(securityDocRef(ownerUid), {
        recoveryCodeHashes,
        updatedAt: serverTimestamp(),
      }),
      'Regenerate 2FA recovery codes',
    );
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `ownerSecurity/${ownerUid}`);
  }
}

export async function recordTwoFactorFailure(
  ownerUid: string,
  currentAttempts: number,
): Promise<{ failedAttempts: number; lockUntilMs: number }> {
  const nextAttempts = Math.min(100, currentAttempts + 1);
  // Lock verification for 60 seconds after every 5 consecutive invalid codes
  const lockUntilMs = nextAttempts >= 5 && nextAttempts % 5 === 0 ? Date.now() + 60000 : 0;
  try {
    await commitOfflineSafe(
      updateDoc(securityDocRef(ownerUid), {
        failedAttempts: nextAttempts,
        lockUntilMs,
        updatedAt: serverTimestamp(),
      }),
      '2FA failed attempt lock check',
    );
  } catch {
    // non-fatal if offline cache missing
  }
  return { failedAttempts: nextAttempts, lockUntilMs };
}

export async function resetTwoFactorFailures(ownerUid: string): Promise<void> {
  try {
    await commitOfflineSafe(
      updateDoc(securityDocRef(ownerUid), {
        failedAttempts: 0,
        lockUntilMs: 0,
        updatedAt: serverTimestamp(),
      }),
      '2FA verification success',
    );
  } catch {
    // ignore
  }
}

export async function consumeRecoveryCode(
  ownerUid: string,
  entries: RecoveryCodeEntry[],
  matchedIndex: number,
): Promise<RecoveryCodeEntry[]> {
  const next = entries.map((entry, idx) =>
    idx === matchedIndex ? { ...entry, used: true } : entry,
  );
  try {
    await commitOfflineSafe(
      updateDoc(securityDocRef(ownerUid), {
        recoveryCodeHashes: next,
        failedAttempts: 0,
        lockUntilMs: 0,
        updatedAt: serverTimestamp(),
      }),
      'Use 2FA recovery code',
    );
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `ownerSecurity/${ownerUid}`);
  }
  return next;
}

export async function disableOwnerTotp(ownerUid: string): Promise<void> {
  try {
    await commitOfflineSafe(
      updateDoc(securityDocRef(ownerUid), {
        totpEnabled: false,
        totpSecret: '',
        recoveryCodeHashes: [],
        failedAttempts: 0,
        lockUntilMs: 0,
        updatedAt: serverTimestamp(),
      }),
      'Disable Owner 2FA',
    );
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `ownerSecurity/${ownerUid}`);
  }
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

  const tasks: Promise<unknown>[] = [
    commitOfflineSafe(
      setDoc(doc(collection(db, 'ownerChangeLogs')), payload),
      `Governance log: ${input.action}`,
    ),
  ];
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
    tasks.push(
      commitOfflineSafe(
        setDoc(doc(collection(db, 'stores', input.storeId.trim(), 'auditLogs')), storeAudit),
        `Audit mirror: ${input.action}`,
      ),
    );
  }

  try {
    await Promise.race([
      Promise.allSettled(tasks),
      new Promise<void>((resolve) => setTimeout(resolve, 3500)),
    ]);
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
