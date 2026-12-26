import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

const app = readFileSync(resolve(process.cwd(), 'src/App.tsx'), 'utf8');
const service = readFileSync(resolve(process.cwd(), 'src/services/ownerGovernanceService.ts'), 'utf8');

test('owner 2FA configuration is read from the Firestore server, not cache', () => {
  assert.match(service, /getDocFromServer\\(ref\\)/);
  assert.doesNotMatch(service, /getDocFromCache|syncManager\\.isEffectivelyOnline/);
});

test('owner security lookup failures do not imply 2FA is disabled or verified', () => {
  assert.match(app, /setTwoFactorVerified\\(false\\);[\\s\\S]*?setOwnerSecurityError\\(/);
  assert.match(app, /if \\(ownerSecurityError\\)[\\s\\S]*?Access remains locked/);
  assert.doesNotMatch(app, /setTwoFactorVerified\\(true\\);\\s*\\},\\s*5500\\)/);
});

test('owner security failure UI provides explicit retry and sign-out actions', () => {
  assert.match(app, /Retry security check/);
  assert.match(app, /setOwnerSecurityRetryTick\\(\\(value\\) => value \\+ 1\\)/);
  assert.match(app, /Sign out/);
});
