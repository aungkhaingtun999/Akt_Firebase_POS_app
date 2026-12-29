import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import {
  buildBillingIdempotencyKey,
  buildMerchantSettlementBatch,
  buildTenantBillingRecords,
  buildTenantExportCsv,
  calculatePlanProration,
  calculateTransactionFee,
  computeSaasBillingStats,
  evaluateDunningStage,
  queryTenantBillingRecords,
  transitionTenantLifecycle,
} from '../src/lib/saasBilling';
import type { TenantLicense, TenantPayment } from '../src/types/erp';

const NOW = Date.UTC(2026, 11, 28, 12, 0, 0);
const DAY = 86_400_000;

const SAMPLE_LICENSES: TenantLicense[] = [
  {
    id: 's1',
    storeId: 'store_coffee_01',
    ownerEmail: 'coffee@example.com',
    storeName: 'Eclipse Coffee Roasters',
    plan: 'business',
    status: 'active',
    monthlyFee: 65_000,
    maxProducts: 10_000,
    maxUsers: 20,
    expiresAtMs: NOW + 20 * DAY,
    contactPhone: '+95911111111',
    createdAt: NOW - 120 * DAY,
    updatedAt: NOW - 1 * DAY,
  },
  {
    id: 's2',
    storeId: 'store_mart_02',
    ownerEmail: 'mart@example.com',
    storeName: 'Yangon Mini Mart',
    plan: 'starter',
    status: 'expired',
    monthlyFee: 25_000,
    maxProducts: 1_000,
    maxUsers: 5,
    expiresAtMs: NOW - 9 * DAY,
    contactPhone: '+95922222222',
    createdAt: NOW - 90 * DAY,
    updatedAt: NOW - 9 * DAY,
  },
  {
    id: 's3',
    storeId: 'store_pharm_03',
    ownerEmail: 'pharm@example.com',
    storeName: 'Apex Pharmacy',
    plan: 'enterprise',
    status: 'active',
    monthlyFee: 180_000,
    maxProducts: 1_000_000,
    maxUsers: 500,
    expiresAtMs: NOW + 30 * DAY,
    contactPhone: '+6681111111',
    createdAt: NOW - 200 * DAY,
    updatedAt: NOW - 2 * DAY,
  },
  {
    id: 's4',
    storeId: 'store_trial_04',
    ownerEmail: 'trial@example.com',
    storeName: 'Fresh Bakery Trial',
    plan: 'trial',
    status: 'trial',
    monthlyFee: 0,
    maxProducts: 50,
    maxUsers: 1,
    expiresAtMs: NOW + 7 * DAY,
    createdAt: NOW - 7 * DAY,
    updatedAt: NOW - 1 * DAY,
  },
  {
    id: 's5',
    storeId: 'store_churn_05',
    ownerEmail: 'old@example.com',
    storeName: '=Formula Fashion Shop',
    plan: 'starter',
    status: 'expired',
    monthlyFee: 25_000,
    maxProducts: 1_000,
    maxUsers: 5,
    expiresAtMs: NOW - 100 * DAY,
    createdAt: NOW - 180 * DAY,
    updatedAt: NOW - 100 * DAY,
  },
];

const SAMPLE_PAYMENTS: TenantPayment[] = [
  {
    id: 'p1',
    storeId: 'store_coffee_01',
    storeName: 'Eclipse Coffee Roasters',
    ownerEmail: 'coffee@example.com',
    plan: 'business',
    monthsAdded: 3,
    amount: 195_000,
    paymentMethod: 'kbzpay',
    newExpiresAtMs: NOW + 20 * DAY,
    createdAt: NOW - 10 * DAY,
  },
  {
    id: 'p2',
    storeId: 'store_pharm_03',
    storeName: 'Apex Pharmacy',
    ownerEmail: 'pharm@example.com',
    plan: 'enterprise',
    monthsAdded: 6,
    amount: 1_080_000,
    paymentMethod: 'wavepay',
    newExpiresAtMs: NOW + 30 * DAY,
    createdAt: NOW - 5 * DAY,
  },
];

describe('POS SaaS Advanced Billing & Tenant Lifecycle Engine', () => {
  it('computes exact mid-cycle plan proration for upgrades and downgrades', () => {
    const up = calculatePlanProration({
      fromTier: 'basic',
      toTier: 'pro',
      cycle: 'monthly',
      periodStartMs: 0,
      periodEndMs: 30 * DAY,
      changeAtMs: 15 * DAY,
    });
    assert.equal(up.direction, 'upgrade');
    assert.equal(up.unusedCreditMmk, 12_500);
    assert.equal(up.newChargeMmk, 32_500);
    assert.equal(up.netDueNowMmk, 20_000);
    assert.equal(up.creditCarryForwardMmk, 0);
    assert.equal(up.applyImmediately, true);

    const down = calculatePlanProration({
      fromTier: 'pro',
      toTier: 'basic',
      cycle: 'monthly',
      periodStartMs: 0,
      periodEndMs: 30 * DAY,
      changeAtMs: 15 * DAY,
    });
    assert.equal(down.direction, 'downgrade');
    assert.equal(down.netDueNowMmk, 0);
    assert.equal(down.creditCarryForwardMmk, 20_000);
    assert.equal(down.applyImmediately, false);
  });

  it('calculates progressive marginal volume commissions, overage fees, and deterministic settlement batches', () => {
    // Spans Band 1 (0-5M @ 0.90%) and Band 2 (5M-25M @ 0.60%)
    const fee = calculateTransactionFee({
      grossAmountMmk: 1_000_000,
      cumulativeMonthVolumeMmk: 4_500_000,
      txCountThisMonth: 2_050, // over Basic quota (2,000) -> +50 MMK flat fee
      tier: 'basic',
      useProgressiveVolumeBands: true,
    });
    // 500k * 0.9% = 4,500 + 500k * 0.6% = 3,000 => 7,500 + 50 flat = 7,550
    assert.equal(fee.commissionMmk, 7_500);
    assert.equal(fee.flatFeeMmk, 50);
    assert.equal(fee.totalPlatformFeeMmk, 7_550);
    assert.equal(fee.netMerchantPayoutMmk, 992_450);

    const batch = buildMerchantSettlementBatch({
      tenantId: 'store_coffee_01',
      cycle: 'daily',
      periodKey: '2026-12-28',
      items: [
        { txId: 't1', grossMmk: 1_000_000, refundMmk: 100_000, platformFeeMmk: 7_550 },
        { txId: 't2', grossMmk: 500_000, refundMmk: 0, platformFeeMmk: 3_000 },
      ],
    });
    assert.equal(batch.grossSalesMmk, 1_500_000);
    assert.equal(batch.refundsMmk, 100_000);
    assert.equal(batch.totalPlatformFeesMmk, 10_550);
    assert.equal(batch.netPayoutMmk, 1_389_450);
    assert.equal(batch.idempotencyKey, 'stl_store_coffee_01_daily_2026-12-28');
  });

  it('progresses dunning stages accurately and builds deterministic idempotency keys', () => {
    assert.equal(evaluateDunningStage(0).targetLifecycleStatus, 'Past_Due');
    assert.equal(evaluateDunningStage(7).targetLifecycleStatus, 'Grace');
    assert.equal(evaluateDunningStage(14).targetLifecycleStatus, 'Suspended');
    assert.equal(evaluateDunningStage(44).targetLifecycleStatus, 'Cancelled');
    assert.equal(evaluateDunningStage(90).targetLifecycleStatus, 'Churned');
    assert.equal(
      buildBillingIdempotencyKey({ scope: 'charge', tenantId: 'store_1', refId: 'inv_9', attempt: 2 }),
      'charge_store_1_inv_9_a2',
    );
  });

  it('enforces the 10-state tenant lifecycle state machine and actor permissions', () => {
    const ok1 = transitionTenantLifecycle({
      tenantId: 't1',
      currentStatus: 'Registered',
      targetStatus: 'KYC_Pending',
      actorType: 'tenant_owner',
      actorName: 'Owner A',
      reason: 'Uploaded business license',
    });
    assert.equal(ok1.ok, true);

    // Invalid jump Registered -> Active blocked
    const badJump = transitionTenantLifecycle({
      tenantId: 't1',
      currentStatus: 'Registered',
      targetStatus: 'Active',
      actorType: 'platform_admin',
      actorName: 'Admin',
      reason: 'Trying to skip KYC',
    });
    assert.equal(badJump.ok, false);

    // Unauthorized actor blocked from KYC approval
    const badActor = transitionTenantLifecycle({
      tenantId: 't1',
      currentStatus: 'KYC_Pending',
      targetStatus: 'KYC_Verified',
      actorType: 'tenant_owner',
      actorName: 'Owner A',
      reason: 'Self-approve attempt',
    });
    assert.equal(badActor.ok, false);
  });

  it('classifies, filters, groups, sorts, cursor-paginates, computes stats, and escapes CSV formulas', () => {
    const recs = buildTenantBillingRecords(SAMPLE_LICENSES, SAMPLE_PAYMENTS, NOW);
    assert.equal(recs.length, 5);

    const fnb = queryTenantBillingRecords(recs, { business_type: 'fnb' });
    assert.equal(fnb.totalMatched, 2);
    assert.ok(fnb.items.some((r) => r.tenant_id === 'store_coffee_01'));
    assert.ok(fnb.items.some((r) => r.tenant_id === 'store_trial_04'));

    const grouped = queryTenantBillingRecords(recs, { group_by: 'tier' });
    assert.ok(grouped.groups.some((g) => g.key === 'enterprise' && g.totalMrr === 180_000));

    // Cursor pagination (page size 2 across 5 records -> 2, 2, 1)
    const p1 = queryTenantBillingRecords(recs, { limit: 2, sort_by: 'MRR', sort_dir: 'desc' });
    assert.equal(p1.items.length, 2);
    assert.equal(p1.hasMore, true);
    assert.equal(p1.items[0].tenant_id, 'store_pharm_03');
    const p2 = queryTenantBillingRecords(recs, { limit: 2, sort_by: 'MRR', sort_dir: 'desc', cursor: p1.nextCursor });
    assert.equal(p2.items.length, 2);
    assert.equal(p2.hasMore, true);
    const p3 = queryTenantBillingRecords(recs, { limit: 2, sort_by: 'MRR', sort_dir: 'desc', cursor: p2.nextCursor });
    assert.equal(p3.items.length, 1);
    assert.equal(p3.hasMore, false);

    // Formula injection neutralized in CSV export
    const csv = buildTenantExportCsv(recs);
    assert.ok(csv.startsWith('tenant_id,business_name,owner,tier,business_type,status,payment_status,currency,region,onboarded_at,last_active_at,MRR,tx_count_30d,LTV'));
    assert.ok(csv.includes("'=Formula Fashion Shop"));

    // Dashboard stats
    const stats = computeSaasBillingStats(recs, NOW);
    assert.equal(stats.totalTenants, 5);
    assert.equal(stats.totalMrr, 270_000); // 180k + 65k + 25k (grace)
    assert.equal(stats.totalLtv, 1_275_000);
    assert.equal(stats.pastDueAlerts.length, 1);
    assert.equal(stats.pastDueAlerts[0].tenant_id, 'store_mart_02');
    assert.equal(stats.churnTrend.length, 6);
    assert.equal(stats.top10Tenants[0].tenant_id, 'store_pharm_03');

    // SQL DDL & API docs exist and enforce FORCE RLS + immutable trigger
    const sql = readFileSync(resolve(process.cwd(), 'docs/SAAS_BILLING_ARCHITECTURE.sql'), 'utf8');
    assert.match(sql, /FORCE ROW LEVEL SECURITY/);
    assert.match(sql, /forbid_status_history_mutation/);
    const api = readFileSync(resolve(process.cwd(), 'docs/SAAS_BILLING_API_SPEC.md'), 'utf8');
    assert.match(api, /PATCH \/api\/v1\/tenants\/:id\/status/);
  });
});
