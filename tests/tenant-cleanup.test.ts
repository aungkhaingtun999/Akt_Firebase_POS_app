import test from 'node:test';
import assert from 'node:assert/strict';
import { canDeleteTenantRootAfterCleanup } from '../src/lib/tenantCleanup';

test('tenant root deletion is allowed only after all cleanup steps succeed', () => {
  assert.equal(canDeleteTenantRootAfterCleanup([]), true);
  assert.equal(canDeleteTenantRootAfterCleanup(['products: permission-denied']), false);
  assert.equal(canDeleteTenantRootAfterCleanup(['storeInvites: permission-denied']), false);
  assert.equal(canDeleteTenantRootAfterCleanup(['fifoLots: timeout', 'store root: unavailable']), false);
});
