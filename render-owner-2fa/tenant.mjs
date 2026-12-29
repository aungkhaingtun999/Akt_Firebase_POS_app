import { randomBytes } from "node:crypto";
import { FieldValue } from "firebase-admin/firestore";
import { b32Encode, verifyTotp, makeRecoveryCodes, matchRecovery } from "./core.mjs";

const PUBLIC = "tenantUserSecurity";
const PRIVATE = "tenantUserSecurityPrivate";
const SESSION_TTL_MS = 15 * 60 * 1000;
const PENDING_TTL_MS = 10 * 60 * 1000;
const LOCK_MS = 60 * 1000;
const MAX_ATTEMPTS = 5;
const windows = new Map();

function fail(status, message) {
  const error = new Error(message);
  error.status = status;
  throw error;
}
function validateCode(value) {
  if (typeof value !== "string" || value.trim().length < 6 || value.length > 64) {
    fail(400, "Enter a valid authenticator or recovery code.");
  }
  return value.trim();
}
function sessionsWith(current, authTime, expires, now) {
  const active = Object.entries(current ?? {})
    .filter(([key, value]) => /^\d+$/.test(key) && Number.isFinite(value) && value > now)
    .sort((a, b) => Number(a[0]) - Number(b[0])).slice(-9);
  const result = {};
  for (const [key, value] of active) result[key] = value;
  result[String(authTime)] = expires;
  return result;
}
function rateLimit(uid, now = Date.now()) {
  for (const [key, value] of windows) if (now - value.startedAt > 60000) windows.delete(key);
  if (windows.size > 1000 && !windows.has(uid)) {
    const oldest = windows.keys().next().value;
    if (oldest) windows.delete(oldest);
  }
  const item = windows.get(uid);
  if (!item || now - item.startedAt >= 60000) {
    windows.set(uid, { startedAt: now, count: 1 });
    return;
  }
  item.count += 1;
  if (item.count > 20) fail(429, "Too many Tenant security requests. Wait one minute and retry.");
}
async function tenantContext(req, auth, db, body) {
  const header = req.headers.authorization || "";
  if (!header.startsWith("Bearer ")) fail(401, "Firebase ID token required.");
  let token;
  try { token = await auth.verifyIdToken(header.slice(7), true); }
  catch (error) {
    const code = error && typeof error.code === "string" ? error.code : "unknown";
    const name = error && typeof error.name === "string" ? error.name : "Error";
    console.error(JSON.stringify({ event: "firebase_id_token_verification_failed", scope: "tenant", code, name }));
    fail(401, "Firebase ID token is invalid or revoked.");
  }
  if (token.email_verified !== true || typeof token.email !== "string") {
    fail(403, "A verified email account is required.");
  }
  if (!Number.isSafeInteger(token.auth_time) || token.auth_time <= 0) {
    fail(401, "The login session is invalid. Sign in again.");
  }
  const storeId = body.storeId;
  if (typeof storeId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(storeId)) {
    fail(400, "A valid storeId is required.");
  }
  const email = token.email.trim().toLowerCase();
  const licenseSnap = await db.collection("tenantLicenses").doc(storeId).get();
  if (!licenseSnap.exists) fail(403, "This account is not authorized for the selected Store.");
  const license = licenseSnap.data() || {};
  if (!["trial", "active"].includes(String(license.status))
      || typeof license.expiresAtMs !== "number" || license.expiresAtMs <= Date.now()) {
    fail(412, "The Store license is not currently active.");
  }
  const isOwner = typeof license.ownerEmail === "string" && license.ownerEmail.trim().toLowerCase() === email;
  const isLegacyOwner = token.uid === storeId;
  if (!isOwner && !isLegacyOwner) {
    const memberKey = email.replace(/[^a-z0-9]/g, "_");
    const member = await db.collection("stores").doc(storeId).collection("members").doc(memberKey).get();
    if (!member.exists || member.data()?.status !== "active") {
      fail(403, "An active Store Owner or Staff membership is required.");
    }
  }
  return { uid: token.uid, email, authTime: token.auth_time, storeId };
}

export async function handleTenantRequest({ req, res, auth, db, readBody, json }) {
  const path = new URL(req.url || "/", "http://localhost").pathname;
  if (!path.startsWith("/v1/tenant/")) return false;
  const body = req.method === "POST" ? await readBody(req) : { storeId: new URL(req.url || "/", "http://localhost").searchParams.get("storeId") };
  const ctx = await tenantContext(req, auth, db, body);
  rateLimit(ctx.uid);
  const pub = db.collection(PUBLIC).doc(ctx.uid);
  const priv = db.collection(PRIVATE).doc(ctx.uid);
  const now = Date.now();

  if (req.method === "GET" && path === "/v1/tenant/status") {
    const snap = await pub.get();
    const data = snap.data() || {};
    const expiresAtMs = Number(data.verifiedSessions?.[String(ctx.authTime)] || 0);
    return json(res, 200, { enabled: data.totpEnabled === true, verified: data.totpEnabled === true && expiresAtMs > now, expiresAtMs });
  }

  if (req.method === "POST" && path === "/v1/tenant/enrollment/start") {
    const result = await db.runTransaction(async tx => {
      const [ps, ss] = await Promise.all([tx.get(pub), tx.get(priv)]);
      if (ps.data()?.totpEnabled === true) fail(409, "Tenant 2FA is already enabled.");
      const state = ss.data() || {};
      if ((state.lockUntilMs || 0) > now) fail(429, "Too many attempts. Try again after the temporary lock expires.");
      if (state.pendingTotpSecret && (state.pendingExpiresAtMs || 0) > now) {
        return { secret: state.pendingTotpSecret, expiresAtMs: state.pendingExpiresAtMs };
      }
      const secret = b32Encode(randomBytes(20));
      const expiresAtMs = now + PENDING_TTL_MS;
      tx.set(priv, { uid: ctx.uid, pendingTotpSecret: secret, pendingExpiresAtMs: expiresAtMs, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
      return { secret, expiresAtMs };
    });
    const label = encodeURIComponent("NEXORA:" + ctx.email);
    const otpauthUrl = "otpauth://totp/" + label + "?secret=" + result.secret + "&issuer=NEXORA&algorithm=SHA1&digits=6&period=30";
    return json(res, 200, { ...result, otpauthUrl });
  }

  if (req.method === "POST" && path === "/v1/tenant/enrollment/confirm") {
    const code = validateCode(body.code);
    const recovery = makeRecoveryCodes();
    const result = await db.runTransaction(async tx => {
      const [ps, ss] = await Promise.all([tx.get(pub), tx.get(priv)]);
      const p = ps.data() || {}, s = ss.data() || {};
      if (p.totpEnabled === true) fail(409, "Tenant 2FA is already enabled.");
      if (!ss.exists || !s.pendingTotpSecret || (s.pendingExpiresAtMs || 0) <= now) fail(409, "The enrollment request expired. Start enrollment again.");
      if ((s.lockUntilMs || 0) > now) fail(429, "Too many attempts. Try again after the temporary lock expires.");
      const step = verifyTotp(s.pendingTotpSecret, code, now);
      if (step === null) {
        const attempts = (s.failedAttempts || 0) + 1;
        tx.set(priv, { failedAttempts: attempts >= MAX_ATTEMPTS ? 0 : attempts, lockUntilMs: attempts >= MAX_ATTEMPTS ? now + LOCK_MS : 0, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
        return null;
      }
      const expiry = now + SESSION_TTL_MS;
      tx.set(priv, { uid: ctx.uid, totpSecret: s.pendingTotpSecret, pendingTotpSecret: FieldValue.delete(), pendingExpiresAtMs: FieldValue.delete(), recoveryCodeHashes: recovery.entries, lastTotpStep: step, failedAttempts: 0, lockUntilMs: 0, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
      tx.set(pub, { uid: ctx.uid, totpEnabled: true, recoveryCodesRemaining: recovery.entries.length, verifiedSessions: sessionsWith(p.verifiedSessions, ctx.authTime, expiry, now), updatedAt: FieldValue.serverTimestamp() }, { merge: true });
      return { enabled: true, recoveryCodes: recovery.codes, sessionExpiresAtMs: expiry };
    });
    if (!result) fail(403, "The authenticator code is incorrect.");
    return json(res, 200, result);
  }

  if (req.method === "POST" && ["/v1/tenant/verify", "/v1/tenant/disable", "/v1/tenant/recovery/regenerate"].includes(path)) {
    const code = validateCode(body.code);
    const action = path.endsWith("/verify") ? "verify" : path.endsWith("/disable") ? "disable" : "regenerate";
    const generated = action === "regenerate" ? makeRecoveryCodes() : null;
    const result = await db.runTransaction(async tx => {
      const [ps, ss] = await Promise.all([tx.get(pub), tx.get(priv)]);
      const p = ps.data() || {}, s = ss.data() || {};
      if (!ps.exists || p.totpEnabled !== true || !ss.exists || typeof s.totpSecret !== "string") fail(409, "Tenant 2FA is not enabled for this account.");
      if ((s.lockUntilMs || 0) > now) fail(429, "Too many attempts. Try again after the temporary lock expires.");
      const step = verifyTotp(s.totpSecret, code, now);
      const usedStep = step !== null && step > Number(s.lastTotpStep ?? -1) ? step : null;
      const entries = Array.isArray(s.recoveryCodeHashes) ? s.recoveryCodeHashes : [];
      const recoveryIndex = usedStep === null ? matchRecovery(code, entries) : -1;
      if (usedStep === null && recoveryIndex < 0) {
        const attempts = (s.failedAttempts || 0) + 1;
        tx.set(priv, { failedAttempts: attempts >= MAX_ATTEMPTS ? 0 : attempts, lockUntilMs: attempts >= MAX_ATTEMPTS ? now + LOCK_MS : 0, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
        return { ok: false };
      }
      if (action === "disable") {
        tx.delete(priv);
        tx.set(pub, { totpEnabled: false, recoveryCodesRemaining: 0, verifiedSessions: {}, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
        return { ok: true, disabled: true };
      }
      if (action === "regenerate") {
        tx.set(priv, { recoveryCodeHashes: generated.entries, ...(usedStep === null ? {} : { lastTotpStep: usedStep }), failedAttempts: 0, lockUntilMs: 0, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
        tx.set(pub, { recoveryCodesRemaining: generated.entries.length, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
        return { ok: true, regenerated: true };
      }
      const nextEntries = usedStep === null ? entries.map((entry, i) => i === recoveryIndex ? { ...entry, used: true } : entry) : entries;
      const expiresAtMs = now + SESSION_TTL_MS;
      tx.set(priv, { ...(usedStep === null ? { recoveryCodeHashes: nextEntries } : { lastTotpStep: usedStep }), failedAttempts: 0, lockUntilMs: 0, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
      tx.set(pub, { ...(usedStep === null ? { recoveryCodesRemaining: nextEntries.filter(e => e.used === false).length } : {}), verifiedSessions: sessionsWith(p.verifiedSessions, ctx.authTime, expiresAtMs, now), updatedAt: FieldValue.serverTimestamp() }, { merge: true });
      return { ok: true, expiresAtMs };
    });
    if (!result.ok) fail(403, "The authenticator or recovery code is invalid.");
    if (action === "disable") return json(res, 200, { enabled: false });
    if (action === "regenerate") return json(res, 200, { recoveryCodes: generated.codes });
    return json(res, 200, { verified: true, expiresAtMs: result.expiresAtMs });
  }
  fail(404, "Tenant 2FA route not found.");
}
