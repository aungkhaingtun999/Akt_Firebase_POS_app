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
  serverTimestamp,
  Timestamp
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
    createdAt: serverTimestamp(),
      updatedAt: serverTimestamp()
  });
  batch.set(doc(db, "tenantLicenses", "shop_one"), license("shop_one"));
  await assertSucceeds(batch.commit());
});

test("denies Platform Admin license creation without an email lock", async () => {
  const db = adminDb();
  await assertFails(setDoc(doc(db, "tenantLicenses", "shop_without_lock"), license("shop_without_lock")));
});

test("denies canonical lock creation when a legacy email lock belongs to another tenant", async () => {
  const db = adminDb();
  await env.withSecurityRulesDisabled(async (context) => {
    const disabledDb = context.firestore();
    await setDoc(doc(disabledDb, "tenantEmails", "owner_example_com"), {
      ownerEmail: OWNER_EMAIL,
      storeId: "legacy_shop",
      createdAt: Timestamp.now(),
      updatedAt: Timestamp.now()
    });
  });
  const batch = writeBatch(db);
  batch.set(doc(db, "tenantLicenseEmailLocks", LOCK_ID), {
    ownerEmail: OWNER_EMAIL,
    storeId: "new_shop",
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp()
  });
  batch.set(doc(db, "tenantLicenses", "new_shop"), license("new_shop"));
  await assertFails(batch.commit());
});


test("verified store owner cannot create a Trial license directly from the client", async () => {
  const ownerDb = env.authenticatedContext("new-trial-owner-uid", {
    email: OWNER_EMAIL,
    email_verified: true
  }).firestore();

  await assertFails(setDoc(doc(ownerDb, "tenantLicenses", "new-trial-owner-uid"), {
    storeId: "new-trial-owner-uid",
    ownerEmail: OWNER_EMAIL,
    storeName: "Client Created Trial",
    plan: "trial",
    status: "trial",
    monthlyFee: 0,
    maxProducts: 200,
    maxUsers: 3,
    expiresAtMs: Date.now() + 14 * 86400000,
    syncEnabled: false,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp()
  }));
});

test("denies a second license for the same email lock", async () => {
  const db = adminDb();
  const first = writeBatch(db);
  first.set(doc(db, "tenantLicenseEmailLocks", LOCK_ID), {
    ownerEmail: OWNER_EMAIL,
    storeId: "shop_one",
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp()
  });
  first.set(doc(db, "tenantLicenses", "shop_one"), license("shop_one"));
  await assertSucceeds(first.commit());

  const second = writeBatch(db);
  second.set(doc(db, "tenantLicenseEmailLocks", LOCK_ID), {
    ownerEmail: OWNER_EMAIL,
    storeId: "shop_two",
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp()
  });
  second.set(doc(db, "tenantLicenses", "shop_two"), license("shop_two"));
  await assertFails(second.commit());
});

test("Platform Admin cannot change a tenant owner email but can edit other license fields", async () => {
  const db = adminDb();
  const batch = writeBatch(db);
  batch.set(doc(db, "tenantLicenseEmailLocks", LOCK_ID), {
    ownerEmail: OWNER_EMAIL,
    storeId: "shop_immutable_email",
    createdAt: serverTimestamp(),
      updatedAt: serverTimestamp()
  });
  batch.set(doc(db, "tenantLicenses", "shop_immutable_email"), license("shop_immutable_email"));
  await assertSucceeds(batch.commit());

  const ref = doc(db, "tenantLicenses", "shop_immutable_email");
  await assertFails(updateDoc(ref, {
    ownerEmail: "new-owner@example.com",
    updatedAt: serverTimestamp()
  }));
  await assertSucceeds(updateDoc(ref, {
    storeName: "Renamed Shop",
    updatedAt: serverTimestamp()
  }));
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
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp()
  }));
});

test("email locks cannot be updated or deleted", async () => {
  const db = adminDb();
  const batch = writeBatch(db);
  batch.set(doc(db, "tenantLicenseEmailLocks", LOCK_ID), {
    ownerEmail: OWNER_EMAIL,
    storeId: "shop_one",
    createdAt: serverTimestamp(),
      updatedAt: serverTimestamp()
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
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp()
    });
    batch.set(doc(storeId === "shop_a" ? db1 : db2, "tenantLicenses", storeId), license(storeId));
    return batch.commit();
  }

  const outcomes = await Promise.allSettled([attempt("shop_a"), attempt("shop_b")]);
  assert.equal(outcomes.filter(x => x.status === "fulfilled").length, 1);
  assert.equal(outcomes.filter(x => x.status === "rejected").length, 1);
});


const SHOP_ID = "existing_starter_shop";
const OWNER_UID = "google-owner-auth-uid";
const STAFF_UID = "cashier-auth-uid";
const OWNER_EMAIL_LOCK_ID = LOCK_ID;

async function seedExistingShop() {
  await env.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    const now = Timestamp.now();
    await setDoc(doc(db, "tenantLicenses", SHOP_ID), {
      ...license(SHOP_ID, OWNER_EMAIL_LOCK_ID),
      ownerEmail: OWNER_EMAIL,
      createdAt: now,
      updatedAt: now
    });
    await setDoc(doc(db, "stores", SHOP_ID), {
      ownerId: SHOP_ID,
      name: "Existing Starter Shop",
      currency: "MMK",
      taxRate: 0,
      lowStockThreshold: 5,
      sampleSeeded: false,
      createdAt: now,
      updatedAt: now
    });
    await setDoc(doc(db, "stores", SHOP_ID, "sales", "sale_history_001"), {
      ownerId: SHOP_ID,
      invoiceNo: "INV-001",
      warehouseId: "main",
      pricingTier: "retail",
      items: [{ productId: "p1", name: "Test", qty: 1, price: 100, total: 100 }],
      subtotal: 100,
      discountAmount: 0,
      taxAmount: 0,
      total: 100,
      totalCogs: 50,
      grossProfit: 50,
      refundedAmount: 0,
      paymentMethod: "cash",
      status: "completed",
      saleDate: "2026-12-19",
      createdAt: now,
      updatedAt: now
    });
    await setDoc(doc(db, "stores", SHOP_ID, "members", "cashier_example_com"), {
      ownerId: SHOP_ID,
      email: "cashier@example.com",
      displayName: "Cashier",
      role: "cashier",
      status: "active",
      permissions: {},
      maxDiscountPct: 0,
      createdAt: now,
      updatedAt: now
    });
  });
}

function ownerDb() {
  return env.authenticatedContext(OWNER_UID, {
    email: OWNER_EMAIL,
    email_verified: true
  }).firestore();
}

function cashierDb() {
  return env.authenticatedContext(STAFF_UID, {
    email: "cashier@example.com",
    email_verified: true
  }).firestore();
}

test("existing verified Starter owner can read existing shop and transaction history", async () => {
  await seedExistingShop();
  const db = ownerDb();
  await assertSucceeds(getDoc(doc(db, "stores", SHOP_ID)));
  await assertSucceeds(getDoc(doc(db, "stores", SHOP_ID, "sales", "sale_history_001")));
});

test("existing verified Starter owner can update allowed shop settings without replacing store identity", async () => {
  await seedExistingShop();
  const db = ownerDb();
  const storeRef = doc(db, "stores", SHOP_ID);
  const existing = (await getDoc(storeRef)).data();
  await assertSucceeds(setDoc(storeRef, {
    ...existing,
    name: "Existing Starter Shop Updated",
    updatedAt: serverTimestamp()
  }));
});

test("cashier retains transaction read and sale creation access but cannot edit owner settings", async () => {
  await seedExistingShop();
  const db = cashierDb();
  const historyRef = doc(db, "stores", SHOP_ID, "sales", "sale_history_001");
  await assertSucceeds(getDoc(historyRef));
  const history = (await getDoc(historyRef)).data();
  await assertSucceeds(setDoc(doc(db, "stores", SHOP_ID, "sales", "cashier_sale_002"), {
    ...history,
    invoiceNo: "INV-002",
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp()
  }));
  await assertSucceeds(getDoc(doc(db, "stores", SHOP_ID)));
  await assertFails(setDoc(doc(db, "stores", SHOP_ID), {
    ownerId: SHOP_ID,
    name: "Unauthorized Change",
    currency: "MMK",
    taxRate: 0,
    lowStockThreshold: 5,
    sampleSeeded: false,
    createdAt: Timestamp.now(),
    updatedAt: serverTimestamp()
  }));
});


test("licensed Starter owner can read the existing store and transaction history", async () => {
  const storeId = "existing_starter_shop";
  await env.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    await setDoc(doc(db, "tenantLicenses", storeId), {
      storeId,
      ownerEmail: OWNER_EMAIL,
      ownerEmailLockId: LOCK_ID,
      storeName: "Existing Starter Shop",
      plan: "starter",
      status: "active",
      monthlyFee: 25000,
      maxProducts: 1000,
      maxUsers: 5,
      expiresAtMs: Date.now() + 86400000,
      syncEnabled: true,
      createdAt: new Date(),
      updatedAt: new Date()
    });
    await setDoc(doc(db, "stores", storeId), {
      ownerId: storeId,
      name: "Existing Starter Shop"
    });
    await setDoc(doc(db, "stores", storeId, "sales", "sale_existing_001"), {
      ownerId: storeId,
      invoiceNo: "INV-001",
      total: 12500
    });
  });

  const ownerDb = env.authenticatedContext("existing-owner-uid", {
    email: OWNER_EMAIL,
    email_verified: true
  }).firestore();
  await assertSucceeds(getDoc(doc(ownerDb, "stores", storeId)));
  await assertSucceeds(getDoc(doc(ownerDb, "stores", storeId, "sales", "sale_existing_001")));
});

for (const plan of ["business", "enterprise"]) {
  test(`verified ${plan} owner can read existing store and transaction history`, async () => {
    const storeId = `existing_${plan}_shop`;
    await env.withSecurityRulesDisabled(async (context) => {
      const db = context.firestore();
      await setDoc(doc(db, "tenantLicenses", storeId), {
        storeId,
        ownerEmail: OWNER_EMAIL,
        ownerEmailLockId: LOCK_ID,
        storeName: `Existing ${plan} Shop`,
        plan,
        status: "active",
        monthlyFee: plan === "business" ? 55000 : 95000,
        maxProducts: plan === "business" ? 10000 : 100000,
        maxUsers: plan === "business" ? 20 : 100,
        expiresAtMs: Date.now() + 86400000,
        syncEnabled: true,
        createdAt: new Date(),
        updatedAt: new Date()
      });
      await setDoc(doc(db, "stores", storeId), { ownerId: storeId, name: `Existing ${plan} Shop` });
      await setDoc(doc(db, "stores", storeId, "sales", "sale_existing_001"), { ownerId: storeId });
    });
    const db = ownerDb();
    await assertSucceeds(getDoc(doc(db, "stores", storeId)));
    await assertSucceeds(getDoc(doc(db, "stores", storeId, "sales", "sale_existing_001")));
  });
}

test("verified Trial owner can read existing store while Trial is valid", async () => {
  const storeId = "existing_trial_shop";
  await env.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    await setDoc(doc(db, "tenantLicenses", storeId), {
      storeId,
      ownerEmail: OWNER_EMAIL,
      ownerEmailLockId: LOCK_ID,
      storeName: "Existing Trial Shop",
      plan: "trial",
      status: "trial",
      monthlyFee: 0,
      maxProducts: 200,
      maxUsers: 3,
      expiresAtMs: Date.now() + 86400000,
      syncEnabled: false,
      createdAt: new Date(),
      updatedAt: new Date()
    });
    await setDoc(doc(db, "stores", storeId), { ownerId: storeId, name: "Existing Trial Shop" });
  });
  await assertSucceeds(getDoc(doc(ownerDb(), "stores", storeId)));
});

test("verified non-owner cannot read another tenant store or transaction history", async () => {
  const storeId = "existing_starter_shop";
  await env.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    await setDoc(doc(db, "tenantLicenses", storeId), {
      storeId,
      ownerEmail: OWNER_EMAIL,
      ownerEmailLockId: LOCK_ID,
      storeName: "Existing Starter Shop",
      plan: "starter",
      status: "active",
      monthlyFee: 25000,
      maxProducts: 1000,
      maxUsers: 5,
      expiresAtMs: Date.now() + 86400000,
      syncEnabled: true,
      createdAt: new Date(),
      updatedAt: new Date()
    });
    await setDoc(doc(db, "stores", storeId), { ownerId: storeId, name: "Existing Starter Shop" });
    await setDoc(doc(db, "stores", storeId, "sales", "sale_existing_001"), { ownerId: storeId });
  });

  const otherDb = env.authenticatedContext("unrelated-uid", {
    email: "other@example.com",
    email_verified: true
  }).firestore();
  await assertFails(getDoc(doc(otherDb, "stores", storeId)));
  await assertFails(getDoc(doc(otherDb, "stores", storeId, "sales", "sale_existing_001")));
});

test("existing active cashier member keeps read access to store transaction records", async () => {
  const storeId = "existing_starter_shop";
  const memberEmail = "cashier@example.com";
  const memberId = "cashier_example_com";
  await env.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    await setDoc(doc(db, "stores", storeId), { ownerId: storeId, name: "Existing Starter Shop" });
    await setDoc(doc(db, "stores", storeId, "members", memberId), {
      ownerId: storeId,
      email: memberEmail,
      displayName: "Existing Cashier",
      role: "cashier",
      status: "active",
      permissions: {},
      maxDiscountPct: 0,
      createdAt: new Date(),
      updatedAt: new Date()
    });
    await setDoc(doc(db, "stores", storeId, "sales", "sale_existing_002"), { ownerId: storeId });
  });

  const cashierDb = env.authenticatedContext("cashier-uid", {
    email: memberEmail,
    email_verified: true
  }).firestore();
  await assertSucceeds(getDoc(doc(cashierDb, "stores", storeId, "sales", "sale_existing_002")));
});
