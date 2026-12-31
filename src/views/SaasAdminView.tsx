import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Ban,
  Calendar,
  CalendarPlus,
  Check,
  Cloud,
  CloudOff,
  Copy,
  DatabaseBackup,
  Download,
  Eraser,
  FileSearch,
  Layers,
  Pencil,
  Plus,
  Receipt,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  UserCheck,
  X,
} from 'lucide-react';
import { useCriticalAction } from '../components/CriticalActionModal';
import { SessionSecuritySettingsCard } from '../components/SessionSecuritySettingsCard';
import { ResilienceMonitorPanel } from '../components/ResilienceMonitorPanel';
import { SaasBillingHub } from '../components/SaasBillingHub';
import { DynamicPricingPanel } from '../components/DynamicPricingPanel';
import {
  seedDefaultPricingVersions,
  type PriceChangeNotice,
  type PricingAuditEntry,
  type PricingCoupon,
  type PricingPlanVersion,
  type SubscriptionPriceSnapshot,
  type TenantNegotiatedPrice,
} from '../lib/dynamicPricing';
import { buildTenantBillingRecords } from '../lib/saasBilling';
import {
  DEFAULT_BULK_BILLING_POLICY,
  buildMonthlyCommissionSettlement,
  buildTenantBillingSummary,
  computeLicenseCommissionTotals,
  computePlatformRevenueDashboard,
  formatBillingPeriodLabel,
  getPreviousUtcMonthKey,
  getUtcMonthKey,
  isValidBillingPeriod,
  planBulkBillingRun,
  shouldTriggerAutoBulkBilling,
  type BulkBillingMode,
  type BulkBillingPlanResult,
  type BulkBillingPolicy,
  type CommissionSettlementRecord,
  type TenantSalesVolumeSnapshot,
} from '../lib/platformRevenue';
import {
  fetchAllTenantsMonthlyVolume,
  persistBulkCommissionSettlements,
  persistCommissionSettlement,
  saveBulkBillingPolicy,
  subscribeBulkBillingPolicy,
  subscribeCommissionSettlements,
} from '../services/saasCommissionService';
import {
  persistDeleteDraftVersion,
  persistNewPricingDraft,
  persistPricingWorkflowTransition,
  persistPublishWithSnapshots,
  subscribePriceSnapshots,
  subscribePricingAuditLogs,
  subscribePricingVersions,
} from '../services/dynamicPricingService';
import {
  buildAllTenantsBackupFilename,
  buildTenantBackupFilename,
  downloadJsonBackup,
  exportAllTenantsBackup,
  exportSingleTenantBackup,
  isAllTenantsBackup,
  type AllTenantsBackupSnapshot,
  type BackupProgress,
} from '../services/backupService';
import {
  PAYMENT_METHOD_LABELS,
  exportToCsv,
  formatMoney,
  formatTimestamp,
  todayIsoDate,
} from '../lib/format';
import {
  SAAS_PLANS,
  SAAS_PLAN_ORDER,
  daysUntilExpiry,
  formatDateShort,
  getEffectiveLicenseStatus,
  type SaasPlanConfig,
} from '../lib/saas';
import {
  DeletedTenantReRegistrationError,
  DuplicateTenantEmailError,
  StoreIdAlreadyUsedError,
  deleteSignupRequest,
  deleteTenantLicense,
  enforceDeletedTenantCompliance,
  fetchAllTenantEmailLocksFromServer,
  purgeTenantStoreData,
  renewTenantLicense,
  saveTenantLicense,
  setTenantStatus,
  setTenantSyncEnabled,
  updateSignupRequestStatus,
  type StoredTenantEmailLock,
} from '../services/saasService';
import { generatePermanentStoreId } from '../lib/tenantEmail.ts';
import { adminReleaseUserSession } from '../services/sessionService';
import { DEFAULT_SESSION_POLICY } from '../lib/sessionPolicy';
import type {
  SessionSecurityPolicy,
  SignupRequest,
  SubscriptionPlan,
  SubscriptionStatus,
  TenantLicense,
  TenantPayment,
  UserSessionLock,
} from '../types/erp';

interface SaasAdminViewProps {
  licenses: TenantLicense[];
  payments: TenantPayment[];
  signupRequests?: SignupRequest[];
  planConfigs?: Record<SubscriptionPlan, SaasPlanConfig>;
  platformSessionPolicy?: SessionSecurityPolicy;
  activeUserSessions?: UserSessionLock[];
  currentSession?: UserSessionLock | null;
  idleRemainingSeconds?: number;
  lastHeartbeatAtMs?: number;
  onPlatformSessionPolicySaved?: (policy: SessionSecurityPolicy) => void;
  onRefreshRequests?: () => Promise<void>;
  adminEmail?: string | null;
}

const PAY_METHODS: TenantPayment['paymentMethod'][] = [
  'kbzpay',
  'wavepay',
  'ayapay',
  'cbpay',
  'bank',
  'cash',
];

function msToDateInput(ms: number): string {
  const d = new Date(ms || Date.now());
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(
    d.getDate(),
  ).padStart(2, '0')}`;
}

function generateStoreId(): string {
  return generatePermanentStoreId();
}

export function SaasAdminView({
  licenses,
  payments,
  signupRequests = [],
  planConfigs,
  platformSessionPolicy = DEFAULT_SESSION_POLICY,
  activeUserSessions = [],
  currentSession,
  idleRemainingSeconds = 0,
  lastHeartbeatAtMs,
  onPlatformSessionPolicySaved,
  onRefreshRequests,
  adminEmail,
}: SaasAdminViewProps) {
  const confirmAction = useCriticalAction();
  const activePlans = planConfigs ?? SAAS_PLANS;
  const activePlanList = SAAS_PLAN_ORDER.map((id) => activePlans[id]);
  const [tab, setTab] = useState<'tenants' | 'billing' | 'requests' | 'payments' | 'plans' | 'session_policy' | 'resilience'>('tenants');
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | SubscriptionStatus | 'sync_allowed' | 'sync_locked'>('all');
  const [requestFilter, setRequestFilter] = useState<'all' | 'pending' | 'approved' | 'rejected'>('all');
  const [refreshingRequests, setRefreshingRequests] = useState(false);
  const [approvingRequest, setApprovingRequest] = useState<SignupRequest | null>(null);
  const [copiedLink, setCopiedLink] = useState(false);
  const [feedback, setFeedback] = useState('');
  const [errorMsg, setErrorMsg] = useState('');
  const [backingUpAll, setBackingUpAll] = useState(false);
  const [backingUpStoreId, setBackingUpStoreId] = useState<string | null>(null);
  const [backupProgress, setBackupProgress] = useState<BackupProgress | null>(null);
  const [purgingStoreId, setPurgingStoreId] = useState<string | null>(null);
  const [purgeProgress, setPurgeProgress] = useState<BackupProgress | null>(null);
  const [inspectedMaster, setInspectedMaster] = useState<AllTenantsBackupSnapshot | null>(null);
  const [inspectFilter, setInspectFilter] = useState('');
  const [lastBackupSummary, setLastBackupSummary] = useState<{
    at: string;
    label: string;
    warnings: number;
  } | null>(null);

  // Add/Edit Modal
  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<TenantLicense | null>(null);
  const [storeId, setStoreId] = useState('');
  const [ownerEmail, setOwnerEmail] = useState('');
  const [storeName, setStoreName] = useState('');
  const [contactPhone, setContactPhone] = useState('');
  const [plan, setPlan] = useState<SubscriptionPlan>('starter');
  const [status, setStatus] = useState<SubscriptionStatus>('active');
  const [monthlyFee, setMonthlyFee] = useState('25000');
  const [maxProducts, setMaxProducts] = useState('1000');
  const [maxUsers, setMaxUsers] = useState('5');
  const [expiryDate, setExpiryDate] = useState(msToDateInput(Date.now() + 30 * 86400000));
  const [syncEnabled, setSyncEnabled] = useState(false);
  const [copiedStoreId, setCopiedStoreId] = useState(false);
  const [note, setNote] = useState('');
  const [saving, setSaving] = useState(false);

  // Renew Modal
  const [renewTarget, setRenewTarget] = useState<TenantLicense | null>(null);
  const [renewPlan, setRenewPlan] = useState<SubscriptionPlan>('starter');
  const [renewMonths, setRenewMonths] = useState(1);
  const [renewAmount, setRenewAmount] = useState('25000');
  const [renewMethod, setRenewMethod] = useState<TenantPayment['paymentMethod']>('kbzpay');
  const [renewRef, setRenewRef] = useState('');
  const [renewNote, setRenewNote] = useState('');
  const [renewing, setRenewing] = useState(false);

  // Safe Tenant Delete & Unexpired Backup Guard Modal State
  const [deleteTargetLicense, setDeleteTargetLicense] = useState<TenantLicense | null>(null);
  const [deleteConfirmInput, setDeleteConfirmInput] = useState('');
  const [deleteReasonInput, setDeleteReasonInput] = useState('');
  const [deleteBackupCompleted, setDeleteBackupCompleted] = useState(false);
  const [deleteBackupBusy, setDeleteBackupBusy] = useState(false);
  const [deletingTenant, setDeletingTenant] = useState(false);

  // Deleted-Tenant Rule Compliance Audit & Remediation State
  const [emailLocks, setEmailLocks] = useState<StoredTenantEmailLock[]>([]);
  const [locksScanned, setLocksScanned] = useState(false);
  const [loadingLocks, setLoadingLocks] = useState(false);
  const [complianceEmail, setComplianceEmail] = useState('');
  const [complianceStoreId, setComplianceStoreId] = useState('');
  const [complianceReason, setComplianceReason] = useState('');
  const [enforcingCompliance, setEnforcingCompliance] = useState(false);
  const [complianceNotice, setComplianceNotice] = useState<{
    type: 'success' | 'warning' | 'error';
    text: string;
  } | null>(null);

  // Live Platform Commission Revenue, Custom Period & Bulk Billing State
  const currentMonthKey = getUtcMonthKey();
  const prevMonthKey = getPreviousUtcMonthKey();
  const [selectedPeriod, setSelectedPeriod] = useState<string>(currentMonthKey);
  const [modalPeriod, setModalPeriod] = useState<string>(currentMonthKey);
  const [volumeByPeriod, setVolumeByPeriod] = useState<Record<string, Record<string, TenantSalesVolumeSnapshot>>>({});
  const [commissionSettlements, setCommissionSettlements] = useState<CommissionSettlementRecord[]>([]);
  const [settlementsLoaded, setSettlementsLoaded] = useState(false);
  const [syncingVolume, setSyncingVolume] = useState(false);
  const [lastVolumeSyncAt, setLastVolumeSyncAt] = useState<string | null>(null);
  const [billingSummaryTenantId, setBillingSummaryTenantId] = useState<string | null>(null);
  const [settlementPayRef, setSettlementPayRef] = useState('');
  const [settlingTenant, setSettlingTenant] = useState(false);

  // Auto / Manual Bulk Billing Policy State
  const [bulkPolicy, setBulkPolicy] = useState<BulkBillingPolicy>(DEFAULT_BULK_BILLING_POLICY);
  const [bulkPolicyLoaded, setBulkPolicyLoaded] = useState(false);
  const [savingBulkPolicy, setSavingBulkPolicy] = useState(false);
  const [bulkPreviewOpen, setBulkPreviewOpen] = useState(false);
  const [bulkPreviewPlan, setBulkPreviewPlan] = useState<BulkBillingPlanResult | null>(null);
  const [preparingBulk, setPreparingBulk] = useState(false);
  const [runningBulk, setRunningBulk] = useState(false);
  const autoRunInFlightRef = useRef(false);

  // Dynamic Pricing Governance State (immutable versions, snapshots, coupons, negotiated contracts, notices, audit)
  const [pricingVersions, setPricingVersions] = useState<PricingPlanVersion[]>(() => seedDefaultPricingVersions());
  const [pricingSnapshots, setPricingSnapshots] = useState<SubscriptionPriceSnapshot[]>([]);
  const [pricingCoupons, setPricingCoupons] = useState<PricingCoupon[]>([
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
  const [negotiatedPrices, setNegotiatedPrices] = useState<TenantNegotiatedPrice[]>([]);
  const [priceNotices, setPriceNotices] = useState<PriceChangeNotice[]>([]);
  const [pricingAudit, setPricingAudit] = useState<PricingAuditEntry[]>([
    {
      id: 'pa_seed_init',
      action: 'VERSION_PUBLISHED',
      actor: 'system',
      versionId: 'pv_basic_v1',
      summary: 'Initialized immutable baseline v1 pricing for Free, Basic, Pro, and Enterprise tiers.',
      occurredAtMs: Date.UTC(2026, 0, 1),
    },
  ]);

  useEffect(() => {
    if (!adminEmail) return;
    const unsubVersions = subscribePricingVersions((remote) => {
      if (remote.length > 0) {
        setPricingVersions((prev) => {
          const remoteIds = new Set(remote.map((r) => r.versionId));
          const coveredTiers = new Set(
            remote.filter((r) => r.status === 'published').map((r) => r.tier),
          );
          const fallbackSeeds = prev.filter(
            (v) =>
              !remoteIds.has(v.versionId) &&
              v.versionNumber === 1 &&
              v.status === 'published' &&
              !coveredTiers.has(v.tier),
          );
          return [...remote, ...fallbackSeeds];
        });
      }
    });
    const unsubAudit = subscribePricingAuditLogs((remote) => {
      if (remote.length > 0) setPricingAudit(remote);
    });
    const unsubSnaps = subscribePriceSnapshots((remote) => {
      setPricingSnapshots(remote);
    });
    const unsubSettlements = subscribeCommissionSettlements(
      (remote) => {
        setCommissionSettlements(remote);
        setSettlementsLoaded(true);
      },
      () => {
        setSettlementsLoaded(true);
      },
    );
    const unsubBulkPolicy = subscribeBulkBillingPolicy(
      (policy) => {
        setBulkPolicy(policy);
        setBulkPolicyLoaded(true);
      },
      () => {
        setBulkPolicyLoaded(true);
      },
    );
    return () => {
      unsubVersions();
      unsubAudit();
      unsubSnaps();
      unsubSettlements();
      unsubBulkPolicy();
    };
  }, [adminEmail]);

  const tenantIdsKey = useMemo(
    () => licenses.map((l) => l.storeId).sort().join(','),
    [licenses],
  );

  const volumeByStoreId = useMemo(
    () => volumeByPeriod[selectedPeriod] ?? {},
    [volumeByPeriod, selectedPeriod],
  );

  const handleSyncLiveVolume = async (
    targetPeriod: string = selectedPeriod,
    quiet = false,
  ): Promise<Record<string, TenantSalesVolumeSnapshot>> => {
    const safePeriod = isValidBillingPeriod(targetPeriod) ? targetPeriod : getUtcMonthKey();
    const ids = licenses.map((l) => l.storeId);
    if (ids.length === 0) return {};
    setSyncingVolume(true);
    try {
      const snaps = await fetchAllTenantsMonthlyVolume(ids, safePeriod);
      setVolumeByPeriod((prev) => ({ ...prev, [safePeriod]: snaps }));
      setLastVolumeSyncAt(`${safePeriod} @ ${new Date().toLocaleTimeString()}`);
      if (!quiet) {
        const count = Object.keys(snaps).length;
        setFeedback(
          `Synced live ${formatBillingPeriodLabel(safePeriod)} (${safePeriod}) sales volume for ${count} tenant store(s).`,
        );
      }
      return snaps;
    } catch {
      if (!quiet) setErrorMsg(`Could not sync live sales volume for ${safePeriod}.`);
      return {};
    } finally {
      setSyncingVolume(false);
    }
  };

  useEffect(() => {
    if (!adminEmail || !tenantIdsKey) return;
    void handleSyncLiveVolume(selectedPeriod, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [adminEmail, tenantIdsKey, selectedPeriod]);

  useEffect(() => {
    if (!billingSummaryTenantId) return;
    if (!adminEmail || !tenantIdsKey) return;
    if (volumeByPeriod[modalPeriod]) return;
    void handleSyncLiveVolume(modalPeriod, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [billingSummaryTenantId, modalPeriod, adminEmail, tenantIdsKey]);

  const tenantBillingRecords = useMemo(
    () => buildTenantBillingRecords(licenses, payments),
    [licenses, payments],
  );

  // Automated 1st-of-month bulk billing for previous month (runs at most once per month)
  useEffect(() => {
    if (
      !adminEmail ||
      !bulkPolicyLoaded ||
      !settlementsLoaded ||
      !tenantIdsKey ||
      tenantBillingRecords.length === 0 ||
      autoRunInFlightRef.current
    ) {
      return;
    }
    const check = shouldTriggerAutoBulkBilling({ policy: bulkPolicy });
    if (!check.shouldRun) return;

    autoRunInFlightRef.current = true;
    void (async () => {
      try {
        const snaps = await handleSyncLiveVolume(check.targetPeriod, true);
        const plan = planBulkBillingRun({
          records: tenantBillingRecords,
          versions: pricingVersions,
          volumeByStoreId: snaps,
          settlements: commissionSettlements,
          periodKey: check.targetPeriod,
          skipZeroCommission: bulkPolicy.skipZeroCommission,
          skipAlreadyIssued: bulkPolicy.skipAlreadyIssued,
        });

        let summaryText: string;
        if (plan.toIssue.length === 0) {
          summaryText = `Auto run ${check.targetPeriod}: 0 eligible (${plan.skippedPaid.length} paid, ${plan.skippedExisting.length} existing, ${plan.skippedZero.length} zero).`;
        } else {
          const existingIds = new Set(commissionSettlements.map((s) => s.settlementId));
          const exec = await persistBulkCommissionSettlements({
            items: plan.toIssue,
            existingSettlementIds: existingIds,
            actor: `${adminEmail} (auto)`,
          });
          summaryText = `Auto run ${check.targetPeriod}: issued ${exec.succeeded.length}/${plan.toIssue.length} invoice(s), ${exec.failed.length} failed.`;
        }

        const updatedPolicy: BulkBillingPolicy = {
          ...bulkPolicy,
          lastAutoRunPeriod: check.targetPeriod,
          lastRunAtMs: Date.now(),
          lastRunMode: 'auto',
          lastRunPeriod: check.targetPeriod,
          lastRunSummary: summaryText,
        };
        await saveBulkBillingPolicy(updatedPolicy, adminEmail);
        setBulkPolicy(updatedPolicy);
        setFeedback(summaryText);
      } catch {
        setErrorMsg(`Automated bulk billing failed for ${check.targetPeriod}. Please retry manually.`);
      } finally {
        autoRunInFlightRef.current = false;
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [adminEmail, bulkPolicyLoaded, settlementsLoaded, tenantIdsKey, bulkPolicy.mode, bulkPolicy.autoEnabled, bulkPolicy.lastAutoRunPeriod]);

  const revenueDashboard = useMemo(
    () =>
      computePlatformRevenueDashboard({
        records: tenantBillingRecords,
        versions: pricingVersions,
        volumeByStoreId,
        settlements: commissionSettlements,
        periodKey: selectedPeriod,
      }),
    [tenantBillingRecords, pricingVersions, volumeByStoreId, commissionSettlements, selectedPeriod],
  );

  const volumeByTenantId = useMemo(() => {
    const map: Record<string, { volumeMmk: number; txCount: number }> = {};
    for (const [sid, snap] of Object.entries(volumeByStoreId)) {
      map[sid] = { volumeMmk: snap.monthlySalesVolumeMmk, txCount: snap.monthlyTxCount };
    }
    return map;
  }, [volumeByStoreId]);

  const billingSummaryDetail = useMemo(() => {
    if (!billingSummaryTenantId) return null;
    const rec = tenantBillingRecords.find((r) => r.tenant_id === billingSummaryTenantId);
    if (!rec) return null;
    const periodMap = volumeByPeriod[modalPeriod] ?? {};
    return buildTenantBillingSummary({
      record: rec,
      versions: pricingVersions,
      volumeSnapshot: periodMap[billingSummaryTenantId] ?? null,
      settlements: commissionSettlements,
      periodKey: modalPeriod,
    });
  }, [billingSummaryTenantId, modalPeriod, tenantBillingRecords, pricingVersions, volumeByPeriod, commissionSettlements]);

  const modalPeriodSettlement = useMemo(() => {
    if (!billingSummaryDetail) return null;
    const id = `stl_${billingSummaryDetail.tenant_id}_monthly_${billingSummaryDetail.period_key}`;
    return commissionSettlements.find((s) => s.settlementId === id) ?? null;
  }, [billingSummaryDetail, commissionSettlements]);

  const metrics = useMemo(() => {
    let activePaid = 0;
    let trial = 0;
    let expiringSoon = 0;
    let blocked = 0;
    let syncAllowed = 0;
    let mrr = 0;

    for (const lic of licenses) {
      const eff = getEffectiveLicenseStatus(lic);
      const days = daysUntilExpiry(lic.expiresAtMs);
      if (lic.syncEnabled === true) syncAllowed += 1;
      if (eff === 'active') {
        activePaid += 1;
        mrr += lic.monthlyFee;
        if (days <= 7) expiringSoon += 1;
      } else if (eff === 'trial') {
        trial += 1;
        if (days <= 5) expiringSoon += 1;
      } else {
        blocked += 1;
      }
    }
    const collectedTotal = payments.reduce((acc, p) => acc + p.amount, 0);
    const pendingRequests = signupRequests.filter((r) => r.status === 'pending').length;
    return { total: licenses.length, activePaid, trial, expiringSoon, blocked, syncAllowed, pendingRequests, mrr, collectedTotal };
  }, [licenses, payments, signupRequests]);

  const duplicateRequestEmails = useMemo(() => {
    const counts = new Map<string, number>();
    for (const r of signupRequests) {
      const key = r.ownerEmail.trim().toLowerCase();
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const dups = new Set<string>();
    for (const [email, count] of counts.entries()) {
      if (count > 1) dups.add(email);
    }
    return dups;
  }, [signupRequests]);

  const existingLicenseByEmail = useMemo(() => {
    const map = new Map<string, TenantLicense>();
    for (const lic of licenses) {
      if (lic.status === 'deleted') continue;
      const key = lic.ownerEmail.trim().toLowerCase();
      if (key && !map.has(key)) map.set(key, lic);
    }
    return map;
  }, [licenses]);

  const deletedLicenseByEmail = useMemo(() => {
    const map = new Map<string, TenantLicense>();
    for (const lic of licenses) {
      if (lic.status !== 'deleted') continue;
      const key = lic.ownerEmail.trim().toLowerCase();
      if (key && !map.has(key)) map.set(key, lic);
    }
    return map;
  }, [licenses]);

  const conflictingTenant = useMemo(() => {
    const key = ownerEmail.trim().toLowerCase();
    if (!key) return null;
    const found = existingLicenseByEmail.get(key);
    if (!found) return null;
    if (editing && found.storeId === editing.storeId) return null;
    return found;
  }, [ownerEmail, existingLicenseByEmail, editing]);

  const deletedPreviousTenant = useMemo(() => {
    if (editing) return null;
    const key = ownerEmail.trim().toLowerCase();
    if (!key || conflictingTenant) return null;
    return deletedLicenseByEmail.get(key) ?? null;
  }, [ownerEmail, deletedLicenseByEmail, conflictingTenant, editing]);

  const filteredRequests = useMemo(() => {
    const q = search.trim().toLowerCase();
    return signupRequests.filter((r) => {
      if (requestFilter !== 'all' && r.status !== requestFilter) return false;
      if (!q) return true;
      return (
        r.storeName.toLowerCase().includes(q) ||
        r.ownerEmail.toLowerCase().includes(q) ||
        (r.contactPhone?.toLowerCase().includes(q) ?? false)
      );
    });
  }, [signupRequests, requestFilter, search]);

  const filteredLicenses = useMemo(() => {
    const q = search.trim().toLowerCase();
    return licenses
      .filter((l) => {
        const eff = getEffectiveLicenseStatus(l);
        if (statusFilter === 'sync_allowed' && l.syncEnabled !== true) return false;
        if (statusFilter === 'sync_locked' && l.syncEnabled === true) return false;
        if (statusFilter !== 'all' && statusFilter !== 'sync_allowed' && statusFilter !== 'sync_locked' && eff !== statusFilter) return false;
        if (!q) return true;
        return (
          l.storeName.toLowerCase().includes(q) ||
          l.ownerEmail.toLowerCase().includes(q) ||
          l.storeId.toLowerCase().includes(q) ||
          (l.contactPhone?.toLowerCase().includes(q) ?? false)
        );
      })
      .sort((a, b) => a.expiresAtMs - b.expiresAtMs);
  }, [licenses, search, statusFilter]);

  const flaggedComplianceItems = useMemo(() => {
    if (!locksScanned) return [] as Array<{
      key: string;
      ownerEmail: string;
      storeId: string;
      lockDocId?: string;
      issue: 'orphan_lock' | 'unsynced_deleted' | 'missing_lock';
      detail: string;
    }>;
    const licById = new Map(licenses.map((l) => [l.storeId, l]));
    const lockByEmail = new Map(
      emailLocks.map((lk) => [lk.ownerEmail.trim().toLowerCase(), lk]),
    );
    const items: Array<{
      key: string;
      ownerEmail: string;
      storeId: string;
      lockDocId?: string;
      issue: 'orphan_lock' | 'unsynced_deleted' | 'missing_lock';
      detail: string;
    }> = [];

    for (const lk of emailLocks) {
      const lic = licById.get(lk.storeId);
      if (!lic) {
        items.push({
          key: `orphan_${lk.id}`,
          ownerEmail: lk.ownerEmail,
          storeId: lk.storeId,
          lockDocId: lk.id,
          issue: 'orphan_lock',
          detail:
            lk.status === 'deleted'
              ? 'Email lock is deleted, but license tombstone is missing.'
              : `Email lock is "${lk.status || 'active'}", but license doc is missing (hard-deleted).`,
        });
      } else if (lic.status === 'deleted' && lk.status !== 'deleted') {
        items.push({
          key: `unsynced_${lk.id}`,
          ownerEmail: lk.ownerEmail,
          storeId: lk.storeId,
          lockDocId: lk.id,
          issue: 'unsynced_deleted',
          detail: `License is deleted, but email lock status is "${lk.status || 'active'}".`,
        });
      }
    }

    for (const lic of licenses) {
      if (lic.status !== 'deleted') continue;
      const emailKey = lic.ownerEmail.trim().toLowerCase();
      if (!lockByEmail.has(emailKey)) {
        items.push({
          key: `missing_${lic.storeId}`,
          ownerEmail: lic.ownerEmail,
          storeId: lic.storeId,
          issue: 'missing_lock',
          detail: 'Deleted license has no canonical tenantEmails lock record.',
        });
      }
    }
    return items;
  }, [locksScanned, emailLocks, licenses]);

  const handleScanEmailLocks = async () => {
    setLoadingLocks(true);
    setErrorMsg('');
    setComplianceNotice(null);
    try {
      const rows = await fetchAllTenantEmailLocksFromServer();
      setEmailLocks(rows);
      setLocksScanned(true);
      const msg = `Scanned ${rows.length} canonical email lock record(s).`;
      setFeedback(msg);
      setComplianceNotice({ type: 'success', text: msg });
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Failed to scan tenantEmails locks.';
      setErrorMsg(msg);
      setComplianceNotice({ type: 'error', text: msg });
    } finally {
      setLoadingLocks(false);
    }
  };

  const handleEnforceCompliance = async (
    emailOverride?: string,
    storeIdOverride?: string,
    lockDocIdOverride?: string,
  ) => {
    const targetEmail = (emailOverride ?? complianceEmail).trim().toLowerCase();
    const targetStoreId = (storeIdOverride ?? complianceStoreId).trim();
    if (!targetEmail || !targetEmail.includes('@')) {
      const msg = 'Enter a valid tenant owner email to enforce the deleted-tenant rule.';
      setErrorMsg(msg);
      setComplianceNotice({ type: 'error', text: msg });
      return;
    }
    const reasonText =
      complianceReason.trim() ||
      'Legacy/deleted tenant compliance enforcement: write deleted tombstone, lock email, reserve Store ID, suspend members, and revoke active sessions.';
    const check = await confirmAction({
      severity: 'critical',
      title: `Enforce Deleted Rule: ${targetEmail}`,
      description:
        'Ensures this account is permanently blocked under the current rule: writes/updates tenantLicenses tombstone (status=deleted, syncEnabled=false), sets tenantEmails lock to deleted, reserves storeIdRegistry, suspends active members, deletes invites, and revokes all active sessions.',
      target: targetStoreId
        ? `${targetEmail} (${targetStoreId}${lockDocIdOverride ? `, lock: ${lockDocIdOverride}` : ''})`
        : targetEmail,
      action: 'SAAS_ENFORCE_DELETED_TENANT_RULE',
      entity: 'tenantLicense',
      beforeAfter: 'legacy/inconsistent → deleted tombstone + email lock + registry + revoked sessions',
      confirmLabel: 'Enforce Deleted Rule',
    });
    if (!check.confirmed) return;

    setEnforcingCompliance(true);
    setErrorMsg('');
    setComplianceNotice(null);
    try {
      const res = await enforceDeletedTenantCompliance({
        ownerEmail: targetEmail,
        storeId: targetStoreId || undefined,
        lockDocId: lockDocIdOverride || undefined,
        adminEmail: adminEmail ?? undefined,
        reason: reasonText,
      });
      const summary = `Enforced deleted rule for ${res.ownerEmail} (${res.storeId}): tombstone=${res.tombstoneCreated ? 'created' : 'updated'}, locks synced=${res.locksSynced}, registry=${res.registrySecured ? 'secured' : 'exists'}, members suspended=${res.membersSuspended}, invites deleted=${res.invitesDeleted}, sessions revoked=${res.sessionsRevoked}.`;
      if (res.lockWarnings.length > 0) {
        const warnText = `${summary} Warning: ${res.lockWarnings.join(' | ')}`;
        setErrorMsg(warnText);
        setComplianceNotice({ type: 'warning', text: warnText });
      } else {
        setFeedback(summary);
        setComplianceNotice({ type: 'success', text: summary });
      }
      if (!emailOverride) {
        setComplianceEmail('');
        setComplianceStoreId('');
        setComplianceReason('');
      }
      const rows = await fetchAllTenantEmailLocksFromServer().catch(() => null);
      if (rows) {
        setEmailLocks(rows);
        setLocksScanned(true);
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Failed to enforce deleted-tenant rule.';
      setErrorMsg(msg);
      setComplianceNotice({ type: 'error', text: msg });
    } finally {
      setEnforcingCompliance(false);
    }
  };

  const openCreateModal = () => {
    setEditing(null);
    setApprovingRequest(null);
    setStoreId(generateStoreId());
    setCopiedStoreId(false);
    setOwnerEmail('');
    setStoreName('');
    setContactPhone('');
    setPlan('starter');
    setStatus('active');
    setMonthlyFee(String(activePlans.starter.monthlyFeeMmk));
    setMaxProducts(String(activePlans.starter.maxProducts));
    setMaxUsers(String(activePlans.starter.maxUsers));
    setExpiryDate(msToDateInput(Date.now() + (activePlans.starter.durationDays ?? 30) * 86400000));
    setSyncEnabled(false);
    setNote('');
    setErrorMsg('');
    setFormOpen(true);
  };

  const openApproveRequestModal = (req: SignupRequest, presetPlan: SubscriptionPlan = 'trial') => {
    const existing = existingLicenseByEmail.get(req.ownerEmail.trim().toLowerCase());
    if (existing) {
      setErrorMsg(
        `Duplicate tenant blocked: ${req.ownerEmail} already belongs to "${existing.storeName}" (${existing.storeId}).`,
      );
      return;
    }
    setEditing(null);
    setApprovingRequest(req);
    setStoreId(generateStoreId());
    setCopiedStoreId(false);
    setOwnerEmail(req.ownerEmail);
    setStoreName(req.storeName);
    setContactPhone(req.contactPhone ?? '');
    setPlan(presetPlan);
    setStatus(presetPlan === 'trial' ? 'trial' : 'active');
    setMonthlyFee(String(activePlans[presetPlan].monthlyFeeMmk));
    setMaxProducts(String(activePlans[presetPlan].maxProducts));
    setMaxUsers(String(activePlans[presetPlan].maxUsers));
    const days = activePlans[presetPlan].durationDays ?? (presetPlan === 'trial' ? 14 : 30);
    setExpiryDate(msToDateInput(Date.now() + days * 86400000));
    setSyncEnabled(false);
    setNote('');
    setErrorMsg('');
    setFormOpen(true);
  };

  const handleRefreshRequests = async () => {
    if (!onRefreshRequests) return;
    setRefreshingRequests(true);
    setErrorMsg('');
    try {
      await onRefreshRequests();
      setFeedback('Sign-up requests refreshed from server.');
    } catch {
      setErrorMsg('Could not refresh sign-up requests.');
    } finally {
      setRefreshingRequests(false);
    }
  };

  const handleRejectRequest = async (req: SignupRequest) => {
    const check = await confirmAction({
      severity: 'warning',
      title: `Reject Sign-Up Request: ${req.storeName}`,
      description: 'Marks this registration request as rejected. You can still delete it or approve it later.',
      target: `${req.storeName} (${req.ownerEmail})`,
      action: 'SAAS_REJECT_SIGNUP',
      entity: 'signupRequest',
      beforeAfter: `status=${req.status} → rejected`,
      confirmLabel: 'Reject Request',
    });
    if (!check.confirmed) return;
    try {
      await updateSignupRequestStatus({
        requestId: req.id,
        status: 'rejected',
        note: check.comment,
      });
      setFeedback(`Rejected sign-up request for ${req.storeName}.`);
    } catch {
      setErrorMsg('Could not update request status.');
    }
  };

  const handleDeleteRequest = async (req: SignupRequest) => {
    const check = await confirmAction({
      severity: 'warning',
      title: `Delete Sign-Up Request: ${req.storeName}`,
      description:
        'Permanently removes this sign-up request from the queue. This action cannot be undone.',
      target: `${req.storeName} (${req.ownerEmail})`,
      action: 'SAAS_DELETE_SIGNUP',
      entity: 'signupRequest',
      beforeAfter: `status=${req.status}${req.contactPhone ? `, phone=${req.contactPhone}` : ''} → DELETED`,
      confirmLabel: 'Delete Request',
      commentPlaceholder: 'e.g. Duplicate or spam registration request',
    });
    if (!check.confirmed) return;
    try {
      await deleteSignupRequest(req.id);
      setFeedback(`Removed sign-up request for ${req.storeName}.`);
    } catch {
      setErrorMsg('Could not remove sign-up request.');
    }
  };

  const openEditModal = (lic: TenantLicense) => {
    setEditing(lic);
    setStoreId(lic.storeId);
    setOwnerEmail(lic.ownerEmail);
    setStoreName(lic.storeName);
    setContactPhone(lic.contactPhone ?? '');
    setPlan(lic.plan);
    setStatus(lic.status);
    setMonthlyFee(String(lic.monthlyFee));
    setMaxProducts(String(lic.maxProducts));
    setMaxUsers(String(lic.maxUsers));
    setExpiryDate(msToDateInput(lic.expiresAtMs));
    setSyncEnabled(lic.syncEnabled === true);
    setNote(lic.note ?? '');
    setErrorMsg('');
    setFormOpen(true);
  };

  const openRenewModal = (lic: TenantLicense) => {
    const nextPlan: SubscriptionPlan = lic.plan === 'trial' ? 'starter' : lic.plan;
    setRenewTarget(lic);
    setRenewPlan(nextPlan);
    setRenewMonths(1);
    setRenewAmount(String(activePlans[nextPlan].monthlyFeeMmk));
    setRenewMethod('kbzpay');
    setRenewRef('');
    setRenewNote('');
    setErrorMsg('');
  };

  const handlePlanChange = (next: SubscriptionPlan) => {
    setPlan(next);
    setMonthlyFee(String(activePlans[next].monthlyFeeMmk));
    setMaxProducts(String(activePlans[next].maxProducts));
    setMaxUsers(String(activePlans[next].maxUsers));
    if (!editing) {
      setStatus(next === 'trial' ? 'trial' : 'active');
      const days = activePlans[next].durationDays ?? (next === 'trial' ? 14 : 30);
      setExpiryDate(msToDateInput(Date.now() + days * 86400000));
    }
  };

  const handleSaveLicense = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!storeId.trim() || !ownerEmail.trim() || !storeName.trim()) return;
    const normalizedEmail = ownerEmail.trim().toLowerCase();
    if (conflictingTenant) {
      setErrorMsg(
        `Duplicate tenant blocked: ${normalizedEmail} is already registered under "${conflictingTenant.storeName}" (${conflictingTenant.storeId}). One email cannot have two tenants.`,
      );
      return;
    }
    const expMs = new Date(`${expiryDate}T23:59:59`).getTime();
    const safeExpMs = Number.isFinite(expMs) ? expMs : Date.now() + 30 * 86400000;

    if (editing) {
      const beforeSummary = `plan=${editing.plan}, status=${editing.status}, sync=${editing.syncEnabled === true ? 'on' : 'off'}, fee=${editing.monthlyFee}, maxSKU=${editing.maxProducts}, exp=${formatDateShort(editing.expiresAtMs)}`;
      const afterSummary = `plan=${plan}, status=${status}, sync=${syncEnabled ? 'on' : 'off'}, fee=${Number(monthlyFee) || 0}, maxSKU=${Number(maxProducts) || 200}, exp=${formatDateShort(safeExpMs)}`;
      const check = await confirmAction({
        severity: 'critical',
        title: `Update Tenant License: ${editing.storeName}`,
        description: 'Modifying subscription plan, limits, cloud sync permission, status, or expiry date immediately affects live tenant access and billing.',
        target: `${editing.storeName} (${editing.storeId})`,
        action: 'SAAS_UPDATE_LICENSE',
        entity: 'tenantLicense',
        beforeAfter: `${beforeSummary} → ${afterSummary}`,
        confirmLabel: 'Confirm License Update',
      });
      if (!check.confirmed) return;
      setNote((prev) => (prev.trim() ? prev : check.comment));
    }

    setSaving(true);
    setErrorMsg('');
    try {
      await saveTenantLicense({
        isEdit: Boolean(editing),
        previousOwnerEmail: editing?.ownerEmail,
        allowReRegistration: Boolean(deletedPreviousTenant),
        storeId,
        ownerEmail: normalizedEmail,
        storeName,
        plan,
        status,
        monthlyFee: Number(monthlyFee) || 0,
        maxProducts: Number(maxProducts) || 200,
        maxUsers: Number(maxUsers) || 3,
        expiresAtMs: safeExpMs,
        syncEnabled,
        contactPhone,
        note,
      });
      if (approvingRequest) {
        await updateSignupRequestStatus({
          requestId: approvingRequest.id,
          status: 'approved',
          assignedPlan: plan,
          assignedStoreId: storeId.trim(),
          note: note.trim() || `Assigned ${activePlans[plan].label}`,
        });
      }
      setFormOpen(false);
      const wasApproving = Boolean(approvingRequest);
      setApprovingRequest(null);
      setFeedback(
        editing
          ? `Updated license for ${storeName}.`
          : wasApproving
            ? `Approved ${storeName} on ${activePlans[plan].label} (${storeId.trim()}).`
            : deletedPreviousTenant
              ? `Created brand-new independent store (${storeId.trim()}) for previously deleted email.`
              : `Created tenant license for ${storeName}.`,
      );
    } catch (err) {
      if (
        err instanceof DuplicateTenantEmailError ||
        err instanceof DeletedTenantReRegistrationError ||
        err instanceof StoreIdAlreadyUsedError
      ) {
        setErrorMsg(err.message);
      } else {
        setErrorMsg('Failed to save tenant license. Verify Store ID format (alphanumeric/underscore/dash).');
      }
    } finally {
      setSaving(false);
    }
  };

  const handleRenewSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!renewTarget) return;
    const check = await confirmAction({
      severity: 'warning',
      title: `Confirm Rental Renewal: ${renewTarget.storeName}`,
      description: `Logs an immutable payment receipt of ${formatMoney(Number(renewAmount) || 0, 'MMK')} via ${renewMethod.toUpperCase()} and extends access by +${renewMonths} month(s).`,
      target: `${renewTarget.storeName} (${renewTarget.ownerEmail})`,
      action: 'SAAS_RENEW_LICENSE',
      entity: 'tenantLicense',
      beforeAfter: `plan=${renewTarget.plan} → ${renewPlan} (+${renewMonths} mo)`,
      confirmLabel: 'Record Payment & Renew',
      commentPlaceholder: renewNote || 'e.g. Verified KBZPay transfer ref and activated monthly plan',
    });
    if (!check.confirmed) return;

    setRenewing(true);
    setErrorMsg('');
    try {
      const nextExp = await renewTenantLicense({
        license: renewTarget,
        plan: renewPlan,
        planConfig: activePlans[renewPlan],
        monthsAdded: renewMonths,
        amount: Number(renewAmount) || 0,
        paymentMethod: renewMethod,
        paymentRef: renewRef,
        note: renewNote || check.comment,
      });
      setFeedback(
        `Renewed ${renewTarget.storeName} (+${renewMonths} mo) until ${formatDateShort(nextExp)}.`,
      );
      setRenewTarget(null);
    } catch {
      setErrorMsg('Could not record renewal payment.');
    } finally {
      setRenewing(false);
    }
  };

  const handleToggleSuspend = async (lic: TenantLicense) => {
    const next: SubscriptionStatus = lic.status === 'suspended' ? 'active' : 'suspended';
    const check = await confirmAction({
      severity: 'critical',
      title: next === 'suspended' ? `Suspend Store: ${lic.storeName}` : `Reactivate Store: ${lic.storeName}`,
      description:
        next === 'suspended'
          ? 'Suspending this tenant immediately locks their POS checkout, product creation, and staff access.'
          : 'Reactivating restores full operational access according to the tenant subscription plan.',
      target: `${lic.storeName} (${lic.ownerEmail})`,
      action: next === 'suspended' ? 'SAAS_SUSPEND_TENANT' : 'SAAS_ACTIVATE_TENANT',
      entity: 'tenantLicense',
      beforeAfter: `status=${lic.status} → ${next}`,
      requireKeyword: next === 'suspended' ? 'SUSPEND' : 'ACTIVATE',
      confirmLabel: next === 'suspended' ? 'Suspend Tenant' : 'Reactivate Tenant',
    });
    if (!check.confirmed) return;

    try {
      await setTenantStatus(lic.storeId, next);
      setFeedback(
        next === 'suspended'
          ? `Suspended ${lic.storeName}. Transactions locked immediately.`
          : `Reactivated ${lic.storeName}.`,
      );
    } catch {
      setErrorMsg('Could not update tenant status.');
    }
  };

  const handleToggleSyncEnabled = async (lic: TenantLicense) => {
    const next = !(lic.syncEnabled === true);
    const check = await confirmAction({
      severity: 'critical',
      title: next ? `Authorize Cloud Sync: ${lic.storeName}` : `Lock Cloud Sync: ${lic.storeName}`,
      description: next
        ? 'Authorizing allows this tenant store to synchronize operational data (sales, inventory, products, and settings) with Firebase Cloud.'
        : 'Locking immediately blocks cloud synchronization for this tenant. They will remain in local-only offline mode until re-authorized.',
      target: `${lic.storeName} (${lic.ownerEmail})`,
      action: next ? 'SAAS_ALLOW_SYNC' : 'SAAS_LOCK_SYNC',
      entity: 'tenantLicense',
      beforeAfter: `syncEnabled=${lic.syncEnabled === true} → ${next}`,
      requireKeyword: next ? 'ALLOW' : 'LOCK',
      confirmLabel: next ? 'Authorize Cloud Sync' : 'Lock Cloud Sync',
    });
    if (!check.confirmed) return;

    try {
      await setTenantSyncEnabled(lic.storeId, next);
      setFeedback(
        next
          ? `Cloud sync authorized for ${lic.storeName}.`
          : `Cloud sync locked for ${lic.storeName}. Store restricted to local-only mode.`,
      );
    } catch {
      setErrorMsg('Could not update tenant cloud sync permission.');
    }
  };

  const handleDeleteLicense = (lic: TenantLicense) => {
    setDeleteTargetLicense(lic);
    setDeleteConfirmInput('');
    setDeleteReasonInput('');
    setDeleteBackupCompleted(false);
    setDeleteBackupBusy(false);
    setDeletingTenant(false);
    setErrorMsg('');
  };

  const handleRunDeleteGuardBackup = async (mode: 'single' | 'all') => {
    if (!deleteTargetLicense) return;
    setDeleteBackupBusy(true);
    setErrorMsg('');
    try {
      if (mode === 'all') {
        const snapshot = await exportAllTenantsBackup({
          licenses,
          payments,
          exportedBy: adminEmail || 'platform-admin',
          onProgress: setBackupProgress,
        });
        downloadJsonBackup(buildAllTenantsBackupFilename(), snapshot);
      } else {
        const snapshot = await exportSingleTenantBackup(deleteTargetLicense.storeId, {
          storeName: deleteTargetLicense.storeName,
          ownerEmail: deleteTargetLicense.ownerEmail,
          plan: deleteTargetLicense.plan,
          status: deleteTargetLicense.status,
          isPlatformAdmin: true,
        });
        downloadJsonBackup(buildTenantBackupFilename(deleteTargetLicense.storeName), snapshot);
      }
      setDeleteBackupCompleted(true);
    } catch {
      setErrorMsg('Backup failed. Store deletion stays blocked until backup succeeds.');
    } finally {
      setDeleteBackupBusy(false);
      setBackupProgress(null);
    }
  };

  const handleConfirmDeleteTenant = async () => {
    const lic = deleteTargetLicense;
    if (!lic) return;
    const isUnexpired = lic.expiresAtMs > Date.now();
    const typed = deleteConfirmInput.trim();
    const matchesTarget = typed === lic.ownerEmail.trim() || typed === lic.storeId.trim();
    const reasonClean = deleteReasonInput.trim();
    if (isUnexpired && !deleteBackupCompleted) {
      setErrorMsg('Download a store backup or full tenants backup before deleting an unexpired store.');
      return;
    }
    if (!matchesTarget || reasonClean.length < 5) {
      setErrorMsg('Type the exact owner email or store ID and provide a reason (min 5 characters).');
      return;
    }
    setDeletingTenant(true);
    setErrorMsg('');
    try {
      const res = await deleteTenantLicense(lic.storeId, lic.ownerEmail, {
        adminEmail,
        reason: reasonClean,
      });
      setFeedback(
        `Deleted license for ${lic.storeName}; owner email released and Store ID permanently retired. ${res.membersSuspended} member(s) suspended, ${res.invitesDeleted} invite(s) deleted, ${res.sessionsRevoked} session(s) revoked. Business data retained; audit log recorded.`,
      );
      setDeleteTargetLicense(null);
      setDeleteConfirmInput('');
      setDeleteReasonInput('');
      setDeleteBackupCompleted(false);
    } catch {
      setErrorMsg('Could not delete and revoke tenant store.');
    } finally {
      setDeletingTenant(false);
    }
  };

  const handleCopySignupLink = async () => {
    try {
      await navigator.clipboard.writeText(window.location.origin);
      setCopiedLink(true);
      setTimeout(() => setCopiedLink(false), 1800);
    } catch {
      setFeedback(`Share URL: ${window.location.origin}`);
    }
  };

  const handleBackupAllTenants = async () => {
    if (licenses.length === 0) {
      setErrorMsg('No tenant stores found to back up.');
      return;
    }
    const check = await confirmAction({
      severity: 'warning',
      title: `Backup All Tenants (${licenses.length}+ Stores)`,
      description: 'Downloads a complete master JSON backup directly from Firestore (no record limits) containing all tenant licenses, rental payments, sign-up requests, email locks, staff invites, owner audit logs, and every tenant store’s profile + all 15 ERP collections (credential hashes excluded).',
      target: `All Tenant Stores & Platform Records`,
      action: 'SAAS_BACKUP_ALL_TENANTS',
      entity: 'platformBackup',
      beforeAfter: `tenants=${licenses.length}, payments=${payments.length}`,
      confirmLabel: 'Start Complete Backup',
      commentPlaceholder: 'e.g. Full weekly platform-wide backup snapshot',
    });
    if (!check.confirmed) return;

    setBackingUpAll(true);
    setErrorMsg('');
    setFeedback('');
    setBackupProgress({ current: 0, total: licenses.length + 2, label: 'Starting complete platform backup...', percent: 2 });
    try {
      const snapshot = await exportAllTenantsBackup({
        licenses,
        payments,
        exportedBy: adminEmail || 'platform-admin',
        onProgress: setBackupProgress,
      });
      downloadJsonBackup(buildAllTenantsBackupFilename(), snapshot);
      const s = snapshot.summary;
      setLastBackupSummary({
        at: new Date().toLocaleTimeString(),
        label: `${s.tenantCount} tenants · ${s.totalRecords.toLocaleString()} records · ${s.totalPayments} payments · ${s.totalSignupRequests ?? 0} sign-ups · ${s.totalTenantEmails ?? 0} locks · ${s.totalStoreInvites ?? 0} invites · ${s.totalChangeLogs} logs`,
        warnings: s.warningsCount,
      });
      setFeedback(
        s.warningsCount > 0
          ? `Complete master backup downloaded (${s.tenantCount} tenants, ${s.totalRecords.toLocaleString()} records) with ${s.warningsCount} warning(s) noted inside file.`
          : `Complete master backup downloaded: ${s.tenantCount} tenants, ${s.totalRecords.toLocaleString()} ERP records, ${s.totalPayments} payments, ${s.totalSignupRequests ?? 0} sign-ups, ${s.totalTenantEmails ?? 0} email locks, ${s.totalStoreInvites ?? 0} invites, and ${s.totalChangeLogs} audit logs.`,
      );
    } catch {
      setErrorMsg('Platform-wide backup failed. Please verify connection and try again.');
    } finally {
      setBackingUpAll(false);
      setBackupProgress(null);
    }
  };

  const handleInspectMasterFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setErrorMsg('');
    try {
      const parsed = JSON.parse(await file.text()) as unknown;
      if (!isAllTenantsBackup(parsed)) {
        setErrorMsg('Selected file is not a valid ALL_TENANTS platform master backup (.json).');
        setInspectedMaster(null);
        return;
      }
      setInspectedMaster(parsed);
      setInspectFilter('');
      setFeedback(
        `Loaded master backup (${parsed.summary?.tenantCount ?? parsed.tenants.length} tenants). You can extract any individual store backup below.`,
      );
    } catch {
      setErrorMsg('Could not parse backup JSON file.');
      setInspectedMaster(null);
    } finally {
      e.target.value = '';
    }
  };

  const handleBackupSingleTenant = async (lic: TenantLicense) => {
    setBackingUpStoreId(lic.storeId);
    setErrorMsg('');
    setFeedback('');
    try {
      const snapshot = await exportSingleTenantBackup(lic.storeId, {
        storeName: lic.storeName,
        ownerEmail: lic.ownerEmail,
        plan: lic.plan,
        status: lic.status,
        isPlatformAdmin: true,
      });
      downloadJsonBackup(buildTenantBackupFilename(lic.storeName), snapshot);
      setFeedback(
        `Downloaded complete backup for ${lic.storeName} (${snapshot.totalRecords.toLocaleString()} records across all 15 collections${
          snapshot.payments?.length ? `, ${snapshot.payments.length} payment(s)` : ''
        }${snapshot.storeInvites?.length ? `, ${snapshot.storeInvites.length} invite(s)` : ''}).`,
      );
    } catch {
      setErrorMsg(`Could not back up ${lic.storeName}.`);
    } finally {
      setBackingUpStoreId(null);
    }
  };

  const handlePurgeTrialData = async (lic: TenantLicense) => {
    if (lic.plan !== 'trial' && lic.status !== 'trial') {
      setErrorMsg('Cloud data purge is only allowed for Trial tenant stores.');
      return;
    }
    const check = await confirmAction({
      severity: 'critical',
      title: `Delete Trial Cloud Data: ${lic.storeName}`,
      description:
        'Permanently deletes all cloud database records for this trial store across all 15 collections (products, sales, purchases, FIFO lots, customers, suppliers, inventory movements, audit logs, expenses, shifts, staff) and resets the store. Their trial license stays intact unless removed separately. Click the Backup (Download) button first if you want a saved copy.',
      target: `${lic.storeName} (${lic.ownerEmail})`,
      action: 'SAAS_PURGE_TRIAL_DATA',
      entity: 'tenantStoreData',
      storeId: lic.storeId,
      beforeAfter: `plan=${lic.plan}, status=${lic.status} → CLOUD DATA CLEARED`,
      requireKeyword: 'DELETE',
      confirmLabel: 'Delete Trial Cloud Data',
      commentPlaceholder: 'e.g. Cleaning up expired trial test data after backup',
    });
    if (!check.confirmed) return;

    setPurgingStoreId(lic.storeId);
    setErrorMsg('');
    setFeedback('');
    setPurgeProgress({ current: 0, total: 17, label: `Preparing cleanup for ${lic.storeName}...`, percent: 2 });
    try {
      const result = await purgeTenantStoreData(lic.storeId, setPurgeProgress);
      if (result.errors.length > 0) {
        setErrorMsg(
          `Cleared ${result.deletedDocs.toLocaleString()} record(s) for ${lic.storeName}, with ${result.errors.length} issue(s): ${result.errors[0]}`,
        );
      } else if (result.deletedDocs === 0) {
        setFeedback(`No cloud records found for ${lic.storeName}. Store database is already empty.`);
      } else {
        setFeedback(
          `Deleted ${result.deletedDocs.toLocaleString()} cloud record(s) across ${result.collectionsCleared} collection(s)${result.storeDocDeleted ? ' and removed the root store document' : ''} for ${lic.storeName}.`,
        );
      }
    } catch {
      setErrorMsg(`Could not delete cloud data for ${lic.storeName}. Please verify permissions and retry.`);
    } finally {
      setPurgingStoreId(null);
      setPurgeProgress(null);
    }
  };

  const handleSaveBulkPolicy = async () => {
    if (!adminEmail) return;
    setSavingBulkPolicy(true);
    setErrorMsg('');
    try {
      const next: BulkBillingPolicy = {
        ...bulkPolicy,
        autoEnabled: bulkPolicy.mode === 'auto',
        autoRunDay: 1,
        defaultManualPeriod: isValidBillingPeriod(selectedPeriod) ? selectedPeriod : null,
      };
      await saveBulkBillingPolicy(next, adminEmail);
      setBulkPolicy(next);
      setFeedback(
        next.mode === 'auto'
          ? `Saved Auto Bulk Billing: runs on the 1st of every month for the previous period automatically.`
          : `Saved Manual Bulk Billing mode (default period ${selectedPeriod}).`,
      );
    } catch {
      setErrorMsg('Could not save bulk billing schedule. Ensure Firestore rules are deployed.');
    } finally {
      setSavingBulkPolicy(false);
    }
  };

  const handlePrepareBulkPreview = async (periodToRun: string = selectedPeriod) => {
    const safePeriod = isValidBillingPeriod(periodToRun) ? periodToRun : prevMonthKey;
    setPreparingBulk(true);
    setErrorMsg('');
    try {
      const snaps = await handleSyncLiveVolume(safePeriod, true);
      const plan = planBulkBillingRun({
        records: tenantBillingRecords,
        versions: pricingVersions,
        volumeByStoreId: snaps,
        settlements: commissionSettlements,
        periodKey: safePeriod,
        skipZeroCommission: bulkPolicy.skipZeroCommission,
        skipAlreadyIssued: bulkPolicy.skipAlreadyIssued,
      });
      setBulkPreviewPlan(plan);
      setBulkPreviewOpen(true);
    } catch {
      setErrorMsg(`Could not prepare bulk billing preview for ${safePeriod}.`);
    } finally {
      setPreparingBulk(false);
    }
  };

  const handleExecuteBulkBilling = async () => {
    if (!bulkPreviewPlan || bulkPreviewPlan.toIssue.length === 0) return;
    const plan = bulkPreviewPlan;
    const check = await confirmAction({
      severity: 'warning',
      title: `Confirm Bulk Billing: ${formatBillingPeriodLabel(plan.periodKey)} (${plan.periodKey})`,
      description: `Issues and sends ${plan.toIssue.length} monthly commission invoice(s) totaling ${formatMoney(plan.totalCommissionMmk, 'MMK')} exclusively for ${plan.periodKey}. Already-paid invoices remain untouched.`,
      target: `${plan.periodKey} (${plan.toIssue.length} tenants)`,
      action: 'SAAS_BULK_INVOICE_COMMISSION',
      entity: 'commissionSettlement',
      beforeAfter: `period=${plan.periodKey}, total=${plan.totalCommissionMmk}`,
      confirmLabel: 'Issue & Send Bulk Invoices',
      commentPlaceholder: `e.g. Monthly bulk billing for ${plan.periodKey}`,
    });
    if (!check.confirmed) return;

    setRunningBulk(true);
    setErrorMsg('');
    try {
      const existingIds = new Set(commissionSettlements.map((s) => s.settlementId));
      const exec = await persistBulkCommissionSettlements({
        items: plan.toIssue,
        existingSettlementIds: existingIds,
        actor: adminEmail || 'Platform Owner',
      });
      const summaryText = `Manual run ${plan.periodKey}: issued ${exec.succeeded.length}/${plan.toIssue.length} invoice(s), ${exec.failed.length} failed (${formatMoney(plan.totalCommissionMmk, 'MMK')}).`;
      const updatedPolicy: BulkBillingPolicy = {
        ...bulkPolicy,
        defaultManualPeriod: plan.periodKey,
        lastRunAtMs: Date.now(),
        lastRunMode: 'manual',
        lastRunPeriod: plan.periodKey,
        lastRunSummary: summaryText,
      };
      await saveBulkBillingPolicy(updatedPolicy, adminEmail || 'Platform Owner');
      setBulkPolicy(updatedPolicy);
      setBulkPreviewOpen(false);
      setBulkPreviewPlan(null);
      if (exec.failed.length > 0) {
        setErrorMsg(`${summaryText} Failed: ${exec.failed.map((f) => f.businessName).join(', ')}`);
      } else {
        setFeedback(summaryText);
      }
    } catch {
      setErrorMsg(`Bulk billing failed for ${plan.periodKey}. Please retry.`);
    } finally {
      setRunningBulk(false);
    }
  };

  const handleIssueOrSettleCommission = async (markPaid: boolean) => {
    if (!billingSummaryDetail) return;
    const summary = billingSummaryDetail;
    const { settlement, journalEntry } = buildMonthlyCommissionSettlement({
      summary,
      markPaid,
      paymentRef: markPaid ? settlementPayRef.trim() || `STL-${summary.period_key}` : undefined,
    });
    const existing = commissionSettlements.find((s) => s.settlementId === settlement.settlementId);
    if (existing && existing.status === 'paid') {
      setErrorMsg(`Settlement ${settlement.settlementId} is already paid and locked immutable.`);
      return;
    }

    const check = await confirmAction({
      severity: markPaid ? 'critical' : 'warning',
      title: markPaid
        ? `Mark Commission Settled (Paid): ${summary.business_name} (${summary.period_key})`
        : `Issue Monthly Commission Invoice: ${summary.business_name} (${summary.period_key})`,
      description: markPaid
        ? `Records ${formatMoney(settlement.totalCommissionMmk, 'MMK')} for ${formatBillingPeriodLabel(summary.period_key)} as PAID and locks settlement ${settlement.invoiceNo ?? settlement.settlementId} permanently.`
        : `Creates/updates monthly commission invoice ${settlement.invoiceNo ?? settlement.settlementId} exclusively for ${formatBillingPeriodLabel(summary.period_key)} (${formatMoney(settlement.totalCommissionMmk, 'MMK')}).`,
      target: `${summary.business_name} (${summary.period_key})`,
      action: markPaid ? 'SAAS_SETTLE_COMMISSION' : 'SAAS_INVOICE_COMMISSION',
      entity: 'commissionSettlement',
      beforeAfter: `period=${summary.period_key}, outstanding=${summary.commission_outstanding_mmk} → ${settlement.outstandingAmountMmk}`,
      confirmLabel: markPaid ? 'Confirm Settlement Paid' : 'Issue Invoice',
      commentPlaceholder: markPaid ? settlementPayRef || 'e.g. Verified KBZPay settlement transfer' : `e.g. Monthly commission billing (${summary.period_key})`,
    });
    if (!check.confirmed) return;

    setSettlingTenant(true);
    setErrorMsg('');
    try {
      const targetLicense = licenses.find((l) => l.storeId === summary.tenant_id);
      const licensePatch = computeLicenseCommissionTotals({
        license: targetLicense,
        existingSettlements: commissionSettlements,
        nextSettlement: settlement,
        summary,
      });
      await persistCommissionSettlement({
        settlement,
        isNew: !existing,
        journalEntry,
        actor: adminEmail || 'Platform Owner',
        licensePatch,
      });
      setFeedback(
        markPaid
          ? `Settled ${summary.period_key} commission for ${summary.business_name} (${formatMoney(settlement.totalCommissionMmk, 'MMK')}).`
          : `Issued commission invoice ${settlement.invoiceNo} exclusively for ${formatBillingPeriodLabel(summary.period_key)} (${summary.business_name}).`,
      );
      setSettlementPayRef('');
    } catch {
      setErrorMsg('Could not save commission settlement. Ensure Firestore rules are deployed.');
    } finally {
      setSettlingTenant(false);
    }
  };

  return (
    <div className="space-y-5">
      {/* KPI Row: Platform Revenue Visibility (Subscription MRR + Transaction Commission) */}
      <div className="grid grid-cols-2 lg:grid-cols-6 gap-3">
        <div className="bg-white border border-slate-200 rounded-xl p-4">
          <div className="text-xs text-slate-500">Total Rented Stores</div>
          <div className="text-2xl font-semibold text-slate-900 font-mono tabular-nums mt-1">
            {metrics.total}
          </div>
          <div className="text-[11px] text-slate-400 mt-0.5 font-mono">
            {metrics.activePaid} paid · {metrics.trial} trial · {metrics.syncAllowed} sync
          </div>
        </div>
        <div className="bg-white border border-slate-200 rounded-xl p-4">
          <div className="text-xs text-slate-500">Subscription MRR</div>
          <div className="text-xl font-semibold text-teal-700 font-mono tabular-nums mt-1">
            {formatMoney(revenueDashboard.subscription_mrr_mmk, 'MMK')}
          </div>
          <div className="text-[11px] text-slate-400 mt-0.5 font-mono">
            {metrics.expiringSoon + metrics.blocked} expiring / blocked
          </div>
        </div>
        <div className="bg-white border border-slate-200 rounded-xl p-4">
          <div className="text-xs text-slate-500">Commission Earned ({revenueDashboard.period_key})</div>
          <div className="text-xl font-semibold text-sky-700 font-mono tabular-nums mt-1">
            {formatMoney(revenueDashboard.commission_earned_month_mmk, 'MMK')}
          </div>
          <div className="text-[11px] text-slate-400 mt-0.5 font-mono">
            Vol: {formatMoney(revenueDashboard.total_sales_volume_mmk, 'MMK')}
          </div>
        </div>
        <div className="bg-white border border-slate-200 rounded-xl p-4">
          <div className="text-xs text-slate-500">Unsettled / Pending Comm.</div>
          <div className="text-xl font-semibold text-amber-700 font-mono tabular-nums mt-1">
            {formatMoney(revenueDashboard.commission_unsettled_mmk, 'MMK')}
          </div>
          <div className="text-[11px] text-slate-400 mt-0.5 font-mono">
            Paid: {formatMoney(revenueDashboard.commission_paid_mmk, 'MMK')}
          </div>
        </div>
        <div className="bg-white border border-slate-200 rounded-xl p-4">
          <div className="text-xs text-slate-500">Total Revenue (MRR + Comm)</div>
          <div className="text-xl font-semibold text-slate-900 font-mono tabular-nums mt-1">
            {formatMoney(revenueDashboard.total_revenue_mmk, 'MMK')}
          </div>
          <div className="text-[11px] text-emerald-700 mt-0.5 font-mono">
            Arrears: {formatMoney(revenueDashboard.combined_outstanding_mmk, 'MMK')}
          </div>
        </div>
        <div className="bg-white border border-slate-200 rounded-xl p-4 flex flex-col justify-between">
          <div>
            <div className="text-xs text-slate-500">Live Sales Volume</div>
            <div className="text-[11px] text-slate-400 font-mono mt-1">
              {lastVolumeSyncAt ? `Synced ${lastVolumeSyncAt}` : 'Ready to sync'}
            </div>
          </div>
          <button
            type="button"
            disabled={syncingVolume}
            onClick={() => void handleSyncLiveVolume(selectedPeriod, false)}
            className="mt-2 inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 text-[11px] font-semibold text-teal-800 bg-teal-50 border border-teal-200 hover:bg-teal-100 disabled:opacity-50 rounded-lg cursor-pointer"
          >
            <RefreshCw className={`w-3 h-3 ${syncingVolume ? 'animate-spin' : ''}`} />
            <span>{syncingVolume ? 'Syncing...' : 'Sync Live Volume'}</span>
          </button>
        </div>
      </div>

      {/* Custom Billing Period & Auto/Manual Bulk Billing Controls */}
      <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-3 text-xs">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1.5 font-semibold text-slate-900">
              <Calendar className="w-4 h-4 text-teal-700" />
              Billing Period:
            </span>
            <input
              type="month"
              value={selectedPeriod}
              onChange={(e) => {
                if (isValidBillingPeriod(e.target.value)) setSelectedPeriod(e.target.value);
              }}
              aria-label="Select billing period"
              className="px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded-lg font-mono text-slate-900"
            />
            <button
              type="button"
              onClick={() => setSelectedPeriod(prevMonthKey)}
              className={`px-2.5 py-1.5 rounded-lg border font-medium cursor-pointer ${
                selectedPeriod === prevMonthKey
                  ? 'bg-teal-700 text-white border-teal-700'
                  : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100'
              }`}
            >
              Prev ({prevMonthKey})
            </button>
            <button
              type="button"
              onClick={() => setSelectedPeriod(currentMonthKey)}
              className={`px-2.5 py-1.5 rounded-lg border font-medium cursor-pointer ${
                selectedPeriod === currentMonthKey
                  ? 'bg-teal-700 text-white border-teal-700'
                  : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100'
              }`}
            >
              Current ({currentMonthKey})
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1.5 text-slate-600 font-medium">
              <Layers className="w-3.5 h-3.5 text-slate-500" />
              Bulk Mode:
            </span>
            <select
              value={bulkPolicy.mode}
              onChange={(e) => {
                const nextMode = e.target.value as BulkBillingMode;
                setBulkPolicy((prev) => ({
                  ...prev,
                  mode: nextMode,
                  autoEnabled: nextMode === 'auto',
                }));
              }}
              aria-label="Bulk billing mode"
              className="px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded-lg font-medium text-slate-800"
            >
              <option value="manual">Manual Trigger</option>
              <option value="auto">Auto (1st of Month → Prev Month)</option>
            </select>
            <button
              type="button"
              disabled={savingBulkPolicy}
              onClick={() => void handleSaveBulkPolicy()}
              className="px-3 py-1.5 font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 border border-slate-200 disabled:opacity-50 rounded-lg cursor-pointer"
            >
              {savingBulkPolicy ? 'Saving...' : 'Save Schedule'}
            </button>
            <button
              type="button"
              disabled={preparingBulk || runningBulk || licenses.length === 0}
              onClick={() => void handlePrepareBulkPreview(selectedPeriod)}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 font-semibold text-white bg-teal-700 hover:bg-teal-800 disabled:opacity-50 rounded-lg cursor-pointer"
            >
              <Receipt className="w-3.5 h-3.5" />
              <span>{preparingBulk ? 'Preparing...' : `Run Bulk Billing (${selectedPeriod})`}</span>
            </button>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-100 text-[11px] text-slate-600">
          <div className="flex flex-wrap items-center gap-4">
            <label className="inline-flex items-center gap-1.5 cursor-pointer">
              <input
                type="checkbox"
                checked={bulkPolicy.skipZeroCommission}
                onChange={(e) => setBulkPolicy((p) => ({ ...p, skipZeroCommission: e.target.checked }))}
                className="accent-teal-700"
              />
              <span>Skip 0 Ks tenants</span>
            </label>
            <label className="inline-flex items-center gap-1.5 cursor-pointer">
              <input
                type="checkbox"
                checked={bulkPolicy.skipAlreadyIssued}
                onChange={(e) => setBulkPolicy((p) => ({ ...p, skipAlreadyIssued: e.target.checked }))}
                className="accent-teal-700"
              />
              <span>Skip already-invoiced</span>
            </label>
          </div>
          <div className="font-mono text-[10px] text-slate-500">
            {bulkPolicy.mode === 'auto' && bulkPolicy.autoEnabled
              ? `Auto ON · Day 1 targets ${prevMonthKey}${bulkPolicy.lastAutoRunPeriod ? ` (last auto: ${bulkPolicy.lastAutoRunPeriod})` : ''}`
              : 'Manual mode · Invoices generate strictly for selected month'}
            {bulkPolicy.lastRunSummary ? ` · ${bulkPolicy.lastRunSummary}` : ''}
          </div>
        </div>
      </div>

      {feedback && (
        <div className="p-3 bg-emerald-50 border border-emerald-200 text-emerald-800 rounded-lg text-xs flex items-center justify-between">
          <span>{feedback}</span>
          <button onClick={() => setFeedback('')} className="cursor-pointer">
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}
      {errorMsg && (
        <div className="p-3 bg-red-50 border border-red-200 text-red-700 rounded-lg text-xs flex items-center justify-between">
          <span>{errorMsg}</span>
          <button onClick={() => setErrorMsg('')} className="cursor-pointer">
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Tabs */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200">
        <div className="flex gap-1 overflow-x-auto">
          {([
            { id: 'tenants', label: 'Tenant Stores' },
            { id: 'billing', label: 'Billing & Lifecycle' },
            { id: 'requests', label: 'Sign-Up Requests', badge: metrics.pendingRequests },
            { id: 'payments', label: 'Rental Payments' },
            { id: 'plans', label: 'Pricing Plans' },
            { id: 'session_policy', label: 'Session Policy', badge: activeUserSessions.length },
            { id: 'resilience', label: 'Resilience & Load Test' },
          ] as { id: 'tenants' | 'billing' | 'requests' | 'payments' | 'plans' | 'session_policy' | 'resilience'; label: string; badge?: number }[]).map((tItem) => (
            <button
              key={tItem.id}
              onClick={() => setTab(tItem.id)}
              className={`px-4 py-2.5 text-xs font-medium border-b-2 transition-colors whitespace-nowrap inline-flex items-center gap-1.5 cursor-pointer ${
                tab === tItem.id
                  ? 'border-teal-700 text-teal-800'
                  : 'border-transparent text-slate-500 hover:text-slate-900'
              }`}
            >
              <span>{tItem.label}</span>
              {tItem.badge && tItem.badge > 0 ? (
                <span className="px-1.5 py-0.5 text-[10px] font-mono font-semibold bg-amber-100 text-amber-800 border border-amber-200 rounded">
                  {tItem.badge}
                </span>
              ) : null}
            </button>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-2 pb-2">
          <button
            onClick={() => void handleBackupAllTenants()}
            disabled={backingUpAll}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 disabled:opacity-50 rounded-lg cursor-pointer"
          >
            <DatabaseBackup className="w-3.5 h-3.5" />
            <span>{backingUpAll ? 'Backing Up...' : 'Backup All Tenants'}</span>
          </button>
          <label className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 border border-slate-200 bg-white hover:bg-slate-50 rounded-lg cursor-pointer">
            <FileSearch className="w-3.5 h-3.5 text-slate-600" />
            <span>Extract from Backup</span>
            <input
              type="file"
              accept=".json,application/json"
              onChange={(e) => void handleInspectMasterFile(e)}
              className="hidden"
            />
          </label>
          <button
            onClick={() => void handleCopySignupLink()}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 border border-slate-200 bg-white hover:bg-slate-50 rounded-lg cursor-pointer"
          >
            {copiedLink ? <Check className="w-3.5 h-3.5 text-teal-700" /> : <Copy className="w-3.5 h-3.5" />}
            <span>{copiedLink ? 'Copied App Link' : 'Copy App Link'}</span>
          </button>
          <button
            onClick={openCreateModal}
            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-lg cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>Add Tenant</span>
          </button>
        </div>
      </div>

      {backupProgress && (
        <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-2 text-xs">
          <div className="flex items-center justify-between gap-2">
            <span className="font-medium text-slate-800">{backupProgress.label}</span>
            <span className="font-mono text-slate-500">{backupProgress.percent}%</span>
          </div>
          <div className="w-full h-2 bg-slate-100 rounded-full overflow-hidden">
            <div
              className="h-full bg-teal-700 transition-all duration-200"
              style={{ width: `${backupProgress.percent}%` }}
            />
          </div>
        </div>
      )}

      {purgeProgress && (
        <div className="bg-rose-50 border border-rose-200 rounded-xl p-4 space-y-2 text-xs">
          <div className="flex items-center justify-between gap-2">
            <span className="font-medium text-rose-900">{purgeProgress.label}</span>
            <span className="font-mono text-rose-700">{purgeProgress.percent}%</span>
          </div>
          <div className="w-full h-2 bg-rose-100 rounded-full overflow-hidden">
            <div
              className="h-full bg-rose-600 transition-all duration-200"
              style={{ width: `${purgeProgress.percent}%` }}
            />
          </div>
        </div>
      )}

      {lastBackupSummary && !backupProgress && (
        <div className="bg-slate-50 border border-slate-200 rounded-xl px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-600">
          <span>
            Last master backup at <span className="font-mono font-medium text-slate-900">{lastBackupSummary.at}</span> — {lastBackupSummary.label}
          </span>
          {lastBackupSummary.warnings > 0 && (
            <span className="text-amber-700 font-medium">{lastBackupSummary.warnings} warning(s)</span>
          )}
        </div>
      )}

      {inspectedMaster && (
        <div className="bg-white border border-slate-200 rounded-xl overflow-hidden text-xs">
          <div className="px-5 py-3 bg-slate-50 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="font-semibold text-slate-900">
                Master Backup Inspector (v{inspectedMaster.schemaVersion}) — {inspectedMaster.tenants.length} Tenant(s)
              </div>
              <div className="text-[11px] text-slate-500">
                Exported {inspectedMaster.exportedAt} by {inspectedMaster.exportedBy} ·{' '}
                {inspectedMaster.summary?.totalRecords?.toLocaleString() ?? 0} ERP records ·{' '}
                {inspectedMaster.platform?.tenantPayments?.length ?? 0} payments ·{' '}
                {inspectedMaster.platform?.signupRequests?.length ?? 0} sign-ups ·{' '}
                {inspectedMaster.platform?.tenantEmails?.length ?? 0} email locks ·{' '}
                {inspectedMaster.platform?.storeInvites?.length ?? 0} invites
              </div>
            </div>
            <div className="flex items-center gap-2">
              <input
                value={inspectFilter}
                onChange={(e) => setInspectFilter(e.target.value)}
                placeholder="Filter tenant..."
                className="px-2.5 py-1 bg-white border border-slate-200 rounded-lg text-xs"
              />
              <button
                type="button"
                onClick={() => setInspectedMaster(null)}
                className="p-1 text-slate-400 hover:text-slate-700 cursor-pointer"
                title="Close inspector"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>
          <div className="overflow-x-auto max-h-72 overflow-y-auto">
            <table className="w-full text-xs">
              <thead className="bg-slate-50 border-b border-slate-200 text-slate-500 sticky top-0">
                <tr>
                  <th className="text-left px-4 py-2 font-medium">Store</th>
                  <th className="text-left px-4 py-2 font-medium">Plan / Status</th>
                  <th className="text-right px-4 py-2 font-medium">Products</th>
                  <th className="text-right px-4 py-2 font-medium">Sales</th>
                  <th className="text-right px-4 py-2 font-medium">Total Records</th>
                  <th className="text-right px-4 py-2 font-medium">Extract</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {inspectedMaster.tenants
                  .filter((t) => {
                    const q = inspectFilter.trim().toLowerCase();
                    if (!q) return true;
                    return (
                      t.storeName.toLowerCase().includes(q) ||
                      (t.ownerEmail ?? '').toLowerCase().includes(q) ||
                      t.storeId.toLowerCase().includes(q)
                    );
                  })
                  .map((t) => (
                    <tr key={t.storeId} className="hover:bg-slate-50">
                      <td className="px-4 py-2">
                        <div className="font-medium text-slate-900">{t.storeName}</div>
                        <div className="text-[11px] font-mono text-slate-500">{t.ownerEmail || t.storeId}</div>
                      </td>
                      <td className="px-4 py-2 capitalize text-slate-600">
                        {t.plan || '-'} / {t.status || '-'}
                      </td>
                      <td className="px-4 py-2 text-right font-mono tabular-nums text-slate-700">
                        {t.counts?.products ?? t.data?.products?.length ?? 0}
                      </td>
                      <td className="px-4 py-2 text-right font-mono tabular-nums text-slate-700">
                        {t.counts?.sales ?? t.data?.sales?.length ?? 0}
                      </td>
                      <td className="px-4 py-2 text-right font-mono tabular-nums font-medium text-slate-900">
                        {(t.totalRecords ?? 0).toLocaleString()}
                      </td>
                      <td className="px-4 py-2 text-right">
                        <button
                          type="button"
                          onClick={() => {
                            downloadJsonBackup(buildTenantBackupFilename(t.storeName), t);
                            setFeedback(`Extracted standalone backup for ${t.storeName}.`);
                          }}
                          className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium text-teal-800 bg-teal-50 border border-teal-200 hover:bg-teal-100 rounded cursor-pointer"
                        >
                          <Download className="w-3 h-3" />
                          <span>Tenant JSON</span>
                        </button>
                      </td>
                    </tr>
                  ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {tab === 'tenants' && (
        <div className="space-y-4">
          {/* Top Tenants by Commission */}
          <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
            <div className="px-4 py-2.5 bg-slate-50/70 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2 text-xs">
              <div className="font-semibold text-slate-900">
                Top Tenants by Commission ({revenueDashboard.period_key})
              </div>
              <div className="text-[11px] text-slate-500 font-mono">
                Total Comm: {formatMoney(revenueDashboard.commission_earned_month_mmk, 'MMK')} · Unsettled:{' '}
                <span className="text-amber-700 font-semibold">
                  {formatMoney(revenueDashboard.commission_unsettled_mmk, 'MMK')}
                </span>
              </div>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-[11px]">
                <thead className="bg-slate-50 border-b border-slate-200 text-slate-500">
                  <tr>
                    <th className="text-left px-3 py-2 font-medium">#</th>
                    <th className="text-left px-3 py-2 font-medium">Business</th>
                    <th className="text-left px-3 py-2 font-medium">Rate</th>
                    <th className="text-right px-3 py-2 font-medium">Sales Volume</th>
                    <th className="text-right px-3 py-2 font-medium">Accrued</th>
                    <th className="text-right px-3 py-2 font-medium">Paid</th>
                    <th className="text-right px-3 py-2 font-medium">Outstanding</th>
                    <th className="text-right px-3 py-2 font-medium">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {revenueDashboard.top_tenants_by_commission.slice(0, 5).map((row, idx) => (
                    <tr key={row.tenant_id} className="hover:bg-slate-50">
                      <td className="px-3 py-2 font-mono text-slate-400">{idx + 1}</td>
                      <td className="px-3 py-2 font-medium text-slate-900">
                        {row.business_name}{' '}
                        <span className="text-[10px] capitalize text-slate-400">{row.tier}</span>
                      </td>
                      <td className="px-3 py-2 font-mono text-slate-600">
                        {row.commission_bps} bps + {row.flat_fee_mmk} Ks
                      </td>
                      <td className="px-3 py-2 text-right font-mono tabular-nums text-slate-700">
                        {formatMoney(row.monthly_sales_volume_mmk, 'MMK')} ({row.monthly_tx_count} tx)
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
                      <td className="px-3 py-2 text-right">
                        <button
                          type="button"
                          onClick={() => {
                            setModalPeriod(selectedPeriod);
                            setBillingSummaryTenantId(row.tenant_id);
                          }}
                          className="inline-flex items-center gap-1 px-2 py-1 text-[10px] font-semibold text-sky-800 bg-sky-50 border border-sky-200 hover:bg-sky-100 rounded cursor-pointer"
                        >
                          <Receipt className="w-3 h-3" />
                          <span>Billing</span>
                        </button>
                      </td>
                    </tr>
                  ))}
                  {revenueDashboard.top_tenants_by_commission.length === 0 && (
                    <tr>
                      <td colSpan={8} className="px-3 py-5 text-center text-slate-400">
                        No tenants registered yet.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>

          <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-3 text-xs">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="space-y-0.5">
                <div className="flex items-center gap-2 font-semibold text-slate-900">
                  <ShieldAlert className="w-4 h-4 text-rose-600" />
                  <span>Deleted-Tenant Rule Compliance</span>
                  {locksScanned && flaggedComplianceItems.length === 0 && (
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-medium bg-emerald-50 text-emerald-700 border border-emerald-200 rounded-full">
                      <ShieldCheck className="w-3 h-3" />
                      All Locks Compliant
                    </span>
                  )}
                  {locksScanned && flaggedComplianceItems.length > 0 && (
                    <span className="px-2 py-0.5 text-[10px] font-mono font-semibold bg-rose-50 text-rose-700 border border-rose-200 rounded-full">
                      {flaggedComplianceItems.length} Flagged
                    </span>
                  )}
                </div>
                <p className="text-[11px] text-slate-500">
                  Bring legacy or hard-deleted accounts into full rule compliance (writes deleted license tombstone, locks email in <span className="font-mono">tenantEmails</span>, reserves <span className="font-mono">storeIdRegistry</span>, suspends members, and revokes active sessions).
                </p>
              </div>
              <button
                type="button"
                onClick={() => void handleScanEmailLocks()}
                disabled={loadingLocks}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 disabled:opacity-50 rounded-lg cursor-pointer"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${loadingLocks ? 'animate-spin' : ''}`} />
                <span>{loadingLocks ? 'Scanning...' : 'Scan Email Locks'}</span>
              </button>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-12 gap-2 items-center pt-1">
              <input
                type="email"
                value={complianceEmail}
                onChange={(e) => setComplianceEmail(e.target.value)}
                placeholder="aungkhaingtun.agdb@gmail.com"
                className="md:col-span-4 px-3 py-1.5 bg-white border border-slate-200 rounded-lg font-mono text-[11px]"
              />
              <input
                type="text"
                value={complianceStoreId}
                onChange={(e) => setComplianceStoreId(e.target.value)}
                placeholder="Store ID (optional, auto-resolved)"
                className="md:col-span-3 px-3 py-1.5 bg-white border border-slate-200 rounded-lg font-mono text-[11px]"
              />
              <input
                type="text"
                value={complianceReason}
                onChange={(e) => setComplianceReason(e.target.value)}
                placeholder="Audit reason (optional)"
                className="md:col-span-3 px-3 py-1.5 bg-white border border-slate-200 rounded-lg text-[11px]"
              />
              <button
                type="button"
                onClick={() => void handleEnforceCompliance()}
                disabled={enforcingCompliance || !complianceEmail.trim()}
                className="md:col-span-2 inline-flex items-center justify-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-rose-700 hover:bg-rose-800 disabled:opacity-50 rounded-lg cursor-pointer whitespace-nowrap"
              >
                <Ban className="w-3.5 h-3.5" />
                <span>{enforcingCompliance ? 'Enforcing...' : 'Enforce Deleted Rule'}</span>
              </button>
            </div>

            {complianceNotice && (
              <div
                className={`rounded-lg px-3 py-2 text-[11px] border ${
                  complianceNotice.type === 'success'
                    ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                    : complianceNotice.type === 'warning'
                      ? 'bg-amber-50 border-amber-200 text-amber-900'
                      : 'bg-rose-50 border-rose-200 text-rose-800'
                }`}
              >
                {complianceNotice.text}
              </div>
            )}

            {locksScanned && flaggedComplianceItems.length > 0 && (
              <div className="border border-rose-200 bg-rose-50/50 rounded-lg divide-y divide-rose-100">
                {flaggedComplianceItems.map((item) => (
                  <div
                    key={item.key}
                    className="px-3 py-2 flex flex-wrap items-center justify-between gap-2"
                  >
                    <div className="min-w-0">
                      <div className="font-mono text-[11px] font-semibold text-slate-900">
                        {item.ownerEmail}{' '}
                        <span className="text-slate-400 font-normal">({item.storeId})</span>
                        {item.lockDocId && (
                          <span className="ml-2 text-[10px] font-normal text-slate-500">
                            lock doc: {item.lockDocId}
                          </span>
                        )}
                      </div>
                      <div className="text-[11px] text-rose-700">{item.detail}</div>
                    </div>
                    <button
                      type="button"
                      onClick={() =>
                        void handleEnforceCompliance(item.ownerEmail, item.storeId, item.lockDocId)
                      }
                      disabled={enforcingCompliance}
                      className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-semibold text-white bg-rose-700 hover:bg-rose-800 disabled:opacity-50 rounded cursor-pointer whitespace-nowrap"
                    >
                      <Ban className="w-3 h-3" />
                      <span>{enforcingCompliance ? 'Enforcing...' : 'Enforce Revoke'}</span>
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
          <div className="px-5 py-3 bg-slate-50/70 border-b border-slate-200 flex flex-wrap items-center gap-2.5 text-xs">
            <div className="relative flex-1 min-w-[200px] max-w-xs">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search shop name, email, ID..."
                className="w-full pl-8 pr-3 py-1.5 bg-white border border-slate-200 rounded-lg"
              />
            </div>
            <select
              value={statusFilter}
              onChange={(e) =>
                setStatusFilter(
                  e.target.value as 'all' | SubscriptionStatus | 'sync_allowed' | 'sync_locked',
                )
              }
              className="px-2.5 py-1.5 bg-white border border-slate-200 rounded-lg"
            >
              <option value="all">All Status</option>
              <option value="active">Active</option>
              <option value="trial">Trial</option>
              <option value="expired">Expired</option>
              <option value="suspended">Suspended</option>
              <option value="deleted">Deleted (Revoked)</option>
              <option value="sync_allowed">Sync Allowed</option>
              <option value="sync_locked">Sync Locked</option>
            </select>
            {metrics.trial > 0 && (
              <span className="ml-auto text-[11px] text-slate-500">
                Trial stores ({metrics.trial}): use <span className="font-semibold text-rose-700">Clear Data</span> in Actions to wipe cloud records.
              </span>
            )}
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="bg-slate-50 border-b border-slate-200 text-slate-500">
                <tr>
                  <th className="text-left px-4 py-2.5 font-medium">Store / Renter</th>
                  <th className="text-left px-4 py-2.5 font-medium">Plan</th>
                  <th className="text-right px-4 py-2.5 font-medium">Monthly Fee</th>
                  <th className="text-right px-4 py-2.5 font-medium">Limits (SKU / Staff)</th>
                  <th className="text-left px-4 py-2.5 font-medium">Expiry Date</th>
                  <th className="text-left px-4 py-2.5 font-medium">Status</th>
                  <th className="text-left px-3 py-2.5 font-medium">Cloud Sync</th>
                  <th className="text-right px-3 py-2.5 font-medium sticky right-0 z-10 bg-slate-50 border-l border-slate-200 whitespace-nowrap">
                    Actions
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {filteredLicenses.length === 0 ? (
                  <tr>
                    <td colSpan={8} className="px-4 py-12 text-center text-slate-400">
                      No rented tenant stores match the current filter. When a new business owner signs in with Google, they automatically get a 14-day local trial and appear here for your approval.
                    </td>
                  </tr>
                ) : (
                  filteredLicenses.map((lic) => {
                    const eff = getEffectiveLicenseStatus(lic);
                    const days = daysUntilExpiry(lic.expiresAtMs);
                    const isSyncOn = lic.syncEnabled === true;
                    const isTrialTenant = lic.plan === 'trial' || lic.status === 'trial';
                    return (
                      <tr key={lic.storeId} className="group hover:bg-slate-50">
                        <td className="px-4 py-3">
                          <div className="font-medium text-slate-900">{lic.storeName}</div>
                          <div className="text-[11px] text-slate-500 font-mono">{lic.ownerEmail}</div>
                          <div className="text-[10px] text-slate-400 font-mono">
                            ID: {lic.storeId.slice(0, 14)}… {lic.contactPhone ? `· ${lic.contactPhone}` : ''}
                          </div>
                        </td>
                        <td className="px-4 py-3 font-medium text-slate-800">
                          {activePlans[lic.plan]?.label ?? lic.plan}
                        </td>
                        <td className="px-4 py-3 text-right font-mono tabular-nums text-slate-800">
                          {formatMoney(lic.monthlyFee, 'MMK')}
                        </td>
                        <td className="px-4 py-3 text-right font-mono tabular-nums text-slate-500">
                          {lic.maxProducts.toLocaleString()} / {lic.maxUsers}
                        </td>
                        <td className="px-4 py-3">
                          <div className="font-mono text-slate-800">{formatDateShort(lic.expiresAtMs)}</div>
                          <div
                            className={`text-[11px] ${
                              days <= 0
                                ? 'text-red-600'
                                : days <= 7
                                  ? 'text-amber-700'
                                  : 'text-slate-400'
                            }`}
                          >
                            {days <= 0 ? 'Expired' : `${days} days left`}
                          </div>
                        </td>
                        <td className="px-4 py-3 capitalize font-medium">
                          <span
                            className={
                              eff === 'active'
                                ? 'text-teal-700'
                                : eff === 'trial'
                                  ? 'text-slate-700'
                                  : 'text-red-600'
                            }
                          >
                            {eff}
                          </span>
                        </td>
                        <td className="px-4 py-3">
                          <button
                            type="button"
                            onClick={() => void handleToggleSyncEnabled(lic)}
                            title={isSyncOn ? 'Click to lock cloud sync' : 'Click to authorize cloud sync'}
                            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border text-[11px] font-medium cursor-pointer transition-colors ${
                              isSyncOn
                                ? 'bg-emerald-50 border-emerald-200 text-emerald-800 hover:bg-emerald-100'
                                : 'bg-slate-100 border-slate-300 text-slate-600 hover:bg-slate-200/70'
                            }`}
                          >
                            {isSyncOn ? (
                              <Cloud className="w-3.5 h-3.5 shrink-0" />
                            ) : (
                              <CloudOff className="w-3.5 h-3.5 shrink-0" />
                            )}
                            <span>{isSyncOn ? 'Allowed' : 'Locked'}</span>
                          </button>
                        </td>
                        <td className="px-3 py-3 text-right sticky right-0 z-10 bg-white group-hover:bg-slate-50 border-l border-slate-200 whitespace-nowrap">
                          <div className="inline-flex items-center gap-1">
                            <button
                              onClick={() => void handleBackupSingleTenant(lic)}
                              disabled={backingUpStoreId === lic.storeId || backingUpAll || purgingStoreId === lic.storeId}
                              title="Download this tenant's full backup (.json)"
                              className="p-1.5 text-slate-600 hover:text-teal-700 hover:bg-slate-100 disabled:opacity-40 rounded cursor-pointer"
                            >
                              <Download className="w-3.5 h-3.5" />
                            </button>
                            {isTrialTenant && (
                              <button
                                onClick={() => void handlePurgeTrialData(lic)}
                                disabled={purgingStoreId !== null || backingUpStoreId === lic.storeId || backingUpAll}
                                title="Delete all cloud database data for this trial store"
                                className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium text-rose-700 bg-rose-50 border border-rose-200 hover:bg-rose-100 disabled:opacity-40 rounded cursor-pointer whitespace-nowrap"
                              >
                                <Eraser className="w-3 h-3 shrink-0" />
                                <span>{purgingStoreId === lic.storeId ? 'Clearing...' : 'Clear Data'}</span>
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => {
                                setModalPeriod(selectedPeriod);
                                setBillingSummaryTenantId(lic.storeId);
                              }}
                              title="View tenant billing & commission summary"
                              className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium text-sky-800 bg-sky-50 border border-sky-200 hover:bg-sky-100 rounded cursor-pointer whitespace-nowrap"
                            >
                              <Receipt className="w-3 h-3 shrink-0" />
                              <span>Billing</span>
                            </button>
                            <button
                              onClick={() => openRenewModal(lic)}
                              title="Renew / Extend Subscription"
                              className="p-1.5 text-teal-700 hover:bg-teal-50 rounded cursor-pointer"
                            >
                              <CalendarPlus className="w-3.5 h-3.5" />
                            </button>
                            <button
                              onClick={() => openEditModal(lic)}
                              title="Edit plan & limits"
                              className="p-1.5 text-slate-500 hover:text-slate-900 rounded cursor-pointer"
                            >
                              <Pencil className="w-3.5 h-3.5" />
                            </button>
                            <button
                              onClick={() => void handleToggleSuspend(lic)}
                              disabled={lic.status === 'deleted'}
                              title={
                                lic.status === 'deleted'
                                  ? 'Deleted store cannot be toggled'
                                  : lic.status === 'suspended'
                                    ? 'Reactivate store'
                                    : 'Suspend store'
                              }
                              className="p-1.5 text-slate-500 hover:text-amber-700 disabled:opacity-30 rounded cursor-pointer"
                            >
                              {lic.status === 'suspended' ? (
                                <UserCheck className="w-3.5 h-3.5 text-teal-700" />
                              ) : (
                                <Ban className="w-3.5 h-3.5" />
                              )}
                            </button>
                            <button
                              onClick={() => handleDeleteLicense(lic)}
                              disabled={lic.status === 'deleted'}
                              title={
                                lic.status === 'deleted'
                                  ? 'Store already deleted & revoked'
                                  : 'Soft-disable store & revoke all sessions'
                              }
                              className="p-1.5 text-slate-400 hover:text-red-600 disabled:opacity-30 rounded cursor-pointer"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </div>
        </div>
      )}

      {tab === 'requests' && (
        <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
          <div className="px-5 py-3 bg-slate-50/70 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2.5 text-xs">
            <div className="flex flex-wrap items-center gap-2.5 flex-1">
              <div className="relative flex-1 min-w-[200px] max-w-xs">
                <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Search store name, email, phone..."
                  className="w-full pl-8 pr-3 py-1.5 bg-white border border-slate-200 rounded-lg"
                />
              </div>
              <select
                value={requestFilter}
                onChange={(e) =>
                  setRequestFilter(e.target.value as 'all' | 'pending' | 'approved' | 'rejected')
                }
                className="px-2.5 py-1.5 bg-white border border-slate-200 rounded-lg"
              >
                <option value="all">All Requests</option>
                <option value="pending">Pending</option>
                <option value="approved">Approved</option>
                <option value="rejected">Rejected</option>
              </select>
            </div>
            {onRefreshRequests && (
              <button
                type="button"
                disabled={refreshingRequests}
                onClick={() => void handleRefreshRequests()}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 disabled:opacity-60 rounded-lg cursor-pointer"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${refreshingRequests ? 'animate-spin' : ''}`} />
                <span>{refreshingRequests ? 'Refreshing...' : 'Refresh'}</span>
              </button>
            )}
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="bg-slate-50 border-b border-slate-200 text-slate-500">
                <tr>
                  <th className="text-left px-4 py-2.5 font-medium">Requested</th>
                  <th className="text-left px-4 py-2.5 font-medium">Store Name</th>
                  <th className="text-left px-4 py-2.5 font-medium">Owner Google Email</th>
                  <th className="text-left px-4 py-2.5 font-medium">Contact Phone</th>
                  <th className="text-left px-4 py-2.5 font-medium">Status / Assigned Plan</th>
                  <th className="text-right px-4 py-2.5 font-medium">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {filteredRequests.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="px-4 py-12 text-center text-slate-400">
                      No sign-up requests yet. New requests submitted from the Sign Up tab on the login screen appear here automatically.
                    </td>
                  </tr>
                ) : (
                  filteredRequests.map((req) => {
                    const emailKey = req.ownerEmail.trim().toLowerCase();
                    const isDupRequest = duplicateRequestEmails.has(emailKey);
                    const existingLic = existingLicenseByEmail.get(emailKey);
                    return (
                    <tr key={req.id} className={isDupRequest ? 'bg-amber-50/40 hover:bg-amber-50/70' : 'hover:bg-slate-50'}>
                      <td className="px-4 py-3 text-slate-500 tabular-nums whitespace-nowrap">
                        {formatTimestamp(req.createdAt)}
                      </td>
                      <td className="px-4 py-3 font-medium text-slate-900">
                        {req.storeName}
                        {req.assignedStoreId && (
                          <div className="text-[10px] font-mono text-slate-400">
                            ID: {req.assignedStoreId}
                          </div>
                        )}
                      </td>
                      <td className="px-4 py-3">
                        <div className="font-mono text-slate-700">{req.ownerEmail}</div>
                        {(isDupRequest || (existingLic && req.status !== 'approved')) && (
                          <div className="flex flex-wrap gap-1 mt-1">
                            {isDupRequest && (
                              <span className="inline-flex items-center gap-1 px-1.5 py-0.5 text-[10px] font-medium bg-amber-100 text-amber-900 border border-amber-300 rounded">
                                <AlertTriangle className="w-3 h-3 shrink-0" />
                                Duplicate Email
                              </span>
                            )}
                            {existingLic && req.status !== 'approved' && (
                              <span className="inline-flex items-center gap-1 px-1.5 py-0.5 text-[10px] font-medium bg-red-50 text-red-700 border border-red-200 rounded">
                                Tenant Exists ({existingLic.storeName})
                              </span>
                            )}
                          </div>
                        )}
                      </td>
                      <td className="px-4 py-3 font-mono text-slate-600">
                        {req.contactPhone || '—'}
                      </td>
                      <td className="px-4 py-3">
                        <span
                          className={`inline-block px-2 py-0.5 text-[10px] font-semibold capitalize rounded border ${
                            req.status === 'approved'
                              ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                              : req.status === 'rejected'
                                ? 'bg-red-50 text-red-700 border-red-200'
                                : 'bg-amber-50 text-amber-800 border-amber-200'
                          }`}
                        >
                          {req.status}
                          {req.assignedPlan ? ` · ${activePlans[req.assignedPlan]?.label ?? req.assignedPlan}` : ''}
                        </span>
                      </td>
                      <td className="px-4 py-3 text-right">
                        <div className="inline-flex items-center gap-1.5">
                          {req.status !== 'approved' && (
                            <>
                              <button
                                type="button"
                                disabled={Boolean(existingLic)}
                                title={existingLic ? 'Email already has a tenant store' : 'Assign subscription plan'}
                                onClick={() => openApproveRequestModal(req, 'trial')}
                                className="px-2.5 py-1 text-[11px] font-medium text-white bg-teal-700 hover:bg-teal-800 disabled:bg-slate-300 disabled:cursor-not-allowed rounded cursor-pointer whitespace-nowrap"
                              >
                                Assign Plan
                              </button>
                              {req.status === 'pending' && (
                                <button
                                  type="button"
                                  onClick={() => void handleRejectRequest(req)}
                                  className="px-2 py-1 text-[11px] font-medium text-red-700 bg-red-50 border border-red-200 hover:bg-red-100 rounded cursor-pointer"
                                >
                                  Reject
                                </button>
                              )}
                            </>
                          )}
                          <button
                            type="button"
                            onClick={() => void handleDeleteRequest(req)}
                            title="Delete request"
                            className="p-1.5 text-slate-400 hover:text-red-600 rounded cursor-pointer"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );})
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {tab === 'payments' && (
        <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
          <div className="px-5 py-3.5 border-b border-slate-200 flex items-center justify-between">
            <div className="text-xs text-slate-600">
              Total Collected:{' '}
              <span className="font-semibold font-mono text-teal-700">
                {formatMoney(metrics.collectedTotal, 'MMK')}
              </span>
            </div>
            <button
              onClick={() =>
                exportToCsv(
                  `akt_a_ss_rental_payments_${todayIsoDate()}.csv`,
                  ['Date', 'Store', 'Owner Email', 'Plan', 'Months', 'Amount', 'Method', 'Ref'],
                  payments.map((p) => [
                    formatTimestamp(p.createdAt),
                    p.storeName,
                    p.ownerEmail,
                    p.plan,
                    p.monthsAdded,
                    p.amount,
                    PAYMENT_METHOD_LABELS[p.paymentMethod],
                    p.paymentRef ?? '',
                  ]),
                )
              }
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 border border-slate-200 rounded-lg hover:bg-slate-50 cursor-pointer"
            >
              <Download className="w-3.5 h-3.5" />
              <span>Export CSV</span>
            </button>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="bg-slate-50 border-b border-slate-200 text-slate-500">
                <tr>
                  <th className="text-left px-4 py-2.5 font-medium">Date</th>
                  <th className="text-left px-4 py-2.5 font-medium">Store</th>
                  <th className="text-left px-4 py-2.5 font-medium">Plan</th>
                  <th className="text-right px-4 py-2.5 font-medium">Months</th>
                  <th className="text-left px-4 py-2.5 font-medium">Method / Ref</th>
                  <th className="text-left px-4 py-2.5 font-medium">New Expiry</th>
                  <th className="text-right px-4 py-2.5 font-medium">Amount</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {payments.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="px-4 py-10 text-center text-slate-400">
                      No renewal payments logged yet.
                    </td>
                  </tr>
                ) : (
                  payments.map((p) => (
                    <tr key={p.id}>
                      <td className="px-4 py-2.5 text-slate-500">{formatTimestamp(p.createdAt)}</td>
                      <td className="px-4 py-2.5">
                        <div className="font-medium text-slate-900">{p.storeName}</div>
                        <div className="text-[11px] text-slate-400 font-mono">{p.ownerEmail}</div>
                      </td>
                      <td className="px-4 py-2.5 capitalize">{p.plan}</td>
                      <td className="px-4 py-2.5 text-right font-mono">{p.monthsAdded}</td>
                      <td className="px-4 py-2.5 text-slate-600">
                        {PAYMENT_METHOD_LABELS[p.paymentMethod]}
                        {p.paymentRef ? ` · ${p.paymentRef}` : ''}
                      </td>
                      <td className="px-4 py-2.5 font-mono">{formatDateShort(p.newExpiresAtMs)}</td>
                      <td className="px-4 py-2.5 text-right font-mono font-medium text-teal-700">
                        {formatMoney(p.amount, 'MMK')}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {tab === 'plans' && (
        <DynamicPricingPanel
          tenants={tenantBillingRecords}
          versions={pricingVersions}
          onVersionsChange={setPricingVersions}
          snapshots={pricingSnapshots}
          onSnapshotsAppend={(created) =>
            setPricingSnapshots((prev) => [...created, ...prev])
          }
          coupons={pricingCoupons}
          onCouponsChange={setPricingCoupons}
          negotiatedPrices={negotiatedPrices}
          onNegotiatedPricesChange={setNegotiatedPrices}
          notices={priceNotices}
          onNoticesChange={setPriceNotices}
          auditLog={pricingAudit}
          onAuditAppend={(entry) => setPricingAudit((prev) => [entry, ...prev])}
          adminEmail={adminEmail}
          onPersistDraft={persistNewPricingDraft}
          onPersistTransition={persistPricingWorkflowTransition}
          onPersistPublish={persistPublishWithSnapshots}
          onPersistDeleteDraft={persistDeleteDraftVersion}
          volumeByTenantId={volumeByTenantId}
        />
      )}

      {tab === 'session_policy' && (
        <SessionSecuritySettingsCard
          policy={platformSessionPolicy}
          adminEmail={adminEmail}
          activeSessions={activeUserSessions}
          currentSession={currentSession}
          idleRemainingSeconds={idleRemainingSeconds}
          lastHeartbeatAtMs={lastHeartbeatAtMs}
          onPolicySaved={(nextPolicy) => {
            onPlatformSessionPolicySaved?.(nextPolicy);
          }}
          onForceReleaseUser={async (targetUid, meta) => {
            await adminReleaseUserSession(targetUid, meta);
          }}
        />
      )}

      {tab === 'billing' && (
        <SaasBillingHub
          licenses={licenses}
          payments={payments}
          adminEmail={adminEmail}
          sharedPricing={{
            versions: pricingVersions,
            onVersionsChange: setPricingVersions,
            snapshots: pricingSnapshots,
            onSnapshotsAppend: (created) =>
              setPricingSnapshots((prev) => [...created, ...prev]),
            coupons: pricingCoupons,
            onCouponsChange: setPricingCoupons,
            negotiatedPrices,
            onNegotiatedPricesChange: setNegotiatedPrices,
            notices: priceNotices,
            onNoticesChange: setPriceNotices,
            auditLog: pricingAudit,
            onAuditAppend: (entry) => setPricingAudit((prev) => [entry, ...prev]),
            onPersistDraft: persistNewPricingDraft,
            onPersistTransition: persistPricingWorkflowTransition,
            onPersistPublish: persistPublishWithSnapshots,
            onPersistDeleteDraft: persistDeleteDraftVersion,
          }}
          onApplyLicenseStatus={async (storeId, status) => {
            await setTenantStatus(storeId, status);
          }}
          volumeByStoreId={volumeByStoreId}
          commissionSettlements={commissionSettlements}
        />
      )}
      {tab === 'resilience' && <ResilienceMonitorPanel />}

      {/* Add / Edit Tenant Modal */}
      {formOpen && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <form
            onSubmit={handleSaveLicense}
            className="w-full max-w-lg bg-white border border-slate-200 rounded-xl overflow-hidden text-xs"
          >
            <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between">
              <h3 className="text-sm font-semibold text-slate-900">
                {editing
                  ? `Edit Tenant: ${editing.storeName}`
                  : approvingRequest
                    ? `Approve Request: ${approvingRequest.storeName}`
                    : 'Add / Pre-Approve Tenant'}
              </h3>
              <button
                type="button"
                onClick={() => {
                  setFormOpen(false);
                  setApprovingRequest(null);
                }}
                className="cursor-pointer"
              >
                <X className="w-4 h-4 text-slate-400" />
              </button>
            </div>
            <div className="p-5 grid grid-cols-1 sm:grid-cols-2 gap-3.5">
              <div className="sm:col-span-2">
                <label className="block text-slate-600 mb-1">
                  Store ID {editing ? '(Locked)' : '(Auto-Generated)'} *
                </label>
                <div className="flex items-center gap-2">
                  <input
                    required
                    disabled={Boolean(editing)}
                    value={storeId}
                    onChange={(e) => setStoreId(e.target.value)}
                    placeholder="store_xxxxxx_xxxxxx"
                    className="flex-1 min-w-0 px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg font-mono disabled:opacity-60"
                  />
                  {!editing && (
                    <button
                      type="button"
                      onClick={() => {
                        setStoreId(generateStoreId());
                        setCopiedStoreId(false);
                      }}
                      title="Generate a new Store ID"
                      className="inline-flex items-center gap-1 px-2.5 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg shrink-0 cursor-pointer"
                    >
                      <RefreshCw className="w-3.5 h-3.5" />
                      <span className="hidden sm:inline">Regenerate</span>
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={async () => {
                      if (!storeId.trim()) return;
                      try {
                        await navigator.clipboard.writeText(storeId.trim());
                        setCopiedStoreId(true);
                        setTimeout(() => setCopiedStoreId(false), 1800);
                      } catch {
                        // ignore clipboard errors
                      }
                    }}
                    title="Copy Store ID"
                    className="inline-flex items-center gap-1 px-2.5 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg shrink-0 cursor-pointer"
                  >
                    {copiedStoreId ? (
                      <Check className="w-3.5 h-3.5 text-teal-700" />
                    ) : (
                      <Copy className="w-3.5 h-3.5" />
                    )}
                    <span className="hidden sm:inline">{copiedStoreId ? 'Copied' : 'Copy'}</span>
                  </button>
                </div>
                {!editing && (
                  <p className="text-[11px] text-slate-400 mt-1">
                    Automatically generated. Keep this ID or replace it with the renter&apos;s Firebase UID if linking an existing account.
                  </p>
                )}
              </div>
              <div>
                <label className="block text-slate-600 mb-1">Store Name *</label>
                <input
                  required
                  value={storeName}
                  onChange={(e) => setStoreName(e.target.value)}
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg"
                />
              </div>
              <div>
                <label className="block text-slate-600 mb-1">Owner Google Email *</label>
                <input
                  required
                  type="email"
                  value={ownerEmail}
                  onChange={(e) => setOwnerEmail(e.target.value)}
                  className={`w-full px-3 py-2 bg-slate-50 border rounded-lg font-mono ${
                    conflictingTenant ? 'border-red-400 bg-red-50/40' : 'border-slate-200'
                  }`}
                />
                {conflictingTenant && (
                  <p className="text-[11px] text-red-700 mt-1 flex items-start gap-1 leading-snug">
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                    <span>
                      Already used by <strong>{conflictingTenant.storeName}</strong> ({conflictingTenant.storeId}). Duplicate tenants per email are blocked.
                    </span>
                  </p>
                )}
                {!conflictingTenant && deletedPreviousTenant && (
                  <p className="text-[11px] text-amber-800 mt-1 flex items-start gap-1 leading-snug bg-amber-50 border border-amber-200 rounded p-1.5">
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                    <span>
                      Previous tenant <strong>{deletedPreviousTenant.storeId}</strong> is deleted. Saving creates a brand-new independent Store ID with no old data, license, or authorization inherited.
                    </span>
                  </p>
                )}
              </div>
              <div>
                <label className="block text-slate-600 mb-1">Plan</label>
                <select
                  value={plan}
                  onChange={(e) => handlePlanChange(e.target.value as SubscriptionPlan)}
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg"
                >
                  {activePlanList.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.label}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-slate-600 mb-1">Status</label>
                <select
                  value={status}
                  onChange={(e) => setStatus(e.target.value as SubscriptionStatus)}
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg"
                >
                  <option value="active">Active</option>
                  <option value="trial">Trial</option>
                  <option value="suspended">Suspended</option>
                  <option value="expired">Expired</option>
                </select>
              </div>
              <div>
                <label className="block text-slate-600 mb-1">Monthly Fee (MMK)</label>
                <input
                  type="number"
                  min={0}
                  value={monthlyFee}
                  onChange={(e) => setMonthlyFee(e.target.value)}
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg font-mono"
                />
              </div>
              <div>
                <label className="block text-slate-600 mb-1">Expiry Date</label>
                <input
                  type="date"
                  required
                  value={expiryDate}
                  onChange={(e) => setExpiryDate(e.target.value)}
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg"
                />
              </div>
              <div>
                <label className="block text-slate-600 mb-1">Max Products</label>
                <input
                  type="number"
                  min={1}
                  value={maxProducts}
                  onChange={(e) => setMaxProducts(e.target.value)}
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg font-mono"
                />
              </div>
              <div>
                <label className="block text-slate-600 mb-1">Max Staff Users</label>
                <input
                  type="number"
                  min={1}
                  value={maxUsers}
                  onChange={(e) => setMaxUsers(e.target.value)}
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg font-mono"
                />
              </div>
              <div className="sm:col-span-2">
                <label className="block text-slate-600 mb-1">Contact Phone</label>
                <input
                  value={contactPhone}
                  onChange={(e) => setContactPhone(e.target.value)}
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg font-mono"
                />
              </div>
              <div className="sm:col-span-2">
                <label className="flex items-start gap-2.5 p-3 bg-slate-50 border border-slate-200 rounded-lg cursor-pointer">
                  <input
                    type="checkbox"
                    checked={syncEnabled}
                    onChange={(e) => setSyncEnabled(e.target.checked)}
                    className="mt-0.5 rounded border-slate-300 text-teal-700 focus:ring-teal-600"
                  />
                  <div>
                    <div className="font-medium text-slate-900 flex items-center gap-1.5">
                      {syncEnabled ? (
                        <Cloud className="w-3.5 h-3.5 text-emerald-600" />
                      ) : (
                        <CloudOff className="w-3.5 h-3.5 text-slate-500" />
                      )}
                      <span>Authorize Cloud Synchronization</span>
                    </div>
                    <p className="text-[11px] text-slate-500 mt-0.5">
                      Only tenants with this permission enabled can sync sales, products, and inventory with Firebase Cloud. Unchecked tenants stay local-only.
                    </p>
                  </div>
                </label>
              </div>
              <div className="sm:col-span-2">
                <label className="block text-slate-600 mb-1">Note</label>
                <input
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg"
                />
              </div>
            </div>
            <div className="px-5 py-3.5 bg-slate-50 border-t border-slate-200 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => {
                  setFormOpen(false);
                  setApprovingRequest(null);
                }}
                className="px-3 py-2 text-slate-600 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={saving || Boolean(conflictingTenant)}
                className="px-4 py-2 font-medium text-white bg-teal-700 hover:bg-teal-800 disabled:bg-slate-300 disabled:cursor-not-allowed rounded-lg cursor-pointer"
              >
                {saving
                  ? 'Saving...'
                  : approvingRequest
                    ? 'Approve & Create Tenant'
                    : 'Save Tenant'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Renew Subscription Modal */}
      {renewTarget && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <form
            onSubmit={handleRenewSubmit}
            className="w-full max-w-md bg-white border border-slate-200 rounded-xl overflow-hidden text-xs"
          >
            <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between">
              <h3 className="text-sm font-semibold text-slate-900">
                Renew Rental: {renewTarget.storeName}
              </h3>
              <button type="button" onClick={() => setRenewTarget(null)} className="cursor-pointer">
                <X className="w-4 h-4 text-slate-400" />
              </button>
            </div>
            <div className="p-5 space-y-3.5">
              <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg text-[11px] text-slate-600">
                Current Expiry: <span className="font-mono font-medium">{formatDateShort(renewTarget.expiresAtMs)}</span>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-slate-600 mb-1">Plan</label>
                  <select
                    value={renewPlan}
                    onChange={(e) => {
                      const next = e.target.value as SubscriptionPlan;
                      setRenewPlan(next);
                      setRenewAmount(String(activePlans[next].monthlyFeeMmk * renewMonths));
                    }}
                    className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg"
                  >
                    {activePlanList.filter((p) => p.id !== 'trial').map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.label}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-slate-600 mb-1">Months to Add</label>
                  <select
                    value={renewMonths}
                    onChange={(e) => {
                      const m = Number(e.target.value);
                      setRenewMonths(m);
                      setRenewAmount(String(activePlans[renewPlan].monthlyFeeMmk * m));
                    }}
                    className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg"
                  >
                    <option value={1}>1 Month</option>
                    <option value={3}>3 Months</option>
                    <option value={6}>6 Months</option>
                    <option value={12}>12 Months (1 Year)</option>
                  </select>
                </div>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-slate-600 mb-1">Amount Paid (MMK)</label>
                  <input
                    required
                    type="number"
                    min={0}
                    value={renewAmount}
                    onChange={(e) => setRenewAmount(e.target.value)}
                    className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg font-mono"
                  />
                </div>
                <div>
                  <label className="block text-slate-600 mb-1">Payment Method</label>
                  <select
                    value={renewMethod}
                    onChange={(e) => setRenewMethod(e.target.value as TenantPayment['paymentMethod'])}
                    className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg"
                  >
                    {PAY_METHODS.map((m) => (
                      <option key={m} value={m}>
                        {PAYMENT_METHOD_LABELS[m]}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
              <div>
                <label className="block text-slate-600 mb-1">Transaction Ref (optional)</label>
                <input
                  value={renewRef}
                  onChange={(e) => setRenewRef(e.target.value)}
                  placeholder="KBZPay / WavePay ref"
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg font-mono"
                />
              </div>
              <div>
                <label className="block text-slate-600 mb-1">Note</label>
                <input
                  value={renewNote}
                  onChange={(e) => setRenewNote(e.target.value)}
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg"
                />
              </div>
            </div>
            <div className="px-5 py-3.5 bg-slate-50 border-t border-slate-200 flex justify-end gap-2">
              <button type="button" onClick={() => setRenewTarget(null)} className="px-3 py-2 text-slate-600 cursor-pointer">
                Cancel
              </button>
              <button
                type="submit"
                disabled={renewing}
                className="px-4 py-2 font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-lg cursor-pointer"
              >
                {renewing ? 'Renewing...' : 'Confirm Renewal'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Tenant Detail Billing & Commission Summary Modal */}
      {billingSummaryDetail && (
        <div
          className="fixed inset-0 z-[85] bg-slate-900/50 backdrop-blur-[1px] flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
        >
          <div className="w-full max-w-2xl max-h-[90vh] flex flex-col bg-white border border-slate-200 rounded-xl shadow-2xl overflow-hidden text-xs">
            <div className="px-5 py-3.5 bg-slate-50 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-semibold text-slate-900">
                  Billing &amp; Commission Summary: {billingSummaryDetail.business_name}
                </h3>
                <div className="text-[11px] font-mono text-slate-500">
                  {billingSummaryDetail.tenant_id} · {billingSummaryDetail.owner} · {formatBillingPeriodLabel(billingSummaryDetail.period_key)} ({billingSummaryDetail.period_key})
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <input
                  type="month"
                  value={modalPeriod}
                  onChange={(e) => {
                    if (isValidBillingPeriod(e.target.value)) setModalPeriod(e.target.value);
                  }}
                  aria-label="Invoice billing period"
                  className="px-2 py-1 bg-white border border-slate-200 rounded-lg font-mono text-[11px] text-slate-800"
                />
                <button
                  type="button"
                  onClick={() => setModalPeriod(prevMonthKey)}
                  className={`px-2 py-1 rounded border text-[10px] font-medium cursor-pointer ${
                    modalPeriod === prevMonthKey
                      ? 'bg-teal-700 text-white border-teal-700'
                      : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-100'
                  }`}
                >
                  Prev
                </button>
                <button
                  type="button"
                  onClick={() => setModalPeriod(currentMonthKey)}
                  className={`px-2 py-1 rounded border text-[10px] font-medium cursor-pointer ${
                    modalPeriod === currentMonthKey
                      ? 'bg-teal-700 text-white border-teal-700'
                      : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-100'
                  }`}
                >
                  Curr
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setBillingSummaryTenantId(null);
                    setSettlementPayRef('');
                  }}
                  className="p-1 text-slate-400 hover:text-slate-700 cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            <div className="p-5 space-y-4 overflow-y-auto">
              {modalPeriodSettlement && (
                <div
                  className={`px-3 py-2 rounded-lg border text-[11px] flex items-center justify-between gap-2 ${
                    modalPeriodSettlement.status === 'paid'
                      ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                      : 'bg-sky-50 border-sky-200 text-sky-900'
                  }`}
                >
                  <span>
                    Period <strong>{modalPeriod}</strong> invoice:{' '}
                    <span className="font-mono font-semibold">
                      {modalPeriodSettlement.invoiceNo || modalPeriodSettlement.settlementId}
                    </span>{' '}
                    ({modalPeriodSettlement.status.toUpperCase()})
                    {modalPeriodSettlement.status === 'paid' ? ' — locked immutable.' : ''}
                  </span>
                  <span className="font-mono font-semibold">
                    {formatMoney(modalPeriodSettlement.totalCommissionMmk, 'MMK')}
                  </span>
                </div>
              )}
              {billingSummaryDetail.dunning_stage !== 'current' && (
                <div
                  className={`p-3 rounded-lg border text-[11px] ${
                    billingSummaryDetail.lock_enforced
                      ? 'bg-rose-50 border-rose-200 text-rose-900'
                      : 'bg-amber-50 border-amber-200 text-amber-900'
                  }`}
                >
                  <span className="font-semibold uppercase mr-1.5">
                    Stage: {billingSummaryDetail.dunning_stage}
                  </span>
                  {billingSummaryDetail.lock_reason}
                </div>
              )}

              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg">
                  <div className="text-[10px] text-slate-500">Active Plan Rate</div>
                  <div className="font-mono font-semibold text-slate-900 mt-0.5">
                    {billingSummaryDetail.active_commission_bps} bps + {billingSummaryDetail.active_flat_fee_mmk} Ks
                  </div>
                  <div className="text-[10px] font-mono text-slate-400">
                    {billingSummaryDetail.active_commission_pct}% · {billingSummaryDetail.active_plan_version_id}
                  </div>
                </div>
                <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg">
                  <div className="text-[10px] text-slate-500">Monthly Sales Volume</div>
                  <div className="font-mono font-semibold text-slate-900 mt-0.5">
                    {formatMoney(billingSummaryDetail.monthly_sales_volume_mmk, 'MMK')}
                  </div>
                  <div className="text-[10px] font-mono text-slate-400">
                    {billingSummaryDetail.monthly_tx_count} tx · Refunds -{formatMoney(billingSummaryDetail.monthly_refunds_mmk, 'MMK')}
                  </div>
                </div>
                <div className="p-3 bg-sky-50 border border-sky-200 rounded-lg">
                  <div className="text-[10px] text-sky-800">Commission Accrued</div>
                  <div className="font-mono font-semibold text-sky-900 mt-0.5">
                    {formatMoney(billingSummaryDetail.commission_accrued_mmk, 'MMK')}
                  </div>
                  <div className="text-[10px] font-mono text-sky-700">
                    % {formatMoney(billingSummaryDetail.commission_percentage_mmk, 'MMK')} + Flat {formatMoney(billingSummaryDetail.commission_flat_total_mmk, 'MMK')}
                  </div>
                </div>
                <div className="p-3 bg-amber-50 border border-amber-200 rounded-lg">
                  <div className="text-[10px] text-amber-800">Outstanding Balance</div>
                  <div className="font-mono font-semibold text-amber-900 mt-0.5">
                    {formatMoney(billingSummaryDetail.commission_outstanding_mmk, 'MMK')}
                  </div>
                  <div className="text-[10px] font-mono text-emerald-700">
                    Paid: {formatMoney(billingSummaryDetail.commission_paid_mmk, 'MMK')}
                  </div>
                </div>
              </div>

              <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono">
                <span className="font-sans text-slate-600">
                  Subscription MRR: <strong className="font-mono text-slate-900">{formatMoney(billingSummaryDetail.subscription_mrr_mmk, 'MMK')}</strong>
                </span>
                <span className="font-sans text-slate-600">
                  Combined Due (Sub + Comm):{' '}
                  <strong className="font-mono text-rose-700">
                    {formatMoney(billingSummaryDetail.combined_outstanding_mmk, 'MMK')}
                  </strong>
                </span>
              </div>

              {billingSummaryDetail.double_entry_accrual && (
                <div className="border border-slate-200 rounded-lg overflow-hidden">
                  <div className="px-3 py-2 bg-slate-50 border-b border-slate-200 flex items-center justify-between text-[11px]">
                    <span className="font-semibold text-slate-800">
                      Double-Entry Ledger Preview ({billingSummaryDetail.double_entry_accrual.eventType})
                    </span>
                    <span className="font-mono text-emerald-700">
                      DR === CR ({formatMoney(billingSummaryDetail.double_entry_accrual.totalDebit, 'MMK')})
                    </span>
                  </div>
                  <table className="w-full text-[11px] font-mono">
                    <tbody className="divide-y divide-slate-100">
                      {billingSummaryDetail.double_entry_accrual.lines.map((line, i) => (
                        <tr key={i}>
                          <td className="px-3 py-1.5 text-slate-700">{line.accountCode} · {line.accountName}</td>
                          <td className="px-3 py-1.5 text-right text-slate-900">
                            {line.debit > 0 ? `DR ${formatMoney(line.debit, 'MMK')}` : ''}
                          </td>
                          <td className="px-3 py-1.5 text-right text-slate-900">
                            {line.credit > 0 ? `CR ${formatMoney(line.credit, 'MMK')}` : ''}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              <div className="border border-slate-200 rounded-lg overflow-hidden">
                <div className="px-3 py-2 bg-slate-50 border-b border-slate-200 text-[11px] font-semibold text-slate-800">
                  Daily Usage Rolled into Monthly Settlement ({billingSummaryDetail.daily_usage_preview.length} day(s))
                </div>
                {billingSummaryDetail.daily_usage_preview.length === 0 ? (
                  <div className="p-3 text-[11px] text-slate-400 text-center">
                    No live sales recorded for {billingSummaryDetail.period_key} yet. Click Sync Live Volume to refresh.
                  </div>
                ) : (
                  <div className="max-h-36 overflow-y-auto">
                    <table className="w-full text-[11px] font-mono">
                      <thead className="bg-slate-50 text-slate-500 border-b border-slate-100">
                        <tr>
                          <th className="text-left px-3 py-1.5 font-sans font-medium">Date</th>
                          <th className="text-right px-3 py-1.5 font-sans font-medium">Volume</th>
                          <th className="text-right px-3 py-1.5 font-sans font-medium">Tx</th>
                          <th className="text-right px-3 py-1.5 font-sans font-medium">Commission</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {billingSummaryDetail.daily_usage_preview.map((d) => (
                          <tr key={d.date}>
                            <td className="px-3 py-1 text-slate-700">{d.date}</td>
                            <td className="px-3 py-1 text-right text-slate-700">{formatMoney(d.volume_mmk, 'MMK')}</td>
                            <td className="px-3 py-1 text-right text-slate-500">{d.tx_count}</td>
                            <td className="px-3 py-1 text-right font-semibold text-sky-800">{formatMoney(d.total_mmk, 'MMK')}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>

              <div className="border border-slate-200 rounded-lg overflow-hidden">
                <div className="px-3 py-2 bg-slate-50 border-b border-slate-200 text-[11px] font-semibold text-slate-800">
                  Settlement History ({billingSummaryDetail.settlements.length})
                </div>
                {billingSummaryDetail.settlements.length === 0 ? (
                  <div className="p-3 text-[11px] text-slate-400 text-center">
                    No monthly settlements issued yet for this tenant.
                  </div>
                ) : (
                  <table className="w-full text-[11px] font-mono">
                    <thead className="bg-slate-50 text-slate-500 border-b border-slate-100">
                      <tr>
                        <th className="text-left px-3 py-1.5 font-sans font-medium">Period / Invoice</th>
                        <th className="text-left px-3 py-1.5 font-sans font-medium">Status</th>
                        <th className="text-right px-3 py-1.5 font-sans font-medium">Total</th>
                        <th className="text-right px-3 py-1.5 font-sans font-medium">Paid</th>
                        <th className="text-right px-3 py-1.5 font-sans font-medium">Outstanding</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {billingSummaryDetail.settlements.map((s) => (
                        <tr key={s.settlementId}>
                          <td className="px-3 py-1.5">
                            <div className="text-slate-900 font-semibold">{s.periodKey} ({s.cycle})</div>
                            <div className="text-[10px] text-slate-400">{s.invoiceNo || s.settlementId}</div>
                          </td>
                          <td className="px-3 py-1.5 uppercase text-[10px] font-semibold">
                            <span className={s.status === 'paid' ? 'text-emerald-700' : 'text-amber-700'}>
                              {s.status}
                            </span>
                          </td>
                          <td className="px-3 py-1.5 text-right">{formatMoney(s.totalCommissionMmk, 'MMK')}</td>
                          <td className="px-3 py-1.5 text-right text-emerald-700">{formatMoney(s.paidAmountMmk, 'MMK')}</td>
                          <td className="px-3 py-1.5 text-right text-amber-700">{formatMoney(s.outstandingAmountMmk, 'MMK')}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-slate-200">
                <input
                  type="text"
                  maxLength={80}
                  value={settlementPayRef}
                  onChange={(e) => setSettlementPayRef(e.target.value)}
                  placeholder="Optional payment reference (e.g. KBZPay TXN ID)"
                  className="flex-1 min-w-[200px] px-3 py-1.5 bg-slate-50 border border-slate-200 rounded-lg font-mono"
                />
                <button
                  type="button"
                  disabled={
                    settlingTenant ||
                    billingSummaryDetail.commission_accrued_mmk <= 0 ||
                    modalPeriodSettlement?.status === 'paid'
                  }
                  onClick={() => void handleIssueOrSettleCommission(false)}
                  className="px-3 py-1.5 font-semibold text-sky-800 bg-sky-50 border border-sky-200 hover:bg-sky-100 disabled:opacity-40 rounded-lg cursor-pointer"
                >
                  {modalPeriodSettlement?.status === 'paid'
                    ? `Paid (${modalPeriod})`
                    : `Issue ${modalPeriod} Invoice`}
                </button>
                <button
                  type="button"
                  disabled={
                    settlingTenant ||
                    billingSummaryDetail.commission_accrued_mmk <= 0 ||
                    modalPeriodSettlement?.status === 'paid'
                  }
                  onClick={() => void handleIssueOrSettleCommission(true)}
                  className="px-3.5 py-1.5 font-semibold text-white bg-teal-700 hover:bg-teal-800 disabled:opacity-40 rounded-lg cursor-pointer"
                >
                  {settlingTenant ? 'Saving...' : 'Mark Settled (Paid)'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Bulk Billing Preview & Confirm Modal */}
      {bulkPreviewOpen && bulkPreviewPlan && (
        <div
          className="fixed inset-0 z-[88] bg-slate-900/50 backdrop-blur-[1px] flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
        >
          <div className="w-full max-w-2xl max-h-[90vh] flex flex-col bg-white border border-slate-200 rounded-xl shadow-2xl overflow-hidden text-xs">
            <div className="px-5 py-3.5 bg-slate-50 border-b border-slate-200 flex items-center justify-between">
              <div>
                <h3 className="text-sm font-semibold text-slate-900">
                  Bulk Billing Preview: {formatBillingPeriodLabel(bulkPreviewPlan.periodKey)} ({bulkPreviewPlan.periodKey})
                </h3>
                <div className="text-[11px] text-slate-500">
                  Includes exclusively {bulkPreviewPlan.periodKey} POS usage (all other months excluded).
                </div>
              </div>
              <button
                type="button"
                onClick={() => setBulkPreviewOpen(false)}
                className="p-1 text-slate-400 hover:text-slate-700 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 space-y-4 overflow-y-auto">
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 font-mono">
                <div className="p-3 bg-teal-50 border border-teal-200 rounded-lg">
                  <div className="text-[10px] font-sans text-teal-800">To Issue</div>
                  <div className="text-base font-semibold text-teal-900 mt-0.5">{bulkPreviewPlan.toIssue.length}</div>
                </div>
                <div className="p-3 bg-sky-50 border border-sky-200 rounded-lg">
                  <div className="text-[10px] font-sans text-sky-800">Total Commission</div>
                  <div className="text-sm font-semibold text-sky-900 mt-0.5">
                    {formatMoney(bulkPreviewPlan.totalCommissionMmk, 'MMK')}
                  </div>
                </div>
                <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg">
                  <div className="text-[10px] font-sans text-slate-500">Skipped Paid / Exist</div>
                  <div className="text-base font-semibold text-slate-700 mt-0.5">
                    {bulkPreviewPlan.skippedPaid.length + bulkPreviewPlan.skippedExisting.length}
                  </div>
                </div>
                <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg">
                  <div className="text-[10px] font-sans text-slate-500">Skipped 0 Ks</div>
                  <div className="text-base font-semibold text-slate-700 mt-0.5">{bulkPreviewPlan.skippedZero.length}</div>
                </div>
              </div>

              <div className="border border-slate-200 rounded-lg overflow-hidden">
                <div className="px-3 py-2 bg-slate-50 border-b border-slate-200 font-semibold text-slate-800 text-[11px]">
                  Invoices to Issue &amp; Send ({bulkPreviewPlan.toIssue.length})
                </div>
                {bulkPreviewPlan.toIssue.length === 0 ? (
                  <div className="p-4 text-center text-slate-400">
                    No eligible tenants to invoice for {bulkPreviewPlan.periodKey}.
                  </div>
                ) : (
                  <table className="w-full text-[11px] font-mono">
                    <thead className="bg-slate-50 text-slate-500 border-b border-slate-100">
                      <tr>
                        <th className="text-left px-3 py-1.5 font-sans font-medium">Tenant / Owner</th>
                        <th className="text-left px-3 py-1.5 font-sans font-medium">Invoice Ref</th>
                        <th className="text-right px-3 py-1.5 font-sans font-medium">Net Vol</th>
                        <th className="text-right px-3 py-1.5 font-sans font-medium">Commission</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {bulkPreviewPlan.toIssue.map((item) => (
                        <tr key={item.tenantId}>
                          <td className="px-3 py-1.5 font-sans">
                            <div className="font-semibold text-slate-900">{item.businessName}</div>
                            <div className="text-[10px] text-slate-500">{item.ownerEmail}</div>
                          </td>
                          <td className="px-3 py-1.5 text-teal-800">{item.invoiceNo}</td>
                          <td className="px-3 py-1.5 text-right text-slate-600">{formatMoney(item.volumeMmk, 'MMK')}</td>
                          <td className="px-3 py-1.5 text-right font-semibold text-slate-900">{formatMoney(item.commissionMmk, 'MMK')}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>

              {(bulkPreviewPlan.skippedPaid.length > 0 ||
                bulkPreviewPlan.skippedExisting.length > 0 ||
                bulkPreviewPlan.skippedZero.length > 0) && (
                <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg text-[11px] text-slate-600 space-y-1">
                  {bulkPreviewPlan.skippedPaid.length > 0 && (
                    <div>
                      <strong>Locked (Paid):</strong>{' '}
                      {bulkPreviewPlan.skippedPaid.map((s) => s.businessName).join(', ')}
                    </div>
                  )}
                  {bulkPreviewPlan.skippedExisting.length > 0 && (
                    <div>
                      <strong>Already Invoiced:</strong>{' '}
                      {bulkPreviewPlan.skippedExisting.map((s) => `${s.businessName} (${s.status})`).join(', ')}
                    </div>
                  )}
                  {bulkPreviewPlan.skippedZero.length > 0 && (
                    <div>
                      <strong>Skipped (0 Ks usage):</strong>{' '}
                      {bulkPreviewPlan.skippedZero.map((s) => s.businessName).join(', ')}
                    </div>
                  )}
                </div>
              )}
            </div>

            <div className="px-5 py-3.5 bg-slate-50 border-t border-slate-200 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setBulkPreviewOpen(false)}
                className="px-3 py-1.5 text-slate-600 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={runningBulk || bulkPreviewPlan.toIssue.length === 0}
                onClick={() => void handleExecuteBulkBilling()}
                className="px-4 py-1.5 font-semibold text-white bg-teal-700 hover:bg-teal-800 disabled:opacity-40 rounded-lg cursor-pointer"
              >
                {runningBulk
                  ? 'Issuing...'
                  : `Issue & Send ${bulkPreviewPlan.toIssue.length} Invoice(s)`}
              </button>
            </div>
          </div>
        </div>
      )}

      {deleteTargetLicense && (() => {
        const isUnexpired = deleteTargetLicense.expiresAtMs > Date.now();
        const typed = deleteConfirmInput.trim();
        const matchesExact =
          typed === deleteTargetLicense.ownerEmail.trim() ||
          typed === deleteTargetLicense.storeId.trim();
        const reasonOk = deleteReasonInput.trim().length >= 5;
        const canDelete =
          (!isUnexpired || deleteBackupCompleted) &&
          matchesExact &&
          reasonOk &&
          !deletingTenant &&
          !deleteBackupBusy;
        return (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 backdrop-blur-xs p-4">
            <div className="w-full max-w-lg bg-white border border-slate-200 rounded-xl shadow-2xl overflow-hidden text-xs">
              <div className="px-5 py-4 bg-rose-50 border-b border-rose-200 flex items-start justify-between gap-3">
                <div className="flex items-start gap-2.5">
                  <AlertTriangle className="w-4 h-4 text-rose-700 shrink-0 mt-0.5" />
                  <div>
                    <h3 className="text-sm font-semibold text-rose-950">
                      Delete &amp; Revoke Tenant Store
                    </h3>
                    <p className="text-[11px] text-rose-800 mt-0.5">
                      Removes this tenant license and releases its owner email for a future signup, permanently retires the old Store ID, disables cloud sync, suspends members, removes invites, revokes active sessions, and records an immutable audit log. Existing tenant business data and payment receipts are retained; this does not purge store data.
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  disabled={deletingTenant || deleteBackupBusy}
                  onClick={() => setDeleteTargetLicense(null)}
                  className="text-rose-700/70 hover:text-rose-950 cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <div className="p-5 space-y-4">
                <div className="grid grid-cols-2 gap-2 p-3 bg-slate-50 border border-slate-200 rounded-lg text-[11px]">
                  <div>
                    <span className="text-slate-500 block">Owner Email</span>
                    <span className="font-mono font-medium text-slate-900 break-all">
                      {deleteTargetLicense.ownerEmail}
                    </span>
                  </div>
                  <div>
                    <span className="text-slate-500 block">Store ID</span>
                    <span className="font-mono font-medium text-slate-900 break-all">
                      {deleteTargetLicense.storeId}
                    </span>
                  </div>
                  <div>
                    <span className="text-slate-500 block">Plan / Status</span>
                    <span className="font-medium text-slate-900 capitalize">
                      {deleteTargetLicense.plan} · {deleteTargetLicense.status}
                    </span>
                  </div>
                  <div>
                    <span className="text-slate-500 block">Expiry Date</span>
                    <span className={`font-mono font-medium ${isUnexpired ? 'text-amber-700' : 'text-slate-700'}`}>
                      {formatDateShort(deleteTargetLicense.expiresAtMs)}
                      {isUnexpired ? ' (Unexpired)' : ' (Expired)'}
                    </span>
                  </div>
                </div>

                {isUnexpired && (
                  <div
                    className={`p-3 rounded-lg border space-y-2.5 ${
                      deleteBackupCompleted
                        ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                        : 'bg-amber-50 border-amber-300 text-amber-950'
                    }`}
                  >
                    <div className="flex items-start gap-2">
                      <DatabaseBackup className="w-4 h-4 shrink-0 mt-0.5" />
                      <div className="text-[11px]">
                        <div className="font-semibold">
                          {deleteBackupCompleted
                            ? 'Backup snapshot completed — deletion unlocked'
                            : 'Backup required before deleting an unexpired store'}
                        </div>
                        <div className="opacity-85 mt-0.5">
                          This subscription has not expired yet. Download a store snapshot or Backup All Tenants first.
                        </div>
                      </div>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      <button
                        type="button"
                        disabled={deleteBackupBusy || deletingTenant}
                        onClick={() => void handleRunDeleteGuardBackup('single')}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 text-[11px] font-medium bg-white border border-slate-300 hover:bg-slate-50 text-slate-800 rounded-md disabled:opacity-50 cursor-pointer"
                      >
                        <Download className="w-3.5 h-3.5" />
                        {deleteBackupBusy ? 'Backing up...' : 'Backup This Store'}
                      </button>
                      <button
                        type="button"
                        disabled={deleteBackupBusy || deletingTenant}
                        onClick={() => void handleRunDeleteGuardBackup('all')}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 text-[11px] font-medium bg-white border border-slate-300 hover:bg-slate-50 text-slate-800 rounded-md disabled:opacity-50 cursor-pointer"
                      >
                        <DatabaseBackup className="w-3.5 h-3.5" />
                        Backup All Tenants
                      </button>
                    </div>
                  </div>
                )}

                <div>
                  <label className="block text-[11px] font-medium text-slate-700 mb-1">
                    Type exact <span className="font-mono font-semibold">{deleteTargetLicense.ownerEmail}</span> or{' '}
                    <span className="font-mono font-semibold">{deleteTargetLicense.storeId}</span> to confirm *
                  </label>
                  <input
                    type="text"
                    value={deleteConfirmInput}
                    onChange={(e) => setDeleteConfirmInput(e.target.value)}
                    placeholder={deleteTargetLicense.ownerEmail}
                    autoComplete="off"
                    className="w-full px-3 py-2 font-mono text-xs bg-slate-50 border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-rose-500/30 focus:border-rose-500"
                  />
                </div>

                <div>
                  <label className="block text-[11px] font-medium text-slate-700 mb-1">
                    Deletion Reason (logged immutably, min 5 chars) *
                  </label>
                  <textarea
                    rows={2}
                    value={deleteReasonInput}
                    onChange={(e) => setDeleteReasonInput(e.target.value)}
                    placeholder="e.g. Tenant requested account termination / chargeback revocation"
                    className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-rose-500/30 focus:border-rose-500"
                  />
                </div>
              </div>

              <div className="px-5 py-3.5 bg-slate-50 border-t border-slate-200 flex items-center justify-end gap-2">
                <button
                  type="button"
                  disabled={deletingTenant || deleteBackupBusy}
                  onClick={() => setDeleteTargetLicense(null)}
                  className="px-3 py-1.5 text-slate-600 hover:text-slate-900 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={!canDelete}
                  onClick={() => void handleConfirmDeleteTenant()}
                  className="px-4 py-1.5 font-semibold text-white bg-rose-700 hover:bg-rose-800 disabled:opacity-40 rounded-lg cursor-pointer"
                >
                  {deletingTenant ? 'Revoking & Deleting...' : 'Delete & Revoke Access'}
                </button>
              </div>
            </div>
          </div>
        );
      })()}
    </div>
  );
}
