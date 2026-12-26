import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";

const projectId = "demo-nexora-trial-callable";
process.env.GCLOUD_PROJECT = projectId;
process.env.GCP_PROJECT = projectId;
process.env.FIRESTORE_DATABASE_ID = "(default)";

const { initializeTenantTrialLicense } = await import("../lib/index.js");
const { getFirestore } = await import("firebase-admin/firestore");
const db = getFirestore();

async function clearEmulator() {
  const host = process.env.FIRESTORE_EMULATOR_HOST || "127.0.0.1:8085";
  const response = await fetch(
    `http://${host}/emulator/v1/projects/${projectId}/databases/(default)/documents`,
    { method: "DELETE" },
  );
  assert.equal(response.ok, true, `Firestore emulator reset failed: ${response.status}`);
}

function request(uid, email, overrides = {}) {
  return {
    auth: {
      uid,
      token: {
        email,
        email_verified: true,
        firebase: { sign_in_provider: "google.com" },
      },
    },
    data: { storeName: "Trial Shop", ...overrides },
  };
}

async function invoke(req) {
  return initializeTenantTrialLicense.run(req);
}

beforeEach(clearEmulator);

test("verified Google owner receives fixed 14-day Trial limits and cannot override them", async () => {
  const startedAt = Date.now();
  const result = await invoke(request("trial-owner-1", "Trial.Owner@example.com", {
    plan: "enterprise",
    status: "active",
    maxProducts: 999999,
    maxUsers: 999999,
    expiresAtMs: 1,
    syncEnabled: true,
  }));

  assert.equal(result.created, true);
  assert.equal(result.license.ownerEmail, "trial.owner@example.com");
  assert.equal(result.license.plan, "trial");
  assert.equal(result.license.status, "trial");
  assert.equal(result.license.maxProducts, 200);
  assert.equal(result.license.maxUsers, 3);
  assert.equal(result.license.syncEnabled, false);
  assert.ok(result.license.expiresAtMs >= startedAt + 14 * 24 * 60 * 60 * 1000 - 2000);
  assert.ok(result.license.expiresAtMs <= Date.now() + 14 * 24 * 60 * 60 * 1000 + 2000);

  const lock = await db.collection("tenantLicenseEmailLocks").doc("trial.owner@example.com").get();
  assert.equal(lock.exists, true);
  assert.equal(lock.get("storeId"), "trial-owner-1");
});

test("the same verified owner email cannot enroll a second store", async () => {
  await invoke(request("trial-owner-1", "same.owner@example.com"));
  await assert.rejects(
    invoke(request("trial-owner-2", "SAME.OWNER@example.com")),
    (error) => error.code === "already-exists",
  );
  assert.equal((await db.collection("tenantLicenses").get()).size, 1);
});

test("repeating enrollment for the same UID and email is idempotent", async () => {
  const first = await invoke(request("trial-owner-1", "repeat.owner@example.com"));
  const second = await invoke(request("trial-owner-1", " REPEAT.OWNER@example.com"));
  assert.equal(first.created, true);
  assert.equal(second.created, false);
  assert.equal((await db.collection("tenantLicenses").get()).size, 1);
});

test("concurrent enrollment attempts for one email create exactly one shop", async () => {
  const outcomes = await Promise.allSettled([
    invoke(request("trial-owner-a", "race.owner@example.com")),
    invoke(request("trial-owner-b", "race.owner@example.com")),
  ]);
  assert.equal(outcomes.filter((item) => item.status === "fulfilled").length, 1);
  assert.equal(outcomes.filter((item) => item.status === "rejected").length, 1);
  assert.equal((await db.collection("tenantLicenses").get()).size, 1);
  assert.equal((await db.collection("tenantLicenseEmailLocks").get()).size, 1);
});

test("unverified email and non-Google provider cannot initialize a Trial", async () => {
  const unverified = request("trial-owner-1", "unverified@example.com");
  unverified.auth.token.email_verified = false;
  await assert.rejects(invoke(unverified), (error) => error.code === "failed-precondition");

  const nonGoogle = request("trial-owner-2", "password@example.com");
  nonGoogle.auth.token.firebase.sign_in_provider = "password";
  await assert.rejects(invoke(nonGoogle), (error) => error.code === "failed-precondition");
  assert.equal((await db.collection("tenantLicenses").get()).size, 0);
});

test("legacy tenantEmails lock blocks Trial re-enrollment", async () => {
  await db.collection("tenantEmails").doc("legacy_owner_example_com").set({
    ownerEmail: "legacy.owner@example.com",
    storeId: "old-store",
  });
  await assert.rejects(
    invoke(request("trial-owner-1", "legacy.owner@example.com")),
    (error) => error.code === "failed-precondition",
  );
  assert.equal((await db.collection("tenantLicenses").get()).size, 0);
});

test("legacy tenantLicenseEmailLocks IDs block Trial re-enrollment", async () => {
  await db.collection("tenantLicenseEmailLocks").doc("legacy_owner_example_com").set({
    ownerEmail: "legacy.owner@example.com",
    storeId: "old-store",
  });
  await assert.rejects(
    invoke(request("trial-owner-1", "legacy.owner@example.com")),
    (error) => error.code === "failed-precondition",
  );
  assert.equal((await db.collection("tenantLicenses").get()).size, 0);
});


test("same-UID legacy Trial license is adopted with canonical lock references", async () => {
  const uid = "legacy-trial-owner";
  const email = "legacy.adopt@example.com";
  await db.collection("tenantLicenses").doc(uid).set({
    storeId: uid,
    ownerEmail: email,
    storeName: "Legacy Shop",
    plan: "trial",
    status: "trial",
    monthlyFee: 0,
    maxProducts: 200,
    maxUsers: 3,
    expiresAtMs: Date.now() + 7 * 24 * 60 * 60 * 1000,
    syncEnabled: false,
    createdAt: new Date(),
    updatedAt: new Date(),
  });

  const result = await invoke(request(uid, email));
  assert.equal(result.created, false);
  assert.equal(result.license.ownerEmail, email);
  const adopted = await db.collection("tenantLicenses").doc(uid).get();
  assert.equal(adopted.get("ownerEmailNormalized"), email);
  assert.equal(adopted.get("ownerEmailLockId"), email);
  const lock = await db.collection("tenantLicenseEmailLocks").doc(email).get();
  assert.equal(lock.exists, true);
  assert.equal(lock.get("storeId"), uid);
});
