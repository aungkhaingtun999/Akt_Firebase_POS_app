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

test("Platform Admin can create a valid tenant email lock using the canonical collection", async () => {
  const db = adminDb();
  await assertSucceeds(setDoc(doc(db, "tenantEmails", "owner_example_com"), {
    ownerEmail: OWNER_EMAIL,
    storeId: "shop_one",
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp()
  }));
});

test("verified owner can create only their own canonical tenant email lock", async () => {
  const uid = "new-trial-owner-uid";
  const ownerDb = env.authenticatedContext(uid, {
    email: OWNER_EMAIL,
    email_verified: true
  }).firestore();

  await assertSucceeds(setDoc(doc(ownerDb, "tenantEmails", "owner_example_com"), {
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

test("Platform Admin can create a valid tenant license without optional lock metadata", async () => {
  const db = adminDb();
  await assertSucceeds(setDoc(doc(db, "tenantLicenses", "shop_one"), license("shop_one")));
});

test("Platform Admin can atomically create a tenant license with its canonical email lock", async () => {
  const db = adminDb();
  const batch = writeBatch(db);
  batch.set(doc(db, "tenantLicenses", "shop_with_email_lock"), {
    ...license("shop_with_email_lock"),
    ownerEmailLockId: "owner_example_com"
  });
  batch.set(doc(db, "tenantEmails", "owner_example_com"), {
    ownerEmail: OWNER_EMAIL,
    storeId: "shop_with_email_lock",
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp()
  });

  await assertSucceeds(batch.commit());
});

test("Platform Admin can approve the Staging 14-day tenant trial with Cloud Sync", async () => {
  const db = adminDb();
  const storeId = "store_lzb8ny_yqg0i2";
  const ownerEmail = "aungkhaingtun.agdb@gmail.com";
  const ownerEmailLockId = ownerEmail.replace(/[^a-z0-9]/g, "_");
  const batch = writeBatch(db);

  batch.set(doc(db, "tenantLicenses", storeId), {
    storeId,
    ownerEmail,
    storeName: "Staging Verification Tenant",
    plan: "trial",
    status: "trial",
    monthlyFee: 0,
    maxProducts: 200,
    maxUsers: 3,
    expiresAtMs: Date.now() + 14 * 86400000,
    syncEnabled: true,
    contactPhone: "",
    note: "",
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp()
  });
  batch.set(doc(db, "tenantEmails", ownerEmailLockId), {
    storeId,
    ownerEmail,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp()
  });

  await assertSucceeds(batch.commit());
});

test("Platform Admin atomically creates a tenant license, email lock, and approves its signup request", async () => {
  const requestId = "new_owner_example_com";
  const storeId = "shop_atomic_approval";
  const ownerEmail = "new.owner@example.com";
  const lockId = ownerEmail.replace(/[^a-z0-9]/g, "_");
  const createdAt = Timestamp.now();
  await env.withSecurityRulesDisabled(async (context) => {
    await setDoc(doc(context.firestore(), "signupRequests", requestId), {
      storeName: "Atomic Approval Shop",
      ownerEmail,
      status: "pending",
      createdAt,
      updatedAt: createdAt
    });
  });

  const db = adminDb();
  const batch = writeBatch(db);
  batch.set(doc(db, "tenantLicenses", storeId), {
    ...license(storeId),
    ownerEmail,
    status: "trial",
    plan: "trial",
    monthlyFee: 0,
    maxProducts: 200,
    maxUsers: 3,
    syncEnabled: true
  });
  batch.set(doc(db, "tenantEmails", lockId), {
    storeId,
    ownerEmail,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp()
  });
  batch.update(doc(db, "signupRequests", requestId), {
    status: "approved",
    assignedPlan: "trial",
    assignedStoreId: storeId,
    note: "Approved for trial",
    updatedAt: serverTimestamp()
  });

  await assertSucceeds(batch.commit());
});

test("failed signup approval leaves no tenant license or email lock behind", async () => {
  const db = adminDb();
  const storeId = "shop_missing_signup_request";
  const ownerEmail = "missing.request@example.com";
  const lockId = ownerEmail.replace(/[^a-z0-9]/g, "_");
  const batch = writeBatch(db);
  batch.set(doc(db, "tenantLicenses", storeId), {
    ...license(storeId),
    ownerEmail
  });
  batch.set(doc(db, "tenantEmails", lockId), {
    storeId,
    ownerEmail,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp()
  });
  batch.update(doc(db, "signupRequests", "missing_request"), {
    status: "approved",
    assignedPlan: "starter",
    assignedStoreId: storeId,
    updatedAt: serverTimestamp()
  });

  await assertFails(batch.commit());
  assert.equal((await assertSucceeds(getDoc(doc(db, "tenantLicenses", storeId)))).exists(), false);
  assert.equal((await assertSucceeds(getDoc(doc(db, "tenantEmails", lockId)))).exists(), false);
});

test("Platform Admin cannot attach a tenant license to a mismatched email lock", async () => {
  const db = adminDb();
  await assertFails(setDoc(doc(db, "tenantLicenses", "shop_bad_email_lock"), {
    ...license("shop_bad_email_lock"),
    ownerEmailLockId: "someone_else_example_com"
  }));
});

test("verified store owner can create a Trial license only within configured trial limits", async () => {
  const ownerUid = "new-trial-owner-uid";
  const ownerDb = env.authenticatedContext(ownerUid, {
    email: OWNER_EMAIL,
    email_verified: true
  }).firestore();

  await assertSucceeds(setDoc(doc(ownerDb, "tenantLicenses", ownerUid), {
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

test("verified Trial owner can read existing store while Trial is valid", async () => {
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

function posOwnerDb() {
  return env.authenticatedContext("pos-owner-uid", {
    email: POS_OWNER_EMAIL,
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
