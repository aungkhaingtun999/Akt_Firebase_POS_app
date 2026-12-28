import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  base32Decode,
  base32Encode,
  hotp,
  hasActivePendingEnrollment,
  isRecentOwnerAuthentication,
  makeRecoveryCodes,
  matchRecoveryCode,
  verifyTotp,
} from "../src/ownerTwoFactorCore.js";

test("Base32 encoding and decoding follow the RFC alphabet", () => {
  const input = Buffer.from("foobar", "utf8");
  const encoded = base32Encode(input);
  assert.equal(encoded, "MZXW6YTBOI");
  assert.deepEqual(base32Decode(encoded), input);
});

test("HOTP matches the RFC 4226 SHA-1 test vector", () => {
  const secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
  assert.equal(hotp(secret, 0), "755224");
});


test("Owner enrollment requires recent authentication and rejects future auth times", () => {
  const now = 1_800_000_000_000;
  const recentAuthTime = Math.floor((now - 9 * 60 * 1000) / 1000);
  const expiredAuthTime = Math.floor((now - 11 * 60 * 1000) / 1000);
  const futureAuthTime = Math.floor((now + 2 * 60 * 1000) / 1000);
  assert.equal(isRecentOwnerAuthentication(recentAuthTime, now), true);
  assert.equal(isRecentOwnerAuthentication(expiredAuthTime, now), false);
  assert.equal(isRecentOwnerAuthentication(futureAuthTime, now), false);
  assert.equal(isRecentOwnerAuthentication(0, now), false);
});

test("An unexpired pending enrollment cannot be replaced", () => {
  const now = 1_800_000_000_000;
  assert.equal(hasActivePendingEnrollment(true, now + 1, now), true);
  assert.equal(hasActivePendingEnrollment(true, now, now), false);
  assert.equal(hasActivePendingEnrollment(false, now + 60_000, now), false);
});

test("TOTP accepts only the current step or one adjacent 30-second step", () => {
  const secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
  const currentStep = 100;
  const nowMs = currentStep * 30_000;
  const current = hotp(secret, currentStep);
  const adjacent = hotp(secret, currentStep - 1);
  const twoBehind = hotp(secret, currentStep - 2);
  const twoAhead = hotp(secret, currentStep + 2);
  const outsideWindow = hotp(secret, currentStep + 3);
  assert.equal(verifyTotp(secret, current, nowMs), currentStep);
  assert.equal(verifyTotp(secret, adjacent, nowMs), currentStep - 1);
  assert.equal(verifyTotp(secret, twoBehind, nowMs), null);
  assert.equal(verifyTotp(secret, twoAhead, nowMs), null);
  assert.equal(verifyTotp(secret, outsideWindow, nowMs), null);
  assert.equal(verifyTotp(secret, "12345", nowMs), null);
  assert.equal(verifyTotp(secret, "abcdef", nowMs), null);
});

test("Recovery codes are random, salted, hashed, and one-time", () => {
  const generated = makeRecoveryCodes();
  assert.equal(generated.plainCodes.length, 8);
  assert.equal(generated.entries.length, 8);
  assert.equal(new Set(generated.plainCodes).size, 8);
  assert.ok(generated.entries.every((entry) =>
    /^[a-f0-9]{32}$/i.test(entry.salt)
    && /^[a-f0-9]{64}$/i.test(entry.hash)
    && entry.used === false
  ));
  assert.ok(generated.entries.every((entry) => !generated.plainCodes.includes(entry.hash)));

  const sample = generated.plainCodes[3];
  const matched = matchRecoveryCode(sample, generated.entries);
  assert.equal(matched, 3);
  assert.equal(matchRecoveryCode("NOT-A-VALID-CODE", generated.entries), -1);

  generated.entries[matched].used = true;
  assert.equal(matchRecoveryCode(sample, generated.entries), -1);
});

test("legacy SHA-256 recovery codes remain usable after server migration", () => {
  const salt = "0123456789abcdef01234567";
  const legacyCode = "ABCD-EFGH";
  const hash = createHash("sha256")
    .update(`${salt}:ABCDEFGH`)
    .digest("hex");
  const entries = [{ salt, hash, used: false }];

  assert.equal(matchRecoveryCode(legacyCode, entries), 0);
  entries[0].used = true;
  assert.equal(matchRecoveryCode(legacyCode, entries), -1);
});
