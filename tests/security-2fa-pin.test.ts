import assert from 'node:assert/strict';
import fs from 'node:fs';
import { afterEach, describe, it } from 'node:test';
import {
  buildRecoveryCodeScope,
  buildTenantPinScope,
  generateSaltHex,
  hashScopedSecret,
  hashSecret,
  verifyScopedSecret,
} from '../src/lib/crypto';
import { setActiveTenantScope } from '../src/lib/resilience';
import {
  buildPinRateLimitScope,
  clearScopedFailures,
  computeProgressiveLockMs,
  getRateLimitStatus,
  recordScopedFailure,
} from '../src/lib/securityRateLimit';
import {
  currentTotpStep,
  findMatchingRecoveryCodeIndex,
  generateRecoveryCodes,
  generateTotpCodeForStep,
  generateTotpSecret,
  isTotpStepReplay,
  verifyTotpCodeWithStep,
} from '../src/lib/totp';
import { getCheckerCandidates } from '../src/services/approvalService';
import type { StoreMember, StoreSettings } from '../src/types/erp';

const TENANT_A = 'store_alpha_001';
const TENANT_B = 'store_beta_002';
const UID_A = 'uid_owner_alpha';
const UID_B = 'uid_owner_beta';

describe('TOTP, recovery code, and PIN tenant isolation & hardening', () => {
  afterEach(() => {
    setActiveTenantScope(null);
    clearScopedFailures(buildPinRateLimitScope(TENANT_A, 'owner_lock'));
    clearScopedFailures(buildPinRateLimitScope(TENANT_B, 'owner_lock'));
  });

  it('generates unique 160-bit Base32 TOTP secrets per tenant', () => {
    const secrets = new Set<string>();
    for (let i = 0; i < 64; i += 1) {
      const s = generateTotpSecret();
      assert.ok(s.length >= 32, `Expected >=32 Base32 chars, got ${s.length}`);
      assert.match(s, /^[A-Z2-7]+$/);
      assert.ok(!secrets.has(s), 'Duplicate TOTP secret generated');
      secrets.add(s);
    }
    assert.equal(secrets.size, 64);
  });

  it('binds recovery codes strictly to ownerUid and rejects cross-tenant reuse', async () => {
    await assert.rejects(() => generateRecoveryCodes(8, ''), /ownerUid is required/);

    const batchA = await generateRecoveryCodes(8, UID_A);
    assert.equal(batchA.plainCodes.length, 8);
    assert.equal(new Set(batchA.plainCodes).size, 8);
    assert.ok(batchA.recoverySetId.length >= 16);
    assert.ok(batchA.hashedEntries.every((e) => e.hash.startsWith('p2:') && !e.used));

    // Matches own UID
    const ownIdx = await findMatchingRecoveryCodeIndex(
      batchA.plainCodes[2],
      batchA.hashedEntries,
      UID_A,
    );
    assert.equal(ownIdx, 2);

    // Fails when checked under a different tenant's UID
    const crossIdx = await findMatchingRecoveryCodeIndex(
      batchA.plainCodes[2],
      batchA.hashedEntries,
      UID_B,
    );
    assert.equal(crossIdx, -1);

    // Already-used code cannot match again (single-use enforcement)
    const afterUse = batchA.hashedEntries.map((entry, idx) =>
      idx === 2 ? { ...entry, used: true } : entry,
    );
    assert.equal(
      await findMatchingRecoveryCodeIndex(batchA.plainCodes[2], afterUse, UID_A),
      -1,
    );

    // Even with identical code and identical salt, UID scopes yield different hashes
    const sharedSalt = generateSaltHex(16);
    const hA = await hashScopedSecret('ABCD1234', sharedSalt, buildRecoveryCodeScope(UID_A));
    const hB = await hashScopedSecret('ABCD1234', sharedSalt, buildRecoveryCodeScope(UID_B));
    assert.notEqual(hA, hB);
  });

  it('enforces ±1 TOTP skew window and rejects replayed time steps', async () => {
    const secret = generateTotpSecret();
    const fixedNowMs = 1_800_000_000_000;
    const step = currentTotpStep(fixedNowMs, 30);

    const codeNow = await generateTotpCodeForStep(secret, step);
    const codePrev = await generateTotpCodeForStep(secret, step - 1);
    const codeTwoStepsAgo = await generateTotpCodeForStep(secret, step - 2);

    const resNow = await verifyTotpCodeWithStep(secret, codeNow, { nowMs: fixedNowMs });
    assert.equal(resNow.valid, true);
    assert.equal(resNow.matchedStep, step);

    const resPrev = await verifyTotpCodeWithStep(secret, codePrev, { nowMs: fixedNowMs });
    assert.equal(resPrev.valid, true);
    assert.equal(resPrev.matchedStep, step - 1);

    // Older than ±1 step (±30s) must be rejected
    const resTooOld = await verifyTotpCodeWithStep(secret, codeTwoStepsAgo, { nowMs: fixedNowMs });
    assert.equal(resTooOld.valid, false);
    assert.equal(resTooOld.matchedStep, null);

    // Replay protection: same or earlier step is rejected; strictly newer step is allowed
    assert.equal(isTotpStepReplay(step, step), true);
    assert.equal(isTotpStepReplay(step - 1, step), true);
    assert.equal(isTotpStepReplay(step + 1, step), false);
    assert.equal(isTotpStepReplay(step, 0), false);
  });

  it('isolates identical PINs across tenants and users and preserves legacy compatibility', async () => {
    const sharedPin = '123456';
    const sharedSalt = generateSaltHex(16);

    const hashTenantAOwner = await hashScopedSecret(
      sharedPin,
      sharedSalt,
      buildTenantPinScope(TENANT_A, 'owner'),
    );
    const hashTenantBOwner = await hashScopedSecret(
      sharedPin,
      sharedSalt,
      buildTenantPinScope(TENANT_B, 'owner'),
    );
    const hashTenantAMember = await hashScopedSecret(
      sharedPin,
      sharedSalt,
      buildTenantPinScope(TENANT_A, 'staff_alice_example_com'),
    );

    assert.ok(hashTenantAOwner.startsWith('p2:'));
    assert.notEqual(hashTenantAOwner, hashTenantBOwner);
    assert.notEqual(hashTenantAOwner, hashTenantAMember);

    // Valid only inside own tenant+subject scope
    assert.equal(
      await verifyScopedSecret(sharedPin, sharedSalt, hashTenantAOwner, buildTenantPinScope(TENANT_A, 'owner')),
      true,
    );
    // Matching PIN hash from Tenant A MUST NOT verify inside Tenant B
    assert.equal(
      await verifyScopedSecret(sharedPin, sharedSalt, hashTenantAOwner, buildTenantPinScope(TENANT_B, 'owner')),
      false,
    );
    // Owner hash MUST NOT verify as a staff member inside the same tenant
    assert.equal(
      await verifyScopedSecret(
        sharedPin,
        sharedSalt,
        hashTenantAOwner,
        buildTenantPinScope(TENANT_A, 'staff_alice_example_com'),
      ),
      false,
    );

    // Legacy salted SHA-256 hash still verifies for existing stores before PIN rotation
    const legacyHash = await hashSecret(sharedPin, sharedSalt);
    assert.equal(
      await verifyScopedSecret(sharedPin, sharedSalt, legacyHash, buildTenantPinScope(TENANT_A, 'owner')),
      true,
    );
    assert.equal(
      await verifyScopedSecret('999999', sharedSalt, legacyHash, buildTenantPinScope(TENANT_A, 'owner')),
      false,
    );
  });

  it('filters out cross-tenant members from approval checker candidates', () => {
    const storeA: StoreSettings = {
      id: TENANT_A,
      ownerId: TENANT_A,
      name: 'Alpha Store',
      currency: 'MMK',
      taxRate: 5,
      lowStockThreshold: 5,
      stockMethod: 'FIFO',
      expiryAlertDays: 30,
      receiptFooter: 'Thanks',
      language: 'en',
      sampleSeeded: false,
      adminPinHash: 'p2:abc',
      adminPinSalt: 'salt123',
    };
    const members: StoreMember[] = [
      {
        id: 'mgr_a',
        ownerId: TENANT_A,
        email: 'mgr@alpha.test',
        displayName: 'Alpha Mgr',
        role: 'manager',
        status: 'active',
        permissions: {} as StoreMember['permissions'],
        maxDiscountPct: 20,
        pinHash: 'p2:aaa',
        pinSalt: 'sa',
      },
      {
        id: 'mgr_b',
        ownerId: TENANT_B,
        email: 'mgr@beta.test',
        displayName: 'Beta Leak Mgr',
        role: 'manager',
        status: 'active',
        permissions: {} as StoreMember['permissions'],
        maxDiscountPct: 20,
        pinHash: 'p2:bbb',
        pinSalt: 'sb',
      },
    ];

    const candidates = getCheckerCandidates(storeA, members, 'owner@alpha.test');
    assert.deepEqual(
      candidates.map((c) => c.id),
      ['owner', 'mgr_a'],
    );
  });

  it('applies progressive exponential lockout per isolated tenant scope', () => {
    const baseNow = 1_800_000_000_000;
    assert.equal(computeProgressiveLockMs(1, baseNow), 0);
    assert.equal(computeProgressiveLockMs(4, baseNow), 0);
    assert.equal(computeProgressiveLockMs(5, baseNow), baseNow + 60_000);
    assert.equal(computeProgressiveLockMs(6, baseNow), baseNow + 120_000);
    assert.equal(computeProgressiveLockMs(7, baseNow), baseNow + 240_000);
    assert.equal(computeProgressiveLockMs(8, baseNow), baseNow + 480_000);
    assert.equal(computeProgressiveLockMs(9, baseNow), baseNow + 900_000);
    assert.equal(computeProgressiveLockMs(20, baseNow), baseNow + 900_000);

    const scopeA = buildPinRateLimitScope(TENANT_A, 'owner_lock');
    const scopeB = buildPinRateLimitScope(TENANT_B, 'owner_lock');
    for (let i = 0; i < 5; i += 1) {
      recordScopedFailure(scopeA, baseNow + i * 100);
    }
    assert.equal(getRateLimitStatus(scopeA, baseNow + 1000).locked, true);
    // Tenant B must never be locked out because Tenant A failed PIN checks
    assert.equal(getRateLimitStatus(scopeB, baseNow + 1000).locked, false);

    clearScopedFailures(scopeA);
    assert.equal(getRateLimitStatus(scopeA, baseNow + 1000).locked, false);
  });

  it('firestore.rules enforces strict UID isolation, anti-replay, server lockout, and fail-closed App.tsx', () => {
    const rules = fs.readFileSync('firestore.rules', 'utf8');
    // Balanced braces and no open-world rules
    const opens = (rules.match(/\{/g) || []).length;
    const closes = (rules.match(/\}/g) || []).length;
    assert.equal(opens, closes, 'Unbalanced braces in firestore.rules');
    assert.ok(!/allow\s+[\w,\s]+:\s*if\s+true\s*;/.test(rules), 'No open allow if true rules permitted');

    const matchBlock = rules.match(/match \/ownerSecurity\/\{ownerUid\}[\s\S]*?\n    \}/);
    assert.ok(matchBlock, 'Expected match /ownerSecurity/{ownerUid}');
    const sec = matchBlock[0];

    assert.ok(sec.includes('allow list: if false;'), 'ownerSecurity must block list');
    assert.ok(sec.includes('allow delete: if false;'), 'ownerSecurity must block delete');
    assert.ok(!sec.includes('isPlatformAdmin()'), 'ownerSecurity must NOT allow platform-admin bypass');
    assert.ok(sec.includes('request.auth.uid == ownerUid'), 'ownerSecurity must bind strictly to UID');
    assert.ok(sec.includes('hasAuthEmail()'), 'ownerSecurity writes must require verified auth email');
    assert.ok(sec.includes('existing().lockUntilMs <= request.time.toMillis()'), 'server-clock lockout required');
    assert.ok(sec.includes('incoming().lastUsedTotpStep > existing().lastUsedTotpStep'), 'TOTP replay guard required');
    assert.ok(sec.includes('incoming().usedRecoveryCount == existing().usedRecoveryCount + 1'), 'recovery replay guard required');

    // App.tsx must NOT fail open on 2FA fetch timeout or error
    const appSrc = fs.readFileSync('src/App.tsx', 'utf8');
    const effectMatch = appSrc.match(/\/\/ Load Owner-only 2FA security configuration[\s\S]*?\[authReady, uid/);
    assert.ok(effectMatch, 'Expected 2FA load effect in App.tsx');
    const effectBody = effectMatch[0];
    const guardMatch = effectBody.match(/const guardTimer = setTimeout\([\s\S]*?\}, \d+\);/);
    assert.ok(guardMatch && !guardMatch[0].includes('setTwoFactorVerified(true)'), 'guardTimer must fail closed');
    const catchMatch = effectBody.match(/\.catch\([\s\S]*?\}\);/);
    assert.ok(catchMatch && !catchMatch[0].includes('setTwoFactorVerified(true)'), 'catch handler must fail closed');
  });
});
