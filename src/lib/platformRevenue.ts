import {
  BILLING_TIERS,
  mapLegacyPlanToTier,
  type BillingTier,
  type SettlementCycle,
  type TenantBillingRecord,
  type TenantLifecycleStatus,
} from './saasBilling.ts';
import {
  buildSaaSJournalEntry,
  getPublishedVersion,
  seedDefaultPricingVersions,
  type PricingPlanVersion,
  type SaaSJournalEntry,
} from './dynamicPricing.ts';
import type { CurrencyCode, Sale, TenantLicense } from '../types/erp.ts';

// ============================================================================
// Transaction Commission Revenue & Platform Billing Summary Engine
// Strictly Flow A (Platform -> Merchant). Never deducted at POS checkout.
// ============================================================================

export type CommissionSettlementStatus = 'pending' | 'invoiced' | 'paid' | 'past_due' | 'grace' | 'suspended';

export interface TenantSalesVolumeSnapshot {
  storeId: string;
  periodKey: string; // e.g. '2026-12'
  monthlySalesVolumeMmk: number;
  monthlyRefundsMmk: number;
  monthlyTxCount: number;
  dailyBuckets: { date: string; volumeMmk: number; refundsMmk: number; txCount: number }[];
  aggregatedAtMs: number;
}

export interface CommissionSettlementRecord {
  settlementId: string;
  tenantId: string;
  ownerEmail?: string | null;
  businessName: string;
  tier: BillingTier;
  periodKey: string; // '2026-12' (monthly) or '2026-12-28' (daily)
  cycle: SettlementCycle;
  grossVolumeMmk: number;
  refundsMmk: number;
  netVolumeMmk: number;
  txCount: number;
  commissionBps: number;
  flatFeeMmk: number;
  commissionAccruedMmk: number;
  flatFeeTotalMmk: number;
  totalCommissionMmk: number;
  paidAmountMmk: number;
  outstandingAmountMmk: number;
  status: CommissionSettlementStatus;
  invoiceNo: string | null;
  paymentRef: string | null;
  dueAtMs: number;
  settledAtMs: number | null;
  idempotencyKey: string;
  ledgerEntryId: string | null;
  createdAtMs: number;
}

export interface TenantBillingSummary {
  tenant_id: string;
  business_name: string;
  owner: string;
  tier: BillingTier;
  currency: CurrencyCode;
  status: TenantLifecycleStatus;
  period_key: string;
  active_plan_version_id: string;
  active_commission_bps: number;
  active_commission_pct: number;
  active_flat_fee_mmk: number;
  subscription_mrr_mmk: number;
  subscription_unpaid_mmk: number;
  monthly_sales_volume_mmk: number;
  monthly_refunds_mmk: number;
  monthly_tx_count: number;
  commission_percentage_mmk: number;
  commission_flat_total_mmk: number;
  commission_accrued_mmk: number;
  commission_paid_mmk: number;
  commission_outstanding_mmk: number;
  combined_outstanding_mmk: number;
  days_past_due: number;
  dunning_stage: 'current' | 'past_due' | 'grace' | 'suspended';
  lock_enforced: boolean;
  lock_reason: string | null;
  settlements: CommissionSettlementRecord[];
  daily_usage_preview: {
    date: string;
    volume_mmk: number;
    tx_count: number;
    commission_mmk: number;
    flat_fee_mmk: number;
    total_mmk: number;
  }[];
  double_entry_accrual: SaaSJournalEntry | null;
}

export interface TopTenantCommissionRow {
  tenant_id: string;
  business_name: string;
  tier: BillingTier;
  status: TenantLifecycleStatus;
  currency: CurrencyCode;
  monthly_sales_volume_mmk: number;
  monthly_tx_count: number;
  commission_bps: number;
  flat_fee_mmk: number;
  subscription_mrr_mmk: number;
  commission_accrued_mmk: number;
  commission_paid_mmk: number;
  commission_outstanding_mmk: number;
  total_revenue_mmk: number;
}

export interface PlatformRevenueDashboard {
  period_key: string;
  subscription_mrr_mmk: number;
  commission_earned_month_mmk: number;
  commission_paid_mmk: number;
  commission_unsettled_mmk: number;
  total_revenue_mmk: number;
  total_sales_volume_mmk: number;
  combined_outstanding_mmk: number;
  past_due_count: number;
  grace_count: number;
  suspended_count: number;
  revenue_by_tier: {
    tier: BillingTier;
    label: string;
    tenant_count: number;
    subscription_mrr_mmk: number;
    commission_earned_mmk: number;
    total_revenue_mmk: number;
  }[];
  top_tenants_by_commission: TopTenantCommissionRow[];
}

export type BulkBillingMode = 'auto' | 'manual';

export interface BulkBillingPolicy {
  mode: BulkBillingMode;
  autoEnabled: boolean;
  autoRunDay: number; // 1..28 (default 1 = 1st of every month)
  defaultManualPeriod: string | null; // YYYY-MM or null
  skipZeroCommission: boolean;
  skipAlreadyIssued: boolean;
  lastAutoRunPeriod: string | null; // Prevents duplicate auto runs for same month
  lastRunAtMs: number | null;
  lastRunMode: BulkBillingMode | null;
  lastRunPeriod: string | null;
  lastRunSummary: string | null;
  updatedByEmail?: string | null;
}

export const DEFAULT_BULK_BILLING_POLICY: BulkBillingPolicy = {
  mode: 'manual',
  autoEnabled: false,
  autoRunDay: 1,
  defaultManualPeriod: null,
  skipZeroCommission: true,
  skipAlreadyIssued: true,
  lastAutoRunPeriod: null,
  lastRunAtMs: null,
  lastRunMode: null,
  lastRunPeriod: null,
  lastRunSummary: null,
  updatedByEmail: null,
};

export interface BulkBillingPlanItem {
  tenantId: string;
  businessName: string;
  ownerEmail: string;
  periodKey: string;
  volumeMmk: number;
  txCount: number;
  commissionMmk: number;
  invoiceNo: string;
  existingStatus: CommissionSettlementStatus | null;
  summary: TenantBillingSummary;
  settlement: CommissionSettlementRecord;
  journalEntry: SaaSJournalEntry | null;
  licensePatch: {
    monthlySalesVolumeMmk: number;
    monthlyTxCount: number;
    commissionAccruedMmk: number;
    commissionPaidMmk: number;
    commissionOutstandingMmk: number;
    lastCommissionPeriod: string;
    unpaidBalanceDueAtMs: number | null;
  };
}

export interface BulkBillingPlanResult {
  periodKey: string;
  toIssue: BulkBillingPlanItem[];
  skippedPaid: { tenantId: string; businessName: string; invoiceNo: string }[];
  skippedExisting: { tenantId: string; businessName: string; invoiceNo: string; status: CommissionSettlementStatus }[];
  skippedZero: { tenantId: string; businessName: string }[];
  totalCommissionMmk: number;
}

export function isValidBillingPeriod(periodKey: string): boolean {
  if (!/^\d{4}-\d{2}$/.test(periodKey)) return false;
  const month = Number(periodKey.slice(5, 7));
  const year = Number(periodKey.slice(0, 4));
  return year >= 2020 && year <= 2100 && month >= 1 && month <= 12;
}

export function getUtcMonthKey(nowMs: number = Date.now()): string {
  const d = new Date(nowMs);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

export function getPreviousUtcMonthKey(nowMs: number = Date.now()): string {
  const d = new Date(nowMs);
  const year = d.getUTCFullYear();
  const monthIndex = d.getUTCMonth(); // 0..11
  const prev = new Date(Date.UTC(year, monthIndex - 1, 1));
  return `${prev.getUTCFullYear()}-${String(prev.getUTCMonth() + 1).padStart(2, '0')}`;
}

/**
 * Returns strict inclusive ISO date bounds (YYYY-MM-DD) for a single calendar month.
 * Ensures querying e.g. 2026-11 on 2026-12-30 excludes all December sales.
 */
export function getMonthDateRange(periodKey: string): {
  startDate: string;
  endDate: string;
  daysInMonth: number;
} {
  if (!isValidBillingPeriod(periodKey)) {
    const fallback = getUtcMonthKey();
    return getMonthDateRange(fallback);
  }
  const year = Number(periodKey.slice(0, 4));
  const month = Number(periodKey.slice(5, 7)); // 1..12
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return {
    startDate: `${periodKey}-01`,
    endDate: `${periodKey}-${String(daysInMonth).padStart(2, '0')}`,
    daysInMonth,
  };
}

export function formatBillingPeriodLabel(periodKey: string): string {
  if (!isValidBillingPeriod(periodKey)) return periodKey;
  const year = Number(periodKey.slice(0, 4));
  const month = Number(periodKey.slice(5, 7));
  const d = new Date(Date.UTC(year, month - 1, 1));
  return d.toLocaleString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });
}

export function listSelectableBillingPeriods(nowMs: number = Date.now(), count = 18): string[] {
  const d = new Date(nowMs);
  const result: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const cur = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - i, 1));
    result.push(`${cur.getUTCFullYear()}-${String(cur.getUTCMonth() + 1).padStart(2, '0')}`);
  }
  return result;
}

/**
 * Evaluates whether automated monthly bulk billing should fire right now.
 * Fires on the configured day of the month (default: 1st) for the PREVIOUS month only,
 * strictly once per period (guarded by lastAutoRunPeriod).
 */
export function shouldTriggerAutoBulkBilling(params: {
  policy: BulkBillingPolicy;
  nowMs?: number;
}): { shouldRun: boolean; targetPeriod: string; reason: string } {
  const nowMs = params.nowMs ?? Date.now();
  const d = new Date(nowMs);
  const targetPeriod = getPreviousUtcMonthKey(nowMs);
  const runDay = Math.max(1, Math.min(28, Math.round(params.policy.autoRunDay || 1)));

  if (params.policy.mode !== 'auto' || !params.policy.autoEnabled) {
    return { shouldRun: false, targetPeriod, reason: 'Manual mode active' };
  }
  if (d.getUTCDate() !== runDay) {
    return {
      shouldRun: false,
      targetPeriod,
      reason: `Scheduled for day ${runDay} of each month (today is day ${d.getUTCDate()})`,
    };
  }
  if (params.policy.lastAutoRunPeriod === targetPeriod) {
    return {
      shouldRun: false,
      targetPeriod,
      reason: `Already auto-billed ${targetPeriod}`,
    };
  }
  return {
    shouldRun: true,
    targetPeriod,
    reason: `Auto billing due for previous month (${targetPeriod})`,
  };
}

/**
 * Computes tenantLicenses cached commission summary across all periods so issuing
 * a historical period (e.g. November on Dec 30) never erases unpaid balances from
 * another period (e.g. December).
 */
export function computeLicenseCommissionTotals(params: {
  license: TenantLicense | undefined;
  existingSettlements: CommissionSettlementRecord[];
  nextSettlement: CommissionSettlementRecord;
  summary: TenantBillingSummary;
}): {
  monthlySalesVolumeMmk: number;
  monthlyTxCount: number;
  commissionAccruedMmk: number;
  commissionPaidMmk: number;
  commissionOutstandingMmk: number;
  lastCommissionPeriod: string;
  unpaidBalanceDueAtMs: number | null;
} {
  const { license, existingSettlements, nextSettlement, summary } = params;
  const tenantId = nextSettlement.tenantId;
  const byId = new Map<string, CommissionSettlementRecord>();
  for (const s of existingSettlements) {
    if (s.tenantId === tenantId) byId.set(s.settlementId, s);
  }
  byId.set(nextSettlement.settlementId, nextSettlement);

  let totalOutstanding = 0;
  let totalPaid = 0;
  let totalAccrued = 0;
  let earliestDueMs: number | null = null;
  let latestPeriod = nextSettlement.periodKey;

  for (const s of byId.values()) {
    totalAccrued += Math.max(0, Math.round(s.totalCommissionMmk));
    totalPaid += Math.max(0, Math.round(s.paidAmountMmk));
    totalOutstanding += Math.max(0, Math.round(s.outstandingAmountMmk));
    if (s.outstandingAmountMmk > 0 && s.status !== 'paid') {
      if (earliestDueMs === null || s.dueAtMs < earliestDueMs) {
        earliestDueMs = s.dueAtMs;
      }
    }
    if (s.periodKey > latestPeriod) {
      latestPeriod = s.periodKey;
    }
  }

  const prevPeriod = license?.lastCommissionPeriod || '';
  const isLatestOrNewer = !prevPeriod || nextSettlement.periodKey >= prevPeriod;

  return {
    monthlySalesVolumeMmk: isLatestOrNewer
      ? summary.monthly_sales_volume_mmk
      : Math.max(0, Math.round(license?.monthlySalesVolumeMmk ?? summary.monthly_sales_volume_mmk)),
    monthlyTxCount: isLatestOrNewer
      ? summary.monthly_tx_count
      : Math.max(0, Math.round(license?.monthlyTxCount ?? summary.monthly_tx_count)),
    commissionAccruedMmk: totalAccrued,
    commissionPaidMmk: totalPaid,
    commissionOutstandingMmk: totalOutstanding,
    lastCommissionPeriod: latestPeriod,
    unpaidBalanceDueAtMs: totalOutstanding > 0 ? earliestDueMs ?? nextSettlement.dueAtMs : null,
  };
}

/**
 * Deterministic commission calculation formula:
 * commission = round(netVolumeMmk * bps / 10,000) + (txCount * flatTxFeeMmk)
 * Never negative; never deducted at customer POS checkout.
 */
export function computeCommissionBreakdown(params: {
  volumeMmk: number;
  txCount: number;
  commissionBps: number;
  flatFeeMmk: number;
}): {
  percentageCommissionMmk: number;
  flatFeeTotalMmk: number;
  totalCommissionMmk: number;
} {
  const volume = Math.max(0, Math.round(Number(params.volumeMmk) || 0));
  const txCount = Math.max(0, Math.round(Number(params.txCount) || 0));
  const bps = Math.max(0, Math.min(2_500, Math.round(Number(params.commissionBps) || 0)));
  const flat = Math.max(0, Math.round(Number(params.flatFeeMmk) || 0));

  const percentageCommissionMmk = Math.round((volume * bps) / 10_000);
  const flatFeeTotalMmk = txCount * flat;
  return {
    percentageCommissionMmk,
    flatFeeTotalMmk,
    totalCommissionMmk: percentageCommissionMmk + flatFeeTotalMmk,
  };
}

/**
 * Aggregates real completed/partial sales for a store in the given UTC month.
 * Excludes voided sales and nets out refunded amounts so commission matches net merchant revenue.
 */
export function aggregateStoreSalesVolume(
  storeId: string,
  sales: Sale[],
  periodKey: string = getUtcMonthKey(),
): TenantSalesVolumeSnapshot {
  let monthlySalesVolumeMmk = 0;
  let monthlyRefundsMmk = 0;
  let monthlyTxCount = 0;
  const bucketMap = new Map<string, { volumeMmk: number; refundsMmk: number; txCount: number }>();

  for (const s of sales) {
    if (s.status === 'voided') continue;
    const saleDate = String(s.saleDate || '').slice(0, 10);
    if (!saleDate.startsWith(periodKey)) continue;

    const gross = Math.max(0, Math.round(Number(s.total) || 0));
    const refunded = Math.max(0, Math.round(Number(s.refundedAmount) || 0));
    const net = Math.max(0, gross - refunded);

    monthlySalesVolumeMmk += net;
    monthlyRefundsMmk += refunded;
    monthlyTxCount += 1;

    const cur = bucketMap.get(saleDate) ?? { volumeMmk: 0, refundsMmk: 0, txCount: 0 };
    cur.volumeMmk += net;
    cur.refundsMmk += refunded;
    cur.txCount += 1;
    bucketMap.set(saleDate, cur);
  }

  const dailyBuckets = Array.from(bucketMap.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([date, data]) => ({ date, ...data }));

  return {
    storeId,
    periodKey,
    monthlySalesVolumeMmk,
    monthlyRefundsMmk,
    monthlyTxCount,
    dailyBuckets,
    aggregatedAtMs: Date.now(),
  };
}

export function resolveActivePlanRates(
  tier: BillingTier,
  versions?: PricingPlanVersion[],
): { versionId: string; commissionBps: number; flatFeeMmk: number } {
  const list = versions && versions.length > 0 ? versions : seedDefaultPricingVersions();
  const pub = getPublishedVersion(list, tier);
  if (pub) {
    return {
      versionId: pub.versionId,
      commissionBps: pub.commissionBps,
      flatFeeMmk: pub.flatTxFeeMmk,
    };
  }
  const spec = BILLING_TIERS[tier];
  return {
    versionId: `baseline_${tier}`,
    commissionBps: spec.commissionBps,
    flatFeeMmk: spec.flatTxFeeMmk,
  };
}

/**
 * Evaluates combined Subscription + Commission unpaid balance against Past Due -> Grace -> Suspended.
 */
export function evaluateCombinedBillingLock(params: {
  license: TenantLicense | undefined;
  subscriptionUnpaidMmk: number;
  commissionOutstandingMmk: number;
  daysPastDue: number;
  nowMs?: number;
}): {
  dunningStage: 'current' | 'past_due' | 'grace' | 'suspended';
  lockEnforced: boolean;
  lockReason: string | null;
} {
  const nowMs = params.nowMs ?? Date.now();
  const tier = params.license ? mapLegacyPlanToTier(params.license.plan) : 'basic';
  const graceDays = BILLING_TIERS[tier].graceDays || 7;
  const combinedDue = Math.max(0, Math.round(params.subscriptionUnpaidMmk)) + Math.max(0, Math.round(params.commissionOutstandingMmk));

  if (params.license?.status === 'suspended') {
    return {
      dunningStage: 'suspended',
      lockEnforced: true,
      lockReason:
        combinedDue > 0
          ? `Account suspended with ${combinedDue.toLocaleString('en-US')} MMK unpaid (subscription + commission).`
          : 'Account suspended by platform owner.',
    };
  }

  const overdueDaysFromCommission =
    params.license?.unpaidBalanceDueAtMs && params.license.unpaidBalanceDueAtMs < nowMs && combinedDue > 0
      ? Math.floor((nowMs - params.license.unpaidBalanceDueAtMs) / 86_400_000)
      : 0;
  const effectiveDaysPastDue = Math.max(0, params.daysPastDue, overdueDaysFromCommission);

  if (combinedDue <= 0 && effectiveDaysPastDue <= 0) {
    return { dunningStage: 'current', lockEnforced: false, lockReason: null };
  }

  if (effectiveDaysPastDue >= graceDays + 7) {
    return {
      dunningStage: 'suspended',
      lockEnforced: true,
      lockReason: `Past Due → Grace expired (${effectiveDaysPastDue}d overdue). ${combinedDue.toLocaleString('en-US')} MMK due (subscription + commission).`,
    };
  }

  if (effectiveDaysPastDue >= 7) {
    return {
      dunningStage: 'grace',
      lockEnforced: false,
      lockReason: `Grace period active (${effectiveDaysPastDue}d overdue). Settle ${combinedDue.toLocaleString('en-US')} MMK to prevent suspension.`,
    };
  }

  if (effectiveDaysPastDue > 0 || (params.subscriptionUnpaidMmk > 0 && params.commissionOutstandingMmk > 0)) {
    return {
      dunningStage: 'past_due',
      lockEnforced: false,
      lockReason: `Past Due: ${combinedDue.toLocaleString('en-US')} MMK outstanding (subscription + commission).`,
    };
  }

  return { dunningStage: 'current', lockEnforced: false, lockReason: null };
}

/**
 * Computes full Tenant Detail Billing Summary including active rate, sales volume,
 * commission accrued/paid/outstanding, daily usage breakdown, balanced GL entry, and settlements.
 */
export function buildTenantBillingSummary(params: {
  record: TenantBillingRecord;
  versions?: PricingPlanVersion[];
  volumeSnapshot?: TenantSalesVolumeSnapshot | null;
  settlements?: CommissionSettlementRecord[];
  periodKey?: string;
  nowMs?: number;
}): TenantBillingSummary {
  const nowMs = params.nowMs ?? Date.now();
  const periodKey = params.periodKey ?? getUtcMonthKey(nowMs);
  const rates = resolveActivePlanRates(params.record.tier, params.versions);
  const lic = params.record.sourceLicense;

  const tenantSettlements = (params.settlements ?? [])
    .filter((s) => s.tenantId === params.record.tenant_id)
    .sort((a, b) => b.createdAtMs - a.createdAtMs);

  const monthSettlements = tenantSettlements.filter(
    (s) => s.periodKey === periodKey || s.periodKey.startsWith(`${periodKey}-`),
  );

  // Strict period isolation: only fall back to license cached figures when they belong to THIS exact periodKey
  const licMatchesPeriod =
    Boolean(lic) &&
    (!lic?.lastCommissionPeriod || lic.lastCommissionPeriod === periodKey);

  const monthlyVolumeMmk = Math.max(
    0,
    Math.round(
      params.volumeSnapshot?.monthlySalesVolumeMmk ??
        (licMatchesPeriod ? lic?.monthlySalesVolumeMmk : undefined) ??
        0,
    ),
  );
  const monthlyRefundsMmk = Math.max(
    0,
    Math.round(params.volumeSnapshot?.monthlyRefundsMmk ?? 0),
  );
  const monthlyTxCount = Math.max(
    0,
    Math.round(
      params.volumeSnapshot?.monthlyTxCount ??
        (licMatchesPeriod ? lic?.monthlyTxCount : undefined) ??
        0,
    ),
  );

  const breakdown = computeCommissionBreakdown({
    volumeMmk: monthlyVolumeMmk,
    txCount: monthlyTxCount,
    commissionBps: rates.commissionBps,
    flatFeeMmk: rates.flatFeeMmk,
  });

  // Never leak accruals or paid totals from a different billing period into periodKey
  const accruedFromSettlements = monthSettlements.reduce((s, r) => s + Math.max(0, r.totalCommissionMmk), 0);
  const commissionAccruedMmk =
    params.volumeSnapshot !== undefined && params.volumeSnapshot !== null
      ? breakdown.totalCommissionMmk
      : Math.max(
          breakdown.totalCommissionMmk,
          accruedFromSettlements,
          licMatchesPeriod && monthSettlements.length === 0 ? Math.round(lic?.commissionAccruedMmk ?? 0) : 0,
        );

  const paidFromSettlements = monthSettlements.reduce((s, r) => s + Math.max(0, r.paidAmountMmk), 0);
  const commissionPaidMmk = Math.min(
    commissionAccruedMmk,
    monthSettlements.length > 0
      ? paidFromSettlements
      : licMatchesPeriod
        ? Math.round(lic?.commissionPaidMmk ?? 0)
        : 0,
  );
  const commissionOutstandingMmk = Math.max(0, commissionAccruedMmk - commissionPaidMmk);

  const subscriptionUnpaidMmk =
    params.record.status === 'Past_Due' || params.record.status === 'Grace' || params.record.status === 'Suspended'
      ? Math.max(0, params.record.MRR)
      : 0;

  const lockState = evaluateCombinedBillingLock({
    license: lic,
    subscriptionUnpaidMmk,
    commissionOutstandingMmk,
    daysPastDue: params.record.daysPastDue,
    nowMs,
  });

  const dailyUsagePreview = (params.volumeSnapshot?.dailyBuckets ?? []).map((b) => {
    const dayCalc = computeCommissionBreakdown({
      volumeMmk: b.volumeMmk,
      txCount: b.txCount,
      commissionBps: rates.commissionBps,
      flatFeeMmk: rates.flatFeeMmk,
    });
    return {
      date: b.date,
      volume_mmk: b.volumeMmk,
      tx_count: b.txCount,
      commission_mmk: dayCalc.percentageCommissionMmk,
      flat_fee_mmk: dayCalc.flatFeeTotalMmk,
      total_mmk: dayCalc.totalCommissionMmk,
    };
  });

  const doubleEntryAccrual =
    commissionAccruedMmk > 0
      ? buildSaaSJournalEntry({
          eventType: 'COMMISSION_ACCRUAL',
          tenantId: params.record.tenant_id,
          referenceId: `COMM-${params.record.tenant_id}-${periodKey}`,
          amount: commissionAccruedMmk,
          currency: 'MMK',
          memo: `Monthly POS commission accrual (${rates.commissionBps} bps + ${rates.flatFeeMmk} Ks/tx) for ${periodKey}`,
          nowMs,
        })
      : null;

  return {
    tenant_id: params.record.tenant_id,
    business_name: params.record.business_name,
    owner: params.record.owner,
    tier: params.record.tier,
    currency: params.record.currency,
    status: params.record.status,
    period_key: periodKey,
    active_plan_version_id: rates.versionId,
    active_commission_bps: rates.commissionBps,
    active_commission_pct: Math.round((rates.commissionBps / 100) * 100) / 100,
    active_flat_fee_mmk: rates.flatFeeMmk,
    subscription_mrr_mmk: params.record.MRR,
    subscription_unpaid_mmk: subscriptionUnpaidMmk,
    monthly_sales_volume_mmk: monthlyVolumeMmk,
    monthly_refunds_mmk: monthlyRefundsMmk,
    monthly_tx_count: monthlyTxCount,
    commission_percentage_mmk: breakdown.percentageCommissionMmk,
    commission_flat_total_mmk: breakdown.flatFeeTotalMmk,
    commission_accrued_mmk: commissionAccruedMmk,
    commission_paid_mmk: commissionPaidMmk,
    commission_outstanding_mmk: commissionOutstandingMmk,
    combined_outstanding_mmk: subscriptionUnpaidMmk + commissionOutstandingMmk,
    days_past_due: params.record.daysPastDue,
    dunning_stage: lockState.dunningStage,
    lock_enforced: lockState.lockEnforced,
    lock_reason: lockState.lockReason,
    settlements: tenantSettlements,
    daily_usage_preview: dailyUsagePreview,
    double_entry_accrual: doubleEntryAccrual,
  };
}

/**
 * Rolls a tenant's daily usage into one idempotent monthly commission settlement invoice
 * paired with a balanced double-entry journal entry.
 */
export function buildMonthlyCommissionSettlement(params: {
  summary: TenantBillingSummary;
  nowMs?: number;
  markPaid?: boolean;
  paymentRef?: string;
}): {
  settlement: CommissionSettlementRecord;
  journalEntry: SaaSJournalEntry | null;
} {
  const nowMs = params.nowMs ?? Date.now();
  const totalCommissionMmk = Math.max(0, Math.round(params.summary.commission_accrued_mmk));
  const idempotencyKey = `stl_${params.summary.tenant_id}_monthly_${params.summary.period_key}`;
  const settlementId = idempotencyKey;
  const paidAmountMmk = params.markPaid ? totalCommissionMmk : Math.min(totalCommissionMmk, params.summary.commission_paid_mmk);
  const outstandingAmountMmk = Math.max(0, totalCommissionMmk - paidAmountMmk);

  const eventType = params.markPaid ? 'MERCHANT_SETTLEMENT' : 'COMMISSION_ACCRUAL';
  const journalEntry =
    totalCommissionMmk > 0
      ? buildSaaSJournalEntry({
          eventType,
          tenantId: params.summary.tenant_id,
          referenceId: params.paymentRef || `INV-COMM-${params.summary.period_key}`,
          amount: totalCommissionMmk,
          currency: 'MMK',
          memo: params.markPaid
            ? `Settled monthly commission invoice (${params.summary.period_key})`
            : `Accrued monthly commission invoice (${params.summary.period_key})`,
          nowMs,
        })
      : null;

  const status: CommissionSettlementStatus =
    outstandingAmountMmk === 0
      ? 'paid'
      : params.summary.dunning_stage === 'suspended'
        ? 'suspended'
        : params.summary.dunning_stage === 'grace'
          ? 'grace'
          : params.summary.dunning_stage === 'past_due'
            ? 'past_due'
            : 'invoiced';

  const settlement: CommissionSettlementRecord = {
    settlementId,
    tenantId: params.summary.tenant_id,
    ownerEmail: params.summary.owner ? params.summary.owner.trim().toLowerCase() : null,
    businessName: params.summary.business_name,
    tier: params.summary.tier,
    periodKey: params.summary.period_key,
    cycle: 'monthly',
    grossVolumeMmk: params.summary.monthly_sales_volume_mmk + params.summary.monthly_refunds_mmk,
    refundsMmk: params.summary.monthly_refunds_mmk,
    netVolumeMmk: params.summary.monthly_sales_volume_mmk,
    txCount: params.summary.monthly_tx_count,
    commissionBps: params.summary.active_commission_bps,
    flatFeeMmk: params.summary.active_flat_fee_mmk,
    commissionAccruedMmk: params.summary.commission_percentage_mmk,
    flatFeeTotalMmk: params.summary.commission_flat_total_mmk,
    totalCommissionMmk,
    paidAmountMmk,
    outstandingAmountMmk,
    status,
    invoiceNo: `INV-COMM-${params.summary.period_key.replace('-', '')}-${params.summary.tenant_id.slice(-6).toUpperCase()}`,
    paymentRef: params.paymentRef ?? null,
    dueAtMs: nowMs + 7 * 86_400_000,
    settledAtMs: outstandingAmountMmk === 0 ? nowMs : null,
    idempotencyKey,
    ledgerEntryId: journalEntry?.entryId ?? null,
    createdAtMs: nowMs,
  };

  return { settlement, journalEntry };
}

/**
 * Plans an idempotent bulk monthly commission billing run for a single exact periodKey.
 * Strictly skips already-paid invoices; optionally skips already-invoiced or 0 Ks tenants.
 */
export function planBulkBillingRun(params: {
  records: TenantBillingRecord[];
  versions?: PricingPlanVersion[];
  volumeByStoreId: Record<string, TenantSalesVolumeSnapshot>;
  settlements: CommissionSettlementRecord[];
  periodKey: string;
  skipZeroCommission?: boolean;
  skipAlreadyIssued?: boolean;
  nowMs?: number;
}): BulkBillingPlanResult {
  const nowMs = params.nowMs ?? Date.now();
  const skipZero = params.skipZeroCommission ?? true;
  const skipExisting = params.skipAlreadyIssued ?? true;
  const periodKey = isValidBillingPeriod(params.periodKey) ? params.periodKey : getPreviousUtcMonthKey(nowMs);

  const toIssue: BulkBillingPlanItem[] = [];
  const skippedPaid: BulkBillingPlanResult['skippedPaid'] = [];
  const skippedExisting: BulkBillingPlanResult['skippedExisting'] = [];
  const skippedZero: BulkBillingPlanResult['skippedZero'] = [];
  let totalCommissionMmk = 0;

  for (const record of params.records) {
    const settlementId = `stl_${record.tenant_id}_monthly_${periodKey}`;
    const existing = params.settlements.find((s) => s.settlementId === settlementId) ?? null;

    if (existing && existing.status === 'paid') {
      skippedPaid.push({
        tenantId: record.tenant_id,
        businessName: record.business_name,
        invoiceNo: existing.invoiceNo || settlementId,
      });
      continue;
    }

    if (existing && skipExisting) {
      skippedExisting.push({
        tenantId: record.tenant_id,
        businessName: record.business_name,
        invoiceNo: existing.invoiceNo || settlementId,
        status: existing.status,
      });
      continue;
    }

    // Use ONLY the fetched snapshot for this exact periodKey (never mix months)
    const periodSnapshot = params.volumeByStoreId[record.tenant_id] ?? {
      storeId: record.tenant_id,
      periodKey,
      monthlySalesVolumeMmk: 0,
      monthlyRefundsMmk: 0,
      monthlyTxCount: 0,
      dailyBuckets: [],
      aggregatedAtMs: nowMs,
    };

    const summary = buildTenantBillingSummary({
      record,
      versions: params.versions,
      volumeSnapshot: periodSnapshot.periodKey === periodKey ? periodSnapshot : null,
      settlements: params.settlements,
      periodKey,
      nowMs,
    });

    if (skipZero && summary.commission_accrued_mmk <= 0) {
      skippedZero.push({ tenantId: record.tenant_id, businessName: record.business_name });
      continue;
    }

    const { settlement, journalEntry } = buildMonthlyCommissionSettlement({
      summary,
      nowMs,
      markPaid: false,
    });

    const licensePatch = computeLicenseCommissionTotals({
      license: record.sourceLicense,
      existingSettlements: params.settlements,
      nextSettlement: settlement,
      summary,
    });

    toIssue.push({
      tenantId: record.tenant_id,
      businessName: record.business_name,
      ownerEmail: record.owner,
      periodKey,
      volumeMmk: summary.monthly_sales_volume_mmk,
      txCount: summary.monthly_tx_count,
      commissionMmk: settlement.totalCommissionMmk,
      invoiceNo: settlement.invoiceNo || settlement.settlementId,
      existingStatus: existing?.status ?? null,
      summary,
      settlement,
      journalEntry,
      licensePatch,
    });
    totalCommissionMmk += settlement.totalCommissionMmk;
  }

  return {
    periodKey,
    toIssue,
    skippedPaid,
    skippedExisting,
    skippedZero,
    totalCommissionMmk,
  };
}

/**
 * Computes the complete App Owner Platform Revenue Dashboard including Subscription MRR,
 * Commission Earned (this month), Unsettled/Pending Commission, Total Revenue,
 * and Top Tenants by Commission.
 */
export function computePlatformRevenueDashboard(params: {
  records: TenantBillingRecord[];
  versions?: PricingPlanVersion[];
  volumeByStoreId?: Record<string, TenantSalesVolumeSnapshot>;
  settlements?: CommissionSettlementRecord[];
  periodKey?: string;
  nowMs?: number;
}): PlatformRevenueDashboard {
  const nowMs = params.nowMs ?? Date.now();
  const periodKey = params.periodKey ?? getUtcMonthKey(nowMs);

  let subscriptionMrr = 0;
  let commissionEarned = 0;
  let commissionPaid = 0;
  let commissionUnsettled = 0;
  let totalVolume = 0;
  let combinedOutstanding = 0;
  let pastDueCount = 0;
  let graceCount = 0;
  let suspendedCount = 0;

  const tierAgg = new Map<BillingTier, { count: number; mrr: number; commission: number }>();
  for (const t of ['free', 'basic', 'pro', 'enterprise'] as BillingTier[]) {
    tierAgg.set(t, { count: 0, mrr: 0, commission: 0 });
  }

  const rows: TopTenantCommissionRow[] = [];

  for (const record of params.records) {
    const summary = buildTenantBillingSummary({
      record,
      versions: params.versions,
      volumeSnapshot: params.volumeByStoreId?.[record.tenant_id] ?? null,
      settlements: params.settlements,
      periodKey,
      nowMs,
    });

    subscriptionMrr += summary.subscription_mrr_mmk;
    commissionEarned += summary.commission_accrued_mmk;
    commissionPaid += summary.commission_paid_mmk;
    commissionUnsettled += summary.commission_outstanding_mmk;
    totalVolume += summary.monthly_sales_volume_mmk;
    combinedOutstanding += summary.combined_outstanding_mmk;

    if (summary.dunning_stage === 'past_due') pastDueCount += 1;
    if (summary.dunning_stage === 'grace') graceCount += 1;
    if (summary.dunning_stage === 'suspended') suspendedCount += 1;

    const bucket = tierAgg.get(summary.tier) ?? { count: 0, mrr: 0, commission: 0 };
    bucket.count += 1;
    bucket.mrr += summary.subscription_mrr_mmk;
    bucket.commission += summary.commission_accrued_mmk;
    tierAgg.set(summary.tier, bucket);

    rows.push({
      tenant_id: summary.tenant_id,
      business_name: summary.business_name,
      tier: summary.tier,
      status: summary.status,
      currency: summary.currency,
      monthly_sales_volume_mmk: summary.monthly_sales_volume_mmk,
      monthly_tx_count: summary.monthly_tx_count,
      commission_bps: summary.active_commission_bps,
      flat_fee_mmk: summary.active_flat_fee_mmk,
      subscription_mrr_mmk: summary.subscription_mrr_mmk,
      commission_accrued_mmk: summary.commission_accrued_mmk,
      commission_paid_mmk: summary.commission_paid_mmk,
      commission_outstanding_mmk: summary.commission_outstanding_mmk,
      total_revenue_mmk: summary.subscription_mrr_mmk + summary.commission_accrued_mmk,
    });
  }

  const revenueByTier = (['free', 'basic', 'pro', 'enterprise'] as BillingTier[]).map((tier) => {
    const b = tierAgg.get(tier)!;
    return {
      tier,
      label: BILLING_TIERS[tier].label,
      tenant_count: b.count,
      subscription_mrr_mmk: b.mrr,
      commission_earned_mmk: b.commission,
      total_revenue_mmk: b.mrr + b.commission,
    };
  });

  const topTenantsByCommission = [...rows]
    .sort((a, b) => b.commission_accrued_mmk - a.commission_accrued_mmk || b.monthly_sales_volume_mmk - a.monthly_sales_volume_mmk || b.subscription_mrr_mmk - a.subscription_mrr_mmk)
    .slice(0, 10);

  return {
    period_key: periodKey,
    subscription_mrr_mmk: subscriptionMrr,
    commission_earned_month_mmk: commissionEarned,
    commission_paid_mmk: commissionPaid,
    commission_unsettled_mmk: commissionUnsettled,
    total_revenue_mmk: subscriptionMrr + commissionEarned,
    total_sales_volume_mmk: totalVolume,
    combined_outstanding_mmk: combinedOutstanding,
    past_due_count: pastDueCount,
    grace_count: graceCount,
    suspended_count: suspendedCount,
    revenue_by_tier: revenueByTier,
    top_tenants_by_commission: topTenantsByCommission,
  };
}
