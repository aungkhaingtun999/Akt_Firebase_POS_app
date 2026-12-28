import {
  buildRecoveryCodeScope,
  generateSaltHex,
  hashScopedSecret,
  verifyScopedSecret,
} from './crypto';

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let output = '';
  for (let i = 0; i < bytes.length; i += 1) {
    value = (value << 8) | bytes[i];
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return output;
}

export function base32Decode(input: string): Uint8Array {
  const clean = input.toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0;
  let value = 0;
  const output: number[] = [];
  for (let i = 0; i < clean.length; i += 1) {
    const idx = BASE32_ALPHABET.indexOf(clean[i]);
    if (idx === -1) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      output.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return new Uint8Array(output);
}

/**
 * Generates a unique 160-bit CSPRNG Base32 TOTP secret (32 chars).
 */
export function generateTotpSecret(byteLength = 20): string {
  const bytes = new Uint8Array(Math.max(20, byteLength));
  crypto.getRandomValues(bytes);
  return base32Encode(bytes);
}

export function generateRecoverySetId(): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export function formatTotpSecretForDisplay(secret: string): string {
  return secret.replace(/(.{4})/g, '$1 ').trim();
}

export function buildOtpAuthUri(params: {
  secret: string;
  accountEmail: string;
  issuer?: string;
}): string {
  const issuer = params.issuer ?? 'Akt_A_SS ERP';
  const label = encodeURIComponent(`${issuer}:${params.accountEmail}`);
  const encIssuer = encodeURIComponent(issuer);
  return `otpauth://totp/${label}?secret=${params.secret}&issuer=${encIssuer}&algorithm=SHA1&digits=6&period=30`;
}

export function currentTotpStep(nowMs = Date.now(), periodSec = 30): number {
  return Math.floor(nowMs / 1000 / periodSec);
}

export function isTotpStepReplay(matchedStep: number, lastUsedTotpStep?: number): boolean {
  if (typeof lastUsedTotpStep !== 'number' || lastUsedTotpStep <= 0) return false;
  return matchedStep <= lastUsedTotpStep;
}

async function computeHotp(secretBase32: string, counter: number, digits = 6): Promise<string> {
  const keyBytes = base32Decode(secretBase32);
  const keyCopy = new Uint8Array(keyBytes.length);
  keyCopy.set(keyBytes);

  const counterBuf = new ArrayBuffer(8);
  const view = new DataView(counterBuf);
  const high = Math.floor(counter / 0x100000000);
  const low = counter >>> 0;
  view.setUint32(0, high, false);
  view.setUint32(4, low, false);

  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    keyCopy,
    { name: 'HMAC', hash: 'SHA-1' },
    false,
    ['sign'],
  );

  const hmac = new Uint8Array(await crypto.subtle.sign('HMAC', cryptoKey, counterBuf));
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);

  return (binary % 10 ** digits).toString().padStart(digits, '0');
}

export async function generateTotpCodeForStep(
  secretBase32: string,
  step: number,
  digits = 6,
): Promise<string> {
  return computeHotp(secretBase32, step, digits);
}

function constantTimeEquals(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export interface TotpVerifyResult {
  valid: boolean;
  matchedStep: number | null;
}

/**
 * Verifies a 6-digit RFC 6238 TOTP code with tight ±1 window (±30s) clock-skew tolerance
 * and returns the matched time step so callers can enforce monotonic replay protection.
 */
export async function verifyTotpCodeWithStep(
  secretBase32: string,
  token: string,
  options?: {
    periodSec?: number;
    windowSteps?: number;
    nowMs?: number;
  },
): Promise<TotpVerifyResult> {
  const clean = token.replace(/\s+/g, '');
  if (!/^\d{6}$/.test(clean) || !secretBase32) {
    return { valid: false, matchedStep: null };
  }

  const periodSec = options?.periodSec ?? 30;
  const windowSteps = options?.windowSteps ?? 1;
  const currentCounter = currentTotpStep(options?.nowMs ?? Date.now(), periodSec);
  let matchedStep: number | null = null;

  for (let offset = -windowSteps; offset <= windowSteps; offset += 1) {
    const candidateStep = currentCounter + offset;
    if (candidateStep < 0) continue;
    const expected = await computeHotp(secretBase32, candidateStep);
    if (constantTimeEquals(clean, expected) && matchedStep === null) {
      matchedStep = candidateStep;
    }
  }
  return { valid: matchedStep !== null, matchedStep };
}

/**
 * Boolean wrapper around verifyTotpCodeWithStep for enrollment checks and tests.
 */
export async function verifyTotpCode(
  secretBase32: string,
  token: string,
  periodSec = 30,
  windowSteps = 1,
  nowMs?: number,
): Promise<boolean> {
  const result = await verifyTotpCodeWithStep(secretBase32, token, {
    periodSec,
    windowSteps,
    nowMs,
  });
  return result.valid;
}

export interface RecoveryCodeEntry {
  salt: string;
  hash: string;
  used: boolean;
  usedAtMs?: number;
}

/**
 * Generates unique CSPRNG recovery codes hashed with PBKDF2-SHA256 bound to `ownerUid`
 * so codes are strictly isolated per tenant/owner account.
 */
export async function generateRecoveryCodes(
  count = 8,
  ownerUid = '',
): Promise<{
  plainCodes: string[];
  hashedEntries: RecoveryCodeEntry[];
  recoverySetId: string;
}> {
  if (!ownerUid.trim()) {
    throw new Error('ownerUid is required to generate UID-bound recovery codes.');
  }
  const scope = buildRecoveryCodeScope(ownerUid);
  const plainCodes: string[] = [];
  const seen = new Set<string>();
  const hashedEntries: RecoveryCodeEntry[] = [];

  let guard = 0;
  while (plainCodes.length < count && guard < count * 10) {
    guard += 1;
    const raw = new Uint8Array(6);
    crypto.getRandomValues(raw);
    const codeStr = base32Encode(raw).slice(0, 8);
    if (seen.has(codeStr)) continue;
    seen.add(codeStr);
    const formatted = `${codeStr.slice(0, 4)}-${codeStr.slice(4, 8)}`;
    const salt = generateSaltHex(16);
    const hash = await hashScopedSecret(normalizeRecoveryCode(formatted), salt, scope);
    plainCodes.push(formatted);
    hashedEntries.push({ salt, hash, used: false });
  }
  return { plainCodes, hashedEntries, recoverySetId: generateRecoverySetId() };
}

export function normalizeRecoveryCode(code: string): string {
  return code.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

/**
 * Matches a recovery code against unused entries bound strictly to `ownerUid`.
 */
export async function findMatchingRecoveryCodeIndex(
  inputCode: string,
  entries: RecoveryCodeEntry[],
  ownerUid = '',
): Promise<number> {
  const normalized = normalizeRecoveryCode(inputCode);
  if (normalized.length < 6 || !ownerUid.trim()) return -1;
  const scope = buildRecoveryCodeScope(ownerUid);
  let matchedIdx = -1;
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (!entry || entry.used || !entry.salt || !entry.hash) continue;
    const ok = await verifyScopedSecret(normalized, entry.salt, entry.hash, scope);
    if (ok && matchedIdx === -1) matchedIdx = i;
  }
  return matchedIdx;
}
