import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  limit,
  onSnapshot,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  updateDoc,
  writeBatch,
} from 'firebase/firestore';
import {
  OperationType,
  auth,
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
const PLATFORM_POLICY_COL = 'platformSettings';
const PLATFORM_SESSION_DOC = 'sessionPolicy';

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
 * Policy is strictly governed by the POS App Owner (/platformSettings/sessionPolicy).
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
      return false;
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

export interface AdminReleaseSessionMeta {
  storeId?: string;
  targetUserEmail?: string;
  adminEmail?: string | null;
  reason?: string;
}

/**
 * POS App Owner (Platform Admin) ONLY: force-release any tenant/user active session lock
 * and record an immutable governance audit log in ownerChangeLogs.
 */
export async function adminReleaseUserSession(
  targetUserUid: string,
  meta?: AdminReleaseSessionMeta,
): Promise<void> {
  if (!targetUserUid) return;
  const actorUid = auth.currentUser?.uid;
  const adminEmailClean = (meta?.adminEmail || auth.currentUser?.email || '').trim().toLowerCase().slice(0, 120);
  const rawReason = (meta?.reason || 'Admin force-released active session lock.').trim();
  const cleanReason = (rawReason.length >= 5 ? rawReason : 'Admin force-released active session lock.').slice(0, 500);
  const targetLabel = (meta?.targetUserEmail || targetUserUid).trim().slice(0, 140);
  try {
    const batch = writeBatch(db);
    batch.delete(doc(db, 'userSessions', targetUserUid));
    if (actorUid) {
      batch.set(doc(collection(db, 'ownerChangeLogs')), {
        ownerUid: actorUid,
        ...(meta?.storeId ? { storeId: meta.storeId } : {}),
        action: 'FORCE_RELEASE_USER_SESSION',
        severity: 'critical',
        entity: 'userSessions',
        target: targetLabel,
        comment: cleanReason,
        beforeAfter: `session=${targetUserUid} → REVOKED`,
        ...(adminEmailClean ? { actorEmail: adminEmailClean } : {}),
        createdAt: serverTimestamp(),
      });
    }
    await batch.commit();
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, `userSessions/${targetUserUid}`);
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

/**
 * POS App Owner (Platform Admin) ONLY: live monitor of all active logged-in sessions.
 */
export function subscribeAllActiveUserSessions(
  onUpdate: (sessions: UserSessionLock[]) => void,
): () => void {
  const q = query(collection(db, 'userSessions'), limit(250));
  return trackFirestoreListener(
    onSnapshot(
      q,
      (snap) => {
        const list = snap.docs
          .map((d) => ({ ...(d.data() as UserSessionLock), userId: d.id }))
          .sort((a, b) => (b.lastActivityAtMs || 0) - (a.lastActivityAtMs || 0));
        onUpdate(list);
      },
      (err) => {
        if (isSigningOut() || !auth.currentUser) return;
        console.warn('Could not load active user sessions:', err);
      },
    ),
  );
}

/**
 * Reads the global App Owner session policy (/platformSettings/sessionPolicy).
 * Tenants can read this to enforce it, but CANNOT modify it.
 */
export async function fetchPlatformSessionPolicy(): Promise<Partial<SessionSecurityPolicy> | null> {
  if (!syncManager.isEffectivelyOnline()) return null;
  try {
    const snap = await getDoc(doc(db, PLATFORM_POLICY_COL, PLATFORM_SESSION_DOC));
    if (!snap.exists()) return null;
    return snap.data() as Partial<SessionSecurityPolicy>;
  } catch {
    return null;
  }
}

export function subscribePlatformSessionPolicy(
  onUpdate: (policy: Partial<SessionSecurityPolicy> | null) => void,
): () => void {
  const ref = doc(db, PLATFORM_POLICY_COL, PLATFORM_SESSION_DOC);
  return trackFirestoreListener(
    onSnapshot(
      ref,
      (snap) => {
        onUpdate(snap.exists() ? (snap.data() as Partial<SessionSecurityPolicy>) : null);
      },
      (err) => {
        if (isSigningOut() || !auth.currentUser) return;
        console.warn('Could not subscribe to platform session policy:', err);
      },
    ),
  );
}

/**
 * POS App Owner (Platform Admin) ONLY: saves the global session security policy
 * and writes an immutable governance audit log in ownerChangeLogs.
 */
export async function savePlatformSessionPolicy(
  policy: SessionSecurityPolicy,
  adminEmail?: string | null,
): Promise<void> {
  const path = `${PLATFORM_POLICY_COL}/${PLATFORM_SESSION_DOC}`;
  const ownerUid = auth.currentUser?.uid;
  if (!ownerUid) {
    throw new Error('Authentication required.');
  }
  const emailClean = (adminEmail || auth.currentUser?.email || '').slice(0, 120);
  try {
    await setDoc(doc(db, PLATFORM_POLICY_COL, PLATFORM_SESSION_DOC), {
      singleSessionEnabled: policy.singleSessionEnabled,
      blockMultipleTabs: policy.blockMultipleTabs,
      allowForceTakeover: policy.allowForceTakeover,
      idleTimeoutMinutes: policy.idleTimeoutMinutes,
      warningBeforeLogoutMinutes: policy.warningBeforeLogoutMinutes,
      staleReleaseMinutes: policy.staleReleaseMinutes,
      heartbeatIntervalMinutes: policy.heartbeatIntervalMinutes,
      lockOnWarning: policy.lockOnWarning,
      showActiveDeviceDetails: policy.showActiveDeviceDetails,
      enforceForOwners: policy.enforceForOwners,
      ...(emailClean ? { updatedByEmail: emailClean } : {}),
      updatedAt: serverTimestamp(),
    });
    await setDoc(doc(collection(db, 'ownerChangeLogs')), {
      ownerUid,
      action: 'UPDATE_PLATFORM_SESSION_POLICY',
      severity: 'critical',
      entity: 'platformSettings',
      target: 'Global Session Policy',
      comment: `Updated global session rules (single=${policy.singleSessionEnabled}, idle=${policy.idleTimeoutMinutes}m, warn=${policy.warningBeforeLogoutMinutes}m, forceTakeover=${policy.allowForceTakeover}, singleTab=${policy.blockMultipleTabs})`.slice(0, 500),
      ...(emailClean ? { actorEmail: emailClean } : {}),
      createdAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}
