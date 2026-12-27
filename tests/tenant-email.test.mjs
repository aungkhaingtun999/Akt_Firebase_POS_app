import test from 'node:test';
import assert from 'node:assert/strict';
import { assertTenantOwnerEmailUnchanged as assertTenantOwnerEmailUnchangedTs } from '../src/lib/tenantEmail.ts';
import {
  normalizeTenantEmail,
  tenantEmailLockId,
  countDuplicateRequestEmails,
  findLicenseByNormalizedEmail,
  assertTenantOwnerEmailUnchanged,
} from '../src/lib/tenantEmail.js';

test('normalizes email casing and surrounding whitespace', () => {
  assert.equal(normalizeTenantEmail('  Owner@Example.COM  '), 'owner@example.com');
});

test('maps casing and whitespace variants to the exact same permanent license lock', () => {
  const expected = '6f776e6572406578616d706c652e636f6d';
  assert.equal(tenantEmailLockId(' Owner@Example.COM '), expected);
  assert.equal(tenantEmailLockId('owner@example.com'), expected);
  assert.equal(tenantEmailLockId('OWNER@EXAMPLE.COM'), expected);
  assert.equal(tenantEmailLockId('  '), '');
});

test('counts duplicate requests case-insensitively and across all statuses', () => {
  const counts = countDuplicateRequestEmails([
    { ownerEmail: ' Owner@Example.com ', status: 'pending' },
    { ownerEmail: 'owner@example.COM', status: 'approved' },
    { ownerEmail: 'OWNER@example.com', status: 'rejected' },
    { ownerEmail: 'single@example.com', status: 'pending' },
    { ownerEmail: '   ', status: 'pending' },
  ]);
  assert.equal(counts.get('owner@example.com'), 3);
  assert.equal(counts.get('single@example.com'), 1);
  assert.equal([...counts.values()].filter((count) => count > 1).length, 1);
});

test('does not report a duplicate for one request or empty emails', () => {
  const counts = countDuplicateRequestEmails([
    { ownerEmail: 'only@example.com', status: 'pending' },
    { ownerEmail: '', status: 'pending' },
  ]);
  assert.equal([...counts.values()].filter((count) => count > 1).length, 0);
  assert.equal(counts.has(''), false);
});

test('finds legacy license emails with uppercase letters and surrounding whitespace', () => {
  const licenses = [
    { storeId: 'old-store', ownerEmail: '  LEGACY.Owner@Example.COM  ' },
    { storeId: 'other-store', ownerEmail: 'other@example.com' },
  ];
  assert.equal(
    findLicenseByNormalizedEmail(licenses, 'legacy.owner@example.com')?.storeId,
    'old-store',
  );
});

test('does not match an empty email to legacy empty fields', () => {
  assert.equal(findLicenseByNormalizedEmail([{ ownerEmail: ' ' }], '  '), undefined);
});

test('allows an existing tenant owner email to remain unchanged after normalization', () => {
  assert.doesNotThrow(() =>
    assertTenantOwnerEmailUnchanged(' Owner@Example.com ', 'owner@example.COM'),
  );
});

test('blocks changing an existing tenant owner email through normal license edit', () => {
  assert.throws(
    () => assertTenantOwnerEmailUnchanged('owner@example.com', 'new-owner@example.com'),
    /reviewed tenant email recovery process/,
  );
});

test('blocks changing a missing legacy owner email through normal license edit', () => {
  assert.throws(
    () => assertTenantOwnerEmailUnchanged('', 'new-owner@example.com'),
    /reviewed tenant email recovery process/,
  );
});

test('TypeScript tenant email guard also blocks changing a missing legacy owner email', () => {
  assert.throws(
    () => assertTenantOwnerEmailUnchangedTs('', 'new-owner@example.com'),
    /reviewed recovery workflow/,
  );
});

test('TypeScript tenant email guard allows only normalized unchanged identity', () => {
  assert.doesNotThrow(() =>
    assertTenantOwnerEmailUnchangedTs(' Owner@Example.com ', 'owner@example.COM'),
  );
  assert.throws(
    () => assertTenantOwnerEmailUnchangedTs('owner@example.com', 'other@example.com'),
    /cannot be changed in a normal license edit/,
  );
});
