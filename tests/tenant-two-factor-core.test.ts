import test from "node:test";
import assert from "node:assert/strict";
import {
  base32Encode,
  hotp,
  verifyTotp,
  makeRecoveryCodes,
  matchRecoveryCode,
} from "../functions/src/ownerTwoFactorCore.ts";

test("TOTP HOTP primitive matches the published RFC 4226 counter vector", () => {
  const secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
  assert.equal(hotp(secret, 1), "287082");
});

test("TOTP verification accepts the current 30-second step and rejects malformed or stale codes", () => {
  const secret = base32Encode(Buffer.from("01234567890123456789"));
  const nowMs = 1_700_000_010_000;
  const step = Math.floor(nowMs / 30_000);
  const code = hotp(secret, step);
  assert.equal(verifyTotp(secret, code, nowMs), step);
  assert.equal(verifyTotp(secret, "12-34", nowMs), null);
  assert.equal(verifyTotp(secret, "abcdef", nowMs), null);
  assert.equal(verifyTotp(secret, hotp(secret, step - 3), nowMs), null);
});

test("recovery code generation creates eight unique, salted, non-plaintext entries", () => {
  const generated = makeRecoveryCodes();
  assert.equal(generated.plainCodes.length, 8);
  assert.equal(generated.entries.length, 8);
  assert.equal(new Set(generated.plainCodes).size, 8);
  for (const [index, entry] of generated.entries.entries()) {
    assert.equal(entry.used, false);
    assert.equal(entry.algorithm, "scrypt-v1");
    assert.match(entry.salt, /^[a-f0-9]{32}$/);
    assert.match(entry.hash, /^[a-f0-9]{64}$/);
    assert.notEqual(entry.hash, generated.plainCodes[index]);
    assert.equal(matchRecoveryCode(generated.plainCodes[index], generated.entries), index);
  }
});

test("recovery codes are single-use and formatting is normalized", () => {
  const generated = makeRecoveryCodes();
  const first = generated.plainCodes[0];
  const entries = generated.entries.map((entry, index) =>
    index === 0 ? { ...entry, used: true } : entry
  );
  assert.equal(matchRecoveryCode(first.toLowerCase().replaceAll("-", " "), entries), -1);
  assert.equal(matchRecoveryCode(generated.plainCodes[1].replaceAll("-", ""), entries), 1);
});

test("recovery-code matcher rejects malformed hashes, salts and short inputs", () => {
  const generated = makeRecoveryCodes();
  const malformed = [
    { ...generated.entries[0], salt: "not-a-salt" },
    { ...generated.entries[0], hash: "bad-hash" },
    { ...generated.entries[0], algorithm: "unknown" as never },
  ];
  assert.equal(matchRecoveryCode("123", generated.entries), -1);
  assert.equal(matchRecoveryCode(generated.plainCodes[0], malformed), -1);
});
