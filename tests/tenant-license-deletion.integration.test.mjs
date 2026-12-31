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
const ADMIN_EMAIL = 'aungkhaingtun.999@gmail.com';
const ADMIN_PASSWORD = 'EmulatorOnly-TenantDelete-2026!';

let adminApp;
let adminDb;
let auth;
let db;
let deleteTenantLicense;
let saveTenantLicense;
let emailToLockKey;

before(async () => {
  const app = initializeApp(firebaseConfig);
  db = initializeFirestore(app, { localCache: memoryLocalCache() }, DATABASE_ID);
  auth = getAuth(app);
  connectFirestoreEmulator(db, FIRESTORE_HOST, FIRESTORE_PORT);
  connectAuthEmulator(auth, AUTH_URL, { disableWarnings: true });

  adminApp = initializeAdminApp({ projectId: PROJECT_ID }, `tenant-delete-test-${process.pid}`);
  adminDb = getAdminFirestore(adminApp, DATABASE_ID);

  const credential = await createUserWithEmailAndPassword(auth, ADMIN_EMAIL, ADMIN_PASSWORD);
  await sendEmailVerification(credential.user);
  const oobResponse = await fetch(`${AUTH_URL}/emulator/v1/projects/${PROJECT_ID}/oobCodes`);
  const oobText = await oobResponse.text();
  assert.equal(oobResponse.ok, true, `Could not read local Auth Emulator verification codes: ${oobText}`);
  const oobPayload = JSON.parse(oobText);
  const verificationCode = oobPayload.oobCodes?.find(
    (entry) => entry.email === ADMIN_EMAIL && entry.requestType === 'VERIFY_EMAIL',
  )?.oobCode;
  assert.ok(verificationCode, 'Auth Emulator must issue a VERIFY_EMAIL action code.');
  await applyActionCode(auth, verificationCode);
  await reload(credential.user);
  await credential.user.getIdToken(true);
  const token = await credential.user.getIdTokenResult(true);
  const authTime = Number(token.claims.auth_time);
  assert.ok(Number.isInteger(authTime), 'Verified emulator admin must have an auth_time claim.');

  const now = Timestamp.now();
  await adminDb.doc(`ownerSecurity/${credential.user.uid}`).set({
    ownerUid: credential.user.uid,
    email: ADMIN_EMAIL,
    totpEnabled: true,
    verifiedSessions: { [String(authTime)]: Date.now() + 86400000 },
    createdAt: now,
    updatedAt: now,
  });
  await adminDb.doc(`platformAdminAuthorizations/${credential.user.uid}`).set({
    ownerUid: credential.user.uid,
    role: 'platform_owner',
    active: true,
    createdAt: now,
    updatedAt: now,
  });

  const serviceFirebase = await import('../src/lib/firebase.ts');
  assert.equal(serviceFirebase.db, db, 'Test must exercise the exact Firestore singleton used by production code.');
  assert.equal(serviceFirebase.auth, auth, 'Test must exercise the exact Auth singleton used by production code.');
  const service = await import('../src/services/saasService.ts');
  deleteTenantLicense = service.deleteTenantLicense;
  saveTenantLicense = service.saveTenantLicense;
  emailToLockKey = service.emailToLockKey;
});

after(async () => {
  if (auth?.currentUser) {
    await deleteUser(auth.currentUser).catch(() => undefined);
    await signOut(auth).catch(() => undefined);
  }
  if (adminApp) await adminApp.delete();
});

test('production deleteTenantLicense() removes only matching authorization records and retains tenant business data', async () => {
  const storeId = 'tenant_delete_service_synthetic';
  const ownerEmail = 'tenant-delete-service-owner@example.com';
  const emailKey = emailToLockKey(ownerEmail);
  const now = Timestamp.now();

  await Promise.all([
    adminDb.doc(`tenantLicenses/${storeId}`).set({
      storeId,
      ownerEmail,
      storeName: 'Synthetic Tenant Delete Test',
      plan: 'starter',
      status: 'active',
      monthlyFee: 0,
      maxProducts: 100,
      maxUsers: 3,
      expiresAtMs: Date.now() + 86400000,
      syncEnabled: true,
      createdAt: now,
      updatedAt: now,
    }),
    adminDb.doc(`tenantEmails/${emailKey}`).set({
      storeId,
      ownerEmail,
      createdAt: now,
      updatedAt: now,
    }),
    adminDb.doc(`signupRequests/${emailKey}`).set({
      storeName: 'Synthetic Tenant Delete Test',
      ownerEmail,
      status: 'approved',
      assignedPlan: 'starter',
      assignedStoreId: storeId,
      createdAt: now,
      updatedAt: now,
    }),
    adminDb.doc(`stores/${storeId}`).set({
      ownerId: storeId,
      name: 'Synthetic Tenant Delete Test',
      createdAt: now,
      updatedAt: now,
    }),
    adminDb.doc(`stores/${storeId}/sales/synthetic_sale_keep`).set({
      ownerId: storeId,
      invoiceNo: 'TEST-DELETE-PRESERVE',
      total: 125,
      createdAt: now,
    }),
  ]);

  await deleteTenantLicense(storeId, ownerEmail);

  const [license, lock, request, tombstone, root, sale] = await Promise.all([
    adminDb.doc(`tenantLicenses/${storeId}`).get(),
    adminDb.doc(`tenantEmails/${emailKey}`).get(),
    adminDb.doc(`signupRequests/${emailKey}`).get(),
    adminDb.doc(`retiredTenantStoreIds/${storeId}`).get(),
    adminDb.doc(`stores/${storeId}`).get(),
    adminDb.doc(`stores/${storeId}/sales/synthetic_sale_keep`).get(),
  ]);
  assert.equal(license.exists, false);
  assert.equal(lock.exists, false);
  assert.equal(request.exists, false);
  assert.equal(tombstone.exists, true);
  assert.equal(tombstone.data()?.storeId, storeId);
  assert.equal(tombstone.data()?.ownerEmail, ownerEmail);
  assert.equal(root.exists, true);
  assert.equal(sale.exists, true);
});

test('production deleteTenantLicense() fails closed on owner-email mismatch and leaves records unchanged', async () => {
  const storeId = 'tenant_delete_service_mismatch';
  const ownerEmail = 'correct-owner@example.com';
  const emailKey = emailToLockKey(ownerEmail);
  const now = Timestamp.now();
  await Promise.all([
    adminDb.doc(`tenantLicenses/${storeId}`).set({
      storeId,
      ownerEmail,
      storeName: 'Synthetic Mismatch Test',
      plan: 'starter',
      status: 'active',
      monthlyFee: 0,
      maxProducts: 100,
      maxUsers: 3,
      expiresAtMs: Date.now() + 86400000,
      syncEnabled: true,
      createdAt: now,
      updatedAt: now,
    }),
    adminDb.doc(`tenantEmails/${emailKey}`).set({
      storeId,
      ownerEmail,
      createdAt: now,
      updatedAt: now,
    }),
  ]);

  await assert.rejects(
    deleteTenantLicense(storeId, 'wrong-owner@example.com'),
    /Owner email does not match the tenant license/,
  );
  assert.equal((await adminDb.doc(`tenantLicenses/${storeId}`).get()).exists, true);
  assert.equal((await adminDb.doc(`tenantEmails/${emailKey}`).get()).exists, true);
  assert.equal((await adminDb.doc(`retiredTenantStoreIds/${storeId}`).get()).exists, false);
});


test('deleted tenant email can be re-registered only under a fresh Store ID without inheriting retained data', async () => {
  const oldStoreId = 'tenant_reuse_old_synthetic';
  const newStoreId = 'tenant_reuse_new_synthetic';
  const ownerEmail = 'tenant-reuse-owner@example.com';
  const emailKey = emailToLockKey(ownerEmail);
  const now = Timestamp.now();

  await Promise.all([
    adminDb.doc(`tenantLicenses/${oldStoreId}`).set({
      storeId: oldStoreId,
      ownerEmail,
      ownerEmailNormalized: ownerEmail,
      storeName: 'Old Synthetic Tenant',
      plan: 'starter',
      status: 'active',
      monthlyFee: 0,
      maxProducts: 100,
      maxUsers: 3,
      expiresAtMs: Date.now() + 86400000,
      syncEnabled: true,
      createdAt: now,
      updatedAt: now,
    }),
    adminDb.doc(`tenantEmails/${emailKey}`).set({
      storeId: oldStoreId,
      ownerEmail,
      createdAt: now,
      updatedAt: now,
    }),
    adminDb.doc(`stores/${oldStoreId}`).set({
      ownerId: oldStoreId,
      name: 'Old Synthetic Tenant',
      createdAt: now,
      updatedAt: now,
    }),
    adminDb.doc(`stores/${oldStoreId}/sales/retained_synthetic_sale`).set({
      ownerId: oldStoreId,
      invoiceNo: 'TEST-REUSE-OLD-DATA',
      total: 250,
      createdAt: now,
    }),
  ]);

  await deleteTenantLicense(oldStoreId, ownerEmail);

  const approvalRequestId = emailKey;
  await adminDb.doc(`signupRequests/${approvalRequestId}`).set({
    ownerEmail,
    storeName: 'New Synthetic Tenant',
    status: 'pending',
    createdAt: now,
    updatedAt: now,
  });

  assert.equal(
    (await adminDb.doc(`tenantLicenses/${newStoreId}`).get()).exists,
    false,
    'A pending signup request must not create a tenant license before App Owner approval.',
  );

  await saveTenantLicense({
    isEdit: false,
    storeId: newStoreId,
    ownerEmail,
    storeName: 'New Synthetic Tenant',
    plan: 'starter',
    status: 'active',
    monthlyFee: 0,
    maxProducts: 100,
    maxUsers: 3,
    expiresAtMs: Date.now() + 30 * 86400000,
    syncEnabled: false,
    approvalRequestId,
    approvalPlan: 'starter',
    approvalNote: 'Approved in synthetic emulator integration test.',
  });

  const [oldLicense, oldTombstone, oldRoot, oldSale, newLicense, newLock, approvalRequest] =
    await Promise.all([
      adminDb.doc(`tenantLicenses/${oldStoreId}`).get(),
      adminDb.doc(`retiredTenantStoreIds/${oldStoreId}`).get(),
      adminDb.doc(`stores/${oldStoreId}`).get(),
      adminDb.doc(`stores/${oldStoreId}/sales/retained_synthetic_sale`).get(),
      adminDb.doc(`tenantLicenses/${newStoreId}`).get(),
      adminDb.doc(`tenantEmails/${emailKey}`).get(),
      adminDb.doc(`signupRequests/${approvalRequestId}`).get(),
    ]);

  assert.equal(oldLicense.exists, false, 'Old license authorization must remain revoked.');
  assert.equal(oldTombstone.exists, true, 'Old Store ID tombstone must remain permanent.');
  assert.equal(oldTombstone.data()?.storeId, oldStoreId);
  assert.equal(oldRoot.exists, true, 'Old tenant business root must be retained, not reassigned.');
  assert.equal(oldSale.exists, true, 'Old tenant sales must remain untouched.');
  assert.equal(newLicense.exists, true, 'The same email may receive a new approved tenant license.');
  assert.equal(newLicense.data()?.storeId, newStoreId);
  assert.equal(newLicense.data()?.ownerEmail, ownerEmail);
  assert.equal(newLock.exists, true);
  assert.equal(newLock.data()?.storeId, newStoreId);
  assert.equal(newLock.data()?.ownerEmail, ownerEmail);
  assert.equal(approvalRequest.exists, true);
  assert.equal(approvalRequest.data()?.status, 'approved');
  assert.equal(approvalRequest.data()?.assignedStoreId, newStoreId);
  assert.notEqual(newStoreId, oldStoreId);
});
