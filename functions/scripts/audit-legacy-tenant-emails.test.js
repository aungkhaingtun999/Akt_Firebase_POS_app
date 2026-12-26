"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { normalizeEmail, lockIdFor, validEmail } = require("./audit-legacy-tenant-emails.js");

test("normalizes legacy email casing and surrounding whitespace", () => {
  assert.equal(normalizeEmail("  Owner@Example.COM  "), "owner@example.com");
});
test("uses the same UTF-8 hex lock ID for equivalent normalized emails", () => {
  assert.equal(lockIdFor(normalizeEmail(" Owner@Example.COM ")), "6f776e6572406578616d706c652e636f6d");
  assert.equal(lockIdFor(normalizeEmail("owner@example.com")), lockIdFor(normalizeEmail("OWNER@example.COM")));
  assert.equal(lockIdFor(normalizeEmail("  ")), "");
});
test("flags malformed or missing owner email values", () => {
  assert.equal(validEmail("owner@example.com"), true);
  assert.equal(validEmail("not-an-email"), false);
  assert.equal(validEmail(""), false);
});
test("audit source uses pagination and contains no Firestore mutation calls", () => {
  const source = fs.readFileSync(path.join(__dirname, "audit-legacy-tenant-emails.js"), "utf8");
  assert.match(source, /\.orderBy\(FieldPath\.documentId\(\)\)/);
  assert.match(source, /\.startAfter\(lastDoc\)/);
  assert.match(source, /\.limit\(pageSize\)/);
  assert.match(source, /const PROJECT_ID = "akt-firebase-pos-staging"/);\n  assert.match(source, /const DATABASE_ID = "\(default\)"/);\n  assert.match(source, /projectId: PROJECT_ID/);\n  assert.doesNotMatch(source, /ai-studio-a80fad14-e038-4f41-b918-37b345cf62aa/);\n  assert.match(source, /mode: "READ_ONLY_NO_FIRESTORE_WRITES"/);
  assert.doesNotMatch(source, /(?:db|lockRef|docRef|batch)\.(?:set|create|update|delete)\s*\(/);
  assert.doesNotMatch(source, /\.collection\([^)]*\)\.doc\([^)]*\)\.(?:set|create|update|delete)\s*\(/);
});
