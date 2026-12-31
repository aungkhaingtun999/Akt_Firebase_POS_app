import {
  collection,
  doc,
  getDocFromCache,
  getDocFromServer,
  runTransaction,
  serverTimestamp,
  setDoc,
} from 'firebase/firestore';
import {
  OperationType,
  auth,
  commitOfflineSafe,
  db,
  handleFirestoreError,
} from '../lib/firebase';
import { computeProgressiveLockMs } from '../lib/securityRateLimit';
import { isPlatformAdminEmail } from '../lib/saas';
import { syncManager } from '../lib/syncManager';
import {
  findMatchingRecoveryCodeIndex,
  isTotpStepReplay,
  verifyTotpCodeWithStep,
  type RecoveryCodeEntry,
} from '../lib/totp';
import type { OwnerChangeLog, OwnerSecurityConfig } from '../types/erp';

const TWO_FA_HINT_PREFIX = 'akt_ass_2fa_enrolled_';

function securityDocRef(ownerUid: string) {
  return doc(db, 'ownerSecurity', ownerUid);
}

function assertCurrentUidMatches(ownerUid: string): void {
  const currentUid = auth.currentUser?.uid;
  if (!ownerUid || !currentUid || currentUid !== ownerUid) {
    throw new Error('Unauthorized: 2FA security actions are strictly bound to your signed-in UID.');
  }
}

export function setTwoFactorEnrollmentHint(ownerUid: string, enabled: boolean): void {
  if (!ownerUid || typeof localStorage === 'undefined') return;
  try {
    if (enabled) {
      localStorage.setItem(`${TWO_FA_HINT_PREFIX}${ownerUid}`, '1');
    } else {
      localStorage.removeItem(`${TWO_FA_HINT_PREFIX}${ownerUid}`);
    }
  } catch {
    // ignore storage errors
  }
}

export function hasTwoFactorEnrollmentHint(ownerUid: string): boolean {
  if (!ownerUid || typeof localStorage === 'undefined') return false;
  try {
    return localStorage.getItem(`${TWO_FA_HINT_PREFIX}${ownerUid}`) === '1';
  } catch {
    return false;
  }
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
  let snap;
  if (!syncManager.isEffectivelyOnline()) {
    snap = await withTimeout(getDocFromCache(ref), 3000);
  } else {
    try {
      // Always prefer fresh server state so replay counters and lockout timestamps cannot be bypassed via stale cache
      snap = await withTimeout(getDocFromServer(ref), 5000);
    } catch (err) {
      try {
        snap = await withTimeout(getDocFromCache(ref), 2500);
      } catch {
        throw err;
      }
    }
  }
  if (!snap.exists()) {
    setTwoFactorEnrollmentHint(ownerUid, false);
    return null;
  }
  const cfg = { id: snap.id, ...(snap.data() as Omit<OwnerSecurityConfig, 'id'>) };
  setTwoFactorEnrollmentHint(ownerUid, Boolean(cfg.totpEnabled));
  return cfg;
}

export async function enableOwnerTotp(params: {
  ownerUid: string;
  email: string;
  totpSecret: string;
  recoveryCodeHashes: RecoveryCodeEntry[];
  recoverySetId: string;
  initialVerifiedStep: number;
  isExistingDoc: boolean;
}): Promise<OwnerSecurityConfig> {
  const {
    ownerUid,
    email,
    totpSecret,
    recoveryCodeHashes,
    recoverySetId,
    initialVerifiedStep,
    isExistingDoc,
  } = params;
  assertCurrentUidMatches(ownerUid);
  if (!totpSecret || totpSecret.length < 32) {
    throw new Error('Generated TOTP secret did not meet the 160-bit minimum length.');
  }
  const cleanEmail = email.trim().toLowerCase().slice(0, 120);
  const nowMs = Date.now();
  const ref = securityDocRef(ownerUid);

  try {
    if (isExistingDoc) {
      await runTransaction(db, async (tx) => {
        const snap = await tx.get(ref);
        if (!snap.exists()) {
          tx.set(ref, {
            ownerUid,
            email: cleanEmail,
            totpEnabled: true,
            totpSecret,
            recoveryCodeHashes,
            recoverySetId,
            usedRecoveryCount: 0,
            lastUsedTotpStep: initialVerifiedStep,
            lastVerifiedAtMs: nowMs,
            lastAttemptAtMs: nowMs,
            failedAttempts: 0,
            lockUntilMs: 0,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
          return;
        }
        const cur = snap.data() as Partial<OwnerSecurityConfig>;
        if ((cur.lockUntilMs ?? 0) > nowMs) {
          const waitSec = Math.ceil(((cur.lockUntilMs ?? 0) - nowMs) / 1000);
          throw new Error(`Security verification is temporarily locked. Retry in ${waitSec}s.`);
        }
        if (cur.totpSecret && cur.totpSecret === totpSecret) {
          throw new Error('Re-keying requires a newly generated unique TOTP secret.');
        }
        tx.update(ref, {
          totpEnabled: true,
          totpSecret,
          recoveryCodeHashes,
          recoverySetId,
          usedRecoveryCount: 0,
          lastUsedTotpStep: initialVerifiedStep,
          lastVerifiedAtMs: nowMs,
          lastAttemptAtMs: nowMs,
          failedAttempts: 0,
          lockUntilMs: 0,
          updatedAt: serverTimestamp(),
        });
      });
    } else {
      await setDoc(ref, {
        ownerUid,
        email: cleanEmail,
        totpEnabled: true,
        totpSecret,
        recoveryCodeHashes,
        recoverySetId,
        usedRecoveryCount: 0,
        lastUsedTotpStep: initialVerifiedStep,
        lastVerifiedAtMs: nowMs,
        lastAttemptAtMs: nowMs,
        failedAttempts: 0,
        lockUntilMs: 0,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
    setTwoFactorEnrollmentHint(ownerUid, true);
    return {
      id: ownerUid,
      ownerUid,
      email: cleanEmail,
      totpEnabled: true,
      totpSecret,
      recoveryCodeHashes,
      recoverySetId,
      usedRecoveryCount: 0,
      lastUsedTotpStep: initialVerifiedStep,
      lastVerifiedAtMs: nowMs,
      lastAttemptAtMs: nowMs,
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
  recoverySetId: string;
}): Promise<void> {
  const { ownerUid, recoveryCodeHashes, recoverySetId } = params;
  assertCurrentUidMatches(ownerUid);
  const nowMs = Date.now();
  try {
    await runTransaction(db, async (tx) => {
      const ref = securityDocRef(ownerUid);
      const snap = await tx.get(ref);
      if (!snap.exists()) {
        throw new Error('2FA configuration not found.');
      }
      const cur = snap.data() as Partial<OwnerSecurityConfig>;
      if ((cur.lockUntilMs ?? 0) > nowMs) {
        const waitSec = Math.ceil(((cur.lockUntilMs ?? 0) - nowMs) / 1000);
        throw new Error(`Security verification is temporarily locked. Retry in ${waitSec}s.`);
      }
      if (!cur.totpEnabled) {
        throw new Error('Enable 2FA before regenerating recovery codes.');
      }
      tx.update(ref, {
        recoveryCodeHashes,
        recoverySetId,
        usedRecoveryCount: 0,
        updatedAt: serverTimestamp(),
      });
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `ownerSecurity/${ownerUid}`);
  }
}

export async function recordTwoFactorFailure(
  ownerUid: string,
): Promise<{ failedAttempts: number; lockUntilMs: number }> {
  assertCurrentUidMatches(ownerUid);
  const nowMs = Date.now();
  try {
    return await runTransaction(db, async (tx) => {
      const ref = securityDocRef(ownerUid);
      const snap = await tx.get(ref);
      if (!snap.exists()) {
        return { failedAttempts: 1, lockUntilMs: 0 };
      }
      const cur = snap.data() as Partial<OwnerSecurityConfig>;
      const nextAttempts = Math.min(100, (cur.failedAttempts ?? 0) + 1);
      const computedLock = computeProgressiveLockMs(nextAttempts, nowMs);
      const nextLockUntil = Math.max(cur.lockUntilMs ?? 0, computedLock);
      tx.update(ref, {
        failedAttempts: nextAttempts,
        lockUntilMs: nextLockUntil,
        lastAttemptAtMs: nowMs,
        updatedAt: serverTimestamp(),
      });
      return { failedAttempts: nextAttempts, lockUntilMs: nextLockUntil };
    });
  } catch (err) {
    console.warn('Could not persist 2FA failure counter:', err);
    return { failedAttempts: 1, lockUntilMs: 0 };
  }
}

export type TwoFactorVerifyOutcome =
  | { status: 'ok'; config: OwnerSecurityConfig }
  | { status: 'locked'; failedAttempts: number; lockUntilMs: number }
  | { status: 'replay'; failedAttempts: number; lockUntilMs: number }
  | { status: 'invalid'; failedAttempts: number; lockUntilMs: number };

/**
 * Atomically verifies a TOTP code against the latest server document for `ownerUid`,
 * enforces lockout window and strict monotonic step replay protection, and commits the
 * accepted step so the same 6-digit code cannot be reused.
 */
export async function verifyAndConsumeTotpStep(
  ownerUid: string,
  codeInput: string,
): Promise<TwoFactorVerifyOutcome> {
  assertCurrentUidMatches(ownerUid);
  const ref = securityDocRef(ownerUid);
  const nowMs = Date.now();

  return runTransaction(db, async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists()) {
      throw new Error('2FA security record not found for your account.');
    }
    const cur = { id: snap.id, ...(snap.data() as Omit<OwnerSecurityConfig, 'id'>) };
    if (!cur.totpEnabled || !cur.totpSecret) {
      throw new Error('2FA is not currently enabled on this account.');
    }
    if ((cur.lockUntilMs ?? 0) > nowMs) {
      return {
        status: 'locked' as const,
        failedAttempts: cur.failedAttempts ?? 0,
        lockUntilMs: cur.lockUntilMs ?? 0,
      };
    }

    const { valid, matchedStep } = await verifyTotpCodeWithStep(cur.totpSecret, codeInput, {
      nowMs,
    });
    if (!valid || matchedStep === null) {
      const nextAttempts = Math.min(100, (cur.failedAttempts ?? 0) + 1);
      const nextLockUntil = Math.max(cur.lockUntilMs ?? 0, computeProgressiveLockMs(nextAttempts, nowMs));
      tx.update(ref, {
        failedAttempts: nextAttempts,
        lockUntilMs: nextLockUntil,
        lastAttemptAtMs: nowMs,
        updatedAt: serverTimestamp(),
      });
      return { status: 'invalid' as const, failedAttempts: nextAttempts, lockUntilMs: nextLockUntil };
    }

    if (isTotpStepReplay(matchedStep, cur.lastUsedTotpStep)) {
      const nextAttempts = Math.min(100, (cur.failedAttempts ?? 0) + 1);
      const nextLockUntil = Math.max(cur.lockUntilMs ?? 0, computeProgressiveLockMs(nextAttempts, nowMs));
      tx.update(ref, {
        failedAttempts: nextAttempts,
        lockUntilMs: nextLockUntil,
        lastAttemptAtMs: nowMs,
        updatedAt: serverTimestamp(),
      });
      return { status: 'replay' as const, failedAttempts: nextAttempts, lockUntilMs: nextLockUntil };
    }

    tx.update(ref, {
      lastUsedTotpStep: matchedStep,
      lastVerifiedAtMs: nowMs,
      lastAttemptAtMs: nowMs,
      failedAttempts: 0,
      lockUntilMs: 0,
      updatedAt: serverTimestamp(),
    });

    return {
      status: 'ok' as const,
      config: {
        ...cur,
        lastUsedTotpStep: matchedStep,
        lastVerifiedAtMs: nowMs,
        lastAttemptAtMs: nowMs,
        failedAttempts: 0,
        lockUntilMs: 0,
      },
    };
  });
}

/**
 * Atomically verifies and consumes a single-use UID-bound recovery code inside a Firestore
 * transaction so concurrent submissions can never reuse the same recovery code.
 */
export async function consumeRecoveryCodeAtomic(
  ownerUid: string,
  inputCode: string,
): Promise<TwoFactorVerifyOutcome> {
  assertCurrentUidMatches(ownerUid);
  const ref = securityDocRef(ownerUid);
  const nowMs = Date.now();

  return runTransaction(db, async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists()) {
      throw new Error('2FA security record not found for your account.');
    }
    const cur = { id: snap.id, ...(snap.data() as Omit<OwnerSecurityConfig, 'id'>) };
    if (!cur.totpEnabled) {
      throw new Error('2FA is not currently enabled on this account.');
    }
    if ((cur.lockUntilMs ?? 0) > nowMs) {
      return {
        status: 'locked' as const,
        failedAttempts: cur.failedAttempts ?? 0,
        lockUntilMs: cur.lockUntilMs ?? 0,
      };
    }

    const entries = cur.recoveryCodeHashes ?? [];
    const matchedIdx = await findMatchingRecoveryCodeIndex(inputCode, entries, ownerUid);
    if (matchedIdx === -1) {
      const nextAttempts = Math.min(100, (cur.failedAttempts ?? 0) + 1);
      const nextLockUntil = Math.max(cur.lockUntilMs ?? 0, computeProgressiveLockMs(nextAttempts, nowMs));
      tx.update(ref, {
        failedAttempts: nextAttempts,
        lockUntilMs: nextLockUntil,
        lastAttemptAtMs: nowMs,
        updatedAt: serverTimestamp(),
      });
      return { status: 'invalid' as const, failedAttempts: nextAttempts, lockUntilMs: nextLockUntil };
    }

    const nextEntries = entries.map((entry, idx) =>
      idx === matchedIdx ? { ...entry, used: true, usedAtMs: nowMs } : entry,
    );
    const nextUsedCount = (cur.usedRecoveryCount ?? 0) + 1;
    tx.update(ref, {
      recoveryCodeHashes: nextEntries,
      usedRecoveryCount: nextUsedCount,
      lastVerifiedAtMs: nowMs,
      lastAttemptAtMs: nowMs,
      failedAttempts: 0,
      lockUntilMs: 0,
      updatedAt: serverTimestamp(),
    });

    return {
      status: 'ok' as const,
      config: {
        ...cur,
        recoveryCodeHashes: nextEntries,
        usedRecoveryCount: nextUsedCount,
        lastVerifiedAtMs: nowMs,
        lastAttemptAtMs: nowMs,
        failedAttempts: 0,
        lockUntilMs: 0,
      },
    };
  });
}

export async function disableOwnerTotp(ownerUid: string): Promise<void> {
  assertCurrentUidMatches(ownerUid);
  const nowMs = Date.now();
  try {
    await runTransaction(db, async (tx) => {
      const ref = securityDocRef(ownerUid);
      const snap = await tx.get(ref);
      if (!snap.exists()) return;
      const cur = snap.data() as Partial<OwnerSecurityConfig>;
      if ((cur.lockUntilMs ?? 0) > nowMs) {
        const waitSec = Math.ceil(((cur.lockUntilMs ?? 0) - nowMs) / 1000);
        throw new Error(`Security verification is temporarily locked. Retry in ${waitSec}s.`);
      }
      tx.update(ref, {
        totpEnabled: false,
        totpSecret: '',
        recoveryCodeHashes: [],
        recoverySetId: '',
        usedRecoveryCount: 0,
        lastUsedTotpStep: 0,
        failedAttempts: 0,
        lockUntilMs: 0,
        updatedAt: serverTimestamp(),
      });
    });
    setTwoFactorEnrollmentHint(ownerUid, false);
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
  // Mirror critical tenant actions into store auditLogs when storeId is present.
  // Skip for Platform Admin because store subcollection rules intentionally deny
  // Platform Admin writes (!isPlatformAdmin()); ownerChangeLogs already captures them immutably.
  if (input.storeId?.trim() && !isPlatformAdminEmail(auth.currentUser?.email)) {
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
