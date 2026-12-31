#!/usr/bin/env node
"use strict";

/**
 * Conflict-safe Production tenant email-lock backfill.
 *
 * Default mode is DRY RUN. Writes require --apply.
 * Creates only missing deterministic lock documents for unique, valid emails.
 * Never overwrites locks, edits licenses, merges tenants, or deletes data.
 */
const { initializeApp, applicationDefault } = require("firebase-admin/app");
const { FieldPath, getFirestore, Timestamp } = require("firebase-admin/firestore");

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

async function loadLicenses(db) {
  const all = [];
  let cursor = null;
  while (true) {
    let q = db.collection(LICENSES)
      .orderBy(FieldPath.documentId())
      .limit(PAGE_SIZE);
    if (cursor) q = q.startAfter(cursor);
    const snap = await q.get();
    if (snap.empty) break;
    all.push(...snap.docs);
    cursor = snap.docs[snap.docs.length - 1];
    if (snap.size < PAGE_SIZE) break;
  }
  return all;
}

async function main() {
  const apply = process.argv.includes("--apply");
  const app = initializeApp({ credential: applicationDefault() });
  const db = getFirestore(app, DATABASE_ID);

  try {
    console.log(JSON.stringify({
      mode: apply ? "APPLY" : "DRY_RUN",
      databaseId: DATABASE_ID,
      writesEnabled: apply,
      safety: "CREATE_ONLY_NO_OVERWRITE_NO_LICENSE_MUTATION",
    }));

    const licenses = await loadLicenses(db);
    const groups = new Map();
    const entries = [];

    for (const doc of licenses) {
      const raw = doc.get("ownerEmail");
      const email = normalizeEmail(raw);
      const issues = [];
      if (!email || !validEmail(email)) issues.push("invalid_email");
      if (email) {
        const ids = groups.get(email) || [];
        ids.push(doc.id);
        groups.set(email, ids);
      }
      entries.push({ doc, email, issues });
    }

    const duplicateEmails = new Set(
      [...groups.entries()]
        .filter(([, ids]) => ids.length > 1)
        .map(([email]) => email),
    );

    const counts = {
      scanned: licenses.length,
      duplicates: duplicateEmails.size,
      created: 0,
      alreadyCorrect: 0,
      skippedDuplicate: 0,
      skippedInvalid: 0,
      conflicts: 0,
      errors: 0,
    };
    const details = [];

    for (const entry of entries) {
      const { doc, email } = entry;
      if (!email || !validEmail(email)) {
        counts.skippedInvalid++;
        details.push({ storeId: doc.id, result: "SKIP_INVALID_EMAIL" });
        continue;
      }
      if (duplicateEmails.has(email)) {
        counts.skippedDuplicate++;
        details.push({ storeId: doc.id, result: "SKIP_DUPLICATE_EMAIL" });
        continue;
      }

      const lockRef = db.collection(LOCKS).doc(lockIdFor(email));
      try {
        let outcome = "WOULD_CREATE";
        await db.runTransaction(async (tx) => {
          const [currentLicense, currentLock] = await Promise.all([
            tx.get(db.collection(LICENSES).doc(doc.id)),
            tx.get(lockRef),
          ]);

          if (!currentLicense.exists ||
              normalizeEmail(currentLicense.get("ownerEmail")) !== email) {
            outcome = "CONFLICT_LICENSE_CHANGED";
            return;
          }

          if (currentLock.exists) {
            const lockData = currentLock.data();
            if (normalizeEmail(lockData.ownerEmail) === email &&
                lockData.storeId === doc.id) {
              outcome = "ALREADY_CORRECT";
            } else {
              outcome = "CONFLICT_LOCK_OWNED_OR_MISMATCHED";
            }
            return;
          }

          if (apply) {
            tx.create(lockRef, {
              ownerEmail: email,
              storeId: doc.id,
              createdAt: Timestamp.now(),
              source: "production_legacy_email_lock_backfill",
            });
            outcome = "CREATED";
          }
        });

        if (outcome === "CREATED" || outcome === "WOULD_CREATE") {
          if (apply) counts.created++;
        } else if (outcome === "ALREADY_CORRECT") {
          counts.alreadyCorrect++;
        } else {
          counts.conflicts++;
        }
        details.push({ storeId: doc.id, result: outcome });
      } catch (error) {
        counts.errors++;
        details.push({
          storeId: doc.id,
          result: "ERROR",
          message: String(error && error.message ? error.message : error),
        });
      }
    }

    console.log(JSON.stringify({
      ...counts,
      mode: apply ? "APPLY" : "DRY_RUN",
      details,
      note: "Duplicate email groups and conflicts were not modified. Review all results before treating backfill as complete.",
    }, null, 2));

    if (counts.duplicates > 0 || counts.conflicts > 0 || counts.errors > 0) {
      process.exitCode = 2;
    }
  } finally {
    await app.delete();
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error("Email lock backfill failed:", error);
    process.exitCode = 1;
  });
}

module.exports = { normalizeEmail, validEmail, lockIdFor };
