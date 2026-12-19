import { initializeApp } from "firebase-admin/app";
import { FieldPath, getFirestore } from "firebase-admin/firestore";
import { HttpsError, onCall, type CallableRequest } from "firebase-functions/v2/https";

const adminApp = initializeApp();
// Match the exact named Firestore database used by the browser client.
const FIRESTORE_DATABASE_ID = "ai-studio-a80fad14-e038-4f41-b918-37b345cf62aa";
const db = getFirestore(adminApp, FIRESTORE_DATABASE_ID);
const PAGE_SIZE = 100;
const MAX_PAGE_TOKEN_LENGTH = 256;

function normalizeEmail(value: unknown): string {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function requireVerifiedEmail(request: CallableRequest<unknown>): string {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "Sign in is required.");
  }
  if (request.auth.token.email_verified !== true) {
    throw new HttpsError("permission-denied", "A verified Google email is required.");
  }
  const email = normalizeEmail(request.auth.token.email);
  if (!email || email.length > 120 || email.includes(" ") || email.includes("\t") || !email.includes("@") || email.lastIndexOf(".") < email.indexOf("@") + 2) {
    throw new HttpsError("permission-denied", "A valid verified account email is required.");
  }
  return email;
}

function requirePlatformAuditClaims(request: CallableRequest<unknown>): void {
  // These claims must be set by a separately secured server-side enrollment process.
  // Client-side 2FA state or a client-supplied email is never accepted as authorization.
  if (
    request.auth?.token.platformAdmin !== true ||
    request.auth?.token.owner2faVerified !== true
  ) {
    throw new HttpsError("permission-denied", "Server-verified Platform Admin and Owner 2FA claims are required.");
  }
}

/** Read-only, bounded page for an explicitly initiated App Owner audit. */
export const readTenantLicenseAuditPage = onCall(
  { enforceAppCheck: true, maxInstances: 2 },
  async (request: CallableRequest<{ pageToken?: string | null }>) => {
    requirePlatformAuditClaims(request);
    const rawToken = request.data?.pageToken;
    if (rawToken !== undefined && rawToken !== null &&
        (typeof rawToken !== "string" || rawToken.length > MAX_PAGE_TOKEN_LENGTH)) {
      throw new HttpsError("invalid-argument", "Invalid page token.");
    }

    let q = db.collection("tenantLicenses")
      .orderBy(FieldPath.documentId())
      .limit(PAGE_SIZE);
    if (typeof rawToken === "string" && rawToken.length > 0) {
      const cursor = await db.collection("tenantLicenses").doc(rawToken).get();
      if (!cursor.exists) {
        throw new HttpsError("invalid-argument", "The audit cursor no longer exists; restart the scan.");
      }
      q = q.startAfter(cursor);
    }

    const snap = await q.get();
    const records = snap.docs.map((document) => {
      const data = document.data();
      const email = normalizeEmail(data.ownerEmail);
      const storedLock = typeof data.ownerEmailLockId === "string" ? data.ownerEmailLockId : null;
      const expectedLock = email ? Buffer.from(email, "utf8").toString("hex") : null;
      const flags: string[] = [];
      if (!email) flags.push("missing_email");
      if (email && !storedLock) flags.push("legacy_missing_lock");
      if (email && storedLock && storedLock !== expectedLock) flags.push("email_lock_mismatch");
      return {
        storeId: document.id,
        ownerEmail: typeof data.ownerEmail === "string" ? data.ownerEmail : null,
        normalizedEmail: email || null,
        ownerEmailLockId: storedLock,
        expectedLockId: expectedLock,
        flags,
      };
    });

    return {
      records,
      pageSize: PAGE_SIZE,
      pageCount: records.length,
      nextPageToken: snap.docs.length === PAGE_SIZE ? snap.docs[snap.docs.length - 1].id : null,
      pageComplete: snap.docs.length < PAGE_SIZE,
      collectionAuditComplete: false,
    };
  },
);

/** Resolve only records already carrying the normalized index; never scan legacy records on login. */
export const resolveVerifiedStarterLicense = onCall(
  { enforceAppCheck: true, maxInstances: 10 },
  async (request: CallableRequest<unknown>) => {
    const email = requireVerifiedEmail(request);
    const snap = await db.collection("tenantLicenses")
      .where("ownerEmailNormalized", "==", email)
      .limit(2)
      .get();

    if (snap.empty) return { status: "not_found", storeId: null };
    if (snap.size !== 1) return { status: "manual_review_required", storeId: null };

    const document = snap.docs[0];
    const license = document.data();
    const valid =
      normalizeEmail(license.ownerEmail) === email &&
      license.plan === "starter" &&
      license.status === "active" &&
      typeof license.monthlyFee === "number" &&
      license.monthlyFee > 0 &&
      typeof license.expiresAtMs === "number" &&
      license.expiresAtMs > Date.now();

    if (!valid) return { status: "not_found", storeId: null };
    return { status: "matched", storeId: document.id };
  },
);
