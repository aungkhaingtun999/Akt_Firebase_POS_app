import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import {
  PLATFORM_ADMIN_EMAIL,
  getEffectiveLicenseStatus,
  isLicenseBlocked,
  isTenantSyncAuthorized,
  verifyTenantAccess,
} from '../src/lib/saas.ts';
import { DEFAULT_SESSION_POLICY } from '../src/lib/sessionPolicy.ts';
import type { TenantLicense } from '../src/types/erp.ts';

function makeLicense(overrides: Partial<TenantLicense> = {}): TenantLicense {
  return {
    id: 'store_abc',
    storeId: 'store_abc',
    ownerEmail: 'owner@example.com',
    storeName: 'Demo Shop',
    plan: 'starter',
    status: 'active',
    monthlyFee: 25000,
    maxProducts: 1000,
    maxUsers: 5,
    expiresAtMs: Date.now() + 10 * 86_400_000,
    syncEnabled: true,
    ...overrides,
  };
}

test('verifyTenantAccess allows active unexpired tenant with syncEnabled', () => {
  const res = verifyTenantAccess(makeLicense(), {
    userEmail: 'owner@example.com',
    requireSyncEnabled: true,
  });
  assert.equal(res.allowed, true);
});

test('verifyTenantAccess blocks deleted tenant even if expiry date is in the future', () => {
  const lic = makeLicense({
    status: 'deleted',
    syncEnabled: false,
    expiresAtMs: Date.now() + 30 * 86_400_000,
  });
  assert.equal(getEffectiveLicenseStatus(lic), 'deleted');
  assert.equal(isLicenseBlocked(lic, 'owner@example.com'), true);
  assert.equal(isTenantSyncAuthorized(lic, 'owner@example.com'), false);
  const res = verifyTenantAccess(lic, {
    userEmail: 'owner@example.com',
    requireSyncEnabled: true,
  });
  assert.equal(res.allowed, false);
  assert.equal(res.reasonCode, 'deleted');
});

test('verifyTenantAccess blocks missing, suspended, expired, and sync-disabled tenants', () => {
  assert.equal(verifyTenantAccess(null, { userEmail: 'owner@example.com' }).reasonCode, 'missing');
  assert.equal(
    verifyTenantAccess(makeLicense({ status: 'suspended' }), { userEmail: 'owner@example.com' }).reasonCode,
    'suspended',
  );
  assert.equal(
    verifyTenantAccess(makeLicense({ expiresAtMs: Date.now() - 1000 }), { userEmail: 'owner@example.com' }).reasonCode,
    'expired',
  );
  assert.equal(
    verifyTenantAccess(makeLicense({ syncEnabled: false }), {
      userEmail: 'owner@example.com',
      requireSyncEnabled: true,
    }).reasonCode,
    'sync_disabled',
  );
});

test('verifyTenantAccess allows platform admin bypass', () => {
  const deleted = makeLicense({ status: 'deleted', syncEnabled: false, expiresAtMs: 1 });
  assert.equal(
    verifyTenantAccess(deleted, { userEmail: PLATFORM_ADMIN_EMAIL, requireSyncEnabled: true }).allowed,
    true,
  );
});

test('DEFAULT_SESSION_POLICY enforces auto-logout for owners and admins by default', () => {
  assert.equal(DEFAULT_SESSION_POLICY.enforceForOwners, true);
});

test('firestore.rules enforces deleted status revocation and preserves single license read in members update', () => {
  const rules = fs.readFileSync('firestore.rules', 'utf8');
  assert.match(rules, /data\.status in \['trial', 'active', 'suspended', 'expired', 'deleted'\]/);
  assert.match(rules, /'deletedAtMs', 'deletedByEmail', 'deleteReason', 'revokedAtMs'/);
  assert.match(rules, /get\(licensePath\(storeId\)\)\.data\.status in \['trial', 'active'\]/);
  assert.match(rules, /incoming\(\)\.status == 'suspended'/);
  assert.match(rules, /get\(licensePath\(existing\(\)\.storeId\)\)\.data\.status in \['deleted', 'suspended'\]/);
});

test('server billing router and revocation services enforce tenant guard and immutable audit logs', () => {
  const router = fs.readFileSync('src/server/billingApiRouter.ts', 'utf8');
  assert.match(router, /verifyTenantAccess\(/);
  assert.match(router, /forceSignOut:/);

  const saasSvc = fs.readFileSync('src/services/saasService.ts', 'utf8');
  assert.match(saasSvc, /status:\s*'deleted'/);
  assert.match(saasSvc, /syncEnabled:\s*false/);
  assert.match(saasSvc, /SAAS_DELETE_TENANT_REVOKED/);
  assert.match(saasSvc, /collection\(db, 'userSessions'\)/);
  assert.match(saasSvc, /collection\(db, 'storeInvites'\)/);

  const sessSvc = fs.readFileSync('src/services/sessionService.ts', 'utf8');
  assert.match(sessSvc, /FORCE_RELEASE_USER_SESSION/);
  assert.match(sessSvc, /collection\(db, 'ownerChangeLogs'\)/);
});
