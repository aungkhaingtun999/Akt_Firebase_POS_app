import { randomBytes, createHash, createHmac, timingSafeEqual, scryptSync } from "node:crypto";

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export type RecoveryEntry = { salt: string; hash: string; used: boolean; algorithm?: "scrypt-v1" | "sha256-v1" };

export function base32Encode(input: Uint8Array): string {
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

export function base32Decode(input: string): Buffer {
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

export function hotp(secret: string, counter: number): string {
  const key = base32Decode(secret);
  if (key.length < 16) throw new Error("Invalid authenticator secret.");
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


export function isRecentOwnerAuthentication(authTimeSeconds: number, nowMs: number, maxAgeMs = 10 * 60 * 1000): boolean {
  if (!Number.isSafeInteger(authTimeSeconds) || authTimeSeconds <= 0 || !Number.isFinite(nowMs)) return false;
  const authenticatedAtMs = authTimeSeconds * 1000;
  return authenticatedAtMs <= nowMs + 60_000 && nowMs - authenticatedAtMs <= maxAgeMs;
}

export function hasActivePendingEnrollment(hasPendingSecret: boolean, pendingExpiresAtMs: number, nowMs: number): boolean {
  return hasPendingSecret && Number.isFinite(pendingExpiresAtMs) && pendingExpiresAtMs > nowMs;
}

export function verifyTotp(secret: string, token: string, nowMs = Date.now()): number | null {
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

export function normalizeRecoveryCode(code: string): string {
  return code.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

export function hashRecoveryCode(
  code: string,
  saltHex: string,
  algorithm: "scrypt-v1" | "sha256-v1" = "scrypt-v1",
): Buffer {
  const normalized = normalizeRecoveryCode(code);
  if (algorithm === "sha256-v1") {
    return createHash("sha256").update(`${saltHex}:${normalized}`).digest();
  }
  return scryptSync(normalized, Buffer.from(saltHex, "hex"), 32);
}

export function makeRecoveryCodes(): { plainCodes: string[]; entries: RecoveryEntry[] } {
  const plainCodes: string[] = [];
  const entries: RecoveryEntry[] = [];
  for (let i = 0; i < 8; i += 1) {
    const raw = base32Encode(randomBytes(10));
    const code = raw.match(/.{1,4}/g)?.join("-") ?? raw;
    const salt = randomBytes(16).toString("hex");
    const hash = hashRecoveryCode(code, salt).toString("hex");
    plainCodes.push(code);
    entries.push({ salt, hash, used: false, algorithm: "scrypt-v1" });
  }
  return { plainCodes, entries };
}

export function matchRecoveryCode(code: string, entries: RecoveryEntry[]): number {
  if (normalizeRecoveryCode(code).length < 8) return -1;
  let matchedIndex = -1;
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (!entry || entry.used !== false) continue;
    const algorithm = entry.algorithm
      ?? (entry.salt.length === 24 ? "sha256-v1" : "scrypt-v1");
    if (
      (algorithm !== "sha256-v1" && algorithm !== "scrypt-v1")
      || !/^(?:[a-f0-9]{24}|[a-f0-9]{32})$/i.test(entry.salt)
      || !/^[a-f0-9]{64}$/i.test(entry.hash)
    ) continue;
    const candidate = hashRecoveryCode(code, entry.salt, algorithm);
    const expected = Buffer.from(entry.hash, "hex");
    const matches = candidate.length === expected.length && timingSafeEqual(candidate, expected);
    if (matches && matchedIndex < 0) matchedIndex = i;
  }
  return matchedIndex;
}
