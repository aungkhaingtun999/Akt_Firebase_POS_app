#!/usr/bin/env node
"use strict";

/**
 * Staging-only, read-only audit of tenant owner email and lock integrity.
 * Firestore access is read-only; the JSON report is written locally only.
 */
const fs = require("node:fs");
const path = require("node:path");
const { initializeApp, applicationDefault } = require("firebase-admin/app");
const { FieldPath, getFirestore } = require("firebase-admin/firestore");

const PROJECT_ID = "akt-firebase-pos-staging";
const DATABASE_ID = "(default)";
const COLLECTION = "tenantLicenses";
const DEFAULT_PAGE_SIZE = 200;

function normalizeEmail(value) {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

// Canonical IDs are normalized email strings (same contract as tenantEmailLockId).
function lockIdFor(normalizedEmail) {
  return normalizedEmail;
}

function legacyLockIds(normalizedEmail) {
  const underscore = normalizedEmail.replace(/[^a-z0-9]/g, "_").slice(0, 120);
  const hex = Array.from(Buffer.from(normalizedEmail, "utf8"), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return [...new Set([underscore, hex].filter((id) => id && id !== normalizedEmail))];
}

function validEmail(value) {
  return /^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/.test(value);
}

function argValue(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

async function getAllInChunks(db, refs) {
  const snapshots = [];
  for (let index = 0; index < refs.length; index += 100) {
    snapshots.push(...await db.getAll(...refs.slice(index, index + 100)));
  }
  return snapshots;
}

async function main() {
  const pageSizeArg = Number(argValue("--page-size") || DEFAULT_PAGE_SIZE);
  const pageSize = Number.isInteger(pageSizeArg) ? Math.max(1, Math.min(pageSizeArg, 400)) : DEFAULT_PAGE_SIZE;
  const outputArg = argValue("--output");
  const outputPath = path.resolve(outputArg || `legacy-tenant-email-audit-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);

  const app = initializeApp({ projectId: PROJECT_ID, credential: applicationDefault() });
  const db = getFirestore(app, DATABASE_ID);
  const groups = new Map();
  const records = [];
  let scanned = 0;
  let lastDoc = null;

  console.log(`Read-only audit started. project=${PROJECT_ID}, database=${DATABASE_ID}, pageSize=${pageSize}`);

  try {
    while (true) {
      let query = db.collection(COLLECTION).orderBy(FieldPath.documentId()).limit(pageSize);
      if (lastDoc) query = query.startAfter(lastDoc);
      const snapshot = await query.get();
      if (snapshot.empty) break;

      const emails = snapshot.docs.map((doc) => normalizeEmail(doc.get("ownerEmail"))).filter(Boolean);
      const canonicalIds = [...new Set(emails.map(lockIdFor))];
      const legacyIds = [...new Set(emails.flatMap(legacyLockIds))];
      const canonicalRefs = canonicalIds.map((id) => db.collection("tenantLicenseEmailLocks").doc(id));
      const legacyRefs = legacyIds.map((id) => db.collection("tenantLicenseEmailLocks").doc(id));
      const legacyTenantEmailRefs = [...new Set(emails.map((email) =>
        email.replace(/[^a-z0-9]/g, "_").slice(0, 120),
      ))].map((id) => db.collection("tenantEmails").doc(id));

      const [canonicalSnapshots, legacySnapshots, legacyTenantEmailSnapshots] = await Promise.all([
        getAllInChunks(db, canonicalRefs),
        getAllInChunks(db, legacyRefs),
        getAllInChunks(db, legacyTenantEmailRefs),
      ]);
      const canonicalById = new Map(canonicalSnapshots.map((doc) => [doc.id, doc]));
      const legacyLockById = new Map(legacySnapshots.map((doc) => [doc.id, doc]));
      const legacyTenantEmailById = new Map(legacyTenantEmailSnapshots.map((doc) => [doc.id, doc]));

      for (const doc of snapshot.docs) {
        const data = doc.data();
        const rawEmail = typeof data.ownerEmail === "string" ? data.ownerEmail : "";
        const normalized = normalizeEmail(rawEmail);
        const expectedLockId = normalized ? lockIdFor(normalized) : "";
        const canonicalLock = expectedLockId ? canonicalById.get(expectedLockId) : undefined;
        const legacyIdsForEmail = normalized ? legacyLockIds(normalized) : [];
        const foundLegacyLocks = legacyIdsForEmail.filter((id) => legacyLockById.get(id)?.exists);
        const legacyTenantEmailId = normalized ? normalized.replace(/[^a-z0-9]/g, "_").slice(0, 120) : "";
        const legacyTenantEmail = legacyTenantEmailId ? legacyTenantEmailById.get(legacyTenantEmailId) : undefined;
        const issues = [];

        if (!normalized || !validEmail(normalized)) issues.push("missing_or_malformed_owner_email");
        if (rawEmail !== normalized) issues.push("owner_email_needs_normalization");
        if (normalized && data.ownerEmailNormalized !== normalized) {
          issues.push(data.ownerEmailNormalized ? "normalized_email_mismatch" : "missing_normalized_email");
        }
        if (normalized && !canonicalLock?.exists) issues.push("missing_canonical_email_lock");
        if (canonicalLock?.exists) {
          const lockData = canonicalLock.data();
          if (normalizeEmail(lockData.ownerEmail) !== normalized || lockData.storeId !== doc.id) {
            issues.push("canonical_lock_owner_or_store_mismatch");
          }
        }
        if (foundLegacyLocks.length || legacyTenantEmail?.exists) {
          issues.push("legacy_email_lock_present_manual_review");
        }

        records.push({
          storeId: doc.id,
          ownerEmail: rawEmail,
          normalizedEmail: normalized,
          ownerEmailNormalized: data.ownerEmailNormalized ?? null,
          expectedCanonicalLockId: expectedLockId || null,
          canonicalLockExists: Boolean(canonicalLock?.exists),
          canonicalLockStoreId: canonicalLock?.exists ? canonicalLock.get("storeId") ?? null : null,
          legacyLockIdsFound: foundLegacyLocks,
          legacyTenantEmailLockExists: Boolean(legacyTenantEmail?.exists),
          issues,
        });

        if (normalized) {
          const group = groups.get(normalized) || [];
          group.push(doc.id);
          groups.set(normalized, group);
        }
      }

      scanned += snapshot.size;
      lastDoc = snapshot.docs[snapshot.docs.length - 1];
      console.log(`Scanned ${scanned} tenant licenses...`);
      if (snapshot.size < pageSize) break;
    }

    const duplicateEmailGroups = [...groups.entries()]
      .filter(([, storeIds]) => storeIds.length > 1)
      .map(([normalizedEmail, storeIds]) => ({ normalizedEmail, storeIds }));
    const issueCounts = {};
    for (const record of records) {
      for (const issue of record.issues) issueCounts[issue] = (issueCounts[issue] || 0) + 1;
    }

    const report = {
      generatedAt: new Date().toISOString(),
      projectId: PROJECT_ID,
      databaseId: DATABASE_ID,
      collection: COLLECTION,
      mode: "READ_ONLY_NO_FIRESTORE_WRITES",
      scannedTenantLicenses: scanned,
      duplicateNormalizedEmailGroups: duplicateEmailGroups.length,
      duplicateEmailGroups,
      issueCounts,
      records,
      reviewWarning: "Do not backfill or resolve conflicts automatically. Human review is required before any separate migration.",
    };

    fs.writeFileSync(outputPath, JSON.stringify(report, null, 2), { flag: "wx" });
    console.log(JSON.stringify({
      scannedTenantLicenses: scanned,
      duplicateNormalizedEmailGroups: duplicateEmailGroups.length,
      issueCounts,
      reportPath: outputPath,
      firestoreWrites: 0,
    }, null, 2));
  } finally {
    await app.delete();
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error("Read-only tenant email audit failed:", error);
    process.exitCode = 1;
  });
}

module.exports = { normalizeEmail, lockIdFor, legacyLockIds, validEmail };
