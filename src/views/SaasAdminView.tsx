import { useMemo, useState } from 'react';
import {
  Ban,
  CalendarPlus,
  Check,
  Copy,
  Download,
  Pencil,
  Plus,
  Search,
  Trash2,
  UserCheck,
  X,
} from 'lucide-react';
import { useCriticalAction } from '../components/CriticalActionModal';
import {
  PAYMENT_METHOD_LABELS,
  exportToCsv,
  formatMoney,
  formatTimestamp,
  todayIsoDate,
} from '../lib/format';
import {
  SAAS_PLANS,
  SAAS_PLAN_LIST,
  daysUntilExpiry,
  formatDateShort,
  getEffectiveLicenseStatus,
} from '../lib/saas';
import {
  deleteTenantLicense,
  renewTenantLicense,
  saveTenantLicense,
  setTenantStatus,
} from '../services/saasService';
import type {
  SubscriptionPlan,
  SubscriptionStatus,
  TenantLicense,
  TenantPayment,
} from '../types/erp';

interface SaasAdminViewProps {
  licenses: TenantLicense[];
  payments: TenantPayment[];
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

export function SaasAdminView({ licenses, payments }: SaasAdminViewProps) {
  const confirmAction = useCriticalAction();
  const [tab, setTab] = useState<'tenants' | 'payments' | 'plans'>('tenants');
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | SubscriptionStatus>('all');
  const [copiedLink, setCopiedLink] = useState(false);
  const [feedback, setFeedback] = useState('');
  const [errorMsg, setErrorMsg] = useState('');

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

  const metrics = useMemo(() => {
    let activePaid = 0;
    let trial = 0;
    let expiringSoon = 0;
    let blocked = 0;
    let mrr = 0;

    for (const lic of licenses) {
      const eff = getEffectiveLicenseStatus(lic);
      const days = daysUntilExpiry(lic.expiresAtMs);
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
    return { total: licenses.length, activePaid, trial, expiringSoon, blocked, mrr, collectedTotal };
  }, [licenses, payments]);

  const filteredLicenses = useMemo(() => {
    const q = search.trim().toLowerCase();
    return licenses
      .filter((l) => {
        const eff = getEffectiveLicenseStatus(l);
        if (statusFilter !== 'all' && eff !== statusFilter) return false;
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
    setStoreId('');
    setOwnerEmail('');
    setStoreName('');
    setContactPhone('');
    setPlan('starter');
    setStatus('active');
    setMonthlyFee(String(SAAS_PLANS.starter.monthlyFeeMmk));
    setMaxProducts(String(SAAS_PLANS.starter.maxProducts));
    setMaxUsers(String(SAAS_PLANS.starter.maxUsers));
    setExpiryDate(msToDateInput(Date.now() + 30 * 86400000));
    setNote('');
    setErrorMsg('');
    setFormOpen(true);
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
    setNote(lic.note ?? '');
    setErrorMsg('');
    setFormOpen(true);
  };

  const openRenewModal = (lic: TenantLicense) => {
    const nextPlan: SubscriptionPlan = lic.plan === 'trial' ? 'starter' : lic.plan;
    setRenewTarget(lic);
    setRenewPlan(nextPlan);
    setRenewMonths(1);
    setRenewAmount(String(SAAS_PLANS[nextPlan].monthlyFeeMmk));
    setRenewMethod('kbzpay');
    setRenewRef('');
    setRenewNote('');
    setErrorMsg('');
  };

  const handlePlanChange = (next: SubscriptionPlan) => {
    setPlan(next);
    setMonthlyFee(String(SAAS_PLANS[next].monthlyFeeMmk));
    setMaxProducts(String(SAAS_PLANS[next].maxProducts));
    setMaxUsers(String(SAAS_PLANS[next].maxUsers));
  };

  const handleSaveLicense = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!storeId.trim() || !ownerEmail.trim() || !storeName.trim()) return;
    const expMs = new Date(`${expiryDate}T23:59:59`).getTime();
    const safeExpMs = Number.isFinite(expMs) ? expMs : Date.now() + 30 * 86400000;

    if (editing) {
      const beforeSummary = `plan=${editing.plan}, status=${editing.status}, fee=${editing.monthlyFee}, maxSKU=${editing.maxProducts}, exp=${formatDateShort(editing.expiresAtMs)}`;
      const afterSummary = `plan=${plan}, status=${status}, fee=${Number(monthlyFee) || 0}, maxSKU=${Number(maxProducts) || 200}, exp=${formatDateShort(safeExpMs)}`;
      const check = await confirmAction({
        severity: 'critical',
        title: `Update Tenant License: ${editing.storeName}`,
        description: 'Modifying subscription plan, limits, status, or expiry date immediately affects live tenant access and billing.',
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
        storeId,
        ownerEmail,
        storeName,
        plan,
        status,
        monthlyFee: Number(monthlyFee) || 0,
        maxProducts: Number(maxProducts) || 200,
        maxUsers: Number(maxUsers) || 3,
        expiresAtMs: safeExpMs,
        contactPhone,
        note,
      });
      setFormOpen(false);
      setFeedback(
        editing
          ? `Updated license for ${storeName}.`
          : `Created tenant license for ${storeName}.`,
      );
    } catch {
      setErrorMsg('Failed to save tenant license. Verify Store ID format (alphanumeric/underscore/dash).');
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
      await deleteTenantLicense(lic.storeId);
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

  return (
    <div className="space-y-5">
      {/* KPI Row */}
      <div className="grid grid-cols-2 lg:grid-cols-5 gap-4">
        <div className="bg-white border border-slate-200 rounded-xl p-4">
          <div className="text-xs text-slate-500">Total Rented Stores</div>
          <div className="text-2xl font-semibold text-slate-900 font-mono tabular-nums mt-1">
            {metrics.total}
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
        <div className="flex gap-1">
          {([
            { id: 'tenants', label: 'Tenant Stores' },
            { id: 'payments', label: 'Rental Payments' },
            { id: 'plans', label: 'Pricing Plans' },
          ] as const).map((tItem) => (
            <button
              key={tItem.id}
              onClick={() => setTab(tItem.id)}
              className={`px-4 py-2.5 text-xs font-medium border-b-2 transition-colors cursor-pointer ${
                tab === tItem.id
                  ? 'border-teal-700 text-teal-800'
                  : 'border-transparent text-slate-500 hover:text-slate-900'
              }`}
            >
              {tItem.label}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-2 pb-2">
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
              onChange={(e) => setStatusFilter(e.target.value as 'all' | SubscriptionStatus)}
              className="px-2.5 py-1.5 bg-white border border-slate-200 rounded-lg"
            >
              <option value="all">All Status</option>
              <option value="active">Active</option>
              <option value="trial">Trial</option>
              <option value="expired">Expired</option>
              <option value="suspended">Suspended</option>
            </select>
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
                  <th className="text-right px-4 py-2.5 font-medium">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {filteredLicenses.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="px-4 py-12 text-center text-slate-400">
                      No rented tenant stores yet. When a new business owner signs in with Google, they automatically get a 14-day trial and appear here for you to manage.
                    </td>
                  </tr>
                ) : (
                  filteredLicenses.map((lic) => {
                    const eff = getEffectiveLicenseStatus(lic);
                    const days = daysUntilExpiry(lic.expiresAtMs);
                    return (
                      <tr key={lic.storeId} className="hover:bg-slate-50">
                        <td className="px-4 py-3">
                          <div className="font-medium text-slate-900">{lic.storeName}</div>
                          <div className="text-[11px] text-slate-500 font-mono">{lic.ownerEmail}</div>
                          <div className="text-[10px] text-slate-400 font-mono">
                            ID: {lic.storeId.slice(0, 14)}… {lic.contactPhone ? `· ${lic.contactPhone}` : ''}
                          </div>
                        </td>
                        <td className="px-4 py-3 font-medium text-slate-800">
                          {SAAS_PLANS[lic.plan]?.label ?? lic.plan}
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
                        <td className="px-4 py-3 text-right">
                          <div className="inline-flex items-center gap-1">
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
                  `nexora_rental_payments_${todayIsoDate()}.csv`,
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
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          {SAAS_PLAN_LIST.map((p) => (
            <div key={p.id} className="bg-white border border-slate-200 rounded-xl p-5 space-y-3">
              <div>
                <div className="text-sm font-semibold text-slate-900">{p.label}</div>
                <div className="text-xs text-slate-500">{p.labelMm}</div>
              </div>
              <div className="text-2xl font-semibold font-mono tabular-nums text-teal-700">
                {p.monthlyFeeMmk === 0 ? 'Free' : formatMoney(p.monthlyFeeMmk, 'MMK')}
                {p.monthlyFeeMmk > 0 && (
                  <span className="text-xs font-sans font-normal text-slate-500"> / mo</span>
                )}
              </div>
              <p className="text-xs text-slate-500">{p.summary}</p>
              <div className="pt-2 border-t border-slate-100 text-xs space-y-1 font-mono text-slate-700">
                <div>Max Products: {p.maxProducts.toLocaleString()}</div>
                <div>Max Staff Users: {p.maxUsers}</div>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Add / Edit Tenant Modal */}
      {formOpen && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <form
            onSubmit={handleSaveLicense}
            className="w-full max-w-lg bg-white border border-slate-200 rounded-xl overflow-hidden text-xs"
          >
            <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between">
              <h3 className="text-sm font-semibold text-slate-900">
                {editing ? `Edit Tenant: ${editing.storeName}` : 'Add / Pre-Approve Tenant'}
              </h3>
              <button type="button" onClick={() => setFormOpen(false)} className="cursor-pointer">
                <X className="w-4 h-4 text-slate-400" />
              </button>
            </div>
            <div className="p-5 grid grid-cols-1 sm:grid-cols-2 gap-3.5">
              <div className="sm:col-span-2">
                <label className="block text-slate-600 mb-1">Store ID (Firebase UID) *</label>
                <input
                  required
                  disabled={Boolean(editing)}
                  value={storeId}
                  onChange={(e) => setStoreId(e.target.value)}
                  placeholder="Copied from renter's screen"
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg font-mono disabled:opacity-60"
                />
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
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg font-mono"
                />
              </div>
              <div>
                <label className="block text-slate-600 mb-1">Plan</label>
                <select
                  value={plan}
                  onChange={(e) => handlePlanChange(e.target.value as SubscriptionPlan)}
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg"
                >
                  {SAAS_PLAN_LIST.map((p) => (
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
                <label className="block text-slate-600 mb-1">Note</label>
                <input
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg"
                />
              </div>
            </div>
            <div className="px-5 py-3.5 bg-slate-50 border-t border-slate-200 flex justify-end gap-2">
              <button type="button" onClick={() => setFormOpen(false)} className="px-3 py-2 text-slate-600 cursor-pointer">
                Cancel
              </button>
              <button
                type="submit"
                disabled={saving}
                className="px-4 py-2 font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-lg cursor-pointer"
              >
                {saving ? 'Saving...' : 'Save Tenant'}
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
                      setRenewAmount(String(SAAS_PLANS[next].monthlyFeeMmk * renewMonths));
                    }}
                    className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg"
                  >
                    {SAAS_PLAN_LIST.filter((p) => p.id !== 'trial').map((p) => (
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
                      setRenewAmount(String(SAAS_PLANS[renewPlan].monthlyFeeMmk * m));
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
    </div>
  );
}
