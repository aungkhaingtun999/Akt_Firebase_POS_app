import test from 'node:test';
import assert from 'node:assert/strict';
import { auditTenantLicenses, tenantEmailLockId } from '../src/lib/tenantLicenseAudit.js';

test('builds the same deterministic UTF-8 hex lock ID as license creation', () => {
  assert.equal(tenantEmailLockId(' Owner@Example.COM '), '6f776e6572406578616d706c652e636f6d');
  assert.equal(tenantEmailLockId('  '), '');
});

test('classifies duplicates, missing locks, and mismatched locks without mutating input', () => {
  const licenses = [
    { storeId: 's1', ownerEmail: ' Owner@Example.com ', ownerEmailLockId: '' },
    { storeId: 's2', ownerEmail: 'owner@example.COM' },
    { storeId: 's3', ownerEmail: 'other@example.com', ownerEmailLockId: 'deadbeef' },
    { storeId: 's4', ownerEmail: '   ' },
  ];
  const before = structuredClone(licenses);
  const result = auditTenantLicenses(licenses);

  assert.deepEqual(licenses, before);
  assert.deepEqual(result.counts, {
    total: 4,
    missingOrInvalidEmail: 1,
    duplicateEmailGroups: 1,
    duplicateLicenseRecords: 2,
    legacyMissingLock: 2,
    lockMismatch: 1,
    clean: 0,
  });
  assert.deepEqual(result.duplicateGroups, [{
    ownerEmail: 'owner@example.com',
    storeIds: ['s1', 's2'],
    count: 2,
  }]);
  assert.ok(result.records[0].flags.includes('duplicate_normalized_email'));
  assert.ok(result.records[2].flags.includes('email_lock_mismatch'));
});

test('recognizes a valid lock and a clean unique license', () => {
  const email = 'owner@example.com';
  const result = auditTenantLicenses([{
    storeId: 's1',
    ownerEmail: email,
    ownerEmailLockId: tenantEmailLockId(email),
  }]);
  assert.equal(result.counts.clean, 1);
  assert.deepEqual(result.records[0].flags, []);
});

test('does not count empty emails as duplicate groups', () => {
  const result = auditTenantLicenses([
    { storeId: 's1', ownerEmail: '' },
    { storeId: 's2', ownerEmail: '  ' },
  ]);
  assert.equal(result.counts.duplicateEmailGroups, 0);
  assert.equal(result.counts.missingOrInvalidEmail, 2);
});
