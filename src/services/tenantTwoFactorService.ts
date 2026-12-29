import { getIdTokenResult } from 'firebase/auth';
import { auth } from '../lib/firebase';
/**
 * Tenant 2FA browser-only implementation.
 *
 * IMPORTANT: This is a device/browser-local second-step gate, not a trusted
 * server authorization factor. Secrets and recovery hashes remain in this
 * browser's localStorage; the short-lived verified state is in sessionStorage.
 * A user with browser/devtools access can bypass or reset this gate.
 */
export interface TenantTwoFactorStatus {
  enabled: boolean;
  verified: boolean;
  expiresAtMs: number;
}
export interface TenantTotpEnrollment {
  secret: string;
  otpauthUrl: string;
  expiresAtMs: number;
}
export interface TenantTotpEnrollmentResult {
  enabled: true;
  recoveryCodes: string[];
  sessionExpiresAtMs: number;
}
export interface TenantTwoFactorSession {
  verified: true;
  expiresAtMs: number;
}
interface RecoveryEntry { hash: string; used: boolean }
interface BrowserState {
  version: 1;
  uid: string;
  storeId: string;
  secret?: string;
  pendingSecret?: string;
  pendingExpiresAtMs?: number;
  recoveryCodes?: RecoveryEntry[];
  lastTotpStep?: number;
  failedAttempts?: number;
  lockUntilMs?: number;
}
const SESSION_TTL_MS = 15 * 60 * 1000;
const ENROLLMENT_TTL_MS = 10 * 60 * 1000;
const LOCK_MS = 60 * 1000;
const MAX_ATTEMPTS = 5;

function identity(storeId: string, uid: string) {
  const store = storeId.trim();
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(store)) throw new Error('A valid Store ID is required for Tenant 2FA.');
  if (!uid || uid.length > 128) throw new Error('A valid Firebase user ID is required.');
  return { store, uid, key: `nexora:tenant-2fa:v1:${store}:${uid}`, sessionKey: `nexora:tenant-2fa-session:v1:${store}:${uid}` };
}
function browserStorage() {
  if (typeof window === 'undefined' || !window.localStorage || !window.sessionStorage || !globalThis.crypto?.subtle) {
    throw new Error('Browser storage and Web Crypto are required for Tenant 2FA.');
  }
  return { local: window.localStorage, session: window.sessionStorage };
}
function load(storeId: string, uid: string) {
  const id = identity(storeId, uid);
  const { local } = browserStorage();
  const raw = local.getItem(id.key);
  let state: BrowserState = { version: 1, uid, storeId: id.store };
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as BrowserState;
      if (parsed.version === 1 && parsed.uid === uid && parsed.storeId === id.store) state = parsed;
    } catch { local.removeItem(id.key); }
  }
  return { id, state, local, session: browserStorage().session };
}
function save(local: Storage, key: string, state: BrowserState) {
  local.setItem(key, JSON.stringify(state));
}
function base32Encode(bytes: Uint8Array): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0, value = 0, output = '';
  for (const byte of bytes) {
    value = (value << 8) | byte; bits += 8;
    while (bits >= 5) { output += alphabet[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) output += alphabet[(value << (5 - bits)) & 31];
  return output;
}
function base32Decode(input: string): Uint8Array {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const clean = input.toUpperCase().replace(/=+$/g, '').replace(/\s/g, '');
  let bits = 0, value = 0;
  const out: number[] = [];
  for (const char of clean) {
    const index = alphabet.indexOf(char);
    if (index < 0) throw new Error('Invalid authenticator secret.');
    value = (value << 5) | index; bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return new Uint8Array(out);
}
async function totpAt(secret: string, step: number): Promise<string> {
  const secretBytes = base32Decode(secret);
  const rawKey = new Uint8Array(secretBytes).buffer as ArrayBuffer;
  const key = await crypto.subtle.importKey('raw', rawKey, { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
  const counter = new ArrayBuffer(8);
  const view = new DataView(counter);
  view.setUint32(4, step, false);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, counter));
  const offset = mac[mac.length - 1] & 15;
  const binary = ((mac[offset] & 127) << 24) | ((mac[offset + 1] & 255) << 16) | ((mac[offset + 2] & 255) << 8) | (mac[offset + 3] & 255);
  return String(binary % 1_000_000).padStart(6, '0');
}
async function matchingStep(secret: string, code: string): Promise<number | null> {
  if (!/^\d{6}$/.test(code)) return null;
  const current = Math.floor(Date.now() / 30_000);
  for (const step of [current - 1, current, current + 1]) {
    if (await totpAt(secret, step) === code) return step;
  }
  return null;
}
async function digest(value: string): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('');
}
function normalizeRecoveryCode(value: string): string {
  return value.toUpperCase().replace(/[^A-Z0-9]/g, '');
}
function newRecoveryCodes(): string[] {
  return Array.from({ length: 8 }, () => {
    const bytes = crypto.getRandomValues(new Uint8Array(8));
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('').toUpperCase();
    return `${hex.slice(0, 4)}-${hex.slice(4, 8)}-${hex.slice(8, 12)}-${hex.slice(12)}`;
  });
}
async function verifyCode(state: BrowserState, code: string): Promise<{ valid: boolean; step?: number; recovery?: RecoveryEntry[] }> {
  const normalized = code.trim().toUpperCase();
  if (state.secret) {
    const step = await matchingStep(state.secret, normalized);
    if (step !== null && step > (state.lastTotpStep ?? -1)) return { valid: true, step };
  }
  const entries = state.recoveryCodes ?? [];
  const hash = await digest(normalizeRecoveryCode(normalized));
  const index = entries.findIndex((entry) => !entry.used && entry.hash === hash);
  if (index >= 0) return { valid: true, recovery: entries.map((entry, i) => i === index ? { ...entry, used: true } : entry) };
  return { valid: false };
}
function assertNotLocked(state: BrowserState) {
  if ((state.lockUntilMs ?? 0) > Date.now()) {
    throw new Error('Too many attempts. Try again after the temporary lock expires.');
  }
}
function recordFailure(state: BrowserState, local: Storage, key: string) {
  const attempts = (state.failedAttempts ?? 0) + 1;
  state.failedAttempts = attempts >= MAX_ATTEMPTS ? 0 : attempts;
  state.lockUntilMs = attempts >= MAX_ATTEMPTS ? Date.now() + LOCK_MS : 0;
  save(local, key, state);
}
async function startSession(session: Storage, key: string, uid: string): Promise<number> {
  const user = auth.currentUser;
  if (!user || user.uid !== uid) throw new Error('The signed-in Tenant account changed. Sign in again.');
  const token = await getIdTokenResult(user);
  const authTime = Number(token.claims.auth_time);
  if (!Number.isSafeInteger(authTime) || authTime <= 0) throw new Error('The Firebase sign-in session is invalid. Sign in again.');
  const expiresAtMs = Date.now() + SESSION_TTL_MS;
  session.setItem(key, JSON.stringify({ expiresAtMs, authTime }));
  return expiresAtMs;
}

export async function getTenantTwoFactorStatus(storeId: string, uid: string): Promise<TenantTwoFactorStatus> {
  const { id, state, session } = load(storeId, uid);
  const enabled = Boolean(state.secret);
  let expiresAtMs = 0;
  let sessionAuthTime = 0;
  try {
    const stored = JSON.parse(session.getItem(id.sessionKey) ?? '{}') as { expiresAtMs?: number; authTime?: number };
    expiresAtMs = Number(stored.expiresAtMs ?? 0);
    sessionAuthTime = Number(stored.authTime ?? 0);
  } catch { session.removeItem(id.sessionKey); }
  const user = auth.currentUser;
  let currentAuthTime = 0;
  if (user?.uid === uid) {
    const token = await getIdTokenResult(user);
    currentAuthTime = Number(token.claims.auth_time ?? 0);
  }
  const verified = !enabled || (expiresAtMs > Date.now() && sessionAuthTime > 0 && sessionAuthTime === currentAuthTime);
  if (!verified && expiresAtMs) session.removeItem(id.sessionKey);
  return { enabled, verified, expiresAtMs: verified && enabled ? expiresAtMs : 0 };
}
export async function beginTenantTotpEnrollment(storeId: string, uid: string, email = ''): Promise<TenantTotpEnrollment> {
  const { id, state, local } = load(storeId, uid);
  if (state.secret) throw new Error('Tenant 2FA is already enabled for this browser account.');
  const now = Date.now();
  if (state.pendingSecret && (state.pendingExpiresAtMs ?? 0) > now) {
    const label = encodeURIComponent(`NEXORA:${email || uid}`);
    return { secret: state.pendingSecret, expiresAtMs: state.pendingExpiresAtMs!, otpauthUrl: `otpauth://totp/${label}?secret=${state.pendingSecret}&issuer=NEXORA&algorithm=SHA1&digits=6&period=30` };
  }
  const secret = base32Encode(crypto.getRandomValues(new Uint8Array(20)));
  const expiresAtMs = now + ENROLLMENT_TTL_MS;
  state.pendingSecret = secret;
  state.pendingExpiresAtMs = expiresAtMs;
  save(local, id.key, state);
  const label = encodeURIComponent(`NEXORA:${email || uid}`);
  return { secret, expiresAtMs, otpauthUrl: `otpauth://totp/${label}?secret=${secret}&issuer=NEXORA&algorithm=SHA1&digits=6&period=30` };
}
export async function confirmTenantTotpEnrollment(storeId: string, uid: string, code: string): Promise<TenantTotpEnrollmentResult> {
  const { id, state, local, session } = load(storeId, uid);
  assertNotLocked(state);
  if (!state.pendingSecret || (state.pendingExpiresAtMs ?? 0) <= Date.now()) throw new Error('The enrollment request expired. Start enrollment again.');
  const step = await matchingStep(state.pendingSecret, code.trim());
  if (step === null) { recordFailure(state, local, id.key); throw new Error('The authenticator code is incorrect.'); }
  const recoveryCodes = newRecoveryCodes();
  state.secret = state.pendingSecret;
  state.pendingSecret = undefined;
  state.pendingExpiresAtMs = undefined;
  state.recoveryCodes = await Promise.all(recoveryCodes.map(async (value) => ({ hash: await digest(normalizeRecoveryCode(value)), used: false })));
  state.lastTotpStep = step;
  state.failedAttempts = 0;
  state.lockUntilMs = 0;
  save(local, id.key, state);
  const sessionExpiresAtMs = await startSession(session, id.sessionKey, uid);
  return { enabled: true, recoveryCodes, sessionExpiresAtMs };
}
export async function verifyTenantTotp(storeId: string, uid: string, code: string): Promise<TenantTwoFactorSession> {
  const { id, state, local, session } = load(storeId, uid);
  assertNotLocked(state);
  if (!state.secret) throw new Error('Tenant 2FA is not enabled in this browser.');
  const result = await verifyCode(state, code);
  if (!result.valid) { recordFailure(state, local, id.key); throw new Error('The authenticator or recovery code is invalid.'); }
  if (result.step !== undefined) state.lastTotpStep = result.step;
  if (result.recovery) state.recoveryCodes = result.recovery;
  state.failedAttempts = 0;
  state.lockUntilMs = 0;
  save(local, id.key, state);
  return { verified: true, expiresAtMs: await startSession(session, id.sessionKey, uid) };
}
export async function disableTenantTotp(storeId: string, uid: string, code: string): Promise<{ enabled: false }> {
  const { id, state, local, session } = load(storeId, uid);
  assertNotLocked(state);
  const result = await verifyCode(state, code);
  if (!result.valid) { recordFailure(state, local, id.key); throw new Error('The authenticator or recovery code is invalid.'); }
  local.removeItem(id.key);
  session.removeItem(id.sessionKey);
  return { enabled: false };
}
export async function regenerateTenantRecoveryCodes(storeId: string, uid: string, code: string): Promise<{ recoveryCodes: string[] }> {
  const { id, state, local } = load(storeId, uid);
  assertNotLocked(state);
  const result = await verifyCode(state, code);
  if (!result.valid) { recordFailure(state, local, id.key); throw new Error('The authenticator or recovery code is invalid.'); }
  if (result.step !== undefined) state.lastTotpStep = result.step;
  if (result.recovery) state.recoveryCodes = result.recovery;
  const recoveryCodes = newRecoveryCodes();
  state.recoveryCodes = await Promise.all(recoveryCodes.map(async (value) => ({ hash: await digest(value), used: false })));
  state.failedAttempts = 0;
  state.lockUntilMs = 0;
  save(local, id.key, state);
  return { recoveryCodes };
}
