import { randomBytes, createHmac, timingSafeEqual, scryptSync } from "node:crypto";
import { getApps, initializeApp } from "firebase-admin/app";
import { FieldValue, getFirestore } from "firebase-admin/firestore";
import { getAuth } from "firebase-admin/auth";
import { HttpsError, onCall, type CallableRequest } from "firebase-functions/v2/https";

const adminApp = getApps()[0] ?? initializeApp();
const db = getFirestore(adminApp);
const authAdmin = getAuth(adminApp);
const PUBLIC_COLLECTION = "ownerSecurity";
const PRIVATE_COLLECTION = "ownerSecurityPrivate";
const SESSION_TTL_MS = 15 * 60 * 1000;
const PENDING_TTL_MS = 10 * 60 * 1000;
const LOCK_DURATION_MS = 60 * 1000;
const MAX_ATTEMPTS = 5;
const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

type RecoveryEntry = { salt: string; hash: string; used: boolean };
type PublicSecurity = {
  ownerUid: string;
  email: string;
  totpEnabled: boolean;
  failedAttempts: number;
  lockUntilMs: number;
  createdAt?: unknown;
  updatedAt?: unknown;
};

function requireVerifiedOwner(request: CallableRequest<unknown>): string {
  const uid = request.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "Sign in before using Owner security.");
  if (request.auth?.token.email_verified !== true) {
    throw new HttpsError("permission-denied", "A verified account is required for Owner security.");
  }
  return uid;
}

function base32Encode(input: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let output = "";
  for (const byte of input) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) output += BASE32[(value << (5 - bits)) & 31];
  return output;
}

function base32Decode(input: string): Buffer {
  const clean = input.toUpperCase().replace(/[^A-Z2-7]/g, "");
  let bits = 0;
  let value = 0;
  const output: number[] = [];
  for (const char of clean) {
    const index = BASE32.indexOf(char);
    if (index < 0) continue;
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      output.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(output);
}

function hotp(secret: string, counter: number): string {
  const key = base32Decode(secret);
  if (key.length < 16) throw new HttpsError("failed-precondition", "The stored Owner authenticator secret is invalid.");
  const counterBuffer = Buffer.alloc(8);
  counterBuffer.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac("sha1", key).update(counterBuffer).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const binary = ((digest[offset] & 0x7f) << 24)
    | ((digest[offset + 1] & 0xff) << 16)
    | ((digest[offset + 2] & 0xff) << 8)
    | (digest[offset + 3] & 0xff);
  return String(binary % 1_000_000).padStart(6, "0");
}

function verifyTotp(secret: string, token: string, nowMs = Date.now()): number | null {
  const clean = token.replace(/\s+/g, "");
  if (!/^\d{6}$/.test(clean)) return null;
  const currentStep = Math.floor(nowMs / 30_000);
  const supplied = Buffer.from(clean);
  for (let offset = -1; offset <= 1; offset += 1) {
    const step = currentStep + offset;
    if (step < 0) continue;
    const expected = Buffer.from(hotp(secret, step));
    if (supplied.length === expected.length && timingSafeEqual(supplied, expected)) return step;
  }
  return null;
}

function normalizeRecoveryCode(code: string): string {
  return code.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

function hashRecoveryCode(code: string, saltHex: string): Buffer {
  return scryptSync(normalizeRecoveryCode(code), Buffer.from(saltHex, "hex"), 32);
}

function makeRecoveryCodes(): { plainCodes: string[]; entries: RecoveryEntry[] } {
  const plainCodes: string[] = [];
  const entries: RecoveryEntry[] = [];
  for (let i = 0; i < 8; i += 1) {
    const raw = base32Encode(randomBytes(10));
    const code = raw.match(/.{1,4}/g)?.join("-") ?? raw;
    const salt = randomBytes(16).toString("hex");
    const hash = hashRecoveryCode(code, salt).toString("hex");
    plainCodes.push(code);
    entries.push({ salt, hash, used: false });
  }
  return { plainCodes, entries };
}

function matchRecoveryCode(code: string, entries: RecoveryEntry[]): number {
  if (normalizeRecoveryCode(code).length < 12) return -1;
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (!entry || entry.used !== false || !/^[a-f0-9]{32}$/i.test(entry.salt) || !/^[a-f0-9]{64}$/i.test(entry.hash)) continue;
    const candidate = hashRecoveryCode(code, entry.salt);
    const expected = Buffer.from(entry.hash, "hex");
    if (candidate.length === expected.length && timingSafeEqual(candidate, expected)) return i;
  }
  return -1;
}

function makeSessionToken(uid: string) {
  const expiresAtMs = Date.now() + SESSION_TTL_MS;
  return authAdmin.createCustomToken(uid, {
    owner2faVerified: true,
    owner2faExpiresAtMs: expiresAtMs,
  }).then((customToken) => ({ customToken, expiresAtMs }));
}

function validateCode(code: unknown): string {
  if (typeof code !== "string" || code.length > 64 || code.trim().length < 6) {
    throw new HttpsError("invalid-argument", "Enter a valid authenticator or recovery code.");
  }
  return code.trim();
}

export const beginOwnerTotpEnrollment = onCall({ maxInstances: 10 }, async (request) => {
  const uid = requireVerifiedOwner(request);
  const email = typeof request.auth?.token.email === "string" ? request.auth.token.email.toLowerCase().slice(0, 120) : "";
  const publicRef = db.collection(PUBLIC_COLLECTION).doc(uid);
  const privateRef = db.collection(PRIVATE_COLLECTION).doc(uid);
  const existing = await publicRef.get();
  if (existing.exists && existing.get("totpEnabled") === true) {
    throw new HttpsError("failed-precondition", "Owner 2FA is already enabled. Verify the current authenticator before changing it.");
  }

  const secret = base32Encode(randomBytes(20));
  const { plainCodes, entries } = makeRecoveryCodes();
  const now = Date.now();
  await db.runTransaction(async (transaction) => {
    const latest = await transaction.get(publicRef);
    if (latest.exists && latest.get("totpEnabled") === true) {
      throw new HttpsError("failed-precondition", "Owner 2FA is already enabled.");
    }
    transaction.set(privateRef, {
      ownerUid: uid,
      pendingTotpSecret: secret,
      pendingRecoveryCodeHashes: entries,
      pendingExpiresAtMs: now + PENDING_TTL_MS,
      pendingFailedAttempts: 0,
      pendingLockUntilMs: 0,
      updatedAt: FieldValue.serverTimestamp(),
    }, { merge: true });
  });

  return { totpSecret: secret, recoveryCodes: plainCodes, expiresAtMs: now + PENDING_TTL_MS };
});

export const beginOwnerTotpRekey = onCall({ maxInstances: 10 }, async (request) => {
  const uid = requireVerifiedOwner(request);
  const code = validateCode(request.data?.currentCode);
  const publicRef = db.collection(PUBLIC_COLLECTION).doc(uid);
  const privateRef = db.collection(PRIVATE_COLLECTION).doc(uid);
  const now = Date.now();
  let setup: { totpSecret: string; recoveryCodes: string[]; expiresAtMs: number } | null = null;

  const result = await db.runTransaction(async (transaction) => {
    const [publicSnap, privateSnap] = await Promise.all([
      transaction.get(publicRef),
      transaction.get(privateRef),
    ]);
    const publicData = publicSnap.data() as PublicSecurity | undefined;
    const privateData = privateSnap.data();
    if (!publicSnap.exists || publicData?.totpEnabled !== true || !privateSnap.exists) {
      throw new HttpsError("failed-precondition", "Owner 2FA is not configured.");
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

  if (!result.started || !setup) return result;
  return { ...result, ...setup };
});

export const confirmOwnerTotpEnrollment = onCall({ maxInstances: 10 }, async (request) => {
  const uid = requireVerifiedOwner(request);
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
    transaction.set(publicRef, {
      ownerUid: uid,
      email: typeof request.auth?.token.email === "string" ? request.auth.token.email.toLowerCase().slice(0, 120) : "",
      totpEnabled: true,
      recoveryCodesRemaining: 8,
      failedAttempts: 0,
      lockUntilMs: 0,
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
    return { verified: true, failedAttempts: 0, lockUntilMs: 0 };
  });

  if (!result.verified) return result;
  return { ...result, ...(await makeSessionToken(uid)) };
});

export const verifyOwnerTotp = onCall({ maxInstances: 20 }, async (request) => {
  const uid = requireVerifiedOwner(request);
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
    const privateData = privateSnap.data();
    if (!publicSnap.exists || publicData?.totpEnabled !== true || !privateSnap.exists) {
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

    if (method === "recovery") {
      const entries = [...(privateData.recoveryCodeHashes as RecoveryEntry[])];
      entries[recoveryIndex] = { ...entries[recoveryIndex], used: true };
      transaction.update(publicRef, {
        failedAttempts: 0,
        lockUntilMs: 0,
        recoveryCodesRemaining: entries.filter((entry) => entry.used === false).length,
        updatedAt: FieldValue.serverTimestamp(),
      });
      transaction.update(privateRef, { recoveryCodeHashes: entries, updatedAt: FieldValue.serverTimestamp() });
    } else {
      transaction.update(publicRef, {
        failedAttempts: 0,
        lockUntilMs: 0,
        updatedAt: FieldValue.serverTimestamp(),
      });
      if (nextStep !== null) {
        transaction.update(privateRef, { lastTotpStep: nextStep, updatedAt: FieldValue.serverTimestamp() });
      }
    }
    return { verified: true, failedAttempts: 0, lockUntilMs: 0 };
  });

  if (!result.verified) return result;
  return { ...result, ...(await makeSessionToken(uid)) };
});

export const disableOwnerTotp = onCall({ maxInstances: 10 }, async (request) => {
  const uid = requireVerifiedOwner(request);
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
    const privateData = privateSnap.data();
    if (!publicSnap.exists || publicData?.totpEnabled !== true || !privateSnap.exists) {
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
    transaction.update(publicRef, { totpEnabled: false, recoveryCodesRemaining: 0, failedAttempts: 0, lockUntilMs: 0, updatedAt: FieldValue.serverTimestamp() });
    transaction.delete(privateRef);
    return true;
  });
  if (!disabled) return { disabled: false };
  return { disabled: true };
});

export const regenerateOwnerRecoveryCodes = onCall({ maxInstances: 10 }, async (request) => {
  const uid = requireVerifiedOwner(request);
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
    const privateData = privateSnap.data();
    if (!publicSnap.exists || publicData?.totpEnabled !== true || !privateSnap.exists) {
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
