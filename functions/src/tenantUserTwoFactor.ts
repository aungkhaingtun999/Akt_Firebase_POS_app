import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { getApps, initializeApp } from "firebase-admin/app";
import { FieldValue, getFirestore } from "firebase-admin/firestore";
import { HttpsError, onCall, type CallableRequest } from "firebase-functions/v2/https";
import { defineSecret } from "firebase-functions/params";
import {
  base32Encode,
  makeRecoveryCodes,
  matchRecoveryCode,
  verifyTotp,
  type RecoveryEntry,
} from "./ownerTwoFactorCore.js";

const app = getApps()[0] ?? initializeApp();
const db = getFirestore(app);
const PUBLIC = "tenantUserSecurity";
const PRIVATE = "tenantUserSecurityPrivate";
const SESSION_TTL_MS = 15 * 60 * 1000;
const PENDING_TTL_MS = 10 * 60 * 1000;
const LOCK_MS = 60 * 1000;
const MAX_ATTEMPTS = 5;
const tenantTotpEncryptionKey = defineSecret("TENANT_TOTP_ENCRYPTION_KEY");
type EncryptedSecret = { version: 1; iv: string; tag: string; ciphertext: string };

function encryptionKey(): Buffer {
  const raw = tenantTotpEncryptionKey.value().trim();
  const key = Buffer.from(raw, "base64");
  if (key.length !== 32 || key.toString("base64").replace(/=+$/, "") !== raw.replace(/=+$/, "")) {
    fail("failed-precondition", "Tenant 2FA encryption is not configured correctly. Contact the App Owner.");
  }
  return key;
}
function encryptTotpSecret(secret: string, uid: string, purpose: "pending" | "active"): EncryptedSecret {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey(), iv);
  cipher.setAAD(Buffer.from(`nexora-tenant-totp:v1:${uid}:${purpose}`, "utf8"));
  const ciphertext = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
  return { version: 1, iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), ciphertext: ciphertext.toString("base64") };
}
function decryptTotpSecret(value: unknown, uid: string, purpose: "pending" | "active"): string {
  if (!value || typeof value !== "object") fail("failed-precondition", "The stored authenticator secret is invalid. Contact support.");
  const item = value as Partial<EncryptedSecret>;
  if (item.version !== 1 || typeof item.iv !== "string" || typeof item.tag !== "string" || typeof item.ciphertext !== "string") {
    fail("failed-precondition", "The stored authenticator secret needs a secure migration. Contact support.");
  }
  try {
    const iv = Buffer.from(item.iv, "base64");
    const tag = Buffer.from(item.tag, "base64");
    const ciphertext = Buffer.from(item.ciphertext, "base64");
    if (iv.length !== 12 || tag.length !== 16 || ciphertext.length < 16) throw new Error("Invalid encrypted payload.");
    const decipher = createDecipheriv("aes-256-gcm", encryptionKey(), iv);
    decipher.setAAD(Buffer.from(`nexora-tenant-totp:v1:${uid}:${purpose}`, "utf8"));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  } catch {
    fail("failed-precondition", "The authenticator secret could not be decrypted. Contact the App Owner.");
  }
}

type TenantContext = { uid: string; email: string; storeId: string; authTime: number };
type PrivateState = {
  uid?: string;
  totpSecretEnc?: EncryptedSecret;
  pendingSecretEnc?: EncryptedSecret;
  pendingExpiresAtMs?: number;
  recoveryCodeHashes?: RecoveryEntry[];
  lastTotpStep?: number;
  failedAttempts?: number;
  lockUntilMs?: number;
};

function fail(code: "unauthenticated" | "permission-denied" | "invalid-argument" | "failed-precondition" | "resource-exhausted", message: string): never {
  throw new HttpsError(code, message);
}
function getContext(request: CallableRequest<unknown>): Omit<TenantContext, "storeId"> {
  const auth = request.auth;
  if (!auth?.uid) fail("unauthenticated", "Sign in before using Tenant 2FA.");
  if (auth.token.email_verified !== true || typeof auth.token.email !== "string") {
    fail("permission-denied", "A verified email account is required.");
  }
  const authTime = Number(auth.token.auth_time ?? 0);
  if (!Number.isSafeInteger(authTime) || authTime <= 0) fail("unauthenticated", "The login session is invalid. Sign in again.");
  return { uid: auth.uid, email: auth.token.email.trim().toLowerCase(), authTime };
}
function getStoreId(data: unknown): string {
  const storeId = (data as { storeId?: unknown } | undefined)?.storeId;
  if (typeof storeId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(storeId)) {
    fail("invalid-argument", "A valid storeId is required.");
  }
  return storeId;
}
async function requireTenantContext(request: CallableRequest<unknown>): Promise<TenantContext> {
  const identity = getContext(request);
  const storeId = getStoreId(request.data);
  const licenseSnap = await db.collection("tenantLicenses").doc(storeId).get();
  if (!licenseSnap.exists) fail("permission-denied", "This account is not authorized for the selected Store.");
  const license = licenseSnap.data() ?? {};
  if (!["trial", "active"].includes(String(license.status))
      || typeof license.expiresAtMs !== "number" || license.expiresAtMs <= Date.now()) {
    fail("failed-precondition", "The Store license is not currently active.");
  }

  const isOwner = typeof license.ownerEmail === "string"
    && license.ownerEmail.trim().toLowerCase() === identity.email;
  // Preserve the repository's legacy UID == storeId owner identity only when
  // the authenticated, verified UID is the actual canonical license document ID.
  const isLegacyOwnerUid = identity.uid === storeId;
  if (!isOwner && !isLegacyOwnerUid) {
    const memberKey = identity.email.replace(/[^a-z0-9]/g, "_").slice(0, 80);
    const member = await db.collection("stores").doc(storeId).collection("members").doc(memberKey).get();
    if (!member.exists || member.data()?.status !== "active") {
      fail("permission-denied", "An active Store Owner or Staff membership is required.");
    }
  }
  return { ...identity, storeId };
}
function validateCode(value: unknown): string {
  if (typeof value !== "string" || value.trim().length < 6 || value.length > 64) {
    fail("invalid-argument", "Enter a valid authenticator or recovery code.");
  }
  return value.trim();
}
function buildSessions(current: Record<string, number> | undefined, authTime: number, now: number): Record<string, number> {
  const active = Object.entries(current ?? {})
    .filter(([key, expiry]) => /^\d+$/.test(key) && Number.isFinite(expiry) && expiry > now)
    .sort((a, b) => Number(a[0]) - Number(b[0])).slice(-9);
  const result: Record<string, number> = {};
  for (const [key, expiry] of active) result[key] = expiry;
  result[String(authTime)] = now + SESSION_TTL_MS;
  return result;
}
type ProtectedAction = "verify" | "disable" | "regenerate";
async function runProtectedAction(
  ctx: TenantContext,
  code: string,
  action: ProtectedAction,
  replacementRecovery?: RecoveryEntry[],
): Promise<{ ok: boolean; expiresAtMs?: number; recoveryCodesRemaining?: number }> {
  const pubRef = db.collection(PUBLIC).doc(ctx.uid);
  const privRef = db.collection(PRIVATE).doc(ctx.uid);
  return db.runTransaction(async (tx) => {
    const [pubSnap, privSnap] = await Promise.all([tx.get(pubRef), tx.get(privRef)]);
    if (!pubSnap.exists || pubSnap.data()?.totpEnabled !== true || !privSnap.exists) return { ok: false };
    const state = privSnap.data() as PrivateState;
    const now = Date.now();
    if ((state.lockUntilMs ?? 0) > now) {
      fail("resource-exhausted", "Too many attempts. Try again after the temporary lock expires.");
    }

    let nextEntries = Array.isArray(state.recoveryCodeHashes) ? state.recoveryCodeHashes : [];
    let usedTotpStep: number | null = null;
    if (state.totpSecretEnc) {
      const secret = decryptTotpSecret(state.totpSecretEnc, ctx.uid, "active");
      const step = verifyTotp(secret, code);
      if (step !== null && step > (state.lastTotpStep ?? -1)) usedTotpStep = step;
    }
    if (usedTotpStep === null) {
      const matched = matchRecoveryCode(code, nextEntries);
      if (matched >= 0) {
        nextEntries = nextEntries.map((entry, index) => index === matched ? { ...entry, used: true } : entry);
      } else {
        const attempts = (state.failedAttempts ?? 0) + 1;
        tx.set(privRef, {
          failedAttempts: attempts >= MAX_ATTEMPTS ? 0 : attempts,
          lockUntilMs: attempts >= MAX_ATTEMPTS ? now + LOCK_MS : 0,
          updatedAt: FieldValue.serverTimestamp(),
        }, { merge: true });
        return { ok: false };
      }
    }

    if (action === "disable") {
      tx.delete(privRef);
      tx.set(pubRef, {
        totpEnabled: false,
        recoveryCodesRemaining: 0,
        verifiedSessions: {},
        updatedAt: FieldValue.serverTimestamp(),
      }, { merge: true });
      return { ok: true, recoveryCodesRemaining: 0 };
    }

    if (action === "regenerate") {
      if (!replacementRecovery) fail("failed-precondition", "Recovery code generation failed.");
      tx.set(privRef, {
        recoveryCodeHashes: replacementRecovery,
        ...(usedTotpStep === null ? {} : { lastTotpStep: usedTotpStep }),
        failedAttempts: 0,
        lockUntilMs: 0,
        updatedAt: FieldValue.serverTimestamp(),
      }, { merge: true });
      tx.set(pubRef, {
        recoveryCodesRemaining: replacementRecovery.filter((entry) => !entry.used).length,
        updatedAt: FieldValue.serverTimestamp(),
      }, { merge: true });
      return { ok: true, recoveryCodesRemaining: replacementRecovery.length };
    }

    const sessions = buildSessions(pubSnap.data()?.verifiedSessions, ctx.authTime, now);
    tx.set(privRef, {
      ...(usedTotpStep === null ? {} : { lastTotpStep: usedTotpStep }),
      ...(usedTotpStep === null ? { recoveryCodeHashes: nextEntries } : {}),
      failedAttempts: 0,
      lockUntilMs: 0,
      updatedAt: FieldValue.serverTimestamp(),
    }, { merge: true });
    tx.set(pubRef, {
      ...(usedTotpStep === null ? { recoveryCodesRemaining: nextEntries.filter((entry) => !entry.used).length } : {}),
      verifiedSessions: sessions,
      updatedAt: FieldValue.serverTimestamp(),
    }, { merge: true });
    return { ok: true, expiresAtMs: sessions[String(ctx.authTime)] };
  });
}

export const getTenantTwoFactorSessionStatus = onCall({ maxInstances: 20 }, async (request) => {
  const ctx = await requireTenantContext(request);
  const snap = await db.collection(PUBLIC).doc(ctx.uid).get();
  const data = snap.data();
  const expiresAtMs = Number(data?.verifiedSessions?.[String(ctx.authTime)] ?? 0);
  return { enabled: data?.totpEnabled === true, verified: data?.totpEnabled === true && expiresAtMs > Date.now(), expiresAtMs };
});

export const beginTenantTotpEnrollment = onCall({ maxInstances: 10, secrets: [tenantTotpEncryptionKey] }, async (request) => {
  const ctx = await requireTenantContext(request);
  const pubRef = db.collection(PUBLIC).doc(ctx.uid);
  const privRef = db.collection(PRIVATE).doc(ctx.uid);
  const [pubSnap, privSnap] = await Promise.all([pubRef.get(), privRef.get()]);
  if (pubSnap.data()?.totpEnabled === true) fail("failed-precondition", "Tenant 2FA is already enabled. Use re-enrollment or disable it first.");
  const secret = base32Encode(randomBytes(20));
  const expiresAtMs = Date.now() + PENDING_TTL_MS;
  const pendingSecretEnc = encryptTotpSecret(secret, ctx.uid, "pending");
  await privRef.set({ uid: ctx.uid, pendingSecretEnc, pendingExpiresAtMs: expiresAtMs, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
  const issuer = "NEXORA";
  const label = encodeURIComponent(`${issuer}:${ctx.email}`);
  const otpauthUrl = `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
  return { secret, otpauthUrl, expiresAtMs };
});

export const confirmTenantTotpEnrollment = onCall({ maxInstances: 10, secrets: [tenantTotpEncryptionKey] }, async (request) => {
  const ctx = await requireTenantContext(request);
  const code = validateCode((request.data as { code?: unknown })?.code);
  const pubRef = db.collection(PUBLIC).doc(ctx.uid);
  const privRef = db.collection(PRIVATE).doc(ctx.uid);
  const result = await db.runTransaction(async (tx) => {
    const [pubSnap, privSnap] = await Promise.all([tx.get(pubRef), tx.get(privRef)]);
    const state = (privSnap.data() ?? {}) as PrivateState;
    const now = Date.now();
    // Enrollment is one-way from disabled to enabled. Reject duplicate or
    // concurrent confirmations instead of replacing an active user secret.
    if (pubSnap.data()?.totpEnabled === true) {
      fail("failed-precondition", "Tenant 2FA is already enabled for this account.");
    }
    if (!privSnap.exists || !state.pendingSecretEnc || (state.pendingExpiresAtMs ?? 0) <= now) {
      fail("failed-precondition", "The enrollment request expired. Start enrollment again.");
    }
    if ((state.lockUntilMs ?? 0) > now) {
      fail("resource-exhausted", "Too many attempts. Try again after the temporary lock expires.");
    }
    const pendingSecret = decryptTotpSecret(state.pendingSecretEnc, ctx.uid, "pending");
    const step = verifyTotp(pendingSecret, code);
    if (step === null) {
      const attempts = (state.failedAttempts ?? 0) + 1;
      tx.set(privRef, {
        failedAttempts: attempts >= MAX_ATTEMPTS ? 0 : attempts,
        lockUntilMs: attempts >= MAX_ATTEMPTS ? now + LOCK_MS : 0,
        updatedAt: FieldValue.serverTimestamp(),
      }, { merge: true });
      return null;
    }
    const recovery = makeRecoveryCodes();
    const expiresAtMs = now + SESSION_TTL_MS;
    tx.set(privRef, {
      uid: ctx.uid,
      totpSecretEnc: encryptTotpSecret(pendingSecret, ctx.uid, "active"),
      pendingSecretEnc: FieldValue.delete(),
      pendingExpiresAtMs: FieldValue.delete(),
      recoveryCodeHashes: recovery.entries,
      lastTotpStep: step,
      failedAttempts: 0,
      lockUntilMs: 0,
      updatedAt: FieldValue.serverTimestamp(),
    }, { merge: true });
    tx.set(pubRef, {
      uid: ctx.uid,
      totpEnabled: true,
      recoveryCodesRemaining: recovery.entries.length,
      verifiedSessions: buildSessions(pubSnap.data()?.verifiedSessions, ctx.authTime, now),
      updatedAt: FieldValue.serverTimestamp(),
    }, { merge: true });
    return { enabled: true, recoveryCodes: recovery.plainCodes, sessionExpiresAtMs: expiresAtMs };
  });
  if (!result) fail("permission-denied", "The authenticator code is incorrect.");
  return result;
});



export const verifyTenantTotp = onCall({ maxInstances: 20, secrets: [tenantTotpEncryptionKey] }, async (request) => {
  const ctx = await requireTenantContext(request);
  const code = validateCode((request.data as { code?: unknown })?.code);
  const result = await runProtectedAction(ctx, code, "verify");
  if (!result.ok) fail("permission-denied", "The authenticator or recovery code is invalid.");
  return { verified: true, expiresAtMs: result.expiresAtMs ?? 0 };
});

export const disableTenantTotp = onCall({ maxInstances: 10, secrets: [tenantTotpEncryptionKey] }, async (request) => {
  const ctx = await requireTenantContext(request);
  const code = validateCode((request.data as { code?: unknown })?.code);
  const result = await runProtectedAction(ctx, code, "disable");
  if (!result.ok) fail("permission-denied", "The authenticator or recovery code is invalid.");
  return { enabled: false as const };
});

export const regenerateTenantRecoveryCodes = onCall({ maxInstances: 10, secrets: [tenantTotpEncryptionKey] }, async (request) => {
  const ctx = await requireTenantContext(request);
  const code = validateCode((request.data as { code?: unknown })?.code);
  const recovery = makeRecoveryCodes();
  const result = await runProtectedAction(ctx, code, "regenerate", recovery.entries);
  if (!result.ok) fail("permission-denied", "The authenticator or recovery code is invalid.");
  return { recoveryCodes: recovery.plainCodes };
});
