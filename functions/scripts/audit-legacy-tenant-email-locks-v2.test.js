"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { normalizeEmail, validEmail, lockIdFor } = require("./audit-legacy-tenant-email-locks-v2");

test("normalizes and validates owner email", () => {
  assert.equal(normalizeEmail(" Owner@Example.COM "), "owner@example.com");
  assert.equal(validEmail("owner@example.com"), true);
  assert.equal(validEmail("invalid"), false);
});

test("derives deterministic UTF-8 lock id", () => {
  assert.equal(lockIdFor("owner@example.com"), lockIdFor(normalizeEmail(" Owner@Example.com ")));
});

test("audit reads both collections and flags orphan locks without writes", () => {
  const source = fs.readFileSync(path.join(__dirname, "audit-legacy-tenant-email-locks-v2.js"), "utf8");
  assert.match(source, /readAll\(db, LICENSES\)/);
  assert.match(source, /readAll\(db, LOCKS\)/);
  assert.match(source, /orphan_lock_missing_license/);
  assert.match(source, /READ_ONLY_NO_FIRESTORE_WRITES/);
  assert.doesNotMatch(source, /\.set\(/);
  assert.doesNotMatch(source, /\.create\(/);
  assert.doesNotMatch(source, /\.update\(/);
  assert.doesNotMatch(source, /\.delete\(/);
});
