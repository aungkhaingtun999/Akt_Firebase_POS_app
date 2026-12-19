#!/usr/bin/env node
"use strict";

/**
 * Read-only full audit of tenant licenses AND email-lock collection.
 * Production database ID is intentionally fixed to the application's DB.
 * Writes only a local JSON report; never mutates Firestore.
 */
const fs = require("node:fs");
const path = require("node:path");
const { initializeApp, applicationDefault } = require("firebase-admin/app");
const { FieldPath, getFirestore } = require("firebase-admin/firestore");

const DATABASE_ID = "ai-studio-a80fad14-e038-4f41-b918-37b345cf62aa";
const LICENSES = "tenantLicenses";
const LOCKS = "tenantLicenseEmailLocks";
const PAGE_SIZE = 200;

function normalizeEmail(value) {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}
function validEmail(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}
function lockIdFor(email) {
  return Array.from(Buffer.from(email, "utf8"), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}
async function readAll(db, collection) {
  const docs = [];
  let cursor = null;
  while (true) {
    let q = db.collection(collection)
      .orderBy(FieldPath.documentId())
      .limit(PAGE_SIZE);
    if (cursor) q = q.startAfter(cursor);
    const snap = await q.get();
    if (snap.empty) break;
    docs.push(...snap.docs);
    cursor = snap.docs[snap.docs.length - 1];
    if (snap.size < PAGE_SIZE) break;
  }
  return docs;
}
async function getByRefs(db, refs) {
  const out = [];
  for (let i = 0; i < refs.length; i += 100) {
    out.push(...await db.getAll(...refs.slice(i, i + 100)));
  }
  return out;
}
async function main() {
  const outputArg = process.argv.includes("--output")
    ? process.argv[process.argv.indexOf("--output") + 1]
    : undefined;
  const outputPath = path.resolve(outputArg ||
    `legacy-email-lock-audit-v2-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  const app = initializeApp({ credential: applicationDefault() });
  const db = getFirestore(app, DATABASE_ID);
  try {
    const [licenseDocs, lockDocs] = await Promise.all([
      readAll(db, LICENSES),
      readAll(db, LOCKS),
    ]);
    const emailGroups = new Map();
    const licenseById = new Map(licenseDocs.map(d => [d.id, d]));
    const licenseResults = [];

    for (const doc of licenseDocs) {
      const raw = doc.get("ownerEmail");
      const email = normalizeEmail(raw);
      const issues = [];
      if (!email || !validEmail(email)) issues.push("missing_or_malformed_owner_email");
      if (raw !== email) issues.push("owner_email_needs_normalization");
      if (email) {
        const ids = emailGroups.get(email) || [];
        ids.push(doc.id);
        emailGroups.set(email, ids);
      }
      licenseResults.push({ storeId: doc.id, rawEmail: raw ?? null, normalizedEmail: email || null, issues });
    }

    const lockResults = [];
    const lockRefs = lockDocs\n      .map(d => String(d.get("storeId") || ""))\n      .filter(Boolean)\n      .map(storeId => db.collection(LICENSES).doc(storeId));
    const referencedLicenses = await getByRefs(db, lockRefs);
    const referencedById = new Map(referencedLicenses.map(d => [d.id, d]));

    for (const lock of lockDocs) {
      const data = lock.data();
      const email = normalizeEmail(data.ownerEmail);
      const storeId = typeof data.storeId === "string" ? data.storeId : "";
      const license = referencedById.get(storeId);
      const issues = [];
      if (!email || !validEmail(email)) issues.push("lock_missing_or_malformed_email");
      if (!storeId) issues.push("lock_missing_store_id");
      if (!license?.exists) issues.push("orphan_lock_missing_license");
      else if (normalizeEmail(license.get("ownerEmail")) !== email) issues.push("lock_email_does_not_match_license");
      else if (lock.id !== lockIdFor(email)) issues.push("lock_document_id_mismatch");
      lockResults.push({ lockId: lock.id, ownerEmail: email || null, storeId: storeId || null, issues });
    }

    const duplicates = [...emailGroups.entries()]
      .filter(([, ids]) => ids.length > 1)
      .map(([email, storeIds]) => ({ normalizedEmail: email, storeIds }));
    const expectedLockByStore = new Map(lockResults.map(x => [x.storeId, x]));
    for (const row of licenseResults) {
      if (row.normalizedEmail) {
        const lock = expectedLockByStore.get(row.storeId);
        if (!lock) row.issues.push("missing_email_lock");
        else if (lock.ownerEmail !== row.normalizedEmail) row.issues.push("email_lock_owner_mismatch");
      } else {
        row.issues.push("cannot_derive_expected_lock");
      }
      if (row.normalizedEmail && row.normalizedEmail !==
          normalizeEmail(licenseById.get(row.storeId)?.get("ownerEmailNormalized"))) {
        row.issues.push("missing_or_mismatched_normalized_email_index");
      }
    }

    const report = {
      generatedAt: new Date().toISOString(),
      databaseId: DATABASE_ID,
      mode: "READ_ONLY_NO_FIRESTORE_WRITES",
      scannedTenantLicenses: licenseDocs.length,
      scannedEmailLocks: lockDocs.length,
      duplicateNormalizedEmailGroups: duplicates.length,
      duplicateEmailGroups: duplicates,
      licenseIssues: licenseResults.filter(x => x.issues.length),
      lockIssues: lockResults.filter(x => x.issues.length),
      reviewGate: "Do not backfill duplicate groups or any conflicting/orphan lock. Human review required.",
    };
    fs.writeFileSync(outputPath, JSON.stringify(report, null, 2), { flag: "wx" });
    console.log(JSON.stringify({
      databaseId: DATABASE_ID,
      mode: report.mode,
      scannedTenantLicenses: report.scannedTenantLicenses,
      scannedEmailLocks: report.scannedEmailLocks,
      duplicateNormalizedEmailGroups: report.duplicateNormalizedEmailGroups,
      licenseIssueCount: report.licenseIssues.length,
      lockIssueCount: report.lockIssues.length,
      reportPath: outputPath,
      firestoreWrites: 0,
    }, null, 2));
    if (duplicates.length || report.licenseIssues.length || report.lockIssues.length) process.exitCode = 2;
  } finally {
    await app.delete();
  }
}
if (require.main === module) main().catch(err => {
  console.error("Read-only full email-lock audit failed:", err);
  process.exitCode = 1;
});
module.exports = { normalizeEmail, validEmail, lockIdFor };
