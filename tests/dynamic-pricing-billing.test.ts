import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import {
  BILLING_GATEWAY_ADAPTERS,
  applyCouponDiscount,
  approvePricingVersion,
  assertBalancedSaaSJournal,
  buildCreditNote,
  buildSaaSJournalEntry,
  buildTenantPriceSnapshotsForPublish,
  createDraftPricingVersion,
  discardDraftPricingVersion,
  previewPricingChangeImpact,
  publishPricingVersion,
  recordPricingImpactReview,
  resolveEffectivePlanPrice,
  restoreBaselineAsNewDraft,
  rollbackPricingVersion,
  schedulePricingVersion,
  seedDefaultPricingVersions,
  validateCoupon,
  type PricingCoupon,
  type SubscriptionPriceSnapshot,
  type TenantNegotiatedPrice,
} from '../src/lib/dynamicPricing';
import { buildTenantBillingRecords } from '../src/lib/saasBilling';
import type { TenantLicense } from '../src/types/erp';

const BASE_MS = Date.UTC(2026, 5, 1);

function makeSampleTenants() {
  const licenses: TenantLicense[] = [
    {
      id: 'lic_pro_1',
      storeId: 'store_pro_1',
      storeName: 'Golden Tea House',
      ownerEmail: 'owner1@example.com',
      plan: 'business',
      status: 'active',
      monthlyFee: 65_000,
      maxProducts: 10_000,
      maxUsers: 20,
      syncEnabled: true,
      expiresAtMs: BASE_MS + 30 * 86_400_000,
      createdAt: BASE_MS - 60 * 86_400_000,
      updatedAt: BASE_MS,
    },
    {
      id: 'lic_pro_2',
      storeId: 'store_pro_2',
      storeName: 'Metro Pharmacy',
      ownerEmail: 'owner2@example.com',
      plan: 'business',
      status: 'active',
      monthlyFee: 65_000,
      maxProducts: 10_000,
      maxUsers: 20,
      syncEnabled: true,
      expiresAtMs: BASE_MS + 15 * 86_400_000,
      createdAt: BASE_MS - 90 * 86_400_000,
      updatedAt: BASE_MS,
    },
    {
      id: 'lic_ent_1',
      storeId: 'store_ent_1',
      storeName: 'Yangon Bulk Mart',
      ownerEmail: 'ent@example.com',
      plan: 'enterprise',
      status: 'active',
      monthlyFee: 180_000,
      maxProducts: 1_000_000,
      maxUsers: 500,
      syncEnabled: true,
      expiresAtMs: BASE_MS + 60 * 86_400_000,
      createdAt: BASE_MS - 120 * 86_400_000,
      updatedAt: BASE_MS,
    },
  ];
  return buildTenantBillingRecords(licenses, [], BASE_MS);
}

test('strict pricing workflow: draft -> preview impact -> approve -> schedule -> publish, and rollback creates new draft', () => {
  const tenants = makeSampleTenants();
  const seed = seedDefaultPricingVersions(BASE_MS);
  const v1Pro = seed.find((v) => v.tier === 'pro')!;
  assert.equal(v1Pro.versionNumber, 1);
  assert.equal(v1Pro.monthlyFees.MMK, 65_000);

  const draftRes = createDraftPricingVersion(seed, {
    tier: 'pro',
    label: 'Pro v2 Q3',
    monthlyFees: { MMK: 75_000, USD: 34, THB: 1150, SGD: 45 },
    annualFees: { MMK: 750_000, USD: 340, THB: 11500, SGD: 450 },
    commissionBps: 45,
    flatTxFeeMmk: 25,
    maxProducts: 15_000,
    maxUsers: 25,
    durationDays: 30,
    policy: 'EXISTING_AT_RENEWAL',
    effectiveAtMs: BASE_MS + 30 * 86_400_000,
    changeSummary: 'Expand included cloud warehouse sync.',
    createdBy: 'admin@test.io',
    nowMs: BASE_MS + 1000,
  });
  assert.equal(draftRes.created.status, 'draft');
  assert.equal(draftRes.created.durationDays, 30);
  assert.equal(draftRes.created.featureFlags.maxProducts, 15_000);
  assert.equal(draftRes.created.featureFlags.maxUsers, 25);

  // Skipping steps must fail
  assert.equal(
    approvePricingVersion(draftRes.versions, {
      versionId: draftRes.created.versionId,
      actor: 'admin@test.io',
      approvalRef: 'FIN-2026-01',
      nowMs: BASE_MS + 1100,
    }).ok,
    false,
  );
  assert.equal(
    schedulePricingVersion(draftRes.versions, {
      versionId: draftRes.created.versionId,
      scheduledPublishAtMs: BASE_MS + 14 * 86_400_000,
      actor: 'admin@test.io',
      approvalRef: 'FIN-2026-01',
      nowMs: BASE_MS + 1100,
    }).ok,
    false,
  );
  assert.equal(
    publishPricingVersion(draftRes.versions, {
      versionId: draftRes.created.versionId,
      actor: 'admin@test.io',
      approvalRef: 'FIN-2026-01',
      nowMs: BASE_MS + 1100,
    }).ok,
    false,
  );

  // Step 2: Preview Impact
  const impact = previewPricingChangeImpact({ candidate: draftRes.created, tenants, nowMs: BASE_MS + 1200 });
  const impactRes = recordPricingImpactReview(draftRes.versions, {
    versionId: draftRes.created.versionId,
    actor: 'admin@test.io',
    impact,
    nowMs: BASE_MS + 1200,
  });
  assert.equal(impactRes.ok, true);
  assert.equal(impactRes.reviewed.status, 'impact_reviewed');

  // Cannot publish directly from impact_reviewed without approval
  assert.equal(
    publishPricingVersion(impactRes.versions, {
      versionId: draftRes.created.versionId,
      actor: 'admin@test.io',
      approvalRef: 'FIN-2026-01',
      nowMs: BASE_MS + 1300,
    }).ok,
    false,
  );

  // Step 3: Approve requires approvalRef
  assert.equal(
    approvePricingVersion(impactRes.versions, {
      versionId: draftRes.created.versionId,
      actor: 'admin@test.io',
      approvalRef: '',
      nowMs: BASE_MS + 1400,
    }).ok,
    false,
  );
  const approveRes = approvePricingVersion(impactRes.versions, {
    versionId: draftRes.created.versionId,
    actor: 'admin@test.io',
    approvalRef: 'FIN-2026-01',
    nowMs: BASE_MS + 1400,
  });
  assert.equal(approveRes.ok, true);
  assert.equal(approveRes.approved.status, 'approved');

  // Schedule requires future date
  const badSched = schedulePricingVersion(approveRes.versions, {
    versionId: draftRes.created.versionId,
    scheduledPublishAtMs: BASE_MS + 1000,
    actor: 'admin@test.io',
    approvalRef: 'FIN-2026-01',
    nowMs: BASE_MS + 1500,
  });
  assert.equal(badSched.ok, false);

  const schedRes = schedulePricingVersion(approveRes.versions, {
    versionId: draftRes.created.versionId,
    scheduledPublishAtMs: BASE_MS + 14 * 86_400_000,
    actor: 'admin@test.io',
    approvalRef: 'FIN-2026-01',
    nowMs: BASE_MS + 2000,
  });
  assert.equal(schedRes.ok, true);
  assert.equal(schedRes.scheduled.status, 'scheduled');

  // Step 4: Publish archives prior published version & generates per-tenant locked snapshots
  const pubRes = publishPricingVersion(schedRes.versions, {
    versionId: draftRes.created.versionId,
    actor: 'admin@test.io',
    approvalRef: 'FIN-2026-01',
    nowMs: BASE_MS + 3000,
  });
  assert.equal(pubRes.ok, true);
  assert.equal(pubRes.archivedVersionId, v1Pro.versionId);

  const snaps = buildTenantPriceSnapshotsForPublish({
    published: pubRes.published,
    tenants,
    nowMs: BASE_MS + 3000,
  });
  assert.equal(snaps.length, 2);
  assert.equal(snaps[0].lockedFee, 65_000);
  assert.equal(snaps[0].policy, 'EXISTING_AT_RENEWAL');

  // Original v1 snapshot remains completely unchanged & archived
  const preservedV1 = pubRes.versions.find((v) => v.versionId === v1Pro.versionId)!;
  assert.equal(preservedV1.status, 'archived');
  assert.equal(preservedV1.monthlyFees.MMK, 65_000);

  // Rollback creates v3 as a brand-new DRAFT referencing v1 (never overwrites v2 or publishes directly)
  const rbRes = rollbackPricingVersion(pubRes.versions, {
    targetVersionId: v1Pro.versionId,
    actor: 'admin@test.io',
    reason: 'Revert pending merchant feedback',
    nowMs: BASE_MS + 4000,
  });
  assert.equal(rbRes.ok, true);
  assert.equal(rbRes.created.versionNumber, 3);
  assert.equal(rbRes.created.status, 'draft');
  assert.equal(rbRes.created.rollbackFromVersionId, v1Pro.versionId);
  assert.equal(rbRes.created.monthlyFees.MMK, 65_000);
  assert.equal(rbRes.versions.find((v) => v.versionId === draftRes.created.versionId)?.status, 'published');

  // Restore baseline creates a new draft without overwriting published/archived versions
  const baselineRes = restoreBaselineAsNewDraft(rbRes.versions, {
    tier: 'pro',
    actor: 'admin@test.io',
    nowMs: BASE_MS + 5000,
  });
  assert.equal(baselineRes.created.status, 'draft');
  assert.equal(baselineRes.created.versionNumber, 4);
  assert.equal(baselineRes.versions.find((v) => v.versionId === draftRes.created.versionId)?.status, 'published');
});

test('price resolution hierarchy honors negotiated Enterprise > grandfathered snapshot > region override > coupon', () => {
  const seed = seedDefaultPricingVersions(BASE_MS);
  const tenants = makeSampleTenants();
  const draft = createDraftPricingVersion(seed, {
    tier: 'pro',
    monthlyFees: { MMK: 80_000, USD: 39, THB: 1290, SGD: 49 },
    annualFees: { MMK: 800_000, USD: 390, THB: 12900, SGD: 490 },
    commissionBps: 40,
    flatTxFeeMmk: 20,
    policy: 'EXISTING_AT_RENEWAL',
    effectiveAtMs: BASE_MS + 30 * 86_400_000,
    changeSummary: 'Pro rate update',
    createdBy: 'admin',
    nowMs: BASE_MS,
  });
  const impact = previewPricingChangeImpact({ candidate: draft.created, tenants, nowMs: BASE_MS });
  const reviewed = recordPricingImpactReview(draft.versions, {
    versionId: draft.created.versionId,
    actor: 'admin',
    impact,
    nowMs: BASE_MS,
  });
  assert.equal(reviewed.ok, true);
  const approved = approvePricingVersion(reviewed.versions, {
    versionId: draft.created.versionId,
    actor: 'admin',
    approvalRef: 'APR-1',
    nowMs: BASE_MS,
  });
  assert.equal(approved.ok, true);
  const pub = publishPricingVersion(approved.versions, {
    versionId: draft.created.versionId,
    actor: 'admin',
    approvalRef: 'APR-1',
    nowMs: BASE_MS,
  });
  assert.equal(pub.ok, true);

  const snapshot: SubscriptionPriceSnapshot = {
    snapshotId: 'snap_1',
    tenantId: 'store_pro_1',
    tier: 'pro',
    versionId: 'pv_pro_v1',
    versionNumber: 1,
    currency: 'MMK',
    cycle: 'monthly',
    lockedFee: 65_000,
    lockedCommissionBps: 50,
    lockedFlatTxFee: 25,
    policy: 'GRANDFATHER',
    lockedAtMs: BASE_MS - 30 * 86_400_000,
    renewalAtMs: BASE_MS + 20 * 86_400_000,
    negotiatedContractRef: null,
    grandfathered: true,
  };

  // Grandfathered snapshot protects existing tenant
  const locked = resolveEffectivePlanPrice({
    versions: pub.versions,
    tier: 'pro',
    cycle: 'monthly',
    currency: 'MMK',
    snapshot,
    nowMs: BASE_MS,
  });
  assert.equal(locked.source, 'grandfathered');
  assert.equal(locked.finalFee, 65_000);

  // Negotiated contract beats everything
  const negotiated: TenantNegotiatedPrice = {
    tenantId: 'store_pro_1',
    businessName: 'Golden Tea House',
    tier: 'pro',
    currency: 'USD',
    monthlyFee: 25,
    annualFee: 250,
    commissionBps: 20,
    flatTxFee: 0,
    contractRef: 'ENT-NEG-99',
    validFromMs: BASE_MS - 1000,
    validUntilMs: BASE_MS + 365 * 86_400_000,
    approvedBy: 'cfo@platform.io',
    notes: 'Multi-branch discount',
  };
  const custom = resolveEffectivePlanPrice({
    versions: pub.versions,
    tier: 'pro',
    cycle: 'monthly',
    currency: 'MMK',
    snapshot,
    negotiated,
    nowMs: BASE_MS,
  });
  assert.equal(custom.source, 'negotiated');
  assert.equal(custom.currency, 'USD');
  assert.equal(custom.finalFee, 25);

  // Region override for new tenant in SG
  const regional = resolveEffectivePlanPrice({
    versions: seed,
    tier: 'pro',
    cycle: 'monthly',
    currency: 'SGD',
    region: 'SG',
    nowMs: BASE_MS,
  });
  assert.equal(regional.source, 'region_override');
  assert.equal(regional.currency, 'SGD');
  assert.equal(regional.finalFee, 39);
});

test('coupon validation enforces expiry, redemption cap, and tier eligibility', () => {
  const coupon: PricingCoupon = {
    code: 'WELCOME20',
    label: '20% Off',
    discountType: 'percent',
    discountValue: 20,
    currency: 'MMK',
    eligibleTiers: ['basic', 'pro'],
    maxRedemptions: 5,
    usedCount: 2,
    expiresAtMs: BASE_MS + 86_400_000,
    active: true,
    createdBy: 'admin',
    createdAtMs: BASE_MS,
  };

  assert.equal(validateCoupon(coupon, 'pro', BASE_MS).valid, true);
  assert.equal(validateCoupon(coupon, 'free', BASE_MS).valid, false);
  assert.equal(validateCoupon({ ...coupon, usedCount: 5 }, 'pro', BASE_MS).valid, false);
  assert.equal(validateCoupon(coupon, 'pro', BASE_MS + 2 * 86_400_000).valid, false);

  const applied = applyCouponDiscount(65_000, coupon, 'pro', BASE_MS);
  assert.equal(applied.discountAmount, 13_000);
  assert.equal(applied.netAmount, 52_000);
  assert.equal(applied.appliedCode, 'WELCOME20');

  const fixedCap = applyCouponDiscount(10_000, { ...coupon, discountType: 'fixed', discountValue: 50_000 }, 'basic', BASE_MS);
  assert.equal(fixedCap.discountAmount, 10_000);
  assert.equal(fixedCap.netAmount, 0);
});

test('financial impact preview accurately separates affected vs grandfathered tenants', () => {
  const tenants = makeSampleTenants();
  const seed = seedDefaultPricingVersions(BASE_MS);
  const candidate = createDraftPricingVersion(seed, {
    tier: 'pro',
    monthlyFees: { MMK: 75_000, USD: 34, THB: 1150, SGD: 45 },
    annualFees: { MMK: 750_000, USD: 340, THB: 11500, SGD: 450 },
    commissionBps: 45,
    flatTxFeeMmk: 25,
    policy: 'EXISTING_AT_RENEWAL',
    effectiveAtMs: BASE_MS + 30 * 86_400_000,
    changeSummary: 'Rate increase',
    createdBy: 'admin',
    nowMs: BASE_MS,
  }).created;

  const impactRenew = previewPricingChangeImpact({ candidate, tenants, nowMs: BASE_MS });
  assert.equal(impactRenew.totalTierTenants, 2);
  assert.equal(impactRenew.affectedTenantsCount, 2);
  assert.equal(impactRenew.grandfatheredTenantsCount, 0);
  assert.equal(impactRenew.currentMonthlyRevenueMmk, 130_000);
  assert.equal(impactRenew.projectedMonthlyRevenueMmk, 150_000);
  assert.equal(impactRenew.monthlyDeltaMmk, 20_000);

  const impactGrandfather = previewPricingChangeImpact({
    candidate: { ...candidate, policy: 'GRANDFATHER' },
    tenants,
    nowMs: BASE_MS,
  });
  assert.equal(impactGrandfather.affectedTenantsCount, 0);
  assert.equal(impactGrandfather.grandfatheredTenantsCount, 2);
  assert.equal(impactGrandfather.monthlyDeltaMmk, 0);
});

test('double-entry SaaS ledger balances every event type and throws on imbalance', () => {
  const types = [
    'SUBSCRIPTION_INVOICE',
    'SUBSCRIPTION_PAYMENT',
    'PRORATION_CREDIT',
    'COMMISSION_ACCRUAL',
    'MERCHANT_SETTLEMENT',
    'INVOICE_REFUND',
    'CREDIT_NOTE',
  ] as const;

  for (const eventType of types) {
    const entry = buildSaaSJournalEntry({
      eventType,
      tenantId: 'store_pro_1',
      referenceId: `REF-${eventType}`,
      amount: 65_000,
      gatewayFee: eventType === 'SUBSCRIPTION_PAYMENT' ? 1_950 : 0,
      currency: 'MMK',
      nowMs: BASE_MS,
    });
    assert.equal(entry.totalDebit, 65_000);
    assert.equal(entry.totalCredit, 65_000);
  }

  assert.throws(() =>
    assertBalancedSaaSJournal([
      { accountCode: '1200', accountName: 'AR', debit: 100, credit: 0, memo: 'bad' },
      { accountCode: '4100', accountName: 'Rev', debit: 0, credit: 99, memo: 'bad' },
    ]),
  );

  assert.throws(() =>
    assertBalancedSaaSJournal([
      { accountCode: '1200', accountName: 'AR', debit: 50, credit: 50, memo: 'dual' },
    ]),
  );

  const cn = buildCreditNote({
    originalInvoiceNo: 'INV-2026-0001',
    tenantId: 'store_pro_1',
    amount: 10_000,
    currency: 'MMK',
    reason: 'Service downtime credit',
    issuedBy: 'admin@platform.io',
    nowMs: BASE_MS,
  });
  assert.ok(cn.creditNote.creditNoteNo.startsWith('CN-'));
  assert.equal(cn.journalEntry.totalDebit, 10_000);
  assert.equal(cn.journalEntry.totalCredit, 10_000);
});

test('gateway adapter registry defines Stripe, KBZPay, and WavePay without embedding secrets', () => {
  for (const key of ['stripe', 'kbzpay', 'wavepay'] as const) {
    const spec = BILLING_GATEWAY_ADAPTERS[key];
    assert.ok(spec.webhookSignatureHeader.length > 0);
    assert.ok(spec.idempotencyHeader.length > 0);
    assert.ok(spec.serverEnvPrefix.endsWith('_'));
    assert.equal('secretKey' in spec, false);
  }
});

test('SQL migration 002 enforces FORCE RLS, immutability triggers, and deferred balance check', () => {
  const sql = readFileSync(join(process.cwd(), 'migrations', '002_dynamic_pricing_and_ledger.sql'), 'utf8');
  assert.match(sql, /pricing_plan_versions/);
  assert.match(sql, /subscription_price_snapshots/);
  assert.match(sql, /saas_ledger_entries/);
  assert.match(sql, /saas_ledger_lines/);
  assert.match(sql, /credit_notes/);
  assert.match(sql, /FORCE\s+ROW\s+LEVEL\s+SECURITY/);
  assert.match(sql, /DEFERRABLE\s+INITIALLY\s+DEFERRED/);
  assert.match(sql, /trg_protect_published_pricing_version/);
  assert.match(sql, /trg_sle_immutable/);
  assert.match(sql, /trg_credit_notes_immutable/);
});

test('firestore.rules enforces dynamic pricing workflow transitions and immutable snapshots/audit logs', () => {
  const rules = readFileSync(join(process.cwd(), 'firestore.rules'), 'utf8');
  assert.match(rules, /match \/pricingVersions\/\{versionId\}/);
  assert.match(rules, /match \/subscriptionPriceSnapshots\/\{snapshotId\}/);
  assert.match(rules, /match \/pricingAuditLogs\/\{logId\}/);
  assert.match(rules, /function isValidPricingTransition/);
  assert.match(rules, /existing\(\)\.status in \['draft', 'impact_reviewed'\]/);
  assert.match(rules, /allow update, delete: if false;/);
});

test('discardDraftPricingVersion only allows deleting draft and impact_reviewed versions, and tracks publishedBy', () => {
  const tenants = makeSampleTenants();
  const seed = seedDefaultPricingVersions(BASE_MS);
  const v1Pro = seed.find((v) => v.tier === 'pro')!;

  // Cannot discard published baseline
  assert.equal(
    discardDraftPricingVersion(seed, { versionId: v1Pro.versionId, actor: 'admin@test.io', nowMs: BASE_MS }).ok,
    false,
  );

  // Create draft -> discard succeeds
  const d1 = createDraftPricingVersion(seed, {
    tier: 'pro',
    label: 'Disposable Draft',
    monthlyFees: { MMK: 70_000, USD: 32, THB: 1090, SGD: 42 },
    annualFees: { MMK: 700_000, USD: 320, THB: 10900, SGD: 420 },
    commissionBps: 50,
    flatTxFeeMmk: 25,
    policy: 'NEW_CUSTOMERS_ONLY',
    effectiveAtMs: BASE_MS + 86_400_000,
    changeSummary: 'Testing draft discard',
    createdBy: 'admin@test.io',
    nowMs: BASE_MS + 1000,
  });
  assert.equal(d1.created.publishedBy, null);
  const delDraft = discardDraftPricingVersion(d1.versions, {
    versionId: d1.created.versionId,
    actor: 'admin@test.io',
    reason: 'Wrong tier amount',
    nowMs: BASE_MS + 2000,
  });
  assert.equal(delDraft.ok, true);
  assert.equal(delDraft.audit.action, 'DRAFT_DISCARDED');
  assert.equal(delDraft.versions.some((v) => v.versionId === d1.created.versionId), false);
  // Active baseline remains untouched
  assert.equal(delDraft.versions.find((v) => v.versionId === v1Pro.versionId)?.status, 'published');

  // Create draft -> impact_reviewed -> discard succeeds
  const d2 = createDraftPricingVersion(seed, {
    tier: 'pro',
    label: 'Reviewed Draft',
    monthlyFees: { MMK: 72_000, USD: 33, THB: 1120, SGD: 43 },
    annualFees: { MMK: 720_000, USD: 330, THB: 11200, SGD: 430 },
    commissionBps: 45,
    flatTxFeeMmk: 25,
    policy: 'EXISTING_AT_RENEWAL',
    effectiveAtMs: BASE_MS + 86_400_000,
    changeSummary: 'Will discard after review',
    createdBy: 'admin@test.io',
    nowMs: BASE_MS + 3000,
  });
  const imp = previewPricingChangeImpact({ candidate: d2.created, tenants, nowMs: BASE_MS + 3100 });
  const rev = recordPricingImpactReview(d2.versions, {
    versionId: d2.created.versionId,
    actor: 'admin@test.io',
    impact: imp,
    nowMs: BASE_MS + 3200,
  });
  assert.equal(rev.ok, true);
  const delReviewed = discardDraftPricingVersion(rev.versions, {
    versionId: d2.created.versionId,
    actor: 'admin@test.io',
    nowMs: BASE_MS + 3300,
  });
  assert.equal(delReviewed.ok, true);

  // Approved, Scheduled, Published, Archived CANNOT be discarded
  const apr = approvePricingVersion(rev.versions, {
    versionId: d2.created.versionId,
    actor: 'admin@test.io',
    approvalRef: 'FIN-DEL-TEST',
    nowMs: BASE_MS + 4000,
  });
  assert.equal(apr.ok, true);
  assert.equal(
    discardDraftPricingVersion(apr.versions, { versionId: d2.created.versionId, actor: 'admin@test.io' }).ok,
    false,
  );
  const pub = publishPricingVersion(apr.versions, {
    versionId: d2.created.versionId,
    actor: 'owner@test.io',
    approvalRef: 'FIN-DEL-TEST',
    nowMs: BASE_MS + 5000,
  });
  assert.equal(pub.ok, true);
  assert.equal(pub.published.publishedBy, 'owner@test.io');
  assert.equal(
    discardDraftPricingVersion(pub.versions, { versionId: d2.created.versionId, actor: 'admin@test.io' }).ok,
    false,
  );
  assert.equal(
    discardDraftPricingVersion(pub.versions, { versionId: v1Pro.versionId, actor: 'admin@test.io' }).ok,
    false,
  );
});
