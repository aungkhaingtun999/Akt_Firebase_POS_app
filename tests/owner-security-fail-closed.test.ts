import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

const app = readFileSync(resolve(process.cwd(), 'src/App.tsx'), 'utf8');
const service = readFileSync(resolve(process.cwd(), 'src/services/ownerGovernanceService.ts'), 'utf8');

test('Owner 2FA configuration is read from the Firestore server, not cache', () => {
  assert.ok(service.includes('getDocFromServer(ref)'));
  assert.ok(!service.includes('getDocFromCache'));
  assert.ok(!service.includes('syncManager.isEffectivelyOnline'));
});

test('Owner security lookup failures do not imply 2FA is disabled or verified', () => {
  assert.ok(app.includes('setOwnerSecurityError('));
  assert.ok(app.includes('if (ownerSecurityError)'));
  assert.ok(app.includes('Access remains locked'));
  assert.ok(!app.includes('setTwoFactorVerified(true); }, 5500)'));
});

test('Owner security failure UI provides explicit retry and sign-out actions', () => {
  assert.ok(app.includes('Retry security check'));
  assert.ok(app.includes('setOwnerSecurityRetryTick((value) => value + 1)'));
  assert.ok(app.includes('Sign out'));
});
