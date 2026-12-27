import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import { deleteApp, initializeApp } from 'firebase/app';
import { connectAuthEmulator, getAuth, signInWithEmailAndPassword, signOut } from 'firebase/auth';
import { collection, connectFirestoreEmulator, doc, getDocs, initializeFirestore, memoryLocalCache, updateDoc } from 'firebase/firestore';
import { initializeApp as initializeAdminApp } from 'firebase-admin/app';
import { getAuth as getAdminAuth } from 'firebase-admin/auth';
import { getFirestore as getAdminFirestore, Timestamp } from 'firebase-admin/firestore';

const firebaseConfig = JSON.parse(fs.readFileSync('firebase-applet-config.json', 'utf8'));
const PROJECT_ID = 'gen-lang-client-0297552690';
const DATABASE_ID = 'ai-studio-a80fad14-e038-4f41-b918-37b345cf62aa';
const OWNER_EMAIL = 'bulk-pricing-maker-emulator@example.com';
const CHECKER_EMAIL = 'bulk-pricing-checker-emulator@example.com';
const OWNER_PASSWORD = randomBytes(24).toString('base64url');
const CHECKER_PASSWORD = randomBytes(24).toString('base64url');
const STORE_ID = 'bulk_pricing_emulator_store';
let app, auth, db, adminApp, adminAuth, adminDb, ownerUid, checkerUid;
let submitBulkRetailPriceApproval, createApprovalRequest, approveAndExecuteRequest, store, maker, checker;

before(async () => {
  if (typeof globalThis.navigator !== 'undefined') Object.defineProperty(globalThis.navigator, 'onLine', { configurable: true, value: true });
  else Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { onLine: true } });

  app = initializeApp(firebaseConfig);
  db = initializeFirestore(app, { localCache: memoryLocalCache() }, DATABASE_ID);
  auth = getAuth(app);
  connectFirestoreEmulator(db, '127.0.0.1', 8080);
  connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true });
  adminApp = initializeAdminApp({ projectId: PROJECT_ID }, `bulk-pricing-test-${process.pid}`);
  adminAuth = getAdminAuth(adminApp);
  adminDb = getAdminFirestore(adminApp, DATABASE_ID);

  const owner = await adminAuth.createUser({ email: OWNER_EMAIL, password: OWNER_PASSWORD, emailVerified: true });
  const manager = await adminAuth.createUser({ email: CHECKER_EMAIL, password: CHECKER_PASSWORD, emailVerified: true });
  ownerUid = owner.uid;
  checkerUid = manager.uid;
  await signInWithEmailAndPassword(auth, OWNER_EMAIL, OWNER_PASSWORD);

  const serviceFirebase = await import('../src/lib/firebase.ts');
  assert.equal(serviceFirebase.db, db);
  assert.equal(serviceFirebase.auth, auth);
  const { syncManager } = await import('../src/lib/syncManager.ts');
  assert.equal(syncManager.isEffectivelyOnline(), true);
  const service = await import('../src/services/approvalService.ts');
  submitBulkRetailPriceApproval = service.submitBulkRetailPriceApproval;
  createApprovalRequest = service.createApprovalRequest;
  approveAndExecuteRequest = service.approveAndExecuteRequest;

  const now = Timestamp.now();
  await Promise.all([
    adminDb.doc(`tenantLicenses/${STORE_ID}`).set({ storeId: STORE_ID, ownerEmail: OWNER_EMAIL, storeName: 'Bulk Pricing Emulator Store', plan: 'starter', status: 'active', monthlyFee: 0, maxProducts: 1000, maxUsers: 10, expiresAtMs: Date.now() + 86400000, syncEnabled: true, createdAt: now, updatedAt: now }),
    adminDb.doc(`stores/${STORE_ID}`).set({ ownerId: STORE_ID, name: 'Bulk Pricing Emulator Store', currency: 'MMK', taxRate: 0, lowStockThreshold: 0, sampleSeeded: false, createdAt: now, updatedAt: now }),
    adminDb.doc(`stores/${STORE_ID}/members/bulk_pricing_checker_emulator_example_com`).set({ ownerId: STORE_ID, email: CHECKER_EMAIL, displayName: 'Emulator Checker', role: 'manager', status: 'active', permissions: {}, maxDiscountPct: 100, createdAt: now, updatedAt: now }),
  ]);
  store = { id: STORE_ID, ownerId: STORE_ID, name: 'Bulk Pricing Emulator Store', currency: 'MMK', taxRate: 0, lowStockThreshold: 0, sampleSeeded: false };
  maker = { userId: ownerUid, email: OWNER_EMAIL, name: 'Emulator Maker', role: 'owner' };
  checker = { userId: checkerUid, email: CHECKER_EMAIL, name: 'Emulator Checker', role: 'manager' };
});

after(async () => {
  if (auth?.currentUser) await signOut(auth).catch(() => undefined);
  if (adminApp) await adminApp.delete();
  if (app) await deleteApp(app);
});

async function signInAsMaker() { await signInWithEmailAndPassword(auth, OWNER_EMAIL, OWNER_PASSWORD); }
async function signInAsChecker() { await signInWithEmailAndPassword(auth, CHECKER_EMAIL, CHECKER_PASSWORD); }
function product(id, ownerId = STORE_ID, retailPrice = 100) {
  return { id, ownerId, sku: `SKU-${id}`, name: `Emulator Product ${id}`, categoryId: 'cat_test', unit: 'PCS', retailPrice, wholesalePrice: 90, lastCost: 20, stock: 10, minStock: 0, isActive: true, version: 1 };
}
async function seedProduct(item) {
  const now = Timestamp.now();
  // Firestore product documents must not persist the client-side `id` property;
  // the document ID is the canonical identity and is supplied by the document path.
  const { id: _documentId, ...persistedProduct } = item;
  await adminDb.doc(`stores/${STORE_ID}/products/${item.id}`).set({ ...persistedProduct, createdAt: now, updatedAt: now });
}
async function makeRequest(items, label) {
  await signInAsMaker();
  return submitBulkRetailPriceApproval({ store, branchId: 'wh_main', maker, items: items.map(({ item, nextRetailPrice }) => ({ product: item, nextRetailPrice })), reason: `Emulator test pricing change ${label}` });
}
async function approve(request, actor = checker) {
  await signInAsChecker();
  return approveAndExecuteRequest({ store, request, checker: actor, checkerNote: 'Emulator checker reviewed all price changes.', fifoLots: [] });
}
async function readProduct(id) {
  const snapshot = await adminDb.doc(`stores/${STORE_ID}/products/${id}`).get();
  return snapshot.exists ? snapshot.data() : null;
}
async function readRequest(id) {
  const snapshot = await adminDb.doc(`stores/${STORE_ID}/approvalRequests/${id}`).get();
  return snapshot.exists ? snapshot.data() : null;
}

test('Maker cannot approve their own bulk retail pricing request', async () => {
  const item = product('self_approval'); await seedProduct(item);
  const request = await makeRequest([{ item, nextRetailPrice: 120 }], 'self-approval');
  await assert.rejects(approve(request, maker), /Separation of Duties/i);
  assert.equal((await readProduct(item.id)).retailPrice, 100);
  assert.equal((await readRequest(request.id)).status, 'PENDING');
});

test('Checker rejects a missing product and leaves request pending', async () => {
  const item = product('missing_product');
  const request = await makeRequest([{ item, nextRetailPrice: 125 }], 'missing-product');
  await assert.rejects(approve(request), /no longer exists/i);
  assert.equal((await readRequest(request.id)).status, 'PENDING');
});

test('Checker rejects a cross-tenant product even if a forged request bypasses Maker validation', async () => {
  const item = product('cross_tenant', 'another_tenant_store'); await seedProduct(item);
  await signInAsMaker();
  const payloadJson = JSON.stringify({
    kind: 'BULK_RETAIL_PRICE',
    items: [{ productId: item.id, sku: item.sku, name: item.name, expectedRetailPrice: 100, nextRetailPrice: 130 }],
  });
  const request = await createApprovalRequest({
    store,
    branchId: 'wh_main',
    actionType: 'BULK_RETAIL_PRICE',
    entityType: 'bulk_retail_price',
    entityId: 'bulk_price_cross_tenant',
    summary: 'Cross-tenant emulator security test',
    payloadJson,
    reason: 'Emulator forged payload test',
    maker,
    idempotencyKey: 'bulk_cross_tenant_test_001',
  });
  await assert.rejects(approve(request), /Cross-tenant product/i);
  assert.equal((await readProduct(item.id)).retailPrice, 100);
  assert.equal((await readRequest(request.id)).status, 'PENDING');
});

test('Checker rejects a stale expected retail price', async () => {
  const item = product('stale_price'); await seedProduct(item);
  const request = await makeRequest([{ item, nextRetailPrice: 140 }], 'stale-price');
  await adminDb.doc(`stores/${STORE_ID}/products/${item.id}`).update({ retailPrice: 105, version: 2 });
  await assert.rejects(approve(request), /Stale retail price/i);
  assert.equal((await readProduct(item.id)).retailPrice, 105);
  assert.equal((await readRequest(request.id)).status, 'PENDING');
});

test('One stale product rolls back every product in the batch', async () => {
  const first = product('atomic_first'), second = product('atomic_second');
  await Promise.all([seedProduct(first), seedProduct(second)]);
  const request = await makeRequest([{ item: first, nextRetailPrice: 150 }, { item: second, nextRetailPrice: 160 }], 'atomic-rollback');
  await adminDb.doc(`stores/${STORE_ID}/products/${second.id}`).update({ retailPrice: 111, version: 2 });
  await assert.rejects(approve(request), /Stale retail price/i);
  assert.equal((await readProduct(first.id)).retailPrice, 100);
  assert.equal((await readProduct(second.id)).retailPrice, 111);
  assert.equal((await readRequest(request.id)).status, 'PENDING');
});

test('Checker atomically approves a valid multi-product batch and increments versions', async () => {
  const first = product('success_first'), second = product('success_second');
  await Promise.all([seedProduct(first), seedProduct(second)]);
  const request = await makeRequest([{ item: first, nextRetailPrice: 175 }, { item: second, nextRetailPrice: 185 }], 'successful-batch');
  await approve(request);
  const [a, b, r] = await Promise.all([readProduct(first.id), readProduct(second.id), readRequest(request.id)]);
  assert.equal(a.retailPrice, 175); assert.equal(b.retailPrice, 185);
  assert.equal(a.version, 2); assert.equal(b.version, 2);
  assert.equal(r.status, 'APPROVED'); assert.equal(r.checkerUserId, checkerUid);
  assert.ok(r.executedAtMs > 0);
});

test('Concurrent checker execution commits exactly once', async () => {
  const item = product('concurrent_approval'); await seedProduct(item);
  const request = await makeRequest([{ item, nextRetailPrice: 190 }], 'concurrent');
  await signInAsChecker();
  const results = await Promise.allSettled([
    approveAndExecuteRequest({ store, request, checker, checkerNote: 'First concurrent attempt.', fifoLots: [] }),
    approveAndExecuteRequest({ store, request, checker, checkerNote: 'Second concurrent attempt.', fifoLots: [] }),
  ]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1, JSON.stringify(results));
  assert.equal(results.filter((r) => r.status === 'rejected').length, 1, JSON.stringify(results));
  assert.equal((await readProduct(item.id)).retailPrice, 190);
  assert.equal((await readProduct(item.id)).version, 2);
  assert.equal((await readRequest(request.id)).status, 'APPROVED');
});

test('Checker can read execution audit but cannot mutate it', async () => {
  const item = product('immutable_audit'); await seedProduct(item);
  const request = await makeRequest([{ item, nextRetailPrice: 195 }], 'immutable-audit');
  await approve(request);
  const logs = await getDocs(collection(db, `stores/${STORE_ID}/auditLogs`));
  const audit = logs.docs.find((entry) => entry.data().action === 'APPROVAL_EXECUTE');
  assert.ok(audit);
  await assert.rejects(updateDoc(doc(db, `stores/${STORE_ID}/auditLogs/${audit.id}`), { summary: 'Tampered audit' }), /permission|denied/i);
  const persisted = await adminDb.doc(`stores/${STORE_ID}/auditLogs/${audit.id}`).get();
  assert.notEqual(persisted.data().summary, 'Tampered audit');
});
