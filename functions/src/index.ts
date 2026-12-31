import { initializeApp } from "firebase-admin/app";
import { FieldValue, getFirestore, type DocumentData } from "firebase-admin/firestore";
import { HttpsError, onCall } from "firebase-functions/v2/https";

const adminApp = initializeApp();
// Match the named Firestore database used by the existing browser client.
const firestore = getFirestore(adminApp, "ai-studio-a80fad14-e038-4f41-b918-37b345cf62aa");

const TRIAL_DAYS = 14;
const MAX_OWNER_EMAIL_LENGTH = 120;
const MAX_STORE_NAME_LENGTH = 120;

function normalizeEmail(value: unknown): string {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

/**
 * Compatibility with the existing client lock ID format.
 * NOTE: this is UTF-8 hex encoding, NOT a cryptographic hash.
 * Changing it requires a separately reviewed dual-read migration.
 */
function legacyCompatibleEmailLockId(normalizedEmail: string): string {
  return Array.from(new TextEncoder().encode(normalizedEmail), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

function cleanStoreName(value: unknown): string {
  if (typeof value !== "string") return "NEXORA Store";
  return value.trim().slice(0, MAX_STORE_NAME_LENGTH) || "NEXORA Store";
}

function asSafeLicense(id: string, data: DocumentData) {
  return {
    id,
    storeId: id,
    ownerEmail: data.ownerEmail,
    storeName: data.storeName,
    plan: data.plan,
    status: data.status,
    monthlyFee: data.monthlyFee,
    maxProducts: data.maxProducts,
    maxUsers: data.maxUsers,
    expiresAtMs: data.expiresAtMs,
    syncEnabled: data.syncEnabled === true,
  };
}

/**
 * Creates a Trial license only for the verified Firebase Auth owner.
 * The client cannot choose the owner email, store ID, plan, limits, or expiry.
 * License + email lock are committed atomically.
 */
export const initializeTenantTrialLicense = onCall(
  // Bound concurrent function instances until production traffic/cost is measured.
  { maxInstances: 2 },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError("unauthenticated", "Sign in before initializing a Trial license.");
    }

    const uid = request.auth.uid;
    const firebaseClaims = request.auth.token.firebase as
      | { sign_in_provider?: unknown }
      | undefined;
    if (firebaseClaims?.sign_in_provider !== "google.com") {
      throw new HttpsError(
        "failed-precondition",
        "Sign in with Google before requesting a Trial license.",
      );
    }
    const verifiedEmail = normalizeEmail(request.auth.token.email);
    if (request.auth.token.email_verified !== true || !verifiedEmail) {
      throw new HttpsError(
        "failed-precondition",
        "A verified Google email is required before a Trial license can be issued.",
      );
    }
    if (verifiedEmail.length > MAX_OWNER_EMAIL_LENGTH) {
      throw new HttpsError("invalid-argument", "The verified owner email is too long.");
    }

    const requestedStoreName = cleanStoreName(request.data?.storeName);
    const emailLockId = legacyCompatibleEmailLockId(verifiedEmail);
    const lockRef = firestore.collection("tenantLicenseEmailLocks").doc(emailLockId);
    const licenseRef = firestore.collection("tenantLicenses").doc(uid);

    // Bounded exact-match compatibility checks only. Never scan the full
    // tenantLicenses collection during customer login: legacy casing/whitespace
    // variants must be handled by the separately initiated, paginated audit.
    const [normalizedIndexMatches, exactLegacyMatches] = await Promise.all([
      firestore.collection("tenantLicenses")
        .where("ownerEmailNormalized", "==", verifiedEmail)
        .limit(2)
        .get(),
      firestore.collection("tenantLicenses")
        .where("ownerEmail", "==", verifiedEmail)
        .limit(2)
        .get(),
    ]);
    const matchingIds = new Set([
      ...normalizedIndexMatches.docs,
      ...exactLegacyMatches.docs,
    ].filter((licenseDoc) =>
      normalizeEmail(licenseDoc.get("ownerEmail")) === verifiedEmail,
    ).map((licenseDoc) => licenseDoc.id));

    if ([...matchingIds].some((storeId) => storeId !== uid)) {
      throw new HttpsError(
        "already-exists",
        "This Google owner email is already assigned to another shop. Contact the App Owner; no second Trial was created.",
      );
    }
    if (matchingIds.size > 1) {
      throw new HttpsError(
        "failed-precondition",
        "Multiple legacy licenses match this Google owner email. App Owner review is required.",
      );
    }

    const retiredEmailQuery = firestore.collection("retiredTenantStoreIds")
      .where("ownerEmail", "==", verifiedEmail)
      .limit(1);

    const result = await firestore.runTransaction(async (transaction) => {
      const [lockSnapshot, licenseSnapshot, retiredEmailSnapshot] = await Promise.all([
        transaction.get(lockRef),
        transaction.get(licenseRef),
        transaction.get(retiredEmailQuery),
      ]);

      // Deleting a tenant permanently retires its Store ID and records the normalized
      // owner email. Do not silently issue a fresh Trial on the next Google login.
      // A later, explicitly approved tenant license is still handled by the App Owner path.
      if (!retiredEmailSnapshot.empty) {
        throw new HttpsError(
          "failed-precondition",
          "This owner email belongs to a deleted tenant. Contact the App Owner for an explicitly approved new tenant license.",
        );
      }

      if (lockSnapshot.exists) {
        const lockedStoreId = String(lockSnapshot.get("storeId") ?? "");
        if (lockedStoreId === uid) {
          if (normalizeEmail(lockSnapshot.get("ownerEmail")) !== verifiedEmail) {
            throw new HttpsError(
              "failed-precondition",
              "The existing shop lock does not match the verified owner email. App Owner review is required.",
            );
          }
          if (licenseSnapshot.exists) {
            if (normalizeEmail(licenseSnapshot.get("ownerEmail")) !== verifiedEmail) {
              throw new HttpsError(
                "failed-precondition",
                "The existing shop license does not match the verified owner email. App Owner review is required.",
              );
            }
            return { created: false, license: asSafeLicense(uid, licenseSnapshot.data()!) };
          }
          throw new HttpsError(
            "failed-precondition",
            "The owner email lock exists but its shop license is missing. App Owner review is required.",
          );
        }
        throw new HttpsError(
          "already-exists",
          "This Google owner email is already assigned to another shop. Contact the App Owner.",
        );
      }

      if (licenseSnapshot.exists) {
        const existingEmail = normalizeEmail(licenseSnapshot.get("ownerEmail"));
        if (existingEmail === verifiedEmail) {
          // Adopt this same-UID legacy license into the lock system atomically.
          transaction.create(lockRef, {
            ownerEmail: verifiedEmail,
            storeId: uid,
            createdAt: FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp(),
          });
          return { created: false, license: asSafeLicense(uid, licenseSnapshot.data()!) };
        }
        throw new HttpsError(
          "already-exists",
          "This shop ID already has a different tenant license. App Owner review is required.",
        );
      }

      const now = Date.now();
      const license = {
        storeId: uid,
        ownerEmail: verifiedEmail,
        ownerEmailNormalized: verifiedEmail,
        storeName: requestedStoreName,
        plan: "trial",
        status: "trial",
        monthlyFee: 0,
        maxProducts: 200,
        maxUsers: 3,
        expiresAtMs: now + TRIAL_DAYS * 24 * 60 * 60 * 1000,
        syncEnabled: false,
        ownerEmailLockId: emailLockId,
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      };

      transaction.create(lockRef, {
        ownerEmail: verifiedEmail,
        storeId: uid,
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      });
      transaction.create(licenseRef, license);

      return { created: true, license: asSafeLicense(uid, license) };
    });

    return result;
  },
);
