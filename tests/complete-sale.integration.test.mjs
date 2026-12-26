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

const firebaseConfig = JSON.parse(fs.readFileSync('firebase-applet-config.json', 'utf8'));
const PROJECT_ID = 'gen-lang-client-0297552690';
const DATABASE_ID = 'ai-studio-a80fad14-e038-4f41-b918-37b345cf62aa';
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
    retailPrice: options.retailPrice ?? 100,
    wholesalePrice: options.wholesalePrice ?? 90,
    lastCost: options.lastCost ?? 20,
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
      ownerId: storeId, name: `Emulator ${storeId}`, currency: options.currency ?? 'MMK',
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
    currency: options.currency,
    cart: [{ product: scenario.product, qty: options.qty, unitPrice: options.unitPrice ?? 100, discount: options.lineDiscount ?? 0 }],
    fifoLots: scenario.lots,
    stockMethod: options.stockMethod ?? 'FIFO',
    orderDiscount: options.orderDiscount ?? 0,
    taxRate: options.taxRate ?? 0,
    ...(options.orderDiscountType ? { orderDiscountType: options.orderDiscountType } : {}),
    ...(options.orderDiscountValue !== undefined ? { orderDiscountValue: options.orderDiscountValue } : {}),
    ...(options.discountReason ? { discountReason: options.discountReason } : {}),
    ...(options.taxMode ? { taxMode: options.taxMode } : {}),
    ...(options.taxLabel ? { taxLabel: options.taxLabel } : {}),
    ...(options.taxExempt !== undefined ? { taxExempt: options.taxExempt } : {}),
    ...(options.taxExemptReason ? { taxExemptReason: options.taxExemptReason } : {}),
    ...(options.cashierName ? { cashierName: options.cashierName } : {}),
    ...(options.cashierEmail ? { cashierEmail: options.cashierEmail } : {}),
    paymentMethod: options.paymentMethod ?? 'cash',
    ...(options.splitPayments ? { splitPayments: options.splitPayments } : {}),
    cashReceived: options.cashReceived ?? options.qty * (options.unitPrice ?? 100),
    ...(options.invoiceNo ? { invoiceNo: options.invoiceNo } : {}),
    idempotencyKey: options.idempotencyKey,
  };
}

async function readState(storeId) {
  const root = `stores/${storeId}`;
  const [productSnap, customerSnap, lotSnaps, sales, movements, audits] = await Promise.all([
    adminDb.doc(`${root}/products/tea_001`).get(),
    adminDb.doc(`${root}/customers/customer_001`).get(),
    adminDb.collection(`${root}/fifoLots`).get(),
    adminDb.collection(`${root}/sales`).get(),
    adminDb.collection(`${root}/inventoryMovements`).get(),
    adminDb.collection(`${root}/auditLogs`).get(),
  ]);
  return {
    product: productSnap.data(), customer: customerSnap.data(),
    lots: lotSnaps.docs.map((snapshot) => ({ id: snapshot.id, ...snapshot.data() })),
    sales: sales.docs.map((snapshot) => ({ id: snapshot.id, ...snapshot.data() })),
    movements: movements.docs.map((snapshot) => snapshot.data()),
    audits: audits.docs.map((snapshot) => snapshot.data()),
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

test('production completeSale() persists percentage discount, exclusive tax and cashier compliance metadata', async () => {
  const now = Date.now();
  const scenario = await seedScenario('cs_tax_discount_exclusive', [
    { id: 'lot_only', unitCost: 20, qtyInitial: 3, qtyRemaining: 3, receivedAtMs: now - 1000 },
  ]);
  const sale = await runCompleteSale(checkoutParams(scenario, {
    idempotencyKey: 'cs_tax_discount_exclusive_key',
    qty: 2,
    orderDiscountType: 'percent',
    orderDiscountValue: 10,
    discountReason: 'Promotion',
    taxRate: 5,
    taxMode: 'exclusive',
    taxLabel: 'VAT',
    cashierName: 'Emulator Cashier',
    cashierEmail: 'cashier@example.com',
    cashReceived: 189,
  }));
  const state = await readState(scenario.storeId);
  assert.equal(sale.subtotal, 200);
  assert.equal(sale.discountAmount, 20);
  assert.equal(sale.discountType, 'percent');
  assert.equal(sale.discountValue, 10);
  assert.equal(sale.taxRate, 5);
  assert.equal(sale.taxMode, 'exclusive');
  assert.equal(sale.taxLabel, 'VAT');
  assert.equal(sale.taxableAmount, 180);
  assert.equal(sale.taxAmount, 9);
  assert.equal(sale.total, 189);
  assert.equal(state.sales[0].cashierName, 'Emulator Cashier');
  assert.equal(state.sales[0].cashierEmail, 'cashier@example.com');
  assert.ok(state.audits.some((entry) => entry.action === 'DISCOUNT_COMPLIANCE'));
});

test('production completeSale() extracts inclusive tax after a fixed order discount', async () => {
  const now = Date.now();
  const scenario = await seedScenario('cs_tax_inclusive', [
    { id: 'lot_only', unitCost: 20, qtyInitial: 3, qtyRemaining: 3, receivedAtMs: now - 1000 },
  ]);
  const sale = await runCompleteSale(checkoutParams(scenario, {
    idempotencyKey: 'cs_tax_inclusive_key',
    qty: 2,
    orderDiscountType: 'amount',
    orderDiscountValue: 10,
    taxRate: 5,
    taxMode: 'inclusive',
    taxLabel: 'VAT',
    cashReceived: 190,
  }));
  assert.equal(sale.subtotal, 200);
  assert.equal(sale.discountAmount, 10);
  assert.equal(sale.taxableAmount, 181);
  assert.equal(sale.taxAmount, 9);
  assert.equal(sale.total, 190);
});

test('production completeSale() records a tax-exempt reason and compliance audit', async () => {
  const now = Date.now();
  const scenario = await seedScenario('cs_tax_exempt', [
    { id: 'lot_only', unitCost: 20, qtyInitial: 2, qtyRemaining: 2, receivedAtMs: now - 1000 },
  ]);
  const sale = await runCompleteSale(checkoutParams(scenario, {
    idempotencyKey: 'cs_tax_exempt_key',
    qty: 1,
    taxRate: 5,
    taxMode: 'exclusive',
    taxLabel: 'VAT',
    taxExempt: true,
    taxExemptReason: 'Exempt transaction',
    cashReceived: 100,
  }));
  const state = await readState(scenario.storeId);
  assert.equal(sale.taxExempt, true);
  assert.equal(sale.taxExemptReason, 'Exempt transaction');
  assert.equal(sale.taxableAmount, 0);
  assert.equal(sale.taxAmount, 0);
  assert.equal(sale.total, 100);
  assert.ok(state.audits.some((entry) => entry.action === 'TAX_EXEMPTION'));
});

test('production completeSale() preserves a terminal-generated invoice number', async () => {
  const now = Date.now();
  const scenario = await seedScenario('cs_invoice_stable', [
    { id: 'lot_only', unitCost: 20, qtyInitial: 2, qtyRemaining: 2, receivedAtMs: now - 1000 },
  ]);
  const sale = await runCompleteSale(checkoutParams(scenario, {
    idempotencyKey: 'cs_invoice_stable_key',
    invoiceNo: 'INV-OFFLINE-0001',
    qty: 1,
    cashReceived: 100,
  }));
  assert.equal(sale.invoiceNo, 'INV-OFFLINE-0001');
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

test('production completeSale() preserves USD cents consistently in discount, tax, tender and sale ledger', async () => {
  const scenario = await seedScenario('cs_usd_currency_precision', [
    { id: 'lot_usd_seed', unitCost: 0.25, qtyInitial: 2, qtyRemaining: 2, receivedAtMs: Date.now() - 1000 },
  ], { currency: 'USD', retailPrice: 1.25, wholesalePrice: 1.1, lastCost: 0.25 });

  const sale = await runCompleteSale(checkoutParams(scenario, {
    idempotencyKey: 'cs_usd_currency_precision_key',
    currency: 'USD',
    qty: 2,
    unitPrice: 1.25,
    orderDiscountType: 'amount',
    orderDiscountValue: 0.10,
    taxRate: 5,
    taxMode: 'exclusive',
    cashReceived: 2.52,
  }));

  assert.equal(sale.subtotal, 2.50);
  assert.equal(sale.discountAmount, 0.10);
  assert.equal(sale.taxableAmount, 2.40);
  assert.equal(sale.taxAmount, 0.12);
  assert.equal(sale.total, 2.52);
  assert.equal(sale.cashReceived, 2.52);
  assert.equal(sale.changeGiven, 0);
  assert.equal(sale.totalCogs, 0.50);
  assert.equal(sale.grossProfit, 1.90);

  const stored = await adminDb.doc(`stores/${scenario.storeId}/sales/${sale.id}`).get();
  assert.equal(stored.exists, true);
  assert.equal(stored.data().total, 2.52);
  assert.equal(stored.data().taxAmount, 0.12);
  assert.equal(stored.data().items[0].lineTotal, 2.50);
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


async function prepareRefundSale(storeId) {
  const now = Date.now();
  const scenario = await seedScenario(storeId, [
    { id: 'refund_lot_seed', unitCost: 20, qtyInitial: 1, qtyRemaining: 1, receivedAtMs: now - 1000 },
  ]);
  const result = await runCompleteSale(checkoutParams(scenario, {
    idempotencyKey: `${storeId}_sale_key`,
    qty: 1,
  }));
  const snap = await adminDb.doc(`stores/${storeId}/sales/${result.id}`).get();
  assert.equal(snap.exists, true);
  return { scenario, sale: { id: snap.id, ...snap.data() } };
}

function makeRefundParams(scenario, sale, key) {
  return {
    storeId: scenario.storeId,
    sale,
    products: [scenario.product],
    refundItems: [{
      productId: scenario.product.id,
      name: scenario.product.name,
      qty: 1,
      unitPrice: 100,
      amount: 100,
    }],
    restock: true,
    reason: 'Emulator refund concurrency test',
    idempotencyKey: key,
  };
}

async function readRefundResult(storeId, saleId) {
  const root = `stores/${storeId}`;
  const [sale, product, refunds, lots, movements, audits] = await Promise.all([
    adminDb.doc(`${root}/sales/${saleId}`).get(),
    adminDb.doc(`${root}/products/tea_001`).get(),
    adminDb.collection(`${root}/refunds`).where('saleId', '==', saleId).get(),
    adminDb.collection(`${root}/fifoLots`).where('sourceType', '==', 'refund').get(),
    adminDb.collection(`${root}/inventoryMovements`).where('type', '==', 'refund').get(),
    adminDb.collection(`${root}/auditLogs`).where('action', '==', 'REFUND').get(),
  ]);
  return {
    sale: sale.data(),
    stock: product.data()?.stock,
    refunds: refunds.size,
    refundLots: lots.size,
    refundMovements: movements.size,
    refundAudits: audits.size,
  };
}

test('production processRefund() preserves USD cents across sequential partial refunds', async () => {
  const scenario = await seedScenario('rf_usd_sequential_partial', [
    { id: 'refund_usd_lot_seed', unitCost: 0.25, qtyInitial: 2, qtyRemaining: 2, receivedAtMs: Date.now() - 1000 },
  ], { currency: 'USD', retailPrice: 5.25, wholesalePrice: 5, lastCost: 0.25 });
  const saleResult = await runCompleteSale(checkoutParams(scenario, {
    idempotencyKey: 'rf_usd_sequential_sale',
    currency: 'USD',
    qty: 2,
    unitPrice: 5.25,
    cashReceived: 10.50,
  }));
  const saleSnap = await adminDb.doc(`stores/${scenario.storeId}/sales/${saleResult.id}`).get();
  assert.equal(saleSnap.exists, true);
  const sale = { id: saleSnap.id, ...saleSnap.data() };
  assert.equal(sale.total, 10.50);

  const first = await runProcessRefund({
    ...makeRefundParams(scenario, sale, 'rf_usd_partial_a'),
    currency: 'USD',
    refundItems: [{ productId: scenario.product.id, name: scenario.product.name, qty: 1, unitPrice: 5.25, amount: 5.25 }],
  });
  assert.equal(first.refundAmount, 5.25);
  assert.equal(first.newRefundedAmount, 5.25);
  assert.equal(first.newStatus, 'partial_refund');

  const second = await runProcessRefund({
    ...makeRefundParams(scenario, sale, 'rf_usd_partial_b'),
    currency: 'USD',
    refundItems: [{ productId: scenario.product.id, name: scenario.product.name, qty: 1, unitPrice: 5.25, amount: 5.25 }],
  });
  assert.equal(second.refundAmount, 5.25);
  assert.equal(second.newRefundedAmount, 10.50);
  assert.equal(second.newStatus, 'refunded');

  await assert.rejects(
    runProcessRefund({
      ...makeRefundParams(scenario, sale, 'rf_usd_partial_over'),
      currency: 'USD',
      refundItems: [{ productId: scenario.product.id, name: scenario.product.name, qty: 1, unitPrice: 5.25, amount: 5.25 }],
    }),
    /remaining|refundable|over|refunded/i,
  );

  const state = await readRefundResult(scenario.storeId, sale.id);
  assert.equal(state.refunds, 2);
  assert.equal(state.sale?.refundedAmount, 10.50);
  assert.equal(state.sale?.status, 'refunded');
  assert.equal(state.stock, 2);
  assert.equal(state.refundLots, 2);
  assert.equal(state.refundMovements, 2);
  assert.equal(state.refundAudits, 2);
});

test('production processRefund() concurrent distinct keys cannot refund and restock the same unit twice', async () => {
  const { scenario, sale } = await prepareRefundSale('rf_concurrent_distinct');
  const results = await Promise.allSettled([
    runProcessRefund(makeRefundParams(scenario, sale, 'rf_distinct_key_a')),
    runProcessRefund(makeRefundParams(scenario, sale, 'rf_distinct_key_b')),
  ]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1, JSON.stringify(results));
  assert.equal(results.filter((r) => r.status === 'rejected').length, 1, 'Competing refund must fail after the first commit.');
  const state = await readRefundResult(scenario.storeId, sale.id);
  assert.equal(state.refunds, 1);
  assert.equal(state.sale?.refundedAmount, 100);
  assert.equal(state.sale?.status, 'refunded');
  assert.equal(state.stock, 1);
  assert.equal(state.refundLots, 1);
  assert.equal(state.refundMovements, 1);
  assert.equal(state.refundAudits, 1);
});

test('production processRefund() supports sequential partial refunds and blocks any refund beyond the remaining balance', async () => {
  const now = Date.now();
  const scenario = await seedScenario('rf_sequential_partial', [
    { id: 'refund_lot_seed', unitCost: 20, qtyInitial: 2, qtyRemaining: 2, receivedAtMs: now - 1000 },
  ]);
  const saleResult = await runCompleteSale(checkoutParams(scenario, {
    idempotencyKey: 'rf_sequential_partial_sale',
    qty: 2,
  }));
  const saleSnap = await adminDb.doc(`stores/${scenario.storeId}/sales/${saleResult.id}`).get();
  assert.equal(saleSnap.exists, true);
  const sale = { id: saleSnap.id, ...saleSnap.data() };

  const firstParams = {
    ...makeRefundParams(scenario, sale, 'rf_partial_first'),
    refundItems: [{ productId: scenario.product.id, name: scenario.product.name, qty: 1, unitPrice: 100, amount: 100 }],
  };
  const first = await runProcessRefund(firstParams);
  assert.equal(first.alreadyProcessed, false);
  assert.equal(first.refundAmount, 100);
  assert.equal(first.newRefundedAmount, 100);
  assert.equal(first.newStatus, 'partial_refund');

  const afterFirst = await readRefundResult(scenario.storeId, sale.id);
  assert.equal(afterFirst.refunds, 1);
  assert.equal(afterFirst.sale?.refundedAmount, 100);
  assert.equal(afterFirst.sale?.status, 'partial_refund');
  assert.equal(afterFirst.stock, 1);
  assert.equal(afterFirst.refundLots, 1);
  assert.equal(afterFirst.refundMovements, 1);
  assert.equal(afterFirst.refundAudits, 1);

  const secondParams = {
    ...makeRefundParams(scenario, sale, 'rf_partial_second'),
    refundItems: [{ productId: scenario.product.id, name: scenario.product.name, qty: 1, unitPrice: 100, amount: 100 }],
  };
  const second = await runProcessRefund(secondParams);
  assert.equal(second.alreadyProcessed, false);
  assert.equal(second.refundAmount, 100);
  assert.equal(second.newRefundedAmount, 200);
  assert.equal(second.newStatus, 'refunded');

  const afterSecond = await readRefundResult(scenario.storeId, sale.id);
  assert.equal(afterSecond.refunds, 2);
  assert.equal(afterSecond.sale?.refundedAmount, 200);
  assert.equal(afterSecond.sale?.status, 'refunded');
  assert.equal(afterSecond.stock, 2);
  assert.equal(afterSecond.refundLots, 2);
  assert.equal(afterSecond.refundMovements, 2);
  assert.equal(afterSecond.refundAudits, 2);

  await assert.rejects(
    runProcessRefund({
      ...makeRefundParams(scenario, sale, 'rf_partial_over_refund'),
      refundItems: [{ productId: scenario.product.id, name: scenario.product.name, qty: 1, unitPrice: 100, amount: 100 }],
    }),
    /remaining|refundable|over|refund/i,
    'A third refund must be rejected once the sale is fully refunded.',
  );

  const afterRejected = await readRefundResult(scenario.storeId, sale.id);
  assert.equal(afterRejected.refunds, 2);
  assert.equal(afterRejected.sale?.refundedAmount, 200);
  assert.equal(afterRejected.stock, 2);
  assert.equal(afterRejected.refundLots, 2);
  assert.equal(afterRejected.refundMovements, 2);
  assert.equal(afterRejected.refundAudits, 2);
});

test('production processRefund() same-key retry returns original refund without duplicate restock or ledgers', async () => {
  const { scenario, sale } = await prepareRefundSale('rf_same_key_retry');
  const params = makeRefundParams(scenario, sale, 'rf_same_key_stable');
  const first = await runProcessRefund(params);
  const second = await runProcessRefund(params);
  assert.equal(first.alreadyProcessed, false);
  assert.equal(second.alreadyProcessed, true);
  assert.equal(second.refundId, first.refundId);
  const state = await readRefundResult(scenario.storeId, sale.id);
  assert.equal(state.refunds, 1);
  assert.equal(state.sale?.refundedAmount, 100);
  assert.equal(state.stock, 1);
  assert.equal(state.refundLots, 1);
  assert.equal(state.refundMovements, 1);
  assert.equal(state.refundAudits, 1);
});
