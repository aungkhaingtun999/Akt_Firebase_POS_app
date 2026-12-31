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
  Timestamp,
  collection,
  getDocs,
  query,
  where,
  runTransaction
} from "firebase/firestore";

const PROJECT_ID = "demo-nexora-email-lock";
const ADMIN_EMAIL = "aungkhaingtun.999@gmail.com";
const OWNER_EMAIL = "owner@example.com";
let env;

function license(storeId) {
  return {
    storeId,
    ownerEmail: OWNER_EMAIL,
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

const ADMIN_TEST_UID = "platform-admin-test-uid";
const ADMIN_AUTH_TIME = Math.floor(Date.now() / 1000);

function adminDb() {
  return env.authenticatedContext(ADMIN_TEST_UID, {
    email: ADMIN_EMAIL,
    email_verified: true,
    auth_time: ADMIN_AUTH_TIME
  }).firestore();
}

before(async () => {
  env = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: { rules: fs.readFileSync("firestore.rules", "utf8") }
  });
});

beforeEach(async () => {
  await env.clearFirestore();
  // Existing Platform Admin tests represent an enrolled Owner with a
  // server-created MFA session. Negative tests use separate UIDs so they
  // continue to prove missing/disabled MFA is denied.
  await env.withSecurityRulesDisabled(async (context) => {
    const now = Timestamp.now();
    await setDoc(doc(context.firestore(), "ownerSecurity", ADMIN_TEST_UID), {
      ownerUid: ADMIN_TEST_UID,
      email: ADMIN_EMAIL,
      totpEnabled: true,
      verifiedSessions: { [String(ADMIN_AUTH_TIME)]: Date.now() + 86400000 },
      createdAt: now,
      updatedAt: now
    });
    await setDoc(doc(context.firestore(), "platformAdminAuthorizations", ADMIN_TEST_UID), {
      ownerUid: ADMIN_TEST_UID,
      role: "platform_owner",
      active: true,
      createdAt: now,
      updatedAt: now
    });
  });
});

after(async () => {
  await env.cleanup();
});

test("matching Platform Admin email without trusted UID authorization is denied", async () => {
  const db = env.authenticatedContext("unprovisioned-platform-admin", {
    email: ADMIN_EMAIL,
    email_verified: true,
    auth_time: ADMIN_AUTH_TIME
  }).firestore();

  await assertFails(getDoc(doc(db, "stores", "any-store")));
  await assertFails(setDoc(doc(db, "tenantEmails", "owner_example_com"), {
    ownerEmail: OWNER_EMAIL,
    storeId: "shop_one",
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp()
  }));
});

test("users cannot self-provision or enumerate Platform Admin authorization records", async () => {
  const db = env.authenticatedContext("self-provision-attempt", {
    email: ADMIN_EMAIL,
    email_verified: true
  }).firestore();

  await assertFails(setDoc(doc(db, "platformAdminAuthorizations", "self-provision-attempt"), {
    ownerUid: "self-provision-attempt",
    role: "platform_owner",
    active: true
  }));
  await assertFails(getDocs(collection(db, "platformAdminAuthorizations")));
});

test("authorized Platform Admin can read only its own authorization status", async () => {
  const db = adminDb();
  await assertSucceeds(getDoc(doc(db, "platformAdminAuthorizations", ADMIN_TEST_UID)));
  await assertFails(getDoc(doc(db, "platformAdminAuthorizations", "another-admin-uid")));
});

test("Platform Admin can create a valid tenant email lock using the canonical collection", async () => {
  const db = adminDb();
  await assertSucceeds(setDoc(doc(db, "tenantEmails", "owner_example_com"), {
    ownerEmail: OWNER_EMAIL,
    storeId: "shop_one",
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp()
  }));
});

test("verified owner cannot self-create a tenant email lock; App Owner approval is required", async () => {
  const uid = "new-trial-owner-uid";
  const ownerDb = env.authenticatedContext(uid, {
    email: OWNER_EMAIL,
    email_verified: true
  }).firestore();

  await assertFails(setDoc(doc(ownerDb, "tenantEmails", "owner_example_com"), {
    ownerEmail: OWNER_EMAIL,
    storeId: uid,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp()
  }));

  await assertFails(setDoc(doc(ownerDb, "tenantEmails", "other_example_com"), {
    ownerEmail: "other@example.com",
    storeId: "another-store",
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp()
  }));
});

test("unrelated users cannot read or create another owner's tenant email lock", async () => {
  const db = env.authenticatedContext("unrelated-user", {
    email: "other@example.com",
    email_verified: true
  }).firestore();

  await assertFails(getDoc(doc(db, "tenantEmails", "owner_example_com")));
  await assertFails(setDoc(doc(db, "tenantEmails", "owner_example_com"), {
    ownerEmail: OWNER_EMAIL,
    storeId: "shop_one",
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp()
  }));
});

test("tenant email locks are immutable and cannot be overwritten", async () => {
  const db = adminDb();
  const ref = doc(db, "tenantEmails", "owner_example_com");
  await assertSucceeds(setDoc(ref, {
    ownerEmail: OWNER_EMAIL,
    storeId: "shop_one",
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp()
  }));

  await assertFails(updateDoc(ref, { storeId: "shop_changed" }));
  await assertFails(setDoc(ref, {
    ownerEmail: OWNER_EMAIL,
    storeId: "shop_changed",
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp()
  }));
});

test("concurrent App Owner license approvals for one email create exactly one tenant and immutable email mapping", async () => {
  const db = adminDb();
  const mappingRef = doc(db, "tenantEmails", "owner_example_com");
  const firstLicenseRef = doc(db, "tenantLicenses", "shop_race_one");
  const secondLicenseRef = doc(db, "tenantLicenses", "shop_race_two");

  async function commitApproval(storeId, licenseRef) {
    const batch = writeBatch(db);
    batch.set(licenseRef, license(storeId));
    batch.set(mappingRef, {
      ownerEmail: OWNER_EMAIL,
      storeId,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp()
    });
    await batch.commit();
  }

  const results = await Promise.allSettled([
    commitApproval("shop_race_one", firstLicenseRef),
    commitApproval("shop_race_two", secondLicenseRef)
  ]);

  assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
  assert.equal(results.filter((result) => result.status === "rejected").length, 1);

  const [first, second, mapping] = await Promise.all([
    getDoc(firstLicenseRef),
    getDoc(secondLicenseRef),
    getDoc(mappingRef)
  ]);
  assert.equal(Number(first.exists()) + Number(second.exists()), 1);
  assert.equal(mapping.exists(), true);
  assert.equal(
    mapping.data().storeId,
    first.exists() ? "shop_race_one" : "shop_race_two"
  );
});

test("Platform Admin can create a valid paid tenant license without obsolete lock fields", async () => {
  const db = adminDb();
  await assertSucceeds(setDoc(doc(db, "tenantLicenses", "shop_one"), license("shop_one")));
});

test("Platform Admin cannot create a new Trial license", async () => {
  const db = adminDb();
  await assertFails(setDoc(doc(db, "tenantLicenses", "shop_trial_disabled"), {
    ...license("shop_trial_disabled"),
    plan: "trial",
    status: "trial",
    monthlyFee: 0,
    syncEnabled: false
  }));
});

test("verified owner cannot self-create a Trial license; App Owner approval is required", async () => {
  const ownerUid = "new-trial-owner-uid";
  const ownerDb = env.authenticatedContext(ownerUid, {
    email: OWNER_EMAIL,
    email_verified: true
  }).firestore();

  await assertFails(setDoc(doc(ownerDb, "tenantLicenses", ownerUid), {
    storeId: ownerUid,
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

test("Platform Admin cannot change a tenant owner email but can edit other license fields", async () => {
  const db = adminDb();
  const ref = doc(db, "tenantLicenses", "shop_immutable_email");
  await assertSucceeds(setDoc(ref, license("shop_immutable_email")));

  await assertFails(updateDoc(ref, {
    ownerEmail: "new-owner@example.com",
    updatedAt: serverTimestamp()
  }));
  await assertSucceeds(updateDoc(ref, {
    storeName: "Renamed Shop",
    updatedAt: serverTimestamp()
  }));
});

const SHOP_ID = "existing_starter_shop";
const OWNER_UID = "google-owner-auth-uid";
const STAFF_UID = "cashier-auth-uid";

async function seedExistingShop() {
  await env.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    const now = Timestamp.now();
    await setDoc(doc(db, "tenantLicenses", SHOP_ID), {
      ...license(SHOP_ID),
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

function syncConflictData(overrides = {}) {
  return {
    ownerId: SHOP_ID,
    idempotencyKey: "idem_sync_001",
    invoiceNo: "INV-SYNC-001",
    warehouseId: "main",
    pricingTier: "retail",
    paymentMethod: "cash",
    total: 100,
    items: [{ productId: "p1", sku: "SKU-1", name: "Test", qty: 1, unitPrice: 100, discount: 0 }],
    reasonCode: "OVERSELL_STOCK",
    errorMessage: "Insufficient stock during offline sale replay.",
    status: "open",
    salePayloadJson: JSON.stringify({ storeId: SHOP_ID, cart: [] }),
    createdAtMs: Date.now(),
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
    ...overrides
  };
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


test("sale refund amount cannot change without a matching atomic refund document", async () => {
  await seedExistingShop();
  const db = ownerDb();
  const saleRef = doc(db, "stores", SHOP_ID, "sales", "sale_history_001");
  const refundRef = doc(db, "stores", SHOP_ID, "refunds", "refund_atomic_001");

  // A sale-only refund increment must be denied.
  await assertFails(updateDoc(saleRef, {
    refundedAmount: 25,
    status: "partial_refund",
    lastRefundId: "refund_atomic_001",
    lastRefundAmount: 25,
    updatedAt: serverTimestamp()
  }));

  const refundData = {
    ownerId: SHOP_ID,
    saleId: "sale_history_001",
    invoiceNo: "INV-001",
    items: [{ productId: "p1", name: "Test", qty: 1, unitPrice: 100, amount: 25 }],
    refundAmount: 25,
    restock: false,
    reason: "Rules emulator atomic refund test",
    createdAt: serverTimestamp()
  };

  // A refund-only write must also be denied; it cannot poison prior-refund reads.
  await assertFails(setDoc(refundRef, refundData));

  // The sale increment and immutable refund record are accepted together.
  await assertSucceeds(runTransaction(db, async (tx) => {
    tx.update(saleRef, {
      refundedAmount: 25,
      status: "partial_refund",
      lastRefundId: "refund_atomic_001",
      lastRefundAmount: 25,
      updatedAt: serverTimestamp()
    });
    tx.set(refundRef, refundData);
  }));
});

test("verified owner can create, read and resolve a sync conflict with an audit note", async () => {
  await seedExistingShop();
  const db = ownerDb();
  const ref = doc(db, "stores", SHOP_ID, "syncConflicts", "cnf_owner_001");

  await assertSucceeds(setDoc(ref, syncConflictData()));
  await assertSucceeds(getDoc(ref));
  await assertSucceeds(updateDoc(ref, {
    status: "resolved",
    resolution: "void",
    resolutionNote: "Customer cancelled after offline stock conflict.",
    resolvedByEmail: OWNER_EMAIL,
    resolvedAtMs: Date.now(),
    updatedAt: serverTimestamp()
  }));

  const unsupportedRef = doc(db, "stores", SHOP_ID, "syncConflicts", "cnf_no_partial_refund");
  await assertSucceeds(setDoc(unsupportedRef, syncConflictData({
    idempotencyKey: "idem_sync_002",
    invoiceNo: "INV-SYNC-002"
  })));
  await assertFails(updateDoc(unsupportedRef, {
    status: "resolved",
    resolution: "partial_refund",
    resolutionNote: "Unsupported on an uncommitted sale.",
    updatedAt: serverTimestamp()
  }));
});

test("cashier can report a sync conflict but cannot resolve it", async () => {
  await seedExistingShop();
  const db = cashierDb();
  const ref = doc(db, "stores", SHOP_ID, "syncConflicts", "cnf_cashier_001");
  await assertSucceeds(setDoc(ref, syncConflictData({
    idempotencyKey: "idem_sync_cashier",
    invoiceNo: "INV-SYNC-CASHIER"
  })));
  await assertFails(updateDoc(ref, {
    status: "resolved",
    resolution: "void",
    resolutionNote: "Cashier must not resolve this.",
    resolvedAtMs: Date.now(),
    updatedAt: serverTimestamp()
  }));
});

test("unrelated user cannot read or create another tenant's sync conflict", async () => {
  await seedExistingShop();
  const db = env.authenticatedContext("unrelated-sync-user", {
    email: "intruder@example.com",
    email_verified: true
  }).firestore();
  const ref = doc(db, "stores", SHOP_ID, "syncConflicts", "cnf_intruder_001");
  await assertFails(getDoc(ref));
  await assertFails(setDoc(ref, syncConflictData({
    idempotencyKey: "idem_sync_intruder",
    invoiceNo: "INV-SYNC-INTRUDER"
  })));
});

test("licensed Starter owner can read the existing store and transaction history", async () => {
  const storeId = "existing_starter_shop";
  await env.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    await setDoc(doc(db, "tenantLicenses", storeId), {
      storeId,
      ownerEmail: OWNER_EMAIL,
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

test("existing Trial owner is denied immediately even when Trial expiry is in the future", async () => {
  const storeId = "existing_trial_shop";
  await env.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    await setDoc(doc(db, "tenantLicenses", storeId), {
      storeId,
      ownerEmail: OWNER_EMAIL,
      storeName: "Existing Trial Shop",
      plan: "trial",
      status: "trial",
      monthlyFee: 0,
      maxProducts: 200,
      maxUsers: 3,
      expiresAtMs: Date.now() + 30 * 86400000,
      syncEnabled: true,
      createdAt: new Date(),
      updatedAt: new Date()
    });
    await setDoc(doc(db, "stores", storeId), { ownerId: storeId, name: "Existing Trial Shop" });
  });
  const db = ownerDb();
  await assertFails(setDoc(doc(db, "stores", storeId, "sales", "trial_sale_blocked"), {
    ownerId: storeId,
    invoiceNo: "TRIAL-BLOCKED",
    warehouseId: "main",
    pricingTier: "retail",
    items: [{ productId: "test-product", name: "Test Item", qty: 1, price: 100, total: 100 }],
    subtotal: 100,
    discountAmount: 0,
    taxAmount: 0,
    total: 100,
    totalCogs: 50,
    grossProfit: 50,
    refundedAmount: 0,
    paymentMethod: "cash",
    status: "completed",
    saleDate: "2026-12-31",
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp()
  }));
});

test("paid tenant can create POS sales during the seven-day subscription grace period", async () => {
  await env.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    const now = Timestamp.now();
    await setDoc(doc(db, "tenantLicenses", SHOP_ID), {
      ...license(SHOP_ID),
      expiresAtMs: Date.now() - 2 * 86400000,
      createdAt: now,
      updatedAt: now
    });
    await setDoc(doc(db, "stores", SHOP_ID), { ownerId: SHOP_ID, name: "Grace Period Shop" });
  });
  const db = ownerDb();
  await assertSucceeds(setDoc(doc(db, "stores", SHOP_ID, "sales", "grace_sale_001"), {
    ownerId: SHOP_ID,
    invoiceNo: "GRACE-001",
    warehouseId: "main",
    pricingTier: "retail",
    items: [{ productId: "test-product", name: "Test Item", qty: 1, price: 100, total: 100 }],
    subtotal: 100,
    discountAmount: 0,
    taxAmount: 0,
    total: 100,
    totalCogs: 50,
    grossProfit: 50,
    refundedAmount: 0,
    paymentMethod: "cash",
    status: "completed",
    saleDate: "2026-12-31",
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp()
  }));
});

test("paid tenant is denied after the seven-day subscription grace period", async () => {
  await env.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    const now = Timestamp.now();
    await setDoc(doc(db, "tenantLicenses", SHOP_ID), {
      ...license(SHOP_ID),
      expiresAtMs: Date.now() - 8 * 86400000,
      createdAt: now,
      updatedAt: now
    });
    await setDoc(doc(db, "stores", SHOP_ID), { ownerId: SHOP_ID, name: "Expired Shop" });
  });
  const db = ownerDb();
  await assertFails(setDoc(doc(db, "stores", SHOP_ID, "sales", "grace_sale_blocked"), {
    ownerId: SHOP_ID,
    invoiceNo: "GRACE-BLOCKED",
    warehouseId: "main",
    pricingTier: "retail",
    items: [{ productId: "test-product", name: "Test Item", qty: 1, price: 100, total: 100 }],
    subtotal: 100,
    discountAmount: 0,
    taxAmount: 0,
    total: 100,
    totalCogs: 50,
    grossProfit: 50,
    refundedAmount: 0,
    paymentMethod: "cash",
    status: "completed",
    saleDate: "2026-12-31",
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp()
  }));
});

test("verified non-owner cannot read another tenant store or transaction history", async () => {
  const storeId = "existing_starter_shop";
  await env.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    await setDoc(doc(db, "tenantLicenses", storeId), {
      storeId,
      ownerEmail: OWNER_EMAIL,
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

test("cashier access fails closed when the tenant license is missing", async () => {
  const storeId = "missing_license_cashier_shop";
  const memberEmail = "cashier@example.com";
  await env.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    await setDoc(doc(db, "stores", storeId), { ownerId: storeId, name: "Missing License Shop" });
    await setDoc(doc(db, "stores", storeId, "members", "cashier_example_com"), {
      ownerId: storeId,
      email: memberEmail,
      displayName: "Cashier",
      role: "cashier",
      status: "active",
      permissions: {},
      maxDiscountPct: 0,
      createdAt: new Date(),
      updatedAt: new Date()
    });
    await setDoc(doc(db, "stores", storeId, "sales", "sale_without_license"), {
      ownerId: storeId,
      invoiceNo: "NO-LICENSE",
      total: 100
    });
  });

  const db = env.authenticatedContext("missing-license-cashier-uid", {
    email: memberEmail,
    email_verified: true
  }).firestore();
  await assertFails(getDoc(doc(db, "stores", storeId, "sales", "sale_without_license")));
});

test("existing active cashier member keeps read access to store transaction records", async () => {
  const storeId = "existing_starter_shop";
  const memberEmail = "cashier@example.com";
  const memberId = "cashier_example_com";
  await env.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    await setDoc(doc(db, "tenantLicenses", storeId), {
      ...license(storeId),
      createdAt: new Date(),
      updatedAt: new Date()
    });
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


const POS_SHOP_ID = "pos_integrity_shop";
const POS_OWNER_EMAIL = "pos-owner@example.com";
const POS_CASHIER_EMAIL = "pos-cashier@example.com";
const POS_PRODUCT_ID = "pos_product_tea";
const POS_WAREHOUSE_ID = "pos_wh_main";
const POS_CUSTOMER_ID = "pos_customer_001";

async function seedPosCheckoutScenario(initialStock = 1) {
  await env.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    const now = Timestamp.now();
    await setDoc(doc(db, "tenantLicenses", POS_SHOP_ID), {
      storeId: POS_SHOP_ID,
      ownerEmail: POS_OWNER_EMAIL,
      storeName: "POS Integrity Test",
      plan: "starter",
      status: "active",
      monthlyFee: 25000,
      maxProducts: 1000,
      maxUsers: 5,
      expiresAtMs: Date.now() + 86400000,
      syncEnabled: true,
      createdAt: now,
      updatedAt: now
    });
    await setDoc(doc(db, "stores", POS_SHOP_ID), {
      ownerId: POS_SHOP_ID,
      name: "POS Integrity Test",
      currency: "MMK",
      taxRate: 0,
      lowStockThreshold: 5,
      sampleSeeded: false,
      createdAt: now,
      updatedAt: now
    });
    await setDoc(doc(db, "stores", POS_SHOP_ID, "members", "pos_cashier_example_com"), {
      ownerId: POS_SHOP_ID,
      email: POS_CASHIER_EMAIL,
      displayName: "POS Cashier",
      role: "cashier",
      status: "active",
      permissions: {},
      maxDiscountPct: 0,
      createdAt: now,
      updatedAt: now
    });
    await setDoc(doc(db, "stores", POS_SHOP_ID, "warehouses", POS_WAREHOUSE_ID), {
      ownerId: POS_SHOP_ID,
      code: "MAIN",
      name: "Main Warehouse",
      isDefault: true,
      createdAt: now,
      updatedAt: now
    });
    await setDoc(doc(db, "stores", POS_SHOP_ID, "products", POS_PRODUCT_ID), {
      ownerId: POS_SHOP_ID,
      sku: "TEA-001",
      name: "Test Tea",
      categoryId: "cat_tea",
      unit: "PCS",
      retailPrice: 100,
      wholesalePrice: 90,
      lastCost: 50,
      stock: initialStock,
      minStock: 0,
      isActive: true,
      version: 1,
      createdAt: now,
      updatedAt: now
    });
    await setDoc(doc(db, "stores", POS_SHOP_ID, "fifoLots", "pos_lot_001"), {
      ownerId: POS_SHOP_ID,
      productId: POS_PRODUCT_ID,
      warehouseId: POS_WAREHOUSE_ID,
      sourceType: "purchase",
      sourceRef: "po_pos_001",
      unitCost: 50,
      qtyInitial: initialStock,
      qtyRemaining: initialStock,
      receivedAtMs: Date.now() - 1000,
      version: 1,
      createdAt: now,
      updatedAt: now
    });
    await setDoc(doc(db, "stores", POS_SHOP_ID, "customers", POS_CUSTOMER_ID), {
      ownerId: POS_SHOP_ID,
      name: "POS Test Customer",
      tier: "retail",
      balance: 0,
      totalSpent: 0,
      points: 0,
      version: 1,
      createdAt: now,
      updatedAt: now
    });
  });
}

function posCashierDb() {
  return env.authenticatedContext("pos-cashier-uid", {
    email: POS_CASHIER_EMAIL,
    email_verified: true
  }).firestore();
}

function posOwnerDb() {
  return env.authenticatedContext("pos-owner-uid", {
    email: POS_OWNER_EMAIL,
    email_verified: true
  }).firestore();
}

test("cashier cannot change retail price through the bulk pricing fast path", async () => {
  await seedPosCheckoutScenario(2);
  const cashier = posCashierDb();
  const productRef = doc(cashier, "stores", POS_SHOP_ID, "products", POS_PRODUCT_ID);

  await assertFails(updateDoc(productRef, {
    retailPrice: 125,
    version: 2,
    updatedAt: serverTimestamp()
  }));

  const persisted = (await getDoc(doc(adminDb(), "stores", POS_SHOP_ID, "products", POS_PRODUCT_ID))).data();
  assert.equal(persisted.retailPrice, 100);
  assert.equal(persisted.version, 1);
});

test("cashier cannot increase product or FIFO lot stock", async () => {
  await seedPosCheckoutScenario(2);
  const admin = adminDb();
  await env.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    await updateDoc(doc(db, "stores", POS_SHOP_ID, "products", POS_PRODUCT_ID), {
      stock: 1,
      version: 2
    });
    await updateDoc(doc(db, "stores", POS_SHOP_ID, "fifoLots", "pos_lot_001"), {
      qtyRemaining: 1,
      version: 2
    });
  });

  const cashier = posCashierDb();
  await assertFails(updateDoc(doc(cashier, "stores", POS_SHOP_ID, "products", POS_PRODUCT_ID), {
    stock: 2,
    version: 3,
    updatedAt: serverTimestamp()
  }));
  await assertFails(updateDoc(doc(cashier, "stores", POS_SHOP_ID, "fifoLots", "pos_lot_001"), {
    qtyRemaining: 2,
    version: 3,
    updatedAt: serverTimestamp()
  }));

  const product = (await getDoc(doc(admin, "stores", POS_SHOP_ID, "products", POS_PRODUCT_ID))).data();
  const lot = (await getDoc(doc(admin, "stores", POS_SHOP_ID, "fifoLots", "pos_lot_001"))).data();
  assert.equal(product.stock, 1);
  assert.equal(lot.qtyRemaining, 1);
});

test("manager can increase stock through the authorized product and FIFO lot paths", async () => {
  await seedPosCheckoutScenario(2);
  await env.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    await updateDoc(doc(db, "stores", POS_SHOP_ID, "products", POS_PRODUCT_ID), {
      stock: 1,
      version: 2
    });
    await updateDoc(doc(db, "stores", POS_SHOP_ID, "fifoLots", "pos_lot_001"), {
      qtyRemaining: 1,
      version: 2
    });
    await setDoc(doc(db, "stores", POS_SHOP_ID, "members", "pos_manager_example_com"), {
      ownerId: POS_SHOP_ID,
      email: "pos-manager@example.com",
      displayName: "POS Manager",
      role: "manager",
      status: "active",
      permissions: {},
      maxDiscountPct: 0,
      createdAt: Timestamp.now(),
      updatedAt: Timestamp.now()
    });
  });

  const manager = env.authenticatedContext("pos-manager-uid", {
    email: "pos-manager@example.com",
    email_verified: true
  }).firestore();
  const batch = writeBatch(manager);
  batch.update(doc(manager, "stores", POS_SHOP_ID, "products", POS_PRODUCT_ID), {
    stock: 2,
    version: 3,
    updatedAt: serverTimestamp()
  });
  batch.update(doc(manager, "stores", POS_SHOP_ID, "fifoLots", "pos_lot_001"), {
    qtyRemaining: 2,
    version: 3,
    updatedAt: serverTimestamp()
  });
  await assertSucceeds(batch.commit());
});

test("cashier cannot update stock on a product whose ownerId is outside the tenant", async () => {
  await seedPosCheckoutScenario(1);
  await env.withSecurityRulesDisabled(async (context) => {
    await updateDoc(doc(context.firestore(), "stores", POS_SHOP_ID, "products", POS_PRODUCT_ID), {
      ownerId: "another_tenant"
    });
  });

  const db = posCashierDb();
  await assertFails(updateDoc(doc(db, "stores", POS_SHOP_ID, "products", POS_PRODUCT_ID), {
    stock: 0,
    version: 2,
    updatedAt: serverTimestamp()
  }));
});

// This mirrors the atomic write-set used by completeSale: sale, product,
// FIFO lot, customer balance, inventory movement, and immutable audit log.
async function commitTestCheckout(db, saleId, idempotencyKey) {
  const saleRef = doc(db, "stores", POS_SHOP_ID, "sales", saleId);
  const productRef = doc(db, "stores", POS_SHOP_ID, "products", POS_PRODUCT_ID);
  const lotRef = doc(db, "stores", POS_SHOP_ID, "fifoLots", "pos_lot_001");
  const customerRef = doc(db, "stores", POS_SHOP_ID, "customers", POS_CUSTOMER_ID);

  return runTransaction(db, async (tx) => {
    const existing = await tx.get(saleRef);
    if (existing.exists()) {
      assert.equal(existing.data().idempotencyKey, idempotencyKey);
      return "duplicate";
    }

    const [productSnap, lotSnap, customerSnap] = await Promise.all([
      tx.get(productRef),
      tx.get(lotRef),
      tx.get(customerRef)
    ]);
    assert.ok(productSnap.exists());
    assert.ok(lotSnap.exists());
    assert.ok(customerSnap.exists());

    const product = productSnap.data();
    const lot = lotSnap.data();
    const customer = customerSnap.data();
    if (product.stock < 1 || lot.qtyRemaining < 1) {
      throw new Error("INSUFFICIENT_STOCK");
    }

    const now = serverTimestamp();
    tx.set(saleRef, {
      ownerId: POS_SHOP_ID,
      invoiceNo: saleId,
      idempotencyKey,
      warehouseId: POS_WAREHOUSE_ID,
      customerId: POS_CUSTOMER_ID,
      customerName: "POS Test Customer",
      pricingTier: "retail",
      items: [{
        productId: POS_PRODUCT_ID,
        sku: "TEA-001",
        name: "Test Tea",
        qty: 1,
        unitPrice: 100,
        discount: 0,
        lineTotal: 100,
        unitCogs: 50,
        lineCogs: 50
      }],
      subtotal: 100,
      discountAmount: 0,
      taxAmount: 0,
      total: 100,
      totalCogs: 50,
      grossProfit: 50,
      refundedAmount: 0,
      paymentMethod: "cash",
      cashReceived: 100,
      changeGiven: 0,
      status: "completed",
      saleDate: "2026-12-24",
      createdAt: now,
      updatedAt: now
    });
    tx.update(productRef, {
      stock: product.stock - 1,
      version: (product.version || 0) + 1,
      updatedAt: now
    });
    tx.update(lotRef, {
      qtyRemaining: lot.qtyRemaining - 1,
      version: (lot.version || 0) + 1,
      updatedAt: now
    });
    tx.update(customerRef, {
      balance: customer.balance + 100,
      totalSpent: customer.totalSpent + 100,
      points: customer.points,
      version: (customer.version || 0) + 1,
      updatedAt: now
    });
    tx.set(doc(db, "stores", POS_SHOP_ID, "inventoryMovements", `move_${saleId}`), {
      ownerId: POS_SHOP_ID,
      productId: POS_PRODUCT_ID,
      productName: "Test Tea",
      warehouseId: POS_WAREHOUSE_ID,
      type: "sale",
      qtyChange: -1,
      unitCost: 50,
      refNo: saleId,
      note: "POS integrity emulator test",
      createdAt: now
    });
    tx.set(doc(db, "stores", POS_SHOP_ID, "auditLogs", `audit_${saleId}`), {
      ownerId: POS_SHOP_ID,
      action: "SALE",
      entity: "sale",
      entityRef: saleId,
      summary: `Completed ${saleId} test checkout`,
      createdAt: now
    });
    return "created";
  });
}

test("verified store owner can complete an atomic POS sale with all five checkout writes", async () => {
  await seedPosCheckoutScenario(1);
  const db = posOwnerDb();
  assert.equal(await commitTestCheckout(db, "pos_sale_owner_complete", "pos_idem_owner_complete"), "created");

  const admin = adminDb();
  const product = (await getDoc(doc(admin, "stores", POS_SHOP_ID, "products", POS_PRODUCT_ID))).data();
  const lot = (await getDoc(doc(admin, "stores", POS_SHOP_ID, "fifoLots", "pos_lot_001"))).data();
  const customer = (await getDoc(doc(admin, "stores", POS_SHOP_ID, "customers", POS_CUSTOMER_ID))).data();
  assert.equal(product.stock, 0);
  assert.equal(lot.qtyRemaining, 0);
  assert.equal(customer.balance, 100);
  assert.equal(customer.totalSpent, 100);
  assert.equal((await getDocs(collection(admin, "stores", POS_SHOP_ID, "sales"))).size, 1);
  assert.equal((await getDocs(collection(admin, "stores", POS_SHOP_ID, "inventoryMovements"))).size, 1);
  assert.equal((await getDocs(collection(admin, "stores", POS_SHOP_ID, "auditLogs"))).size, 1);
});

test("POS checkout atomically updates sale, stock, FIFO, customer, movement and audit; concurrent and duplicate attempts stay consistent", async () => {
  await seedPosCheckoutScenario(1);
  const db = posCashierDb();

  const outcomes = await Promise.allSettled([
    commitTestCheckout(db, "pos_sale_concurrent_a", "pos_idem_concurrent_a"),
    commitTestCheckout(db, "pos_sale_concurrent_b", "pos_idem_concurrent_b")
  ]);
  assert.equal(outcomes.filter((x) => x.status === "fulfilled").length, 1, JSON.stringify(outcomes.map((x) => x.status === "rejected" ? String(x.reason?.message ?? x.reason) : x.value)));
  assert.equal(outcomes.filter((x) => x.status === "rejected").length, 1);

  const winningSaleId = outcomes[0].status === "fulfilled"
    ? "pos_sale_concurrent_a"
    : "pos_sale_concurrent_b";
  const winningKey = outcomes[0].status === "fulfilled"
    ? "pos_idem_concurrent_a"
    : "pos_idem_concurrent_b";

  assert.equal(await commitTestCheckout(db, winningSaleId, winningKey), "duplicate");
  await assert.rejects(
    commitTestCheckout(db, "pos_sale_after_stock_empty", "pos_idem_after_stock_empty"),
    /INSUFFICIENT_STOCK/
  );

  const product = (await getDoc(doc(db, "stores", POS_SHOP_ID, "products", POS_PRODUCT_ID))).data();
  const lot = (await getDoc(doc(db, "stores", POS_SHOP_ID, "fifoLots", "pos_lot_001"))).data();
  const customer = (await getDoc(doc(db, "stores", POS_SHOP_ID, "customers", POS_CUSTOMER_ID))).data();
  assert.equal(product.stock, 0);
  assert.equal(lot.qtyRemaining, 0);
  assert.equal(customer.balance, 100);
  assert.equal(customer.totalSpent, 100);

  assert.equal((await getDocs(collection(db, "stores", POS_SHOP_ID, "sales"))).size, 1);
  assert.equal((await getDocs(collection(db, "stores", POS_SHOP_ID, "inventoryMovements"))).size, 1);
  // Audit logs are manager/admin-readable only; verify their count with the
  // privileged test context rather than granting Cashier list access.
  const auditDb = adminDb();
  assert.equal((await getDocs(collection(auditDb, "stores", POS_SHOP_ID, "auditLogs"))).size, 1);
});


test("tenant members cannot read, update, or delete nested documents owned by another tenant", async () => {
  await seedExistingShop();
  await env.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    const now = Timestamp.now();
    await setDoc(doc(db, "stores", SHOP_ID, "products", "foreign_product"), {
      ownerId: "another_tenant",
      sku: "FOREIGN-001",
      name: "Foreign Product",
      categoryId: "cat_1",
      unit: "PCS",
      retailPrice: 100,
      wholesalePrice: 90,
      lastCost: 50,
      stock: 10,
      minStock: 0,
      isActive: true,
      version: 1,
      createdAt: now,
      updatedAt: now
    });
    await setDoc(doc(db, "stores", SHOP_ID, "products", "owned_product"), {
      ownerId: SHOP_ID,
      sku: "OWNED-001",
      name: "Owned Product",
      categoryId: "cat_1",
      unit: "PCS",
      retailPrice: 100,
      wholesalePrice: 90,
      lastCost: 50,
      stock: 10,
      minStock: 0,
      isActive: true,
      version: 1,
      createdAt: now,
      updatedAt: now
    });
  });

  const db = ownerDb();
  const foreignRef = doc(db, "stores", SHOP_ID, "products", "foreign_product");
  const ownedRef = doc(db, "stores", SHOP_ID, "products", "owned_product");

  await assertSucceeds(getDoc(ownedRef));
  await assertFails(getDoc(foreignRef));
  await assertFails(updateDoc(foreignRef, {
    stock: 9,
    version: 2,
    updatedAt: serverTimestamp()
  }));
  await assertFails(deleteDoc(foreignRef));
});

test("tenant members cannot read a store root whose ownerId does not match its store ID", async () => {
  await seedExistingShop();
  await env.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    await updateDoc(doc(db, "stores", SHOP_ID), { ownerId: "another_tenant" });
  });

  await assertFails(getDoc(doc(ownerDb(), "stores", SHOP_ID)));
});


test("Owner 2FA private state is server-only and public security status is read-only", async () => {
  const now = Timestamp.now();
  const ref = doc(ownerDb(), "ownerSecurity", OWNER_UID);
  await env.withSecurityRulesDisabled(async (context) => {
    await setDoc(doc(context.firestore(), "ownerSecurity", OWNER_UID), {
      ownerUid: OWNER_UID,
      email: OWNER_EMAIL,
      totpEnabled: true,
      verifiedSessions: {},
      recoveryCodesRemaining: 8,
      failedAttempts: 0,
      lockUntilMs: 0,
      createdAt: now,
      updatedAt: now
    });
    await setDoc(doc(context.firestore(), "ownerSecurityPrivate", OWNER_UID), {
      ownerUid: OWNER_UID,
      totpSecret: "SERVER_ONLY_SECRET",
      recoveryCodeHashes: []
    });
  });

  await assertSucceeds(getDoc(ref));
  await assertFails(updateDoc(ref, {
    failedAttempts: 99,
    lockUntilMs: 0,
    updatedAt: serverTimestamp()
  }));
  await assertFails(updateDoc(ref, {
    totpEnabled: false,
    updatedAt: serverTimestamp()
  }));
  await assertFails(getDoc(doc(ownerDb(), "ownerSecurityPrivate", OWNER_UID)));
  await assertFails(setDoc(doc(ownerDb(), "ownerSecurityPrivate", OWNER_UID), {
    ownerUid: OWNER_UID,
    totpSecret: "attacker-controlled"
  }));
  await assertFails(updateDoc(ref, { verifiedSessions: { "123456": Date.now() + 60_000 } }));
});

test("Owner with enabled 2FA needs a valid unexpired server-created session proof", async () => {
  await seedExistingShop();
  const authTime = Math.floor(Date.now() / 1000);
  await env.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    await setDoc(doc(db, "ownerSecurity", OWNER_UID), {
      ownerUid: OWNER_UID,
      email: OWNER_EMAIL,
      totpEnabled: true,
      verifiedSessions: {},
      recoveryCodesRemaining: 8,
      failedAttempts: 0,
      lockUntilMs: 0,
      createdAt: Timestamp.now(),
      updatedAt: Timestamp.now()
    });
  });

  const ownerWithoutMfa = env.authenticatedContext(OWNER_UID, {
    email: OWNER_EMAIL,
    email_verified: true,
    auth_time: authTime
  }).firestore();
  await assertFails(getDoc(doc(ownerWithoutMfa, "stores", SHOP_ID)));

  await env.withSecurityRulesDisabled(async (context) => {
    await updateDoc(doc(context.firestore(), "ownerSecurity", OWNER_UID), {
      verifiedSessions: { [String(authTime)]: Date.now() + 60_000 }
    });
  });
  const validMfaDb = env.authenticatedContext(OWNER_UID, {
    email: OWNER_EMAIL,
    email_verified: true,
    auth_time: authTime
  }).firestore();
  await assertSucceeds(getDoc(doc(validMfaDb, "stores", SHOP_ID)));

  const differentSessionDb = env.authenticatedContext(OWNER_UID, {
    email: OWNER_EMAIL,
    email_verified: true,
    auth_time: authTime + 2
  }).firestore();
  await assertFails(getDoc(doc(differentSessionDb, "stores", SHOP_ID)));

  const expiredAuthTime = authTime + 1;
  await env.withSecurityRulesDisabled(async (context) => {
    await updateDoc(doc(context.firestore(), "ownerSecurity", OWNER_UID), {
      verifiedSessions: { [String(expiredAuthTime)]: Date.now() - 1 }
    });
  });
  const expiredMfaDb = env.authenticatedContext(OWNER_UID, {
    email: OWNER_EMAIL,
    email_verified: true,
    auth_time: expiredAuthTime
  }).firestore();
  await assertFails(getDoc(doc(expiredMfaDb, "stores", SHOP_ID)));
});


test("legacy Owner 2FA documents containing secrets are not client-readable before server migration", async () => {
  await env.withSecurityRulesDisabled(async (context) => {
    await setDoc(doc(context.firestore(), "ownerSecurity", OWNER_UID), {
      ownerUid: OWNER_UID,
      email: OWNER_EMAIL,
      totpEnabled: true,
      totpSecret: "LEGACY_PRIVATE_SECRET",
      recoveryCodeHashes: [{ salt: "0123456789abcdef0123456789abcdef", hash: "a".repeat(64), used: false }],
      failedAttempts: 0,
      lockUntilMs: 0,
      createdAt: Timestamp.now(),
      updatedAt: Timestamp.now()
    });
  });

  await assertFails(getDoc(doc(ownerDb(), "ownerSecurity", OWNER_UID)));
});


test("Platform Admin privileges fail closed when Owner MFA status is missing or disabled", async () => {
  await seedExistingShop();
  const authTime = Math.floor(Date.now() / 1000);
  await env.withSecurityRulesDisabled(async (context) => {
    await setDoc(doc(context.firestore(), "platformAdminAuthorizations", "platform-admin-no-mfa-status"), {
      ownerUid: "platform-admin-no-mfa-status",
      role: "platform_owner",
      active: true,
      createdAt: Timestamp.now(),
      updatedAt: Timestamp.now()
    });
  });
  const adminWithoutStatus = env.authenticatedContext("platform-admin-no-mfa-status", {
    email: ADMIN_EMAIL,
    email_verified: true,
    auth_time: authTime
  }).firestore();

  await assertFails(getDoc(doc(adminWithoutStatus, "stores", SHOP_ID)));
  await assertFails(setDoc(doc(adminWithoutStatus, "tenantEmails", "admin_no_status_example_com"), {
    ownerEmail: "admin-no-status@example.com",
    storeId: "admin_no_status_store",
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp()
  }));

  await env.withSecurityRulesDisabled(async (context) => {
    await setDoc(doc(context.firestore(), "ownerSecurity", "platform-admin-disabled-mfa"), {
      ownerUid: "platform-admin-disabled-mfa",
      email: ADMIN_EMAIL,
      totpEnabled: false,
      verifiedSessions: {},
      createdAt: Timestamp.now(),
      updatedAt: Timestamp.now()
    });
    await setDoc(doc(context.firestore(), "platformAdminAuthorizations", "platform-admin-disabled-mfa"), {
      ownerUid: "platform-admin-disabled-mfa",
      role: "platform_owner",
      active: true,
      createdAt: Timestamp.now(),
      updatedAt: Timestamp.now()
    });
  });
  const adminWithDisabledMfa = env.authenticatedContext("platform-admin-disabled-mfa", {
    email: ADMIN_EMAIL,
    email_verified: true,
    auth_time: authTime
  }).firestore();
  await assertFails(getDoc(doc(adminWithDisabledMfa, "stores", SHOP_ID)));
  await assertFails(setDoc(doc(adminWithDisabledMfa, "tenantEmails", "admin_disabled_example_com"), {
    ownerEmail: "admin-disabled@example.com",
    storeId: "admin_disabled_store",
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp()
  }));
});

test("Platform Admin privileges require a valid server-created MFA session when 2FA is enabled", async () => {
  await seedExistingShop();
  const authTime = Math.floor(Date.now() / 1000);
  await env.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    await setDoc(doc(db, "stores", SHOP_ID, "members", "aungkhaingtun_999_gmail_com"), {
      ownerId: SHOP_ID,
      email: ADMIN_EMAIL,
      displayName: "Platform Admin",
      role: "admin",
      status: "active",
      permissions: {},
      maxDiscountPct: 0,
      createdAt: Timestamp.now(),
      updatedAt: Timestamp.now()
    });
    await setDoc(doc(db, "ownerSecurity", "platform-admin-test-uid"), {
      ownerUid: "platform-admin-test-uid",
      email: ADMIN_EMAIL,
      totpEnabled: true,
      verifiedSessions: {},
      recoveryCodesRemaining: 8,
      failedAttempts: 0,
      lockUntilMs: 0,
      createdAt: Timestamp.now(),
      updatedAt: Timestamp.now()
    });
  });

  const unverifiedAdmin = env.authenticatedContext("platform-admin-test-uid", {
    email: ADMIN_EMAIL,
    email_verified: true,
    auth_time: authTime
  }).firestore();
  await assertFails(getDoc(doc(unverifiedAdmin, "stores", SHOP_ID)));
  await assertFails(setDoc(doc(unverifiedAdmin, "tenantEmails", "mfa_admin_example_com"), {
    ownerEmail: "mfa-admin@example.com",
    storeId: "mfa_admin_store",
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp()
  }));

  await env.withSecurityRulesDisabled(async (context) => {
    await updateDoc(doc(context.firestore(), "ownerSecurity", "platform-admin-test-uid"), {
      verifiedSessions: { [String(authTime)]: Date.now() + 60_000 }
    });
  });
  const verifiedAdmin = env.authenticatedContext("platform-admin-test-uid", {
    email: ADMIN_EMAIL,
    email_verified: true,
    auth_time: authTime
  }).firestore();
  await assertSucceeds(getDoc(doc(verifiedAdmin, "stores", SHOP_ID)));
  await assertSucceeds(setDoc(doc(verifiedAdmin, "tenantEmails", "mfa_admin_example_com"), {
    ownerEmail: "mfa-admin@example.com",
    storeId: "mfa_admin_store",
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp()
  }));
});


test("enabled Owner 2FA gates direct and queried tenant financial and audit records", async () => {
  await seedExistingShop();
  const authTime = Math.floor(Date.now() / 1000);
  await env.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    const now = Timestamp.now();
    await setDoc(doc(db, "ownerSecurity", OWNER_UID), {
      ownerUid: OWNER_UID,
      email: OWNER_EMAIL,
      totpEnabled: true,
      verifiedSessions: {},
      recoveryCodesRemaining: 8,
      failedAttempts: 0,
      lockUntilMs: 0,
      createdAt: now,
      updatedAt: now
    });
    await setDoc(doc(db, "tenantPayments", "owner_payment_mfa_001"), {
      storeId: SHOP_ID,
      ownerEmail: OWNER_EMAIL,
      amount: 1000,
      currency: "MMK",
      createdAt: now
    });
    await setDoc(doc(db, "ownerChangeLogs", "owner_log_mfa_001"), {
      ownerUid: OWNER_UID,
      storeId: SHOP_ID,
      action: "TEST_AUDIT",
      description: "MFA access test",
      createdAt: now
    });
  });

  const noMfaDb = env.authenticatedContext(OWNER_UID, {
    email: OWNER_EMAIL,
    email_verified: true,
    auth_time: authTime
  }).firestore();
  await assertFails(getDoc(doc(noMfaDb, "tenantLicenses", SHOP_ID)));
  await assertFails(getDoc(doc(noMfaDb, "tenantPayments", "owner_payment_mfa_001")));
  await assertFails(getDoc(doc(noMfaDb, "ownerChangeLogs", "owner_log_mfa_001")));
  await assertFails(getDocs(query(collection(noMfaDb, "tenantLicenses"), where("ownerEmail", "==", OWNER_EMAIL))));
  await assertFails(getDocs(query(collection(noMfaDb, "tenantPayments"), where("ownerEmail", "==", OWNER_EMAIL))));
  await assertFails(getDocs(query(collection(noMfaDb, "ownerChangeLogs"), where("ownerUid", "==", OWNER_UID))));

  await env.withSecurityRulesDisabled(async (context) => {
    await updateDoc(doc(context.firestore(), "ownerSecurity", OWNER_UID), {
      verifiedSessions: { [String(authTime)]: Date.now() + 60_000 }
    });
  });
  const verifiedDb = env.authenticatedContext(OWNER_UID, {
    email: OWNER_EMAIL,
    email_verified: true,
    auth_time: authTime
  }).firestore();
  await assertSucceeds(getDoc(doc(verifiedDb, "tenantLicenses", SHOP_ID)));
  await assertSucceeds(getDoc(doc(verifiedDb, "tenantPayments", "owner_payment_mfa_001")));
  await assertSucceeds(getDoc(doc(verifiedDb, "ownerChangeLogs", "owner_log_mfa_001")));
  await assertSucceeds(getDocs(query(collection(verifiedDb, "tenantLicenses"), where("ownerEmail", "==", OWNER_EMAIL))));
  await assertSucceeds(getDocs(query(collection(verifiedDb, "tenantPayments"), where("ownerEmail", "==", OWNER_EMAIL))));
  await assertSucceeds(getDocs(query(collection(verifiedDb, "ownerChangeLogs"), where("ownerUid", "==", OWNER_UID))));
});


test("Owner with enabled 2FA cannot complete POS checkout until this auth session is verified", async () => {
  await seedPosCheckoutScenario(1);
  const authTime = Math.floor(Date.now() / 1000);
  await env.withSecurityRulesDisabled(async (context) => {
    await setDoc(doc(context.firestore(), "ownerSecurity", "pos-owner-uid"), {
      ownerUid: "pos-owner-uid",
      email: POS_OWNER_EMAIL,
      totpEnabled: true,
      verifiedSessions: {},
      recoveryCodesRemaining: 8,
      failedAttempts: 0,
      lockUntilMs: 0,
      createdAt: Timestamp.now(),
      updatedAt: Timestamp.now()
    });
    await setDoc(doc(context.firestore(), "stores", POS_SHOP_ID, "members", "pos_owner_example_com"), {
      ownerId: POS_SHOP_ID,
      email: POS_OWNER_EMAIL,
      displayName: "POS Owner",
      role: "manager",
      status: "active",
      permissions: {},
      maxDiscountPct: 0,
      createdAt: Timestamp.now(),
      updatedAt: Timestamp.now()
    });
  });

  const ownerWithoutMfa = env.authenticatedContext("pos-owner-uid", {
    email: POS_OWNER_EMAIL,
    email_verified: true,
    auth_time: authTime
  }).firestore();
  await assert.rejects(
    commitTestCheckout(ownerWithoutMfa, "pos_sale_owner_mfa_blocked", "pos_idem_owner_mfa_blocked")
  );

  await env.withSecurityRulesDisabled(async (context) => {
    await updateDoc(doc(context.firestore(), "ownerSecurity", "pos-owner-uid"), {
      verifiedSessions: { [String(authTime)]: Date.now() + 60_000 }
    });
  });
  const ownerWithMfa = env.authenticatedContext("pos-owner-uid", {
    email: POS_OWNER_EMAIL,
    email_verified: true,
    auth_time: authTime
  }).firestore();
  assert.equal(await commitTestCheckout(ownerWithMfa, "pos_sale_owner_mfa_verified", "pos_idem_owner_mfa_verified"), "created");
});


// Tenant-user 2FA is deliberately separate from Platform Owner MFA.
// Public status may be read only by the same verified Firebase UID;
// enrollment secrets and all mutations remain server-only.
test("enabled Tenant staff 2FA blocks direct Firestore access until server session proof exists", async () => {
  await seedExistingShop();
  const authTime = Math.floor(Date.now() / 1000);
  await env.withSecurityRulesDisabled(async (context) => {
    await setDoc(doc(context.firestore(), "tenantUserSecurity", STAFF_UID), {
      uid: STAFF_UID,
      totpEnabled: true,
      verifiedSessions: {},
      updatedAt: Timestamp.now()
    });
  });

  const unverifiedStaffDb = env.authenticatedContext(STAFF_UID, {
    email: "cashier@example.com",
    email_verified: true,
    auth_time: authTime
  }).firestore();
  await assertFails(getDoc(doc(unverifiedStaffDb, "stores", SHOP_ID)));
  await assertFails(getDoc(doc(unverifiedStaffDb, "stores", SHOP_ID, "sales", "sale_history_001")));

  await env.withSecurityRulesDisabled(async (context) => {
    await updateDoc(doc(context.firestore(), "tenantUserSecurity", STAFF_UID), {
      verifiedSessions: { [String(authTime)]: Date.now() + 60_000 }
    });
  });
  const verifiedStaffDb = env.authenticatedContext(STAFF_UID, {
    email: "cashier@example.com",
    email_verified: true,
    auth_time: authTime
  }).firestore();
  await assertSucceeds(getDoc(doc(verifiedStaffDb, "stores", SHOP_ID)));
  await assertSucceeds(getDoc(doc(verifiedStaffDb, "stores", SHOP_ID, "sales", "sale_history_001")));
});

test("Platform Owner access requires mandatory Owner MFA independently of optional Tenant 2FA", async () => {
  await seedExistingShop();
  await env.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    // Even if an optional Tenant 2FA record exists, Platform Owner authorization
    // remains governed by the separate mandatory Owner MFA proof.
    await setDoc(doc(db, "tenantUserSecurity", ADMIN_TEST_UID), {
      uid: ADMIN_TEST_UID,
      totpEnabled: true,
      verifiedSessions: {},
      updatedAt: Timestamp.now()
    });
  });

  const ownerMfaVerifiedDb = env.authenticatedContext(ADMIN_TEST_UID, {
    email: ADMIN_EMAIL,
    email_verified: true,
    auth_time: ADMIN_AUTH_TIME
  }).firestore();
  await assertSucceeds(getDoc(doc(ownerMfaVerifiedDb, "stores", SHOP_ID)));

  await env.withSecurityRulesDisabled(async (context) => {
    await updateDoc(doc(context.firestore(), "ownerSecurity", ADMIN_TEST_UID), {
      verifiedSessions: {}
    });
  });
  const ownerMfaUnverifiedDb = env.authenticatedContext(ADMIN_TEST_UID, {
    email: ADMIN_EMAIL,
    email_verified: true,
    auth_time: ADMIN_AUTH_TIME
  }).firestore();
  await assertFails(getDoc(doc(ownerMfaUnverifiedDb, "stores", SHOP_ID)));
});
test("tenant user can read only its own public 2FA status", async () => {
  const tenantUid = "tenant-owner-2fa-uid";
  await env.withSecurityRulesDisabled(async (context) => {
    await setDoc(doc(context.firestore(), "tenantUserSecurity", tenantUid), {
      uid: tenantUid,
      totpEnabled: false,
      updatedAt: Timestamp.now()
    });
    await setDoc(doc(context.firestore(), "tenantUserSecurity", "another-tenant-uid"), {
      uid: "another-tenant-uid",
      totpEnabled: true,
      updatedAt: Timestamp.now()
    });
    await setDoc(doc(context.firestore(), "tenantUserSecurity", "tenant-with-secret-fields"), {
      uid: "tenant-with-secret-fields",
      totpEnabled: true,
      totpSecret: "must-never-be-public",
      pendingTotpSecret: "must-never-be-public",
      totpSecretEnc: { version: 1, ciphertext: "must-never-be-public" },
      pendingSecretEnc: { version: 1, ciphertext: "must-never-be-public" },
      recoveryCodeHashes: ["must-never-be-public"],
      updatedAt: Timestamp.now()
    });
  });

  const ownDb = env.authenticatedContext(tenantUid, {
    email: OWNER_EMAIL,
    email_verified: true
  }).firestore();
  const otherDb = env.authenticatedContext("different-tenant-uid", {
    email: "different@example.com",
    email_verified: true
  }).firestore();
  const unverifiedDb = env.authenticatedContext(tenantUid, {
    email: OWNER_EMAIL,
    email_verified: false
  }).firestore();

  await assertSucceeds(getDoc(doc(ownDb, "tenantUserSecurity", tenantUid)));
  // Even the same UID must not read a public document containing private fields.
  await assertFails(getDoc(doc(ownDb, "tenantUserSecurity", "tenant-with-secret-fields")));
  await assertFails(getDoc(doc(otherDb, "tenantUserSecurity", tenantUid)));
  await assertFails(getDoc(doc(unverifiedDb, "tenantUserSecurity", tenantUid)));
  await assertFails(getDocs(collection(ownDb, "tenantUserSecurity")));
});

test("new tenant can read its own missing 2FA status before first-time opt-in", async () => {
  const newUid = "brand-new-tenant-uid";
  const newUserDb = env.authenticatedContext(newUid, {
    email: "new-tenant@example.com",
    email_verified: true
  }).firestore();
  await assertSucceeds(getDoc(doc(newUserDb, "tenantUserSecurity", newUid)));
});

test("tenant user cannot read or write private 2FA secrets or mutate public status", async () => {
  const tenantUid = "tenant-staff-2fa-uid";
  await env.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    await setDoc(doc(db, "tenantUserSecurity", tenantUid), {
      uid: tenantUid,
      totpEnabled: true,
      updatedAt: Timestamp.now()
    });
    await setDoc(doc(db, "tenantUserSecurityPrivate", tenantUid), {
      uid: tenantUid,
      totpSecret: "emulator-only-secret",
      recoveryCodeHashes: ["emulator-only-hash"],
      updatedAt: Timestamp.now()
    });
  });

  const db = env.authenticatedContext(tenantUid, {
    email: "cashier@example.com",
    email_verified: true
  }).firestore();

  await assertSucceeds(getDoc(doc(db, "tenantUserSecurity", tenantUid)));
  await assertFails(getDoc(doc(db, "tenantUserSecurityPrivate", tenantUid)));
  await assertFails(setDoc(doc(db, "tenantUserSecurity", tenantUid), {
    uid: tenantUid,
    totpEnabled: false,
    updatedAt: serverTimestamp()
  }));
  await assertFails(setDoc(doc(db, "tenantUserSecurityPrivate", tenantUid), {
    uid: tenantUid,
    totpSecret: "attacker-controlled-secret"
  }));
  await assertFails(updateDoc(doc(db, "tenantUserSecurity", tenantUid), {
    totpEnabled: false
  }));
  await assertFails(deleteDoc(doc(db, "tenantUserSecurity", tenantUid)));
});

test("tenant 2FA documents cannot be used to alter Platform Owner MFA state", async () => {
  const tenantUid = "ordinary-tenant-uid";
  const db = env.authenticatedContext(tenantUid, {
    email: "cashier@example.com",
    email_verified: true
  }).firestore();

  await assertFails(getDoc(doc(db, "ownerSecurityPrivate", tenantUid)));
  await assertFails(setDoc(doc(db, "ownerSecurity", tenantUid), {
    ownerUid: tenantUid,
    totpEnabled: true
  }));
  await assertFails(setDoc(doc(db, "tenantUserSecurity", tenantUid), {
    uid: tenantUid,
    totpEnabled: true
  }));
});


test("tenant license deletion releases only its matching email lock and preserves business data", async () => {
  const storeId = "delete_test_store";
  const emailKey = "owner_example_com";
  const salesId = "synthetic_sale_delete_test";
  await env.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    const now = Timestamp.now();
    await setDoc(doc(db, "tenantLicenses", storeId), {
      ...license(storeId),
      createdAt: now,
      updatedAt: now
    });
    await setDoc(doc(db, "tenantEmails", emailKey), {
      ownerEmail: OWNER_EMAIL,
      storeId,
      createdAt: now,
      updatedAt: now
    });
    await setDoc(doc(db, "signupRequests", emailKey), {
      storeName: "Original Test Store",
      ownerEmail: OWNER_EMAIL,
      status: "approved",
      assignedPlan: "starter",
      assignedStoreId: storeId,
      createdAt: now,
      updatedAt: now
    });
    await setDoc(doc(db, "stores", storeId), {
      ownerId: storeId,
      name: "Synthetic Deletion Test Store",
      createdAt: now,
      updatedAt: now
    });
    await setDoc(doc(db, "stores", storeId, "sales", salesId), {
      ownerId: storeId,
      invoiceNo: "TEST-DELETE-ONLY",
      total: 100,
      createdAt: now
    });
  });

  const db = adminDb();
  await runTransaction(db, async (transaction) => {
    const licenseRef = doc(db, "tenantLicenses", storeId);
    const licenseSnap = await transaction.get(licenseRef);
    if (!licenseSnap.exists()) return;
    const lockRef = doc(db, "tenantEmails", emailKey);
    const lockSnap = await transaction.get(lockRef);
    const signupRequestRef = doc(db, "signupRequests", emailKey);
    const signupRequestSnap = await transaction.get(signupRequestRef);
    transaction.delete(licenseRef);
    if (lockSnap.exists() && lockSnap.data().storeId === storeId) {
      transaction.delete(lockRef);
    }
    if (
      signupRequestSnap.exists() &&
      signupRequestSnap.data().ownerEmail.toLowerCase() === OWNER_EMAIL &&
      signupRequestSnap.data().assignedStoreId === storeId
    ) {
      transaction.delete(signupRequestRef);
    }
  });

  await env.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    assert.equal((await getDoc(doc(db, "tenantLicenses", storeId))).exists(), false);
    assert.equal((await getDoc(doc(db, "tenantEmails", emailKey))).exists(), false);
    assert.equal((await getDoc(doc(db, "signupRequests", emailKey))).exists(), false);
    assert.equal((await getDoc(doc(db, "stores", storeId))).exists(), true);
    assert.equal((await getDoc(doc(db, "stores", storeId, "sales", salesId))).exists(), true);
  });

  const tenantDb = ownerDb();
  await assertFails(getDoc(doc(tenantDb, "stores", storeId, "sales", salesId)));
  await assertSucceeds(setDoc(doc(tenantDb, "signupRequests", emailKey), {
    storeName: "Replacement Test Store",
    ownerEmail: OWNER_EMAIL,
    status: "pending",
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp()
  }));
});

test("tenant license deletion preserves a same-email lock reassigned to another Store ID", async () => {
  const storeId = "delete_old_store";
  const reassignedStoreId = "delete_new_store";
  const emailKey = "owner_example_com";
  await env.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    const now = Timestamp.now();
    await setDoc(doc(db, "tenantLicenses", storeId), {
      ...license(storeId),
      createdAt: now,
      updatedAt: now
    });
    await setDoc(doc(db, "tenantEmails", emailKey), {
      ownerEmail: OWNER_EMAIL,
      storeId: reassignedStoreId,
      createdAt: now,
      updatedAt: now
    });
  });

  const db = adminDb();
  await runTransaction(db, async (transaction) => {
    const licenseRef = doc(db, "tenantLicenses", storeId);
    const licenseSnap = await transaction.get(licenseRef);
    if (!licenseSnap.exists()) return;
    const lockRef = doc(db, "tenantEmails", emailKey);
    const lockSnap = await transaction.get(lockRef);
    transaction.delete(licenseRef);
    if (lockSnap.exists() && lockSnap.data().storeId === storeId) {
      transaction.delete(lockRef);
    }
  });

  await env.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    assert.equal((await getDoc(doc(db, "tenantLicenses", storeId))).exists(), false);
    const lock = await getDoc(doc(db, "tenantEmails", emailKey));
    assert.equal(lock.exists(), true);
    assert.equal(lock.data().storeId, reassignedStoreId);
  });
});


test("retired Store ID tombstones can be created by a verified Platform Admin and are immutable", async () => {
  const storeId = "retired_rules_test_store";
  const db = adminDb();
  const tombstoneRef = doc(db, "retiredTenantStoreIds", storeId);

  await assertSucceeds(setDoc(tombstoneRef, {
    storeId,
    ownerEmail: OWNER_EMAIL,
    retiredAt: serverTimestamp()
  }));
  await assertSucceeds(getDoc(tombstoneRef));
  await assertFails(updateDoc(tombstoneRef, { ownerEmail: "changed@example.com" }));
  await assertFails(deleteDoc(tombstoneRef));
});

test("non-admin users cannot read, enumerate, or create retired Store ID tombstones", async () => {
  const db = env.authenticatedContext("ordinary-tenant-user", {
    email: "tenant-user@example.com",
    email_verified: true
  }).firestore();

  await assertFails(getDoc(doc(db, "retiredTenantStoreIds", "retired_private_store")));
  await assertFails(getDocs(collection(db, "retiredTenantStoreIds")));
  await assertFails(setDoc(doc(db, "retiredTenantStoreIds", "retired_forged_store"), {
    storeId: "retired_forged_store",
    ownerEmail: OWNER_EMAIL,
    retiredAt: serverTimestamp()
  }));
});

test("retired Store ID tombstone creation rejects mismatched IDs and extra fields", async () => {
  const db = adminDb();

  await assertFails(setDoc(doc(db, "retiredTenantStoreIds", "retired_mismatch_store"), {
    storeId: "different_store_id",
    ownerEmail: OWNER_EMAIL,
    retiredAt: serverTimestamp()
  }));
  await assertFails(setDoc(doc(db, "retiredTenantStoreIds", "retired_extra_field_store"), {
    storeId: "retired_extra_field_store",
    ownerEmail: OWNER_EMAIL,
    retiredAt: serverTimestamp(),
    notes: "must not be accepted"
  }));
});
