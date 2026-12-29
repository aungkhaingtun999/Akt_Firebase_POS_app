import { useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Calculator,
  ChevronRight,
  Database,
  Download,
  GitBranch,
  Layers,
  Printer,
  RotateCcw,
  Search,
  ShieldCheck,
  Tag,
  TrendingUp,
  X,
} from 'lucide-react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { formatMoney } from '../lib/format';
import {
  BILLING_TIERS,
  BILLING_TIER_ORDER,
  DUNNING_SCHEDULE,
  TENANT_LIFECYCLE_ORDER,
  TENANT_LIFECYCLE_TRANSITIONS,
  buildMerchantSettlementBatch,
  buildTenantBillingRecords,
  buildTenantExportCsv,
  calculatePlanProration,
  calculateTransactionFee,
  computeSaasBillingStats,
  evaluateDunningStage,
  queryTenantBillingRecords,
  transitionTenantLifecycle,
  type BillingTier,
  type BusinessType,
  type OnboardingStage,
  type SettlementCycle,
  type StatusHistoryRecord,
  type TenantBillingRecord,
  type TenantLifecycleStatus,
  type TenantPaymentStatus,
  type TenantQueryParams,
} from '../lib/saasBilling';
import { DynamicPricingPanel } from './DynamicPricingPanel';
import {
  formatBillingCurrency,
  seedDefaultPricingVersions,
  type PriceChangeNotice,
  type PricingAuditEntry,
  type PricingCoupon,
  type PricingPlanVersion,
  type SubscriptionPriceSnapshot,
  type TenantNegotiatedPrice,
} from '../lib/dynamicPricing';
import {
  buildTenantBillingSummary,
  computePlatformRevenueDashboard,
  type CommissionSettlementRecord,
  type TenantSalesVolumeSnapshot,
} from '../lib/platformRevenue';
import type { TenantLicense, TenantPayment } from '../types/erp';

export interface SharedPricingBridge {
  versions: PricingPlanVersion[];
  onVersionsChange: (next: PricingPlanVersion[]) => void;
  snapshots: SubscriptionPriceSnapshot[];
  onSnapshotsAppend: (created: SubscriptionPriceSnapshot[]) => void;
  coupons: PricingCoupon[];
  onCouponsChange: (next: PricingCoupon[]) => void;
  negotiatedPrices: TenantNegotiatedPrice[];
  onNegotiatedPricesChange: (next: TenantNegotiatedPrice[]) => void;
  notices: PriceChangeNotice[];
  onNoticesChange: (next: PriceChangeNotice[]) => void;
  auditLog: PricingAuditEntry[];
  onAuditAppend: (entry: PricingAuditEntry) => void;
  onPersistDraft?: (version: PricingPlanVersion, audit: PricingAuditEntry) => Promise<void>;
  onPersistTransition?: (
    version: PricingPlanVersion,
    audit: PricingAuditEntry,
    fields: (
      | 'status'
      | 'impactReviewedAtMs'
      | 'impactReviewedBy'
      | 'impactSummaryJson'
      | 'approvalRef'
      | 'approvedAtMs'
      | 'approvedBy'
      | 'scheduledPublishAtMs'
      | 'effectiveAtMs'
    )[],
  ) => Promise<void>;
  onPersistPublish?: (params: {
    published: PricingPlanVersion;
    archivedVersionId: string | null;
    audit: PricingAuditEntry;
    snapshots: SubscriptionPriceSnapshot[];
  }) => Promise<void>;
  onPersistDeleteDraft?: (versionId: string, audit: PricingAuditEntry) => Promise<void>;
}

interface SaasBillingHubProps {
  licenses: TenantLicense[];
  payments: TenantPayment[];
  adminEmail?: string | null;
  sharedPricing?: SharedPricingBridge;
  volumeByStoreId?: Record<string, TenantSalesVolumeSnapshot>;
  commissionSettlements?: CommissionSettlementRecord[];
  onApplyLicenseStatus?: (storeId: string, status: 'active' | 'suspended' | 'expired' | 'trial') => Promise<void>;
}

const STATUS_STYLE: Record<TenantLifecycleStatus, string> = {
  Registered: 'bg-slate-100 text-slate-700 border-slate-200',
  KYC_Pending: 'bg-amber-50 text-amber-800 border-amber-200',
  KYC_Verified: 'bg-sky-50 text-sky-800 border-sky-200',
  Trial: 'bg-indigo-50 text-indigo-800 border-indigo-200',
  Active: 'bg-emerald-50 text-emerald-800 border-emerald-200',
  Past_Due: 'bg-orange-50 text-orange-800 border-orange-200',
  Grace: 'bg-amber-100 text-amber-900 border-amber-300',
  Suspended: 'bg-red-50 text-red-700 border-red-200',
  Cancelled: 'bg-slate-200 text-slate-700 border-slate-300',
  Churned: 'bg-rose-50 text-rose-800 border-rose-200',
};

const PAY_BADGE: Record<TenantPaymentStatus, string> = {
  Paid: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  'Past Due': 'bg-orange-50 text-orange-700 border-orange-200',
  Grace: 'bg-amber-50 text-amber-800 border-amber-200',
  Delinquent: 'bg-red-50 text-red-700 border-red-200',
};

function downloadCsv(filename: string, content: string): void {
  const blob = new Blob([content], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

export function SaasBillingHub({
  licenses,
  payments,
  adminEmail,
  sharedPricing,
  volumeByStoreId,
  commissionSettlements = [],
  onApplyLicenseStatus,
}: SaasBillingHubProps) {
  const [subTab, setSubTab] = useState<'dashboard' | 'tenants' | 'pricing' | 'calculators' | 'architecture'>('dashboard');
  const [statusOverrides, setStatusOverrides] = useState<Record<string, TenantLifecycleStatus>>({});
  const [statusHistory, setStatusHistory] = useState<StatusHistoryRecord[]>([]);

  // Local fallback dynamic pricing state when SaasBillingHub is mounted standalone
  const [localVersions, setLocalVersions] = useState<PricingPlanVersion[]>(() => seedDefaultPricingVersions());
  const [localSnapshots, setLocalSnapshots] = useState<SubscriptionPriceSnapshot[]>([]);
  const [localCoupons, setLocalCoupons] = useState<PricingCoupon[]>([
    {
      code: 'LAUNCH15',
      label: 'Early Merchant 15% Off',
      discountType: 'percent',
      discountValue: 15,
      currency: 'MMK',
      eligibleTiers: ['basic', 'pro'],
      maxRedemptions: 100,
      usedCount: 12,
      expiresAtMs: Date.now() + 90 * 86_400_000,
      active: true,
      createdBy: 'system',
      createdAtMs: Date.now(),
    },
  ]);
  const [localNegotiated, setLocalNegotiated] = useState<TenantNegotiatedPrice[]>([]);
  const [localNotices, setLocalNotices] = useState<PriceChangeNotice[]>([]);
  const [localAudit, setLocalAudit] = useState<PricingAuditEntry[]>([
    {
      id: 'pa_seed_init',
      action: 'VERSION_PUBLISHED',
      actor: 'system',
      versionId: 'pv_basic_v1',
      summary: 'Initialized immutable baseline v1 pricing for Free, Basic, Pro, and Enterprise tiers.',
      occurredAtMs: Date.UTC(2026, 0, 1),
    },
  ]);

  const pricingVersions = sharedPricing?.versions ?? localVersions;
  const setPricingVersions = sharedPricing?.onVersionsChange ?? setLocalVersions;
  const pricingSnapshots = sharedPricing?.snapshots ?? localSnapshots;
  const appendSnapshots = sharedPricing?.onSnapshotsAppend ?? ((created: SubscriptionPriceSnapshot[]) => setLocalSnapshots((prev) => [...created, ...prev]));
  const coupons = sharedPricing?.coupons ?? localCoupons;
  const setCoupons = sharedPricing?.onCouponsChange ?? setLocalCoupons;
  const negotiatedPrices = sharedPricing?.negotiatedPrices ?? localNegotiated;
  const setNegotiatedPrices = sharedPricing?.onNegotiatedPricesChange ?? setLocalNegotiated;
  const priceNotices = sharedPricing?.notices ?? localNotices;
  const setPriceNotices = sharedPricing?.onNoticesChange ?? setLocalNotices;
  const pricingAudit = sharedPricing?.auditLog ?? localAudit;
  const appendAudit = sharedPricing?.onAuditAppend ?? ((entry: PricingAuditEntry) => setLocalAudit((prev) => [entry, ...prev]));

  // Directory filters & cursor pagination
  const [search, setSearch] = useState('');
  const [tierFilter, setTierFilter] = useState<BillingTier | 'all'>('all');
  const [bizFilter, setBizFilter] = useState<BusinessType | 'all'>('all');
  const [statusFilter, setStatusFilter] = useState<TenantLifecycleStatus | 'all'>('all');
  const [payFilter, setPayFilter] = useState<TenantPaymentStatus | 'all'>('all');
  const [regionFilter, setRegionFilter] = useState<string>('all');
  const [currencyFilter, setCurrencyFilter] = useState<string>('all');
  const [stageFilter, setStageFilter] = useState<OnboardingStage | 'all'>('all');
  const [groupBy, setGroupBy] = useState<NonNullable<TenantQueryParams['group_by']>>('none');
  const [sortBy, setSortBy] = useState<NonNullable<TenantQueryParams['sort_by']>>('MRR');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc');
  const [cursor, setCursor] = useState<string | null>(null);

  // Lifecycle transition modal
  const [inspectTenant, setInspectTenant] = useState<TenantBillingRecord | null>(null);
  const [targetStatus, setTargetStatus] = useState<TenantLifecycleStatus>('Active');
  const [transitionReason, setTransitionReason] = useState('');
  const [transitionFeedback, setTransitionFeedback] = useState<{ type: 'ok' | 'err'; msg: string } | null>(null);
  const [syncingLive, setSyncingLive] = useState(false);

  // Proration calculator state
  const [fromTier, setFromTier] = useState<BillingTier>('basic');
  const [toTier, setToTier] = useState<BillingTier>('pro');
  const [billingCycle, setBillingCycle] = useState<'monthly' | 'annual'>('monthly');
  const [remainingDays, setRemainingDays] = useState<number>(15);

  // Transaction commission & settlement calculator state
  const [txGross, setTxGross] = useState<string>('250000');
  const [txPriorVolume, setTxPriorVolume] = useState<string>('4800000');
  const [txCountMonth, setTxCountMonth] = useState<string>('165');
  const [txTier, setTxTier] = useState<BillingTier>('basic');
  const [txProgressive, setTxProgressive] = useState<boolean>(true);
  const [settlementCycle, setSettlementCycle] = useState<SettlementCycle>('daily');
  const [dunningDays, setDunningDays] = useState<number>(7);

  const allRecords = useMemo(
    () => buildTenantBillingRecords(licenses, payments, Date.now(), statusOverrides),
    [licenses, payments, statusOverrides],
  );

  const stats = useMemo(() => computeSaasBillingStats(allRecords), [allRecords]);

  const revenueDashboard = useMemo(
    () =>
      computePlatformRevenueDashboard({
        records: allRecords,
        versions: pricingVersions,
        volumeByStoreId,
        settlements: commissionSettlements,
      }),
    [allRecords, pricingVersions, volumeByStoreId, commissionSettlements],
  );

  const volumeByTenantId = useMemo(() => {
    const map: Record<string, { volumeMmk: number; txCount: number }> = {};
    if (volumeByStoreId) {
      for (const [sid, snap] of Object.entries(volumeByStoreId)) {
        map[sid] = { volumeMmk: snap.monthlySalesVolumeMmk, txCount: snap.monthlyTxCount };
      }
    }
    return map;
  }, [volumeByStoreId]);

  const inspectBillingSummary = useMemo(() => {
    if (!inspectTenant) return null;
    return buildTenantBillingSummary({
      record: inspectTenant,
      versions: pricingVersions,
      volumeSnapshot: volumeByStoreId?.[inspectTenant.tenant_id] ?? null,
      settlements: commissionSettlements,
    });
  }, [inspectTenant, pricingVersions, volumeByStoreId, commissionSettlements]);

  const queryParams: TenantQueryParams = useMemo(
    () => ({
      search,
      tier: tierFilter,
      business_type: bizFilter,
      status: statusFilter,
      payment_status: payFilter,
      region: regionFilter,
      currency: currencyFilter,
      onboarding_stage: stageFilter,
      group_by: groupBy,
      sort_by: sortBy,
      sort_dir: sortDir,
      limit: 15,
      cursor,
    }),
    [search, tierFilter, bizFilter, statusFilter, payFilter, regionFilter, currencyFilter, stageFilter, groupBy, sortBy, sortDir, cursor],
  );

  const queryResult = useMemo(
    () => queryTenantBillingRecords(allRecords, queryParams),
    [allRecords, queryParams],
  );

  const allRegions = useMemo(
    () => Array.from(new Set(allRecords.map((r) => r.region))).sort(),
    [allRecords],
  );
  const allCurrencies = useMemo(
    () => Array.from(new Set(allRecords.map((r) => r.currency))).sort(),
    [allRecords],
  );

  const proration = useMemo(() => {
    const days = billingCycle === 'annual' ? 365 : 30;
    const start = 0;
    const end = days * 86_400_000;
    const clampedRem = Math.min(days, Math.max(0, remainingDays));
    return calculatePlanProration({
      fromTier,
      toTier,
      cycle: billingCycle,
      periodStartMs: start,
      periodEndMs: end,
      changeAtMs: end - clampedRem * 86_400_000,
    });
  }, [fromTier, toTier, billingCycle, remainingDays]);

  const txFee = useMemo(
    () =>
      calculateTransactionFee({
        grossAmountMmk: Number(txGross) || 0,
        cumulativeMonthVolumeMmk: Number(txPriorVolume) || 0,
        txCountThisMonth: Number(txCountMonth) || 1,
        tier: txTier,
        useProgressiveVolumeBands: txProgressive,
      }),
    [txGross, txPriorVolume, txCountMonth, txTier, txProgressive],
  );

  const settlementPreview = useMemo(
    () =>
      buildMerchantSettlementBatch({
        tenantId: allRecords[0]?.tenant_id ?? 'store_sample',
        cycle: settlementCycle,
        periodKey:
          settlementCycle === 'daily'
            ? new Date().toISOString().slice(0, 10)
            : new Date().toISOString().slice(0, 7),
        items: [
          {
            txId: 'tx_sample_1',
            grossMmk: txFee.grossAmountMmk,
            refundMmk: 0,
            platformFeeMmk: txFee.totalPlatformFeeMmk,
          },
        ],
      }),
    [allRecords, settlementCycle, txFee],
  );

  const activeDunning = useMemo(() => evaluateDunningStage(dunningDays), [dunningDays]);

  const openInspect = (rec: TenantBillingRecord) => {
    const allowed = TENANT_LIFECYCLE_TRANSITIONS[rec.status];
    setInspectTenant(rec);
    setTargetStatus(allowed[0]?.to ?? rec.status);
    setTransitionReason('');
    setTransitionFeedback(null);
  };

  const handleLifecycleTransition = async () => {
    if (!inspectTenant) return;
    setTransitionFeedback(null);
    const res = transitionTenantLifecycle({
      tenantId: inspectTenant.tenant_id,
      currentStatus: inspectTenant.status,
      targetStatus,
      actorType: 'platform_admin',
      actorName: adminEmail || 'Platform Admin',
      reason: transitionReason,
    });
    if (!res.ok) {
      setTransitionFeedback({ type: 'err', msg: res.error });
      return;
    }

    // Apply live status sync to Firestore license when moving to Active/Suspended/Trial/Cancelled/Churned
    if (onApplyLicenseStatus && inspectTenant.sourceLicense) {
      const mapped =
        targetStatus === 'Active'
          ? 'active'
          : targetStatus === 'Trial'
            ? 'trial'
            : targetStatus === 'Suspended' || targetStatus === 'Cancelled' || targetStatus === 'Churned'
              ? 'suspended'
              : null;
      if (mapped) {
        setSyncingLive(true);
        try {
          await onApplyLicenseStatus(inspectTenant.tenant_id, mapped);
        } catch (err) {
          setSyncingLive(false);
          setTransitionFeedback({
            type: 'err',
            msg: err instanceof Error ? err.message : 'Could not update live license status.',
          });
          return;
        }
        setSyncingLive(false);
      }
    }

    setStatusOverrides((prev) => ({ ...prev, [inspectTenant.tenant_id]: targetStatus }));
    setStatusHistory((prev) => [res.record, ...prev]);
    setInspectTenant({ ...inspectTenant, status: targetStatus });
    setTransitionReason('');
    setTransitionFeedback({
      type: 'ok',
      msg: `Transitioned ${res.record.fromStatus} → ${res.record.toStatus} (${res.record.trigger}). Side effects queued: ${res.spec.sideEffects.join('; ')}.`,
    });
  };

  const handleExportCsv = () => {
    const allFiltered = queryTenantBillingRecords(allRecords, { ...queryParams, limit: 200, cursor: null }).items;
    downloadCsv(`saas-tenants-${new Date().toISOString().slice(0, 10)}.csv`, buildTenantExportCsv(allFiltered));
  };

  const resetFilters = () => {
    setSearch('');
    setTierFilter('all');
    setBizFilter('all');
    setStatusFilter('all');
    setPayFilter('all');
    setRegionFilter('all');
    setCurrencyFilter('all');
    setStageFilter('all');
    setGroupBy('none');
    setCursor(null);
  };

  return (
    <div className="space-y-4">
      {/* Sub-navigation */}
      <div className="flex flex-wrap items-center justify-between gap-2 bg-white border border-slate-200 rounded-xl p-2">
        <div className="flex flex-wrap gap-1">
          {([
            { id: 'dashboard', label: 'Billing Dashboard', icon: TrendingUp },
            { id: 'tenants', label: `Tenants Directory (${allRecords.length})`, icon: Layers },
            { id: 'pricing', label: 'Dynamic Pricing', icon: Tag },
            { id: 'calculators', label: 'Billing Calculators & Dunning', icon: Calculator },
            { id: 'architecture', label: 'Schema, RLS & REST API', icon: Database },
          ] as const).map((item) => {
            const Icon = item.icon;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setSubTab(item.id)}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg cursor-pointer transition-colors ${
                  subTab === item.id
                    ? 'bg-teal-700 text-white'
                    : 'text-slate-600 hover:bg-slate-100'
                }`}
              >
                <Icon className="w-3.5 h-3.5" />
                <span>{item.label}</span>
              </button>
            );
          })}
        </div>
        <span className="text-[11px] text-slate-500 px-2">
          Flow A: Platform → Merchant · Flow B: Merchant → Customer
        </span>
      </div>

      {/* ================================================================= */}
      {/* 1. DASHBOARD                                                      */}
      {/* ================================================================= */}
      {subTab === 'dashboard' && (
        <div className="space-y-4">
          <div className="grid grid-cols-2 lg:grid-cols-5 gap-3">
            <div className="bg-white border border-slate-200 rounded-xl p-4">
              <div className="text-[11px] text-slate-500">Subscription MRR</div>
              <div className="text-xl font-semibold text-teal-700 font-mono tabular-nums mt-1">
                {formatMoney(revenueDashboard.subscription_mrr_mmk, 'MMK')}
              </div>
              <div className="text-[10px] text-slate-400 mt-0.5 font-mono">
                {stats.totalTenants} tenants · ARR {formatMoney(stats.arr, 'MMK')}
              </div>
            </div>
            <div className="bg-white border border-slate-200 rounded-xl p-4">
              <div className="text-[11px] text-slate-500">Commission Earned ({revenueDashboard.period_key})</div>
              <div className="text-xl font-semibold text-sky-700 font-mono tabular-nums mt-1">
                {formatMoney(revenueDashboard.commission_earned_month_mmk, 'MMK')}
              </div>
              <div className="text-[10px] text-slate-400 mt-0.5 font-mono">
                Vol: {formatMoney(revenueDashboard.total_sales_volume_mmk, 'MMK')}
              </div>
            </div>
            <div className="bg-white border border-slate-200 rounded-xl p-4">
              <div className="text-[11px] text-slate-500">Unsettled / Pending Comm.</div>
              <div className="text-xl font-semibold text-amber-700 font-mono tabular-nums mt-1">
                {formatMoney(revenueDashboard.commission_unsettled_mmk, 'MMK')}
              </div>
              <div className="text-[10px] text-slate-400 mt-0.5 font-mono">
                Paid: {formatMoney(revenueDashboard.commission_paid_mmk, 'MMK')}
              </div>
            </div>
            <div className="bg-white border border-slate-200 rounded-xl p-4">
              <div className="text-[11px] text-slate-500">Total Revenue (MRR + Comm)</div>
              <div className="text-xl font-semibold text-slate-900 font-mono tabular-nums mt-1">
                {formatMoney(revenueDashboard.total_revenue_mmk, 'MMK')}
              </div>
              <div className="text-[10px] text-emerald-700 mt-0.5 font-mono">
                Collected LTV: {formatMoney(stats.totalLtv, 'MMK')}
              </div>
            </div>
            <div className="bg-white border border-slate-200 rounded-xl p-4 col-span-2 lg:col-span-1">
              <div className="text-[11px] text-slate-500">Churn / Arrears</div>
              <div className="text-2xl font-semibold text-rose-700 font-mono tabular-nums mt-1">
                {stats.churnRatePct.toFixed(1)}%
              </div>
              <div className="text-[10px] text-slate-400 mt-0.5 font-mono">
                {revenueDashboard.past_due_count} past due · {revenueDashboard.suspended_count} locked
              </div>
            </div>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
            <div className="bg-white border border-slate-200 rounded-xl p-4">
              <h3 className="text-xs font-semibold text-slate-900 mb-3">Tenants by Status</h3>
              <div className="h-56">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={stats.tenantsByStatus}>
                    <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                    <XAxis dataKey="status" tick={{ fontSize: 10 }} />
                    <YAxis allowDecimals={false} tick={{ fontSize: 10 }} />
                    <Tooltip />
                    <Bar dataKey="count" fill="#0f766e" radius={[4, 4, 0, 0]} />
                  </BarChart>
                </ResponsiveContainer>
              </div>
            </div>

            <div className="bg-white border border-slate-200 rounded-xl p-4">
              <h3 className="text-xs font-semibold text-slate-900 mb-3">MRR by Tier (MMK)</h3>
              <div className="h-56">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={stats.mrrByTier}>
                    <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                    <XAxis dataKey="label" tick={{ fontSize: 11 }} />
                    <YAxis tick={{ fontSize: 10 }} />
                    <Tooltip formatter={(v) => formatMoney(Number(v) || 0, 'MMK')} />
                    <Bar dataKey="mrr" fill="#0284c7" radius={[4, 4, 0, 0]} />
                  </BarChart>
                </ResponsiveContainer>
              </div>
            </div>

            <div className="bg-white border border-slate-200 rounded-xl p-4">
              <h3 className="text-xs font-semibold text-slate-900 mb-3">Churn Trend (6 Months)</h3>
              <div className="h-56">
                <ResponsiveContainer width="100%" height="100%">
                  <LineChart data={stats.churnTrend}>
                    <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                    <XAxis dataKey="month" tick={{ fontSize: 10 }} />
                    <YAxis unit="%" tick={{ fontSize: 10 }} />
                    <Tooltip formatter={(v) => `${v}%`} />
                    <Line type="monotone" dataKey="churnPct" stroke="#be123c" strokeWidth={2} dot={{ r: 3 }} />
                  </LineChart>
                </ResponsiveContainer>
              </div>
            </div>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
            {/* Past-Due Alerts */}
            <div className="lg:col-span-5 bg-white border border-slate-200 rounded-xl p-4 space-y-3">
              <div className="flex items-center justify-between">
                <h3 className="text-xs font-semibold text-slate-900 flex items-center gap-1.5">
                  <AlertTriangle className="w-4 h-4 text-amber-600" />
                  <span>Past-Due &amp; Grace Alerts ({stats.pastDueAlerts.length})</span>
                </h3>
              </div>
              {stats.pastDueAlerts.length === 0 ? (
                <div className="py-8 text-center text-xs text-slate-500">
                  No past-due, grace, or suspended accounts.
                </div>
              ) : (
                <div className="space-y-2 max-h-72 overflow-y-auto">
                  {stats.pastDueAlerts.map((t) => (
                    <div
                      key={t.tenant_id}
                      className="p-2.5 bg-amber-50/50 border border-amber-200 rounded-lg flex items-center justify-between gap-2 text-xs"
                    >
                      <div className="min-w-0">
                        <div className="font-semibold text-slate-900 truncate">{t.business_name}</div>
                        <div className="text-[11px] text-slate-600 font-mono">
                          {t.status} · {t.daysPastDue}d overdue · {formatMoney(t.MRR, t.currency)}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => openInspect(t)}
                        className="px-2.5 py-1 text-[11px] font-semibold text-teal-800 bg-white border border-teal-200 rounded-md hover:bg-teal-50 shrink-0 cursor-pointer"
                      >
                        Manage
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Top 10 Tenants */}
            <div className="lg:col-span-7 bg-white border border-slate-200 rounded-xl overflow-hidden">
              <div className="px-4 py-3 border-b border-slate-200 flex items-center justify-between">
                <h3 className="text-xs font-semibold text-slate-900">Top 10 Tenants (MRR / LTV)</h3>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead className="bg-slate-50 border-b border-slate-200 text-slate-500 text-[11px]">
                    <tr>
                      <th className="text-left px-3 py-2 font-medium">#</th>
                      <th className="text-left px-3 py-2 font-medium">Business</th>
                      <th className="text-left px-3 py-2 font-medium">Tier</th>
                      <th className="text-left px-3 py-2 font-medium">Status</th>
                      <th className="text-right px-3 py-2 font-medium">MRR</th>
                      <th className="text-right px-3 py-2 font-medium">LTV</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {stats.top10Tenants.map((t, idx) => (
                      <tr key={t.tenant_id} className="hover:bg-slate-50">
                        <td className="px-3 py-2 font-mono text-slate-400">{idx + 1}</td>
                        <td className="px-3 py-2 font-medium text-slate-900 truncate max-w-[180px]">
                          {t.business_name}
                        </td>
                        <td className="px-3 py-2 capitalize text-slate-600">{t.tier}</td>
                        <td className="px-3 py-2">
                          <span className={`px-2 py-0.5 text-[10px] font-semibold rounded border ${STATUS_STYLE[t.status]}`}>
                            {t.status}
                          </span>
                        </td>
                        <td className="px-3 py-2 text-right font-mono tabular-nums font-medium text-slate-900">
                          {formatMoney(t.MRR, t.currency)}
                        </td>
                        <td className="px-3 py-2 text-right font-mono tabular-nums text-emerald-700">
                          {formatMoney(t.LTV, t.currency)}
                        </td>
                      </tr>
                    ))}
                    {stats.top10Tenants.length === 0 && (
                      <tr>
                        <td colSpan={6} className="px-3 py-8 text-center text-slate-400">
                          No tenants registered yet.
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          </div>

          {/* Top Tenants by Commission */}
          <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-xs font-semibold text-slate-900">
                Top Tenants by Commission ({revenueDashboard.period_key})
              </h3>
              <span className="text-[11px] text-slate-500 font-mono">
                Flow A: Accrued into double-entry GL · Never deducted at POS checkout
              </span>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead className="bg-slate-50 border-b border-slate-200 text-slate-500 text-[11px]">
                  <tr>
                    <th className="text-left px-3 py-2 font-medium">#</th>
                    <th className="text-left px-3 py-2 font-medium">Business</th>
                    <th className="text-left px-3 py-2 font-medium">Rate (bps + Flat)</th>
                    <th className="text-right px-3 py-2 font-medium">Sales Vol.</th>
                    <th className="text-right px-3 py-2 font-medium">Accrued Comm.</th>
                    <th className="text-right px-3 py-2 font-medium">Paid</th>
                    <th className="text-right px-3 py-2 font-medium">Unsettled</th>
                    <th className="text-right px-3 py-2 font-medium">Total Rev.</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {revenueDashboard.top_tenants_by_commission.map((row, idx) => (
                    <tr key={row.tenant_id} className="hover:bg-slate-50">
                      <td className="px-3 py-2 font-mono text-slate-400">{idx + 1}</td>
                      <td className="px-3 py-2 font-medium text-slate-900 truncate max-w-[180px]">
                        {row.business_name}
                        <span className="ml-1.5 text-[10px] capitalize text-slate-400">{row.tier}</span>
                      </td>
                      <td className="px-3 py-2 font-mono text-[11px] text-slate-600">
                        {row.commission_bps} bps + {row.flat_fee_mmk} Ks
                      </td>
                      <td className="px-3 py-2 text-right font-mono tabular-nums text-slate-700">
                        {formatMoney(row.monthly_sales_volume_mmk, 'MMK')}
                        <span className="ml-1 text-[10px] text-slate-400">({row.monthly_tx_count})</span>
                      </td>
                      <td className="px-3 py-2 text-right font-mono tabular-nums font-semibold text-sky-800">
                        {formatMoney(row.commission_accrued_mmk, 'MMK')}
                      </td>
                      <td className="px-3 py-2 text-right font-mono tabular-nums text-emerald-700">
                        {formatMoney(row.commission_paid_mmk, 'MMK')}
                      </td>
                      <td className="px-3 py-2 text-right font-mono tabular-nums font-semibold text-amber-700">
                        {formatMoney(row.commission_outstanding_mmk, 'MMK')}
                      </td>
                      <td className="px-3 py-2 text-right font-mono tabular-nums font-semibold text-slate-900">
                        {formatMoney(row.total_revenue_mmk, 'MMK')}
                      </td>
                    </tr>
                  ))}
                  {revenueDashboard.top_tenants_by_commission.length === 0 && (
                    <tr>
                      <td colSpan={8} className="px-3 py-6 text-center text-slate-400">
                        No commission data recorded yet. Sync live tenant sales volume to populate.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>

          {/* Scheduled Pricing Changes Overview Widget */}
          <div className="bg-white border border-slate-200 rounded-xl p-4 flex flex-wrap items-center justify-between gap-3 text-xs">
            <div>
              <div className="font-semibold text-slate-900">
                Scheduled &amp; Active Pricing Changes
              </div>
              <div className="text-[11px] text-slate-500 mt-0.5">
                {pricingVersions.filter((v) => v.status === 'scheduled').length} scheduled ·{' '}
                {pricingVersions.filter((v) => v.status === 'draft').length} draft ·{' '}
                {coupons.filter((c) => c.active).length} active coupon(s) ·{' '}
                {negotiatedPrices.length} custom Enterprise contract(s)
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {pricingVersions
                .filter((v) => v.status === 'scheduled')
                .slice(0, 2)
                .map((v) => (
                  <span key={v.versionId} className="px-2.5 py-1 bg-amber-50 border border-amber-200 text-amber-900 rounded-lg font-mono text-[11px]">
                    {v.label}: {formatBillingCurrency(v.monthlyFees.MMK, 'MMK')}
                  </span>
                ))}
              <button
                type="button"
                onClick={() => setSubTab('pricing')}
                className="px-3 py-1.5 font-semibold text-teal-800 bg-teal-50 border border-teal-200 hover:bg-teal-100 rounded-lg cursor-pointer"
              >
                Manage Dynamic Pricing
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ================================================================= */}
      {/* 1B. DYNAMIC PRICING, POLICIES, COUPONS & ENTERPRISE CONTRACTS     */}
      {/* ================================================================= */}
      {subTab === 'pricing' && (
        <DynamicPricingPanel
          tenants={allRecords}
          versions={pricingVersions}
          onVersionsChange={setPricingVersions}
          snapshots={pricingSnapshots}
          onSnapshotsAppend={appendSnapshots}
          coupons={coupons}
          onCouponsChange={setCoupons}
          negotiatedPrices={negotiatedPrices}
          onNegotiatedPricesChange={setNegotiatedPrices}
          notices={priceNotices}
          onNoticesChange={setPriceNotices}
          auditLog={pricingAudit}
          onAuditAppend={appendAudit}
          adminEmail={adminEmail}
          onPersistDraft={sharedPricing?.onPersistDraft}
          onPersistTransition={sharedPricing?.onPersistTransition}
          onPersistPublish={sharedPricing?.onPersistPublish}
          onPersistDeleteDraft={sharedPricing?.onPersistDeleteDraft}
          volumeByTenantId={volumeByTenantId}
        />
      )}

      {/* ================================================================= */}
      {/* 2. TENANTS DIRECTORY (ALL 14 COLUMNS + FILTERS + CURSOR + CSV)    */}
      {/* ================================================================= */}
      {subTab === 'tenants' && (
        <div className="space-y-3">
          <div className="bg-white border border-slate-200 rounded-xl p-3.5 space-y-2.5 text-xs">
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative flex-1 min-w-[200px]">
                <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-2.5" />
                <input
                  type="text"
                  value={search}
                  onChange={(e) => {
                    setSearch(e.target.value);
                    setCursor(null);
                  }}
                  placeholder="Search tenant_id, business, owner, region..."
                  className="w-full pl-8 pr-3 py-1.5 bg-slate-50 border border-slate-200 rounded-lg"
                />
              </div>
              <button
                type="button"
                onClick={resetFilters}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 text-slate-600 bg-slate-50 border border-slate-200 rounded-lg hover:bg-slate-100 cursor-pointer"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                <span>Reset</span>
              </button>
              <button
                type="button"
                onClick={handleExportCsv}
                className="inline-flex items-center gap-1 px-3 py-1.5 font-semibold text-white bg-teal-700 hover:bg-teal-800 rounded-lg cursor-pointer"
              >
                <Download className="w-3.5 h-3.5" />
                <span>Export CSV</span>
              </button>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-9 gap-2">
              <select value={tierFilter} onChange={(e) => { setTierFilter(e.target.value as typeof tierFilter); setCursor(null); }} className="px-2 py-1.5 bg-slate-50 border border-slate-200 rounded-lg">
                <option value="all">Tier: All</option>
                {BILLING_TIER_ORDER.map((t) => <option key={t} value={t}>{BILLING_TIERS[t].label}</option>)}
              </select>
              <select value={bizFilter} onChange={(e) => { setBizFilter(e.target.value as typeof bizFilter); setCursor(null); }} className="px-2 py-1.5 bg-slate-50 border border-slate-200 rounded-lg">
                <option value="all">Type: All</option>
                {['retail', 'wholesale', 'fnb', 'pharmacy', 'mini_mart', 'fashion', 'electronics', 'services'].map((b) => (
                  <option key={b} value={b}>{b}</option>
                ))}
              </select>
              <select value={statusFilter} onChange={(e) => { setStatusFilter(e.target.value as typeof statusFilter); setCursor(null); }} className="px-2 py-1.5 bg-slate-50 border border-slate-200 rounded-lg">
                <option value="all">Status: All</option>
                {TENANT_LIFECYCLE_ORDER.map((s) => <option key={s} value={s}>{s}</option>)}
              </select>
              <select value={payFilter} onChange={(e) => { setPayFilter(e.target.value as typeof payFilter); setCursor(null); }} className="px-2 py-1.5 bg-slate-50 border border-slate-200 rounded-lg">
                <option value="all">Payment: All</option>
                {(['Paid', 'Past Due', 'Grace', 'Delinquent'] as const).map((p) => <option key={p} value={p}>{p}</option>)}
              </select>
              <select value={regionFilter} onChange={(e) => { setRegionFilter(e.target.value); setCursor(null); }} className="px-2 py-1.5 bg-slate-50 border border-slate-200 rounded-lg">
                <option value="all">Region: All</option>
                {allRegions.map((r) => <option key={r} value={r}>{r}</option>)}
              </select>
              <select value={currencyFilter} onChange={(e) => { setCurrencyFilter(e.target.value); setCursor(null); }} className="px-2 py-1.5 bg-slate-50 border border-slate-200 rounded-lg">
                <option value="all">Currency: All</option>
                {allCurrencies.map((c) => <option key={c} value={c}>{c}</option>)}
              </select>
              <select value={stageFilter} onChange={(e) => { setStageFilter(e.target.value as typeof stageFilter); setCursor(null); }} className="px-2 py-1.5 bg-slate-50 border border-slate-200 rounded-lg">
                <option value="all">Stage: All</option>
                {(['Registered', 'KYC', 'Live'] as const).map((s) => <option key={s} value={s}>{s}</option>)}
              </select>
              <select value={groupBy} onChange={(e) => { setGroupBy(e.target.value as typeof groupBy); setCursor(null); }} className="px-2 py-1.5 bg-slate-50 border border-slate-200 rounded-lg">
                <option value="none">Group: None</option>
                <option value="tier">Group: Tier</option>
                <option value="business_type">Group: Type</option>
                <option value="status">Group: Status</option>
                <option value="payment_status">Group: Payment</option>
                <option value="region">Group: Region</option>
                <option value="currency">Group: Currency</option>
                <option value="onboarding_stage">Group: Stage</option>
              </select>
              <div className="flex gap-1">
                <select value={sortBy} onChange={(e) => { setSortBy(e.target.value as typeof sortBy); setCursor(null); }} className="flex-1 px-2 py-1.5 bg-slate-50 border border-slate-200 rounded-lg">
                  <option value="MRR">Sort: MRR</option>
                  <option value="last_active">Sort: Active</option>
                  <option value="date">Sort: Date</option>
                  <option value="LTV">Sort: LTV</option>
                  <option value="tx_count_30d">Sort: Tx</option>
                </select>
                <button
                  type="button"
                  onClick={() => setSortDir((d) => (d === 'desc' ? 'asc' : 'desc'))}
                  className="px-2 py-1.5 bg-slate-50 border border-slate-200 rounded-lg font-mono cursor-pointer"
                  title="Toggle sort direction"
                >
                  {sortDir === 'desc' ? '↓' : '↑'}
                </button>
              </div>
            </div>
          </div>

          {queryResult.groups.length > 0 && (
            <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-6 gap-2">
              {queryResult.groups.map((g) => (
                <div key={g.key} className="bg-white border border-slate-200 rounded-lg p-3 text-xs">
                  <div className="font-semibold text-slate-800 truncate capitalize">{g.key}</div>
                  <div className="text-[11px] text-slate-500 mt-0.5">{g.count} tenant(s)</div>
                  <div className="font-mono text-teal-700 font-semibold mt-1">
                    {formatMoney(g.totalMrr, 'MMK')} MRR
                  </div>
                </div>
              ))}
            </div>
          )}

          <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-[11px] whitespace-nowrap">
                <thead className="bg-slate-50 border-b border-slate-200 text-slate-500">
                  <tr>
                    <th className="text-left px-3 py-2 font-medium">tenant_id</th>
                    <th className="text-left px-3 py-2 font-medium">business_name</th>
                    <th className="text-left px-3 py-2 font-medium">owner</th>
                    <th className="text-left px-3 py-2 font-medium">tier</th>
                    <th className="text-left px-3 py-2 font-medium">business_type</th>
                    <th className="text-left px-3 py-2 font-medium">status</th>
                    <th className="text-left px-3 py-2 font-medium">payment_status</th>
                    <th className="text-left px-3 py-2 font-medium">currency</th>
                    <th className="text-left px-3 py-2 font-medium">region</th>
                    <th className="text-left px-3 py-2 font-medium">onboarded_at</th>
                    <th className="text-left px-3 py-2 font-medium">last_active_at</th>
                    <th className="text-right px-3 py-2 font-medium">MRR</th>
                    <th className="text-right px-3 py-2 font-medium">tx_count_30d</th>
                    <th className="text-right px-3 py-2 font-medium">LTV</th>
                    <th className="text-right px-3 py-2 font-medium">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {queryResult.items.map((r) => (
                    <tr key={r.tenant_id} className="hover:bg-slate-50">
                      <td className="px-3 py-2 font-mono text-slate-600">{r.tenant_id}</td>
                      <td className="px-3 py-2 font-medium text-slate-900">{r.business_name}</td>
                      <td className="px-3 py-2 text-slate-600">{r.owner}</td>
                      <td className="px-3 py-2 capitalize font-medium text-slate-800">{r.tier}</td>
                      <td className="px-3 py-2 text-slate-600">{r.business_type}</td>
                      <td className="px-3 py-2">
                        <span className={`px-1.5 py-0.5 text-[10px] font-semibold rounded border ${STATUS_STYLE[r.status]}`}>
                          {r.status}
                        </span>
                      </td>
                      <td className="px-3 py-2">
                        <span className={`px-1.5 py-0.5 text-[10px] font-semibold rounded border ${PAY_BADGE[r.payment_status]}`}>
                          {r.payment_status}
                        </span>
                      </td>
                      <td className="px-3 py-2 font-mono text-slate-700">{r.currency}</td>
                      <td className="px-3 py-2 font-mono text-slate-600">{r.region}</td>
                      <td className="px-3 py-2 font-mono text-slate-500">{r.onboarded_at}</td>
                      <td className="px-3 py-2 font-mono text-slate-500">{r.last_active_at}</td>
                      <td className="px-3 py-2 text-right font-mono tabular-nums font-semibold text-slate-900">
                        {r.MRR.toLocaleString()}
                      </td>
                      <td className="px-3 py-2 text-right font-mono tabular-nums text-slate-700">
                        {r.tx_count_30d.toLocaleString()}
                      </td>
                      <td className="px-3 py-2 text-right font-mono tabular-nums text-emerald-700">
                        {r.LTV.toLocaleString()}
                      </td>
                      <td className="px-3 py-2 text-right">
                        <button
                          type="button"
                          onClick={() => openInspect(r)}
                          className="inline-flex items-center gap-1 px-2 py-1 text-[10px] font-semibold text-teal-800 bg-teal-50 border border-teal-200 rounded hover:bg-teal-100 cursor-pointer"
                        >
                          <GitBranch className="w-3 h-3" />
                          <span>Lifecycle</span>
                        </button>
                      </td>
                    </tr>
                  ))}
                  {queryResult.items.length === 0 && (
                    <tr>
                      <td colSpan={15} className="px-4 py-10 text-center text-slate-400">
                        No tenants match the current filter combination.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
            <div className="px-4 py-2.5 bg-slate-50 border-t border-slate-200 flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-600">
              <span>
                Showing {queryResult.items.length} of {queryResult.totalMatched} matched tenants
                {cursor ? ` · Cursor: ${cursor.slice(0, 14)}…` : ''}
              </span>
              <div className="flex items-center gap-2">
                {cursor && (
                  <button
                    type="button"
                    onClick={() => setCursor(null)}
                    className="px-2.5 py-1 bg-white border border-slate-200 rounded hover:bg-slate-100 cursor-pointer"
                  >
                    First Page
                  </button>
                )}
                <button
                  type="button"
                  disabled={!queryResult.hasMore}
                  onClick={() => setCursor(queryResult.nextCursor)}
                  className="inline-flex items-center gap-1 px-2.5 py-1 bg-white border border-slate-200 rounded hover:bg-slate-100 disabled:opacity-40 cursor-pointer"
                >
                  <span>Next Page</span>
                  <ChevronRight className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ================================================================= */}
      {/* 3. BILLING CALCULATORS, DUNNING & INVOICE PDF PREVIEW             */}
      {/* ================================================================= */}
      {subTab === 'calculators' && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 text-xs">
          {/* Proration Calculator */}
          <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-3">
            <h3 className="text-sm font-semibold text-slate-900">1. Subscription Proration Calculator</h3>
            <div className="grid grid-cols-2 gap-2.5">
              <div>
                <label className="block text-[11px] text-slate-500 mb-1">From Tier</label>
                <select value={fromTier} onChange={(e) => setFromTier(e.target.value as BillingTier)} className="w-full px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded-lg">
                  {BILLING_TIER_ORDER.map((t) => <option key={t} value={t}>{BILLING_TIERS[t].label} ({BILLING_TIERS[t].monthlyFeeMmk.toLocaleString()} MMK/mo)</option>)}
                </select>
              </div>
              <div>
                <label className="block text-[11px] text-slate-500 mb-1">To Tier</label>
                <select value={toTier} onChange={(e) => setToTier(e.target.value as BillingTier)} className="w-full px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded-lg">
                  {BILLING_TIER_ORDER.map((t) => <option key={t} value={t}>{BILLING_TIERS[t].label} ({BILLING_TIERS[t].monthlyFeeMmk.toLocaleString()} MMK/mo)</option>)}
                </select>
              </div>
              <div>
                <label className="block text-[11px] text-slate-500 mb-1">Cycle</label>
                <select value={billingCycle} onChange={(e) => setBillingCycle(e.target.value as 'monthly' | 'annual')} className="w-full px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded-lg">
                  <option value="monthly">Monthly (30 days)</option>
                  <option value="annual">Annual (365 days · 2mo free)</option>
                </select>
              </div>
              <div>
                <label className="block text-[11px] text-slate-500 mb-1">Days Remaining</label>
                <input type="number" min={0} max={billingCycle === 'annual' ? 365 : 30} value={remainingDays} onChange={(e) => setRemainingDays(Number(e.target.value) || 0)} className="w-full px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded-lg font-mono" />
              </div>
            </div>
            <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg space-y-1.5 font-mono text-[11px]">
              <div className="flex justify-between"><span>Direction</span><span className="uppercase font-semibold">{proration.direction}</span></div>
              <div className="flex justify-between"><span>Unused Credit</span><span className="text-emerald-700">-{formatMoney(proration.unusedCreditMmk, 'MMK')}</span></div>
              <div className="flex justify-between"><span>Prorated New Charge</span><span>{formatMoney(proration.newChargeMmk, 'MMK')}</span></div>
              <div className="flex justify-between border-t border-slate-200 pt-1.5 font-semibold text-slate-900">
                <span>Net Due Now</span>
                <span>{formatMoney(proration.netDueNowMmk, 'MMK')}</span>
              </div>
              {proration.creditCarryForwardMmk > 0 && (
                <div className="flex justify-between text-sky-700">
                  <span>Credit Carry-Forward</span>
                  <span>{formatMoney(proration.creditCarryForwardMmk, 'MMK')}</span>
                </div>
              )}
              <div className="text-[10px] font-sans text-slate-500 pt-1">
                {proration.applyImmediately ? 'Applied immediately on upgrade.' : 'Scheduled at current period end on downgrade.'}
              </div>
            </div>
          </div>

          {/* Transaction Fee & Settlement */}
          <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-3">
            <h3 className="text-sm font-semibold text-slate-900">2. Transaction Commission &amp; Settlement</h3>
            <div className="grid grid-cols-2 gap-2.5">
              <div>
                <label className="block text-[11px] text-slate-500 mb-1">Sale Amount (MMK)</label>
                <input type="number" min={0} value={txGross} onChange={(e) => setTxGross(e.target.value)} className="w-full px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded-lg font-mono" />
              </div>
              <div>
                <label className="block text-[11px] text-slate-500 mb-1">Prior Monthly Volume (MMK)</label>
                <input type="number" min={0} value={txPriorVolume} onChange={(e) => setTxPriorVolume(e.target.value)} className="w-full px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded-lg font-mono" />
              </div>
              <div>
                <label className="block text-[11px] text-slate-500 mb-1">Tier &amp; Tx Count This Month</label>
                <div className="flex gap-1.5">
                  <select value={txTier} onChange={(e) => setTxTier(e.target.value as BillingTier)} className="w-24 px-2 py-1.5 bg-slate-50 border border-slate-200 rounded-lg">
                    {BILLING_TIER_ORDER.map((t) => <option key={t} value={t}>{BILLING_TIERS[t].label}</option>)}
                  </select>
                  <input type="number" min={1} value={txCountMonth} onChange={(e) => setTxCountMonth(e.target.value)} className="flex-1 px-2 py-1.5 bg-slate-50 border border-slate-200 rounded-lg font-mono" />
                </div>
              </div>
              <div>
                <label className="block text-[11px] text-slate-500 mb-1">Settlement Cycle</label>
                <select value={settlementCycle} onChange={(e) => setSettlementCycle(e.target.value as SettlementCycle)} className="w-full px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded-lg">
                  <option value="daily">Daily Settlement</option>
                  <option value="monthly">Monthly Settlement</option>
                </select>
              </div>
            </div>
            <label className="flex items-center gap-2 text-[11px] text-slate-700 cursor-pointer">
              <input type="checkbox" checked={txProgressive} onChange={(e) => setTxProgressive(e.target.checked)} className="accent-teal-700" />
              <span>Use progressive marginal volume pricing bands (0.90% → 0.60% → 0.35% → 0.20%)</span>
            </label>
            <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg space-y-1.5 font-mono text-[11px]">
              <div className="flex justify-between"><span>Commission</span><span>{formatMoney(txFee.commissionMmk, 'MMK')}</span></div>
              <div className="flex justify-between"><span>Overage Flat Fee</span><span>{formatMoney(txFee.flatFeeMmk, 'MMK')}</span></div>
              <div className="flex justify-between text-teal-800 font-semibold"><span>Total Platform Fee ({(txFee.effectiveBps / 100).toFixed(2)}%)</span><span>{formatMoney(txFee.totalPlatformFeeMmk, 'MMK')}</span></div>
              <div className="flex justify-between border-t border-slate-200 pt-1.5 text-emerald-700 font-semibold"><span>Net Merchant Payout</span><span>{formatMoney(txFee.netMerchantPayoutMmk, 'MMK')}</span></div>
              <div className="text-[10px] text-slate-500 truncate pt-1">Idempotency: {settlementPreview.idempotencyKey}</div>
            </div>
          </div>

          {/* Dunning Schedule */}
          <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-slate-900">3. Dunning &amp; Auto-Retry Timeline</h3>
              <div className="flex items-center gap-2 text-[11px]">
                <span className="text-slate-500">Days Past Due:</span>
                <input type="number" min={0} max={120} value={dunningDays} onChange={(e) => setDunningDays(Number(e.target.value) || 0)} className="w-16 px-2 py-1 bg-slate-50 border border-slate-200 rounded font-mono text-center" />
              </div>
            </div>
            <div className="space-y-2">
              {DUNNING_SCHEDULE.map((s) => {
                const isActive = activeDunning.dayOffset === s.dayOffset;
                return (
                  <div key={s.dayOffset} className={`p-2.5 rounded-lg border text-[11px] ${isActive ? 'bg-amber-50 border-amber-300' : 'bg-slate-50 border-slate-200'}`}>
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold text-slate-900">Day {s.dayOffset}: {s.stageName}</span>
                      <span className={`px-1.5 py-0.5 text-[10px] font-semibold rounded border ${STATUS_STYLE[s.targetLifecycleStatus]}`}>
                        {s.targetLifecycleStatus}
                      </span>
                    </div>
                    <div className="text-slate-600 mt-0.5">{s.actionSummary}</div>
                  </div>
                );
              })}
            </div>
          </div>

          {/* Invoice PDF Preview */}
          <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-3">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-slate-900">4. Platform Invoice (PDF Preview)</h3>
              <button type="button" onClick={() => window.print()} className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-semibold text-slate-700 bg-slate-100 hover:bg-slate-200 border border-slate-200 rounded-lg cursor-pointer">
                <Printer className="w-3.5 h-3.5" />
                <span>Print / Save PDF</span>
              </button>
            </div>
            <div className="border border-slate-200 rounded-lg p-4 space-y-3 bg-slate-50/40">
              <div className="flex justify-between text-[11px]">
                <div>
                  <div className="font-bold text-slate-900">POS SaaS Platform Billing</div>
                  <div className="text-slate-500">Flow A: Platform → Merchant Tax Invoice</div>
                </div>
                <div className="text-right font-mono">
                  <div className="font-semibold">INV-SAAS-2026-0042</div>
                  <div className="text-slate-500">Gateways: Stripe · KBZPay · WavePay</div>
                </div>
              </div>
              <div className="border-t border-b border-slate-200 py-2 space-y-1 font-mono text-[11px]">
                <div className="flex justify-between">
                  <span>{BILLING_TIERS[toTier].label} Plan ({billingCycle}) — Prorated</span>
                  <span>{formatMoney(proration.newChargeMmk, 'MMK')}</span>
                </div>
                <div className="flex justify-between text-emerald-700">
                  <span>Unused {BILLING_TIERS[fromTier].label} Credit</span>
                  <span>-{formatMoney(proration.unusedCreditMmk, 'MMK')}</span>
                </div>
                <div className="flex justify-between">
                  <span>Transaction Commission (Flow A fee)</span>
                  <span>{formatMoney(txFee.totalPlatformFeeMmk, 'MMK')}</span>
                </div>
              </div>
              <div className="flex justify-between font-mono font-bold text-slate-900 text-xs">
                <span>Total Due</span>
                <span>{formatMoney(proration.netDueNowMmk + txFee.totalPlatformFeeMmk, 'MMK')}</span>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ================================================================= */}
      {/* 4. SCHEMA, RLS & REST API OVERVIEW                                */}
      {/* ================================================================= */}
      {subTab === 'architecture' && (
        <div className="space-y-4 text-xs">
          <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-3">
            <h3 className="text-sm font-semibold text-slate-900">10-State Tenant Lifecycle Machine</h3>
            <div className="flex flex-wrap items-center gap-1.5">
              {TENANT_LIFECYCLE_ORDER.map((s, i) => (
                <div key={s} className="inline-flex items-center gap-1.5">
                  <span className={`px-2 py-1 text-[11px] font-semibold rounded border ${STATUS_STYLE[s]}`}>
                    {s}
                  </span>
                  {i < TENANT_LIFECYCLE_ORDER.length - 1 && <ArrowRight className="w-3.5 h-3.5 text-slate-400" />}
                </div>
              ))}
            </div>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-2.5">
              <div className="flex items-center gap-2 font-semibold text-slate-900">
                <ShieldCheck className="w-4 h-4 text-teal-700" />
                <span>PostgreSQL Tables &amp; FORCE RLS</span>
              </div>
              <ul className="space-y-1.5 text-[11px] text-slate-600 font-mono">
                <li>• tenants (tier, status, payment_status, region, currency)</li>
                <li>• subscriptions (unique live sub, proration credit, auto_renew)</li>
                <li>• subscription_invoices (PDF, gateway ref, dunning, refunds)</li>
                <li>• transaction_fee_ledger (Flow A fee on Flow B merchant sale)</li>
                <li>• settlement_batches (daily / monthly idempotent payout)</li>
                <li>• tenant_status_history (immutable append-only trigger)</li>
                <li>• tenant_metrics_daily (MRR, LTV, tx_count_30d, GMV)</li>
                <li>• webhook_events (HMAC + event_id deduplication)</li>
              </ul>
              <div className="text-[11px] text-slate-500 pt-1">
                Full DDL, composite/partial indexes, and RLS policies saved in{' '}
                <span className="font-mono text-slate-800">docs/SAAS_BILLING_ARCHITECTURE.sql</span> &amp;{' '}
                <span className="font-mono text-slate-800">migrations/002_dynamic_pricing_and_ledger.sql</span>.
              </div>
            </div>

            <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-2.5">
              <div className="flex items-center gap-2 font-semibold text-slate-900">
                <Database className="w-4 h-4 text-teal-700" />
                <span>REST API Endpoints</span>
              </div>
              <ul className="space-y-1.5 text-[11px] text-slate-600 font-mono">
                <li>• GET /api/v1/pricing/preview (projected_commission_revenue + MRR)</li>
                <li>• GET /api/v1/dashboard/revenue (MRR, commission, unsettled, top)</li>
                <li>• GET /api/v1/tenants/:id/billing-summary (rate, volume, ledger)</li>
                <li>• GET /api/v1/commissions/settlements (filter by tenant/cycle/status)</li>
                <li>• POST /api/v2/billing/pricing/versions/:id/publish &amp; rollback</li>
                <li>• GET /api/v2/portal/* (Tenant Billing Portal scoped by JWT)</li>
                <li>• POST /api/v2/webhooks/:gateway (Stripe/KBZPay/WavePay)</li>
              </ul>
              <div className="text-[11px] text-slate-500 pt-1">
                Complete contracts saved in{' '}
                <span className="font-mono text-slate-800">docs/SAAS_BILLING_API_SPEC.md</span> &amp;{' '}
                <span className="font-mono text-slate-800">docs/ENTERPRISE_BILLING_API_SPEC.md</span>.
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ================================================================= */}
      {/* LIFECYCLE TRANSITION & TENANT INSPECT MODAL                       */}
      {/* ================================================================= */}
      {inspectTenant && (
        <div
          className="fixed inset-0 z-[80] flex items-center justify-center bg-slate-900/50 backdrop-blur-[1px] p-4"
          role="dialog"
          aria-modal="true"
        >
          <div className="w-full max-w-lg bg-white border border-slate-200 rounded-xl shadow-2xl overflow-hidden text-xs">
            <div className="px-5 py-3.5 bg-slate-50 border-b border-slate-200 flex items-center justify-between">
              <div>
                <div className="font-semibold text-slate-900 text-sm">{inspectTenant.business_name}</div>
                <div className="font-mono text-[11px] text-slate-500">{inspectTenant.tenant_id} · {inspectTenant.owner}</div>
              </div>
              <button type="button" onClick={() => setInspectTenant(null)} className="p-1 text-slate-400 hover:text-slate-700 cursor-pointer">
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 space-y-4">
              <div className="flex flex-wrap items-center gap-2">
                <span className={`px-2 py-0.5 font-semibold rounded border ${STATUS_STYLE[inspectTenant.status]}`}>
                  Current: {inspectTenant.status}
                </span>
                <span className={`px-2 py-0.5 font-semibold rounded border ${PAY_BADGE[inspectTenant.payment_status]}`}>
                  {inspectTenant.payment_status}
                </span>
                <span className="font-mono text-slate-600">MRR: {formatMoney(inspectTenant.MRR, inspectTenant.currency)}</span>
              </div>

              {inspectBillingSummary && (
                <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg space-y-2 text-[11px]">
                  <div className="flex items-center justify-between font-semibold text-slate-800">
                    <span>Commission Summary ({inspectBillingSummary.period_key})</span>
                    <span className="font-mono text-sky-800">
                      {inspectBillingSummary.active_commission_bps} bps + {inspectBillingSummary.active_flat_fee_mmk} Ks/tx
                    </span>
                  </div>
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 font-mono">
                    <div>
                      <div className="text-[10px] font-sans text-slate-500">Sales Vol.</div>
                      <div className="font-semibold text-slate-900">{formatMoney(inspectBillingSummary.monthly_sales_volume_mmk, 'MMK')}</div>
                    </div>
                    <div>
                      <div className="text-[10px] font-sans text-slate-500">Accrued</div>
                      <div className="font-semibold text-sky-800">{formatMoney(inspectBillingSummary.commission_accrued_mmk, 'MMK')}</div>
                    </div>
                    <div>
                      <div className="text-[10px] font-sans text-slate-500">Paid</div>
                      <div className="font-semibold text-emerald-700">{formatMoney(inspectBillingSummary.commission_paid_mmk, 'MMK')}</div>
                    </div>
                    <div>
                      <div className="text-[10px] font-sans text-slate-500">Outstanding</div>
                      <div className="font-semibold text-amber-700">{formatMoney(inspectBillingSummary.commission_outstanding_mmk, 'MMK')}</div>
                    </div>
                  </div>
                  {inspectBillingSummary.settlements.length > 0 && (
                    <div className="pt-1 border-t border-slate-200 text-[10px] text-slate-600 font-mono">
                      Latest settlement: {inspectBillingSummary.settlements[0].periodKey} ·{' '}
                      {inspectBillingSummary.settlements[0].status.toUpperCase()} ·{' '}
                      {formatMoney(inspectBillingSummary.settlements[0].totalCommissionMmk, 'MMK')}
                    </div>
                  )}
                </div>
              )}

              {transitionFeedback && (
                <div className={`p-2.5 rounded-lg border text-[11px] ${transitionFeedback.type === 'ok' ? 'bg-emerald-50 border-emerald-200 text-emerald-800' : 'bg-red-50 border-red-200 text-red-700'}`}>
                  {transitionFeedback.msg}
                </div>
              )}

              <div className="space-y-2">
                <label className="block font-medium text-slate-700">Allowed Next Lifecycle Status</label>
                <select
                  value={targetStatus}
                  onChange={(e) => setTargetStatus(e.target.value as TenantLifecycleStatus)}
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg"
                >
                  {TENANT_LIFECYCLE_TRANSITIONS[inspectTenant.status].map((t) => (
                    <option key={t.to} value={t.to}>
                      {t.to} (trigger: {t.trigger})
                    </option>
                  ))}
                </select>
                {TENANT_LIFECYCLE_TRANSITIONS[inspectTenant.status]
                  .filter((t) => t.to === targetStatus)
                  .map((spec) => (
                    <div key={spec.to} className="p-2.5 bg-slate-50 border border-slate-200 rounded-lg text-[11px] text-slate-600">
                      <div className="font-semibold text-slate-800 mb-1">Side Effects:</div>
                      <ul className="list-disc pl-4 space-y-0.5">
                        {spec.sideEffects.map((se) => <li key={se}>{se}</li>)}
                      </ul>
                    </div>
                  ))}
              </div>

              <div>
                <label className="block font-medium text-slate-700 mb-1">Transition Reason (required)</label>
                <input
                  type="text"
                  value={transitionReason}
                  onChange={(e) => setTransitionReason(e.target.value)}
                  placeholder="e.g., Invoice settled via KBZPay or grace period expired"
                  className="w-full px-3 py-2 bg-white border border-slate-200 rounded-lg"
                />
              </div>

              {statusHistory.filter((h) => h.tenantId === inspectTenant.tenant_id).length > 0 && (
                <div className="border-t border-slate-200 pt-3 space-y-1.5 max-h-32 overflow-y-auto">
                  <div className="text-[11px] font-semibold text-slate-700">Recent Status History</div>
                  {statusHistory
                    .filter((h) => h.tenantId === inspectTenant.tenant_id)
                    .map((h) => (
                      <div key={h.id} className="text-[11px] font-mono text-slate-600">
                        {h.fromStatus} → {h.toStatus} · {h.trigger} · {h.reason}
                      </div>
                    ))}
                </div>
              )}
            </div>

            <div className="px-5 py-3 bg-slate-50 border-t border-slate-200 flex justify-end gap-2">
              <button type="button" onClick={() => setInspectTenant(null)} className="px-3 py-1.5 text-slate-600 cursor-pointer">
                Close
              </button>
              <button
                type="button"
                disabled={syncingLive}
                onClick={() => void handleLifecycleTransition()}
                className="px-4 py-1.5 font-semibold text-white bg-teal-700 hover:bg-teal-800 rounded-lg disabled:opacity-60 cursor-pointer"
              >
                {syncingLive ? 'Applying...' : 'Apply Transition'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
