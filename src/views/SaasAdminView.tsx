import { useMemo, useState } from 'react';
import {
  AlertTriangle,
  Ban,
  CalendarPlus,
  Check,
  Cloud,
  CloudOff,
  Copy,
  DatabaseBackup,
  Download,
  Eraser,
  FileSearch,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Trash2,
  UserCheck,
  X,
} from 'lucide-react';
import { useCriticalAction } from '../components/CriticalActionModal';
import { SessionSecuritySettingsCard } from '../components/SessionSecuritySettingsCard';
import { ResilienceMonitorPanel } from '../components/ResilienceMonitorPanel';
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
  DuplicateTenantEmailError,
  deleteSignupRequest,
  deleteTenantLicense,
  purgeTenantStoreData,
  renewTenantLicense,
  resetSaasPlansToDefault,
  saveSaasPlanConfig,
  saveTenantLicense,
  setTenantStatus,
  setTenantSyncEnabled,
  updateSignupRequestStatus,
} from '../services/saasService';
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
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = new Uint8Array(12);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  let suffix = '';
  for (let i = 0; i < bytes.length; i++) {
    suffix += alphabet[bytes[i] % alphabet.length];
  }
  return `store_${suffix.slice(0, 6)}_${suffix.slice(6)}`;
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
  const [tab, setTab] = useState<'tenants' | 'requests' | 'payments' | 'plans' | 'session_policy' | 'resilience'>('tenants');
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

  // Plan Customization Modal
  const [editingPlan, setEditingPlan] = useState<SaasPlanConfig | null>(null);
  const [planLabel, setPlanLabel] = useState('');
  const [planLabelMm, setPlanLabelMm] = useState('');
  const [planFee, setPlanFee] = useState('0');
  const [planMaxProducts, setPlanMaxProducts] = useState('200');
  const [planMaxUsers, setPlanMaxUsers] = useState('3');
  const [planDurationDays, setPlanDurationDays] = useState('14');
  const [planSummary, setPlanSummary] = useState('');
  const [savingPlan, setSavingPlan] = useState(false);
  const [resettingPlans, setResettingPlans] = useState(false);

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
            : `Created tenant license for ${storeName}.`,
      );
    } catch (err) {
      if (err instanceof DuplicateTenantEmailError) {
        setErrorMsg(err.message);
      } else {
        let detail = '';
        if (err instanceof Error) {
          try {
            const info = JSON.parse(err.message) as { error?: unknown };
            if (typeof info.error === 'string') {
              detail = info.error.replace(/[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/g, '[email]').slice(0, 180);
            }
          } catch {
            detail = err.message.slice(0, 180);
          }
        }
        setErrorMsg(detail ? `Failed to save tenant license: ${detail}` : 'Failed to save tenant license. Check the connection and Firestore permissions.');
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

  const handleDeleteLicense = async (lic: TenantLicense) => {
    const check = await confirmAction({
      severity: 'critical',
      title: `Delete License Record: ${lic.storeName}`,
      description: 'Permanently removes this tenant license record. Payment receipts remain archived, but plan limits and expiry rules will be cleared.',
      target: `${lic.storeName} (${lic.storeId})`,
      action: 'SAAS_DELETE_LICENSE',
      entity: 'tenantLicense',
      beforeAfter: `plan=${lic.plan}, status=${lic.status} → REMOVED`,
      requireKeyword: 'DELETE',
      confirmLabel: 'Delete License',
    });
    if (!check.confirmed) return;
    try {
      await deleteTenantLicense(lic.storeId, lic.ownerEmail);
      setFeedback(`Removed license record for ${lic.storeName}.`);
    } catch {
      setErrorMsg('Could not remove license record.');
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

  const openEditPlanModal = (p: SaasPlanConfig) => {
    setEditingPlan(p);
    setPlanLabel(p.label);
    setPlanLabelMm(p.labelMm);
    setPlanFee(String(p.monthlyFeeMmk));
    setPlanMaxProducts(String(p.maxProducts));
    setPlanMaxUsers(String(p.maxUsers));
    setPlanDurationDays(String(p.durationDays ?? (p.id === 'trial' ? 14 : 30)));
    setPlanSummary(p.summary);
    setErrorMsg('');
  };

  const handleSavePlan = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingPlan) return;
    const feeVal = Math.max(0, Math.round(Number(planFee) || 0));
    const skuVal = Math.max(1, Math.round(Number(planMaxProducts) || 100));
    const userVal = Math.max(1, Math.round(Number(planMaxUsers) || 1));
    const daysVal = Math.max(1, Math.min(3650, Math.round(Number(planDurationDays) || (editingPlan.id === 'trial' ? 14 : 30))));

    const check = await confirmAction({
      severity: 'warning',
      title: `Update Pricing Plan: ${editingPlan.label}`,
      description: 'Changes take effect immediately across new tenant sign-ups, approvals, renewals, and subscription lock screens. Existing active tenant licenses keep their current terms until renewed or edited.',
      target: `${editingPlan.id.toUpperCase()} Plan`,
      action: 'SAAS_UPDATE_PLAN',
      entity: 'saasPlan',
      beforeAfter: `fee=${editingPlan.monthlyFeeMmk}→${feeVal}, SKU=${editingPlan.maxProducts}→${skuVal}, staff=${editingPlan.maxUsers}→${userVal}, days=${editingPlan.durationDays ?? 30}→${daysVal}`,
      confirmLabel: 'Save Plan Changes',
    });
    if (!check.confirmed) return;

    setSavingPlan(true);
    setErrorMsg('');
    try {
      await saveSaasPlanConfig({
        id: editingPlan.id,
        label: planLabel,
        labelMm: planLabelMm,
        monthlyFeeMmk: feeVal,
        maxProducts: skuVal,
        maxUsers: userVal,
        durationDays: daysVal,
        summary: planSummary,
      });
      setFeedback(`Updated "${planLabel.trim() || editingPlan.label}" pricing plan.`);
      setEditingPlan(null);
    } catch {
      setErrorMsg('Could not save pricing plan. Please check values and try again.');
    } finally {
      setSavingPlan(false);
    }
  };

  const handleResetPlans = async () => {
    const check = await confirmAction({
      severity: 'warning',
      title: 'Reset All Pricing Plans to Defaults',
      description: 'Restores Trial (0 Ks, 14d), Starter (25,000 Ks), Business Pro (55,000 Ks), and Enterprise (95,000 Ks) back to their default prices and limits.',
      target: 'All 4 SaaS Pricing Plans',
      action: 'SAAS_RESET_PLANS',
      entity: 'saasPlan',
      beforeAfter: 'custom plans → default configuration',
      confirmLabel: 'Reset to Defaults',
    });
    if (!check.confirmed) return;

    setResettingPlans(true);
    setErrorMsg('');
    try {
      await resetSaasPlansToDefault();
      setFeedback('All pricing plans restored to default values.');
    } catch {
      setErrorMsg('Could not reset pricing plans.');
    } finally {
      setResettingPlans(false);
    }
  };

  return (
    <div className="space-y-5">
      {/* KPI Row */}
      <div className="grid grid-cols-2 lg:grid-cols-5 gap-4">
        <div className="bg-white border border-slate-200 rounded-xl p-4">
          <div className="text-xs text-slate-500">Total Rented Stores</div>
          <div className="text-2xl font-semibold text-slate-900 font-mono tabular-nums mt-1">
            {metrics.total}
          </div>
          <div className="text-[11px] text-slate-400 mt-0.5 font-mono">
            {metrics.syncAllowed} sync allowed
          </div>
        </div>
        <div className="bg-white border border-slate-200 rounded-xl p-4">
          <div className="text-xs text-slate-500">Active Paid</div>
          <div className="text-2xl font-semibold text-teal-700 font-mono tabular-nums mt-1">
            {metrics.activePaid}
          </div>
        </div>
        <div className="bg-white border border-slate-200 rounded-xl p-4">
          <div className="text-xs text-slate-500">On Free Trial</div>
          <div className="text-2xl font-semibold text-slate-800 font-mono tabular-nums mt-1">
            {metrics.trial}
          </div>
        </div>
        <div className="bg-white border border-slate-200 rounded-xl p-4">
          <div className="text-xs text-slate-500">Expiring / Blocked</div>
          <div className="text-2xl font-semibold text-amber-700 font-mono tabular-nums mt-1">
            {metrics.expiringSoon + metrics.blocked}
          </div>
        </div>
        <div className="bg-white border border-slate-200 rounded-xl p-4 col-span-2 lg:col-span-1">
          <div className="text-xs text-slate-500">Monthly Revenue (MRR)</div>
          <div className="text-xl font-semibold text-teal-700 font-mono tabular-nums mt-1">
            {formatMoney(metrics.mrr, 'MMK')}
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
            { id: 'requests', label: 'Sign-Up Requests', badge: metrics.pendingRequests },
            { id: 'payments', label: 'Rental Payments' },
            { id: 'plans', label: 'Pricing Plans' },
            { id: 'session_policy', label: 'Session Policy', badge: activeUserSessions.length },
            { id: 'resilience', label: 'Resilience & Load Test' },
          ] as { id: 'tenants' | 'requests' | 'payments' | 'plans' | 'session_policy' | 'resilience'; label: string; badge?: number }[]).map((tItem) => (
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
                              title={lic.status === 'suspended' ? 'Reactivate store' : 'Suspend store'}
                              className="p-1.5 text-slate-500 hover:text-amber-700 rounded cursor-pointer"
                            >
                              {lic.status === 'suspended' ? (
                                <UserCheck className="w-3.5 h-3.5 text-teal-700" />
                              ) : (
                                <Ban className="w-3.5 h-3.5" />
                              )}
                            </button>
                            <button
                              onClick={() => void handleDeleteLicense(lic)}
                              title="Remove license record"
                              className="p-1.5 text-slate-400 hover:text-red-600 rounded cursor-pointer"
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
        <div className="space-y-4">
          <div className="bg-white border border-slate-200 rounded-xl px-5 py-3.5 flex flex-wrap items-center justify-between gap-3 text-xs">
            <div className="text-slate-600">
              Customize plan names, monthly rental fees, SKU/staff limits, and cycle duration (days). Changes apply immediately across new trials, approvals, renewals, and lock screens.
            </div>
            <button
              type="button"
              disabled={resettingPlans}
              onClick={() => void handleResetPlans()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 disabled:opacity-50 rounded-lg cursor-pointer shrink-0"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              <span>{resettingPlans ? 'Resetting...' : 'Reset Defaults'}</span>
            </button>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            {activePlanList.map((p) => (
              <div key={p.id} className="bg-white border border-slate-200 rounded-xl p-5 flex flex-col justify-between gap-3">
                <div className="space-y-3">
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <div className="text-sm font-semibold text-slate-900">{p.label}</div>
                      <div className="text-xs text-slate-500">{p.labelMm}</div>
                    </div>
                    <span className="text-[10px] font-mono uppercase px-1.5 py-0.5 rounded bg-slate-100 text-slate-500">
                      {p.id}
                    </span>
                  </div>
                  <div className="text-2xl font-semibold font-mono tabular-nums text-teal-700">
                    {p.monthlyFeeMmk === 0 ? 'Free' : formatMoney(p.monthlyFeeMmk, 'MMK')}
                    {p.monthlyFeeMmk > 0 && (
                      <span className="text-xs font-sans font-normal text-slate-500"> / mo</span>
                    )}
                  </div>
                  <p className="text-xs text-slate-500 min-h-[32px]">{p.summary}</p>
                  <div className="pt-2 border-t border-slate-100 text-xs space-y-1 font-mono text-slate-700">
                    <div>Max Products: {p.maxProducts.toLocaleString()}</div>
                    <div>Max Staff Users: {p.maxUsers}</div>
                    <div>Duration: {p.durationDays ?? (p.id === 'trial' ? 14 : 30)} days</div>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => openEditPlanModal(p)}
                  className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-medium text-teal-800 bg-teal-50 border border-teal-200 hover:bg-teal-100 rounded-lg transition-colors cursor-pointer"
                >
                  <Pencil className="w-3.5 h-3.5" />
                  <span>Edit Plan</span>
                </button>
              </div>
            ))}
          </div>
        </div>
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
          onForceReleaseUser={async (targetUid) => {
            await adminReleaseUserSession(targetUid);
          }}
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
      {/* Edit Pricing Plan Modal */}
      {editingPlan && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <form
            onSubmit={handleSavePlan}
            className="w-full max-w-md bg-white border border-slate-200 rounded-xl overflow-hidden text-xs"
          >
            <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between">
              <h3 className="text-sm font-semibold text-slate-900">
                Edit Pricing Plan: <span className="uppercase text-teal-700">{editingPlan.id}</span>
              </h3>
              <button type="button" onClick={() => setEditingPlan(null)} className="cursor-pointer">
                <X className="w-4 h-4 text-slate-400" />
              </button>
            </div>
            <div className="p-5 space-y-3.5">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-slate-600 mb-1">Plan Name (English) *</label>
                  <input
                    required
                    maxLength={60}
                    value={planLabel}
                    onChange={(e) => setPlanLabel(e.target.value)}
                    className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg"
                  />
                </div>
                <div>
                  <label className="block text-slate-600 mb-1">Plan Name (Myanmar) *</label>
                  <input
                    required
                    maxLength={80}
                    value={planLabelMm}
                    onChange={(e) => setPlanLabelMm(e.target.value)}
                    className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg"
                  />
                </div>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-slate-600 mb-1">Monthly Fee (MMK)</label>
                  <input
                    required
                    type="number"
                    min={0}
                    max={100000000}
                    value={planFee}
                    onChange={(e) => setPlanFee(e.target.value)}
                    className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg font-mono"
                  />
                </div>
                <div>
                  <label className="block text-slate-600 mb-1">Duration (Days)</label>
                  <input
                    required
                    type="number"
                    min={1}
                    max={3650}
                    value={planDurationDays}
                    onChange={(e) => setPlanDurationDays(e.target.value)}
                    className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg font-mono"
                  />
                </div>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-slate-600 mb-1">Max Products (SKU)</label>
                  <input
                    required
                    type="number"
                    min={1}
                    max={1000000}
                    value={planMaxProducts}
                    onChange={(e) => setPlanMaxProducts(e.target.value)}
                    className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg font-mono"
                  />
                </div>
                <div>
                  <label className="block text-slate-600 mb-1">Max Staff Users</label>
                  <input
                    required
                    type="number"
                    min={1}
                    max={10000}
                    value={planMaxUsers}
                    onChange={(e) => setPlanMaxUsers(e.target.value)}
                    className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg font-mono"
                  />
                </div>
              </div>
              <div>
                <label className="block text-slate-600 mb-1">Summary Description</label>
                <textarea
                  rows={2}
                  maxLength={240}
                  value={planSummary}
                  onChange={(e) => setPlanSummary(e.target.value)}
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg"
                />
              </div>
              {editingPlan.id === 'trial' && (
                <p className="text-[11px] text-amber-800 bg-amber-50 border border-amber-200 rounded-lg p-2.5">
                  New trial sign-ups automatically inherit these Max Products, Max Staff Users, and Duration Days limits.
                </p>
              )}
            </div>
            <div className="px-5 py-3.5 bg-slate-50 border-t border-slate-200 flex justify-end gap-2">
              <button type="button" onClick={() => setEditingPlan(null)} className="px-3 py-2 text-slate-600 cursor-pointer">
                Cancel
              </button>
              <button
                type="submit"
                disabled={savingPlan}
                className="px-4 py-2 font-medium text-white bg-teal-700 hover:bg-teal-800 disabled:opacity-60 rounded-lg cursor-pointer"
              >
                {savingPlan ? 'Saving...' : 'Save Plan'}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
