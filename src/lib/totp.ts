import { generateSaltHex, hashSecret, verifySecret } from './crypto';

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

export function generateTotpSecret(byteLength = 20): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return base32Encode(bytes);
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

function constantTimeEquals(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

/**
 * Verifies a 6-digit RFC 6238 TOTP code with ±1 window (±30s) clock-skew tolerance.
 */
export async function verifyTotpCode(
  secretBase32: string,
  token: string,
  periodSec = 30,
  windowSteps = 2,
): Promise<boolean> {
  const clean = token.replace(/\s+/g, '');
  if (!/^\d{6}$/.test(clean) || !secretBase32) return false;

  const currentCounter = Math.floor(Date.now() / 1000 / periodSec);
  for (let offset = -windowSteps; offset <= windowSteps; offset += 1) {
    const expected = await computeHotp(secretBase32, currentCounter + offset);
    if (constantTimeEquals(clean, expected)) {
      return true;
    }
  }
  return false;
}

export interface RecoveryCodeEntry {
  salt: string;
  hash: string;
  used: boolean;
}

export async function generateRecoveryCodes(count = 8): Promise<{
  plainCodes: string[];
  hashedEntries: RecoveryCodeEntry[];
}> {
  const plainCodes: string[] = [];
  const hashedEntries: RecoveryCodeEntry[] = [];

  for (let i = 0; i < count; i += 1) {
    const raw = new Uint8Array(5);
    crypto.getRandomValues(raw);
    const codeStr = base32Encode(raw).slice(0, 8);
    const formatted = `${codeStr.slice(0, 4)}-${codeStr.slice(4, 8)}`;
    const salt = generateSaltHex(12);
    const hash = await hashSecret(normalizeRecoveryCode(formatted), salt);
    plainCodes.push(formatted);
    hashedEntries.push({ salt, hash, used: false });
  }
  return { plainCodes, hashedEntries };
}

export function normalizeRecoveryCode(code: string): string {
  return code.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export async function findMatchingRecoveryCodeIndex(
  inputCode: string,
  entries: RecoveryCodeEntry[],
): Promise<number> {
  const normalized = normalizeRecoveryCode(inputCode);
  if (normalized.length < 6) return -1;
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (entry.used) continue;
    const ok = await verifySecret(normalized, entry.salt, entry.hash);
    if (ok) return i;
  }
  return -1;
}
