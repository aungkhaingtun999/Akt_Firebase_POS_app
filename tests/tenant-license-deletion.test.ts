import test from 'node:test';
import assert from 'node:assert/strict';
import {
  getTenantLicenseDeletionDecision,
  shouldDeleteTenantSignupRequest,
  assertTenantStoreIdIsFresh,
} from '../src/lib/tenantLicenseDeletion';

const baseDeletion = {
  storeId: 'store-a',
  ownerEmail: ' Owner@Example.com ',
  licenseOwnerEmail: 'owner@example.com',
  emailLockStoreId: 'store-a',
  emailLockOwnerEmail: 'owner@example.com',
  licenseExists: true,
};

test('deletes only an email lock matching both Store ID and owner email', () => {
  assert.deepEqual(getTenantLicenseDeletionDecision(baseDeletion), {
    deleteLicense: true,
    deleteEmailLock: true,
  });
});

test('preserves an email lock mapped to another Store ID', () => {
  assert.equal(getTenantLicenseDeletionDecision({
    ...baseDeletion,
    emailLockStoreId: 'store-b',
  }).deleteEmailLock, false);
});

test('preserves an email lock whose owner email does not match', () => {
  assert.equal(getTenantLicenseDeletionDecision({
    ...baseDeletion,
    emailLockOwnerEmail: 'different@example.com',
  }).deleteEmailLock, false);
});

test('fails closed when the supplied owner email does not match the license', () => {
  assert.throws(() => getTenantLicenseDeletionDecision({
    ...baseDeletion,
    ownerEmail: 'wrong@example.com',
  }), /Owner email does not match/);
});

test('missing license is a safe no-op', () => {
  assert.deepEqual(getTenantLicenseDeletionDecision({
    ...baseDeletion,
    licenseExists: false,
    ownerEmail: '',
    licenseOwnerEmail: '',
  }), { deleteLicense: false, deleteEmailLock: false });
});

test('deletes only an approved signup request assigned to the exact tenant', () => {
  const request = {
    requestExists: true,
    requestStatus: 'approved',
    requestOwnerEmail: 'OWNER@example.com',
    requestAssignedStoreId: 'store-a',
    ownerEmail: 'owner@example.com',
    storeId: 'store-a',
  };
  assert.equal(shouldDeleteTenantSignupRequest(request), true);
  assert.equal(shouldDeleteTenantSignupRequest({ ...request, requestStatus: 'pending' }), false);
  assert.equal(shouldDeleteTenantSignupRequest({ ...request, requestAssignedStoreId: 'store-b' }), false);
  assert.equal(shouldDeleteTenantSignupRequest({ ...request, requestOwnerEmail: 'other@example.com' }), false);
});

test('new tenant provisioning rejects an existing or retired Store ID', () => {
  for (const state of [
    { licenseExists: true, storeRootExists: false, storeIdRetired: false },
    { licenseExists: false, storeRootExists: true, storeIdRetired: false },
    { licenseExists: false, storeRootExists: false, storeIdRetired: true },
  ]) {
    assert.throws(() => assertTenantStoreIdIsFresh({
      isEdit: false,
      ...state,
    }), /Store ID has already been used/);
  }
  assert.doesNotThrow(() => assertTenantStoreIdIsFresh({
    isEdit: true,
    licenseExists: true,
    storeRootExists: true,
    storeIdRetired: true,
  }));
});
