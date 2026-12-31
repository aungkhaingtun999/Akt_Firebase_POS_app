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
  runTransaction
} from "firebase/firestore";

const PROJECT_ID = "demo-nexora-email-lock";
const ADMIN_EMAIL = "aungkhaingtun.999@gmail.com";
const OWNER_EMAIL = "owner@example.com";
const LOCK_ID = "owner_example_com";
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
  batch.set(doc(db, "tenantEmails", LOCK_ID), {
    ownerEmail: OWNER_EMAIL,
    storeId: "shop_one",
    createdAt: serverTimestamp(),
      updatedAt: serverTimestamp()
  });
  batch.set(doc(db, "tenantLicenses", "shop_one"), license("shop_one"));
  await assertSucceeds(batch.commit());
});

test("denies license creation when a matching email lock already exists unchanged", async () => {
  const db = adminDb();
  await env.withSecurityRulesDisabled(async (context) => {
    await setDoc(doc(context.firestore(), "tenantEmails", LOCK_ID), {
      ownerEmail: OWNER_EMAIL,
      storeId: "shop_preexisting",
      createdAt: Timestamp.now(),
      updatedAt: Timestamp.now()
    });
  });
  await assertFails(setDoc(doc(db, "tenantLicenses", "shop_preexisting"), license("shop_preexisting")));
});

test("denies Platform Admin license creation without an email lock", async () => {
  const db = adminDb();
  await assertFails(setDoc(doc(db, "tenantLicenses", "shop_without_lock"), license("shop_without_lock")));
});

test("denies license creation when the atomic email lock points to a different Store ID", async () => {
  const db = adminDb();
  const batch = writeBatch(db);
  batch.set(doc(db, "tenantEmails", LOCK_ID), {
    ownerEmail: OWNER_EMAIL,
    storeId: "different_shop",
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp()
  });
  batch.set(doc(db, "tenantLicenses", "shop_one"), license("shop_one"));
  await assertFails(batch.commit());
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
  batch.set(doc(db, "tenantEmails", LOCK_ID), {
    ownerEmail: OWNER_EMAIL,
    storeId: "new_shop",
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp()
  });
  batch.set(doc(db, "tenantLicenses", "new_shop"), license("new_shop"));
  await assertFails(batch.commit());
});


test("verified store owner can create a Trial license within configured limits", async () => {
  const ownerDb = env.authenticatedContext("new-trial-owner-uid", {
    email: OWNER_EMAIL,
    email_verified: true
  }).firestore();

  await assertSucceeds(setDoc(doc(ownerDb, "tenantLicenses", "new-trial-owner-uid"), {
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

test("verified store owner cannot exceed the Trial product limit", async () => {
  const ownerDb = env.authenticatedContext("over-limit-trial-owner-uid", {
    email: "trial-over-limit@example.com",
    email_verified: true
  }).firestore();
  await assertFails(setDoc(doc(ownerDb, "tenantLicenses", "over-limit-trial-owner-uid"), {
    storeId: "over-limit-trial-owner-uid",
    ownerEmail: "trial-over-limit@example.com",
    storeName: "Over Limit Trial",
    plan: "trial",
    status: "trial",
    monthlyFee: 0,
    maxProducts: 201,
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
  first.set(doc(db, "tenantEmails", LOCK_ID), {
    ownerEmail: OWNER_EMAIL,
    storeId: "shop_one",
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp()
  });
  first.set(doc(db, "tenantLicenses", "shop_one"), license("shop_one"));
  await assertSucceeds(first.commit());

  const second = writeBatch(db);
  second.set(doc(db, "tenantEmails", LOCK_ID), {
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
  batch.set(doc(db, "tenantEmails", LOCK_ID), {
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
  await assertFails(getDoc(doc(db, "tenantEmails", LOCK_ID)));
  await assertFails(setDoc(doc(db, "tenantEmails", LOCK_ID), {
    ownerEmail: OWNER_EMAIL,
    storeId: "shop_one",
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp()
  }));
});

test("email locks cannot be updated or deleted", async () => {
  const db = adminDb();
  const batch = writeBatch(db);
  batch.set(doc(db, "tenantEmails", LOCK_ID), {
    ownerEmail: OWNER_EMAIL,
    storeId: "shop_one",
    createdAt: serverTimestamp(),
      updatedAt: serverTimestamp()
  });
  batch.set(doc(db, "tenantLicenses", "shop_one"), license("shop_one"));
  await assertSucceeds(batch.commit());

  await assertFails(updateDoc(doc(db, "tenantEmails", LOCK_ID), {
    storeId: "shop_changed"
  }));
  await assertFails(deleteDoc(doc(db, "tenantEmails", LOCK_ID)));
});

test("concurrent approvals for the same normalized email cannot both commit", async () => {
  const db1 = adminDb();
  const db2 = adminDb();

  async function attempt(storeId) {
    const batch = writeBatch(storeId === "shop_a" ? db1 : db2);
    batch.set(doc(storeId === "shop_a" ? db1 : db2, "tenantEmails", LOCK_ID), {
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

  // Cashier checkout-style stock deductions remain allowed.
  const deduction = writeBatch(cashier);
  deduction.update(doc(cashier, "stores", POS_SHOP_ID, "products", POS_PRODUCT_ID), {
    stock: 0,
    version: 3,
    updatedAt: serverTimestamp()
  });
  deduction.update(doc(cashier, "stores", POS_SHOP_ID, "fifoLots", "pos_lot_001"), {
    qtyRemaining: 0,
    version: 3,
    updatedAt: serverTimestamp()
  });
  await assertSucceeds(deduction.commit());

  const product = (await getDoc(doc(admin, "stores", POS_SHOP_ID, "products", POS_PRODUCT_ID))).data();
  const lot = (await getDoc(doc(admin, "stores", POS_SHOP_ID, "fifoLots", "pos_lot_001"))).data();
  assert.equal(product.stock, 0);
  assert.equal(lot.qtyRemaining, 0);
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


test("Platform Admin can create immutable retired Store ID tombstones only for the matching ID", async () => {
  const db = adminDb();
  const storeId = "main_retired_rules_store";
  const tombstone = doc(db, "retiredTenantStoreIds", storeId);
  await assertSucceeds(setDoc(tombstone, {
    storeId,
    ownerEmail: OWNER_EMAIL,
    retiredAt: serverTimestamp()
  }));
  await assertFails(updateDoc(tombstone, { ownerEmail: "changed@example.com" }));
  await assertFails(deleteDoc(tombstone));
  await assertFails(setDoc(doc(db, "retiredTenantStoreIds", "main_bad_id_store"), {
    storeId: "different_store",
    ownerEmail: OWNER_EMAIL,
    retiredAt: serverTimestamp()
  }));
});

test("non-admin tenant cannot read, list, or create retired Store ID tombstones", async () => {
  const db = env.authenticatedContext("ordinary-tenant-user", {
    email: "tenant-user@example.com",
    email_verified: true
  }).firestore();
  await assertFails(getDoc(doc(db, "retiredTenantStoreIds", "private_retired_store")));
  await assertFails(getDocs(collection(db, "retiredTenantStoreIds")));
  await assertFails(setDoc(doc(db, "retiredTenantStoreIds", "forged_retired_store"), {
    storeId: "forged_retired_store",
    ownerEmail: OWNER_EMAIL,
    retiredAt: serverTimestamp()
  }));
});

test("tenant delete releases only its matching email lock and approved signup request while preserving business data", async () => {
  const db = adminDb();
  const storeId = "main_delete_test_store";
  const email = "owner@example.com";
  const emailKey = "owner_example_com";
  await env.withSecurityRulesDisabled(async (context) => {
    const seed = context.firestore();
    const now = Timestamp.now();
    await setDoc(doc(seed, "tenantLicenses", storeId), { ...license(storeId), ownerEmail: email, status: "deleted" });
    await setDoc(doc(seed, "tenantEmails", emailKey), {
      ownerEmail: email, storeId, createdAt: now, updatedAt: now
    });
    await setDoc(doc(seed, "signupRequests", emailKey), {
      storeName: "Synthetic Main Delete Test", ownerEmail: email, status: "approved",
      assignedPlan: "starter", assignedStoreId: storeId, createdAt: now, updatedAt: now
    });
    await setDoc(doc(seed, "stores", storeId), { ownerId: storeId, name: "Synthetic retained store" });
    await setDoc(doc(seed, "stores", storeId, "sales", "synthetic_sale_keep"), {
      ownerId: storeId, invoiceNo: "TEST-DELETE-KEEP", total: 100, createdAt: now
    });
  });
  await runTransaction(db, async (tx) => {
    const licenseRef = doc(db, "tenantLicenses", storeId);
    const lockRef = doc(db, "tenantEmails", emailKey);
    const requestRef = doc(db, "signupRequests", emailKey);
    const tombstoneRef = doc(db, "retiredTenantStoreIds", storeId);
    const [licenseSnap, lockSnap, requestSnap, tombstoneSnap] = await Promise.all([
      tx.get(licenseRef), tx.get(lockRef), tx.get(requestRef), tx.get(tombstoneRef)
    ]);
    assert.equal(licenseSnap.exists(), true);
    assert.equal(licenseSnap.data().status, "deleted");
    assert.equal(tombstoneSnap.exists(), false);
    assert.equal(lockSnap.data().storeId, storeId);
    assert.equal(requestSnap.data().status, "approved");
    tx.delete(licenseRef);
    tx.delete(lockRef);
    tx.delete(requestRef);
    tx.set(tombstoneRef, { storeId, ownerEmail: email, retiredAt: serverTimestamp() });
  });
  assert.equal((await getDoc(doc(db, "tenantLicenses", storeId))).exists(), false);
  assert.equal((await getDoc(doc(db, "tenantEmails", emailKey))).exists(), false);
  assert.equal((await getDoc(doc(db, "signupRequests", emailKey))).exists(), false);
  assert.equal((await getDoc(doc(db, "retiredTenantStoreIds", storeId))).exists(), true);
  await env.withSecurityRulesDisabled(async (context) => {
    const seed = context.firestore();
    assert.equal((await getDoc(doc(seed, "stores", storeId))).exists(), true);
    assert.equal((await getDoc(doc(seed, "stores", storeId, "sales", "synthetic_sale_keep"))).exists(), true);
  });
});

test("deleting an old tenant preserves an email lock mapped to a different Store ID", async () => {
  const db = adminDb();
  const oldStoreId = "main_old_store";
  const newStoreId = "main_new_store";
  const emailKey = "owner_example_com";
  await env.withSecurityRulesDisabled(async (context) => {
    const seed = context.firestore();
    await setDoc(doc(seed, "tenantLicenses", oldStoreId), license(oldStoreId));
    await setDoc(doc(seed, "tenantEmails", emailKey), {
      ownerEmail: OWNER_EMAIL, storeId: newStoreId,
      createdAt: Timestamp.now(), updatedAt: Timestamp.now()
    });
  });
  await runTransaction(db, async (tx) => {
    const licRef = doc(db, "tenantLicenses", oldStoreId);
    const lockRef = doc(db, "tenantEmails", emailKey);
    const [lic, lock] = await Promise.all([tx.get(licRef), tx.get(lockRef)]);
    assert.equal(lic.exists(), true);
    tx.delete(licRef);
    if (lock.exists() && lock.data().storeId === oldStoreId) tx.delete(lockRef);
  });
  assert.equal((await getDoc(doc(db, "tenantLicenses", oldStoreId))).exists(), false);
  const lock = await getDoc(doc(db, "tenantEmails", emailKey));
  assert.equal(lock.exists(), true);
  assert.equal(lock.data().storeId, newStoreId);
});
