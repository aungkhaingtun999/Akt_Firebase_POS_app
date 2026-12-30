import { BILLING_TIERS, BILLING_TIER_ORDER, type BillingGateway, type BillingTier, type TenantBillingRecord } from './saasBilling.ts';
import { SAAS_PLANS, type SaasPlanConfig } from './saas.ts';
import type { CurrencyCode, SubscriptionPlan } from '../types/erp.ts';

// ============================================================================
// 1. Display Currency Helper (extends app CurrencyCode safely for regional tiers)
// ============================================================================

export type BillingDisplayCurrency = CurrencyCode | 'SGD';

export const BILLING_CURRENCIES: BillingDisplayCurrency[] = ['MMK', 'USD', 'THB', 'SGD'];

export function formatBillingCurrency(amount: number, currency: BillingDisplayCurrency): string {
  const safe = Number.isFinite(amount) ? amount : 0;
  if (currency === 'MMK') {
    return `${Math.round(safe).toLocaleString('en-US')} Ks`;
  }
  if (currency === 'THB') {
    return `฿${safe.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  }
  if (currency === 'SGD') {
    return `S$${safe.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  }
  return `$${safe.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

// ============================================================================
// 2. Versioned Dynamic Pricing Model & Price Change Policies
// ============================================================================

export type PricingVersionStatus =
  | 'draft'
  | 'impact_reviewed'
  | 'approved'
  | 'scheduled'
  | 'published'
  | 'archived';

export type PriceChangePolicy =
  | 'NEW_CUSTOMERS_ONLY'
  | 'EXISTING_AT_RENEWAL'
  | 'GRANDFATHER'
  | 'SCHEDULED';

export const PRICE_CHANGE_POLICY_META: Record<
  PriceChangePolicy,
  { label: string; description: string; requiresNotice: boolean; defaultNoticeDays: number }
> = {
  NEW_CUSTOMERS_ONLY: {
    label: 'New Customers Only',
    description: 'Applies strictly to newly onboarded tenants; all existing contracts stay locked.',
    requiresNotice: false,
    defaultNoticeDays: 0,
  },
  EXISTING_AT_RENEWAL: {
    label: 'Existing at Next Renewal',
    description: 'Preserves current contract price until the tenant’s next billing cycle renewal.',
    requiresNotice: true,
    defaultNoticeDays: 30,
  },
  GRANDFATHER: {
    label: 'Grandfather Pricing',
    description: 'Permanently preserves signed contractual price for existing active tenants.',
    requiresNotice: false,
    defaultNoticeDays: 0,
  },
  SCHEDULED: {
    label: 'Scheduled Price Change',
    description: 'Takes effect on a specified future date after advance notification & approval.',
    requiresNotice: true,
    defaultNoticeDays: 30,
  },
};

export interface PricingRegionOverride {
  region: string;
  currency: BillingDisplayCurrency;
  monthlyFee: number;
  annualFee: number;
  commissionBps: number;
  flatTxFee: number;
}

export interface PricingFeatureFlags {
  maxProducts: number;
  maxUsers: number;
  includedTxPerMonth: number;
  fifoInventory: boolean;
  makerChecker: boolean;
  doubleEntryGl: boolean;
  multiWarehouse: boolean;
  customApiWebhooks: boolean;
  ssoRetention: boolean;
  prioritySupport: boolean;
}

export interface PricingImpactSummary {
  affectedTenantsCount: number;
  grandfatheredTenantsCount: number;
  currentMonthlyRevenueMmk: number;
  projectedMonthlyRevenueMmk: number;
  monthlyDeltaMmk: number;
  monthlyDeltaPct: number;
  currentCommissionRevenueMmk?: number;
  projectedCommissionRevenueMmk?: number;
  commissionDeltaMmk?: number;
  currentTotalRevenueMmk?: number;
  projectedTotalRevenueMmk?: number;
}

export interface PricingPlanVersion {
  versionId: string;
  versionNumber: number;
  tier: BillingTier;
  status: PricingVersionStatus;
  label: string;
  monthlyFees: Record<BillingDisplayCurrency, number>;
  annualFees: Record<BillingDisplayCurrency, number>;
  regionOverrides: PricingRegionOverride[];
  featureFlags: PricingFeatureFlags;
  commissionBps: number;
  flatTxFeeMmk: number;
  durationDays: number;
  policy: PriceChangePolicy;
  effectiveAtMs: number;
  scheduledPublishAtMs: number | null;
  impactReviewedAtMs: number | null;
  impactReviewedBy: string | null;
  impactSummary: PricingImpactSummary | null;
  approvalRef: string | null;
  approvedAtMs: number | null;
  approvedBy: string | null;
  changeSummary: string;
  rollbackFromVersionId: string | null;
  createdBy: string;
  createdAtMs: number;
  publishedAtMs: number | null;
  publishedBy?: string | null;
}

export interface PricingCoupon {
  code: string;
  label: string;
  discountType: 'percent' | 'fixed';
  discountValue: number;
  currency: BillingDisplayCurrency;
  eligibleTiers: BillingTier[];
  maxRedemptions: number;
  usedCount: number;
  expiresAtMs: number;
  active: boolean;
  createdBy: string;
  createdAtMs: number;
}

export interface TenantNegotiatedPrice {
  tenantId: string;
  businessName: string;
  tier: BillingTier;
  currency: BillingDisplayCurrency;
  monthlyFee: number;
  annualFee: number;
  commissionBps: number;
  flatTxFee: number;
  contractRef: string;
  validFromMs: number;
  validUntilMs: number;
  approvedBy: string;
  notes: string;
}

export interface SubscriptionPriceSnapshot {
  snapshotId: string;
  tenantId: string;
  tier: BillingTier;
  versionId: string;
  versionNumber: number;
  currency: BillingDisplayCurrency;
  cycle: 'monthly' | 'annual';
  lockedFee: number;
  lockedCommissionBps: number;
  lockedFlatTxFee: number;
  policy: PriceChangePolicy;
  lockedAtMs: number;
  renewalAtMs: number;
  negotiatedContractRef: string | null;
  grandfathered: boolean;
}

export interface PriceChangeNotice {
  noticeId: string;
  versionId: string;
  tenantId: string;
  businessName: string;
  currentFee: number;
  newFee: number;
  currency: BillingDisplayCurrency;
  deltaAmount: number;
  policy: PriceChangePolicy;
  effectiveAtMs: number;
  status: 'pending_approval' | 'notified' | 'accepted' | 'grandfathered' | 'declined';
  notifiedAtMs: number | null;
  acceptedAtMs: number | null;
  acceptedBy: string | null;
}

export interface PricingAuditEntry {
  id: string;
  action:
    | 'DRAFT_CREATED'
    | 'BASELINE_RESTORED_DRAFT'
    | 'IMPACT_REVIEWED'
    | 'VERSION_APPROVED'
    | 'VERSION_SCHEDULED'
    | 'VERSION_PUBLISHED'
    | 'VERSION_ARCHIVED'
    | 'VERSION_ROLLBACK_CREATED'
    | 'DRAFT_DISCARDED'
    | 'COUPON_CREATED'
    | 'COUPON_TOGGLED'
    | 'NEGOTIATED_PRICE_SAVED'
    | 'NOTICE_ACCEPTED'
    | 'CREDIT_NOTE_ISSUED'
    | 'COMMISSION_INVOICED'
    | 'COMMISSION_SETTLED';
  actor: string;
  versionId: string | null;
  summary: string;
  occurredAtMs: number;
}

// ============================================================================
// 3. Default Immutable Seed Versions (v1 Baseline — Aligned with BILLING_TIERS)
// ============================================================================

const DEFAULT_CURRENCY_FEES: Record<
  BillingTier,
  {
    monthly: Record<BillingDisplayCurrency, number>;
    annual: Record<BillingDisplayCurrency, number>;
    flags: PricingFeatureFlags;
  }
> = {
  free: {
    monthly: { MMK: 0, USD: 0, THB: 0, SGD: 0 },
    annual: { MMK: 0, USD: 0, THB: 0, SGD: 0 },
    flags: {
      maxProducts: BILLING_TIERS.free.maxProducts,
      maxUsers: BILLING_TIERS.free.maxUsers,
      includedTxPerMonth: BILLING_TIERS.free.includedTxPerMonth,
      fifoInventory: false,
      makerChecker: false,
      doubleEntryGl: false,
      multiWarehouse: false,
      customApiWebhooks: false,
      ssoRetention: false,
      prioritySupport: false,
    },
  },
  basic: {
    monthly: { MMK: 25_000, USD: 12, THB: 420, SGD: 16 },
    annual: { MMK: 250_000, USD: 120, THB: 4_200, SGD: 160 },
    flags: {
      maxProducts: BILLING_TIERS.basic.maxProducts,
      maxUsers: BILLING_TIERS.basic.maxUsers,
      includedTxPerMonth: BILLING_TIERS.basic.includedTxPerMonth,
      fifoInventory: true,
      makerChecker: false,
      doubleEntryGl: false,
      multiWarehouse: false,
      customApiWebhooks: false,
      ssoRetention: false,
      prioritySupport: false,
    },
  },
  pro: {
    monthly: { MMK: 65_000, USD: 29, THB: 990, SGD: 39 },
    annual: { MMK: 650_000, USD: 290, THB: 9_900, SGD: 390 },
    flags: {
      maxProducts: BILLING_TIERS.pro.maxProducts,
      maxUsers: BILLING_TIERS.pro.maxUsers,
      includedTxPerMonth: BILLING_TIERS.pro.includedTxPerMonth,
      fifoInventory: true,
      makerChecker: true,
      doubleEntryGl: true,
      multiWarehouse: true,
      customApiWebhooks: false,
      ssoRetention: false,
      prioritySupport: true,
    },
  },
  enterprise: {
    monthly: { MMK: 180_000, USD: 89, THB: 2_990, SGD: 119 },
    annual: { MMK: 1_800_000, USD: 890, THB: 29_900, SGD: 1_190 },
    flags: {
      maxProducts: BILLING_TIERS.enterprise.maxProducts,
      maxUsers: BILLING_TIERS.enterprise.maxUsers,
      includedTxPerMonth: BILLING_TIERS.enterprise.includedTxPerMonth,
      fifoInventory: true,
      makerChecker: true,
      doubleEntryGl: true,
      multiWarehouse: true,
      customApiWebhooks: true,
      ssoRetention: true,
      prioritySupport: true,
    },
  },
};

export function seedDefaultPricingVersions(baseTimeMs: number = Date.UTC(2026, 0, 1)): PricingPlanVersion[] {
  return BILLING_TIER_ORDER.map((tier) => {
    const spec = BILLING_TIERS[tier];
    const preset = DEFAULT_CURRENCY_FEES[tier];
    return {
      versionId: `pv_${tier}_v1`,
      versionNumber: 1,
      tier,
      status: 'published',
      label: `${spec.label} Standard v1`,
      monthlyFees: { ...preset.monthly },
      annualFees: { ...preset.annual },
      regionOverrides: [
        {
          region: 'TH-BKK',
          currency: 'THB',
          monthlyFee: preset.monthly.THB,
          annualFee: preset.annual.THB,
          commissionBps: spec.commissionBps,
          flatTxFee: 1,
        },
        {
          region: 'SG',
          currency: 'SGD',
          monthlyFee: preset.monthly.SGD,
          annualFee: preset.annual.SGD,
          commissionBps: Math.max(15, spec.commissionBps - 10),
          flatTxFee: 0,
        },
      ],
      featureFlags: { ...preset.flags },
      commissionBps: spec.commissionBps,
      flatTxFeeMmk: spec.flatTxFeeMmk,
      durationDays: tier === 'free' ? 14 : 30,
      policy: 'GRANDFATHER',
      effectiveAtMs: baseTimeMs,
      scheduledPublishAtMs: null,
      impactReviewedAtMs: baseTimeMs,
      impactReviewedBy: 'system',
      impactSummary: null,
      approvalRef: 'INIT-BASELINE-2026',
      approvedAtMs: baseTimeMs,
      approvedBy: 'system',
      changeSummary: 'Initial baseline pricing version aligned with SaaS tier specs.',
      rollbackFromVersionId: null,
      createdBy: 'system',
      createdAtMs: baseTimeMs,
      publishedAtMs: baseTimeMs,
      publishedBy: 'system',
    };
  });
}

export function mapTierToLegacyPlan(tier: BillingTier): SubscriptionPlan {
  switch (tier) {
    case 'free':
      return 'trial';
    case 'basic':
      return 'starter';
    case 'pro':
      return 'business';
    case 'enterprise':
      return 'enterprise';
  }
}

export function toLegacyPlanConfig(version: PricingPlanVersion): SaasPlanConfig {
  const id = mapTierToLegacyPlan(version.tier);
  const base = SAAS_PLANS[id];
  return {
    id,
    label: version.label.slice(0, 60) || base.label,
    labelMm: base.labelMm,
    monthlyFeeMmk: Math.max(0, Math.round(version.monthlyFees.MMK)),
    maxProducts: Math.max(1, Math.round(version.featureFlags.maxProducts)),
    maxUsers: Math.max(1, Math.round(version.featureFlags.maxUsers)),
    durationDays: Math.max(1, Math.min(3650, Math.round(version.durationDays || base.durationDays || 30))),
    summary: version.changeSummary.slice(0, 240) || base.summary,
  };
}

// ============================================================================
// 4. Immutable Version Lifecycle Operations (Never Mutate Historical Versions)
// ============================================================================

export function getNextVersionNumber(versions: PricingPlanVersion[], tier: BillingTier): number {
  let max = 0;
  for (const v of versions) {
    if (v.tier === tier && v.versionNumber > max) max = v.versionNumber;
  }
  return max + 1;
}

export function getPublishedVersion(
  versions: PricingPlanVersion[],
  tier: BillingTier,
): PricingPlanVersion | null {
  const matches = versions
    .filter((v) => v.tier === tier && v.status === 'published')
    .sort((a, b) => b.versionNumber - a.versionNumber);
  return matches[0] ?? null;
}

export interface CreateDraftPricingInput {
  tier: BillingTier;
  label?: string;
  monthlyFees: Record<BillingDisplayCurrency, number>;
  annualFees: Record<BillingDisplayCurrency, number>;
  regionOverrides?: PricingRegionOverride[];
  featureFlags?: PricingFeatureFlags;
  maxProducts?: number;
  maxUsers?: number;
  durationDays?: number;
  commissionBps: number;
  flatTxFeeMmk: number;
  policy: PriceChangePolicy;
  effectiveAtMs: number;
  changeSummary: string;
  createdBy: string;
  nowMs?: number;
}

export function createDraftPricingVersion(
  existing: PricingPlanVersion[],
  input: CreateDraftPricingInput,
): { versions: PricingPlanVersion[]; created: PricingPlanVersion; audit: PricingAuditEntry } {
  const nowMs = input.nowMs ?? Date.now();
  const nextNum = getNextVersionNumber(existing, input.tier);
  const versionId = `pv_${input.tier}_v${nextNum}_${nowMs.toString(36).slice(-4)}`;
  const prev = getPublishedVersion(existing, input.tier);

  const sanitizedMonthly: Record<BillingDisplayCurrency, number> = {
    MMK: Math.max(0, Math.round(input.monthlyFees.MMK)),
    USD: Math.max(0, Math.round(input.monthlyFees.USD * 100) / 100),
    THB: Math.max(0, Math.round(input.monthlyFees.THB * 100) / 100),
    SGD: Math.max(0, Math.round(input.monthlyFees.SGD * 100) / 100),
  };
  const sanitizedAnnual: Record<BillingDisplayCurrency, number> = {
    MMK: Math.max(0, Math.round(input.annualFees.MMK)),
    USD: Math.max(0, Math.round(input.annualFees.USD * 100) / 100),
    THB: Math.max(0, Math.round(input.annualFees.THB * 100) / 100),
    SGD: Math.max(0, Math.round(input.annualFees.SGD * 100) / 100),
  };

  const baseFlags = input.featureFlags
    ? { ...input.featureFlags }
    : prev
      ? { ...prev.featureFlags }
      : { ...DEFAULT_CURRENCY_FEES[input.tier].flags };

  if (input.maxProducts !== undefined && Number.isFinite(input.maxProducts)) {
    baseFlags.maxProducts = Math.max(1, Math.min(1_000_000, Math.round(input.maxProducts)));
  }
  if (input.maxUsers !== undefined && Number.isFinite(input.maxUsers)) {
    baseFlags.maxUsers = Math.max(1, Math.min(10_000, Math.round(input.maxUsers)));
  }

  const defaultDays = input.tier === 'free' ? 14 : 30;
  const durationDays =
    input.durationDays !== undefined && Number.isFinite(input.durationDays)
      ? Math.max(1, Math.min(3_650, Math.round(input.durationDays)))
      : prev?.durationDays ?? defaultDays;

  const created: PricingPlanVersion = {
    versionId,
    versionNumber: nextNum,
    tier: input.tier,
    status: 'draft',
    label: (input.label ?? `${BILLING_TIERS[input.tier].label} v${nextNum}`).trim().slice(0, 60),
    monthlyFees: sanitizedMonthly,
    annualFees: sanitizedAnnual,
    regionOverrides: input.regionOverrides
      ? input.regionOverrides.map((r) => ({ ...r }))
      : prev
        ? prev.regionOverrides.map((r) => ({ ...r }))
        : [],
    featureFlags: baseFlags,
    commissionBps: Math.max(0, Math.min(2_500, Math.round(input.commissionBps))),
    flatTxFeeMmk: Math.max(0, Math.round(input.flatTxFeeMmk)),
    durationDays,
    policy: input.policy,
    effectiveAtMs: input.effectiveAtMs,
    scheduledPublishAtMs: null,
    impactReviewedAtMs: null,
    impactReviewedBy: null,
    impactSummary: null,
    approvalRef: null,
    approvedAtMs: null,
    approvedBy: null,
    changeSummary: input.changeSummary.trim().slice(0, 400) || `Updated ${input.tier} pricing draft`,
    rollbackFromVersionId: null,
    createdBy: input.createdBy.trim() || 'platform_admin',
    createdAtMs: nowMs,
    publishedAtMs: null,
    publishedBy: null,
  };

  const audit: PricingAuditEntry = {
    id: `pa_${nowMs.toString(36)}_${nextNum}`,
    action: 'DRAFT_CREATED',
    actor: created.createdBy,
    versionId,
    summary: `Created draft ${created.label} (${created.policy}, ${created.durationDays}d, ${created.featureFlags.maxProducts} SKUs, ${created.featureFlags.maxUsers} staff)`,
    occurredAtMs: nowMs,
  };

  return { versions: [created, ...existing], created, audit };
}

/**
 * Replaces legacy destructive "Reset Defaults".
 * Never overwrites published or historical pricing — creates a fresh immutable draft
 * cloned from platform baseline specifications, ready for Preview Impact -> Approve -> Publish.
 */
export function restoreBaselineAsNewDraft(
  existing: PricingPlanVersion[],
  params: { tier: BillingTier; actor: string; effectiveAtMs?: number; nowMs?: number },
): { versions: PricingPlanVersion[]; created: PricingPlanVersion; audit: PricingAuditEntry } {
  const nowMs = params.nowMs ?? Date.now();
  const baseline = DEFAULT_CURRENCY_FEES[params.tier];
  const spec = BILLING_TIERS[params.tier];
  const res = createDraftPricingVersion(existing, {
    tier: params.tier,
    label: `${spec.label} Baseline Draft`,
    monthlyFees: { ...baseline.monthly },
    annualFees: { ...baseline.annual },
    featureFlags: { ...baseline.flags },
    maxProducts: baseline.flags.maxProducts,
    maxUsers: baseline.flags.maxUsers,
    durationDays: params.tier === 'free' ? 14 : 30,
    commissionBps: spec.commissionBps,
    flatTxFeeMmk: spec.flatTxFeeMmk,
    policy: 'EXISTING_AT_RENEWAL',
    effectiveAtMs: params.effectiveAtMs ?? nowMs + 30 * 86_400_000,
    changeSummary: `Restored baseline ${spec.label} defaults as a new draft version (no historical records modified).`,
    createdBy: params.actor,
    nowMs,
  });

  const audit: PricingAuditEntry = {
    ...res.audit,
    action: 'BASELINE_RESTORED_DRAFT',
    summary: `Restored baseline ${spec.label} as new draft ${res.created.versionId} (requires Impact Preview → Approve → Publish).`,
  };
  return { versions: res.versions, created: res.created, audit };
}

/** Step 2: Record mandatory Financial Impact Preview before approval */
export function recordPricingImpactReview(
  existing: PricingPlanVersion[],
  params: { versionId: string; impact: PricingImpactPreview; actor: string; nowMs?: number },
): { ok: true; versions: PricingPlanVersion[]; reviewed: PricingPlanVersion; audit: PricingAuditEntry } | { ok: false; error: string } {
  const nowMs = params.nowMs ?? Date.now();
  const target = existing.find((v) => v.versionId === params.versionId);
  if (!target) return { ok: false, error: 'Pricing version not found.' };
  if (target.status !== 'draft' && target.status !== 'impact_reviewed') {
    return {
      ok: false,
      error: `Impact preview can only run on draft versions (current status: ${target.status}).`,
    };
  }

  const summary: PricingImpactSummary = {
    affectedTenantsCount: params.impact.affectedTenantsCount,
    grandfatheredTenantsCount: params.impact.grandfatheredTenantsCount,
    currentMonthlyRevenueMmk: params.impact.currentMonthlyRevenueMmk,
    projectedMonthlyRevenueMmk: params.impact.projectedMonthlyRevenueMmk,
    monthlyDeltaMmk: params.impact.monthlyDeltaMmk,
    monthlyDeltaPct: params.impact.monthlyDeltaPct,
    currentCommissionRevenueMmk: params.impact.currentCommissionRevenueMmk,
    projectedCommissionRevenueMmk: params.impact.projectedCommissionRevenueMmk,
    commissionDeltaMmk: params.impact.commissionDeltaMmk,
    currentTotalRevenueMmk: params.impact.currentTotalRevenueMmk,
    projectedTotalRevenueMmk: params.impact.projectedTotalRevenueMmk,
  };

  let reviewed!: PricingPlanVersion;
  const next = existing.map((v) => {
    if (v.versionId !== params.versionId) return v;
    reviewed = {
      ...v,
      status: 'impact_reviewed',
      impactReviewedAtMs: nowMs,
      impactReviewedBy: params.actor.trim() || 'platform_admin',
      impactSummary: summary,
    };
    return reviewed;
  });

  return {
    ok: true,
    versions: next,
    reviewed,
    audit: {
      id: `pa_imp_${nowMs.toString(36)}`,
      action: 'IMPACT_REVIEWED',
      actor: reviewed.impactReviewedBy!,
      versionId: params.versionId,
      summary: `Reviewed impact for ${target.label}: ${summary.affectedTenantsCount} affected, ${summary.grandfatheredTenantsCount} locked, delta ${summary.monthlyDeltaMmk >= 0 ? '+' : ''}${summary.monthlyDeltaMmk.toLocaleString('en-US')} MMK`,
      occurredAtMs: nowMs,
    },
  };
}

/** Step 3: Approve version strictly AFTER impact review */
export function approvePricingVersion(
  existing: PricingPlanVersion[],
  params: { versionId: string; actor: string; approvalRef: string; nowMs?: number },
): { ok: true; versions: PricingPlanVersion[]; approved: PricingPlanVersion; audit: PricingAuditEntry } | { ok: false; error: string } {
  const nowMs = params.nowMs ?? Date.now();
  const target = existing.find((v) => v.versionId === params.versionId);
  if (!target) return { ok: false, error: 'Pricing version not found.' };
  if (target.status !== 'impact_reviewed') {
    return {
      ok: false,
      error: `Version must complete Impact Preview before approval (current status: ${target.status}).`,
    };
  }
  const ref = params.approvalRef.trim();
  if (ref.length < 3) {
    return { ok: false, error: 'A valid approval reference (min 3 characters) is required.' };
  }

  let approved!: PricingPlanVersion;
  const next = existing.map((v) => {
    if (v.versionId !== params.versionId) return v;
    approved = {
      ...v,
      status: 'approved',
      approvalRef: ref.slice(0, 80),
      approvedAtMs: nowMs,
      approvedBy: params.actor.trim() || 'platform_admin',
    };
    return approved;
  });

  return {
    ok: true,
    versions: next,
    approved,
    audit: {
      id: `pa_apr_${nowMs.toString(36)}`,
      action: 'VERSION_APPROVED',
      actor: approved.approvedBy!,
      versionId: params.versionId,
      summary: `Approved ${target.label} (ref: ${approved.approvalRef}) — ready to schedule or publish.`,
      occurredAtMs: nowMs,
    },
  };
}

export function schedulePricingVersion(
  existing: PricingPlanVersion[],
  params: { versionId: string; scheduledPublishAtMs: number; actor: string; approvalRef?: string; nowMs?: number },
): { ok: true; versions: PricingPlanVersion[]; scheduled: PricingPlanVersion; audit: PricingAuditEntry } | { ok: false; error: string } {
  const nowMs = params.nowMs ?? Date.now();
  const target = existing.find((v) => v.versionId === params.versionId);
  if (!target) return { ok: false, error: 'Pricing version not found.' };
  if (target.status !== 'approved') {
    return {
      ok: false,
      error: `Only approved versions can be scheduled (current status: ${target.status}). Complete Preview Impact → Approve first.`,
    };
  }
  const ref = (params.approvalRef ?? target.approvalRef ?? '').trim();
  if (!ref) {
    return { ok: false, error: 'Approval reference is required before scheduling a price change.' };
  }
  if (params.scheduledPublishAtMs <= nowMs) {
    return { ok: false, error: 'Scheduled publish date must be in the future.' };
  }

  let scheduled!: PricingPlanVersion;
  const next = existing.map((v) => {
    if (v.versionId !== params.versionId) return v;
    scheduled = {
      ...v,
      status: 'scheduled',
      scheduledPublishAtMs: params.scheduledPublishAtMs,
      effectiveAtMs: Math.max(v.effectiveAtMs, params.scheduledPublishAtMs),
      approvalRef: ref,
    };
    return scheduled;
  });

  return {
    ok: true,
    versions: next,
    scheduled,
    audit: {
      id: `pa_sched_${nowMs.toString(36)}`,
      action: 'VERSION_SCHEDULED',
      actor: params.actor,
      versionId: params.versionId,
      summary: `Scheduled ${target.label} for ${new Date(params.scheduledPublishAtMs).toISOString().slice(0, 10)} (ref: ${ref})`,
      occurredAtMs: nowMs,
    },
  };
}

/** Step 4: Publish strictly from approved/scheduled state; archives prior version immutably */
export function publishPricingVersion(
  existing: PricingPlanVersion[],
  params: { versionId: string; actor: string; approvalRef?: string; nowMs?: number },
):
  | {
      ok: true;
      versions: PricingPlanVersion[];
      published: PricingPlanVersion;
      archivedVersionId: string | null;
      audit: PricingAuditEntry;
    }
  | { ok: false; error: string } {
  const nowMs = params.nowMs ?? Date.now();
  const target = existing.find((v) => v.versionId === params.versionId);
  if (!target) return { ok: false, error: 'Pricing version not found.' };
  if (target.status !== 'approved' && target.status !== 'scheduled') {
    return {
      ok: false,
      error: `Cannot publish from "${target.status}". Enforce workflow: Draft → Preview Impact → Approve → Publish.`,
    };
  }
  const ref = (params.approvalRef ?? target.approvalRef ?? '').trim();
  if (!ref) {
    return { ok: false, error: 'Approval reference is required to publish a pricing version.' };
  }

  let archivedVersionId: string | null = null;
  let publishedRecord: PricingPlanVersion | null = null;

  const next = existing.map((v) => {
    if (v.versionId === params.versionId) {
      publishedRecord = {
        ...v,
        status: 'published',
        approvalRef: ref,
        publishedAtMs: nowMs,
        publishedBy: params.actor.trim() || 'platform_admin',
      };
      return publishedRecord;
    }
    if (v.tier === target.tier && v.status === 'published') {
      archivedVersionId = v.versionId;
      return { ...v, status: 'archived' as const };
    }
    return v;
  });

  return {
    ok: true,
    versions: next,
    published: publishedRecord!,
    archivedVersionId,
    audit: {
      id: `pa_pub_${nowMs.toString(36)}`,
      action: 'VERSION_PUBLISHED',
      actor: params.actor,
      versionId: params.versionId,
      summary: `Published ${target.label} (${target.policy}, ref: ${ref})${
        archivedVersionId ? `; archived ${archivedVersionId}` : ''
      }`,
      occurredAtMs: nowMs,
    },
  };
}

/**
 * Rollback NEVER deletes or overwrites historical versions.
 * It clones an archived/previous version into a brand-new immutable DRAFT version
 * that must pass Preview Impact -> Approve -> Publish.
 */
export function rollbackPricingVersion(
  existing: PricingPlanVersion[],
  params: { targetVersionId: string; actor: string; reason: string; approvalRef?: string; nowMs?: number },
): { ok: true; versions: PricingPlanVersion[]; created: PricingPlanVersion; audit: PricingAuditEntry } | { ok: false; error: string } {
  const nowMs = params.nowMs ?? Date.now();
  const source = existing.find((v) => v.versionId === params.targetVersionId);
  if (!source) return { ok: false, error: 'Source version to roll back to was not found.' };
  if (!params.reason.trim()) return { ok: false, error: 'Rollback reason is required.' };

  const nextNum = getNextVersionNumber(existing, source.tier);
  const newVersionId = `pv_${source.tier}_v${nextNum}_rb_${nowMs.toString(36).slice(-4)}`;

  const created: PricingPlanVersion = {
    ...source,
    versionId: newVersionId,
    versionNumber: nextNum,
    status: 'draft',
    label: `${BILLING_TIERS[source.tier].label} v${nextNum} (Rollback v${source.versionNumber})`.slice(0, 60),
    monthlyFees: { ...source.monthlyFees },
    annualFees: { ...source.annualFees },
    regionOverrides: source.regionOverrides.map((r) => ({ ...r })),
    featureFlags: { ...source.featureFlags },
    rollbackFromVersionId: source.versionId,
    impactReviewedAtMs: null,
    impactReviewedBy: null,
    impactSummary: null,
    approvalRef: null,
    approvedAtMs: null,
    approvedBy: null,
    scheduledPublishAtMs: null,
    changeSummary: `Rollback draft to v${source.versionNumber}: ${params.reason.trim()}`.slice(0, 400),
    createdBy: params.actor.trim() || 'platform_admin',
    createdAtMs: nowMs,
    publishedAtMs: null,
    publishedBy: null,
    effectiveAtMs: nowMs + 7 * 86_400_000,
  };

  return {
    ok: true,
    versions: [created, ...existing],
    created,
    audit: {
      id: `pa_rb_${nowMs.toString(36)}`,
      action: 'VERSION_ROLLBACK_CREATED',
      actor: created.createdBy,
      versionId: newVersionId,
      summary: `Created rollback draft ${created.label} from ${source.versionId} (requires Impact Preview → Approve → Publish).`,
      occurredAtMs: nowMs,
    },
  };
}

/**
 * Deletes/discards an UNPUBLISHED draft ONLY (stages: 'draft', 'impact_reviewed').
 * Strictly refuses to delete approved, scheduled, published, or archived versions
 * so historical pricing, active subscriptions, and issued invoices stay immutable.
 */
export function discardDraftPricingVersion(
  existing: PricingPlanVersion[],
  params: { versionId: string; actor: string; reason?: string; nowMs?: number },
):
  | {
      ok: true;
      versions: PricingPlanVersion[];
      discarded: PricingPlanVersion;
      audit: PricingAuditEntry;
    }
  | { ok: false; error: string } {
  const nowMs = params.nowMs ?? Date.now();
  const target = existing.find((v) => v.versionId === params.versionId);
  if (!target) return { ok: false, error: 'Pricing version not found.' };
  if (target.status !== 'draft' && target.status !== 'impact_reviewed') {
    return {
      ok: false,
      error: `Cannot delete version in "${target.status}" stage. Only unpublished drafts (Draft, Impact Reviewed) can be discarded; Published and Archived versions are immutable.`,
    };
  }
  const actor = params.actor.trim() || 'platform_admin';
  const note = params.reason?.trim() ? ` Reason: ${params.reason.trim()}` : '';
  return {
    ok: true,
    versions: existing.filter((v) => v.versionId !== params.versionId),
    discarded: target,
    audit: {
      id: `pa_del_${nowMs.toString(36)}`,
      action: 'DRAFT_DISCARDED',
      actor,
      versionId: target.versionId,
      summary: `Discarded unpublished ${target.status} version "${target.label}" (${target.versionId}).${note}`.slice(0, 400),
      occurredAtMs: nowMs,
    },
  };
}

/**
 * Generates immutable per-tenant price lock snapshots when a pricing version is published.
 * Preserves signed contractual rates under NEW_CUSTOMERS_ONLY, GRANDFATHER, and pre-renewal windows.
 */
export function buildTenantPriceSnapshotsForPublish(params: {
  published: PricingPlanVersion;
  tenants: TenantBillingRecord[];
  negotiatedPrices?: TenantNegotiatedPrice[];
  nowMs?: number;
}): SubscriptionPriceSnapshot[] {
  const nowMs = params.nowMs ?? Date.now();
  const negotiatedMap = new Map((params.negotiatedPrices ?? []).map((n) => [n.tenantId, n]));
  const tierTenants = params.tenants.filter((t) => t.tier === params.published.tier);
  const snapshots: SubscriptionPriceSnapshot[] = [];

  for (const t of tierTenants) {
    const negotiated = negotiatedMap.get(t.tenant_id);
    const hasNegotiated = Boolean(negotiated && nowMs >= negotiated.validFromMs && nowMs <= negotiated.validUntilMs);
    const preserveExisting =
      hasNegotiated ||
      params.published.policy === 'NEW_CUSTOMERS_ONLY' ||
      params.published.policy === 'GRANDFATHER' ||
      params.published.policy === 'EXISTING_AT_RENEWAL';

    snapshots.push({
      snapshotId: `snap_${t.tenant_id}_${params.published.versionId}`,
      tenantId: t.tenant_id,
      tier: params.published.tier,
      versionId: params.published.versionId,
      versionNumber: params.published.versionNumber,
      currency: hasNegotiated ? negotiated!.currency : t.currency,
      cycle: 'monthly',
      lockedFee: hasNegotiated
        ? negotiated!.monthlyFee
        : preserveExisting
          ? Math.max(0, t.MRR)
          : Math.max(0, params.published.monthlyFees.MMK),
      lockedCommissionBps: hasNegotiated ? negotiated!.commissionBps : params.published.commissionBps,
      lockedFlatTxFee: hasNegotiated ? negotiated!.flatTxFee : params.published.flatTxFeeMmk,
      policy: params.published.policy,
      lockedAtMs: nowMs,
      renewalAtMs: Math.max(t.expiresAtMs || nowMs, nowMs + params.published.durationDays * 86_400_000),
      negotiatedContractRef: hasNegotiated ? negotiated!.contractRef : null,
      grandfathered: preserveExisting,
    });
  }

  return snapshots;
}

// ============================================================================
// 5. Coupons, Negotiated Enterprise Pricing & Effective Price Resolution
// ============================================================================

export function validateCoupon(
  coupon: PricingCoupon,
  tier: BillingTier,
  nowMs: number = Date.now(),
): { valid: true } | { valid: false; reason: string } {
  if (!coupon.active) return { valid: false, reason: 'Coupon is inactive.' };
  if (nowMs > coupon.expiresAtMs) return { valid: false, reason: 'Coupon has expired.' };
  if (coupon.usedCount >= coupon.maxRedemptions) {
    return { valid: false, reason: 'Coupon redemption cap reached.' };
  }
  if (coupon.eligibleTiers.length > 0 && !coupon.eligibleTiers.includes(tier)) {
    return { valid: false, reason: `Coupon does not apply to the ${tier} tier.` };
  }
  return { valid: true };
}

export function applyCouponDiscount(
  baseAmount: number,
  coupon: PricingCoupon | null | undefined,
  tier: BillingTier,
  nowMs: number = Date.now(),
): { discountAmount: number; netAmount: number; appliedCode: string | null; rejectedReason: string | null } {
  const safeBase = Math.max(0, baseAmount);
  if (!coupon) {
    return { discountAmount: 0, netAmount: safeBase, appliedCode: null, rejectedReason: null };
  }
  const check = validateCoupon(coupon, tier, nowMs);
  if (!check.valid) {
    return { discountAmount: 0, netAmount: safeBase, appliedCode: null, rejectedReason: check.reason };
  }
  const rawDiscount =
    coupon.discountType === 'percent'
      ? (safeBase * Math.min(100, Math.max(0, coupon.discountValue))) / 100
      : Math.max(0, coupon.discountValue);
  const discountAmount = Math.min(safeBase, Math.round(rawDiscount * 100) / 100);
  return {
    discountAmount,
    netAmount: Math.max(0, Math.round((safeBase - discountAmount) * 100) / 100),
    appliedCode: coupon.code,
    rejectedReason: null,
  };
}

export interface ResolvedPlanPrice {
  source: 'negotiated' | 'grandfathered' | 'region_override' | 'published_version';
  versionId: string;
  versionNumber: number;
  currency: BillingDisplayCurrency;
  cycle: 'monthly' | 'annual';
  baseFee: number;
  couponDiscount: number;
  finalFee: number;
  commissionBps: number;
  flatTxFee: number;
  contractRef: string | null;
  policy: PriceChangePolicy;
  rejectedCouponReason: string | null;
}

/**
 * Deterministic price resolution hierarchy:
 * 1. Custom Enterprise negotiated contract (if active)
 * 2. Grandfathered subscription price snapshot (if policy preserves contract)
 * 3. Regional pricing override on published version
 * 4. Published version default currency fee
 * Followed by optional eligible coupon discount.
 */
export function resolveEffectivePlanPrice(params: {
  versions: PricingPlanVersion[];
  tier: BillingTier;
  cycle: 'monthly' | 'annual';
  currency: BillingDisplayCurrency;
  region?: string;
  negotiated?: TenantNegotiatedPrice | null;
  snapshot?: SubscriptionPriceSnapshot | null;
  coupon?: PricingCoupon | null;
  nowMs?: number;
}): ResolvedPlanPrice {
  const nowMs = params.nowMs ?? Date.now();
  const published = getPublishedVersion(params.versions, params.tier) ?? seedDefaultPricingVersions()[BILLING_TIER_ORDER.indexOf(params.tier)];

  let source: ResolvedPlanPrice['source'] = 'published_version';
  let baseFee =
    params.cycle === 'annual' ? published.annualFees[params.currency] : published.monthlyFees[params.currency];
  let commissionBps = published.commissionBps;
  let flatTxFee = published.flatTxFeeMmk;
  let currency: BillingDisplayCurrency = params.currency;
  let contractRef: string | null = null;
  let versionId = published.versionId;
  let versionNumber = published.versionNumber;
  let policy: PriceChangePolicy = published.policy;

  // Priority 1: Negotiated Enterprise contract
  if (
    params.negotiated &&
    params.negotiated.tier === params.tier &&
    nowMs >= params.negotiated.validFromMs &&
    nowMs <= params.negotiated.validUntilMs
  ) {
    source = 'negotiated';
    currency = params.negotiated.currency;
    baseFee = params.cycle === 'annual' ? params.negotiated.annualFee : params.negotiated.monthlyFee;
    commissionBps = params.negotiated.commissionBps;
    flatTxFee = params.negotiated.flatTxFee;
    contractRef = params.negotiated.contractRef;
    policy = 'GRANDFATHER';
  }
  // Priority 2: Grandfathered snapshot or New-Customers-Only / pre-renewal preservation
  else if (
    params.snapshot &&
    params.snapshot.tier === params.tier &&
    (params.snapshot.grandfathered ||
      published.policy === 'NEW_CUSTOMERS_ONLY' ||
      published.policy === 'GRANDFATHER' ||
      (published.policy === 'EXISTING_AT_RENEWAL' && nowMs < params.snapshot.renewalAtMs) ||
      (published.policy === 'SCHEDULED' && nowMs < published.effectiveAtMs))
  ) {
    source = 'grandfathered';
    currency = params.snapshot.currency;
    baseFee = params.snapshot.lockedFee;
    commissionBps = params.snapshot.lockedCommissionBps;
    flatTxFee = params.snapshot.lockedFlatTxFee;
    contractRef = params.snapshot.negotiatedContractRef;
    versionId = params.snapshot.versionId;
    versionNumber = params.snapshot.versionNumber;
    policy = params.snapshot.policy;
  }
  // Priority 3: Region override on published version
  else if (params.region) {
    const ov = published.regionOverrides.find((r) => r.region === params.region);
    if (ov) {
      source = 'region_override';
      currency = ov.currency;
      baseFee = params.cycle === 'annual' ? ov.annualFee : ov.monthlyFee;
      commissionBps = ov.commissionBps;
      flatTxFee = ov.flatTxFee;
    }
  }

  const couponRes = applyCouponDiscount(baseFee, params.coupon, params.tier, nowMs);

  return {
    source,
    versionId,
    versionNumber,
    currency,
    cycle: params.cycle,
    baseFee,
    couponDiscount: couponRes.discountAmount,
    finalFee: couponRes.netAmount,
    commissionBps,
    flatTxFee,
    contractRef,
    policy,
    rejectedCouponReason: couponRes.rejectedReason,
  };
}

// ============================================================================
// 6. Financial Impact Preview & Price Change Notification Generator
// ============================================================================

export interface PricingImpactPreview {
  tier: BillingTier;
  candidateVersionId: string;
  policy: PriceChangePolicy;
  totalTierTenants: number;
  affectedTenantsCount: number;
  grandfatheredTenantsCount: number;
  currentMonthlyRevenueMmk: number;
  projectedMonthlyRevenueMmk: number;
  monthlyDeltaMmk: number;
  monthlyDeltaPct: number;
  totalTierVolumeMmk: number;
  totalTierTxCount: number;
  currentCommissionBps: number;
  projectedCommissionBps: number;
  currentFlatFeeMmk: number;
  projectedFlatFeeMmk: number;
  currentCommissionRevenueMmk: number;
  projectedCommissionRevenueMmk: number;
  commissionDeltaMmk: number;
  currentTotalRevenueMmk: number;
  projectedTotalRevenueMmk: number;
  totalDeltaMmk: number;
  noticesToSend: PriceChangeNotice[];
}

export function previewPricingChangeImpact(params: {
  candidate: PricingPlanVersion;
  tenants: TenantBillingRecord[];
  negotiatedPrices?: TenantNegotiatedPrice[];
  currentPublishedVersion?: PricingPlanVersion | null;
  volumeByTenantId?: Record<string, { volumeMmk: number; txCount: number }>;
  nowMs?: number;
}): PricingImpactPreview {
  const nowMs = params.nowMs ?? Date.now();
  const tierTenants = params.tenants.filter((t) => t.tier === params.candidate.tier);
  const negotiatedMap = new Map((params.negotiatedPrices ?? []).map((n) => [n.tenantId, n]));
  const baselineSpec = BILLING_TIERS[params.candidate.tier];
  const currentBps = params.currentPublishedVersion?.commissionBps ?? baselineSpec.commissionBps;
  const currentFlatFee = params.currentPublishedVersion?.flatTxFeeMmk ?? baselineSpec.flatTxFeeMmk;

  let currentMonthlyRevenueMmk = 0;
  let projectedMonthlyRevenueMmk = 0;
  let totalTierVolumeMmk = 0;
  let totalTierTxCount = 0;
  let currentCommissionRevenueMmk = 0;
  let projectedCommissionRevenueMmk = 0;
  let affectedTenantsCount = 0;
  let grandfatheredTenantsCount = 0;
  const noticesToSend: PriceChangeNotice[] = [];

  for (const t of tierTenants) {
    const isBillable = t.status === 'Active' || t.status === 'Past_Due' || t.status === 'Grace';
    const currentFee = isBillable ? t.MRR : 0;
    currentMonthlyRevenueMmk += currentFee;

    const liveVol = params.volumeByTenantId?.[t.tenant_id];
    const volumeMmk = Math.max(
      0,
      Math.round(liveVol?.volumeMmk ?? t.monthly_sales_volume_mmk ?? t.sourceLicense?.monthlySalesVolumeMmk ?? 0),
    );
    const txCount = Math.max(
      0,
      Math.round(liveVol?.txCount ?? t.monthly_tx_count ?? t.sourceLicense?.monthlyTxCount ?? 0),
    );

    if (!isBillable) continue;

    totalTierVolumeMmk += volumeMmk;
    totalTierTxCount += txCount;

    const negotiated = negotiatedMap.get(t.tenant_id);
    const hasNegotiated = Boolean(negotiated && nowMs >= negotiated.validFromMs && nowMs <= negotiated.validUntilMs);
    const preserveContract =
      hasNegotiated ||
      params.candidate.policy === 'NEW_CUSTOMERS_ONLY' ||
      params.candidate.policy === 'GRANDFATHER';

    const tenantCurrentBps = hasNegotiated ? negotiated!.commissionBps : currentBps;
    const tenantCurrentFlat = hasNegotiated ? negotiated!.flatTxFee : currentFlatFee;
    const currentComm = Math.round((volumeMmk * tenantCurrentBps) / 10_000) + txCount * tenantCurrentFlat;
    currentCommissionRevenueMmk += currentComm;

    if (preserveContract) {
      grandfatheredTenantsCount += 1;
      projectedMonthlyRevenueMmk += currentFee;
      projectedCommissionRevenueMmk += currentComm;
      noticesToSend.push({
        noticeId: `pcn_${params.candidate.versionId}_${t.tenant_id}`,
        versionId: params.candidate.versionId,
        tenantId: t.tenant_id,
        businessName: t.business_name,
        currentFee,
        newFee: currentFee,
        currency: t.currency,
        deltaAmount: 0,
        policy: params.candidate.policy,
        effectiveAtMs: params.candidate.effectiveAtMs,
        status: 'grandfathered',
        notifiedAtMs: null,
        acceptedAtMs: null,
        acceptedBy: null,
      });
    } else {
      const candidateFee = params.candidate.monthlyFees.MMK;
      const projectedComm =
        Math.round((volumeMmk * params.candidate.commissionBps) / 10_000) +
        txCount * params.candidate.flatTxFeeMmk;
      const delta = candidateFee - currentFee;
      const commDelta = projectedComm - currentComm;
      projectedMonthlyRevenueMmk += candidateFee;
      projectedCommissionRevenueMmk += projectedComm;
      if (delta !== 0 || commDelta !== 0) {
        affectedTenantsCount += 1;
        noticesToSend.push({
          noticeId: `pcn_${params.candidate.versionId}_${t.tenant_id}`,
          versionId: params.candidate.versionId,
          tenantId: t.tenant_id,
          businessName: t.business_name,
          currentFee,
          newFee: candidateFee,
          currency: 'MMK',
          deltaAmount: delta,
          policy: params.candidate.policy,
          effectiveAtMs: params.candidate.effectiveAtMs,
          status: 'pending_approval',
          notifiedAtMs: null,
          acceptedAtMs: null,
          acceptedBy: null,
        });
      }
    }
  }

  const monthlyDeltaMmk = projectedMonthlyRevenueMmk - currentMonthlyRevenueMmk;
  const monthlyDeltaPct =
    currentMonthlyRevenueMmk > 0
      ? Math.round((monthlyDeltaMmk / currentMonthlyRevenueMmk) * 1000) / 10
      : 0;
  const commissionDeltaMmk = projectedCommissionRevenueMmk - currentCommissionRevenueMmk;
  const currentTotalRevenueMmk = currentMonthlyRevenueMmk + currentCommissionRevenueMmk;
  const projectedTotalRevenueMmk = projectedMonthlyRevenueMmk + projectedCommissionRevenueMmk;

  return {
    tier: params.candidate.tier,
    candidateVersionId: params.candidate.versionId,
    policy: params.candidate.policy,
    totalTierTenants: tierTenants.length,
    affectedTenantsCount,
    grandfatheredTenantsCount,
    currentMonthlyRevenueMmk,
    projectedMonthlyRevenueMmk,
    monthlyDeltaMmk,
    monthlyDeltaPct,
    totalTierVolumeMmk,
    totalTierTxCount,
    currentCommissionBps: currentBps,
    projectedCommissionBps: params.candidate.commissionBps,
    currentFlatFeeMmk: currentFlatFee,
    projectedFlatFeeMmk: params.candidate.flatTxFeeMmk,
    currentCommissionRevenueMmk,
    projectedCommissionRevenueMmk,
    commissionDeltaMmk,
    currentTotalRevenueMmk,
    projectedTotalRevenueMmk,
    totalDeltaMmk: projectedTotalRevenueMmk - currentTotalRevenueMmk,
    noticesToSend,
  };
}

// ============================================================================
// 7. Immutable Double-Entry SaaS Ledger (Platform -> Merchant Source of Truth)
// ============================================================================

export const SAAS_CHART_OF_ACCOUNTS = {
  CASH_BANK: { code: '1100', name: 'Cash / Bank Clearing', type: 'asset' as const },
  ACCOUNTS_RECEIVABLE: { code: '1200', name: 'Accounts Receivable (Merchants)', type: 'asset' as const },
  GATEWAY_CLEARING: { code: '1300', name: 'Gateway Clearing (Stripe/KBZPay/WavePay)', type: 'asset' as const },
  MERCHANT_SETTLEMENT_PAYABLE: { code: '2100', name: 'Merchant Settlement Payable', type: 'liability' as const },
  UNEARNED_SUBSCRIPTION_REV: { code: '2200', name: 'Unearned Subscription Revenue', type: 'liability' as const },
  CUSTOMER_CREDIT_BALANCES: { code: '2300', name: 'Merchant Credit Balances', type: 'liability' as const },
  SUBSCRIPTION_REVENUE: { code: '4100', name: 'Subscription Revenue', type: 'revenue' as const },
  COMMISSION_REVENUE: { code: '4200', name: 'Transaction Commission Revenue', type: 'revenue' as const },
  REFUNDS_CONTRA_REVENUE: { code: '4300', name: 'Refunds & Credit Notes (Contra)', type: 'revenue' as const },
  GATEWAY_PROCESSING_FEE: { code: '5100', name: 'Payment Gateway Processing Fees', type: 'expense' as const },
} as const;

export type SaaSJournalEventType =
  | 'SUBSCRIPTION_INVOICE'
  | 'SUBSCRIPTION_PAYMENT'
  | 'PRORATION_CREDIT'
  | 'COMMISSION_ACCRUAL'
  | 'MERCHANT_SETTLEMENT'
  | 'INVOICE_REFUND'
  | 'CREDIT_NOTE';

export interface SaaSJournalLine {
  accountCode: string;
  accountName: string;
  debit: number;
  credit: number;
  memo: string;
}

export interface SaaSJournalEntry {
  entryId: string;
  eventType: SaaSJournalEventType;
  tenantId: string;
  referenceId: string;
  currency: BillingDisplayCurrency;
  idempotencyKey: string;
  postedAtMs: number;
  lines: readonly SaaSJournalLine[];
  totalDebit: number;
  totalCredit: number;
  reversalOfEntryId: string | null;
}

export function assertBalancedSaaSJournal(lines: SaaSJournalLine[]): {
  totalDebit: number;
  totalCredit: number;
} {
  if (!lines.length) {
    throw new Error('SaaS journal entry must contain at least two lines.');
  }
  let debitCents = 0;
  let creditCents = 0;
  for (const line of lines) {
    if (!Number.isFinite(line.debit) || !Number.isFinite(line.credit) || line.debit < 0 || line.credit < 0) {
      throw new Error(`Invalid negative or non-finite journal amount on account ${line.accountCode}.`);
    }
    if (line.debit > 0 && line.credit > 0) {
      throw new Error(`Journal line on ${line.accountCode} cannot have both debit and credit.`);
    }
    debitCents += Math.round(line.debit * 100);
    creditCents += Math.round(line.credit * 100);
  }
  if (debitCents <= 0 || debitCents !== creditCents) {
    throw new Error(
      `Unbalanced SaaS journal entry: debits (${(debitCents / 100).toFixed(2)}) !== credits (${(creditCents / 100).toFixed(2)}).`,
    );
  }
  return { totalDebit: debitCents / 100, totalCredit: creditCents / 100 };
}

export function buildSaaSJournalEntry(params: {
  eventType: SaaSJournalEventType;
  tenantId: string;
  referenceId: string;
  amount: number;
  gatewayFee?: number;
  currency: BillingDisplayCurrency;
  memo?: string;
  reversalOfEntryId?: string | null;
  nowMs?: number;
}): SaaSJournalEntry {
  const nowMs = params.nowMs ?? Date.now();
  const amt = Math.round(Math.max(0, params.amount) * 100) / 100;
  const fee = Math.round(Math.max(0, params.gatewayFee ?? 0) * 100) / 100;
  const note = params.memo ?? `${params.eventType} ${params.referenceId}`;
  const C = SAAS_CHART_OF_ACCOUNTS;

  let lines: SaaSJournalLine[];
  switch (params.eventType) {
    case 'SUBSCRIPTION_INVOICE':
      lines = [
        { accountCode: C.ACCOUNTS_RECEIVABLE.code, accountName: C.ACCOUNTS_RECEIVABLE.name, debit: amt, credit: 0, memo: note },
        { accountCode: C.UNEARNED_SUBSCRIPTION_REV.code, accountName: C.UNEARNED_SUBSCRIPTION_REV.name, debit: 0, credit: amt, memo: note },
      ];
      break;
    case 'SUBSCRIPTION_PAYMENT': {
      const netCash = Math.round((amt - fee) * 100) / 100;
      lines = [
        { accountCode: C.GATEWAY_CLEARING.code, accountName: C.GATEWAY_CLEARING.name, debit: netCash, credit: 0, memo: note },
        ...(fee > 0
          ? [{ accountCode: C.GATEWAY_PROCESSING_FEE.code, accountName: C.GATEWAY_PROCESSING_FEE.name, debit: fee, credit: 0, memo: 'Gateway fee' }]
          : []),
        { accountCode: C.ACCOUNTS_RECEIVABLE.code, accountName: C.ACCOUNTS_RECEIVABLE.name, debit: 0, credit: amt, memo: note },
      ];
      break;
    }
    case 'PRORATION_CREDIT':
      lines = [
        { accountCode: C.UNEARNED_SUBSCRIPTION_REV.code, accountName: C.UNEARNED_SUBSCRIPTION_REV.name, debit: amt, credit: 0, memo: note },
        { accountCode: C.CUSTOMER_CREDIT_BALANCES.code, accountName: C.CUSTOMER_CREDIT_BALANCES.name, debit: 0, credit: amt, memo: note },
      ];
      break;
    case 'COMMISSION_ACCRUAL':
      lines = [
        { accountCode: C.MERCHANT_SETTLEMENT_PAYABLE.code, accountName: C.MERCHANT_SETTLEMENT_PAYABLE.name, debit: amt, credit: 0, memo: note },
        { accountCode: C.COMMISSION_REVENUE.code, accountName: C.COMMISSION_REVENUE.name, debit: 0, credit: amt, memo: note },
      ];
      break;
    case 'MERCHANT_SETTLEMENT':
      lines = [
        { accountCode: C.MERCHANT_SETTLEMENT_PAYABLE.code, accountName: C.MERCHANT_SETTLEMENT_PAYABLE.name, debit: amt, credit: 0, memo: note },
        { accountCode: C.CASH_BANK.code, accountName: C.CASH_BANK.name, debit: 0, credit: amt, memo: note },
      ];
      break;
    case 'INVOICE_REFUND':
      lines = [
        { accountCode: C.REFUNDS_CONTRA_REVENUE.code, accountName: C.REFUNDS_CONTRA_REVENUE.name, debit: amt, credit: 0, memo: note },
        { accountCode: C.GATEWAY_CLEARING.code, accountName: C.GATEWAY_CLEARING.name, debit: 0, credit: amt, memo: note },
      ];
      break;
    case 'CREDIT_NOTE':
      lines = [
        { accountCode: C.REFUNDS_CONTRA_REVENUE.code, accountName: C.REFUNDS_CONTRA_REVENUE.name, debit: amt, credit: 0, memo: note },
        { accountCode: C.CUSTOMER_CREDIT_BALANCES.code, accountName: C.CUSTOMER_CREDIT_BALANCES.name, debit: 0, credit: amt, memo: note },
      ];
      break;
  }

  const totals = assertBalancedSaaSJournal(lines);
  return {
    entryId: `sje_${params.eventType.toLowerCase()}_${params.referenceId}_${nowMs.toString(36)}`,
    eventType: params.eventType,
    tenantId: params.tenantId,
    referenceId: params.referenceId,
    currency: params.currency,
    idempotencyKey: `gl_${params.tenantId}_${params.eventType}_${params.referenceId}`,
    postedAtMs: nowMs,
    lines: Object.freeze(lines.map((l) => Object.freeze(l))),
    totalDebit: totals.totalDebit,
    totalCredit: totals.totalCredit,
    reversalOfEntryId: params.reversalOfEntryId ?? null,
  };
}

// ============================================================================
// 8. Immutable Credit Notes (References Original Invoice Without Mutation)
// ============================================================================

export interface BillingCreditNote {
  creditNoteNo: string;
  originalInvoiceNo: string;
  tenantId: string;
  amount: number;
  currency: BillingDisplayCurrency;
  reason: string;
  issuedBy: string;
  issuedAtMs: number;
  journalEntryId: string;
}

export function buildCreditNote(params: {
  originalInvoiceNo: string;
  tenantId: string;
  amount: number;
  currency: BillingDisplayCurrency;
  reason: string;
  issuedBy: string;
  nowMs?: number;
}): { creditNote: BillingCreditNote; journalEntry: SaaSJournalEntry } {
  const nowMs = params.nowMs ?? Date.now();
  const safeAmt = Math.round(Math.max(0, params.amount) * 100) / 100;
  if (safeAmt <= 0) {
    throw new Error('Credit note amount must be greater than zero.');
  }
  if (!params.reason.trim()) {
    throw new Error('A reason is required to issue a credit note.');
  }
  const creditNoteNo = `CN-${params.originalInvoiceNo.replace(/[^A-Z0-9]/gi, '').slice(-8)}-${nowMs.toString(36).toUpperCase().slice(-4)}`;
  const journalEntry = buildSaaSJournalEntry({
    eventType: 'CREDIT_NOTE',
    tenantId: params.tenantId,
    referenceId: creditNoteNo,
    amount: safeAmt,
    currency: params.currency,
    memo: `Credit note ${creditNoteNo} for invoice ${params.originalInvoiceNo}: ${params.reason.trim()}`,
    nowMs,
  });

  return {
    creditNote: {
      creditNoteNo,
      originalInvoiceNo: params.originalInvoiceNo,
      tenantId: params.tenantId,
      amount: safeAmt,
      currency: params.currency,
      reason: params.reason.trim(),
      issuedBy: params.issuedBy,
      issuedAtMs: nowMs,
      journalEntryId: journalEntry.entryId,
    },
    journalEntry,
  };
}

// ============================================================================
// 9. Independent Payment Gateway Adapter Registry (Zero Secrets in Client)
// ============================================================================

export interface BillingGatewayAdapterSpec {
  id: BillingGateway;
  displayName: string;
  regionLabel: string;
  supportedCurrencies: BillingDisplayCurrency[];
  webhookSignatureHeader: string;
  idempotencyHeader: string;
  supportsAutoRenewal: boolean;
  supportsPartialRefund: boolean;
  retryScheduleHours: number[];
  verificationMode: 'hmac_sha256_webhook_plus_api' | 'rsa_signed_callback_plus_query';
  serverEnvPrefix: string;
}

export const BILLING_GATEWAY_ADAPTERS: Record<BillingGateway, BillingGatewayAdapterSpec> = {
  stripe: {
    id: 'stripe',
    displayName: 'Stripe',
    regionLabel: 'Global Cards & Wallets',
    supportedCurrencies: ['USD', 'THB', 'SGD'],
    webhookSignatureHeader: 'Stripe-Signature',
    idempotencyHeader: 'Idempotency-Key',
    supportsAutoRenewal: true,
    supportsPartialRefund: true,
    retryScheduleHours: [24, 72, 168],
    verificationMode: 'hmac_sha256_webhook_plus_api',
    serverEnvPrefix: 'STRIPE_',
  },
  kbzpay: {
    id: 'kbzpay',
    displayName: 'KBZPay',
    regionLabel: 'Myanmar Mobile Wallet',
    supportedCurrencies: ['MMK'],
    webhookSignatureHeader: 'X-KBZ-Signature',
    idempotencyHeader: 'X-Merchant-Order-Id',
    supportsAutoRenewal: false,
    supportsPartialRefund: true,
    retryScheduleHours: [12, 48, 120],
    verificationMode: 'rsa_signed_callback_plus_query',
    serverEnvPrefix: 'KBZPAY_',
  },
  wavepay: {
    id: 'wavepay',
    displayName: 'WavePay',
    regionLabel: 'Myanmar Mobile Money',
    supportedCurrencies: ['MMK'],
    webhookSignatureHeader: 'X-Wave-HMAC-SHA256',
    idempotencyHeader: 'X-Idempotency-Key',
    supportsAutoRenewal: false,
    supportsPartialRefund: true,
    retryScheduleHours: [12, 48, 120],
    verificationMode: 'hmac_sha256_webhook_plus_api',
    serverEnvPrefix: 'WAVEPAY_',
  },
};
