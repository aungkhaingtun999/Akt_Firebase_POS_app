const PBKDF2_PREFIX = 'p2:';
const PBKDF2_ITERATIONS = 100_000;
const PBKDF2_KEY_BITS = 256;

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function constantTimeEquals(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export function generateSaltHex(byteLength = 16): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return bytesToHex(bytes);
}

/**
 * Domain-separated scope for store-level owner/staff PINs so matching PINs across
 * different tenants (or different users inside the same tenant) never produce the same hash.
 */
export function buildTenantPinScope(storeId: string, subjectId: string): string {
  return `store:${storeId.trim()}:subject:${subjectId.trim()}`;
}

/**
 * Domain-separated scope for per-UID TOTP recovery codes.
 */
export function buildRecoveryCodeScope(ownerUid: string): string {
  return `totp-recovery:${ownerUid.trim()}`;
}

/**
 * Legacy salted SHA-256 helper retained for backward-compatible verification only.
 */
export async function hashSecret(secret: string, saltHex: string): Promise<string> {
  const encoder = new TextEncoder();
  const data = encoder.encode(`${saltHex}:${secret}`);
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);
  return bytesToHex(new Uint8Array(hashBuffer));
}

/**
 * Derives a tenant/UID-scoped PBKDF2-SHA256 hash encoded as `p2:<64-hex-chars>` (67 chars,
 * fitting safely within Firestore's 128-char hash field limit).
 */
export async function hashScopedSecret(
  secret: string,
  saltHex: string,
  scope: string,
): Promise<string> {
  if (!scope.trim()) {
    throw new Error('Security scope is required when hashing credentials.');
  }
  const encoder = new TextEncoder();
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    encoder.encode(`${scope}:${secret}`),
    { name: 'PBKDF2' },
    false,
    ['deriveBits'],
  );
  const derived = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: encoder.encode(`${scope}:${saltHex}`),
      iterations: PBKDF2_ITERATIONS,
      hash: 'SHA-256',
    },
    keyMaterial,
    PBKDF2_KEY_BITS,
  );
  return `${PBKDF2_PREFIX}${bytesToHex(new Uint8Array(derived))}`;
}

export async function verifySecret(
  secret: string,
  saltHex: string,
  expectedHashHex: string,
): Promise<boolean> {
  if (!expectedHashHex || !saltHex) return false;
  const computed = await hashSecret(secret, saltHex);
  return constantTimeEquals(computed, expectedHashHex);
}

/**
 * Verifies a credential against a stored hash strictly scoped to the tenant/UID.
 * - `p2:...` hashes MUST match the exact PBKDF2 scope (never transferable across tenants/UIDs).
 * - Legacy unprefixed SHA-256 hashes fall back only within the already-authenticated caller's record.
 */
export async function verifyScopedSecret(
  secret: string,
  saltHex: string,
  expectedHash: string,
  scope: string,
): Promise<boolean> {
  if (!expectedHash || !saltHex || !scope.trim()) return false;
  if (expectedHash.startsWith(PBKDF2_PREFIX)) {
    const computed = await hashScopedSecret(secret, saltHex, scope);
    return constantTimeEquals(computed, expectedHash);
  }
  return verifySecret(secret, saltHex, expectedHash);
}
