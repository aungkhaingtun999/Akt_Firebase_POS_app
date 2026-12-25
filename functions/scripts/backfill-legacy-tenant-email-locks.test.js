"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {
  normalizeEmail,
  validEmail,
  lockIdFor,
} = require("./backfill-legacy-tenant-email-locks");

test("normalizes email consistently", () => {
  assert.equal(normalizeEmail("  Owner@Example.COM "), "owner@example.com");
});

test("rejects malformed email values", () => {
  assert.equal(validEmail(""), false);
  assert.equal(validEmail("not-an-email"), false);
  assert.equal(validEmail("owner@example.com"), true);
});

test("lock ID is deterministic for normalized email", () => {
  assert.equal(lockIdFor(normalizeEmail(" Owner@Example.com ")), lockIdFor("owner@example.com"));
});

test("backfill defaults to dry-run and only writes with explicit --apply", () => {
  const source = fs.readFileSync(
    path.join(__dirname, "backfill-legacy-tenant-email-locks.js"),
    "utf8",
  );
  assert.match(source, /const apply = process\.argv\.includes\("--apply"\)/);
  assert.match(source, /tx\.create\(lockRef/);
  assert.doesNotMatch(source, /tx\.set\(lockRef/);
  assert.doesNotMatch(source, /tx\.update\(/);
  assert.doesNotMatch(source, /tx\.delete\(/);
});

test("backfill explicitly skips duplicate groups and refuses mismatched locks", () => {
  const source = fs.readFileSync(
    path.join(__dirname, "backfill-legacy-tenant-email-locks.js"),
    "utf8",
  );
  assert.match(source, /SKIP_DUPLICATE_EMAIL/);
  assert.match(source, /CONFLICT_LOCK_OWNED_OR_MISMATCHED/);
  assert.match(source, /currentLock\.exists/);
});
