import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  DEFAULT_BULK_BILLING_POLICY,
  aggregateStoreSalesVolume,
  buildMonthlyCommissionSettlement,
  buildTenantBillingSummary,
  computeCommissionBreakdown,
  computeLicenseCommissionTotals,
  computePlatformRevenueDashboard,
  evaluateCombinedBillingLock,
  getMonthDateRange,
  getPreviousUtcMonthKey,
  planBulkBillingRun,
  shouldTriggerAutoBulkBilling,
} from '../src/lib/platformRevenue';
import {
  createDraftPricingVersion,
  getPublishedVersion,
  previewPricingChangeImpact,
  seedDefaultPricingVersions,
} from '../src/lib/dynamicPricing';
import { buildTenantBillingRecords } from '../src/lib/saasBilling';
import { getCombinedUnpaidBalanceMmk, isLicenseBlocked } from '../src/lib/saas';
import type { Sale, TenantLicense } from '../src/types/erp';

function makeLicense(overrides: Partial<TenantLicense> = {}): TenantLicense {
  const now = Date.now();
  return {
    id: overrides.storeId || 'store_alpha_01',
    storeId: 'store_alpha_01',
    ownerEmail: 'alpha@example.com',
    storeName: 'Alpha Mart',
    plan: 'business',
    status: 'active',
    monthlyFee: 65_000,
    maxProducts: 10_000,
    maxUsers: 20,
    expiresAtMs: now + 30 * 86_400_000,
    createdAt: { seconds: Math.floor((now - 60 * 86_400_000) / 1000) },
    updatedAt: { seconds: Math.floor(now / 1000) },
    ...overrides,
  };
}

function makeSale(overrides: Partial<Sale> = {}): Sale {
  return {
    id: 'sale_1',
    ownerId: 'store_alpha_01',
    invoiceNo: 'INV-001',
    warehouseId: 'wh_1',
    pricingTier: 'retail',
    items: [],
    subtotal: 100_000,
    discountAmount: 0,
    taxAmount: 0,
    total: 100_000,
    totalCogs: 60_000,
    grossProfit: 40_000,
    refundedAmount: 0,
    paymentMethod: 'cash',
    status: 'completed',
    saleDate: '2026-12-10',
    ...overrides,
  };
}

test('computeCommissionBreakdown calculates bps + flat fee deterministically', () => {
  const res = computeCommissionBreakdown({
    volumeMmk: 2_000_000,
    txCount: 40,
    commissionBps: 50, // 0.50%
    flatFeeMmk: 25,
  });
  assert.equal(res.percentageCommissionMmk, 10_000);
  assert.equal(res.flatFeeTotalMmk, 1_000);
  assert.equal(res.totalCommissionMmk, 11_000);
});

test('aggregateStoreSalesVolume excludes voided sales and nets out refunds', () => {
  const sales: Sale[] = [
    makeSale({ id: 's1', saleDate: '2026-12-05', total: 500_000, refundedAmount: 100_000, status: 'partial_refund' }),
    makeSale({ id: 's2', saleDate: '2026-12-05', total: 200_000, refundedAmount: 0, status: 'completed' }),
    makeSale({ id: 's3', saleDate: '2026-12-06', total: 999_000, status: 'voided' }),
    makeSale({ id: 's4', saleDate: '2026-11-30', total: 300_000, status: 'completed' }),
  ];
  const snap = aggregateStoreSalesVolume('store_alpha_01', sales, '2026-12');
  assert.equal(snap.monthlySalesVolumeMmk, 600_000);
  assert.equal(snap.monthlyRefundsMmk, 100_000);
  assert.equal(snap.monthlyTxCount, 2);
  assert.equal(snap.dailyBuckets.length, 1);
  assert.equal(snap.dailyBuckets[0].date, '2026-12-05');
  assert.equal(snap.dailyBuckets[0].volumeMmk, 600_000);
});

test('previewPricingChangeImpact computes current and projected commission revenue', () => {
  const versions = seedDefaultPricingVersions();
  const proPub = getPublishedVersion(versions, 'pro')!;
  const draftRes = createDraftPricingVersion(versions, {
    tier: 'pro',
    label: 'Pro Q1 Commission Hike',
    monthlyFees: { ...proPub.monthlyFees, MMK: 75_000 },
    annualFees: { ...proPub.annualFees, MMK: 750_000 },
    commissionBps: 100, // 1.00%
    flatTxFeeMmk: 50,
    policy: 'EXISTING_AT_RENEWAL',
    effectiveAtMs: Date.now() + 30 * 86_400_000,
    changeSummary: 'Increase Pro commission to 100 bps + 50 Ks',
    createdBy: 'admin@example.com',
  });

  const lic = makeLicense({ storeId: 'store_pro_1', plan: 'business', monthlyFee: proPub.monthlyFees.MMK });
  const records = buildTenantBillingRecords([lic], []);

  const impact = previewPricingChangeImpact({
    candidate: draftRes.created,
    tenants: records,
    currentPublishedVersion: proPub,
    volumeByTenantId: {
      store_pro_1: { volumeMmk: 1_000_000, txCount: 20 },
    },
  });

  assert.equal(impact.affectedTenantsCount, 1);
  const expectedCurrent = computeCommissionBreakdown({
    volumeMmk: 1_000_000,
    txCount: 20,
    commissionBps: proPub.commissionBps,
    flatFeeMmk: proPub.flatTxFeeMmk,
  }).totalCommissionMmk;
  const expectedProjected = computeCommissionBreakdown({
    volumeMmk: 1_000_000,
    txCount: 20,
    commissionBps: 100,
    flatFeeMmk: 50,
  }).totalCommissionMmk;

  assert.equal(impact.currentCommissionRevenueMmk, expectedCurrent);
  assert.equal(impact.projectedCommissionRevenueMmk, expectedProjected);
  assert.equal(impact.commissionDeltaMmk, expectedProjected - expectedCurrent);
  assert.equal(impact.projectedTotalRevenueMmk, impact.projectedMonthlyRevenueMmk + expectedProjected);

  // GRANDFATHER policy leaves commission unchanged for existing tenant
  const grandfatheredImpact = previewPricingChangeImpact({
    candidate: { ...draftRes.created, policy: 'GRANDFATHER' },
    tenants: records,
    currentPublishedVersion: proPub,
    volumeByTenantId: {
      store_pro_1: { volumeMmk: 1_000_000, txCount: 20 },
    },
  });
  assert.equal(grandfatheredImpact.grandfatheredTenantsCount, 1);
  assert.equal(grandfatheredImpact.projectedCommissionRevenueMmk, expectedCurrent);
});

test('buildTenantBillingSummary and buildMonthlyCommissionSettlement produce balanced GL and idempotency', () => {
  const now = Date.UTC(2026, 11, 28);
  const versions = seedDefaultPricingVersions();
  const lic = makeLicense({ storeId: 'store_beta_01', storeName: 'Beta Shop', plan: 'business' });
  const records = buildTenantBillingRecords([lic], [], now);
  const volumeSnap = aggregateStoreSalesVolume(
    'store_beta_01',
    [makeSale({ id: 'b1', saleDate: '2026-12-20', total: 4_000_000 })],
    '2026-12',
  );

  const summary = buildTenantBillingSummary({
    record: records[0],
    versions,
    volumeSnapshot: volumeSnap,
    periodKey: '2026-12',
    nowMs: now,
  });

  assert.ok(summary.commission_accrued_mmk > 0);
  assert.equal(summary.commission_outstanding_mmk, summary.commission_accrued_mmk);
  assert.ok(summary.double_entry_accrual);
  assert.equal(summary.double_entry_accrual!.totalDebit, summary.double_entry_accrual!.totalCredit);

  const invoiced = buildMonthlyCommissionSettlement({ summary, nowMs: now, markPaid: false });
  assert.equal(invoiced.settlement.settlementId, 'stl_store_beta_01_monthly_2026-12');
  assert.equal(invoiced.settlement.idempotencyKey, 'stl_store_beta_01_monthly_2026-12');
  assert.equal(invoiced.settlement.ownerEmail, 'alpha@example.com');
  assert.equal(invoiced.settlement.status, 'invoiced');
  assert.equal(invoiced.settlement.outstandingAmountMmk, summary.commission_accrued_mmk);

  const paid = buildMonthlyCommissionSettlement({
    summary,
    nowMs: now,
    markPaid: true,
    paymentRef: 'KBZ-12345',
  });
  assert.equal(paid.settlement.settlementId, invoiced.settlement.settlementId);
  assert.equal(paid.settlement.status, 'paid');
  assert.equal(paid.settlement.outstandingAmountMmk, 0);
  assert.equal(paid.journalEntry!.totalDebit, paid.journalEntry!.totalCredit);
});

test('computePlatformRevenueDashboard totals MRR, commission, unsettled, and ranks top tenants', () => {
  const now = Date.UTC(2026, 11, 28);
  const versions = seedDefaultPricingVersions();
  const licA = makeLicense({ storeId: 'store_a', storeName: 'Store A', plan: 'business', monthlyFee: 65_000 });
  const licB = makeLicense({ storeId: 'store_b', storeName: 'Store B', plan: 'starter', monthlyFee: 25_000 });
  const records = buildTenantBillingRecords([licA, licB], [], now);

  const volumeByStoreId = {
    store_a: aggregateStoreSalesVolume('store_a', [makeSale({ saleDate: '2026-12-10', total: 1_000_000 })], '2026-12'),
    store_b: aggregateStoreSalesVolume('store_b', [makeSale({ saleDate: '2026-12-11', total: 5_000_000 })], '2026-12'),
  };

  const dash = computePlatformRevenueDashboard({
    records,
    versions,
    volumeByStoreId,
    periodKey: '2026-12',
    nowMs: now,
  });

  assert.equal(dash.subscription_mrr_mmk, 90_000);
  assert.ok(dash.commission_earned_month_mmk > 0);
  assert.equal(dash.commission_unsettled_mmk, dash.commission_earned_month_mmk);
  assert.equal(dash.total_revenue_mmk, dash.subscription_mrr_mmk + dash.commission_earned_month_mmk);
  assert.equal(dash.top_tenants_by_commission[0].tenant_id, 'store_b');
});

test('evaluateCombinedBillingLock and isLicenseBlocked enforce Past Due -> Grace -> Suspended', () => {
  const now = Date.now();
  const overdue22Days = makeLicense({
    status: 'active',
    expiresAtMs: now + 10 * 86_400_000,
    commissionOutstandingMmk: 12_000,
    unpaidBalanceDueAtMs: now - 22 * 86_400_000,
  });

  const lock = evaluateCombinedBillingLock({
    license: overdue22Days,
    subscriptionUnpaidMmk: 65_000,
    commissionOutstandingMmk: 12_000,
    daysPastDue: 22,
    nowMs: now,
  });
  assert.equal(lock.dunningStage, 'suspended');
  assert.equal(lock.lockEnforced, true);
  assert.equal(isLicenseBlocked(overdue22Days), true);

  const unpaid = getCombinedUnpaidBalanceMmk(overdue22Days);
  assert.equal(unpaid.commissionOutstandingMmk, 12_000);
  assert.equal(unpaid.totalDueMmk, 12_000);

  const graceStage = evaluateCombinedBillingLock({
    license: overdue22Days,
    subscriptionUnpaidMmk: 65_000,
    commissionOutstandingMmk: 12_000,
    daysPastDue: 10,
    nowMs: now,
  });
  assert.equal(graceStage.dunningStage, 'suspended');

  const recentGrace = makeLicense({
    status: 'active',
    expiresAtMs: now + 10 * 86_400_000,
    commissionOutstandingMmk: 12_000,
    unpaidBalanceDueAtMs: now - 5 * 86_400_000,
  });
  assert.equal(isLicenseBlocked(recentGrace), false);
});

test('firestore.rules protects commissionSettlements and allows optional commission fields on tenantLicenses', () => {
  const rulesPath = path.resolve(process.cwd(), 'firestore.rules');
  const rules = fs.readFileSync(rulesPath, 'utf8');
  assert.ok(rules.includes('function isValidCommissionSettlement('));
  assert.ok(rules.includes('match /commissionSettlements/{settlementId}'));
  assert.ok(rules.includes("existing().status != 'paid'"));
  assert.ok(rules.includes('allow delete: if false;'));
  assert.ok(rules.includes("'ownerEmail'"));
  assert.ok(rules.includes('resource != null && isStoreMember(existing().tenantId)'));
  assert.ok(rules.includes("('ownerEmail' in existing()) && existing().ownerEmail == authEmailLower()"));
  assert.ok(rules.includes('existing().tenantId == request.auth.uid'));
  assert.ok(rules.includes("'commissionOutstandingMmk'"));
  assert.ok(rules.includes("'unpaidBalanceDueAtMs'"));
  assert.ok(rules.includes('function isValidBulkBillingPolicy('));
  assert.ok(rules.includes("settingsId == 'bulkBillingPolicy'"));
});

test('getPreviousUtcMonthKey and getMonthDateRange handle year rollover and leap years strictly', () => {
  assert.equal(getPreviousUtcMonthKey(Date.UTC(2026, 11, 30)), '2026-11');
  assert.equal(getPreviousUtcMonthKey(Date.UTC(2027, 0, 1)), '2026-12');
  assert.deepEqual(getMonthDateRange('2026-11'), {
    startDate: '2026-11-01',
    endDate: '2026-11-30',
    daysInMonth: 30,
  });
  assert.deepEqual(getMonthDateRange('2026-12'), {
    startDate: '2026-12-01',
    endDate: '2026-12-31',
    daysInMonth: 31,
  });
  assert.deepEqual(getMonthDateRange('2024-02'), {
    startDate: '2024-02-01',
    endDate: '2024-02-29',
    daysInMonth: 29,
  });
});

test('selecting November on December 30 isolates November usage and preserves December arrears', () => {
  const dec30 = Date.UTC(2026, 11, 30);
  const versions = seedDefaultPricingVersions();
  const lic = makeLicense({
    storeId: 'store_nov_iso',
    storeName: 'Iso Mart',
    ownerEmail: 'iso@example.com',
    plan: 'starter',
    commissionAccruedMmk: 15_914,
    commissionPaidMmk: 0,
    commissionOutstandingMmk: 15_914,
    lastCommissionPeriod: '2026-12',
    unpaidBalanceDueAtMs: dec30 + 7 * 86_400_000,
  });
  const records = buildTenantBillingRecords([lic], [], dec30);

  const mixedSales: Sale[] = [
    makeSale({ id: 'nov_1', saleDate: '2026-11-15', total: 200_000 }),
    makeSale({ id: 'nov_2', saleDate: '2026-11-30', total: 100_000 }),
    makeSale({ id: 'dec_1', saleDate: '2026-12-01', total: 900_000 }),
    makeSale({ id: 'dec_2', saleDate: '2026-12-29', total: 500_000 }),
  ];

  // Aggregate strictly for 2026-11 -> December sales MUST be excluded
  const novSnap = aggregateStoreSalesVolume('store_nov_iso', mixedSales, '2026-11');
  assert.equal(novSnap.monthlySalesVolumeMmk, 300_000);
  assert.equal(novSnap.monthlyTxCount, 2);

  // Even without a loaded snapshot, December license cached figures must NOT leak into November
  const novEmpty = buildTenantBillingSummary({
    record: records[0],
    versions,
    volumeSnapshot: null,
    settlements: [],
    periodKey: '2026-11',
    nowMs: dec30,
  });
  assert.equal(novEmpty.commission_accrued_mmk, 0);
  assert.equal(novEmpty.monthly_sales_volume_mmk, 0);

  // With November live snapshot, summary reflects ONLY November usage
  const novSummary = buildTenantBillingSummary({
    record: records[0],
    versions,
    volumeSnapshot: novSnap,
    settlements: [],
    periodKey: '2026-11',
    nowMs: dec30,
  });
  assert.equal(novSummary.monthly_sales_volume_mmk, 300_000);
  assert.ok(novSummary.commission_accrued_mmk > 0);
  assert.equal(novSummary.daily_usage_preview.every((d) => d.date.startsWith('2026-11-')), true);

  // Issuing November must keep December's existing 15,914 Ks unpaid settlement in license totals
  const { settlement: decSettlement } = buildMonthlyCommissionSettlement({
    summary: buildTenantBillingSummary({
      record: records[0],
      versions,
      volumeSnapshot: aggregateStoreSalesVolume('store_nov_iso', mixedSales, '2026-12'),
      settlements: [],
      periodKey: '2026-12',
      nowMs: dec30,
    }),
    nowMs: dec30,
    markPaid: false,
  });
  const { settlement: novSettlement } = buildMonthlyCommissionSettlement({
    summary: novSummary,
    nowMs: dec30,
    markPaid: false,
  });
  const patch = computeLicenseCommissionTotals({
    license: lic,
    existingSettlements: [decSettlement],
    nextSettlement: novSettlement,
    summary: novSummary,
  });
  assert.equal(patch.lastCommissionPeriod, '2026-12');
  assert.equal(patch.commissionOutstandingMmk, decSettlement.totalCommissionMmk + novSettlement.totalCommissionMmk);
});

test('shouldTriggerAutoBulkBilling runs only on 1st of month in auto mode and once per period', () => {
  const autoPolicy = { ...DEFAULT_BULK_BILLING_POLICY, mode: 'auto' as const, autoEnabled: true, autoRunDay: 1 };

  // Manual mode never auto-runs even on the 1st
  assert.equal(
    shouldTriggerAutoBulkBilling({ policy: DEFAULT_BULK_BILLING_POLICY, nowMs: Date.UTC(2027, 0, 1) }).shouldRun,
    false,
  );
  // Dec 30 is not the 1st
  assert.equal(
    shouldTriggerAutoBulkBilling({ policy: autoPolicy, nowMs: Date.UTC(2026, 11, 30) }).shouldRun,
    false,
  );
  // Jan 1, 2027 triggers auto billing for previous month (2026-12)
  const trigger = shouldTriggerAutoBulkBilling({ policy: autoPolicy, nowMs: Date.UTC(2027, 0, 1) });
  assert.equal(trigger.shouldRun, true);
  assert.equal(trigger.targetPeriod, '2026-12');
  // Re-running on Jan 1 after 2026-12 completed is skipped (idempotent)
  assert.equal(
    shouldTriggerAutoBulkBilling({
      policy: { ...autoPolicy, lastAutoRunPeriod: '2026-12' },
      nowMs: Date.UTC(2027, 0, 1),
    }).shouldRun,
    false,
  );
});

test('planBulkBillingRun skips paid, existing, and zero-usage tenants strictly for chosen period', () => {
  const now = Date.UTC(2026, 11, 30);
  const versions = seedDefaultPricingVersions();
  const licEligible = makeLicense({ storeId: 't_elig', storeName: 'Eligible', ownerEmail: 'elig@example.com', plan: 'starter' });
  const licPaid = makeLicense({ storeId: 't_paid', storeName: 'Already Paid', ownerEmail: 'paid@example.com', plan: 'starter' });
  const licExisting = makeLicense({ storeId: 't_exist', storeName: 'Already Invoiced', ownerEmail: 'exist@example.com', plan: 'starter' });
  const licZero = makeLicense({ storeId: 't_zero', storeName: 'Zero Sales', ownerEmail: 'zero@example.com', plan: 'starter' });
  const records = buildTenantBillingRecords([licEligible, licPaid, licExisting, licZero], [], now);

  const volumeByStoreId = {
    t_elig: aggregateStoreSalesVolume('t_elig', [makeSale({ saleDate: '2026-11-12', total: 500_000 })], '2026-11'),
    t_paid: aggregateStoreSalesVolume('t_paid', [makeSale({ saleDate: '2026-11-12', total: 500_000 })], '2026-11'),
    t_exist: aggregateStoreSalesVolume('t_exist', [makeSale({ saleDate: '2026-11-12', total: 500_000 })], '2026-11'),
    t_zero: aggregateStoreSalesVolume('t_zero', [makeSale({ saleDate: '2026-12-12', total: 900_000 })], '2026-11'),
  };

  const paidExisting = buildMonthlyCommissionSettlement({
    summary: buildTenantBillingSummary({ record: records[1], versions, volumeSnapshot: volumeByStoreId.t_paid, periodKey: '2026-11', nowMs: now }),
    nowMs: now,
    markPaid: true,
    paymentRef: 'PAID-REF',
  }).settlement;
  const invExisting = buildMonthlyCommissionSettlement({
    summary: buildTenantBillingSummary({ record: records[2], versions, volumeSnapshot: volumeByStoreId.t_exist, periodKey: '2026-11', nowMs: now }),
    nowMs: now,
    markPaid: false,
  }).settlement;

  const plan = planBulkBillingRun({
    records,
    versions,
    volumeByStoreId,
    settlements: [paidExisting, invExisting],
    periodKey: '2026-11',
    skipZeroCommission: true,
    skipAlreadyIssued: true,
    nowMs: now,
  });

  assert.equal(plan.periodKey, '2026-11');
  assert.equal(plan.toIssue.length, 1);
  assert.equal(plan.toIssue[0].tenantId, 't_elig');
  assert.equal(plan.toIssue[0].ownerEmail, 'elig@example.com');
  assert.equal(plan.skippedPaid.length, 1);
  assert.equal(plan.skippedExisting.length, 1);
  assert.equal(plan.skippedZero.length, 1);
  assert.ok(plan.totalCommissionMmk > 0);
});
