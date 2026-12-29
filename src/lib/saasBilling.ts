import type { CurrencyCode, SubscriptionPlan, TenantLicense, TenantPayment } from '../types/erp';

// ============================================================================
// 1. Two-Flow POS SaaS Billing Domain Types
//    Flow A: Platform -> Merchant (subscriptions, transaction commissions, settlements)
//    Flow B: Merchant -> Customer (POS sales receipts, handled by erpService/accounting)
// ============================================================================

export type BillingTier = 'free' | 'basic' | 'pro' | 'enterprise';
export type BusinessType =
  | 'retail'
  | 'wholesale'
  | 'fnb'
  | 'pharmacy'
  | 'mini_mart'
  | 'fashion'
  | 'electronics'
  | 'services';

export type TenantLifecycleStatus =
  | 'Registered'
  | 'KYC_Pending'
  | 'KYC_Verified'
  | 'Trial'
  | 'Active'
  | 'Past_Due'
  | 'Grace'
  | 'Suspended'
  | 'Cancelled'
  | 'Churned';

export type TenantPaymentStatus = 'Paid' | 'Past Due' | 'Grace' | 'Delinquent';
export type OnboardingStage = 'Registered' | 'KYC' | 'Live';
export type BillingGateway = 'stripe' | 'kbzpay' | 'wavepay';
export type SettlementCycle = 'daily' | 'monthly';
export type InvoiceStatus =
  | 'draft'
  | 'open'
  | 'paid'
  | 'past_due'
  | 'void'
  | 'uncollectible'
  | 'refunded';

export interface BillingTierSpec {
  id: BillingTier;
  label: string;
  monthlyFeeMmk: number;
  annualFeeMmk: number;
  trialDays: number;
  graceDays: number;
  maxProducts: number;
  maxUsers: number;
  includedTxPerMonth: number;
  /** Default commission rate in basis points (100 bps = 1.00%) */
  commissionBps: number;
  /** Flat fee per transaction in MMK */
  flatTxFeeMmk: number;
  features: string[];
}

export const BILLING_TIERS: Record<BillingTier, BillingTierSpec> = {
  free: {
    id: 'free',
    label: 'Free',
    monthlyFeeMmk: 0,
    annualFeeMmk: 0,
    trialDays: 0,
    graceDays: 0,
    maxProducts: 50,
    maxUsers: 1,
    includedTxPerMonth: 150,
    commissionBps: 150, // 1.50%
    flatTxFeeMmk: 100,
    features: ['1 POS terminal', 'Basic inventory', 'Community support'],
  },
  basic: {
    id: 'basic',
    label: 'Basic',
    monthlyFeeMmk: 25_000,
    annualFeeMmk: 250_000, // 2 months free
    trialDays: 14,
    graceDays: 7,
    maxProducts: 1_000,
    maxUsers: 5,
    includedTxPerMonth: 2_000,
    commissionBps: 90, // 0.90%
    flatTxFeeMmk: 50,
    features: ['FIFO inventory', 'Multi-tender POS', 'Barcode labels', 'Email support'],
  },
  pro: {
    id: 'pro',
    label: 'Pro',
    monthlyFeeMmk: 65_000,
    annualFeeMmk: 650_000,
    trialDays: 14,
    graceDays: 10,
    maxProducts: 10_000,
    maxUsers: 20,
    includedTxPerMonth: 15_000,
    commissionBps: 50, // 0.50%
    flatTxFeeMmk: 25,
    features: ['Maker-Checker approvals', 'Double-entry GL', 'Multi-warehouse', 'Priority support'],
  },
  enterprise: {
    id: 'enterprise',
    label: 'Enterprise',
    monthlyFeeMmk: 180_000,
    annualFeeMmk: 1_800_000,
    trialDays: 30,
    graceDays: 14,
    maxProducts: 1_000_000,
    maxUsers: 500,
    includedTxPerMonth: 100_000,
    commissionBps: 25, // 0.25%
    flatTxFeeMmk: 0,
    features: ['Dedicated SLA', 'Custom API & webhooks', 'SSO & audit retention', 'Account manager'],
  },
};

export const BILLING_TIER_ORDER: BillingTier[] = ['free', 'basic', 'pro', 'enterprise'];

export interface VolumePricingBand {
  upToVolumeMmk: number | null; // null = unbounded
  commissionBps: number;
  label: string;
}

export const VOLUME_PRICING_BANDS: VolumePricingBand[] = [
  { upToVolumeMmk: 5_000_000, commissionBps: 90, label: '0 – 5M MMK (0.90%)' },
  { upToVolumeMmk: 25_000_000, commissionBps: 60, label: '5M – 25M MMK (0.60%)' },
  { upToVolumeMmk: 100_000_000, commissionBps: 35, label: '25M – 100M MMK (0.35%)' },
  { upToVolumeMmk: null, commissionBps: 20, label: '100M+ MMK (0.20%)' },
];

export function mapLegacyPlanToTier(plan: SubscriptionPlan): BillingTier {
  switch (plan) {
    case 'trial':
      return 'free';
    case 'starter':
      return 'basic';
    case 'business':
      return 'pro';
    case 'enterprise':
      return 'enterprise';
  }
}

// ============================================================================
// 2. Proration & Subscription Billing Calculators
// ============================================================================

export interface ProrationInput {
  fromTier: BillingTier;
  toTier: BillingTier;
  cycle: 'monthly' | 'annual';
  periodStartMs: number;
  periodEndMs: number;
  changeAtMs: number;
}

export interface ProrationResult {
  fromTier: BillingTier;
  toTier: BillingTier;
  direction: 'upgrade' | 'downgrade' | 'same';
  totalPeriodDays: number;
  remainingDays: number;
  unusedFraction: number;
  unusedCreditMmk: number;
  newChargeMmk: number;
  netDueNowMmk: number;
  creditCarryForwardMmk: number;
  applyImmediately: boolean;
}

export function calculatePlanProration(input: ProrationInput): ProrationResult {
  const fromSpec = BILLING_TIERS[input.fromTier];
  const toSpec = BILLING_TIERS[input.toTier];
  const fromFee = input.cycle === 'annual' ? fromSpec.annualFeeMmk : fromSpec.monthlyFeeMmk;
  const toFee = input.cycle === 'annual' ? toSpec.annualFeeMmk : toSpec.monthlyFeeMmk;

  const totalMs = Math.max(1, input.periodEndMs - input.periodStartMs);
  const clampedChange = Math.min(Math.max(input.changeAtMs, input.periodStartMs), input.periodEndMs);
  const remainingMs = Math.max(0, input.periodEndMs - clampedChange);
  const unusedFraction = remainingMs / totalMs;
  const totalPeriodDays = Math.round(totalMs / 86_400_000);
  const remainingDays = Math.round((remainingMs / 86_400_000) * 100) / 100;

  if (input.fromTier === input.toTier) {
    return {
      fromTier: input.fromTier,
      toTier: input.toTier,
      direction: 'same',
      totalPeriodDays,
      remainingDays,
      unusedFraction,
      unusedCreditMmk: 0,
      newChargeMmk: 0,
      netDueNowMmk: 0,
      creditCarryForwardMmk: 0,
      applyImmediately: false,
    };
  }

  const unusedCreditMmk = Math.round(fromFee * unusedFraction);
  const newChargeMmk = Math.round(toFee * unusedFraction);
  const delta = newChargeMmk - unusedCreditMmk;
  const direction = toFee > fromFee ? 'upgrade' : 'downgrade';

  return {
    fromTier: input.fromTier,
    toTier: input.toTier,
    direction,
    totalPeriodDays,
    remainingDays,
    unusedFraction: Math.round(unusedFraction * 10_000) / 10_000,
    unusedCreditMmk,
    newChargeMmk,
    netDueNowMmk: Math.max(0, delta),
    creditCarryForwardMmk: Math.max(0, -delta),
    // Upgrades activate immediately with prorated charge; downgrades typically schedule at period end
    applyImmediately: direction === 'upgrade',
  };
}

// ============================================================================
// 3. Transaction Billing: Tiered Volume Commission & Settlement
// ============================================================================

export interface TransactionFeeInput {
  grossAmountMmk: number;
  cumulativeMonthVolumeMmk: number;
  txCountThisMonth: number;
  tier: BillingTier;
  useProgressiveVolumeBands?: boolean;
}

export interface TransactionFeeResult {
  grossAmountMmk: number;
  commissionMmk: number;
  flatFeeMmk: number;
  totalPlatformFeeMmk: number;
  netMerchantPayoutMmk: number;
  effectiveBps: number;
  appliedBandLabel: string;
}

/**
 * Calculates per-transaction platform fee for Flow A (Platform -> Merchant).
 * Supports progressive marginal volume bands OR tier fixed commission + overage flat fee.
 */
export function calculateTransactionFee(input: TransactionFeeInput): TransactionFeeResult {
  const gross = Math.max(0, Math.round(input.grossAmountMmk));
  const tierSpec = BILLING_TIERS[input.tier];

  if (gross === 0) {
    return {
      grossAmountMmk: 0,
      commissionMmk: 0,
      flatFeeMmk: 0,
      totalPlatformFeeMmk: 0,
      netMerchantPayoutMmk: 0,
      effectiveBps: 0,
      appliedBandLabel: 'N/A',
    };
  }

  let commissionMmk = 0;
  let appliedBandLabel = `${(tierSpec.commissionBps / 100).toFixed(2)}% (${tierSpec.label})`;

  if (input.useProgressiveVolumeBands !== false) {
    let remaining = gross;
    let cursor = Math.max(0, Math.round(input.cumulativeMonthVolumeMmk));
    let prevCap = 0;
    const labels: string[] = [];

    for (const band of VOLUME_PRICING_BANDS) {
      if (remaining <= 0) break;
      const cap = band.upToVolumeMmk;
      if (cap !== null && cursor >= cap) {
        prevCap = cap;
        continue;
      }
      const roomInBand = cap === null ? remaining : Math.max(0, cap - Math.max(cursor, prevCap));
      const slice = Math.min(remaining, roomInBand);
      commissionMmk += Math.round((slice * band.commissionBps) / 10_000);
      labels.push(band.label);
      remaining -= slice;
      cursor += slice;
      if (cap !== null) prevCap = cap;
    }
    appliedBandLabel = labels.join(' + ') || appliedBandLabel;
  } else {
    commissionMmk = Math.round((gross * tierSpec.commissionBps) / 10_000);
  }

  const isOverQuota = input.txCountThisMonth > tierSpec.includedTxPerMonth;
  const flatFeeMmk = isOverQuota ? tierSpec.flatTxFeeMmk : 0;
  const totalPlatformFeeMmk = Math.min(gross, commissionMmk + flatFeeMmk);
  const netMerchantPayoutMmk = gross - totalPlatformFeeMmk;
  const effectiveBps = Math.round((totalPlatformFeeMmk / gross) * 10_000);

  return {
    grossAmountMmk: gross,
    commissionMmk,
    flatFeeMmk,
    totalPlatformFeeMmk,
    netMerchantPayoutMmk,
    effectiveBps,
    appliedBandLabel,
  };
}

export interface SettlementItem {
  txId: string;
  grossMmk: number;
  refundMmk: number;
  platformFeeMmk: number;
}

export interface SettlementBatchSummary {
  cycle: SettlementCycle;
  periodKey: string;
  txCount: number;
  grossSalesMmk: number;
  refundsMmk: number;
  totalPlatformFeesMmk: number;
  netPayoutMmk: number;
  idempotencyKey: string;
}

export function buildMerchantSettlementBatch(params: {
  tenantId: string;
  cycle: SettlementCycle;
  periodKey: string; // e.g., '2026-12-28' (daily) or '2026-12' (monthly)
  items: SettlementItem[];
}): SettlementBatchSummary {
  const grossSalesMmk = params.items.reduce((s, i) => s + Math.max(0, Math.round(i.grossMmk)), 0);
  const refundsMmk = params.items.reduce((s, i) => s + Math.max(0, Math.round(i.refundMmk)), 0);
  const totalPlatformFeesMmk = params.items.reduce(
    (s, i) => s + Math.max(0, Math.round(i.platformFeeMmk)),
    0,
  );
  const netPayoutMmk = grossSalesMmk - refundsMmk - totalPlatformFeesMmk;

  return {
    cycle: params.cycle,
    periodKey: params.periodKey,
    txCount: params.items.length,
    grossSalesMmk,
    refundsMmk,
    totalPlatformFeesMmk,
    netPayoutMmk,
    idempotencyKey: `stl_${params.tenantId}_${params.cycle}_${params.periodKey}`,
  };
}

// ============================================================================
// 4. Dunning Schedule & Idempotency Keys
// ============================================================================

export interface DunningStage {
  dayOffset: number;
  stageName: string;
  channel: ('email' | 'sms' | 'in_app' | 'webhook')[];
  targetLifecycleStatus: TenantLifecycleStatus;
  retryCharge: boolean;
  actionSummary: string;
}

export const DUNNING_SCHEDULE: DunningStage[] = [
  {
    dayOffset: 0,
    stageName: 'Payment Failed',
    channel: ['email', 'in_app', 'webhook'],
    targetLifecycleStatus: 'Past_Due',
    retryCharge: true,
    actionSummary: 'Mark invoice past_due; notify owner; schedule retry #1 in 24h.',
  },
  {
    dayOffset: 3,
    stageName: 'Retry #2 + Reminder',
    channel: ['email', 'sms', 'in_app'],
    targetLifecycleStatus: 'Past_Due',
    retryCharge: true,
    actionSummary: 'Retry tokenized card/wallet mandate; send urgent payment link.',
  },
  {
    dayOffset: 7,
    stageName: 'Grace Period Activated',
    channel: ['email', 'sms', 'in_app'],
    targetLifecycleStatus: 'Grace',
    retryCharge: true,
    actionSummary: 'Read/write POS stays online with banner warning; retry #3.',
  },
  {
    dayOffset: 14,
    stageName: 'Grace Expired — Suspend',
    channel: ['email', 'sms', 'webhook'],
    targetLifecycleStatus: 'Suspended',
    retryCharge: false,
    actionSummary: 'Disable cloud sync & checkout writes; preserve tenant data read-only.',
  },
  {
    dayOffset: 44,
    stageName: 'Auto-Cancel Subscription',
    channel: ['email', 'webhook'],
    targetLifecycleStatus: 'Cancelled',
    retryCharge: false,
    actionSummary: 'Cancel recurring renewal; mark open invoice uncollectible; offer export.',
  },
  {
    dayOffset: 90,
    stageName: 'Churned Archive',
    channel: ['webhook'],
    targetLifecycleStatus: 'Churned',
    retryCharge: false,
    actionSummary: 'Move to churned cohort; retain encrypted archival backup per retention policy.',
  },
];

export function evaluateDunningStage(daysPastDue: number): DunningStage {
  const days = Math.max(0, Math.floor(daysPastDue));
  let matched = DUNNING_SCHEDULE[0];
  for (const stage of DUNNING_SCHEDULE) {
    if (days >= stage.dayOffset) matched = stage;
  }
  return matched;
}

export function buildBillingIdempotencyKey(params: {
  scope: 'invoice' | 'charge' | 'refund' | 'settlement' | 'webhook';
  tenantId: string;
  refId: string;
  attempt?: number;
}): string {
  const cleanTenant = params.tenantId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32);
  const cleanRef = params.refId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48);
  const suffix = params.attempt ? `_a${params.attempt}` : '';
  return `${params.scope}_${cleanTenant}_${cleanRef}${suffix}`;
}

// ============================================================================
// 5. Tenant Lifecycle State Machine (10 States with Triggers & Side Effects)
// ============================================================================

export interface LifecycleTransitionSpec {
  to: TenantLifecycleStatus;
  trigger: string;
  sideEffects: string[];
  allowedActors: ('system' | 'billing_webhook' | 'platform_admin' | 'tenant_owner')[];
}

export const TENANT_LIFECYCLE_ORDER: TenantLifecycleStatus[] = [
  'Registered',
  'KYC_Pending',
  'KYC_Verified',
  'Trial',
  'Active',
  'Past_Due',
  'Grace',
  'Suspended',
  'Cancelled',
  'Churned',
];

export const TENANT_LIFECYCLE_TRANSITIONS: Record<TenantLifecycleStatus, LifecycleTransitionSpec[]> = {
  Registered: [
    {
      to: 'KYC_Pending',
      trigger: 'kyc_submitted',
      sideEffects: ['Create KYC review task', 'Send verification received email', 'Keep POS writes locked'],
      allowedActors: ['tenant_owner', 'system'],
    },
    {
      to: 'Cancelled',
      trigger: 'signup_abandoned',
      sideEffects: ['Release reserved store slug/email lock after TTL'],
      allowedActors: ['platform_admin', 'system'],
    },
  ],
  KYC_Pending: [
    {
      to: 'KYC_Verified',
      trigger: 'kyc_approved',
      sideEffects: ['Mark business verified', 'Unlock trial provisioning', 'Emit audit event'],
      allowedActors: ['platform_admin'],
    },
    {
      to: 'Registered',
      trigger: 'kyc_rejected_resubmit',
      sideEffects: ['Record rejection reason', 'Notify owner to re-upload documents'],
      allowedActors: ['platform_admin'],
    },
  ],
  KYC_Verified: [
    {
      to: 'Trial',
      trigger: 'trial_started',
      sideEffects: ['Provision tenant DB & default warehouse', 'Set trial_ends_at (+14/+30d)', 'Enable cloud sync'],
      allowedActors: ['platform_admin', 'system', 'tenant_owner'],
    },
    {
      to: 'Active',
      trigger: 'first_invoice_paid',
      sideEffects: ['Provision tenant DB', 'Activate subscription', 'Issue paid PDF invoice'],
      allowedActors: ['billing_webhook', 'platform_admin'],
    },
  ],
  Trial: [
    {
      to: 'Active',
      trigger: 'subscription_paid',
      sideEffects: ['Clear trial flag', 'Start billing period', 'Issue tax invoice PDF'],
      allowedActors: ['billing_webhook', 'platform_admin'],
    },
    {
      to: 'Grace',
      trigger: 'trial_expired_with_grace',
      sideEffects: ['Display upgrade banner', 'Allow temporary POS access for grace window'],
      allowedActors: ['system', 'platform_admin'],
    },
    {
      to: 'Suspended',
      trigger: 'trial_expired_no_payment',
      sideEffects: ['Lock POS writes & cloud sync', 'Preserve data read-only'],
      allowedActors: ['system', 'platform_admin'],
    },
    {
      to: 'Cancelled',
      trigger: 'owner_cancelled_trial',
      sideEffects: ['Stop trial reminders', 'Schedule data export window'],
      allowedActors: ['tenant_owner', 'platform_admin'],
    },
  ],
  Active: [
    {
      to: 'Past_Due',
      trigger: 'renewal_charge_failed',
      sideEffects: ['Open invoice status=past_due', 'Start dunning Day 0', 'Schedule retry #1'],
      allowedActors: ['billing_webhook', 'system'],
    },
    {
      to: 'Suspended',
      trigger: 'admin_policy_suspend',
      sideEffects: ['Revoke active sync sessions', 'Block checkout writes', 'Log compliance reason'],
      allowedActors: ['platform_admin'],
    },
    {
      to: 'Cancelled',
      trigger: 'owner_requested_cancel',
      sideEffects: ['Disable auto_renew', 'Set cancel_at_period_end=true', 'Trigger exit survey'],
      allowedActors: ['tenant_owner', 'platform_admin'],
    },
  ],
  Past_Due: [
    {
      to: 'Active',
      trigger: 'invoice_paid',
      sideEffects: ['Clear dunning state', 'Extend current_period_end', 'Send payment receipt PDF'],
      allowedActors: ['billing_webhook', 'platform_admin'],
    },
    {
      to: 'Grace',
      trigger: 'dunning_day_7_reached',
      sideEffects: ['Set grace_ends_at', 'Show persistent billing warning in POS header'],
      allowedActors: ['system', 'platform_admin'],
    },
    {
      to: 'Cancelled',
      trigger: 'owner_cancelled_past_due',
      sideEffects: ['Disable auto_renew', 'Void pending retries'],
      allowedActors: ['tenant_owner', 'platform_admin'],
    },
  ],
  Grace: [
    {
      to: 'Active',
      trigger: 'invoice_paid',
      sideEffects: ['Restore normal billing state', 'Clear warning banner', 'Issue receipt PDF'],
      allowedActors: ['billing_webhook', 'platform_admin'],
    },
    {
      to: 'Suspended',
      trigger: 'grace_period_expired',
      sideEffects: ['Set syncEnabled=false', 'Block POS mutations', 'Keep read-only export enabled'],
      allowedActors: ['system', 'platform_admin'],
    },
    {
      to: 'Cancelled',
      trigger: 'owner_cancelled_grace',
      sideEffects: ['Stop dunning retries', 'Mark cancellation timestamp'],
      allowedActors: ['tenant_owner', 'platform_admin'],
    },
  ],
  Suspended: [
    {
      to: 'Active',
      trigger: 'arrears_settled_or_admin_restore',
      sideEffects: ['Re-enable cloud sync', 'Unlock POS writes', 'Emit reactivation audit log'],
      allowedActors: ['billing_webhook', 'platform_admin'],
    },
    {
      to: 'Cancelled',
      trigger: 'dunning_day_44_auto_cancel',
      sideEffects: ['Mark invoice uncollectible', 'Disable auto_renew', 'Notify owner of export deadline'],
      allowedActors: ['system', 'platform_admin', 'tenant_owner'],
    },
  ],
  Cancelled: [
    {
      to: 'Active',
      trigger: 'winback_reactivated',
      sideEffects: ['Start new billing cycle', 'Issue fresh invoice', 'Re-enable sync'],
      allowedActors: ['billing_webhook', 'platform_admin'],
    },
    {
      to: 'Churned',
      trigger: 'retention_window_elapsed_90d',
      sideEffects: ['Count in churn cohort metrics', 'Archive tenant snapshot'],
      allowedActors: ['system', 'platform_admin'],
    },
  ],
  Churned: [
    {
      to: 'Active',
      trigger: 'explicit_winback_reprovision',
      sideEffects: ['Restore archived backup', 'Create fresh subscription', 'Record win-back MRR'],
      allowedActors: ['platform_admin'],
    },
  ],
};

export interface StatusHistoryRecord {
  id: string;
  tenantId: string;
  fromStatus: TenantLifecycleStatus;
  toStatus: TenantLifecycleStatus;
  trigger: string;
  actor: string;
  reason: string;
  sideEffects: string[];
  occurredAtMs: number;
}

export function transitionTenantLifecycle(params: {
  tenantId: string;
  currentStatus: TenantLifecycleStatus;
  targetStatus: TenantLifecycleStatus;
  actorType: 'system' | 'billing_webhook' | 'platform_admin' | 'tenant_owner';
  actorName: string;
  reason: string;
  nowMs?: number;
}): { ok: true; record: StatusHistoryRecord; spec: LifecycleTransitionSpec } | { ok: false; error: string } {
  if (params.currentStatus === params.targetStatus) {
    return { ok: false, error: `Tenant is already in ${params.currentStatus} status.` };
  }
  const spec = TENANT_LIFECYCLE_TRANSITIONS[params.currentStatus].find(
    (t) => t.to === params.targetStatus,
  );
  if (!spec) {
    return {
      ok: false,
      error: `Invalid lifecycle transition: ${params.currentStatus} -> ${params.targetStatus}.`,
    };
  }
  if (!spec.allowedActors.includes(params.actorType)) {
    return {
      ok: false,
      error: `Actor "${params.actorType}" is not permitted to trigger ${params.currentStatus} -> ${params.targetStatus}.`,
    };
  }
  const cleanReason = params.reason.trim();
  if (cleanReason.length < 3) {
    return { ok: false, error: 'Please provide a brief reason for this lifecycle transition.' };
  }

  return {
    ok: true,
    spec,
    record: {
      id: `sh_${params.tenantId}_${params.nowMs ?? Date.now()}`,
      tenantId: params.tenantId,
      fromStatus: params.currentStatus,
      toStatus: params.targetStatus,
      trigger: spec.trigger,
      actor: params.actorName.trim().slice(0, 120),
      reason: cleanReason.slice(0, 300),
      sideEffects: spec.sideEffects,
      occurredAtMs: params.nowMs ?? Date.now(),
    },
  };
}

// ============================================================================
// 6. Tenant Classification, Query Engine, Cursor Pagination & Stats
// ============================================================================

export interface TenantBillingRecord {
  tenant_id: string;
  business_name: string;
  owner: string;
  tier: BillingTier;
  business_type: BusinessType;
  status: TenantLifecycleStatus;
  payment_status: TenantPaymentStatus;
  currency: CurrencyCode;
  region: string;
  onboarding_stage: OnboardingStage;
  onboarded_at: string; // ISO date
  last_active_at: string; // ISO date/time
  onboardedAtMs: number;
  lastActiveAtMs: number;
  expiresAtMs: number;
  MRR: number;
  tx_count_30d: number;
  LTV: number;
  daysPastDue: number;
  monthly_sales_volume_mmk?: number;
  monthly_tx_count?: number;
  commission_accrued_mmk?: number;
  commission_paid_mmk?: number;
  commission_outstanding_mmk?: number;
  /** Original live license reference when derived from Firestore TenantLicense */
  sourceLicense?: TenantLicense;
}

export interface TenantQueryParams {
  search?: string;
  tier?: BillingTier | 'all';
  business_type?: BusinessType | 'all';
  status?: TenantLifecycleStatus | 'all';
  payment_status?: TenantPaymentStatus | 'all';
  region?: string | 'all';
  currency?: string | 'all';
  onboarding_stage?: OnboardingStage | 'all';
  group_by?:
    | 'none'
    | 'tier'
    | 'business_type'
    | 'status'
    | 'payment_status'
    | 'region'
    | 'currency'
    | 'onboarding_stage';
  sort_by?: 'MRR' | 'last_active' | 'date' | 'LTV' | 'tx_count_30d';
  sort_dir?: 'asc' | 'desc';
  limit?: number;
  cursor?: string | null;
}

export interface TenantQueryResult {
  items: TenantBillingRecord[];
  totalMatched: number;
  nextCursor: string | null;
  hasMore: boolean;
  groups: { key: string; count: number; totalMrr: number; totalLtv: number }[];
}

function toMs(val: unknown, fallback: number): number {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (val && typeof val === 'object' && 'seconds' in val && typeof (val as { seconds: number }).seconds === 'number') {
    return (val as { seconds: number }).seconds * 1000;
  }
  return fallback;
}

function inferRegionFromPhone(phone?: string): string {
  const clean = (phone ?? '').trim();
  if (clean.startsWith('+66')) return 'TH-BKK';
  if (clean.startsWith('+65')) return 'SG';
  if (clean.startsWith('+1')) return 'US';
  return 'MM-YGN';
}

function inferBusinessType(name: string): BusinessType {
  const n = name.toLowerCase();
  if (/coffee|cafe|tea|food|bakery|restaur|kitchen|noodle/.test(n)) return 'fnb';
  if (/pharm|med|clinic|health/.test(n)) return 'pharmacy';
  if (/mart|grocer|mini|express/.test(n)) return 'mini_mart';
  if (/whole|distri|depot|bulk/.test(n)) return 'wholesale';
  if (/cloth|fashion|apparel|shoe|bag/.test(n)) return 'fashion';
  if (/tech|phone|mobile|elec|gadget/.test(n)) return 'electronics';
  if (/salon|spa|service|repair/.test(n)) return 'services';
  return 'retail';
}

export function deriveOnboardingStage(status: TenantLifecycleStatus): OnboardingStage {
  if (status === 'Registered') return 'Registered';
  if (status === 'KYC_Pending' || status === 'KYC_Verified') return 'KYC';
  return 'Live';
}

/**
 * Projects live Firestore TenantLicense + TenantPayment records into unified
 * TenantBillingRecord rows (preserving real revenue/LTV/expiry values).
 */
export function buildTenantBillingRecords(
  licenses: TenantLicense[],
  payments: TenantPayment[],
  nowMs: number = Date.now(),
  overrides?: Record<string, TenantLifecycleStatus>,
): TenantBillingRecord[] {
  const payStats = new Map<string, { ltv: number; count: number; lastPayMs: number }>();
  for (const p of payments) {
    const cur = payStats.get(p.storeId) ?? { ltv: 0, count: 0, lastPayMs: 0 };
    cur.ltv += Math.max(0, Number(p.amount) || 0);
    cur.count += 1;
    cur.lastPayMs = Math.max(cur.lastPayMs, toMs(p.createdAt, 0));
    payStats.set(p.storeId, cur);
  }

  return licenses.map((lic) => {
    const tier = mapLegacyPlanToTier(lic.plan);
    const stat = payStats.get(lic.storeId) ?? { ltv: 0, count: 0, lastPayMs: 0 };
    const msPastExpiry = Math.max(0, nowMs - (lic.expiresAtMs || nowMs));
    const daysPastDue = lic.expiresAtMs && lic.expiresAtMs < nowMs ? Math.floor(msPastExpiry / 86_400_000) : 0;

    let status: TenantLifecycleStatus;
    const override = overrides?.[lic.storeId];
    if (override) {
      status = override;
    } else if (lic.status === 'suspended') {
      status = 'Suspended';
    } else if (lic.status === 'trial') {
      status = daysPastDue > 7 ? 'Suspended' : daysPastDue > 0 ? 'Grace' : 'Trial';
    } else if (lic.status === 'expired' || daysPastDue > 0) {
      if (daysPastDue >= 90) status = 'Churned';
      else if (daysPastDue >= 44) status = 'Cancelled';
      else if (daysPastDue >= 14) status = 'Suspended';
      else if (daysPastDue >= 7) status = 'Grace';
      else status = 'Past_Due';
    } else {
      status = 'Active';
    }

    const payment_status: TenantPaymentStatus =
      status === 'Active' || status === 'Trial' || status === 'KYC_Verified' || status === 'KYC_Pending' || status === 'Registered'
        ? 'Paid'
        : status === 'Past_Due'
          ? 'Past Due'
          : status === 'Grace'
            ? 'Grace'
            : 'Delinquent';

    const onboardedAtMs = toMs(lic.createdAt, nowMs - 30 * 86_400_000);
    const lastActiveAtMs = Math.max(
      toMs(lic.updatedAt, 0),
      stat.lastPayMs,
      onboardedAtMs,
    );
    const region = inferRegionFromPhone(lic.contactPhone);
    const currency: CurrencyCode =
      region === 'TH-BKK' ? 'THB' : region === 'SG' || region === 'US' ? 'USD' : 'MMK';
    const mrr =
      status === 'Active' || status === 'Past_Due' || status === 'Grace'
        ? Math.max(0, Number(lic.monthlyFee) || BILLING_TIERS[tier].monthlyFeeMmk)
        : 0;

    return {
      tenant_id: lic.storeId,
      business_name: lic.storeName,
      owner: lic.ownerEmail,
      tier,
      business_type: inferBusinessType(lic.storeName),
      status,
      payment_status,
      currency,
      region,
      onboarding_stage: deriveOnboardingStage(status),
      onboarded_at: new Date(onboardedAtMs).toISOString().slice(0, 10),
      last_active_at: new Date(lastActiveAtMs).toISOString().slice(0, 10),
      onboardedAtMs,
      lastActiveAtMs,
      expiresAtMs: lic.expiresAtMs,
      MRR: mrr,
      // Payment/invoice count serves as observed 30d platform activity when merchant tx telemetry isn't aggregated yet
      tx_count_30d: Math.max(stat.count, Math.round(lic.monthlyTxCount ?? 0)),
      LTV: stat.ltv,
      daysPastDue,
      monthly_sales_volume_mmk: Math.max(0, Math.round(lic.monthlySalesVolumeMmk ?? 0)),
      monthly_tx_count: Math.max(0, Math.round(lic.monthlyTxCount ?? 0)),
      commission_accrued_mmk: Math.max(0, Math.round(lic.commissionAccruedMmk ?? 0)),
      commission_paid_mmk: Math.max(0, Math.round(lic.commissionPaidMmk ?? 0)),
      commission_outstanding_mmk: Math.max(0, Math.round(lic.commissionOutstandingMmk ?? 0)),
      sourceLicense: lic,
    };
  });
}

function encodeCursor(index: number, sortVal: number, tenantId: string): string {
  const raw = `${index}|${sortVal}|${tenantId}`;
  if (typeof btoa === 'function') return btoa(raw);
  return Buffer.from(raw, 'utf8').toString('base64');
}

function decodeCursor(cursor: string | null | undefined): { offset: number; lastId: string } | null {
  if (!cursor) return null;
  try {
    const raw =
      typeof atob === 'function' ? atob(cursor) : Buffer.from(cursor, 'base64').toString('utf8');
    const [idxStr, , lastId] = raw.split('|');
    const offset = Number(idxStr);
    if (!Number.isFinite(offset) || offset < 0) return null;
    return { offset, lastId: lastId || '' };
  } catch {
    return null;
  }
}

export function queryTenantBillingRecords(
  records: TenantBillingRecord[],
  params: TenantQueryParams,
): TenantQueryResult {
  const q = (params.search ?? '').trim().toLowerCase();
  const filtered = records.filter((r) => {
    if (params.tier && params.tier !== 'all' && r.tier !== params.tier) return false;
    if (params.business_type && params.business_type !== 'all' && r.business_type !== params.business_type) return false;
    if (params.status && params.status !== 'all' && r.status !== params.status) return false;
    if (params.payment_status && params.payment_status !== 'all' && r.payment_status !== params.payment_status) return false;
    if (params.region && params.region !== 'all' && r.region !== params.region) return false;
    if (params.currency && params.currency !== 'all' && r.currency !== params.currency) return false;
    if (params.onboarding_stage && params.onboarding_stage !== 'all' && r.onboarding_stage !== params.onboarding_stage) return false;
    if (
      q &&
      !r.tenant_id.toLowerCase().includes(q) &&
      !r.business_name.toLowerCase().includes(q) &&
      !r.owner.toLowerCase().includes(q) &&
      !r.region.toLowerCase().includes(q)
    ) {
      return false;
    }
    return true;
  });

  const sortBy = params.sort_by ?? 'MRR';
  const dir = params.sort_dir === 'asc' ? 1 : -1;
  const sortValue = (r: TenantBillingRecord): number => {
    switch (sortBy) {
      case 'last_active':
        return r.lastActiveAtMs;
      case 'date':
        return r.onboardedAtMs;
      case 'LTV':
        return r.LTV;
      case 'tx_count_30d':
        return r.tx_count_30d;
      default:
        return r.MRR;
    }
  };

  const sorted = [...filtered].sort((a, b) => {
    const diff = (sortValue(a) - sortValue(b)) * dir;
    if (diff !== 0) return diff;
    return a.tenant_id.localeCompare(b.tenant_id);
  });

  // Grouping summary (GET /tenants?group_by=...)
  const groupField = params.group_by && params.group_by !== 'none' ? params.group_by : null;
  const groupsMap = new Map<string, { key: string; count: number; totalMrr: number; totalLtv: number }>();
  if (groupField) {
    for (const r of sorted) {
      const k = String(r[groupField]);
      const g = groupsMap.get(k) ?? { key: k, count: 0, totalMrr: 0, totalLtv: 0 };
      g.count += 1;
      g.totalMrr += r.MRR;
      g.totalLtv += r.LTV;
      groupsMap.set(k, g);
    }
  }
  const groups = Array.from(groupsMap.values()).sort((a, b) => b.totalMrr - a.totalMrr || b.count - a.count);

  // Cursor pagination
  const limit = Math.max(1, Math.min(200, params.limit ?? 20));
  const decoded = decodeCursor(params.cursor);
  const startIdx = decoded ? decoded.offset : 0;
  const page = sorted.slice(startIdx, startIdx + limit);
  const nextOffset = startIdx + page.length;
  const hasMore = nextOffset < sorted.length;
  const lastRow = page[page.length - 1];
  const nextCursor = hasMore && lastRow ? encodeCursor(nextOffset, sortValue(lastRow), lastRow.tenant_id) : null;

  return {
    items: page,
    totalMatched: sorted.length,
    nextCursor,
    hasMore,
    groups,
  };
}

function escapeCsvCell(raw: string | number): string {
  let s = String(raw);
  // Mitigate spreadsheet formula injection (CWE-1236)
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  if (/[",\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

export function buildTenantExportCsv(records: TenantBillingRecord[]): string {
  const headers = [
    'tenant_id',
    'business_name',
    'owner',
    'tier',
    'business_type',
    'status',
    'payment_status',
    'currency',
    'region',
    'onboarded_at',
    'last_active_at',
    'MRR',
    'tx_count_30d',
    'LTV',
  ];
  const lines = [headers.join(',')];
  for (const r of records) {
    lines.push(
      [
        r.tenant_id,
        r.business_name,
        r.owner,
        r.tier,
        r.business_type,
        r.status,
        r.payment_status,
        r.currency,
        r.region,
        r.onboarded_at,
        r.last_active_at,
        r.MRR,
        r.tx_count_30d,
        r.LTV,
      ]
        .map(escapeCsvCell)
        .join(','),
    );
  }
  return lines.join('\n');
}

export interface SaasBillingStats {
  totalTenants: number;
  totalMrr: number;
  totalLtv: number;
  arr: number;
  churnRatePct: number;
  tenantsByStatus: { status: TenantLifecycleStatus; count: number; mrr: number }[];
  mrrByTier: { tier: BillingTier; label: string; count: number; mrr: number }[];
  churnTrend: { month: string; active: number; churned: number; churnPct: number }[];
  pastDueAlerts: TenantBillingRecord[];
  top10Tenants: TenantBillingRecord[];
}

export function computeSaasBillingStats(
  records: TenantBillingRecord[],
  nowMs: number = Date.now(),
): SaasBillingStats {
  const statusMap = new Map<TenantLifecycleStatus, { count: number; mrr: number }>();
  const tierMap = new Map<BillingTier, { count: number; mrr: number }>();
  for (const t of BILLING_TIER_ORDER) tierMap.set(t, { count: 0, mrr: 0 });

  let totalMrr = 0;
  let totalLtv = 0;
  let churnedOrCancelled = 0;

  for (const r of records) {
    totalMrr += r.MRR;
    totalLtv += r.LTV;
    if (r.status === 'Churned' || r.status === 'Cancelled') churnedOrCancelled += 1;

    const sEntry = statusMap.get(r.status) ?? { count: 0, mrr: 0 };
    sEntry.count += 1;
    sEntry.mrr += r.MRR;
    statusMap.set(r.status, sEntry);

    const tEntry = tierMap.get(r.tier) ?? { count: 0, mrr: 0 };
    tEntry.count += 1;
    tEntry.mrr += r.MRR;
    tierMap.set(r.tier, tEntry);
  }

  const tenantsByStatus = TENANT_LIFECYCLE_ORDER.map((status) => ({
    status,
    count: statusMap.get(status)?.count ?? 0,
    mrr: statusMap.get(status)?.mrr ?? 0,
  })).filter((row) => row.count > 0 || ['Trial', 'Active', 'Past_Due', 'Grace', 'Suspended', 'Cancelled', 'Churned'].includes(row.status));

  const mrrByTier = BILLING_TIER_ORDER.map((tier) => ({
    tier,
    label: BILLING_TIERS[tier].label,
    count: tierMap.get(tier)?.count ?? 0,
    mrr: tierMap.get(tier)?.mrr ?? 0,
  }));

  // Monthly churn trend across the last 6 months computed from observed tenant cohorts
  const churnTrend: SaasBillingStats['churnTrend'] = [];
  const nowDate = new Date(nowMs);
  for (let i = 5; i >= 0; i -= 1) {
    const d = new Date(Date.UTC(nowDate.getUTCFullYear(), nowDate.getUTCMonth() - i, 1));
    const endOfMonthMs = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0, 23, 59, 59, 999);
    const label = d.toISOString().slice(0, 7);
    const cohort = records.filter((r) => r.onboardedAtMs <= endOfMonthMs);
    const churnedInCohort = cohort.filter(
      (r) =>
        (r.status === 'Churned' || r.status === 'Cancelled') &&
        r.expiresAtMs <= endOfMonthMs,
    ).length;
    const activeInCohort = Math.max(0, cohort.length - churnedInCohort);
    const churnPct =
      cohort.length > 0 ? Math.round((churnedInCohort / cohort.length) * 1000) / 10 : 0;
    churnTrend.push({ month: label, active: activeInCohort, churned: churnedInCohort, churnPct });
  }

  const pastDueAlerts = records
    .filter((r) => r.status === 'Past_Due' || r.status === 'Grace' || r.status === 'Suspended')
    .sort((a, b) => b.daysPastDue - a.daysPastDue || b.MRR - a.MRR);

  const top10Tenants = [...records]
    .sort((a, b) => b.MRR - a.MRR || b.LTV - a.LTV)
    .slice(0, 10);

  return {
    totalTenants: records.length,
    totalMrr,
    totalLtv,
    arr: totalMrr * 12,
    churnRatePct:
      records.length > 0 ? Math.round((churnedOrCancelled / records.length) * 1000) / 10 : 0,
    tenantsByStatus,
    mrrByTier,
    churnTrend,
    pastDueAlerts,
    top10Tenants,
  };
}
