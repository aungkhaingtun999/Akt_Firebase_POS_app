import test from 'node:test';
import assert from 'node:assert/strict';
import { assertTenantOwnerEmailUnchanged } from '../src/lib/tenantEmail';

test('TypeScript tenant email guard blocks changing a missing legacy owner email', () => {
  assert.throws(
    () => assertTenantOwnerEmailUnchanged('', 'new-owner@example.com'),
    /reviewed recovery workflow/,
  );
});

test('TypeScript tenant email guard allows only normalized unchanged identity', () => {
  assert.doesNotThrow(() =>
    assertTenantOwnerEmailUnchanged(' Owner@Example.com ', 'owner@example.COM'),
  );
  assert.throws(
    () => assertTenantOwnerEmailUnchanged('owner@example.com', 'other@example.com'),
    /cannot be changed in a normal license edit/,
  );
});
