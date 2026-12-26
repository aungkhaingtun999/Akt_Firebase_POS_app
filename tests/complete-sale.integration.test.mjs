import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { initializeApp } from 'firebase/app';
import {
  connectAuthEmulator,
  createUserWithEmailAndPassword,
  deleteUser,
  getAuth,
  applyActionCode,
  reload,
  sendEmailVerification,
  signOut,
} from 'firebase/auth';
import {
  connectFirestoreEmulator,
  initializeFirestore,
  memoryLocalCache,
} from 'firebase/firestore';
import { initializeApp as initializeAdminApp } from 'firebase-admin/app';
import { getFirestore as getAdminFirestore, Timestamp } from 'firebase-admin/firestore';

const PROJECT_ID = 'demo-akt-refund-isolated';
const DATABASE_ID = '(default)';
const firebaseConfig = {
  ...JSON.parse(fs.readFileSync('firebase-applet-config.json', 'utf8')),
  projectId: PROJECT_ID,
  firestoreDatabaseId: DATABASE_ID,
};
// Ensure the production service module uses this same isolated emulator-only config.
globalThis.__FIREBASE_EMULATOR_CONFIG__ = firebaseConfig;
const FIRESTORE_HOST = '127.0.0.1';
const FIRESTORE_PORT = 8080;
const AUTH_URL = 'http://127.0.0.1:9099';
const OWNER_EMAIL = 'complete-sale-emulator-owner@example.com';
const OWNER_PASSWORD = 'EmulatorOnly-Checkout-2026!';

let adminApp;
let adminDb;
let auth;
let db;
let runCompleteSale;
let runProcessRefund;
let runReconcileProductStock;

before(async () => {
  // Node 24 exposes navigator but does not provide browser connectivity state.
  // Mark this isolated emulator process online BEFORE importing SyncManager,
  // otherwise production completeSale() correctly selects its offline queue path.
  if (typeof globalThis.navigator !== 'undefined') {
    Object.defineProperty(globalThis.navigator, 'onLine', { configurable: true, value: true });
  } else {
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { onLine: true },
    });
  }

  // Initialize the same default Firebase app and named database used by production code.
  // Connect both SDK clients to emulators BEFORE importing erpService.ts, whose module setup
  // registers Firestore listeners and must never initialize a production network connection.
  const app = initializeApp(firebaseConfig);
  db = initializeFirestore(app, { localCache: memoryLocalCache() }, DATABASE_ID);
  auth = getAuth(app);
  connectFirestoreEmulator(db, FIRESTORE_HOST, FIRESTORE_PORT);
  connectAuthEmulator(auth, AUTH_URL, { disableWarnings: true });

  // Use Admin SDK only for fixture setup/readback in the exact named emulator DB.
  // RulesTestContext.firestore() takes Firestore settings, not a database ID.
  // Production completeSale() still runs through the authenticated client SDK and Rules.
  adminApp = initializeAdminApp({ projectId: PROJECT_ID }, `complete-sale-test-${process.pid}`);
  adminDb = getAdminFirestore(adminApp, DATABASE_ID);

  const serviceFirebase = await import('../src/lib/firebase.ts');
  assert.equal(serviceFirebase.db, db, 'Test must exercise the exact Firestore singleton used by production code.');
  assert.equal(serviceFirebase.auth, auth, 'Test must exercise the exact Auth singleton used by production code.');
  const { syncManager } = await import('../src/lib/syncManager.ts');
  assert.equal(syncManager.isEffectivelyOnline(), true, 'Integration tests must execute the online Firestore transaction path, not the offline queue.');
  const service = await import('../src/services/erpService.ts');
  runCompleteSale = service.completeSale;
  runProcessRefund = service.processRefund;
  runReconcileProductStock = service.reconcileProductStock;

  const credential = await createUserWithEmailAndPassword(auth, OWNER_EMAIL, OWNER_PASSWORD);
  // Exercise the Auth Emulator's real email-verification flow instead of trying to
  // elevate emailVerified through a client update (which the Auth Emulator ignores).
  await sendEmailVerification(credential.user);
  const oobResponse = await fetch(`${AUTH_URL}/emulator/v1/projects/${PROJECT_ID}/oobCodes`);
  const oobText = await oobResponse.text();
  assert.equal(oobResponse.ok, true, `Could not read local Auth Emulator verification codes: ${oobText}`);
  const oobPayload = JSON.parse(oobText);
  const verificationCode = oobPayload.oobCodes?.find(
    (entry) => entry.email === OWNER_EMAIL && entry.requestType === 'VERIFY_EMAIL',
  )?.oobCode;
  assert.ok(verificationCode, 'Auth Emulator must issue a VERIFY_EMAIL action code for the test owner.');
  await applyActionCode(auth, verificationCode);
  await reload(credential.user);
  await credential.user.getIdToken(true);
  assert.equal(auth.currentUser?.emailVerified, true, 'Emulator owner must have a verified email claim.');
});

after(async () => {
  if (auth?.currentUser) {
    await deleteUser(auth.currentUser).catch(() => undefined);
    await signOut(auth).catch(() => undefined);
  }
  if (adminApp) await adminApp.delete();
});

async function seedScenario(storeId, lotSeeds, options = {}) {
  const now = Timestamp.now();
  const totalStock = lotSeeds.reduce((sum, lot) => sum + lot.qtyRemaining, 0);
  const warehouse = {
    id: 'main_wh',
    ownerId: storeId,
    code: 'MAIN',
    name: 'Emulator Main Warehouse',
    isDefault: true,
  };
  const product = {
    id: 'tea_001',
    ownerId: storeId,
    sku: 'TEA-001',
    name: 'Emulator Test Tea',
    categoryId: 'cat_tea',
    unit: 'PCS',
    retailPrice: 100,
    wholesalePrice: 90,
    lastCost: 20,
    stock: totalStock,
    minStock: 0,
    isActive: true,
    version: options.productVersion ?? 1,
  };
  const customer = {
    id: 'customer_001',
    ownerId: storeId,
    name: 'Emulator Test Customer',
    tier: 'retail',
    balance: 0,
    totalSpent: 0,
    points: 0,
    version: 1,
  };
  const lots = lotSeeds.map((lot) => ({
    id: lot.id,
    ownerId: storeId,
    productId: product.id,
    warehouseId: warehouse.id,
    sourceType: 'purchase',
    sourceRef: `PO-${lot.id}`,
    unitCost: lot.unitCost,
    qtyInitial: lot.qtyInitial,
    qtyRemaining: lot.qtyRemaining,
    receivedAtMs: lot.receivedAtMs,
    ...(lot.expiryDate ? { expiryDate: lot.expiryDate } : {}),
    version: 1,
  }));

  const license = {
    storeId, ownerEmail: OWNER_EMAIL, storeName: `Emulator ${storeId}`,
    plan: 'starter', status: 'active', monthlyFee: 0, maxProducts: 1000,
    maxUsers: 5, expiresAtMs: Date.now() + 86400000, syncEnabled: true,
    createdAt: now, updatedAt: now,
  };
  await Promise.all([
    adminDb.doc(`tenantLicenses/${storeId}`).set(license),
    adminDb.doc(`stores/${storeId}`).set({
      ownerId: storeId, name: `Emulator ${storeId}`, currency: 'MMK',
      taxRate: 0, lowStockThreshold: 0, sampleSeeded: false,
      createdAt: now, updatedAt: now,
    }),
    adminDb.doc(`stores/${storeId}/warehouses/${warehouse.id}`).set({...warehouse, createdAt: now, updatedAt: now}),
    adminDb.doc(`stores/${storeId}/products/${product.id}`).set({...product, createdAt: now, updatedAt: now}),
    adminDb.doc(`stores/${storeId}/customers/${customer.id}`).set({...customer, createdAt: now, updatedAt: now}),
    ...lots.map((lot) => adminDb.doc(`stores/${storeId}/fifoLots/${lot.id}`).set({...lot, createdAt: now, updatedAt: now})),
  ]);

  return { storeId, warehouse, product, customer, lots };
}

function checkoutParams(scenario, options) {
  return {
    storeId: scenario.storeId,
    warehouse: scenario.warehouse,
    customer: scenario.customer,
    pricingTier: 'retail',
    cart: [{ product: scenario.product, qty: options.qty, unitPrice: 100, discount: 0 }],
    fifoLots: scenario.lots,
    stockMethod: options.stockMethod ?? 'FIFO',
    orderDiscount: 0,
    taxRate: 0,
    paymentMethod: options.paymentMethod ?? 'cash',
    ...(options.splitPayments ? { splitPayments: options.splitPayments } : {}),
    cashReceived: options.cashReceived ?? options.qty * 100,
    idempotencyKey: options.idempotencyKey,
  };
}

async function readState(storeId) {
  const root = `stores/${storeId}`;
  const [productSnap, customerSnap, lotSnaps, sales, movements, audits, refunds] = await Promise.all([
    adminDb.doc(`${root}/products/tea_001`).get(),
    adminDb.doc(`${root}/customers/customer_001`).get(),
    adminDb.collection(`${root}/fifoLots`).get(),
    adminDb.collection(`${root}/sales`).get(),
    adminDb.collection(`${root}/inventoryMovements`).get(),
    adminDb.collection(`${root}/auditLogs`).get(),
    adminDb.collection(`${root}/refunds`).get(),
  ]);
  return {
    product: productSnap.data(), customer: customerSnap.data(),
    lots: lotSnaps.docs.map((snapshot) => ({ id: snapshot.id, ...snapshot.data() })),
    sales: sales.docs.map((snapshot) => ({ id: snapshot.id, ...snapshot.data() })),
    movements: movements.docs.map((snapshot) => snapshot.data()),
    audits: audits.docs.map((snapshot) => snapshot.data()),
    refunds: refunds.docs.map((snapshot) => ({ id: snapshot.id, ...snapshot.data() })),
  };
}

test('production completeSale() commits one FIFO sale with matching payment, stock, COGS, customer, movement and audit', async () => {
  const now = Date.now();
  const scenario = await seedScenario('cs_fifo_happy', [
    { id: 'lot_old', unitCost: 10, qtyInitial: 2, qtyRemaining: 2, receivedAtMs: now - 2000 },
    { id: 'lot_new', unitCost: 20, qtyInitial: 3, qtyRemaining: 3, receivedAtMs: now - 1000 },
  ]);

  const sale = await runCompleteSale(checkoutParams(scenario, {
    idempotencyKey: 'cs_fifo_happy_key',
    qty: 3,
  }));
  const state = await readState(scenario.storeId);

  assert.equal(state.sales.length, 1);
  assert.equal(sale.id, state.sales[0].id);
  assert.equal(state.product?.stock, 2);
  assert.equal(state.lots.find((lot) => lot.id === 'lot_old')?.qtyRemaining, 0);
  assert.equal(state.lots.find((lot) => lot.id === 'lot_new')?.qtyRemaining, 2);
  assert.equal(state.sales[0].total, 300);
  assert.equal(state.sales[0].cashReceived, 300);
  assert.equal(state.sales[0].changeGiven, 0);
  assert.equal(state.sales[0].totalCogs, 40);
  assert.equal(state.sales[0].items[0].lineCogs, 40);
  assert.equal(state.customer?.balance, 0);
  assert.equal(state.customer?.totalSpent, 300);
  assert.equal(state.movements.length, 1);
  assert.equal(state.movements[0].qtyChange, -3);
  assert.equal(state.movements[0].unitCost, 13.33);
  assert.equal(state.audits.length, 1);
  assert.equal(state.audits[0].action, 'SALE');
});

test('production completeSale() duplicate submission with the same idempotency key reuses the original sale without extra writes', async () => {
  const now = Date.now();
  const scenario = await seedScenario('cs_duplicate', [
    { id: 'lot_only', unitCost: 25, qtyInitial: 3, qtyRemaining: 3, receivedAtMs: now - 1000 },
  ]);
  const params = checkoutParams(scenario, { idempotencyKey: 'cs_duplicate_key', qty: 2 });

  const first = await runCompleteSale(params);
  const second = await runCompleteSale(params);
  const state = await readState(scenario.storeId);

  assert.equal(first.id, second.id);
  assert.equal(state.sales.length, 1);
  assert.equal(state.product?.stock, 1);
  assert.equal(state.lots[0].qtyRemaining, 1);
  assert.equal(state.customer?.totalSpent, 200);
  assert.equal(state.movements.length, 1);
  assert.equal(state.audits.length, 1);
});

test('production completeSale() concurrent checkouts cannot oversell or double-write ledgers', async () => {
  const now = Date.now();
  const scenario = await seedScenario('cs_concurrent', [
    { id: 'lot_only', unitCost: 30, qtyInitial: 2, qtyRemaining: 2, receivedAtMs: now - 1000 },
  ]);
  const outcomes = await Promise.allSettled([
    runCompleteSale(checkoutParams(scenario, { idempotencyKey: 'cs_concurrent_a', qty: 2 })),
    runCompleteSale(checkoutParams(scenario, { idempotencyKey: 'cs_concurrent_b', qty: 2 })),
  ]);
  const succeeded = outcomes.filter((outcome) => outcome.status === 'fulfilled');
  const failed = outcomes.filter((outcome) => outcome.status === 'rejected');
  assert.equal(succeeded.length, 1, JSON.stringify(outcomes));
  assert.equal(failed.length, 1, 'The competing checkout must fail after the committed stock reaches zero.');

  const state = await readState(scenario.storeId);
  assert.equal(state.sales.length, 1);
  assert.equal(state.product?.stock, 0);
  assert.equal(state.lots[0].qtyRemaining, 0);
  assert.equal(state.customer?.totalSpent, 200);
  assert.equal(state.movements.length, 1);
  assert.equal(state.audits.length, 1);
});

test('production completeSale() denied product update leaves the entire transaction write set unchanged', async () => {
  const now = Date.now();
  const scenario = await seedScenario(
    'cs_atomic_failure',
    [{ id: 'lot_only', unitCost: 15, qtyInitial: 2, qtyRemaining: 2, receivedAtMs: now - 1000 }],
    { productVersion: 'invalid-version' },
  );
  const before = await readState(scenario.storeId);

  await assert.rejects(
    runCompleteSale(checkoutParams(scenario, { idempotencyKey: 'cs_atomic_failure_key', qty: 1 })),
    /permission[-_]denied|firestore error|completesale/i,
  );

  const afterState = await readState(scenario.storeId);
  assert.equal(afterState.sales.length, 0);
  assert.equal(afterState.product?.stock, before.product?.stock);
  assert.equal(afterState.lots[0].qtyRemaining, before.lots[0].qtyRemaining);
  assert.equal(afterState.customer?.balance, before.customer?.balance);
  assert.equal(afterState.customer?.totalSpent, before.customer?.totalSpent);
  assert.equal(afterState.movements.length, 0);
  assert.equal(afterState.audits.length, 0);
});

test('production completeSale() allocates mixed split tender and adds only the credit portion to customer balance', async () => {
  const now = Date.now();
  const scenario = await seedScenario('cs_split_credit', [
    { id: 'lot_only', unitCost: 20, qtyInitial: 3, qtyRemaining: 3, receivedAtMs: now - 1000 },
  ]);
  const sale = await runCompleteSale(checkoutParams(scenario, {
    idempotencyKey: 'cs_split_credit_key',
    qty: 2,
    paymentMethod: 'split',
    splitPayments: [
      { method: 'cash', amount: 80 },
      { method: 'kbzpay', amount: 70, ref: 'KBZ-TEST-001' },
      { method: 'credit', amount: 50 },
    ],
  }));
  const state = await readState(scenario.storeId);

  assert.equal(sale.total, 200);
  assert.equal(state.sales.length, 1);
  assert.equal(state.sales[0].paymentMethod, 'split');
  assert.deepEqual(state.sales[0].splitPayments, [
    { method: 'cash', amount: 80 },
    { method: 'kbzpay', amount: 70, ref: 'KBZ-TEST-001' },
    { method: 'credit', amount: 50 },
  ]);
  assert.equal(state.sales[0].cashReceived, 200);
  assert.equal(state.sales[0].changeGiven, 0);
  assert.equal(state.customer.balance, 50);
  assert.equal(state.customer.totalSpent, 200);
  assert.equal(state.product.stock, 1);
  assert.equal(state.lots[0].qtyRemaining, 1);
  assert.equal(state.movements.length, 1);
  assert.equal(state.audits.length, 1);
});

test('production completeSale() posts a full-credit sale to customer balance without reducing tendered cash', async () => {
  const now = Date.now();
  const scenario = await seedScenario('cs_full_credit', [
    { id: 'lot_only', unitCost: 20, qtyInitial: 3, qtyRemaining: 3, receivedAtMs: now - 1000 },
  ]);
  const sale = await runCompleteSale(checkoutParams(scenario, {
    idempotencyKey: 'cs_full_credit_key',
    qty: 2,
    paymentMethod: 'credit',
  }));
  const state = await readState(scenario.storeId);

  assert.equal(sale.total, 200);
  assert.equal(state.sales.length, 1);
  assert.equal(state.sales[0].paymentMethod, 'credit');
  assert.equal(state.sales[0].splitPayments, undefined);
  assert.equal(state.customer.balance, 200);
  assert.equal(state.customer.totalSpent, 200);
  assert.equal(state.product.stock, 1);
  assert.equal(state.lots[0].qtyRemaining, 1);
  assert.equal(state.movements.length, 1);
  assert.equal(state.audits.length, 1);
});

test('production completeSale() calculates change correctly for an over-tendered split payment', async () => {
  const now = Date.now();
  const scenario = await seedScenario('cs_split_change', [
    { id: 'lot_only', unitCost: 20, qtyInitial: 3, qtyRemaining: 3, receivedAtMs: now - 1000 },
  ]);
  await runCompleteSale(checkoutParams(scenario, {
    idempotencyKey: 'cs_split_change_key',
    qty: 2,
    paymentMethod: 'split',
    splitPayments: [
      { method: 'cash', amount: 120 },
      { method: 'kbzpay', amount: 100, ref: 'KBZ-TEST-CHANGE' },
    ],
  }));
  const state = await readState(scenario.storeId);

  assert.equal(state.sales.length, 1);
  assert.equal(state.sales[0].total, 200);
  assert.equal(state.sales[0].cashReceived, 220);
  assert.equal(state.sales[0].changeGiven, 20);
  assert.equal(state.customer.balance, 0);
  assert.equal(state.customer.totalSpent, 200);
  assert.equal(state.product.stock, 1);
  assert.equal(state.movements.length, 1);
  assert.equal(state.audits.length, 1);
});

test('production completeSale() rejects underpaid or excessive non-cash split tender without writing any sale data', async () => {
  const now = Date.now();
  const scenario = await seedScenario('cs_invalid_split', [
    { id: 'lot_only', unitCost: 20, qtyInitial: 3, qtyRemaining: 3, receivedAtMs: now - 1000 },
  ]);

  await assert.rejects(
    runCompleteSale(checkoutParams(scenario, {
      idempotencyKey: 'cs_underpaid_split_key',
      qty: 2,
      paymentMethod: 'split',
      splitPayments: [
        { method: 'cash', amount: 80 },
        { method: 'kbzpay', amount: 70 },
      ],
    })),
    /less than grand total/i,
  );

  await assert.rejects(
    runCompleteSale(checkoutParams(scenario, {
      idempotencyKey: 'cs_excess_noncash_split_key',
      qty: 2,
      paymentMethod: 'split',
      splitPayments: [
        { method: 'kbzpay', amount: 150 },
        { method: 'credit', amount: 100 },
      ],
    })),
    /non-cash split amounts cannot exceed/i,
  );

  const state = await readState(scenario.storeId);
  assert.equal(state.sales.length, 0);
  assert.equal(state.product.stock, 3);
  assert.equal(state.lots[0].qtyRemaining, 3);
  assert.equal(state.customer.balance, 0);
  assert.equal(state.customer.totalSpent, 0);
  assert.equal(state.movements.length, 0);
  assert.equal(state.audits.length, 0);
});

test('production completeSale() uses FEFO expiry ordering for the actual transaction allocation', async () => {
  const now = Date.now();
  const scenario = await seedScenario('cs_fefo', [
    {
      id: 'lot_expiring_first',
      unitCost: 12,
      qtyInitial: 2,
      qtyRemaining: 2,
      receivedAtMs: now - 1000,
      expiryDate: '2027-01-15',
    },
    {
      id: 'lot_expiring_later',
      unitCost: 22,
      qtyInitial: 2,
      qtyRemaining: 2,
      receivedAtMs: now - 2000,
      expiryDate: '2027-06-15',
    },
  ]);

  const sale = await runCompleteSale(checkoutParams(scenario, {
    idempotencyKey: 'cs_fefo_key',
    qty: 2,
    stockMethod: 'FEFO',
  }));
  const state = await readState(scenario.storeId);

  assert.equal(sale.totalCogs, 24);
  assert.equal(state.lots.find((lot) => lot.id === 'lot_expiring_first')?.qtyRemaining, 0);
  assert.equal(state.lots.find((lot) => lot.id === 'lot_expiring_later')?.qtyRemaining, 2);
  assert.equal(state.product?.stock, 2);
  assert.equal(state.sales.length, 1);
  assert.equal(state.movements.length, 1);
  assert.equal(state.audits.length, 1);
});


test('processRefund() is atomic and idempotent: duplicate full refund cannot restock twice', async () => {
  const now = Date.now();
  const scenario = await seedScenario('rf_full_duplicate', [
    { id: 'lot_only', unitCost: 20, qtyInitial: 2, qtyRemaining: 2, receivedAtMs: now - 1000 },
  ]);
  const sale = await runCompleteSale(checkoutParams(scenario, {
    idempotencyKey: 'rf_full_duplicate_sale',
    qty: 2,
  }));
  const params = {
    storeId: scenario.storeId,
    sale,
    products: [scenario.product],
    refundItems: [{
      productId: scenario.product.id,
      name: scenario.product.name,
      qty: 2,
      unitPrice: 100,
      amount: 200,
    }],
    restock: true,
    reason: 'Emulator full refund duplicate test',
    idempotencyKey: 'rf_full_duplicate_key',
  };

  const first = await runProcessRefund(params);
  const second = await runProcessRefund(params);
  assert.equal(first.alreadyProcessed, false);
  assert.equal(second.alreadyProcessed, true);
  assert.equal(first.refundId, second.refundId);

  await assert.rejects(
    runProcessRefund({
      ...params,
      refundItems: [{
        productId: scenario.product.id,
        name: scenario.product.name,
        qty: 1,
        unitPrice: 100,
        amount: 100,
      }],
    }),
    /idempotency key was already used for a different refund request/i,
  );

  await assert.rejects(
    runProcessRefund({ ...params, idempotencyKey: 'rf_full_duplicate_new_key' }),
    /already been refunded|fully refunded|no remaining refundable/i,
  );

  const state = await readState(scenario.storeId);
  assert.equal(state.sales.length, 1);
  assert.equal(state.sales[0].status, 'refunded');
  assert.equal(state.sales[0].refundedAmount, 200);
  assert.equal(state.product.stock, 2);
  assert.equal(state.refunds.length, 1);
  assert.equal(state.movements.length, 2);
  assert.equal(state.movements.reduce((sum, movement) => sum + movement.qtyChange, 0), 0);
  assert.equal(state.audits.filter((entry) => entry.action === 'REFUND').length, 1);
});

test('processRefund() supports partial then remaining full refund and blocks over-refund', async () => {
  const now = Date.now();
  const scenario = await seedScenario('rf_partial_then_full', [
    { id: 'lot_only', unitCost: 20, qtyInitial: 2, qtyRemaining: 2, receivedAtMs: now - 1000 },
  ]);
  const sale = await runCompleteSale(checkoutParams(scenario, {
    idempotencyKey: 'rf_partial_then_full_sale',
    qty: 2,
  }));
  const base = {
    storeId: scenario.storeId,
    sale,
    products: [scenario.product],
    restock: true,
    reason: 'Emulator partial refund test',
  };
  const partial = await runProcessRefund({
    ...base,
    idempotencyKey: 'rf_partial_key',
    refundItems: [{
      productId: scenario.product.id,
      name: scenario.product.name,
      qty: 1,
      unitPrice: 100,
      amount: 100,
    }],
  });
  assert.equal(partial.newStatus, 'partial_refund');
  assert.equal(partial.newRefundedAmount, 100);

  const final = await runProcessRefund({
    ...base,
    idempotencyKey: 'rf_remaining_key',
    refundItems: [{
      productId: scenario.product.id,
      name: scenario.product.name,
      qty: 1,
      unitPrice: 100,
      amount: 100,
    }],
  });
  assert.equal(final.newStatus, 'refunded');
  assert.equal(final.newRefundedAmount, 200);

  await assert.rejects(
    runProcessRefund({
      ...base,
      idempotencyKey: 'rf_over_refund_key',
      refundItems: [{
        productId: scenario.product.id,
        name: scenario.product.name,
        qty: 1,
        unitPrice: 100,
        amount: 100,
      }],
    }),
    /already been refunded|fully refunded|no remaining refundable/i,
  );

  const state = await readState(scenario.storeId);
  assert.equal(state.sales[0].status, 'refunded');
  assert.equal(state.sales[0].refundedAmount, 200);
  assert.equal(state.product.stock, 2);
  assert.equal(state.refunds.length, 2);
  assert.equal(state.movements.length, 3);
  assert.equal(state.movements.reduce((sum, movement) => sum + movement.qtyChange, 0), 0);
  assert.equal(state.audits.filter((entry) => entry.action === 'REFUND').length, 2);
});

test('processRefund() concurrent duplicate requests commit only one refund and one restock', async () => {
  const now = Date.now();
  const scenario = await seedScenario('rf_concurrent_duplicate', [
    { id: 'lot_only', unitCost: 20, qtyInitial: 1, qtyRemaining: 1, receivedAtMs: now - 1000 },
  ]);
  const sale = await runCompleteSale(checkoutParams(scenario, {
    idempotencyKey: 'rf_concurrent_duplicate_sale',
    qty: 1,
  }));
  const refundItems = [{
    productId: scenario.product.id,
    name: scenario.product.name,
    qty: 1,
    unitPrice: 100,
    amount: 100,
  }];
  const outcomes = await Promise.allSettled([
    runProcessRefund({
      storeId: scenario.storeId, sale, products: [scenario.product],
      refundItems, restock: true, reason: 'Concurrent refund A',
      idempotencyKey: 'rf_concurrent_a',
    }),
    runProcessRefund({
      storeId: scenario.storeId, sale, products: [scenario.product],
      refundItems, restock: true, reason: 'Concurrent refund B',
      idempotencyKey: 'rf_concurrent_b',
    }),
  ]);
  assert.equal(outcomes.filter((outcome) => outcome.status === 'fulfilled').length, 1, JSON.stringify(outcomes));
  assert.equal(outcomes.filter((outcome) => outcome.status === 'rejected').length, 1, JSON.stringify(outcomes));

  const state = await readState(scenario.storeId);
  assert.equal(state.sales[0].status, 'refunded');
  assert.equal(state.sales[0].refundedAmount, 100);
  assert.equal(state.product.stock, 1);
  assert.equal(state.refunds.length, 1);
  assert.equal(state.movements.length, 2);
  assert.equal(state.movements.reduce((sum, movement) => sum + movement.qtyChange, 0), 0);
  assert.equal(state.audits.filter((entry) => entry.action === 'REFUND').length, 1);
});


test('reconciliation racing with refund cannot overwrite refund stock, FIFO lots, or movement ledger', async () => {
  const now = Date.now();
  const scenario = await seedScenario('rf_reconcile_race', [
    { id: 'lot_only', unitCost: 20, qtyInitial: 2, qtyRemaining: 2, receivedAtMs: now - 1000 },
  ]);
  // Model the opening-stock receipt so the immutable movement ledger net equals live stock.
  await adminDb.doc(`stores/${scenario.storeId}/inventoryMovements/opening_stock`).set({
    ownerId: scenario.storeId,
    productId: scenario.product.id,
    productName: scenario.product.name,
    warehouseId: scenario.warehouse.id,
    type: 'purchase',
    qtyChange: 2,
    unitCost: 20,
    refNo: 'OPENING-STOCK-TEST',
    createdAt: Timestamp.now(),
  });
  const sale = await runCompleteSale(checkoutParams(scenario, {
    idempotencyKey: 'rf_reconcile_race_sale',
    qty: 2,
  }));
  const refundParams = {
    storeId: scenario.storeId,
    sale,
    products: [scenario.product],
    refundItems: [{
      productId: scenario.product.id,
      name: scenario.product.name,
      qty: 2,
      unitPrice: 100,
      amount: 200,
    }],
    restock: true,
    reason: 'Refund and reconciliation race integration test',
    idempotencyKey: 'rf_reconcile_race_refund',
  };
  const reconcileParams = {
    storeId: scenario.storeId,
    product: scenario.product,
    fifoLots: scenario.lots,
    target: 'match_product',
    reason: 'Concurrent refund reconciliation test',
    idempotencyKey: 'rf_reconcile_race_reconcile',
    defaultWarehouseId: scenario.warehouse.id,
  };

  const [refundOutcome, reconcileOutcome] = await Promise.allSettled([
    runProcessRefund(refundParams),
    runReconcileProductStock(reconcileParams),
  ]);
  assert.equal(refundOutcome.status, 'fulfilled', JSON.stringify(refundOutcome));
  if (reconcileOutcome.status === 'rejected') {
    assert.match(
      String(reconcileOutcome.reason?.message ?? reconcileOutcome.reason),
      /Inventory changed while reconciliation was preparing|retry/i,
    );
  }

  const state = await readState(scenario.storeId);
  const lotTotal = state.lots.reduce((sum, lot) => sum + Number(lot.qtyRemaining || 0), 0);
  const ledgerNet = state.movements.reduce((sum, movement) => sum + Number(movement.qtyChange || 0), 0);
  assert.equal(state.sales[0].status, 'refunded');
  assert.equal(state.sales[0].refundedAmount, 200);
  assert.equal(state.product.stock, 2);
  assert.equal(lotTotal, 2);
  assert.equal(ledgerNet, 2);
  assert.equal(state.refunds.length, 1);
  assert.equal(state.audits.filter((entry) => entry.action === 'REFUND').length, 1);
});
