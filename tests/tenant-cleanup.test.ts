import test from 'node:test';
import assert from 'node:assert/strict';
import { canDeleteTenantRootAfterCleanup } from '../src/lib/tenantCleanup';
import {
  getTenantLicenseDeletionDecision,
  shouldDeleteTenantSignupRequest,
  assertTenantStoreIdIsFresh,
} from '../src/lib/tenantLicenseDeletion';

test('tenant root deletion is allowed only after all cleanup steps succeed', () => {
  assert.equal(canDeleteTenantRootAfterCleanup([]), true);
  assert.equal(canDeleteTenantRootAfterCleanup(['products: permission-denied']), false);
  assert.equal(canDeleteTenantRootAfterCleanup(['storeInvites: permission-denied']), false);
  assert.equal(canDeleteTenantRootAfterCleanup(['fifoLots: timeout', 'store root: unavailable']), false);
});

test('deletes only the matching tenant email lock with the license', () => {
  assert.deepEqual(
    getTenantLicenseDeletionDecision({
      storeId: 'store-a',
      ownerEmail: ' Owner@Example.com ',
      licenseOwnerEmail: 'owner@example.com',
      emailLockStoreId: 'store-a',
      emailLockOwnerEmail: 'owner@example.com',
      licenseExists: true,
    }),
    { deleteLicense: true, deleteEmailLock: true },
  );
});

test('preserves an email lock that points to a different Store ID', () => {
  assert.deepEqual(
    getTenantLicenseDeletionDecision({
      storeId: 'store-a',
      ownerEmail: 'owner@example.com',
      licenseOwnerEmail: 'owner@example.com',
      emailLockStoreId: 'store-b',
      emailLockOwnerEmail: 'owner@example.com',
      licenseExists: true,
    }),
    { deleteLicense: true, deleteEmailLock: false },
  );
});

test('preserves an email lock when its owner email does not match, even if Store ID matches', () => {
  assert.deepEqual(
    getTenantLicenseDeletionDecision({
      storeId: 'store-a',
      ownerEmail: 'owner@example.com',
      licenseOwnerEmail: 'owner@example.com',
      emailLockStoreId: 'store-a',
      emailLockOwnerEmail: 'different-owner@example.com',
      licenseExists: true,
    }),
    { deleteLicense: true, deleteEmailLock: false },
  );
});

test('blocks tenant license deletion when the supplied owner email does not match', () => {
  assert.throws(
    () => getTenantLicenseDeletionDecision({
      storeId: 'store-a',
      ownerEmail: 'wrong@example.com',
      licenseOwnerEmail: 'owner@example.com',
      emailLockStoreId: 'store-a',
      emailLockOwnerEmail: 'owner@example.com',
      licenseExists: true,
    }),
    /Owner email does not match the tenant license/,
  );
});

test('missing tenant license is a safe no-op and does not release any email lock', () => {
  assert.deepEqual(
    getTenantLicenseDeletionDecision({
      storeId: 'store-a',
      ownerEmail: '',
      licenseOwnerEmail: '',
      emailLockStoreId: 'store-a',
      emailLockOwnerEmail: 'owner@example.com',
      licenseExists: false,
    }),
    { deleteLicense: false, deleteEmailLock: false },
  );
});

test('deletes only the completed signup request assigned to the exact tenant and owner email', () => {
  assert.equal(
    shouldDeleteTenantSignupRequest({
      requestExists: true,
      requestStatus: 'approved',
      requestOwnerEmail: ' Owner@Example.com ',
      requestAssignedStoreId: 'store-a',
      ownerEmail: 'owner@example.com',
      storeId: 'store-a',
    }),
    true,
  );
});

test('preserves pending or rejected signup requests even when email and Store ID match', () => {
  const base = {
    requestExists: true,
    requestOwnerEmail: 'owner@example.com',
    requestAssignedStoreId: 'store-a',
    ownerEmail: 'owner@example.com',
    storeId: 'store-a',
  };
  assert.equal(shouldDeleteTenantSignupRequest({ ...base, requestStatus: 'pending' }), false);
  assert.equal(shouldDeleteTenantSignupRequest({ ...base, requestStatus: 'rejected' }), false);
  assert.equal(shouldDeleteTenantSignupRequest({ ...base, requestStatus: 'approved' }), true);
});

test('preserves signup requests belonging to another Store ID or owner email', () => {
  const base = {
    requestExists: true,
    requestStatus: 'approved',
    requestOwnerEmail: 'owner@example.com',
    requestAssignedStoreId: 'store-b',
    ownerEmail: 'owner@example.com',
    storeId: 'store-a',
  };
  assert.equal(shouldDeleteTenantSignupRequest(base), false);
  assert.equal(
    shouldDeleteTenantSignupRequest({
      ...base,
      requestOwnerEmail: 'different@example.com',
      requestAssignedStoreId: 'store-a',
    }),
    false,
  );
});

test('does not delete a signup request when its tenant assignment is missing', () => {
  assert.equal(
    shouldDeleteTenantSignupRequest({
      requestExists: true,
      requestStatus: 'approved',
      requestOwnerEmail: 'owner@example.com',
      requestAssignedStoreId: '',
      ownerEmail: 'owner@example.com',
      storeId: 'store-a',
    }),
    false,
  );
});


test('requires a never-used Store ID when provisioning a new tenant', () => {
  assert.throws(
    () => assertTenantStoreIdIsFresh({
      isEdit: false,
      licenseExists: false,
      storeRootExists: true,
      storeIdRetired: false,
    }),
    /Store ID has already been used/,
  );
  assert.throws(
    () => assertTenantStoreIdIsFresh({
      isEdit: false,
      licenseExists: true,
      storeRootExists: false,
      storeIdRetired: false,
    }),
    /Store ID has already been used/,
  );
});

test('allows normal edits to retain the existing tenant Store ID', () => {
  assert.doesNotThrow(() => assertTenantStoreIdIsFresh({
    isEdit: true,
    licenseExists: true,
    storeRootExists: true,
    storeIdRetired: true,
  }));
});


test('rejects a retired Store ID even if its old store root was purged', () => {
  assert.throws(
    () => assertTenantStoreIdIsFresh({
      isEdit: false,
      licenseExists: false,
      storeRootExists: false,
      storeIdRetired: true,
    }),
    /Store ID has already been used/,
  );
});
