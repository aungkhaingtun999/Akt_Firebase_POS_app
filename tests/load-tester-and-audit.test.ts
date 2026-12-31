import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it } from 'node:test';
import { runResilienceLoadTest } from '../src/lib/loadTester.ts';
import { CircuitBreaker, TokenBucketLimiter } from '../src/lib/resilience.ts';

describe('database audit & load test verification', () => {
  it('Optimistic Lock + Idempotency load test passes and blocks every intentional duplicate', async () => {
    const report = await runResilienceLoadTest({ virtualUsers: 200 });
    const scenario = report.scenarios.find((s) => s.name === 'Optimistic Lock + Idempotency');
    assert.ok(scenario, 'Scenario must exist');
    assert.equal(scenario.failed, 0, `Expected 0 failed ops, got ${scenario.failed}`);
    assert.equal(scenario.passed, true, `Expected pass, got detail: ${scenario.detail}`);
    const expectedDuplicates = Math.floor((200 - 1) / 10);
    assert.ok(
      scenario.duplicatesPrevented >= expectedDuplicates,
      `Expected >= ${expectedDuplicates} duplicates blocked, got ${scenario.duplicatesPrevented}`,
    );
    assert.equal(report.overallPassed, true, 'All load test scenarios must pass');
  });

  it('TokenBucketLimiter caps bucket map size via LRU eviction', () => {
    const limiter = new TokenBucketLimiter(1, 0.001, 5);
    for (let i = 0; i < 12; i += 1) {
      limiter.consume(`tenant_${i}`);
    }
    // Re-consuming the oldest evicted key must receive a fresh full token
    const fresh = limiter.consume('tenant_0');
    assert.equal(fresh.allowed, true);
    // The most recent key should still be tracked and exhausted
    const exhausted = limiter.consume('tenant_11');
    assert.equal(exhausted.allowed, false);
  });

  it('CircuitBreaker permits only a single recovery probe while half-open', async () => {
    const cb = new CircuitBreaker(2, 15);
    const err = Object.assign(new Error('unavailable'), { code: 'unavailable' });
    cb.recordFailure(err);
    cb.recordFailure(err);
    assert.equal(cb.getState(), 'open');
    assert.equal(cb.canExecute(), false);

    await new Promise((r) => setTimeout(r, 25));
    assert.equal(cb.getState(), 'half-open');
    assert.equal(cb.canExecute(), true);
    assert.equal(cb.canExecute(), false, 'Second concurrent probe must wait while half-open');
    cb.recordSuccess();
    assert.equal(cb.getState(), 'closed');
    assert.equal(cb.canExecute(), true);
  });

  it('saasService aligns tenant email locks with firestore.rules tenantEmails collection', () => {
    const src = fs.readFileSync('src/services/saasService.ts', 'utf8');
    const tenantEmailSrc = fs.readFileSync('src/lib/tenantEmail.ts', 'utf8');
    assert.doesNotMatch(src, /tenantLicenseEmailLocks/);
    assert.doesNotMatch(src, /ownerEmailLockId,/);
    assert.match(tenantEmailSrc, /TENANT_EMAIL_LOCKS_COLLECTION = 'tenantEmails'/);
    assert.match(src, /doc\(db, TENANT_EMAIL_LOCKS_COLLECTION,/);
    assert.match(src, /runTransaction\(db, async \(tx\) =>/);
  });

  it('SQL billing schema enforces webhook_events RLS and (tenant_id, merchant_sale_id) uniqueness', () => {
    const sql = fs.readFileSync('docs/SAAS_BILLING_ARCHITECTURE.sql', 'utf8');
    assert.match(sql, /ALTER TABLE webhook_events ENABLE ROW LEVEL SECURITY;/);
    assert.match(sql, /ALTER TABLE webhook_events FORCE ROW LEVEL SECURITY;/);
    assert.match(sql, /UNIQUE \(tenant_id, merchant_sale_id\)/);

    const mig = fs.readFileSync('migrations/002_dynamic_pricing_and_ledger.sql', 'utf8');
    assert.match(mig, /SET LOCAL lock_timeout/);
    assert.match(mig, /CREATE TABLE IF NOT EXISTS saas_ledger_lines[\s\S]*tenant_id\s+TEXT NOT NULL/);
  });
});
