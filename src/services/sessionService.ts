import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  onSnapshot,
  runTransaction,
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
  isSigningOut,
  trackFirestoreListener,
} from '../lib/firebase';
import { getCurrentDeviceInfo } from '../lib/sessionPolicy';
import { syncManager } from '../lib/syncManager';
import type { SessionSecurityPolicy, UserSessionLock } from '../types/erp';

const SESSION_ID_PREFIX = 'akt_ass_sid_';
const ACTIVITY_KEY_PREFIX = 'akt_ass_last_act_';

function makeSessionId(): string {
  const rand =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().replace(/-/g, '')
      : `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 14)}`;
  return `s_${rand}`.slice(0, 64);
}

export function getOrCreateLocalSessionId(uid: string): string {
  const key = `${SESSION_ID_PREFIX}${uid}`;
  try {
    const existing = localStorage.getItem(key);
    if (existing && /^[a-zA-Z0-9_\-]{8,64}$/.test(existing)) {
      return existing;
    }
    const fresh = makeSessionId();
    localStorage.setItem(key, fresh);
    return fresh;
  } catch {
    return makeSessionId();
  }
}

export function clearLocalSessionId(uid: string): void {
  try {
    localStorage.removeItem(`${SESSION_ID_PREFIX}${uid}`);
    localStorage.removeItem(`${ACTIVITY_KEY_PREFIX}${uid}`);
  } catch {
    // ignore storage errors
  }
}

export function writeSharedActivityTimestamp(uid: string, nowMs: number): void {
  try {
    localStorage.setItem(`${ACTIVITY_KEY_PREFIX}${uid}`, String(nowMs));
  } catch {
    // ignore
  }
}

export function readSharedActivityTimestamp(uid: string): number {
  try {
    const raw = localStorage.getItem(`${ACTIVITY_KEY_PREFIX}${uid}`);
    const n = raw ? Number(raw) : 0;
    return Number.isFinite(n) && n > 0 ? n : 0;
  } catch {
    return 0;
  }
}

export function getActivityStorageKey(uid: string): string {
  return `${ACTIVITY_KEY_PREFIX}${uid}`;
}

export type ClaimSessionResult =
  | { status: 'claimed'; session: UserSessionLock }
  | { status: 'offline_allowed'; session: UserSessionLock }
  | { status: 'blocked'; activeSession: UserSessionLock };

/**
 * Atomically claims the user's single active session lock in userSessions/{uid}.
 * - Allows same-browser reloads (matching sessionId).
 * - Allows reclaiming expired/stale sessions after leaseExpiresAtMs.
 * - Blocks concurrent login on any other device when singleSessionEnabled is true
 *   (unless allowForceTakeover is enabled AND forceTakeover is requested).
 */
export async function claimUserSession(params: {
  uid: string;
  email?: string | null;
  storeId?: string | null;
  policy: SessionSecurityPolicy;
  forceTakeover?: boolean;
}): Promise<ClaimSessionResult> {
  const { uid, email, storeId, policy, forceTakeover = false } = params;
  const sessionId = getOrCreateLocalSessionId(uid);
  const device = getCurrentDeviceInfo();
  const nowMs = Date.now();
  const leaseExpiresAtMs = nowMs + policy.staleReleaseMinutes * 60 * 1000;

  const baseDoc: UserSessionLock = {
    userId: uid,
    sessionId,
    deviceLabel: device.deviceLabel,
    browser: device.browser,
    os: device.os,
    deviceType: device.deviceType,
    loginAtMs: nowMs,
    lastActivityAtMs: nowMs,
    leaseExpiresAtMs,
    idleTimeoutMinutes: policy.idleTimeoutMinutes,
    ...(email?.trim() ? { email: email.trim().slice(0, 120) } : {}),
    ...(storeId?.trim() ? { storeId: storeId.trim().slice(0, 128) } : {}),
  };

  if (!syncManager.isEffectivelyOnline()) {
    return { status: 'offline_allowed', session: baseDoc };
  }

  const ref = doc(db, 'userSessions', uid);
  try {
    return await syncManager.runWithTemporaryNetwork(async () =>
      runTransaction(db, async (tx) => {
        const snap = await tx.get(ref);
        if (snap.exists()) {
          const existing = snap.data() as UserSessionLock;
          const isSameDeviceSession = existing.sessionId === sessionId;
          const isStaleExpired =
            !existing.leaseExpiresAtMs || existing.leaseExpiresAtMs <= nowMs;
          const canForce = forceTakeover && policy.allowForceTakeover;

          if (
            policy.singleSessionEnabled &&
            !isSameDeviceSession &&
            !isStaleExpired &&
            !canForce
          ) {
            return { status: 'blocked', activeSession: existing } as const;
          }

          const updatedPayload: Record<string, unknown> = {
            ...baseDoc,
            loginAtMs: isSameDeviceSession ? existing.loginAtMs || nowMs : nowMs,
            createdAt: existing.createdAt ?? serverTimestamp(),
            updatedAt: serverTimestamp(),
          };
          tx.set(ref, updatedPayload);
          return {
            status: 'claimed',
            session: {
              ...baseDoc,
              loginAtMs: isSameDeviceSession ? existing.loginAtMs || nowMs : nowMs,
            },
          } as const;
        }

        tx.set(ref, {
          ...baseDoc,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
        return { status: 'claimed', session: baseDoc } as const;
      }),
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
    // If offline/unreachable during cold boot, do not lock the cashier out of POS
    if (
      msg.includes('offline') ||
      msg.includes('network') ||
      msg.includes('unavailable') ||
      msg.includes('failed to get document')
    ) {
      return { status: 'offline_allowed', session: baseDoc };
    }
    throw err;
  }
}

export async function heartbeatUserSession(params: {
  uid: string;
  sessionId: string;
  storeId?: string | null;
  policy: SessionSecurityPolicy;
}): Promise<boolean> {
  const { uid, sessionId, storeId, policy } = params;
  if (!auth.currentUser || auth.currentUser.uid !== uid) return false;
  if (!syncManager.isEffectivelyOnline()) return true;

  const ref = doc(db, 'userSessions', uid);
  try {
    const snap = await getDoc(ref);
    if (!snap.exists()) return true;
    const existing = snap.data() as UserSessionLock;
    if (existing.sessionId !== sessionId) {
      return false; // Session was taken over / cleared remotely
    }
    const nowMs = Date.now();
    const leaseExpiresAtMs = nowMs + policy.staleReleaseMinutes * 60 * 1000;
    const payload: Record<string, unknown> = {
      userId: uid,
      sessionId,
      deviceLabel: existing.deviceLabel,
      deviceType: existing.deviceType || 'desktop',
      loginAtMs: existing.loginAtMs || nowMs,
      lastActivityAtMs: nowMs,
      leaseExpiresAtMs,
      idleTimeoutMinutes: policy.idleTimeoutMinutes,
      updatedAt: serverTimestamp(),
    };
    if (existing.email) payload.email = existing.email;
    if (existing.browser) payload.browser = existing.browser;
    if (existing.os) payload.os = existing.os;
    if (storeId?.trim()) payload.storeId = storeId.trim().slice(0, 128);
    else if (existing.storeId) payload.storeId = existing.storeId;

    await updateDoc(ref, payload);
    return true;
  } catch (err) {
    console.warn('Session heartbeat skipped:', err);
    return true;
  }
}

export async function releaseUserSession(uid: string, sessionId?: string): Promise<void> {
  if (!uid) return;
  const localId = sessionId || getOrCreateLocalSessionId(uid);
  try {
    if (auth.currentUser && auth.currentUser.uid === uid && syncManager.isEffectivelyOnline()) {
      const ref = doc(db, 'userSessions', uid);
      const snap = await getDoc(ref);
      if (snap.exists()) {
        const data = snap.data() as UserSessionLock;
        // Only delete the cloud lock if it belongs to THIS device session
        if (!localId || data.sessionId === localId) {
          await deleteDoc(ref);
        }
      }
    }
  } catch (err) {
    console.warn('Could not release remote session lock on logout:', err);
  } finally {
    clearLocalSessionId(uid);
  }
}

export async function forceClearOwnSessionLock(uid: string): Promise<void> {
  if (!uid || !auth.currentUser || auth.currentUser.uid !== uid) return;
  try {
    await deleteDoc(doc(db, 'userSessions', uid));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, `userSessions/${uid}`);
  }
}

export function subscribeUserSession(
  uid: string,
  onUpdate: (session: UserSessionLock | null) => void,
): () => void {
  const ref = doc(db, 'userSessions', uid);
  return trackFirestoreListener(
    onSnapshot(
      ref,
      (snap) => {
        if (!snap.exists()) {
          onUpdate(null);
          return;
        }
        onUpdate(snap.data() as UserSessionLock);
      },
      (err) => {
        if (isSigningOut() || !auth.currentUser) return;
        console.warn('Session lock listener warning:', err);
      },
    ),
  );
}

export async function saveSessionPolicy(
  storeId: string,
  policy: SessionSecurityPolicy,
): Promise<void> {
  const path = `stores/${storeId}`;
  try {
    await commitOfflineSafe(
      updateDoc(doc(db, 'stores', storeId), {
        sessionPolicy: policy,
        updatedAt: serverTimestamp(),
      }),
      'Update Session Security Policy',
    );
    await commitOfflineSafe(
      setDoc(doc(collection(db, 'stores', storeId, 'auditLogs')), {
        ownerId: storeId,
        action: 'UPDATE',
        entity: 'session_policy',
        summary: `Updated Session Policy (single=${policy.singleSessionEnabled}, idle=${policy.idleTimeoutMinutes}m, warn=${policy.warningBeforeLogoutMinutes}m, forceTakeover=${policy.allowForceTakeover})`.slice(0, 300),
        actorEmail: (auth.currentUser?.email || '').slice(0, 120),
        createdAt: serverTimestamp(),
      }),
      'Audit: update session policy',
    );
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

/**
 * Lightweight pre-bootstrap policy read so concurrent logins are blocked
 * BEFORE attaching heavy store subcollection listeners.
 */
export async function fetchStoreSessionPolicy(
  storeId: string,
): Promise<Partial<SessionSecurityPolicy> | null> {
  if (!storeId || !syncManager.isEffectivelyOnline()) return null;
  try {
    const snap = await getDoc(doc(db, 'stores', storeId));
    if (!snap.exists()) return null;
    const data = snap.data() as { sessionPolicy?: Partial<SessionSecurityPolicy> };
    return data.sessionPolicy ?? null;
  } catch {
    return null;
  }
}
