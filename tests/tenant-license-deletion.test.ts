import test from 'node:test';
import assert from 'node:assert/strict';
import {
  getTenantLicenseDeletionDecision,
  shouldDeleteTenantSignupRequest,
  assertTenantStoreIdIsFresh,
} from '../src/lib/tenantLicenseDeletion';

test('deletes only the email lock mapped to the exact Store ID', () => {
  assert.deepEqual(getTenantLicenseDeletionDecision({
    storeId: 'store-a',
    ownerEmail: ' Owner@Example.com ',
    licenseOwnerEmail: 'owner@example.com',
    emailLockStoreId: 'store-a',
    emailLockOwnerEmail: 'owner@example.com',
    licenseExists: true,
  }), { deleteLicense: true, deleteEmailLock: true });
});

test('preserves an email lock mapped to another Store ID', () => {
  assert.deepEqual(getTenantLicenseDeletionDecision({
    storeId: 'store-a',
    ownerEmail: 'owner@example.com',
    licenseOwnerEmail: 'owner@example.com',
    emailLockStoreId: 'store-b',
    emailLockOwnerEmail: 'owner@example.com',
    licenseExists: true,
  }), { deleteLicense: true, deleteEmailLock: false });
});

test('preserves an email lock whose owner email does not match even when Store ID matches', () => {
  assert.deepEqual(getTenantLicenseDeletionDecision({
    storeId: 'store-a',
    ownerEmail: 'owner@example.com',
    licenseOwnerEmail: 'owner@example.com',
    emailLockStoreId: 'store-a',
    emailLockOwnerEmail: 'different@example.com',
    licenseExists: true,
  }), { deleteLicense: true, deleteEmailLock: false });
});

test('fails closed when owner email does not match the license', () => {
  assert.throws(() => getTenantLicenseDeletionDecision({
    storeId: 'store-a',
    ownerEmail: 'wrong@example.com',
    licenseOwnerEmail: 'owner@example.com',
    emailLockStoreId: 'store-a',
    emailLockOwnerEmail: 'owner@example.com',
    licenseExists: true,
  }), /Owner email does not match/);
});

test('missing license is a safe no-op', () => {
  assert.deepEqual(getTenantLicenseDeletionDecision({
    storeId: 'store-a',
    ownerEmail: '',
    licenseOwnerEmail: '',
    emailLockStoreId: 'store-a',
    emailLockOwnerEmail: 'owner@example.com',
    licenseExists: false,
  }), { deleteLicense: false, deleteEmailLock: false });
});

test('deletes only the approved signup request assigned to the exact tenant', () => {
  const base = {
    requestExists: true,
    requestOwnerEmail: ' Owner@Example.com ',
    requestAssignedStoreId: 'store-a',
    ownerEmail: 'owner@example.com',
    storeId: 'store-a',
  };
  assert.equal(shouldDeleteTenantSignupRequest({ ...base, requestStatus: 'approved' }), true);
  assert.equal(shouldDeleteTenantSignupRequest({ ...base, requestStatus: 'pending' }), false);
  assert.equal(shouldDeleteTenantSignupRequest({ ...base, requestStatus: 'rejected' }), false);
  assert.equal(shouldDeleteTenantSignupRequest({ ...base, requestStatus: 'approved', requestAssignedStoreId: 'store-b' }), false);
});

test('new tenant provisioning rejects existing or permanently retired Store IDs', () => {
  for (const state of [
    { licenseExists: true, storeRootExists: false, storeIdRetired: false },
    { licenseExists: false, storeRootExists: true, storeIdRetired: false },
    { licenseExists: false, storeRootExists: false, storeIdRetired: true },
  ]) {
    assert.throws(() => assertTenantStoreIdIsFresh({ isEdit: false, ...state }), /Store ID has already been used/);
  }
  assert.doesNotThrow(() => assertTenantStoreIdIsFresh({
    isEdit: true, licenseExists: true, storeRootExists: true, storeIdRetired: true,
  }));
});
