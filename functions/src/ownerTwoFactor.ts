import { randomBytes } from "node:crypto";
import { getApps, initializeApp } from "firebase-admin/app";
import { FieldValue, getFirestore } from "firebase-admin/firestore";
import { HttpsError, onCall, type CallableRequest } from "firebase-functions/v2/https";
import {
  base32Decode,
  base32Encode,
  makeRecoveryCodes,
  hasActivePendingEnrollment,
  isRecentOwnerAuthentication,
  matchRecoveryCode,
  verifyTotp,
  type RecoveryEntry,
} from "./ownerTwoFactorCore.js";

const adminApp = getApps()[0] ?? initializeApp();
const db = getFirestore(adminApp);
const PUBLIC_COLLECTION = "ownerSecurity";
const PRIVATE_COLLECTION = "ownerSecurityPrivate";
const SESSION_TTL_MS = 15 * 60 * 1000;
const PENDING_TTL_MS = 10 * 60 * 1000;
const LOCK_DURATION_MS = 60 * 1000;
const MAX_ATTEMPTS = 5;

type PublicSecurity = {
  ownerUid: string;
  email: string;
  totpEnabled: boolean;
  recoveryCodesRemaining?: number;
  failedAttempts: number;
  lockUntilMs: number;
  createdAt?: unknown;
  updatedAt?: unknown;
  verifiedSessions?: Record<string, number>;
};

function requireVerifiedOwner(request: CallableRequest<unknown>): string {
  const authenticated = request.auth;
  if (!authenticated?.uid) {
    throw new HttpsError("unauthenticated", "Sign in before using Owner security.");
  }
  if (authenticated.token.email_verified !== true) {
    throw new HttpsError("permission-denied", "A verified account is required for Owner security.");
  }
  return authenticated.uid;
}
async function requirePlatformOwner(request: CallableRequest<unknown>): Promise<string> {
  const uid = requireVerifiedOwner(request);
  const authorization = await db.collection("platformAdminAuthorizations").doc(uid).get();
  const data = authorization.data();
  if (
    !authorization.exists
    || data?.ownerUid !== uid
    || data?.role !== "platform_owner"
    || data?.active !== true
  ) {
    throw new HttpsError("permission-denied", "An active trusted Platform Owner authorization is required.");
  }
  return uid;
}

function requireAuthTime(request: CallableRequest<unknown>): number {
  const authTime = Number(request.auth?.token.auth_time ?? 0);
  if (!Number.isSafeInteger(authTime) || authTime <= 0) {
    throw new HttpsError("unauthenticated", "The authenticated session is missing a valid auth_time.");
  }
  return authTime;
}

function buildVerifiedSessions(
  current: Record<string, number> | undefined,
  authTime: number,
  expiresAtMs: number,
  now: number,
): Record<string, number> {
  const active = Object.entries(current ?? {})
    .filter(([key, expiry]) => /^\d+$/.test(key) && Number.isFinite(expiry) && expiry > now)
    .sort((a, b) => Number(a[0]) - Number(b[0]))
    .slice(-9);
  const result: Record<string, number> = {};
  for (const [key, expiry] of active) result[key] = expiry;
  result[String(authTime)] = expiresAtMs;
  return result;
}

export const getOwnerTwoFactorSessionStatus = onCall({ maxInstances: 20 }, async (request) => {
  const uid = await requirePlatformOwner(request);
  const authTime = requireAuthTime(request);
  const snapshot = await db.collection(PUBLIC_COLLECTION).doc(uid).get();
  const publicData = snapshot.data() as PublicSecurity | undefined;
  const expiresAtMs = Number(publicData?.verifiedSessions?.[String(authTime)] || 0);
  return {
    verified: snapshot.exists && publicData?.totpEnabled === true && expiresAtMs > Date.now(),
    expiresAtMs,
  };
});

function validateCode(code: unknown): string {
  if (typeof code !== "string" || code.length > 64 || code.trim().length < 6) {
    throw new HttpsError("invalid-argument", "Enter a valid authenticator or recovery code.");
  }
  return code.trim();
}

export const migrateOwnerTwoFactorState = onCall({ maxInstances: 10 }, async (request) => {
  const uid = await requirePlatformOwner(request);
  const publicRef = db.collection(PUBLIC_COLLECTION).doc(uid);
  const privateRef = db.collection(PRIVATE_COLLECTION).doc(uid);

  return db.runTransaction(async (transaction) => {
    const [publicSnap, privateSnap] = await Promise.all([
      transaction.get(publicRef),
      transaction.get(privateRef),
    ]);
    if (!publicSnap.exists) return { migrated: false };
    const publicData = publicSnap.data() ?? {};
    const privateData = privateSnap.data() ?? {};
    if (publicData.ownerUid !== uid || (privateSnap.exists && privateData.ownerUid !== uid)) {
      throw new HttpsError("permission-denied", "Owner security identity does not match the authenticated account.");
    }
    const hasLegacySecret = typeof publicData.totpSecret === "string" && publicData.totpSecret.length > 0;
    const hasLegacyRecovery = Array.isArray(publicData.recoveryCodeHashes);
    if (!hasLegacySecret && !hasLegacyRecovery) return { migrated: false };

    if (publicData.totpEnabled === true) {
      const secret = typeof privateData.totpSecret === "string" && privateData.totpSecret.length > 0
        ? privateData.totpSecret
        : publicData.totpSecret;
      const privateRecoveryEntries = Array.isArray(privateData.recoveryCodeHashes)
        ? privateData.recoveryCodeHashes
        : [];
      const publicRecoveryEntries = Array.isArray(publicData.recoveryCodeHashes)
        ? publicData.recoveryCodeHashes
        : [];
      // Preserve legacy recovery codes when the private record exists but has no entries.
      const recoveryEntries = privateRecoveryEntries.length > 0
        ? privateRecoveryEntries
        : publicRecoveryEntries;
      const validSecret = typeof secret === "string"
        && secret.length >= 16
        && secret.length <= 128
        && base32Decode(secret).length >= 16;
      const validRecoveryEntries = recoveryEntries.length <= 16
        && recoveryEntries.every((entry: unknown) => {
          if (!entry || typeof entry !== "object") return false;
          const candidate = entry as Record<string, unknown>;
          const validAlgorithm = candidate.algorithm === undefined
            || candidate.algorithm === "sha256-v1"
            || candidate.algorithm === "scrypt-v1";
          return typeof candidate.salt === "string"
            && /^(?:[a-f0-9]{24}|[a-f0-9]{32})$/i.test(candidate.salt)
            && typeof candidate.hash === "string"
            && /^[a-f0-9]{64}$/i.test(candidate.hash)
            && typeof candidate.used === "boolean"
            && validAlgorithm;
        });
      if (!validSecret || !validRecoveryEntries) {
        throw new HttpsError("failed-precondition", "Legacy Owner 2FA data is incomplete. Access remains locked pending secure recovery.");
      }
      const normalizedRecoveryEntries = (recoveryEntries as RecoveryEntry[]).map((entry) => ({
        ...entry,
        algorithm: entry.algorithm ?? (entry.salt.length === 24 ? "sha256-v1" as const : "scrypt-v1" as const),
      }));
      transaction.set(privateRef, {
        ownerUid: uid,
        totpSecret: secret,
        recoveryCodeHashes: normalizedRecoveryEntries,
        lastTotpStep: Number(privateData.lastTotpStep ?? -1),
        updatedAt: FieldValue.serverTimestamp(),
      }, { merge: true });
      transaction.update(publicRef, {
        totpSecret: FieldValue.delete(),
        recoveryCodeHashes: FieldValue.delete(),
        recoveryCodesRemaining: normalizedRecoveryEntries.filter((entry) => entry.used === false).length,
        updatedAt: FieldValue.serverTimestamp(),
      });
    } else {
      transaction.delete(privateRef);
      transaction.update(publicRef, {
        totpSecret: FieldValue.delete(),
        recoveryCodeHashes: FieldValue.delete(),
        recoveryCodesRemaining: 0,
        updatedAt: FieldValue.serverTimestamp(),
      });
    }
    return { migrated: true };
  });
});

export const beginOwnerTotpEnrollment = onCall({ maxInstances: 10 }, async (request) => {
  const uid = await requirePlatformOwner(request);
  const publicRef = db.collection(PUBLIC_COLLECTION).doc(uid);
  const privateRef = db.collection(PRIVATE_COLLECTION).doc(uid);
  const authTime = requireAuthTime(request);
  const now = Date.now();
  // Enrollment can only be initiated from a recently authenticated Owner session.
  // This prevents an old, unattended Firebase session from minting a new secret.
  if (!isRecentOwnerAuthentication(authTime, now)) {
    throw new HttpsError("unauthenticated", "Re-authenticate before starting Owner 2FA enrollment.");
  }

  const secret = base32Encode(randomBytes(20));
  const { plainCodes, entries } = makeRecoveryCodes();
  const expiresAtMs = now + PENDING_TTL_MS;
  await db.runTransaction(async (transaction) => {
    const [latestPublic, latestPrivate] = await Promise.all([
      transaction.get(publicRef),
      transaction.get(privateRef),
    ]);
    if (latestPublic.exists && latestPublic.get("totpEnabled") === true) {
      throw new HttpsError("failed-precondition", "Owner 2FA is already enabled. Verify the current authenticator before changing it.");
    }
    const pendingExpiry = Number(latestPrivate.get("pendingExpiresAtMs") || 0);
    const hasPendingSecret = typeof latestPrivate.get("pendingTotpSecret") === "string"
      && latestPrivate.get("pendingTotpSecret").length >= 16;
    if (hasActivePendingEnrollment(hasPendingSecret, pendingExpiry, now)) {
      throw new HttpsError("failed-precondition", "An Owner 2FA enrollment is already active. Complete it or wait for it to expire.");
    }
    transaction.set(privateRef, {
      ownerUid: uid,
      pendingTotpSecret: secret,
      pendingRecoveryCodeHashes: entries,
      pendingExpiresAtMs: expiresAtMs,
      pendingFailedAttempts: 0,
      pendingLockUntilMs: 0,
      updatedAt: FieldValue.serverTimestamp(),
    }, { merge: true });
  });

  return { totpSecret: secret, recoveryCodes: plainCodes, expiresAtMs };
});

export const beginOwnerTotpRekey = onCall({ maxInstances: 10 }, async (request) => {
  const uid = await requirePlatformOwner(request);
  const authTime = requireAuthTime(request);
  const now = Date.now();
  // Re-key changes the enrolled authenticator, so require a fresh Firebase
  // sign-in as well as the current TOTP proof.
  if (!isRecentOwnerAuthentication(authTime, now)) {
    throw new HttpsError("unauthenticated", "Re-authenticate before changing the Owner authenticator.");
  }
  const code = validateCode(request.data?.currentCode);
  const publicRef = db.collection(PUBLIC_COLLECTION).doc(uid);
  const privateRef = db.collection(PRIVATE_COLLECTION).doc(uid);
  let setup: { totpSecret: string; recoveryCodes: string[]; expiresAtMs: number } | null = null;

  const result = await db.runTransaction(async (transaction) => {
    const [publicSnap, privateSnap] = await Promise.all([
      transaction.get(publicRef),
      transaction.get(privateRef),
    ]);
    const publicData = publicSnap.data() as PublicSecurity | undefined;
    const privateData = privateSnap.data() ?? {};
    if (!publicSnap.exists || publicData?.totpEnabled !== true || !privateSnap.exists || typeof privateData.totpSecret !== 'string') {
      throw new HttpsError("failed-precondition", "Owner 2FA is not configured.");
    }
    const pendingExpiry = Number(privateData.pendingExpiresAtMs || 0);
    const hasPendingSecret = typeof privateData.pendingTotpSecret === "string"
      && privateData.pendingTotpSecret.length >= 16;
    if (hasActivePendingEnrollment(hasPendingSecret, pendingExpiry, now)) {
      throw new HttpsError("failed-precondition", "An Owner authenticator change is already active. Complete it or wait for it to expire.");
    }
    const failedAttempts = Number(publicData.failedAttempts || 0);
    const lockUntilMs = Number(publicData.lockUntilMs || 0);
    if (lockUntilMs > now) return { started: false, failedAttempts, lockUntilMs };

    const step = verifyTotp(String(privateData.totpSecret || ""), code, now);
    if (step === null || step <= Number(privateData.lastTotpStep ?? -1)) {
      const attempts = Math.min(100, failedAttempts + 1);
      const nextLock = attempts >= MAX_ATTEMPTS && attempts % MAX_ATTEMPTS === 0 ? now + LOCK_DURATION_MS : 0;
      transaction.update(publicRef, { failedAttempts: attempts, lockUntilMs: nextLock, updatedAt: FieldValue.serverTimestamp() });
      return { started: false, failedAttempts: attempts, lockUntilMs: nextLock };
    }

    const secret = base32Encode(randomBytes(20));
    const generated = makeRecoveryCodes();
    const expiresAtMs = now + PENDING_TTL_MS;
    setup = { totpSecret: secret, recoveryCodes: generated.plainCodes, expiresAtMs };
    transaction.set(privateRef, {
      pendingTotpSecret: secret,
      pendingRecoveryCodeHashes: generated.entries,
      pendingExpiresAtMs: expiresAtMs,
      pendingFailedAttempts: 0,
      pendingLockUntilMs: 0,
      lastTotpStep: step,
      updatedAt: FieldValue.serverTimestamp(),
    }, { merge: true });
    transaction.update(publicRef, { failedAttempts: 0, lockUntilMs: 0, updatedAt: FieldValue.serverTimestamp() });
    return { started: true, failedAttempts: 0, lockUntilMs: 0 };
  });

  const enrollment = setup as { totpSecret: string; recoveryCodes: string[]; expiresAtMs: number } | null;
  if (!result.started || enrollment === null) return result;
  return { ...result, ...enrollment };
});

export const confirmOwnerTotpEnrollment = onCall({ maxInstances: 10 }, async (request) => {
  const uid = await requirePlatformOwner(request);
  const authTime = requireAuthTime(request);
  const code = validateCode(request.data?.code);
  const publicRef = db.collection(PUBLIC_COLLECTION).doc(uid);
  const privateRef = db.collection(PRIVATE_COLLECTION).doc(uid);
  const now = Date.now();

  const result = await db.runTransaction(async (transaction) => {
    const [publicSnap, privateSnap] = await Promise.all([
      transaction.get(publicRef),
      transaction.get(privateRef),
    ]);
    const privateData = privateSnap.data();
    if (!privateData?.pendingTotpSecret || !Array.isArray(privateData.pendingRecoveryCodeHashes)
      || typeof privateData.pendingExpiresAtMs !== "number" || privateData.pendingExpiresAtMs <= now) {
      throw new HttpsError("failed-precondition", "The 2FA setup expired. Start enrollment again.");
    }
    const lockUntilMs = Number(privateData.pendingLockUntilMs || 0);
    if (lockUntilMs > now) return { verified: false, failedAttempts: Number(privateData.pendingFailedAttempts || 0), lockUntilMs };

    const step = verifyTotp(String(privateData.pendingTotpSecret), code, now);
    if (step === null) {
      const attempts = Math.min(100, Number(privateData.pendingFailedAttempts || 0) + 1);
      const nextLock = attempts >= MAX_ATTEMPTS && attempts % MAX_ATTEMPTS === 0 ? now + LOCK_DURATION_MS : 0;
      transaction.set(privateRef, {
        pendingFailedAttempts: attempts,
        pendingLockUntilMs: nextLock,
        updatedAt: FieldValue.serverTimestamp(),
      }, { merge: true });
      return { verified: false, failedAttempts: attempts, lockUntilMs: nextLock };
    }

    const publicData = publicSnap.data() as PublicSecurity | undefined;
    const expiresAtMs = now + SESSION_TTL_MS;
    transaction.set(publicRef, {
      ownerUid: uid,
      email: typeof request.auth?.token.email === "string" ? request.auth.token.email.toLowerCase().slice(0, 120) : "",
      totpEnabled: true,
      recoveryCodesRemaining: 8,
      failedAttempts: 0,
      lockUntilMs: 0,
      verifiedSessions: buildVerifiedSessions(publicData?.verifiedSessions, authTime, expiresAtMs, now),
      createdAt: publicData?.createdAt ?? FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
    transaction.set(privateRef, {
      ownerUid: uid,
      totpSecret: privateData.pendingTotpSecret,
      recoveryCodeHashes: privateData.pendingRecoveryCodeHashes,
      lastTotpStep: step,
      pendingTotpSecret: FieldValue.delete(),
      pendingRecoveryCodeHashes: FieldValue.delete(),
      pendingExpiresAtMs: FieldValue.delete(),
      pendingFailedAttempts: FieldValue.delete(),
      pendingLockUntilMs: FieldValue.delete(),
      updatedAt: FieldValue.serverTimestamp(),
    }, { merge: true });
    return { verified: true, failedAttempts: 0, lockUntilMs: 0, expiresAtMs };
  });

  return result;
});

export const verifyOwnerTotp = onCall({ maxInstances: 20 }, async (request) => {
  const uid = await requirePlatformOwner(request);
  const authTime = requireAuthTime(request);
  const code = validateCode(request.data?.code);
  const method = request.data?.method === "recovery" ? "recovery" : "totp";
  const publicRef = db.collection(PUBLIC_COLLECTION).doc(uid);
  const privateRef = db.collection(PRIVATE_COLLECTION).doc(uid);
  const now = Date.now();

  const result = await db.runTransaction(async (transaction) => {
    const [publicSnap, privateSnap] = await Promise.all([
      transaction.get(publicRef),
      transaction.get(privateRef),
    ]);
    const publicData = publicSnap.data() as PublicSecurity | undefined;
    const privateData = privateSnap.data() ?? {};
    if (!publicSnap.exists || publicData?.totpEnabled !== true || !privateSnap.exists || typeof privateData.totpSecret !== 'string') {
      throw new HttpsError("failed-precondition", "Owner 2FA is not configured.");
    }
    const failedAttempts = Number(publicData.failedAttempts || 0);
    const lockUntilMs = Number(publicData.lockUntilMs || 0);
    if (lockUntilMs > now) return { verified: false, failedAttempts, lockUntilMs };

    let valid = false;
    let nextStep: number | null = null;
    let recoveryIndex = -1;
    if (method === "recovery") {
      const entries = Array.isArray(privateData.recoveryCodeHashes) ? privateData.recoveryCodeHashes as RecoveryEntry[] : [];
      recoveryIndex = matchRecoveryCode(code, entries);
      valid = recoveryIndex >= 0;
    } else {
      nextStep = verifyTotp(String(privateData.totpSecret || ""), code, now);
      const lastStep = Number(privateData.lastTotpStep ?? -1);
      valid = nextStep !== null && nextStep > lastStep;
    }

    if (!valid) {
      const attempts = Math.min(100, failedAttempts + 1);
      const nextLock = attempts >= MAX_ATTEMPTS && attempts % MAX_ATTEMPTS === 0 ? now + LOCK_DURATION_MS : 0;
      transaction.update(publicRef, {
        failedAttempts: attempts,
        lockUntilMs: nextLock,
        updatedAt: FieldValue.serverTimestamp(),
      });
      return { verified: false, failedAttempts: attempts, lockUntilMs: nextLock };
    }

    const expiresAtMs = now + SESSION_TTL_MS;
    const verifiedSessions = buildVerifiedSessions(publicData.verifiedSessions, authTime, expiresAtMs, now);

    if (method === "recovery") {
      const entries = [...(privateData.recoveryCodeHashes as RecoveryEntry[])];
      entries[recoveryIndex] = { ...entries[recoveryIndex], used: true };
      transaction.update(publicRef, {
        failedAttempts: 0,
        lockUntilMs: 0,
        recoveryCodesRemaining: entries.filter((entry) => entry.used === false).length,
        verifiedSessions,
        updatedAt: FieldValue.serverTimestamp(),
      });
      transaction.update(privateRef, { recoveryCodeHashes: entries, updatedAt: FieldValue.serverTimestamp() });
    } else {
      transaction.update(publicRef, {
        failedAttempts: 0,
        lockUntilMs: 0,
        verifiedSessions,
        updatedAt: FieldValue.serverTimestamp(),
      });
      if (nextStep !== null) {
        transaction.update(privateRef, { lastTotpStep: nextStep, updatedAt: FieldValue.serverTimestamp() });
      }
    }
    return { verified: true, failedAttempts: 0, lockUntilMs: 0, expiresAtMs };
  });

  return result;
});

export const disableOwnerTotp = onCall({ maxInstances: 10 }, async (request) => {
  const uid = await requirePlatformOwner(request);
  const code = validateCode(request.data?.code);
  const method = request.data?.method === "recovery" ? "recovery" : "totp";
  const publicRef = db.collection(PUBLIC_COLLECTION).doc(uid);
  const privateRef = db.collection(PRIVATE_COLLECTION).doc(uid);
  const now = Date.now();

  const disabled = await db.runTransaction(async (transaction) => {
    const [publicSnap, privateSnap] = await Promise.all([
      transaction.get(publicRef),
      transaction.get(privateRef),
    ]);
    const publicData = publicSnap.data() as PublicSecurity | undefined;
    const privateData = privateSnap.data() ?? {};
    if (!publicSnap.exists || publicData?.totpEnabled !== true || !privateSnap.exists || typeof privateData.totpSecret !== 'string') {
      throw new HttpsError("failed-precondition", "Owner 2FA is not configured.");
    }
    if (Number(publicData.lockUntilMs || 0) > now) return false;
    let valid = false;
    let nextStep: number | null = null;
    let recoveryIndex = -1;
    if (method === "recovery") {
      recoveryIndex = matchRecoveryCode(code, Array.isArray(privateData.recoveryCodeHashes) ? privateData.recoveryCodeHashes as RecoveryEntry[] : []);
      valid = recoveryIndex >= 0;
    } else {
      nextStep = verifyTotp(String(privateData.totpSecret || ""), code, now);
      valid = nextStep !== null && nextStep > Number(privateData.lastTotpStep ?? -1);
    }
    if (!valid) {
      const attempts = Math.min(100, Number(publicData.failedAttempts || 0) + 1);
      const lock = attempts >= MAX_ATTEMPTS && attempts % MAX_ATTEMPTS === 0 ? now + LOCK_DURATION_MS : 0;
      transaction.update(publicRef, { failedAttempts: attempts, lockUntilMs: lock, updatedAt: FieldValue.serverTimestamp() });
      return false;
    }
    transaction.update(publicRef, { totpEnabled: false, recoveryCodesRemaining: 0, failedAttempts: 0, lockUntilMs: 0, verifiedSessions: {}, updatedAt: FieldValue.serverTimestamp() });
    transaction.delete(privateRef);
    return true;
  });
  if (!disabled) return { disabled: false };
  return { disabled: true };
});

export const regenerateOwnerRecoveryCodes = onCall({ maxInstances: 10 }, async (request) => {
  const uid = await requirePlatformOwner(request);
  const code = validateCode(request.data?.code);
  const publicRef = db.collection(PUBLIC_COLLECTION).doc(uid);
  const privateRef = db.collection(PRIVATE_COLLECTION).doc(uid);
  let plainCodes: string[] = [];
  let entries: RecoveryEntry[] = [];
  const now = Date.now();

  const result = await db.runTransaction(async (transaction) => {
    const [publicSnap, privateSnap] = await Promise.all([
      transaction.get(publicRef),
      transaction.get(privateRef),
    ]);
    const publicData = publicSnap.data() as PublicSecurity | undefined;
    const privateData = privateSnap.data() ?? {};
    if (!publicSnap.exists || publicData?.totpEnabled !== true || !privateSnap.exists || typeof privateData.totpSecret !== 'string') {
      throw new HttpsError("failed-precondition", "Owner 2FA is not configured.");
    }
    const lockUntilMs = Number(publicData.lockUntilMs || 0);
    const failedAttempts = Number(publicData.failedAttempts || 0);
    if (lockUntilMs > now) return { regenerated: false, failedAttempts, lockUntilMs };

    const step = verifyTotp(String(privateData.totpSecret || ""), code, now);
    if (step === null || step <= Number(privateData.lastTotpStep ?? -1)) {
      const attempts = Math.min(100, failedAttempts + 1);
      const nextLock = attempts >= MAX_ATTEMPTS && attempts % MAX_ATTEMPTS === 0 ? now + LOCK_DURATION_MS : 0;
      transaction.update(publicRef, { failedAttempts: attempts, lockUntilMs: nextLock, updatedAt: FieldValue.serverTimestamp() });
      return { regenerated: false, failedAttempts: attempts, lockUntilMs: nextLock };
    }

    const generated = makeRecoveryCodes();
    plainCodes = generated.plainCodes;
    entries = generated.entries;
    transaction.update(publicRef, {
      recoveryCodesRemaining: 8,
      failedAttempts: 0,
      lockUntilMs: 0,
      updatedAt: FieldValue.serverTimestamp(),
    });
    transaction.update(privateRef, {
      recoveryCodeHashes: entries,
      lastTotpStep: step,
      updatedAt: FieldValue.serverTimestamp(),
    });
    return { regenerated: true, failedAttempts: 0, lockUntilMs: 0 };
  });

  return { ...result, recoveryCodes: result.regenerated ? plainCodes : [] };
});
