import assert from 'node:assert/strict';
import test from 'node:test';
import {
  daysRemainingInSubscriptionGracePeriod,
  getEffectiveLicenseStatus,
  isInSubscriptionGracePeriod,
  isLicenseBlocked,
  isTenantSyncAuthorized,
} from '../src/lib/saas';
import type { TenantLicense } from '../src/types/erp';

const DAY = 86_400_000;
const NOW = Date.now();

function paidLicense(overrides: Partial<TenantLicense> = {}): TenantLicense {
  return {
    id: 'paid-shop',
    storeId: 'paid-shop',
    ownerEmail: 'owner@example.com',
    storeName: 'Paid Test Shop',
    plan: 'starter',
    status: 'active',
    monthlyFee: 25_000,
    maxProducts: 1_000,
    maxUsers: 5,
    expiresAtMs: NOW - DAY,
    syncEnabled: true,
    ...overrides,
  };
}

test('paid subscription remains operational and sync-authorized during seven-day grace', () => {
  const license = paidLicense();
  assert.equal(isInSubscriptionGracePeriod(license, NOW), true);
  assert.equal(daysRemainingInSubscriptionGracePeriod(license, NOW), 6);
  assert.equal(getEffectiveLicenseStatus(license, NOW), 'active');
  assert.equal(isLicenseBlocked(license), false);
  assert.equal(isTenantSyncAuthorized(license), true);
});

test('paid subscription is blocked exactly when the seven-day grace window ends', () => {
  const license = paidLicense({ expiresAtMs: NOW - 7 * DAY });
  assert.equal(isInSubscriptionGracePeriod(license, NOW), false);
  assert.equal(getEffectiveLicenseStatus(license, NOW), 'expired');
  assert.equal(isLicenseBlocked(license), true);
  assert.equal(isTenantSyncAuthorized(license), false);
});

test('existing Trial licenses are blocked immediately regardless of remaining term', () => {
  const license = paidLicense({
    plan: 'trial',
    status: 'trial',
    expiresAtMs: NOW + 30 * DAY,
    syncEnabled: false,
  });
  assert.equal(getEffectiveLicenseStatus(license, NOW), 'expired');
  assert.equal(isLicenseBlocked(license), true);
  assert.equal(isTenantSyncAuthorized(license), false);
});

test('suspended tenants never receive subscription grace', () => {
  for (const status of ['suspended'] as const) {
    const license = paidLicense({ status, expiresAtMs: NOW - DAY });
    assert.equal(isInSubscriptionGracePeriod(license, NOW), false);
    assert.equal(getEffectiveLicenseStatus(license, NOW), status);
    assert.equal(isLicenseBlocked(license), true);
    assert.equal(isTenantSyncAuthorized(license), false);
  }
});

test('missing tenant license fails closed and cannot authorize sync', () => {
  assert.equal(isLicenseBlocked(null), true);
  assert.equal(isTenantSyncAuthorized(null), false);
});

test('Platform Admin can operate without a tenant license', () => {
  assert.equal(isLicenseBlocked(null, 'aungkhaingtun.999@gmail.com'), false);
  assert.equal(isTenantSyncAuthorized(null, 'aungkhaingtun.999@gmail.com'), true);
});

test('active paid subscription before expiry is not treated as grace', () => {
  const license = paidLicense({ expiresAtMs: NOW + DAY });
  assert.equal(isInSubscriptionGracePeriod(license, NOW), false);
  assert.equal(getEffectiveLicenseStatus(license, NOW), 'active');
  assert.equal(isLicenseBlocked(license), false);
  assert.equal(isTenantSyncAuthorized(license), true);
});
