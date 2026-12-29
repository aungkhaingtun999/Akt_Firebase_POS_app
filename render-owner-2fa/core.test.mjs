import test from "node:test";
import assert from "node:assert/strict";
import { b32Decode, b32Encode, hotp, verifyTotp, makeRecoveryCodes, matchRecovery } from "./core.mjs";

test("Base32 round-trip preserves random bytes", () => {
  const bytes=Buffer.from("00112233445566778899aabbccddeeff","hex");
  assert.deepEqual(b32Decode(b32Encode(bytes)),bytes);
});

test("HOTP matches RFC 4226 counter-zero vector", () => {
  const secret="GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
  assert.equal(hotp(secret,0),"755224");
});

test("TOTP accepts the matching time step and rejects malformed tokens", () => {
  const secret="GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
  assert.equal(verifyTotp(secret,"287082",59000),1);
  assert.equal(verifyTotp(secret,"28-7082",59000),null);
});

test("Recovery codes are single-use when the persisted entry is marked used", () => {
  const {codes,entries}=makeRecoveryCodes();
  assert.equal(entries.length,8);
  const index=matchRecovery(codes[0],entries);
  assert.notEqual(index,-1);
  entries[index]={...entries[index],used:true};
  assert.equal(matchRecovery(codes[0],entries),-1);
});

test("Unknown or malformed recovery codes never match", () => {
  const {entries}=makeRecoveryCodes();
  assert.equal(matchRecovery("not-a-real-code",entries),-1);
});
