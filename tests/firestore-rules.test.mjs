import test, { before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {
  initializeTestEnvironment,
  assertSucceeds,
  assertFails
} from "@firebase/rules-unit-testing";
import {
  doc,
  getDoc,
  setDoc,
  updateDoc,
  deleteDoc,
  writeBatch,
  serverTimestamp
} from "firebase/firestore";

const PROJECT_ID = "demo-nexora-email-lock";
const ADMIN_EMAIL = "aungkhaingtun.999@gmail.com";
const OWNER_EMAIL = "owner@example.com";
const LOCK_ID = "6f776e6572406578616d706c652e636f6d";
let env;

function license(storeId, lockId = LOCK_ID) {
  return {
    storeId,
    ownerEmail: OWNER_EMAIL,
    ownerEmailLockId: lockId,
    storeName: "Rules Test Shop",
    plan: "starter",
    status: "active",
    monthlyFee: 25000,
    maxProducts: 1000,
    maxUsers: 5,
    expiresAtMs: Date.now() + 86400000,
    syncEnabled: true,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp()
  };
}

function adminDb() {
  return env.authenticatedContext("platform-admin-test-uid", { email: ADMIN_EMAIL, email_verified: true }).firestore();
}

before(async () => {
  env = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: { rules: fs.readFileSync("firestore.rules", "utf8") }
  });
});

beforeEach(async () => {
  await env.clearFirestore();
});

after(async () => {
  await env.cleanup();
});

test("allows a Platform Admin to create one license and its matching lock atomically", async () => {
  const db = adminDb();
  const batch = writeBatch(db);
  batch.set(doc(db, "tenantLicenseEmailLocks", LOCK_ID), {
    ownerEmail: OWNER_EMAIL,
    storeId: "shop_one",
    createdAt: serverTimestamp()
  });
  batch.set(doc(db, "tenantLicenses", "shop_one"), license("shop_one"));
  await assertSucceeds(batch.commit());
});

test("denies Platform Admin license creation without an email lock", async () => {
  const db = adminDb();
  await assertFails(setDoc(doc(db, "tenantLicenses", "shop_without_lock"), license("shop_without_lock")));
});

test("denies a second license for the same email lock", async () => {
  const db = adminDb();
  const first = writeBatch(db);
  first.set(doc(db, "tenantLicenseEmailLocks", LOCK_ID), {
    ownerEmail: OWNER_EMAIL,
    storeId: "shop_one",
    createdAt: serverTimestamp()
  });
  first.set(doc(db, "tenantLicenses", "shop_one"), license("shop_one"));
  await assertSucceeds(first.commit());

  const second = writeBatch(db);
  second.set(doc(db, "tenantLicenseEmailLocks", LOCK_ID), {
    ownerEmail: OWNER_EMAIL,
    storeId: "shop_two",
    createdAt: serverTimestamp()
  });
  second.set(doc(db, "tenantLicenses", "shop_two"), license("shop_two"));
  await assertFails(second.commit());
});

test("denies unrelated users from reading or creating email locks", async () => {
  const db = env.authenticatedContext("unrelated-user", {
    email: "other@example.com",
    email_verified: true
  }).firestore();
  await assertFails(getDoc(doc(db, "tenantLicenseEmailLocks", LOCK_ID)));
  await assertFails(setDoc(doc(db, "tenantLicenseEmailLocks", LOCK_ID), {
    ownerEmail: OWNER_EMAIL,
    storeId: "shop_one",
    createdAt: serverTimestamp()
  }));
});

test("email locks cannot be updated or deleted", async () => {
  const db = adminDb();
  const batch = writeBatch(db);
  batch.set(doc(db, "tenantLicenseEmailLocks", LOCK_ID), {
    ownerEmail: OWNER_EMAIL,
    storeId: "shop_one",
    createdAt: serverTimestamp()
  });
  batch.set(doc(db, "tenantLicenses", "shop_one"), license("shop_one"));
  await assertSucceeds(batch.commit());

  await assertFails(updateDoc(doc(db, "tenantLicenseEmailLocks", LOCK_ID), {
    storeId: "shop_changed"
  }));
  await assertFails(deleteDoc(doc(db, "tenantLicenseEmailLocks", LOCK_ID)));
});

test("concurrent approvals for the same normalized email cannot both commit", async () => {
  const db1 = adminDb();
  const db2 = adminDb();

  async function attempt(storeId) {
    const batch = writeBatch(storeId === "shop_a" ? db1 : db2);
    batch.set(doc(storeId === "shop_a" ? db1 : db2, "tenantLicenseEmailLocks", LOCK_ID), {
      ownerEmail: OWNER_EMAIL,
      storeId,
      createdAt: serverTimestamp()
    });
    batch.set(doc(storeId === "shop_a" ? db1 : db2, "tenantLicenses", storeId), license(storeId));
    return batch.commit();
  }

  const outcomes = await Promise.allSettled([attempt("shop_a"), attempt("shop_b")]);
  assert.equal(outcomes.filter(x => x.status === "fulfilled").length, 1);
  assert.equal(outcomes.filter(x => x.status === "rejected").length, 1);
});
