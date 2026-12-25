import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { initializeApp } from 'firebase/app';
import {
  connectAuthEmulator,
  createUserWithEmailAndPassword,
  deleteUser,
  getAuth,
  reload,
  signOut,
} from 'firebase/auth';
import {
  collection,
  connectFirestoreEmulator,
  doc,
  getDoc,
  getDocs,
  initializeFirestore,
  memoryLocalCache,
  setDoc,
  Timestamp,
  type Firestore,
} from 'firebase/firestore';
import { initializeTestEnvironment, type RulesTestEnvironment } from '@firebase/rules-unit-testing';
import firebaseConfig from '../firebase-applet-config.json';
import type { CompleteSaleParams } from '../src/services/erpService';
import type { Sale } from '../src/types/erp';
import type { Customer, FifoLot, Product, Warehouse } from '../src/types/erp';

const PROJECT_ID = 'gen-lang-client-0297552690';
const DATABASE_ID = 'ai-studio-a80fad14-e038-4f41-b918-37b345cf62aa';
const FIRESTORE_HOST = '127.0.0.1';
const FIRESTORE_PORT = 8080;
const AUTH_URL = 'http://127.0.0.1:9099';
const OWNER_EMAIL = 'complete-sale-emulator-owner@example.com';
const OWNER_PASSWORD = 'EmulatorOnly-Checkout-2026!';
let testEnv: RulesTestEnvironment;
let auth: ReturnType<typeof getAuth>;
let db: Firestore;
let runCompleteSale: (params: CompleteSaleParams) => Promise<Sale>;

type LotSeed = Pick<FifoLot, 'id' | 'unitCost' | 'qtyInitial' | 'qtyRemaining' | 'receivedAtMs'> &
  Partial<Pick<FifoLot, 'expiryDate'>>;

interface Scenario {
  storeId: string;
  warehouse: Warehouse;
  product: Product;
  customer: Customer;
  lots: FifoLot[];
}

before(async () => {
  // Initialize the same default Firebase app and named database used by the production module.
  // Connect both SDK clients to emulators BEFORE importing erpService.ts, whose module setup
  // registers Firestore listeners and must never initialize a production network connection.
  const app = initializeApp(firebaseConfig);
  db = initializeFirestore(app, { localCache: memoryLocalCache() }, DATABASE_ID);
  auth = getAuth(app);
  connectFirestoreEmulator(db, FIRESTORE_HOST, FIRESTORE_PORT);
  connectAuthEmulator(auth, AUTH_URL, { disableWarnings: true });

  testEnv = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: {
      host: FIRESTORE_HOST,
      port: FIRESTORE_PORT,
      rules: fs.readFileSync('firestore.rules', 'utf8'),
    },
  });

  const serviceFirebase = await import('../src/lib/firebase');
  assert.equal(serviceFirebase.db, db, 'Test must exercise the exact Firestore singleton used by production code.');
  assert.equal(serviceFirebase.auth, auth, 'Test must exercise the exact Auth singleton used by production code.');
  const service = await import('../src/services/erpService');
  runCompleteSale = service.completeSale;

  const credential = await createUserWithEmailAndPassword(auth, OWNER_EMAIL, OWNER_PASSWORD);
  const idToken = await credential.user.getIdToken();
  const response = await fetch(
    `${AUTH_URL}/identitytoolkit.googleapis.com/v1/accounts:update?key=${firebaseConfig.apiKey}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken, emailVerified: true, returnSecureToken: true }),
    },
  );
  const responseText = await response.text();
  assert.equal(response.ok, true, `Auth Emulator could not verify the test owner: ${responseText}`);
  await reload(credential.user);
  await credential.user.getIdToken(true);
  assert.equal(auth.currentUser?.emailVerified, true, 'Emulator owner must have a verified email claim.');
});

after(async () => {
  if (testEnv) await testEnv.cleanup();
  if (auth?.currentUser) {
    await deleteUser(auth.currentUser).catch(() => undefined);
    await signOut(auth).catch(() => undefined);
  }
});

async function seedScenario(
  storeId: string,
  lotSeeds: LotSeed[],
  options: { productVersion?: unknown } = {},
): Promise<Scenario> {
  const now = Timestamp.now();
  const totalStock = lotSeeds.reduce((sum, lot) => sum + lot.qtyRemaining, 0);
  const warehouse: Warehouse = {
    id: 'main_wh',
    ownerId: storeId,
    code: 'MAIN',
    name: 'Emulator Main Warehouse',
    isDefault: true,
  };
  const product: Product = {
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
    version: (options.productVersion ?? 1) as number,
  };
  const customer: Customer = {
    id: 'customer_001',
    ownerId: storeId,
    name: 'Emulator Test Customer',
    tier: 'retail',
    balance: 0,
    totalSpent: 0,
    points: 0,
    version: 1,
  };
  const lots: FifoLot[] = lotSeeds.map((lot) => ({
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

  await testEnv.withSecurityRulesDisabled(async (context) => {
    const adminDb = context.firestore(DATABASE_ID);
    await Promise.all([
      // The license is test-only data in the local Firestore Emulator.
      (async () => {
        const license: Record<string, unknown> = {
          storeId,
          ownerEmail: OWNER_EMAIL,
          storeName: `Emulator ${storeId}`,
          plan: 'starter',
          status: 'active',
          monthlyFee: 0,
          maxProducts: 1000,
          maxUsers: 5,
          expiresAtMs: Date.now() + 86400000,
          syncEnabled: true,
          createdAt: now,
          updatedAt: now,
        };
        await setDoc(doc(adminDb, 'tenantLicenses', storeId), license);
      })(),
      (async () => {
        await setDoc(doc(adminDb, 'stores', storeId), {
          ownerId: storeId,
          name: `Emulator ${storeId}`,
          currency: 'MMK',
          taxRate: 0,
          lowStockThreshold: 0,
          sampleSeeded: false,
          createdAt: now,
          updatedAt: now,
        });
        await setDoc(doc(adminDb, 'stores', storeId, 'warehouses', warehouse.id), {
          ...warehouse,
          createdAt: now,
          updatedAt: now,
        });
        await setDoc(doc(adminDb, 'stores', storeId, 'products', product.id), {
          ...product,
          createdAt: now,
          updatedAt: now,
        });
        await setDoc(doc(adminDb, 'stores', storeId, 'customers', customer.id), {
          ...customer,
          createdAt: now,
          updatedAt: now,
        });
        await Promise.all(
          lots.map((lot) =>
            setDoc(doc(adminDb, 'stores', storeId, 'fifoLots', lot.id), {
              ...lot,
              createdAt: now,
              updatedAt: now,
            }),
          ),
        );
      })(),
    ]);
  });

  return { storeId, warehouse, product, customer, lots };
}

function checkoutParams(
  scenario: Scenario,
  options: {
    idempotencyKey: string;
    qty: number;
    stockMethod?: 'FIFO' | 'FEFO';
    cashReceived?: number;
  },
): CompleteSaleParams {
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
    paymentMethod: 'cash',
    cashReceived: options.cashReceived ?? options.qty * 100,
    idempotencyKey: options.idempotencyKey,
  };
}

async function readState(storeId: string) {
  return testEnv.withSecurityRulesDisabled(async (context) => {
    const adminDb = context.firestore(DATABASE_ID);
    const root = `stores/${storeId}`;
    const [productSnap, customerSnap, lotSnaps, sales, movements, audits] = await Promise.all([
      getDoc(doc(adminDb, root, 'products', 'tea_001')),
      getDoc(doc(adminDb, root, 'customers', 'customer_001')),
      getDocs(collection(adminDb, root, 'fifoLots')),
      getDocs(collection(adminDb, root, 'sales')),
      getDocs(collection(adminDb, root, 'inventoryMovements')),
      getDocs(collection(adminDb, root, 'auditLogs')),
    ]);
    return {
      product: productSnap.data(),
      customer: customerSnap.data(),
      lots: lotSnaps.docs.map((snapshot) => ({ id: snapshot.id, ...snapshot.data() })),
      sales: sales.docs.map((snapshot) => ({ id: snapshot.id, ...snapshot.data() })),
      movements: movements.docs.map((snapshot) => snapshot.data()),
      audits: audits.docs.map((snapshot) => snapshot.data()),
    };
  });
}

test('production runCompleteSale() commits one FIFO sale with matching payment, stock, COGS, customer, movement and audit', async () => {
  const now = Date.now();
  const scenario = await seedScenario('cs_fifo_happy', [
    { id: 'lot_old', unitCost: 10, qtyInitial: 2, qtyRemaining: 2, receivedAtMs: now - 2000 },
    { id: 'lot_new', unitCost: 20, qtyInitial: 3, qtyRemaining: 3, receivedAtMs: now - 1000 },
  ]);

  const sale = await completeSale(checkoutParams(scenario, {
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

  const first = await completeSale(params);
  const second = await completeSale(params);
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
    completeSale(checkoutParams(scenario, { idempotencyKey: 'cs_concurrent_a', qty: 2 })),
    completeSale(checkoutParams(scenario, { idempotencyKey: 'cs_concurrent_b', qty: 2 })),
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
    completeSale(checkoutParams(scenario, { idempotencyKey: 'cs_atomic_failure_key', qty: 1 })),
    /permission-denied|Firestore Error|completeSale/i,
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

  const sale = await completeSale(checkoutParams(scenario, {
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
