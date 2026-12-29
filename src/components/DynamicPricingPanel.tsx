import { useMemo, useState } from 'react';
import {
  AlertCircle,
  ArrowRight,
  CalendarClock,
  CheckCircle2,
  Eye,
  FileCheck2,
  History,
  Lock,
  Plus,
  RotateCcw,
  ShieldCheck,
  Tag,
  Trash2,
  TrendingUp,
  Users,
  X,
} from 'lucide-react';
import {
  BILLING_GATEWAY_ADAPTERS,
  PRICE_CHANGE_POLICY_META,
  approvePricingVersion,
  buildTenantPriceSnapshotsForPublish,
  createDraftPricingVersion,
  discardDraftPricingVersion,
  formatBillingCurrency,
  getPublishedVersion,
  previewPricingChangeImpact,
  publishPricingVersion,
  recordPricingImpactReview,
  restoreBaselineAsNewDraft,
  rollbackPricingVersion,
  schedulePricingVersion,
  type BillingDisplayCurrency,
  type PriceChangeNotice,
  type PriceChangePolicy,
  type PricingAuditEntry,
  type PricingCoupon,
  type PricingPlanVersion,
  type SubscriptionPriceSnapshot,
  type TenantNegotiatedPrice,
} from '../lib/dynamicPricing';
import { BILLING_TIERS, BILLING_TIER_ORDER, type BillingTier, type TenantBillingRecord } from '../lib/saasBilling';

interface DynamicPricingPanelProps {
  tenants: TenantBillingRecord[];
  versions: PricingPlanVersion[];
  onVersionsChange: (next: PricingPlanVersion[]) => void;
  snapshots?: SubscriptionPriceSnapshot[];
  onSnapshotsAppend?: (created: SubscriptionPriceSnapshot[]) => void;
  coupons: PricingCoupon[];
  onCouponsChange: (next: PricingCoupon[]) => void;
  negotiatedPrices: TenantNegotiatedPrice[];
  onNegotiatedPricesChange: (next: TenantNegotiatedPrice[]) => void;
  notices: PriceChangeNotice[];
  onNoticesChange: (next: PriceChangeNotice[]) => void;
  auditLog: PricingAuditEntry[];
  onAuditAppend: (entry: PricingAuditEntry) => void;
  adminEmail?: string | null;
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
  volumeByTenantId?: Record<string, { volumeMmk: number; txCount: number }>;
}

const VERSION_BADGE: Record<PricingPlanVersion['status'], string> = {
  draft: 'bg-slate-100 text-slate-700 border-slate-200',
  impact_reviewed: 'bg-sky-50 text-sky-800 border-sky-200',
  approved: 'bg-indigo-50 text-indigo-800 border-indigo-200',
  scheduled: 'bg-amber-50 text-amber-800 border-amber-200',
  published: 'bg-emerald-50 text-emerald-800 border-emerald-200',
  archived: 'bg-slate-50 text-slate-500 border-slate-200',
};

const STATUS_LABEL: Record<PricingPlanVersion['status'], string> = {
  draft: '1. Draft',
  impact_reviewed: '2. Impact Reviewed',
  approved: '3. Approved',
  scheduled: 'Scheduled',
  published: '4. Published',
  archived: 'Archived',
};

export function DynamicPricingPanel({
  tenants,
  versions,
  onVersionsChange,
  snapshots = [],
  onSnapshotsAppend,
  coupons,
  onCouponsChange,
  negotiatedPrices,
  onNegotiatedPricesChange,
  notices,
  onNoticesChange,
  auditLog,
  onAuditAppend,
  adminEmail,
  onPersistDraft,
  onPersistTransition,
  onPersistPublish,
  onPersistDeleteDraft,
  volumeByTenantId,
}: DynamicPricingPanelProps) {
  const actor = adminEmail || 'Platform Owner';
  const [section, setSection] = useState<'versions' | 'snapshots' | 'coupons' | 'enterprise' | 'notices' | 'audit'>('versions');
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; msg: string } | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  // Draft version builder state (all required fields)
  const [draftTier, setDraftTier] = useState<BillingTier>('pro');
  const publishedForTier = useMemo(() => getPublishedVersion(versions, draftTier), [versions, draftTier]);

  const [label, setLabel] = useState('');
  const [mmkMonthly, setMmkMonthly] = useState('65000');
  const [usdMonthly, setUsdMonthly] = useState('29');
  const [thbMonthly, setThbMonthly] = useState('990');
  const [sgdMonthly, setSgdMonthly] = useState('39');
  const [commissionBps, setCommissionBps] = useState('50');
  const [flatTxFeeMmk, setFlatTxFeeMmk] = useState('25');
  const [maxProducts, setMaxProducts] = useState('10000');
  const [maxUsers, setMaxUsers] = useState('20');
  const [durationDays, setDurationDays] = useState('30');
  const [policy, setPolicy] = useState<PriceChangePolicy>('EXISTING_AT_RENEWAL');
  const [effectiveDate, setEffectiveDate] = useState(() => {
    const d = new Date(Date.now() + 30 * 86_400_000);
    return d.toISOString().slice(0, 10);
  });
  const [changeSummary, setChangeSummary] = useState('');
  const [approvalRef, setApprovalRef] = useState('FIN-2026-Q1');
  const [rollbackReason, setRollbackReason] = useState('Revert to prior immutable snapshot');
  const [rollbackTargetId, setRollbackTargetId] = useState<string>('');

  // Impact preview target
  const [previewVersionId, setPreviewVersionId] = useState<string | null>(null);

  // Version details slide-over & draft discard confirmation modal
  const [detailVersion, setDetailVersion] = useState<PricingPlanVersion | null>(null);
  const [discardTarget, setDiscardTarget] = useState<PricingPlanVersion | null>(null);
  const [discardReason, setDiscardReason] = useState('');

  const rollbackCandidates = useMemo(() => {
    const archived = versions.filter((v) => v.status === 'archived');
    const published = versions.filter((v) => v.status === 'published');
    return [...archived, ...published];
  }, [versions]);

  const effectiveRollbackTargetId = useMemo(() => {
    if (rollbackTargetId && rollbackCandidates.some((v) => v.versionId === rollbackTargetId)) {
      return rollbackTargetId;
    }
    return rollbackCandidates[0]?.versionId ?? '';
  }, [rollbackTargetId, rollbackCandidates]);

  // Coupon creator state
  const [couponCode, setCouponCode] = useState('');
  const [couponLabel, setCouponLabel] = useState('');
  const [couponType, setCouponType] = useState<'percent' | 'fixed'>('percent');
  const [couponValue, setCouponValue] = useState('15');
  const [couponCurrency, setCouponCurrency] = useState<BillingDisplayCurrency>('MMK');
  const [couponMaxRedemptions, setCouponMaxRedemptions] = useState('50');
  const [couponExpiry, setCouponExpiry] = useState(() => {
    const d = new Date(Date.now() + 90 * 86_400_000);
    return d.toISOString().slice(0, 10);
  });

  // Enterprise negotiated rate creator
  const [negTenantId, setNegTenantId] = useState(tenants[0]?.tenant_id ?? '');
  const [negContractRef, setNegContractRef] = useState('ENT-2026-001');
  const [negMonthlyFee, setNegMonthlyFee] = useState('150000');
  const [negCommissionBps, setNegCommissionBps] = useState('18');
  const [negCurrency, setNegCurrency] = useState<BillingDisplayCurrency>('MMK');
  const [negNotes, setNegNotes] = useState('12-month volume commitment rate');

  const syncFormToTier = (next: BillingTier) => {
    setDraftTier(next);
    const pub = getPublishedVersion(versions, next);
    const spec = BILLING_TIERS[next];
    if (pub) {
      setMmkMonthly(String(pub.monthlyFees.MMK));
      setUsdMonthly(String(pub.monthlyFees.USD));
      setThbMonthly(String(pub.monthlyFees.THB));
      setSgdMonthly(String(pub.monthlyFees.SGD));
      setCommissionBps(String(pub.commissionBps));
      setFlatTxFeeMmk(String(pub.flatTxFeeMmk));
      setMaxProducts(String(pub.featureFlags.maxProducts));
      setMaxUsers(String(pub.featureFlags.maxUsers));
      setDurationDays(String(pub.durationDays || (next === 'free' ? 14 : 30)));
    } else {
      setMmkMonthly(String(spec.monthlyFeeMmk));
      setCommissionBps(String(spec.commissionBps));
      setFlatTxFeeMmk(String(spec.flatTxFeeMmk));
      setMaxProducts(String(spec.maxProducts));
      setMaxUsers(String(spec.maxUsers));
      setDurationDays(String(next === 'free' ? 14 : 30));
    }
    setPreviewVersionId(null);
  };

  const candidateForPreview: PricingPlanVersion = useMemo(() => {
    if (previewVersionId) {
      const found = versions.find((v) => v.versionId === previewVersionId);
      if (found) return found;
    }
    const mmk = Math.max(0, Number(mmkMonthly) || 0);
    return {
      versionId: 'preview_draft',
      versionNumber: 0,
      tier: draftTier,
      status: 'draft',
      label: label || `${BILLING_TIERS[draftTier].label} Draft Preview`,
      monthlyFees: {
        MMK: mmk,
        USD: Math.max(0, Number(usdMonthly) || 0),
        THB: Math.max(0, Number(thbMonthly) || 0),
        SGD: Math.max(0, Number(sgdMonthly) || 0),
      },
      annualFees: {
        MMK: mmk * 10,
        USD: (Number(usdMonthly) || 0) * 10,
        THB: (Number(thbMonthly) || 0) * 10,
        SGD: (Number(sgdMonthly) || 0) * 10,
      },
      regionOverrides: publishedForTier?.regionOverrides ?? [],
      featureFlags: {
        ...(publishedForTier?.featureFlags ?? {
          includedTxPerMonth: BILLING_TIERS[draftTier].includedTxPerMonth,
          fifoInventory: true,
          makerChecker: draftTier === 'pro' || draftTier === 'enterprise',
          doubleEntryGl: draftTier === 'pro' || draftTier === 'enterprise',
          multiWarehouse: draftTier === 'pro' || draftTier === 'enterprise',
          customApiWebhooks: draftTier === 'enterprise',
          ssoRetention: draftTier === 'enterprise',
          prioritySupport: draftTier === 'pro' || draftTier === 'enterprise',
        }),
        maxProducts: Math.max(1, Number(maxProducts) || 100),
        maxUsers: Math.max(1, Number(maxUsers) || 1),
      },
      commissionBps: Math.max(0, Number(commissionBps) || 0),
      flatTxFeeMmk: Math.max(0, Number(flatTxFeeMmk) || 0),
      durationDays: Math.max(1, Math.min(3650, Number(durationDays) || 30)),
      policy,
      effectiveAtMs: Date.parse(effectiveDate) || Date.now() + 30 * 86_400_000,
      scheduledPublishAtMs: null,
      impactReviewedAtMs: null,
      impactReviewedBy: null,
      impactSummary: null,
      approvalRef: null,
      approvedAtMs: null,
      approvedBy: null,
      changeSummary,
      rollbackFromVersionId: null,
      createdBy: actor,
      createdAtMs: Date.now(),
      publishedAtMs: null,
    };
  }, [
    previewVersionId,
    versions,
    draftTier,
    label,
    mmkMonthly,
    usdMonthly,
    thbMonthly,
    sgdMonthly,
    commissionBps,
    flatTxFeeMmk,
    maxProducts,
    maxUsers,
    durationDays,
    policy,
    effectiveDate,
    changeSummary,
    publishedForTier,
    actor,
  ]);

  const impact = useMemo(
    () =>
      previewPricingChangeImpact({
        candidate: candidateForPreview,
        tenants,
        negotiatedPrices,
        currentPublishedVersion: publishedForTier,
        volumeByTenantId,
      }),
    [candidateForPreview, tenants, negotiatedPrices, publishedForTier, volumeByTenantId],
  );

  const handleCreateDraft = async () => {
    setFeedback(null);
    if (!changeSummary.trim() || changeSummary.trim().length < 5) {
      setFeedback({ type: 'err', msg: 'Please enter a brief Change Summary (at least 5 characters) for audit history.' });
      return;
    }
    const mmk = Math.max(0, Number(mmkMonthly) || 0);
    const usd = Math.max(0, Number(usdMonthly) || 0);
    const thb = Math.max(0, Number(thbMonthly) || 0);
    const sgd = Math.max(0, Number(sgdMonthly) || 0);
    const res = createDraftPricingVersion(versions, {
      tier: draftTier,
      label: label.trim() || undefined,
      monthlyFees: { MMK: mmk, USD: usd, THB: thb, SGD: sgd },
      annualFees: { MMK: mmk * 10, USD: usd * 10, THB: thb * 10, SGD: sgd * 10 },
      maxProducts: Number(maxProducts) || 100,
      maxUsers: Number(maxUsers) || 1,
      durationDays: Number(durationDays) || (draftTier === 'free' ? 14 : 30),
      commissionBps: Number(commissionBps) || 0,
      flatTxFeeMmk: Number(flatTxFeeMmk) || 0,
      policy,
      effectiveAtMs: Date.parse(effectiveDate) || Date.now() + 30 * 86_400_000,
      changeSummary,
      createdBy: actor,
    });
    setBusyId('create_draft');
    try {
      if (onPersistDraft) await onPersistDraft(res.created, res.audit);
      onVersionsChange(res.versions);
      onAuditAppend(res.audit);
      setPreviewVersionId(res.created.versionId);
      setLabel('');
      setChangeSummary('');
      setFeedback({
        type: 'ok',
        msg: `Saved immutable draft ${res.created.label}. Next step: click "Preview Impact" in the table below.`,
      });
    } catch (err) {
      setFeedback({ type: 'err', msg: err instanceof Error ? err.message : 'Could not persist pricing draft.' });
    } finally {
      setBusyId(null);
    }
  };

  const handleRestoreBaselineAsDraft = async () => {
    setFeedback(null);
    const res = restoreBaselineAsNewDraft(versions, {
      tier: draftTier,
      actor,
      effectiveAtMs: Date.parse(effectiveDate) || Date.now() + 30 * 86_400_000,
    });
    setBusyId('restore_baseline');
    try {
      if (onPersistDraft) await onPersistDraft(res.created, res.audit);
      onVersionsChange(res.versions);
      onAuditAppend(res.audit);
      setPreviewVersionId(res.created.versionId);
      setFeedback({
        type: 'ok',
        msg: `Restored baseline ${BILLING_TIERS[draftTier].label} defaults as new draft (${res.created.versionId}). Published versions & invoices were not modified.`,
      });
    } catch (err) {
      setFeedback({ type: 'err', msg: err instanceof Error ? err.message : 'Could not create baseline draft.' });
    } finally {
      setBusyId(null);
    }
  };

  const handleRecordImpactPreview = async (v: PricingPlanVersion) => {
    setFeedback(null);
    setPreviewVersionId(v.versionId);
    const computed = previewPricingChangeImpact({
      candidate: v,
      tenants,
      negotiatedPrices,
      currentPublishedVersion: getPublishedVersion(versions, v.tier),
      volumeByTenantId,
    });
    const res = recordPricingImpactReview(versions, {
      versionId: v.versionId,
      impact: computed,
      actor,
    });
    if (!res.ok) {
      setFeedback({ type: 'err', msg: res.error });
      return;
    }
    setBusyId(v.versionId);
    try {
      if (onPersistTransition) {
        await onPersistTransition(res.reviewed, res.audit, [
          'status',
          'impactReviewedAtMs',
          'impactReviewedBy',
          'impactSummaryJson',
        ]);
      }
      onVersionsChange(res.versions);
      onAuditAppend(res.audit);
      setFeedback({
        type: 'ok',
        msg: `Impact review recorded for ${v.label} (${computed.affectedTenantsCount} affected, ${computed.grandfatheredTenantsCount} locked). Ready for Approval.`,
      });
    } catch (err) {
      setFeedback({ type: 'err', msg: err instanceof Error ? err.message : 'Could not record impact review.' });
    } finally {
      setBusyId(null);
    }
  };

  const handleApprove = async (v: PricingPlanVersion) => {
    setFeedback(null);
    const res = approvePricingVersion(versions, {
      versionId: v.versionId,
      actor,
      approvalRef,
    });
    if (!res.ok) {
      setFeedback({ type: 'err', msg: res.error });
      return;
    }
    setBusyId(v.versionId);
    try {
      if (onPersistTransition) {
        await onPersistTransition(res.approved, res.audit, [
          'status',
          'approvalRef',
          'approvedAtMs',
          'approvedBy',
        ]);
      }
      onVersionsChange(res.versions);
      onAuditAppend(res.audit);
      setFeedback({
        type: 'ok',
        msg: `Approved ${v.label} (ref: ${res.approved.approvalRef}). Now ready to Schedule or Publish.`,
      });
    } catch (err) {
      setFeedback({ type: 'err', msg: err instanceof Error ? err.message : 'Could not approve version.' });
    } finally {
      setBusyId(null);
    }
  };

  const handleSchedule = async (v: PricingPlanVersion) => {
    setFeedback(null);
    const targetMs = Math.max(v.effectiveAtMs, Date.now() + 86_400_000);
    const res = schedulePricingVersion(versions, {
      versionId: v.versionId,
      scheduledPublishAtMs: targetMs,
      actor,
      approvalRef,
    });
    if (!res.ok) {
      setFeedback({ type: 'err', msg: res.error });
      return;
    }
    setBusyId(v.versionId);
    try {
      if (onPersistTransition) {
        await onPersistTransition(res.scheduled, res.audit, [
          'status',
          'scheduledPublishAtMs',
          'effectiveAtMs',
          'approvalRef',
        ]);
      }
      onVersionsChange(res.versions);
      onAuditAppend(res.audit);
      const preview = previewPricingChangeImpact({ candidate: res.scheduled, tenants, negotiatedPrices });
      if (preview.noticesToSend.length > 0) {
        const existingKeys = new Set(notices.map((n) => n.noticeId));
        const fresh = preview.noticesToSend.filter((n) => !existingKeys.has(n.noticeId));
        if (fresh.length > 0) {
          onNoticesChange([
            ...fresh.map((n) => ({
              ...n,
              status: n.status === 'grandfathered' ? ('grandfathered' as const) : ('notified' as const),
              notifiedAtMs: Date.now(),
            })),
            ...notices,
          ]);
        }
      }
      setFeedback({
        type: 'ok',
        msg: `Scheduled ${v.label} for ${new Date(targetMs).toISOString().slice(0, 10)} and queued ${preview.noticesToSend.length} tenant notice(s).`,
      });
    } catch (err) {
      setFeedback({ type: 'err', msg: err instanceof Error ? err.message : 'Could not schedule version.' });
    } finally {
      setBusyId(null);
    }
  };

  const handlePublish = async (v: PricingPlanVersion) => {
    setFeedback(null);
    const res = publishPricingVersion(versions, {
      versionId: v.versionId,
      actor,
      approvalRef,
    });
    if (!res.ok) {
      setFeedback({ type: 'err', msg: res.error });
      return;
    }
    const createdSnapshots = buildTenantPriceSnapshotsForPublish({
      published: res.published,
      tenants,
      negotiatedPrices,
    });
    setBusyId(v.versionId);
    try {
      if (onPersistPublish) {
        await onPersistPublish({
          published: res.published,
          archivedVersionId: res.archivedVersionId,
          audit: res.audit,
          snapshots: createdSnapshots,
        });
      }
      onVersionsChange(res.versions);
      onAuditAppend(res.audit);
      onSnapshotsAppend?.(createdSnapshots);
      const preview = previewPricingChangeImpact({ candidate: res.published, tenants, negotiatedPrices });
      if (preview.noticesToSend.length > 0) {
        const existingKeys = new Set(notices.map((n) => n.noticeId));
        const fresh = preview.noticesToSend.filter((n) => !existingKeys.has(n.noticeId));
        if (fresh.length > 0) {
          onNoticesChange([
            ...fresh.map((n) => ({
              ...n,
              status: n.status === 'grandfathered' ? ('grandfathered' as const) : ('notified' as const),
              notifiedAtMs: Date.now(),
            })),
            ...notices,
          ]);
        }
      }
      setFeedback({
        type: 'ok',
        msg: `Published ${res.published.label}. Locked ${createdSnapshots.length} tenant snapshot(s); prior version archived read-only.`,
      });
    } catch (err) {
      setFeedback({ type: 'err', msg: err instanceof Error ? err.message : 'Could not publish version.' });
    } finally {
      setBusyId(null);
    }
  };

  const handleRollback = async (v: PricingPlanVersion) => {
    setFeedback(null);
    const res = rollbackPricingVersion(versions, {
      targetVersionId: v.versionId,
      actor,
      reason: rollbackReason,
    });
    if (!res.ok) {
      setFeedback({ type: 'err', msg: res.error });
      return;
    }
    setBusyId(v.versionId);
    try {
      if (onPersistDraft) await onPersistDraft(res.created, res.audit);
      onVersionsChange(res.versions);
      onAuditAppend(res.audit);
      setPreviewVersionId(res.created.versionId);
      setFeedback({
        type: 'ok',
        msg: `Created rollback draft ${res.created.label} from ${v.versionId}. Complete Preview Impact → Approve → Publish to activate.`,
      });
    } catch (err) {
      setFeedback({ type: 'err', msg: err instanceof Error ? err.message : 'Could not create rollback draft.' });
    } finally {
      setBusyId(null);
    }
  };

  const handleConfirmDiscardDraft = async () => {
    if (!discardTarget) return;
    setFeedback(null);
    const res = discardDraftPricingVersion(versions, {
      versionId: discardTarget.versionId,
      actor,
      reason: discardReason,
    });
    if (!res.ok) {
      setFeedback({ type: 'err', msg: res.error });
      setDiscardTarget(null);
      return;
    }
    setBusyId(discardTarget.versionId);
    try {
      if (onPersistDeleteDraft) {
        await onPersistDeleteDraft(discardTarget.versionId, res.audit);
      }
      onVersionsChange(res.versions);
      onAuditAppend(res.audit);
      if (previewVersionId === discardTarget.versionId) setPreviewVersionId(null);
      if (detailVersion?.versionId === discardTarget.versionId) setDetailVersion(null);
      setFeedback({
        type: 'ok',
        msg: `Discarded unpublished draft "${discardTarget.label}". Active subscriptions, published snapshots, and historical invoices remain unchanged.`,
      });
      setDiscardTarget(null);
      setDiscardReason('');
    } catch (err) {
      setFeedback({ type: 'err', msg: err instanceof Error ? err.message : 'Could not discard draft version.' });
    } finally {
      setBusyId(null);
    }
  };

  const handleTopRestoreAsNewDraft = async () => {
    const target = rollbackCandidates.find((v) => v.versionId === effectiveRollbackTargetId);
    if (!target) {
      setFeedback({ type: 'err', msg: 'Select a prior published or archived version to restore as a new draft.' });
      return;
    }
    if (!rollbackReason.trim()) {
      setFeedback({ type: 'err', msg: 'Please enter a Rollback note before restoring a version as a new draft.' });
      return;
    }
    await handleRollback(target);
  };

  const handleAddCoupon = () => {
    setFeedback(null);
    const code = couponCode.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '');
    if (code.length < 3) {
      setFeedback({ type: 'err', msg: 'Coupon code must be at least 3 alphanumeric characters.' });
      return;
    }
    if (coupons.some((c) => c.code === code)) {
      setFeedback({ type: 'err', msg: `Coupon code ${code} already exists.` });
      return;
    }
    const created: PricingCoupon = {
      code,
      label: couponLabel.trim() || `${code} Promo`,
      discountType: couponType,
      discountValue: Math.max(1, Number(couponValue) || 1),
      currency: couponCurrency,
      eligibleTiers: ['basic', 'pro', 'enterprise'],
      maxRedemptions: Math.max(1, Number(couponMaxRedemptions) || 10),
      usedCount: 0,
      expiresAtMs: Date.parse(couponExpiry) || Date.now() + 90 * 86_400_000,
      active: true,
      createdBy: actor,
      createdAtMs: Date.now(),
    };
    onCouponsChange([created, ...coupons]);
    onAuditAppend({
      id: `pa_cpn_${Date.now().toString(36)}`,
      action: 'COUPON_CREATED',
      actor,
      versionId: null,
      summary: `Created coupon ${code} (${couponType === 'percent' ? `${created.discountValue}%` : formatBillingCurrency(created.discountValue, created.currency)})`,
      occurredAtMs: Date.now(),
    });
    setCouponCode('');
    setCouponLabel('');
    setFeedback({ type: 'ok', msg: `Coupon ${code} created.` });
  };

  const handleAddNegotiated = () => {
    setFeedback(null);
    const tenant = tenants.find((t) => t.tenant_id === negTenantId);
    if (!tenant) {
      setFeedback({ type: 'err', msg: 'Please select a valid tenant for negotiated pricing.' });
      return;
    }
    if (!negContractRef.trim()) {
      setFeedback({ type: 'err', msg: 'Contract reference is required.' });
      return;
    }
    const monthlyFee = Math.max(0, Number(negMonthlyFee) || 0);
    const rec: TenantNegotiatedPrice = {
      tenantId: tenant.tenant_id,
      businessName: tenant.business_name,
      tier: tenant.tier,
      currency: negCurrency,
      monthlyFee,
      annualFee: monthlyFee * 10,
      commissionBps: Math.max(0, Math.min(2500, Number(negCommissionBps) || 0)),
      flatTxFee: 0,
      contractRef: negContractRef.trim(),
      validFromMs: Date.now(),
      validUntilMs: Date.now() + 365 * 86_400_000,
      approvedBy: actor,
      notes: negNotes.trim(),
    };
    onNegotiatedPricesChange([rec, ...negotiatedPrices.filter((n) => n.tenantId !== tenant.tenant_id)]);
    onAuditAppend({
      id: `pa_neg_${Date.now().toString(36)}`,
      action: 'NEGOTIATED_PRICE_SAVED',
      actor,
      versionId: null,
      summary: `Saved Enterprise contract ${rec.contractRef} for ${tenant.business_name} (${formatBillingCurrency(rec.monthlyFee, rec.currency)}/mo)`,
      occurredAtMs: Date.now(),
    });
    setFeedback({ type: 'ok', msg: `Custom contract saved for ${tenant.business_name}.` });
  };

  return (
    <div className="space-y-4">
      {/* Strict Workflow Governance Bar */}
      <div className="bg-slate-900 text-white rounded-xl px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs">
        <div className="flex flex-wrap items-center gap-2 font-medium">
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-slate-800 border border-slate-700">1. Draft</span>
          <ArrowRight className="w-3.5 h-3.5 text-slate-400" />
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-sky-900/70 border border-sky-700 text-sky-100">2. Preview Impact</span>
          <ArrowRight className="w-3.5 h-3.5 text-slate-400" />
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-indigo-900/70 border border-indigo-700 text-indigo-100">3. Approve</span>
          <ArrowRight className="w-3.5 h-3.5 text-slate-400" />
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-emerald-900/70 border border-emerald-700 text-emerald-100">4. Publish</span>
        </div>
        <div className="text-[11px] text-slate-300 flex items-center gap-1.5">
          <Lock className="w-3.5 h-3.5 text-emerald-400" />
          Historical versions &amp; issued invoices are immutable. Rollback creates a new draft version.
        </div>
      </div>

      {/* Sub-section bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 bg-white border border-slate-200 rounded-xl p-2">
        <div className="flex flex-wrap gap-1">
          {([
            { id: 'versions', label: `Plan Versions (${versions.length})`, icon: TrendingUp },
            { id: 'snapshots', label: `Locked Snapshots (${snapshots.length})`, icon: Lock },
            { id: 'coupons', label: `Coupons (${coupons.length})`, icon: Tag },
            { id: 'enterprise', label: `Custom Enterprise (${negotiatedPrices.length})`, icon: Users },
            { id: 'notices', label: `Price Notices (${notices.length})`, icon: CalendarClock },
            { id: 'audit', label: `Audit Trail (${auditLog.length})`, icon: History },
          ] as const).map((item) => {
            const Icon = item.icon;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setSection(item.id)}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg cursor-pointer ${
                  section === item.id ? 'bg-teal-700 text-white' : 'text-slate-600 hover:bg-slate-100'
                }`}
              >
                <Icon className="w-3.5 h-3.5" />
                <span>{item.label}</span>
              </button>
            );
          })}
        </div>
        <button
          type="button"
          disabled={busyId === 'restore_baseline'}
          onClick={() => void handleRestoreBaselineAsDraft()}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-teal-800 bg-teal-50 border border-teal-200 hover:bg-teal-100 disabled:opacity-50 rounded-lg cursor-pointer"
        >
          <RotateCcw className="w-3.5 h-3.5" />
          <span>{busyId === 'restore_baseline' ? 'Creating Draft...' : 'Restore Baseline as New Draft'}</span>
        </button>
      </div>

      {feedback && (
        <div
          className={`flex items-start gap-2 p-3 rounded-xl border text-xs ${
            feedback.type === 'ok'
              ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
              : 'bg-red-50 border-red-200 text-red-800'
          }`}
        >
          {feedback.type === 'ok' ? (
            <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5 text-emerald-700" />
          ) : (
            <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-red-700" />
          )}
          <span>{feedback.msg}</span>
        </div>
      )}

      {/* ================================================================= */}
      {/* 1. PLAN VERSIONS + DRAFT FORM + IMPACT PREVIEW                    */}
      {/* ================================================================= */}
      {section === 'versions' && (
        <div className="space-y-4">
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
            {/* Upgraded Create New Pricing Draft Form */}
            <div className="lg:col-span-7 bg-white border border-slate-200 rounded-xl p-4 space-y-3 text-xs">
              <div className="flex items-center justify-between">
                <h3 className="text-sm font-semibold text-slate-900">Create New Pricing Draft</h3>
                <span className="text-[11px] text-slate-500">All changes enter Draft → Impact → Approve → Publish</span>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5">
                <label className="space-y-1">
                  <span className="text-[11px] text-slate-500">Tier</span>
                  <select
                    value={draftTier}
                    onChange={(e) => syncFormToTier(e.target.value as BillingTier)}
                    className="w-full px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded-lg"
                  >
                    {BILLING_TIER_ORDER.map((t) => (
                      <option key={t} value={t}>
                        {BILLING_TIERS[t].label}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="space-y-1 col-span-1 sm:col-span-2">
                  <span className="text-[11px] text-slate-500">Version Label</span>
                  <input
                    type="text"
                    maxLength={60}
                    value={label}
                    onChange={(e) => setLabel(e.target.value)}
                    placeholder={`e.g. ${BILLING_TIERS[draftTier].label} Q1 2027`}
                    className="w-full px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded-lg"
                  />
                </label>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                <label className="space-y-1">
                  <span className="text-[11px] text-slate-500">MMK / cycle</span>
                  <input type="number" min="0" value={mmkMonthly} onChange={(e) => { setMmkMonthly(e.target.value); setPreviewVersionId(null); }} className="w-full px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded-lg font-mono" />
                </label>
                <label className="space-y-1">
                  <span className="text-[11px] text-slate-500">USD / cycle</span>
                  <input type="number" min="0" step="0.01" value={usdMonthly} onChange={(e) => { setUsdMonthly(e.target.value); setPreviewVersionId(null); }} className="w-full px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded-lg font-mono" />
                </label>
                <label className="space-y-1">
                  <span className="text-[11px] text-slate-500">THB / cycle</span>
                  <input type="number" min="0" step="0.01" value={thbMonthly} onChange={(e) => { setThbMonthly(e.target.value); setPreviewVersionId(null); }} className="w-full px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded-lg font-mono" />
                </label>
                <label className="space-y-1">
                  <span className="text-[11px] text-slate-500">SGD / cycle</span>
                  <input type="number" min="0" step="0.01" value={sgdMonthly} onChange={(e) => { setSgdMonthly(e.target.value); setPreviewVersionId(null); }} className="w-full px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded-lg font-mono" />
                </label>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5">
                <label className="space-y-1">
                  <span className="text-[11px] text-slate-500">Commission (bps)</span>
                  <input type="number" min="0" max="2500" value={commissionBps} onChange={(e) => setCommissionBps(e.target.value)} className="w-full px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded-lg font-mono" />
                </label>
                <label className="space-y-1">
                  <span className="text-[11px] text-slate-500">Flat Fee (MMK)</span>
                  <input type="number" min="0" value={flatTxFeeMmk} onChange={(e) => setFlatTxFeeMmk(e.target.value)} className="w-full px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded-lg font-mono" />
                </label>
                <label className="space-y-1">
                  <span className="text-[11px] text-slate-500">Max Products (SKU)</span>
                  <input type="number" min="1" max="1000000" value={maxProducts} onChange={(e) => setMaxProducts(e.target.value)} className="w-full px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded-lg font-mono" />
                </label>
                <label className="space-y-1">
                  <span className="text-[11px] text-slate-500">Max Staff</span>
                  <input type="number" min="1" max="10000" value={maxUsers} onChange={(e) => setMaxUsers(e.target.value)} className="w-full px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded-lg font-mono" />
                </label>
                <label className="space-y-1">
                  <span className="text-[11px] text-slate-500">Cycle Duration (days)</span>
                  <input type="number" min="1" max="3650" value={durationDays} onChange={(e) => setDurationDays(e.target.value)} className="w-full px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded-lg font-mono" />
                </label>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                <label className="space-y-1">
                  <span className="text-[11px] text-slate-500">Effective Date</span>
                  <input type="date" value={effectiveDate} onChange={(e) => setEffectiveDate(e.target.value)} className="w-full px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded-lg" />
                </label>
                <label className="space-y-1 sm:col-span-2">
                  <span className="text-[11px] text-slate-500">Price Change Policy</span>
                  <select
                    value={policy}
                    onChange={(e) => { setPolicy(e.target.value as PriceChangePolicy); setPreviewVersionId(null); }}
                    className="w-full px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded-lg"
                  >
                    <option value="NEW_CUSTOMERS_ONLY">New Customers Only</option>
                    <option value="EXISTING_AT_RENEWAL">Existing at Next Renewal</option>
                    <option value="GRANDFATHER">Grandfather Pricing</option>
                    <option value="SCHEDULED">Scheduled Price Change</option>
                  </select>
                </label>
              </div>

              <label className="block space-y-1">
                <span className="text-[11px] text-slate-500">Change Summary (required for audit log)</span>
                <textarea
                  rows={2}
                  maxLength={400}
                  value={changeSummary}
                  onChange={(e) => setChangeSummary(e.target.value)}
                  placeholder="Describe why prices, limits, or cycle duration are changing..."
                  className="w-full px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded-lg"
                />
              </label>

              <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                <span className="text-[11px] text-slate-500">
                  {PRICE_CHANGE_POLICY_META[policy].description}
                </span>
                <button
                  type="button"
                  disabled={busyId === 'create_draft'}
                  onClick={() => void handleCreateDraft()}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white bg-teal-700 hover:bg-teal-800 disabled:opacity-50 rounded-lg cursor-pointer"
                >
                  <Plus className="w-3.5 h-3.5" />
                  {busyId === 'create_draft' ? 'Saving Draft...' : 'Save Pricing Draft'}
                </button>
              </div>
            </div>

            {/* Financial Impact Preview + Approval Ref */}
            <div className="lg:col-span-5 bg-white border border-slate-200 rounded-xl p-4 space-y-3 text-xs">
              <div className="flex items-center justify-between">
                <h3 className="text-sm font-semibold text-slate-900 flex items-center gap-1.5">
                  <FileCheck2 className="w-4 h-4 text-teal-700" />
                  <span>Financial Impact Preview</span>
                </h3>
                <span className="px-2 py-0.5 text-[10px] font-semibold rounded border bg-slate-50 text-slate-600 border-slate-200 capitalize">
                  {impact.tier}
                </span>
              </div>

              <div className="grid grid-cols-2 gap-2.5">
                <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg">
                  <div className="text-[11px] text-slate-500">Affected Tenants</div>
                  <div className="text-xl font-semibold font-mono text-slate-900 mt-0.5">
                    {impact.affectedTenantsCount}{' '}
                    <span className="text-xs font-normal text-slate-500">/ {impact.totalTierTenants}</span>
                  </div>
                </div>
                <div className="p-3 bg-emerald-50/60 border border-emerald-200 rounded-lg">
                  <div className="text-[11px] text-emerald-800">Grandfathered / Locked</div>
                  <div className="text-xl font-semibold font-mono text-emerald-900 mt-0.5">
                    {impact.grandfatheredTenantsCount}
                  </div>
                </div>
              </div>

              <div className="space-y-2 p-3 bg-slate-50 border border-slate-200 rounded-lg font-mono">
                <div className="flex justify-between">
                  <span className="text-slate-600 font-sans">Current Tier MRR</span>
                  <span className="font-medium text-slate-900">
                    {formatBillingCurrency(impact.currentMonthlyRevenueMmk, 'MMK')}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-600 font-sans">Projected Tier MRR</span>
                  <span className="font-semibold text-teal-800">
                    {formatBillingCurrency(impact.projectedMonthlyRevenueMmk, 'MMK')}
                  </span>
                </div>
                <div className="pt-2 border-t border-slate-200 space-y-1.5">
                  <div className="flex justify-between text-[11px] text-slate-500 font-sans">
                    <span>
                      Commission Rate ({impact.currentCommissionBps} → {impact.projectedCommissionBps} bps ·{' '}
                      {impact.currentFlatFeeMmk} → {impact.projectedFlatFeeMmk} Ks/tx)
                    </span>
                    <span className="font-mono">
                      Vol: {formatBillingCurrency(impact.totalTierVolumeMmk, 'MMK')} ({impact.totalTierTxCount} tx)
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-slate-600 font-sans">Current Commission Revenue</span>
                    <span className="font-medium text-slate-900">
                      {formatBillingCurrency(impact.currentCommissionRevenueMmk, 'MMK')}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-slate-600 font-sans">Projected Commission Revenue</span>
                    <span className="font-semibold text-sky-800">
                      {formatBillingCurrency(impact.projectedCommissionRevenueMmk, 'MMK')}
                    </span>
                  </div>
                  <div className="flex justify-between text-[11px]">
                    <span className="text-slate-500 font-sans">Commission Delta</span>
                    <span
                      className={
                        impact.commissionDeltaMmk > 0
                          ? 'text-emerald-700 font-semibold'
                          : impact.commissionDeltaMmk < 0
                            ? 'text-rose-700 font-semibold'
                            : 'text-slate-600'
                      }
                    >
                      {impact.commissionDeltaMmk >= 0 ? '+' : ''}
                      {formatBillingCurrency(impact.commissionDeltaMmk, 'MMK')}
                    </span>
                  </div>
                </div>
                <div className="pt-2 border-t border-slate-200 flex justify-between">
                  <span className="text-slate-700 font-sans font-medium">Total Revenue (MRR + Comm)</span>
                  <span className="font-semibold text-slate-900">
                    {formatBillingCurrency(impact.projectedTotalRevenueMmk, 'MMK')}
                  </span>
                </div>
                <div className="flex justify-between text-[11px]">
                  <span className="text-slate-600 font-sans">Net Monthly MRR Delta</span>
                  <span
                    className={`font-semibold ${
                      impact.monthlyDeltaMmk > 0
                        ? 'text-emerald-700'
                        : impact.monthlyDeltaMmk < 0
                          ? 'text-rose-700'
                          : 'text-slate-600'
                    }`}
                  >
                    {impact.monthlyDeltaMmk >= 0 ? '+' : ''}
                    {formatBillingCurrency(impact.monthlyDeltaMmk, 'MMK')} ({impact.monthlyDeltaPct >= 0 ? '+' : ''}
                    {impact.monthlyDeltaPct}%)
                  </span>
                </div>
              </div>

              <label className="block space-y-1">
                <span className="text-[11px] text-slate-500">Approval Reference (required for Step 3 Approve)</span>
                <input
                  type="text"
                  maxLength={80}
                  value={approvalRef}
                  onChange={(e) => setApprovalRef(e.target.value)}
                  className="w-full px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded-lg font-mono"
                />
              </label>

              <div className="text-[11px] text-slate-600">
                Policy: <strong>{PRICE_CHANGE_POLICY_META[impact.policy].label}</strong> ·{' '}
                {impact.noticesToSend.length} notice(s) generated on publish/schedule.
              </div>
            </div>
          </div>

          {/* Version History Table */}
          <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3">
              <div>
                <h3 className="text-xs font-semibold text-slate-900">Immutable Pricing Version History</h3>
                <p className="text-[11px] text-slate-500">
                  Drafts can be discarded before approval. Published &amp; Archived versions are locked forever.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2 text-[11px]">
                <span className="text-slate-500 font-medium">Rollback Note:</span>
                <select
                  aria-label="Version to restore"
                  value={effectiveRollbackTargetId}
                  onChange={(e) => setRollbackTargetId(e.target.value)}
                  className="px-2 py-1 bg-slate-50 border border-slate-200 rounded text-[11px] max-w-[200px]"
                >
                  {rollbackCandidates.map((c) => (
                    <option key={c.versionId} value={c.versionId}>
                      {c.label} ({c.status})
                    </option>
                  ))}
                </select>
                <input
                  type="text"
                  maxLength={240}
                  value={rollbackReason}
                  onChange={(e) => setRollbackReason(e.target.value)}
                  placeholder="Enter rollback reason..."
                  className="px-2 py-1 bg-slate-50 border border-slate-200 rounded text-[11px] w-52"
                />
                <button
                  type="button"
                  disabled={!effectiveRollbackTargetId || busyId === effectiveRollbackTargetId}
                  onClick={() => void handleTopRestoreAsNewDraft()}
                  className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-semibold text-indigo-800 bg-indigo-50 border border-indigo-200 hover:bg-indigo-100 disabled:opacity-50 rounded cursor-pointer"
                >
                  <RotateCcw className="w-3 h-3" />
                  Restore as New Draft
                </button>
              </div>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead className="bg-slate-50 border-b border-slate-200 text-slate-500 text-[11px]">
                  <tr>
                    <th className="text-left px-3 py-2 font-medium">Version</th>
                    <th className="text-left px-3 py-2 font-medium">Tier</th>
                    <th className="text-left px-3 py-2 font-medium">Workflow Stage</th>
                    <th className="text-right px-3 py-2 font-medium">MMK / USD / THB / SGD</th>
                    <th className="text-right px-3 py-2 font-medium">Limits &amp; Cycle</th>
                    <th className="text-left px-3 py-2 font-medium">Policy</th>
                    <th className="text-right px-3 py-2 font-medium">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {versions.map((v) => {
                    const canDiscard = v.status === 'draft' || v.status === 'impact_reviewed';
                    return (
                      <tr key={v.versionId} className="hover:bg-slate-50">
                        <td className="px-3 py-2">
                          <div className="font-semibold text-slate-900">{v.label}</div>
                          <div className="text-[10px] font-mono text-slate-400">
                            {v.versionId}
                            {v.rollbackFromVersionId ? ` · rb:${v.rollbackFromVersionId}` : ''}
                          </div>
                        </td>
                        <td className="px-3 py-2 capitalize text-slate-700">{v.tier}</td>
                        <td className="px-3 py-2">
                          <span className={`px-2 py-0.5 text-[10px] font-semibold rounded border uppercase whitespace-nowrap ${VERSION_BADGE[v.status]}`}>
                            {STATUS_LABEL[v.status]}
                          </span>
                        </td>
                        <td className="px-3 py-2 text-right font-mono text-[11px] text-slate-700 whitespace-nowrap">
                          <div className="font-semibold text-slate-900">{formatBillingCurrency(v.monthlyFees.MMK, 'MMK')}</div>
                          <div className="text-slate-500">
                            {formatBillingCurrency(v.monthlyFees.USD, 'USD')} · {formatBillingCurrency(v.monthlyFees.THB, 'THB')} · {formatBillingCurrency(v.monthlyFees.SGD, 'SGD')}
                          </div>
                        </td>
                        <td className="px-3 py-2 text-right font-mono text-[11px] text-slate-600 whitespace-nowrap">
                          <div>{v.featureFlags.maxProducts.toLocaleString()} SKU · {v.featureFlags.maxUsers} staff</div>
                          <div>{v.durationDays}d · {(v.commissionBps / 100).toFixed(2)}% comm</div>
                        </td>
                        <td className="px-3 py-2 text-[11px] text-slate-600">
                          {PRICE_CHANGE_POLICY_META[v.policy].label}
                        </td>
                        <td className="px-3 py-2 text-right whitespace-nowrap">
                          <div className="inline-flex items-center gap-1">
                            <button
                              type="button"
                              onClick={() => setDetailVersion(v)}
                              className="inline-flex items-center gap-1 px-2 py-1 text-[10px] font-semibold text-slate-700 bg-white border border-slate-200 hover:bg-slate-100 rounded cursor-pointer"
                              title="View full version details"
                            >
                              <Eye className="w-3 h-3" />
                              View Details
                            </button>
                            {v.status === 'draft' && (
                              <button
                                type="button"
                                disabled={busyId === v.versionId}
                                onClick={() => void handleRecordImpactPreview(v)}
                                className="px-2.5 py-1 text-[10px] font-semibold text-sky-900 bg-sky-50 border border-sky-200 hover:bg-sky-100 rounded cursor-pointer"
                              >
                                Preview Impact
                              </button>
                            )}
                            {v.status === 'impact_reviewed' && (
                              <button
                                type="button"
                                disabled={busyId === v.versionId}
                                onClick={() => void handleApprove(v)}
                                className="px-2.5 py-1 text-[10px] font-semibold text-indigo-900 bg-indigo-50 border border-indigo-200 hover:bg-indigo-100 rounded cursor-pointer"
                              >
                                Approve
                              </button>
                            )}
                            {v.status === 'approved' && (
                              <>
                                <button
                                  type="button"
                                  disabled={busyId === v.versionId}
                                  onClick={() => void handleSchedule(v)}
                                  className="px-2 py-1 text-[10px] font-semibold text-amber-800 bg-amber-50 border border-amber-200 hover:bg-amber-100 rounded cursor-pointer"
                                >
                                  Schedule
                                </button>
                                <button
                                  type="button"
                                  disabled={busyId === v.versionId}
                                  onClick={() => void handlePublish(v)}
                                  className="px-2.5 py-1 text-[10px] font-semibold text-white bg-teal-700 hover:bg-teal-800 rounded cursor-pointer"
                                >
                                  Publish
                                </button>
                              </>
                            )}
                            {v.status === 'scheduled' && (
                              <button
                                type="button"
                                disabled={busyId === v.versionId}
                                onClick={() => void handlePublish(v)}
                                className="px-2.5 py-1 text-[10px] font-semibold text-white bg-teal-700 hover:bg-teal-800 rounded cursor-pointer"
                              >
                                Publish Now
                              </button>
                            )}
                            {v.status === 'published' && (
                              <span className="inline-flex items-center gap-1 text-[10px] font-semibold text-emerald-700 px-1.5 py-1">
                                <ShieldCheck className="w-3 h-3" /> Active
                              </span>
                            )}
                            {v.status === 'archived' && (
                              <button
                                type="button"
                                disabled={busyId === v.versionId}
                                onClick={() => void handleRollback(v)}
                                className="inline-flex items-center gap-1 px-2 py-1 text-[10px] font-semibold text-indigo-800 bg-indigo-50 border border-indigo-200 hover:bg-indigo-100 rounded cursor-pointer"
                              >
                                <RotateCcw className="w-3 h-3" />
                                Restore Draft
                              </button>
                            )}
                            {canDiscard && (
                              <button
                                type="button"
                                disabled={busyId === v.versionId}
                                onClick={() => {
                                  setDiscardTarget(v);
                                  setDiscardReason('');
                                }}
                                className="inline-flex items-center gap-1 px-2 py-1 text-[10px] font-semibold text-rose-700 bg-rose-50 border border-rose-200 hover:bg-rose-100 rounded cursor-pointer"
                                title="Discard unpublished draft"
                              >
                                <Trash2 className="w-3 h-3" />
                                Discard
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>

          {/* Read-only Gateway Adapter Registry */}
          <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-2.5">
            <h3 className="text-xs font-semibold text-slate-900">
              Independent Payment Gateway Adapters (Server-Side Credentials Only)
            </h3>
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs">
              {Object.values(BILLING_GATEWAY_ADAPTERS).map((gw) => (
                <div key={gw.id} className="p-3 bg-slate-50 border border-slate-200 rounded-lg space-y-1">
                  <div className="flex items-center justify-between">
                    <span className="font-semibold text-slate-900">{gw.displayName}</span>
                    <span className="text-[10px] font-mono text-teal-700">{gw.serverEnvPrefix}*</span>
                  </div>
                  <div className="text-[11px] text-slate-500">{gw.regionLabel}</div>
                  <div className="text-[10px] font-mono text-slate-600 pt-1">
                    Currencies: {gw.supportedCurrencies.join(', ')}
                    <br />
                    Sig: {gw.webhookSignatureHeader} · Idemp: {gw.idempotencyHeader}
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* ================================================================= */}
      {/* 2. IMMUTABLE PER-TENANT LOCKED PRICE SNAPSHOTS                    */}
      {/* ================================================================= */}
      {section === 'snapshots' && (
        <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
          <div className="px-4 py-3 border-b border-slate-200 flex items-center justify-between text-xs">
            <h3 className="font-semibold text-slate-900">Per-Tenant Locked Contract Price Snapshots</h3>
            <span className="text-[11px] text-slate-500">Created automatically on Publish — immutable forever</span>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="bg-slate-50 border-b border-slate-200 text-slate-500 text-[11px]">
                <tr>
                  <th className="text-left px-3 py-2 font-medium">Tenant ID</th>
                  <th className="text-left px-3 py-2 font-medium">Version</th>
                  <th className="text-left px-3 py-2 font-medium">Tier</th>
                  <th className="text-right px-3 py-2 font-medium">Locked Fee</th>
                  <th className="text-right px-3 py-2 font-medium">Comm.</th>
                  <th className="text-left px-3 py-2 font-medium">Policy</th>
                  <th className="text-left px-3 py-2 font-medium">Grandfathered</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 font-mono text-[11px]">
                {snapshots.map((s) => (
                  <tr key={s.snapshotId}>
                    <td className="px-3 py-2 text-slate-900 font-semibold">{s.tenantId}</td>
                    <td className="px-3 py-2 text-slate-600">{s.versionId}</td>
                    <td className="px-3 py-2 capitalize font-sans">{s.tier}</td>
                    <td className="px-3 py-2 text-right font-semibold text-teal-800">{formatBillingCurrency(s.lockedFee, s.currency)}</td>
                    <td className="px-3 py-2 text-right">{(s.lockedCommissionBps / 100).toFixed(2)}%</td>
                    <td className="px-3 py-2 font-sans text-slate-600">{PRICE_CHANGE_POLICY_META[s.policy].label}</td>
                    <td className="px-3 py-2 font-sans">{s.grandfathered ? 'Locked' : 'New Rate'}</td>
                  </tr>
                ))}
                {snapshots.length === 0 && (
                  <tr>
                    <td colSpan={7} className="px-3 py-8 text-center text-slate-400 font-sans">
                      Publish an approved pricing version to record immutable per-tenant locked price snapshots.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* ================================================================= */}
      {/* 3. COUPONS & DISCOUNTS                                            */}
      {/* ================================================================= */}
      {section === 'coupons' && (
        <div className="space-y-4">
          <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-3 text-xs">
            <h3 className="text-sm font-semibold text-slate-900">Create Promotional Coupon</h3>
            <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-2">
              <input value={couponCode} onChange={(e) => setCouponCode(e.target.value)} placeholder="CODE (e.g. LAUNCH20)" className="px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded-lg font-mono uppercase" />
              <input value={couponLabel} onChange={(e) => setCouponLabel(e.target.value)} placeholder="Label" className="px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded-lg" />
              <select value={couponType} onChange={(e) => setCouponType(e.target.value as 'percent' | 'fixed')} className="px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded-lg">
                <option value="percent">Percent %</option>
                <option value="fixed">Fixed Amount</option>
              </select>
              <input type="number" min="1" value={couponValue} onChange={(e) => setCouponValue(e.target.value)} className="px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded-lg font-mono" />
              <select value={couponCurrency} onChange={(e) => setCouponCurrency(e.target.value as BillingDisplayCurrency)} className="px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded-lg">
                {(['MMK', 'USD', 'THB', 'SGD'] as const).map((c) => <option key={c} value={c}>{c}</option>)}
              </select>
              <input type="number" min="1" value={couponMaxRedemptions} onChange={(e) => setCouponMaxRedemptions(e.target.value)} title="Max redemptions" className="px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded-lg font-mono" />
              <input type="date" value={couponExpiry} onChange={(e) => setCouponExpiry(e.target.value)} className="px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded-lg" />
            </div>
            <button type="button" onClick={handleAddCoupon} className="inline-flex items-center gap-1.5 px-3 py-1.5 font-semibold text-white bg-teal-700 hover:bg-teal-800 rounded-lg cursor-pointer">
              <Plus className="w-3.5 h-3.5" /> Add Coupon
            </button>
          </div>

          <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
            <table className="w-full text-xs">
              <thead className="bg-slate-50 border-b border-slate-200 text-slate-500 text-[11px]">
                <tr>
                  <th className="text-left px-3 py-2 font-medium">Code</th>
                  <th className="text-left px-3 py-2 font-medium">Discount</th>
                  <th className="text-left px-3 py-2 font-medium">Tiers</th>
                  <th className="text-left px-3 py-2 font-medium">Redemptions</th>
                  <th className="text-left px-3 py-2 font-medium">Expires</th>
                  <th className="text-right px-3 py-2 font-medium">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {coupons.map((c) => (
                  <tr key={c.code}>
                    <td className="px-3 py-2 font-mono font-semibold text-slate-900">{c.code}</td>
                    <td className="px-3 py-2 font-mono text-teal-800">
                      {c.discountType === 'percent' ? `${c.discountValue}%` : formatBillingCurrency(c.discountValue, c.currency)}
                    </td>
                    <td className="px-3 py-2 capitalize text-slate-600">{c.eligibleTiers.join(', ')}</td>
                    <td className="px-3 py-2 font-mono">{c.usedCount} / {c.maxRedemptions}</td>
                    <td className="px-3 py-2 font-mono text-slate-600">{new Date(c.expiresAtMs).toISOString().slice(0, 10)}</td>
                    <td className="px-3 py-2 text-right">
                      <button
                        type="button"
                        onClick={() => {
                          onCouponsChange(coupons.map((row) => (row.code === c.code ? { ...row, active: !row.active } : row)));
                          onAuditAppend({
                            id: `pa_ct_${Date.now().toString(36)}`,
                            action: 'COUPON_TOGGLED',
                            actor,
                            versionId: null,
                            summary: `${c.active ? 'Paused' : 'Activated'} coupon ${c.code}`,
                            occurredAtMs: Date.now(),
                          });
                        }}
                        className={`px-2 py-0.5 text-[10px] font-semibold rounded border cursor-pointer ${
                          c.active ? 'bg-emerald-50 text-emerald-800 border-emerald-200' : 'bg-slate-100 text-slate-600 border-slate-200'
                        }`}
                      >
                        {c.active ? 'Active' : 'Paused'}
                      </button>
                    </td>
                  </tr>
                ))}
                {coupons.length === 0 && (
                  <tr><td colSpan={6} className="px-3 py-6 text-center text-slate-400">No promotional coupons configured.</td></tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* ================================================================= */}
      {/* 4. CUSTOM ENTERPRISE NEGOTIATED PRICING                           */}
      {/* ================================================================= */}
      {section === 'enterprise' && (
        <div className="space-y-4">
          <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-3 text-xs">
            <h3 className="text-sm font-semibold text-slate-900">Assign Custom Enterprise Contract Rate</h3>
            <div className="grid grid-cols-1 sm:grid-cols-3 lg:grid-cols-6 gap-2">
              <select value={negTenantId} onChange={(e) => setNegTenantId(e.target.value)} className="px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded-lg sm:col-span-2">
                {tenants.map((t) => (
                  <option key={t.tenant_id} value={t.tenant_id}>
                    {t.business_name} ({t.tier})
                  </option>
                ))}
              </select>
              <input value={negContractRef} onChange={(e) => setNegContractRef(e.target.value)} placeholder="Contract Ref" className="px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded-lg font-mono" />
              <select value={negCurrency} onChange={(e) => setNegCurrency(e.target.value as BillingDisplayCurrency)} className="px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded-lg">
                {(['MMK', 'USD', 'THB', 'SGD'] as const).map((c) => <option key={c} value={c}>{c}</option>)}
              </select>
              <input type="number" min="0" value={negMonthlyFee} onChange={(e) => setNegMonthlyFee(e.target.value)} placeholder="Monthly fee" className="px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded-lg font-mono" />
              <input type="number" min="0" max="2500" value={negCommissionBps} onChange={(e) => setNegCommissionBps(e.target.value)} placeholder="Comm bps" className="px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded-lg font-mono" />
            </div>
            <div className="flex flex-wrap gap-2 items-center">
              <input value={negNotes} onChange={(e) => setNegNotes(e.target.value)} placeholder="Contract notes" className="flex-1 min-w-[200px] px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded-lg" />
              <button type="button" onClick={handleAddNegotiated} className="px-3 py-1.5 font-semibold text-white bg-teal-700 hover:bg-teal-800 rounded-lg cursor-pointer">
                Save Contract Override
              </button>
            </div>
          </div>

          <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
            <table className="w-full text-xs">
              <thead className="bg-slate-50 border-b border-slate-200 text-slate-500 text-[11px]">
                <tr>
                  <th className="text-left px-3 py-2 font-medium">Tenant</th>
                  <th className="text-left px-3 py-2 font-medium">Contract Ref</th>
                  <th className="text-right px-3 py-2 font-medium">Monthly Fee</th>
                  <th className="text-right px-3 py-2 font-medium">Comm.</th>
                  <th className="text-left px-3 py-2 font-medium">Valid Until</th>
                  <th className="text-left px-3 py-2 font-medium">Approved By</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {negotiatedPrices.map((n) => (
                  <tr key={n.contractRef}>
                    <td className="px-3 py-2 font-medium text-slate-900">{n.businessName}</td>
                    <td className="px-3 py-2 font-mono text-slate-600">{n.contractRef}</td>
                    <td className="px-3 py-2 text-right font-mono font-semibold text-teal-800">{formatBillingCurrency(n.monthlyFee, n.currency)}</td>
                    <td className="px-3 py-2 text-right font-mono">{(n.commissionBps / 100).toFixed(2)}%</td>
                    <td className="px-3 py-2 font-mono text-slate-600">{new Date(n.validUntilMs).toISOString().slice(0, 10)}</td>
                    <td className="px-3 py-2 text-slate-600">{n.approvedBy}</td>
                  </tr>
                ))}
                {negotiatedPrices.length === 0 && (
                  <tr><td colSpan={6} className="px-3 py-6 text-center text-slate-400">No custom Enterprise contracts assigned.</td></tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* ================================================================= */}
      {/* 5. PRICE CHANGE NOTICES                                           */}
      {/* ================================================================= */}
      {section === 'notices' && (
        <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
          <table className="w-full text-xs">
            <thead className="bg-slate-50 border-b border-slate-200 text-slate-500 text-[11px]">
              <tr>
                <th className="text-left px-3 py-2 font-medium">Tenant</th>
                <th className="text-left px-3 py-2 font-medium">Version</th>
                <th className="text-right px-3 py-2 font-medium">Current</th>
                <th className="text-right px-3 py-2 font-medium">New</th>
                <th className="text-left px-3 py-2 font-medium">Effective</th>
                <th className="text-left px-3 py-2 font-medium">Status</th>
                <th className="text-right px-3 py-2 font-medium">Acceptance</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {notices.map((n) => (
                <tr key={n.noticeId}>
                  <td className="px-3 py-2 font-medium text-slate-900">{n.businessName}</td>
                  <td className="px-3 py-2 font-mono text-[11px] text-slate-500">{n.versionId}</td>
                  <td className="px-3 py-2 text-right font-mono">{formatBillingCurrency(n.currentFee, n.currency)}</td>
                  <td className="px-3 py-2 text-right font-mono font-semibold text-slate-900">{formatBillingCurrency(n.newFee, n.currency)}</td>
                  <td className="px-3 py-2 font-mono text-slate-600">{new Date(n.effectiveAtMs).toISOString().slice(0, 10)}</td>
                  <td className="px-3 py-2 uppercase text-[10px] font-semibold text-slate-700">{n.status}</td>
                  <td className="px-3 py-2 text-right">
                    {n.status === 'notified' ? (
                      <button
                        type="button"
                        onClick={() => {
                          onNoticesChange(
                            notices.map((row) =>
                              row.noticeId === n.noticeId
                                ? { ...row, status: 'accepted', acceptedAtMs: Date.now(), acceptedBy: actor }
                                : row,
                            ),
                          );
                          onAuditAppend({
                            id: `pa_acc_${Date.now().toString(36)}`,
                            action: 'NOTICE_ACCEPTED',
                            actor,
                            versionId: n.versionId,
                            summary: `Recorded acceptance for ${n.businessName} (${n.versionId})`,
                            occurredAtMs: Date.now(),
                          });
                        }}
                        className="px-2 py-1 text-[10px] font-semibold text-teal-800 bg-teal-50 border border-teal-200 rounded cursor-pointer"
                      >
                        Mark Accepted
                      </button>
                    ) : (
                      <span className="text-[11px] text-slate-400">{n.acceptedBy || '—'}</span>
                    )}
                  </td>
                </tr>
              ))}
              {notices.length === 0 && (
                <tr><td colSpan={7} className="px-3 py-6 text-center text-slate-400">No price change notices queued yet. Schedule or publish an approved version to generate notices.</td></tr>
              )}
            </tbody>
          </table>
        </div>
      )}

      {/* ================================================================= */}
      {/* 6. APPEND-ONLY PRICING AUDIT LOG                                  */}
      {/* ================================================================= */}
      {section === 'audit' && (
        <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
          <table className="w-full text-xs">
            <thead className="bg-slate-50 border-b border-slate-200 text-slate-500 text-[11px]">
              <tr>
                <th className="text-left px-3 py-2 font-medium">Timestamp</th>
                <th className="text-left px-3 py-2 font-medium">Action</th>
                <th className="text-left px-3 py-2 font-medium">Actor</th>
                <th className="text-left px-3 py-2 font-medium">Summary</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {auditLog.map((entry) => (
                <tr key={entry.id}>
                  <td className="px-3 py-2 font-mono text-[11px] text-slate-500 whitespace-nowrap">
                    {new Date(entry.occurredAtMs).toISOString().replace('T', ' ').slice(0, 19)}
                  </td>
                  <td className="px-3 py-2 font-mono text-[10px] font-semibold text-teal-800">{entry.action}</td>
                  <td className="px-3 py-2 text-slate-700">{entry.actor}</td>
                  <td className="px-3 py-2 text-slate-700">{entry.summary}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* ================================================================= */}
      {/* VIEW DETAILS SLIDE-OVER DRAWER                                    */}
      {/* ================================================================= */}
      {detailVersion && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/40 flex justify-end"
          onClick={() => setDetailVersion(null)}
        >
          <div
            className="w-full max-w-lg bg-white h-full shadow-2xl flex flex-col border-l border-slate-200"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-5 py-4 border-b border-slate-200 flex items-start justify-between gap-3">
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="text-sm font-semibold text-slate-900">{detailVersion.label}</h3>
                  <span className={`px-2 py-0.5 text-[10px] font-semibold rounded border uppercase ${VERSION_BADGE[detailVersion.status]}`}>
                    {STATUS_LABEL[detailVersion.status]}
                  </span>
                </div>
                <div className="text-[11px] font-mono text-slate-500 mt-0.5">
                  {detailVersion.versionId} · v{detailVersion.versionNumber}
                  {detailVersion.rollbackFromVersionId ? ` · Rolled back from ${detailVersion.rollbackFromVersionId}` : ''}
                </div>
              </div>
              <button
                type="button"
                onClick={() => setDetailVersion(null)}
                className="p-1 text-slate-400 hover:text-slate-700 rounded cursor-pointer"
                aria-label="Close details"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-5 space-y-4 text-xs">
              <div className="grid grid-cols-2 gap-3">
                <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg">
                  <div className="text-[11px] text-slate-500">Tier</div>
                  <div className="font-semibold text-slate-900 capitalize mt-0.5">{BILLING_TIERS[detailVersion.tier].label}</div>
                </div>
                <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg">
                  <div className="text-[11px] text-slate-500">Policy</div>
                  <div className="font-semibold text-slate-900 mt-0.5">{PRICE_CHANGE_POLICY_META[detailVersion.policy].label}</div>
                  <div className="text-[10px] text-slate-500 mt-0.5">{PRICE_CHANGE_POLICY_META[detailVersion.policy].description}</div>
                </div>
              </div>

              <div className="border border-slate-200 rounded-lg overflow-hidden">
                <div className="px-3 py-2 bg-slate-50 border-b border-slate-200 font-semibold text-slate-800 text-[11px]">
                  All Currency Prices
                </div>
                <table className="w-full text-[11px] font-mono">
                  <thead className="text-slate-500 border-b border-slate-100">
                    <tr>
                      <th className="text-left px-3 py-1.5 font-medium">Currency</th>
                      <th className="text-right px-3 py-1.5 font-medium">Per Cycle ({detailVersion.durationDays}d)</th>
                      <th className="text-right px-3 py-1.5 font-medium">Annual</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {(['MMK', 'USD', 'THB', 'SGD'] as const).map((cur) => (
                      <tr key={cur}>
                        <td className="px-3 py-1.5 font-semibold text-slate-700">{cur}</td>
                        <td className="px-3 py-1.5 text-right text-slate-900">{formatBillingCurrency(detailVersion.monthlyFees[cur], cur)}</td>
                        <td className="px-3 py-1.5 text-right text-slate-600">{formatBillingCurrency(detailVersion.annualFees[cur], cur)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5">
                <div className="p-2.5 bg-slate-50 border border-slate-200 rounded-lg">
                  <div className="text-[10px] text-slate-500">Max SKU</div>
                  <div className="font-mono font-semibold text-slate-900 mt-0.5">{detailVersion.featureFlags.maxProducts.toLocaleString()}</div>
                </div>
                <div className="p-2.5 bg-slate-50 border border-slate-200 rounded-lg">
                  <div className="text-[10px] text-slate-500">Max Staff</div>
                  <div className="font-mono font-semibold text-slate-900 mt-0.5">{detailVersion.featureFlags.maxUsers.toLocaleString()}</div>
                </div>
                <div className="p-2.5 bg-slate-50 border border-slate-200 rounded-lg col-span-2 sm:col-span-1">
                  <div className="text-[10px] text-slate-500">Cycle Days</div>
                  <div className="font-mono font-semibold text-slate-900 mt-0.5">{detailVersion.durationDays} days</div>
                </div>
              </div>

              <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg space-y-1.5 font-mono text-[11px]">
                <div className="flex justify-between">
                  <span className="font-sans text-slate-500">Commission</span>
                  <span className="font-semibold text-slate-900">
                    {detailVersion.commissionBps} bps ({(detailVersion.commissionBps / 100).toFixed(2)}%) + {formatBillingCurrency(detailVersion.flatTxFeeMmk, 'MMK')} flat
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="font-sans text-slate-500">Effective Date</span>
                  <span className="text-slate-900">{new Date(detailVersion.effectiveAtMs).toISOString().slice(0, 10)}</span>
                </div>
                {detailVersion.scheduledPublishAtMs && (
                  <div className="flex justify-between">
                    <span className="font-sans text-slate-500">Scheduled Publish</span>
                    <span className="text-amber-800">{new Date(detailVersion.scheduledPublishAtMs).toISOString().slice(0, 10)}</span>
                  </div>
                )}
                <div className="flex justify-between">
                  <span className="font-sans text-slate-500">Approval Ref</span>
                  <span className="text-slate-900">{detailVersion.approvalRef || '—'}</span>
                </div>
              </div>

              <div className="space-y-1">
                <div className="text-[11px] font-semibold text-slate-700">Change Summary</div>
                <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg text-slate-700 whitespace-pre-wrap">
                  {detailVersion.changeSummary || 'No summary provided.'}
                </div>
              </div>

              {detailVersion.impactSummary && (
                <div className="p-3 bg-sky-50/70 border border-sky-200 rounded-lg space-y-1 text-[11px]">
                  <div className="font-semibold text-sky-900">Recorded Financial Impact Review</div>
                  <div className="text-sky-800 font-mono">
                    Affected: {detailVersion.impactSummary.affectedTenantsCount} · Locked: {detailVersion.impactSummary.grandfatheredTenantsCount} · Delta:{' '}
                    {detailVersion.impactSummary.monthlyDeltaMmk >= 0 ? '+' : ''}
                    {formatBillingCurrency(detailVersion.impactSummary.monthlyDeltaMmk, 'MMK')} ({detailVersion.impactSummary.monthlyDeltaPct}%)
                  </div>
                  {detailVersion.impactReviewedBy && detailVersion.impactReviewedAtMs && (
                    <div className="text-[10px] text-sky-700">
                      Reviewed by {detailVersion.impactReviewedBy} on {new Date(detailVersion.impactReviewedAtMs).toISOString().replace('T', ' ').slice(0, 19)} UTC
                    </div>
                  )}
                </div>
              )}

              <div className="border-t border-slate-200 pt-3 space-y-1.5 text-[11px]">
                <div className="flex justify-between gap-2">
                  <span className="text-slate-500">Created By / At</span>
                  <span className="font-mono text-slate-800 text-right">
                    {detailVersion.createdBy} · {new Date(detailVersion.createdAtMs).toISOString().replace('T', ' ').slice(0, 19)} UTC
                  </span>
                </div>
                {detailVersion.approvedBy && detailVersion.approvedAtMs && (
                  <div className="flex justify-between gap-2">
                    <span className="text-slate-500">Approved By / At</span>
                    <span className="font-mono text-slate-800 text-right">
                      {detailVersion.approvedBy} · {new Date(detailVersion.approvedAtMs).toISOString().replace('T', ' ').slice(0, 19)} UTC
                    </span>
                  </div>
                )}
                <div className="flex justify-between gap-2">
                  <span className="text-slate-500">Published By / At</span>
                  <span className="font-mono text-slate-800 text-right">
                    {detailVersion.publishedAtMs
                      ? `${detailVersion.publishedBy || 'system'} · ${new Date(detailVersion.publishedAtMs).toISOString().replace('T', ' ').slice(0, 19)} UTC`
                      : 'Not yet published'}
                  </span>
                </div>
              </div>
            </div>

            <div className="px-5 py-3.5 bg-slate-50 border-t border-slate-200 flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                {(detailVersion.status === 'draft' || detailVersion.status === 'impact_reviewed') && (
                  <button
                    type="button"
                    onClick={() => {
                      setDiscardTarget(detailVersion);
                      setDiscardReason('');
                    }}
                    className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-semibold text-rose-700 bg-rose-50 border border-rose-200 hover:bg-rose-100 rounded-lg cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    Discard Draft
                  </button>
                )}
                {(detailVersion.status === 'archived' || detailVersion.status === 'published') && (
                  <button
                    type="button"
                    disabled={busyId === detailVersion.versionId}
                    onClick={() => {
                      const target = detailVersion;
                      setDetailVersion(null);
                      void handleRollback(target);
                    }}
                    className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-semibold text-indigo-800 bg-indigo-50 border border-indigo-200 hover:bg-indigo-100 rounded-lg cursor-pointer"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                    Restore as New Draft
                  </button>
                )}
              </div>
              <button
                type="button"
                onClick={() => setDetailVersion(null)}
                className="px-3.5 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-100 rounded-lg cursor-pointer"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ================================================================= */}
      {/* CONFIRM DISCARD UNPUBLISHED DRAFT MODAL                           */}
      {/* ================================================================= */}
      {discardTarget && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4"
          onClick={() => setDiscardTarget(null)}
        >
          <div
            className="w-full max-w-md bg-white border border-slate-200 rounded-xl shadow-xl overflow-hidden text-xs"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between">
              <h3 className="text-sm font-semibold text-slate-900 flex items-center gap-2">
                <Trash2 className="w-4 h-4 text-rose-600" />
                Discard Unpublished Draft
              </h3>
              <button
                type="button"
                onClick={() => setDiscardTarget(null)}
                className="text-slate-400 hover:text-slate-700 cursor-pointer"
                aria-label="Cancel discard"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-5 space-y-3">
              <p className="text-slate-700">
                Permanently discard <strong>{discardTarget.label}</strong>{' '}
                <span className="font-mono text-[11px] text-slate-500">({discardTarget.versionId})</span> from stage{' '}
                <strong className="uppercase">{STATUS_LABEL[discardTarget.status]}</strong>?
              </p>
              <div className="p-3 bg-emerald-50 border border-emerald-200 rounded-lg text-[11px] text-emerald-900">
                This only removes an unpublished draft. Active subscriptions, published pricing snapshots, archived versions, and issued invoices are completely unaffected. An immutable <code>DRAFT_DISCARDED</code> audit entry will be recorded.
              </div>
              <label className="block space-y-1">
                <span className="text-[11px] text-slate-500">Discard reason (optional audit note)</span>
                <input
                  type="text"
                  maxLength={200}
                  value={discardReason}
                  onChange={(e) => setDiscardReason(e.target.value)}
                  placeholder="e.g. Superseded by revised Q2 pricing draft"
                  className="w-full px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded-lg"
                />
              </label>
            </div>
            <div className="px-5 py-3.5 bg-slate-50 border-t border-slate-200 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setDiscardTarget(null)}
                className="px-3 py-1.5 text-slate-700 bg-white border border-slate-200 hover:bg-slate-100 rounded-lg cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={busyId === discardTarget.versionId}
                onClick={() => void handleConfirmDiscardDraft()}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 font-semibold text-white bg-rose-600 hover:bg-rose-700 disabled:opacity-50 rounded-lg cursor-pointer"
              >
                <Trash2 className="w-3.5 h-3.5" />
                {busyId === discardTarget.versionId ? 'Discarding...' : 'Confirm Discard Draft'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
