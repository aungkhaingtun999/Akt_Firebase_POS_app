import { useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  CreditCard,
  FileText,
  Percent,
  Printer,
  Receipt,
  Settings,
  ShieldCheck,
  X,
} from 'lucide-react';
import {
  BILLING_GATEWAY_ADAPTERS,
  PRICE_CHANGE_POLICY_META,
  buildCreditNote,
  buildSaaSJournalEntry,
  formatBillingCurrency,
  getPublishedVersion,
  resolveEffectivePlanPrice,
  seedDefaultPricingVersions,
  type BillingCreditNote,
  type BillingDisplayCurrency,
} from '../lib/dynamicPricing';
import {
  BILLING_TIERS,
  BILLING_TIER_ORDER,
  VOLUME_PRICING_BANDS,
  buildMerchantSettlementBatch,
  calculatePlanProration,
  calculateTransactionFee,
  mapLegacyPlanToTier,
  type BillingTier,
  type SettlementCycle,
} from '../lib/saasBilling';
import type { SaasPlanConfig } from '../lib/saas';
import type { CommissionSettlementRecord } from '../lib/platformRevenue';
import type {
  Product,
  Sale,
  StoreMember,
  StoreSettings,
  SubscriptionPlan,
  TenantLicense,
  TenantPayment,
} from '../types/erp';

interface BillingPortalViewProps {
  store: StoreSettings;
  license: TenantLicense;
  payments: TenantPayment[];
  commissionSettlements?: CommissionSettlementRecord[];
  products: Product[];
  members: StoreMember[];
  sales: Sale[];
  planConfigs: Record<SubscriptionPlan, SaasPlanConfig>;
  userEmail?: string | null;
}

type PortalTab =
  | 'overview'
  | 'invoices'
  | 'payments'
  | 'fees'
  | 'usage'
  | 'methods'
  | 'settings';

function toMs(val: unknown, fallback: number): number {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (val && typeof val === 'object' && 'seconds' in val && typeof (val as { seconds: number }).seconds === 'number') {
    return (val as { seconds: number }).seconds * 1000;
  }
  return fallback;
}

export function BillingPortalView({
  store,
  license,
  payments,
  commissionSettlements = [],
  products,
  members,
  sales,
  planConfigs,
  userEmail,
}: BillingPortalViewProps) {
  const [tab, setTab] = useState<PortalTab>('overview');
  const [targetTier, setTargetTier] = useState<BillingTier>('pro');
  const [cycle, setCycle] = useState<'monthly' | 'annual'>('monthly');
  const [settlementCycle, setSettlementCycle] = useState<SettlementCycle>('monthly');
  const [autoRenew, setAutoRenew] = useState(true);
  const [billingEmail, setBillingEmail] = useState(userEmail || license.ownerEmail || '');
  const [invoiceCurrency, setInvoiceCurrency] = useState<BillingDisplayCurrency>(store.currency || 'MMK');
  const [acceptedPolicyAt, setAcceptedPolicyAt] = useState<number | null>(null);
  const [creditNotes, setCreditNotes] = useState<BillingCreditNote[]>([]);
  const [printInvoice, setPrintInvoice] = useState<TenantPayment | null>(null);
  const [printSettlement, setPrintSettlement] = useState<CommissionSettlementRecord | null>(null);

  const versions = useMemo(() => seedDefaultPricingVersions(), []);
  const activeTier = mapLegacyPlanToTier(license.plan);
  const activeVersion = useMemo(
    () => getPublishedVersion(versions, activeTier) ?? versions[0],
    [versions, activeTier],
  );
  const activeTierSpec = BILLING_TIERS[activeTier];
  const planConfig = planConfigs[license.plan];

  // Scope payments strictly to this store (never leak cross-tenant rows)
  const tenantPayments = useMemo(
    () =>
      payments
        .filter((p) => p.storeId === store.id)
        .sort((a, b) => toMs(b.createdAt, 0) - toMs(a.createdAt, 0)),
    [payments, store.id],
  );

  // Scope commission settlement invoices strictly to this store
  const tenantSettlements = useMemo(
    () =>
      commissionSettlements
        .filter((s) => s.tenantId === store.id)
        .sort((a, b) => {
          const pCmp = (b.periodKey || '').localeCompare(a.periodKey || '');
          if (pCmp !== 0) return pCmp;
          return (b.createdAtMs || 0) - (a.createdAtMs || 0);
        }),
    [commissionSettlements, store.id],
  );

  const unpaidSettlements = useMemo(
    () => tenantSettlements.filter((s) => s.outstandingAmountMmk > 0 && s.status !== 'paid'),
    [tenantSettlements],
  );

  const totalCommissionOutstandingMmk = useMemo(() => {
    if (tenantSettlements.length > 0) {
      return unpaidSettlements.reduce((sum, s) => sum + Math.max(0, Math.round(s.outstandingAmountMmk)), 0);
    }
    return Math.max(0, Math.round(license.commissionOutstandingMmk || 0));
  }, [tenantSettlements.length, unpaidSettlements, license.commissionOutstandingMmk]);

  const totalInvoiceCount = tenantPayments.length + tenantSettlements.length;

  // Real store sales volume for current month (Flow B metrics powering Flow A fee calc)
  const monthSalesStats = useMemo(() => {
    const now = new Date();
    const monthPrefix = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
    const valid = sales.filter((s) => s.status !== 'voided');
    const thisMonth = valid.filter((s) => (s.saleDate || '').startsWith(monthPrefix));
    const list = thisMonth.length > 0 ? thisMonth : valid;
    const gross = list.reduce((sum, s) => sum + Math.max(0, Number(s.total) || 0), 0);
    const refunds = list.reduce((sum, s) => sum + Math.max(0, Number(s.refundedAmount) || 0), 0);
    return {
      periodKey: monthPrefix,
      count: list.length,
      grossMmk: Math.round(gross),
      refundsMmk: Math.round(refunds),
      rows: list,
    };
  }, [sales]);

  const txFeeSummary = useMemo(
    () =>
      calculateTransactionFee({
        grossAmountMmk: monthSalesStats.grossMmk,
        cumulativeMonthVolumeMmk: 0,
        txCountThisMonth: monthSalesStats.count,
        tier: activeTier,
        useProgressiveVolumeBands: true,
      }),
    [monthSalesStats.grossMmk, monthSalesStats.count, activeTier],
  );

  const settlementBatch = useMemo(
    () =>
      buildMerchantSettlementBatch({
        tenantId: store.id,
        cycle: settlementCycle,
        periodKey:
          settlementCycle === 'daily'
            ? new Date().toISOString().slice(0, 10)
            : monthSalesStats.periodKey,
        items: monthSalesStats.rows.map((s) => ({
          txId: s.invoiceNo || s.id,
          grossMmk: Number(s.total) || 0,
          refundMmk: Number(s.refundedAmount) || 0,
          platformFeeMmk: Math.round(((Number(s.total) || 0) * activeVersion.commissionBps) / 10_000),
        })),
      }),
    [store.id, settlementCycle, monthSalesStats, activeVersion.commissionBps],
  );

  const frozenContract = useMemo(
    () =>
      resolveEffectivePlanPrice({
        versions,
        tier: activeTier,
        cycle,
        currency: invoiceCurrency,
        snapshot: {
          snapshotId: `snap_${store.id}_${activeVersion.versionId}`,
          tenantId: store.id,
          tier: activeTier,
          versionId: activeVersion.versionId,
          versionNumber: activeVersion.versionNumber,
          currency: 'MMK',
          cycle: 'monthly',
          lockedFee: Math.max(0, Number(license.monthlyFee) || activeTierSpec.monthlyFeeMmk),
          lockedCommissionBps: activeVersion.commissionBps,
          lockedFlatTxFee: activeVersion.flatTxFeeMmk,
          policy: activeVersion.policy,
          lockedAtMs: toMs(license.createdAt, Date.now() - 30 * 86_400_000),
          renewalAtMs: license.expiresAtMs || Date.now() + 30 * 86_400_000,
          negotiatedContractRef: null,
          grandfathered: true,
        },
      }),
    [versions, activeTier, cycle, invoiceCurrency, store.id, activeVersion, license, activeTierSpec],
  );

  const prorationPreview = useMemo(() => {
    const days = cycle === 'annual' ? 365 : 30;
    const endMs = license.expiresAtMs || Date.now() + 15 * 86_400_000;
    const startMs = endMs - days * 86_400_000;
    return calculatePlanProration({
      fromTier: activeTier,
      toTier: targetTier,
      cycle,
      periodStartMs: startMs,
      periodEndMs: endMs,
      changeAtMs: Date.now(),
    });
  }, [activeTier, targetTier, cycle, license.expiresAtMs]);

  // Verified balanced SaaS journal preview for the latest payment
  const sampleJournal = useMemo(() => {
    const amt = tenantPayments[0]?.amount || frozenContract.finalFee || 25_000;
    return buildSaaSJournalEntry({
      eventType: 'SUBSCRIPTION_PAYMENT',
      tenantId: store.id,
      referenceId: tenantPayments[0]?.paymentRef || `INV-${monthSalesStats.periodKey}`,
      amount: amt,
      currency: 'MMK',
      memo: `Subscription settlement (${activeTierSpec.label})`,
    });
  }, [tenantPayments, frozenContract.finalFee, store.id, monthSalesStats.periodKey, activeTierSpec.label]);

  const handleIssueCreditNotePreview = (p: TenantPayment) => {
    const invNo = p.paymentRef || `INV-${p.id.slice(0, 8).toUpperCase()}`;
    if (creditNotes.some((cn) => cn.originalInvoiceNo === invNo)) return;
    const { creditNote } = buildCreditNote({
      originalInvoiceNo: invNo,
      tenantId: store.id,
      amount: Math.max(1, Math.round(p.amount * 0.1)),
      currency: 'MMK',
      reason: 'Preview credit note adjustment (non-destructive reference)',
      issuedBy: userEmail || license.ownerEmail || 'Owner',
    });
    setCreditNotes((prev) => [creditNote, ...prev]);
  };

  const daysLeft = license.expiresAtMs
    ? Math.ceil((license.expiresAtMs - Date.now()) / 86_400_000)
    : 0;

  return (
    <div className="space-y-4">
      {/* Header Banner */}
      <div className="bg-white border border-slate-200 rounded-xl p-5 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold text-slate-900">
            Billing &amp; Subscription Portal
          </h2>
          <p className="text-xs text-slate-500 mt-0.5">
            {store.name} · Store ID <span className="font-mono text-slate-700">{store.id}</span> ·
            Flow A (Platform Billing) is strictly isolated from Flow B (Customer POS Sales).
          </p>
        </div>
        <div className="flex items-center gap-2 text-xs">
          <span
            className={`px-2.5 py-1 font-semibold rounded-lg border capitalize ${
              license.status === 'active'
                ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                : license.status === 'trial'
                  ? 'bg-indigo-50 text-indigo-800 border-indigo-200'
                  : 'bg-amber-50 text-amber-800 border-amber-200'
            }`}
          >
            {license.status} · {planConfig?.label || activeTierSpec.label}
          </span>
          <span className="px-2.5 py-1 bg-slate-50 border border-slate-200 rounded-lg font-mono text-slate-700">
            {daysLeft > 0 ? `${daysLeft}d remaining` : `${Math.abs(daysLeft)}d past due`}
          </span>
          {totalCommissionOutstandingMmk > 0 && (
            <button
              type="button"
              onClick={() => setTab('invoices')}
              className="inline-flex items-center gap-1 px-2.5 py-1 bg-amber-50 hover:bg-amber-100 text-amber-900 border border-amber-300 rounded-lg font-mono font-semibold cursor-pointer"
            >
              <AlertTriangle className="w-3.5 h-3.5 text-amber-700" />
              <span>Due: {formatBillingCurrency(totalCommissionOutstandingMmk, 'MMK')}</span>
            </button>
          )}
        </div>
      </div>

      {/* Sub-tabs (All 7 Required Sections) */}
      <div className="flex flex-wrap gap-1 bg-white border border-slate-200 rounded-xl p-2">
        {([
          { id: 'overview', label: 'Subscription Overview', icon: ShieldCheck },
          { id: 'invoices', label: `Invoices (${totalInvoiceCount})`, icon: FileText },
          { id: 'payments', label: 'Payments', icon: Receipt },
          { id: 'fees', label: 'Transaction Fees', icon: Percent },
          { id: 'usage', label: 'Usage & Limits', icon: Activity },
          { id: 'methods', label: 'Payment Methods', icon: CreditCard },
          { id: 'settings', label: 'Billing Settings', icon: Settings },
        ] as const).map((item) => {
          const Icon = item.icon;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => setTab(item.id)}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg cursor-pointer transition-colors ${
                tab === item.id ? 'bg-teal-700 text-white' : 'text-slate-600 hover:bg-slate-100'
              }`}
            >
              <Icon className="w-3.5 h-3.5" />
              <span>{item.label}</span>
            </button>
          );
        })}
      </div>

      {/* 1. SUBSCRIPTION OVERVIEW */}
      {tab === 'overview' && (
        <div className="space-y-4 text-xs">
          {totalCommissionOutstandingMmk > 0 && (
            <div className="p-3.5 bg-amber-50 border border-amber-300 rounded-xl text-amber-950 flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-start gap-2.5">
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-amber-700" />
                <div>
                  <div className="font-semibold">
                    Outstanding Commission Invoice: {formatBillingCurrency(totalCommissionOutstandingMmk, 'MMK')}
                  </div>
                  <div className="text-[11px] text-amber-800 mt-0.5">
                    {unpaidSettlements[0]
                      ? `${unpaidSettlements[0].invoiceNo || unpaidSettlements[0].settlementId} · Period ${unpaidSettlements[0].periodKey} · Due ${new Date(unpaidSettlements[0].dueAtMs).toISOString().slice(0, 10)}`
                      : `Period ${license.lastCommissionPeriod || monthSalesStats.periodKey} commission settlement pending payment.`}
                  </div>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setTab('invoices')}
                className="px-3 py-1.5 font-semibold text-white bg-amber-700 hover:bg-amber-800 rounded-lg cursor-pointer"
              >
                View Invoice
              </button>
            </div>
          )}

          <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
            <div className="bg-white border border-slate-200 rounded-xl p-4">
              <div className="text-[11px] text-slate-500">Current Tier</div>
              <div className="text-xl font-semibold text-slate-900 mt-1">{activeTierSpec.label}</div>
              <div className="text-[11px] font-mono text-slate-500 mt-0.5">{frozenContract.versionId}</div>
            </div>
            <div className="bg-white border border-slate-200 rounded-xl p-4">
              <div className="text-[11px] text-slate-500">Locked Contract Rate</div>
              <div className="text-xl font-semibold font-mono text-teal-800 mt-1">
                {formatBillingCurrency(frozenContract.finalFee, frozenContract.currency)}
              </div>
              <div className="text-[11px] text-emerald-700 mt-0.5">
                {frozenContract.source === 'grandfathered' ? 'Grandfathered Price Snapshot' : 'Published Rate'}
              </div>
            </div>
            <div className="bg-white border border-slate-200 rounded-xl p-4">
              <div className="text-[11px] text-slate-500">Commission Rate</div>
              <div className="text-xl font-semibold font-mono text-slate-900 mt-1">
                {(frozenContract.commissionBps / 100).toFixed(2)}%
              </div>
              <div className="text-[11px] text-slate-500 mt-0.5">
                Flat overage: {formatBillingCurrency(frozenContract.flatTxFee, 'MMK')}
              </div>
            </div>
            <div className="bg-white border border-slate-200 rounded-xl p-4">
              <div className="text-[11px] text-slate-500">Price Change Policy</div>
              <div className="text-sm font-semibold text-slate-900 mt-1">
                {PRICE_CHANGE_POLICY_META[frozenContract.policy].label}
              </div>
              <div className="text-[11px] text-slate-500 mt-0.5">
                Grace window: {activeTierSpec.graceDays} day(s)
              </div>
            </div>
          </div>

          <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-slate-900">
                Upgrade / Downgrade Proration Preview
              </h3>
              <div className="flex gap-2">
                <select value={targetTier} onChange={(e) => setTargetTier(e.target.value as BillingTier)} className="px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded-lg">
                  {BILLING_TIER_ORDER.map((t) => (
                    <option key={t} value={t}>{BILLING_TIERS[t].label}</option>
                  ))}
                </select>
                <select value={cycle} onChange={(e) => setCycle(e.target.value as 'monthly' | 'annual')} className="px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded-lg">
                  <option value="monthly">Monthly</option>
                  <option value="annual">Annual (2 mo free)</option>
                </select>
              </div>
            </div>

            <div className="grid grid-cols-2 md:grid-cols-4 gap-3 font-mono">
              <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg">
                <div className="text-[11px] font-sans text-slate-500">Direction</div>
                <div className="font-semibold text-slate-900 capitalize mt-0.5">{prorationPreview.direction}</div>
              </div>
              <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg">
                <div className="text-[11px] font-sans text-slate-500">Unused Credit</div>
                <div className="font-semibold text-emerald-700 mt-0.5">{formatBillingCurrency(prorationPreview.unusedCreditMmk, 'MMK')}</div>
              </div>
              <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg">
                <div className="text-[11px] font-sans text-slate-500">Prorated New Charge</div>
                <div className="font-semibold text-slate-900 mt-0.5">{formatBillingCurrency(prorationPreview.newChargeMmk, 'MMK')}</div>
              </div>
              <div className="p-3 bg-teal-50/70 border border-teal-200 rounded-lg">
                <div className="text-[11px] font-sans text-teal-800">Net Due Now</div>
                <div className="font-semibold text-teal-900 mt-0.5">{formatBillingCurrency(prorationPreview.netDueNowMmk, 'MMK')}</div>
              </div>
            </div>
            <p className="text-[11px] text-slate-500">
              Changes take effect only after server-verified gateway payment confirmation. Downgrades schedule at period end with carry-forward credit of{' '}
              {formatBillingCurrency(prorationPreview.creditCarryForwardMmk, 'MMK')}.
            </p>
          </div>

          <div className="p-3.5 bg-emerald-50 border border-emerald-200 rounded-xl text-emerald-900 flex items-start gap-2.5">
            <ShieldCheck className="w-4 h-4 shrink-0 mt-0.5 text-emerald-700" />
            <div>
              <strong>Financial History Guarantee:</strong> Subscription expiry or suspension never deletes your POS sales, FIFO inventory lots, refunds, or accounting entries. Data remains preserved read-only for export and reactivation.
            </div>
          </div>
        </div>
      )}

      {/* 2. INVOICES */}
      {tab === 'invoices' && (
        <div className="space-y-4 text-xs">
          {/* Commission Settlement Invoices (Platform -> Merchant) */}
          <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="font-semibold text-slate-900">
                  Transaction Commission Invoices ({tenantSettlements.length})
                </h3>
                <p className="text-[11px] text-slate-500">
                  Monthly settlement invoices issued by the platform from net POS sales volume (never deducted at checkout)
                </p>
              </div>
              {totalCommissionOutstandingMmk > 0 && (
                <span className="px-2.5 py-1 text-[11px] font-mono font-semibold bg-amber-50 text-amber-900 border border-amber-200 rounded-lg">
                  Outstanding: {formatBillingCurrency(totalCommissionOutstandingMmk, 'MMK')}
                </span>
              )}
            </div>
            <div className="overflow-x-auto">
              <table className="w-full">
                <thead className="bg-slate-50 border-b border-slate-200 text-slate-500 text-[11px]">
                  <tr>
                    <th className="text-left px-3 py-2 font-medium">Period / Invoice</th>
                    <th className="text-right px-3 py-2 font-medium">Net Vol / Tx</th>
                    <th className="text-left px-3 py-2 font-medium">Status</th>
                    <th className="text-right px-3 py-2 font-medium">Total</th>
                    <th className="text-right px-3 py-2 font-medium">Paid</th>
                    <th className="text-right px-3 py-2 font-medium">Outstanding</th>
                    <th className="text-left px-3 py-2 font-medium">Due Date</th>
                    <th className="text-right px-3 py-2 font-medium">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {tenantSettlements.map((s) => {
                    const statusClass =
                      s.status === 'paid'
                        ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                        : s.status === 'suspended' || s.status === 'past_due'
                          ? 'bg-rose-50 text-rose-800 border-rose-200'
                          : s.status === 'grace'
                            ? 'bg-amber-50 text-amber-800 border-amber-200'
                            : 'bg-indigo-50 text-indigo-800 border-indigo-200';
                    return (
                      <tr key={s.settlementId} className="hover:bg-slate-50">
                        <td className="px-3 py-2">
                          <div className="font-semibold text-slate-900">
                            {s.periodKey} ({s.cycle})
                          </div>
                          <div className="font-mono text-[10px] text-slate-500">
                            {s.invoiceNo || s.settlementId}
                          </div>
                        </td>
                        <td className="px-3 py-2 text-right font-mono text-slate-600">
                          <div>{formatBillingCurrency(s.netVolumeMmk, 'MMK')}</div>
                          <div className="text-[10px] text-slate-400">{s.txCount} tx · {(s.commissionBps / 100).toFixed(2)}% + {s.flatFeeMmk} Ks</div>
                        </td>
                        <td className="px-3 py-2">
                          <span className={`px-2 py-0.5 text-[10px] font-semibold uppercase rounded border ${statusClass}`}>
                            {s.status.replace('_', ' ')}
                          </span>
                        </td>
                        <td className="px-3 py-2 text-right font-mono font-semibold text-slate-900">
                          {formatBillingCurrency(s.totalCommissionMmk, 'MMK')}
                        </td>
                        <td className="px-3 py-2 text-right font-mono text-emerald-700">
                          {formatBillingCurrency(s.paidAmountMmk, 'MMK')}
                        </td>
                        <td className={`px-3 py-2 text-right font-mono font-semibold ${s.outstandingAmountMmk > 0 ? 'text-amber-800' : 'text-slate-400'}`}>
                          {formatBillingCurrency(s.outstandingAmountMmk, 'MMK')}
                        </td>
                        <td className="px-3 py-2 font-mono text-[11px] text-slate-600">
                          {new Date(s.dueAtMs).toISOString().slice(0, 10)}
                        </td>
                        <td className="px-3 py-2 text-right">
                          <button
                            type="button"
                            onClick={() => setPrintSettlement(s)}
                            className="inline-flex items-center gap-1 px-2 py-1 text-[10px] font-medium bg-slate-100 hover:bg-slate-200 rounded cursor-pointer"
                          >
                            <Printer className="w-3 h-3" /> PDF
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                  {tenantSettlements.length === 0 && (
                    <tr>
                      <td colSpan={8} className="px-3 py-6 text-center text-slate-400">
                        {totalCommissionOutstandingMmk > 0
                          ? `Pending commission balance of ${formatBillingCurrency(totalCommissionOutstandingMmk, 'MMK')} is recorded on your license (${license.lastCommissionPeriod || 'current period'}). Please refresh after rules sync.`
                          : 'No commission settlement invoices issued for this store yet.'}
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>

          <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-200 flex items-center justify-between">
              <h3 className="font-semibold text-slate-900">Issued Subscription Invoices ({tenantPayments.length})</h3>
              <span className="text-[11px] text-slate-500">Historical invoices are immutable</span>
            </div>
            <table className="w-full">
              <thead className="bg-slate-50 border-b border-slate-200 text-slate-500 text-[11px]">
                <tr>
                  <th className="text-left px-3 py-2 font-medium">Invoice Ref</th>
                  <th className="text-left px-3 py-2 font-medium">Date</th>
                  <th className="text-left px-3 py-2 font-medium">Plan</th>
                  <th className="text-left px-3 py-2 font-medium">Gateway</th>
                  <th className="text-right px-3 py-2 font-medium">Amount</th>
                  <th className="text-left px-3 py-2 font-medium">Status</th>
                  <th className="text-right px-3 py-2 font-medium">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {tenantPayments.map((p) => {
                  const invNo = p.paymentRef || `INV-${p.id.slice(0, 8).toUpperCase()}`;
                  return (
                    <tr key={p.id} className="hover:bg-slate-50">
                      <td className="px-3 py-2 font-mono font-semibold text-slate-900">{invNo}</td>
                      <td className="px-3 py-2 font-mono text-slate-600">
                        {new Date(toMs(p.createdAt, Date.now())).toISOString().slice(0, 10)}
                      </td>
                      <td className="px-3 py-2 capitalize text-slate-700">{p.plan} ({p.monthsAdded}m)</td>
                      <td className="px-3 py-2 text-slate-600 uppercase">{p.paymentMethod}</td>
                      <td className="px-3 py-2 text-right font-mono font-semibold text-slate-900">
                        {formatBillingCurrency(p.amount, 'MMK')}
                      </td>
                      <td className="px-3 py-2">
                        <span className="px-2 py-0.5 text-[10px] font-semibold rounded border bg-emerald-50 text-emerald-800 border-emerald-200">
                          PAID
                        </span>
                      </td>
                      <td className="px-3 py-2 text-right">
                        <div className="inline-flex gap-1.5">
                          <button type="button" onClick={() => setPrintInvoice(p)} className="inline-flex items-center gap-1 px-2 py-1 text-[10px] font-medium bg-slate-100 hover:bg-slate-200 rounded cursor-pointer">
                            <Printer className="w-3 h-3" /> PDF
                          </button>
                          <button type="button" onClick={() => handleIssueCreditNotePreview(p)} className="px-2 py-1 text-[10px] font-medium text-indigo-800 bg-indigo-50 border border-indigo-200 rounded cursor-pointer">
                            Credit Note
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
                {tenantPayments.length === 0 && (
                  <tr>
                    <td colSpan={7} className="px-3 py-8 text-center text-slate-400">
                      No subscription invoices recorded for this store yet.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>

          {creditNotes.length > 0 && (
            <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
              <div className="px-4 py-2.5 border-b border-slate-200 font-semibold text-slate-900">
                Credit Notes (Immutable Adjustments)
              </div>
              <table className="w-full">
                <thead className="bg-slate-50 border-b border-slate-200 text-slate-500 text-[11px]">
                  <tr>
                    <th className="text-left px-3 py-2">Credit Note #</th>
                    <th className="text-left px-3 py-2">Original Invoice</th>
                    <th className="text-right px-3 py-2">Amount</th>
                    <th className="text-left px-3 py-2">Journal Entry</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 font-mono text-[11px]">
                  {creditNotes.map((cn) => (
                    <tr key={cn.creditNoteNo}>
                      <td className="px-3 py-2 font-semibold text-indigo-800">{cn.creditNoteNo}</td>
                      <td className="px-3 py-2">{cn.originalInvoiceNo}</td>
                      <td className="px-3 py-2 text-right">{formatBillingCurrency(cn.amount, cn.currency)}</td>
                      <td className="px-3 py-2 text-slate-500">{cn.journalEntryId}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* 3. PAYMENTS & DOUBLE-ENTRY LEDGER RECEIPT */}
      {tab === 'payments' && (
        <div className="space-y-4 text-xs">
          <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-slate-900">
                Double-Entry Ledger Verification (Flow A)
              </h3>
              <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded border bg-emerald-50 border-emerald-200 text-emerald-800 font-mono text-[11px]">
                <CheckCircle2 className="w-3.5 h-3.5" />
                DR {formatBillingCurrency(sampleJournal.totalDebit, 'MMK')} = CR {formatBillingCurrency(sampleJournal.totalCredit, 'MMK')}
              </span>
            </div>
            <table className="w-full text-[11px]">
              <thead className="bg-slate-50 border-b border-slate-200 text-slate-500">
                <tr>
                  <th className="text-left px-3 py-1.5">Account</th>
                  <th className="text-left px-3 py-1.5">Memo</th>
                  <th className="text-right px-3 py-1.5">Debit</th>
                  <th className="text-right px-3 py-1.5">Credit</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 font-mono">
                {sampleJournal.lines.map((line, i) => (
                  <tr key={`${line.accountCode}-${i}`}>
                    <td className="px-3 py-1.5 text-slate-800">{line.accountCode} · {line.accountName}</td>
                    <td className="px-3 py-1.5 font-sans text-slate-500">{line.memo}</td>
                    <td className="px-3 py-1.5 text-right">{line.debit > 0 ? formatBillingCurrency(line.debit, 'MMK') : '—'}</td>
                    <td className="px-3 py-1.5 text-right">{line.credit > 0 ? formatBillingCurrency(line.credit, 'MMK') : '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div className="text-[10px] font-mono text-slate-500">
              Idempotency Key: {sampleJournal.idempotencyKey}
            </div>
          </div>
        </div>
      )}

      {/* 4. TRANSACTION FEES */}
      {tab === 'fees' && (
        <div className="space-y-4 text-xs">
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            <div className="bg-white border border-slate-200 rounded-xl p-4">
              <div className="text-[11px] text-slate-500">Volume ({monthSalesStats.periodKey})</div>
              <div className="text-lg font-semibold font-mono text-slate-900 mt-1">{formatBillingCurrency(monthSalesStats.grossMmk, 'MMK')}</div>
            </div>
            <div className="bg-white border border-slate-200 rounded-xl p-4">
              <div className="text-[11px] text-slate-500">Transactions</div>
              <div className="text-lg font-semibold font-mono text-slate-900 mt-1">{monthSalesStats.count}</div>
            </div>
            <div className="bg-white border border-slate-200 rounded-xl p-4">
              <div className="text-[11px] text-slate-500">Estimated Platform Fee</div>
              <div className="text-lg font-semibold font-mono text-teal-800 mt-1">{formatBillingCurrency(txFeeSummary.totalPlatformFeeMmk, 'MMK')}</div>
              <div className="text-[11px] text-slate-500 mt-0.5">Effective {(txFeeSummary.effectiveBps / 100).toFixed(2)}%</div>
            </div>
            <div className="bg-white border border-slate-200 rounded-xl p-4">
              <div className="text-[11px] text-slate-500">Net Settlement Payout</div>
              <div className="text-lg font-semibold font-mono text-emerald-700 mt-1">{formatBillingCurrency(settlementBatch.netPayoutMmk, 'MMK')}</div>
            </div>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-2.5">
              <h3 className="font-semibold text-slate-900">Progressive Volume Commission Bands</h3>
              <div className="space-y-2">
                {VOLUME_PRICING_BANDS.map((band) => (
                  <div key={band.label} className="flex items-center justify-between px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg font-mono">
                    <span className="text-slate-700 font-sans">{band.label}</span>
                    <span className="font-semibold text-teal-800">{(band.commissionBps / 100).toFixed(2)}%</span>
                  </div>
                ))}
              </div>
            </div>

            <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-3">
              <div className="flex items-center justify-between">
                <h3 className="font-semibold text-slate-900">Settlement Batch Summary</h3>
                <select value={settlementCycle} onChange={(e) => setSettlementCycle(e.target.value as SettlementCycle)} className="px-2 py-1 bg-slate-50 border border-slate-200 rounded">
                  <option value="daily">Daily</option>
                  <option value="monthly">Monthly</option>
                </select>
              </div>
              <div className="space-y-1.5 font-mono text-[11px]">
                <div className="flex justify-between"><span className="font-sans text-slate-500">Gross POS Sales</span><span>{formatBillingCurrency(settlementBatch.grossSalesMmk, 'MMK')}</span></div>
                <div className="flex justify-between"><span className="font-sans text-slate-500">Refund Adjustments</span><span className="text-rose-700">-{formatBillingCurrency(settlementBatch.refundsMmk, 'MMK')}</span></div>
                <div className="flex justify-between"><span className="font-sans text-slate-500">Platform Commissions</span><span className="text-amber-800">-{formatBillingCurrency(settlementBatch.totalPlatformFeesMmk, 'MMK')}</span></div>
                <div className="flex justify-between pt-2 border-t border-slate-200 font-semibold text-emerald-800"><span className="font-sans">Net Merchant Payout</span><span>{formatBillingCurrency(settlementBatch.netPayoutMmk, 'MMK')}</span></div>
              </div>
              <div className="text-[10px] font-mono text-slate-400 break-all">
                Idempotency: {settlementBatch.idempotencyKey}
              </div>
            </div>
          </div>

          {tenantSettlements.length > 0 && (
            <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
              <div className="px-4 py-2.5 border-b border-slate-200 flex items-center justify-between">
                <h3 className="font-semibold text-slate-900">Issued Settlement History ({tenantSettlements.length})</h3>
                <button
                  type="button"
                  onClick={() => setTab('invoices')}
                  className="text-[11px] font-medium text-teal-700 hover:underline cursor-pointer"
                >
                  Open in Invoices
                </button>
              </div>
              <table className="w-full">
                <thead className="bg-slate-50 border-b border-slate-200 text-slate-500 text-[11px]">
                  <tr>
                    <th className="text-left px-3 py-2 font-medium">Period / Invoice</th>
                    <th className="text-left px-3 py-2 font-medium">Status</th>
                    <th className="text-right px-3 py-2 font-medium">Total</th>
                    <th className="text-right px-3 py-2 font-medium">Paid</th>
                    <th className="text-right px-3 py-2 font-medium">Outstanding</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 font-mono text-[11px]">
                  {tenantSettlements.map((s) => (
                    <tr key={s.settlementId} className="hover:bg-slate-50">
                      <td className="px-3 py-2 font-sans">
                        <div className="font-semibold text-slate-900">{s.periodKey} ({s.cycle})</div>
                        <div className="font-mono text-[10px] text-slate-500">{s.invoiceNo || s.settlementId}</div>
                      </td>
                      <td className="px-3 py-2 uppercase font-sans font-semibold text-[10px] text-slate-700">
                        {s.status.replace('_', ' ')}
                      </td>
                      <td className="px-3 py-2 text-right font-semibold">{formatBillingCurrency(s.totalCommissionMmk, 'MMK')}</td>
                      <td className="px-3 py-2 text-right text-emerald-700">{formatBillingCurrency(s.paidAmountMmk, 'MMK')}</td>
                      <td className="px-3 py-2 text-right font-semibold text-amber-800">{formatBillingCurrency(s.outstandingAmountMmk, 'MMK')}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* 5. USAGE & LIMITS */}
      {tab === 'usage' && (
        <div className="space-y-4 text-xs">
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            {[
              { label: 'Catalog Products', used: products.length, max: activeVersion.featureFlags.maxProducts },
              { label: 'Team Members', used: Math.max(1, members.length), max: activeVersion.featureFlags.maxUsers },
              { label: 'Monthly Transactions', used: monthSalesStats.count, max: activeVersion.featureFlags.includedTxPerMonth },
            ].map((m) => {
              const pct = Math.min(100, Math.round((m.used / Math.max(1, m.max)) * 100));
              return (
                <div key={m.label} className="bg-white border border-slate-200 rounded-xl p-4 space-y-2">
                  <div className="flex justify-between">
                    <span className="text-slate-600 font-medium">{m.label}</span>
                    <span className="font-mono font-semibold text-slate-900">{m.used.toLocaleString()} / {m.max.toLocaleString()}</span>
                  </div>
                  <div className="h-2 bg-slate-100 rounded-full overflow-hidden">
                    <div className={`h-full rounded-full ${pct >= 90 ? 'bg-rose-600' : pct >= 70 ? 'bg-amber-500' : 'bg-teal-600'}`} style={{ width: `${pct}%` }} />
                  </div>
                  <div className="text-[11px] text-slate-500">{pct}% of included plan quota</div>
                </div>
              );
            })}
          </div>

          <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-2.5">
            <h3 className="font-semibold text-slate-900">Plan Feature Entitlements ({activeTierSpec.label})</h3>
            <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
              {([
                ['FIFO Inventory', activeVersion.featureFlags.fifoInventory],
                ['Maker-Checker Approvals', activeVersion.featureFlags.makerChecker],
                ['Double-Entry GL', activeVersion.featureFlags.doubleEntryGl],
                ['Multi-Warehouse', activeVersion.featureFlags.multiWarehouse],
                ['Custom API & Webhooks', activeVersion.featureFlags.customApiWebhooks],
                ['SSO & Audit Retention', activeVersion.featureFlags.ssoRetention],
                ['Priority Support', activeVersion.featureFlags.prioritySupport],
              ] as const).map(([label, enabled]) => (
                <div key={label} className={`px-3 py-2 rounded-lg border text-[11px] font-medium flex items-center gap-1.5 ${enabled ? 'bg-emerald-50 border-emerald-200 text-emerald-800' : 'bg-slate-50 border-slate-200 text-slate-400'}`}>
                  <CheckCircle2 className={`w-3.5 h-3.5 ${enabled ? 'text-emerald-700' : 'text-slate-300'}`} />
                  <span>{label}</span>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* 6. PAYMENT METHODS (NO RAW SECRETS OR CARD NUMBERS) */}
      {tab === 'methods' && (
        <div className="space-y-3 text-xs">
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            {Object.values(BILLING_GATEWAY_ADAPTERS).map((gw) => (
              <div key={gw.id} className="bg-white border border-slate-200 rounded-xl p-4 space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-sm font-semibold text-slate-900">{gw.displayName}</span>
                  <span className="px-2 py-0.5 text-[10px] font-semibold rounded border bg-slate-50 border-slate-200 text-slate-600">
                    Hosted Mandate
                  </span>
                </div>
                <div className="text-[11px] text-slate-500">{gw.regionLabel}</div>
                <div className="text-[11px] font-mono text-slate-600">
                  Currencies: {gw.supportedCurrencies.join(', ')} · Auto-renew: {gw.supportsAutoRenewal ? 'Yes' : 'Manual link'}
                </div>
                <div className="text-[10px] text-slate-500 pt-1">
                  Verification handled server-side via {gw.webhookSignatureHeader}. No raw card numbers or API secrets are stored in this browser.
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* 7. BILLING SETTINGS */}
      {tab === 'settings' && (
        <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-4 text-xs">
          <h3 className="text-sm font-semibold text-slate-900">Billing Preferences &amp; Policy Acceptance</h3>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            <label className="space-y-1">
              <span className="text-[11px] text-slate-500">Billing Contact Email</span>
              <input type="email" value={billingEmail} onChange={(e) => setBillingEmail(e.target.value)} className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg" />
            </label>
            <label className="space-y-1">
              <span className="text-[11px] text-slate-500">Preferred Invoice Currency</span>
              <select value={invoiceCurrency} onChange={(e) => setInvoiceCurrency(e.target.value as BillingDisplayCurrency)} className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg">
                {(['MMK', 'USD', 'THB', 'SGD'] as const).map((c) => <option key={c} value={c}>{c}</option>)}
              </select>
            </label>
            <div className="flex items-end">
              <label className="inline-flex items-center gap-2 px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg cursor-pointer w-full">
                <input type="checkbox" checked={autoRenew} onChange={(e) => setAutoRenew(e.target.checked)} className="accent-teal-700" />
                <span className="font-medium text-slate-700">Auto-renew subscription</span>
              </label>
            </div>
          </div>

          <div className="p-3.5 bg-slate-50 border border-slate-200 rounded-lg flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="font-semibold text-slate-900">
                Active Policy: {PRICE_CHANGE_POLICY_META[frozenContract.policy].label}
              </div>
              <div className="text-[11px] text-slate-600 mt-0.5">
                {PRICE_CHANGE_POLICY_META[frozenContract.policy].description}
              </div>
            </div>
            {acceptedPolicyAt ? (
              <span className="px-2.5 py-1 bg-emerald-50 border border-emerald-200 text-emerald-800 rounded font-mono text-[11px]">
                Accepted {new Date(acceptedPolicyAt).toISOString().slice(0, 10)}
              </span>
            ) : (
              <button type="button" onClick={() => setAcceptedPolicyAt(Date.now())} className="px-3 py-1.5 font-semibold text-white bg-teal-700 hover:bg-teal-800 rounded-lg cursor-pointer">
                Acknowledge Policy
              </button>
            )}
          </div>
        </div>
      )}

      {/* Printable Invoice Modal */}
      {printInvoice && (
        <div className="fixed inset-0 z-[90] flex items-center justify-center bg-slate-900/50 p-4" role="dialog" aria-modal="true">
          <div className="w-full max-w-md bg-white border border-slate-200 rounded-xl shadow-2xl overflow-hidden text-xs">
            <div className="px-5 py-3.5 bg-slate-50 border-b border-slate-200 flex items-center justify-between">
              <span className="font-semibold text-slate-900">Subscription Invoice Receipt</span>
              <button type="button" onClick={() => setPrintInvoice(null)} className="text-slate-400 hover:text-slate-700 cursor-pointer">
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-5 space-y-3">
              <div className="flex justify-between">
                <div>
                  <div className="font-semibold text-slate-900">{store.name}</div>
                  <div className="font-mono text-[11px] text-slate-500">{store.id}</div>
                </div>
                <div className="text-right font-mono">
                  <div className="font-semibold text-teal-800">{printInvoice.paymentRef || printInvoice.id}</div>
                  <div className="text-[11px] text-slate-500">{new Date(toMs(printInvoice.createdAt, Date.now())).toISOString().slice(0, 10)}</div>
                </div>
              </div>
              <div className="border-t border-b border-slate-200 py-3 space-y-1">
                <div className="flex justify-between">
                  <span className="capitalize">{printInvoice.plan} Subscription ({printInvoice.monthsAdded} mo)</span>
                  <span className="font-mono font-semibold">{formatBillingCurrency(printInvoice.amount, 'MMK')}</span>
                </div>
                <div className="flex justify-between text-[11px] text-slate-500">
                  <span>Payment Method</span>
                  <span className="uppercase">{printInvoice.paymentMethod}</span>
                </div>
              </div>
              <div className="text-[11px] text-emerald-700 font-medium">
                Status: PAID (Immutable Historical Record)
              </div>
            </div>
            <div className="px-5 py-3 bg-slate-50 border-t border-slate-200 flex justify-end gap-2">
              <button type="button" onClick={() => setPrintInvoice(null)} className="px-3 py-1.5 text-slate-600 cursor-pointer">Close</button>
              <button type="button" onClick={() => window.print()} className="inline-flex items-center gap-1.5 px-3.5 py-1.5 font-semibold text-white bg-teal-700 hover:bg-teal-800 rounded-lg cursor-pointer">
                <Printer className="w-3.5 h-3.5" /> Print / Save PDF
              </button>
            </div>
          </div>
        </div>
      )}
      {/* Printable Commission Settlement Invoice Modal */}
      {printSettlement && (
        <div className="fixed inset-0 z-[90] flex items-center justify-center bg-slate-900/50 p-4" role="dialog" aria-modal="true">
          <div className="w-full max-w-md bg-white border border-slate-200 rounded-xl shadow-2xl overflow-hidden text-xs">
            <div className="px-5 py-3.5 bg-slate-50 border-b border-slate-200 flex items-center justify-between">
              <span className="font-semibold text-slate-900">Commission Settlement Invoice</span>
              <button type="button" onClick={() => setPrintSettlement(null)} className="text-slate-400 hover:text-slate-700 cursor-pointer">
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-5 space-y-3">
              <div className="flex justify-between gap-3">
                <div>
                  <div className="font-semibold text-slate-900">{store.name}</div>
                  <div className="font-mono text-[11px] text-slate-500">{store.id}</div>
                  {(printSettlement.ownerEmail || license.ownerEmail) && (
                    <div className="text-[11px] text-slate-500">{printSettlement.ownerEmail || license.ownerEmail}</div>
                  )}
                </div>
                <div className="text-right font-mono">
                  <div className="font-semibold text-teal-800">{printSettlement.invoiceNo || printSettlement.settlementId}</div>
                  <div className="text-[11px] text-slate-500">Period {printSettlement.periodKey} ({printSettlement.cycle})</div>
                  <div className="text-[10px] text-slate-400">Due {new Date(printSettlement.dueAtMs).toISOString().slice(0, 10)}</div>
                </div>
              </div>
              <div className="border-t border-b border-slate-200 py-3 space-y-1.5 font-mono text-[11px]">
                <div className="flex justify-between"><span className="font-sans text-slate-500">Gross POS Sales</span><span>{formatBillingCurrency(printSettlement.grossVolumeMmk, 'MMK')}</span></div>
                <div className="flex justify-between"><span className="font-sans text-slate-500">Refunds Netted</span><span className="text-rose-700">-{formatBillingCurrency(printSettlement.refundsMmk, 'MMK')}</span></div>
                <div className="flex justify-between"><span className="font-sans text-slate-500">Net Sales Volume ({printSettlement.txCount} tx)</span><span>{formatBillingCurrency(printSettlement.netVolumeMmk, 'MMK')}</span></div>
                <div className="flex justify-between"><span className="font-sans text-slate-500">Commission ({(printSettlement.commissionBps / 100).toFixed(2)}%)</span><span>{formatBillingCurrency(printSettlement.commissionAccruedMmk, 'MMK')}</span></div>
                <div className="flex justify-between"><span className="font-sans text-slate-500">Flat Fee ({formatBillingCurrency(printSettlement.flatFeeMmk, 'MMK')} × {printSettlement.txCount})</span><span>{formatBillingCurrency(printSettlement.flatFeeTotalMmk, 'MMK')}</span></div>
                <div className="flex justify-between pt-2 border-t border-slate-200 font-semibold text-slate-900">
                  <span className="font-sans">Total Commission Due</span>
                  <span>{formatBillingCurrency(printSettlement.totalCommissionMmk, 'MMK')}</span>
                </div>
                <div className="flex justify-between text-emerald-700">
                  <span className="font-sans">Paid</span>
                  <span>{formatBillingCurrency(printSettlement.paidAmountMmk, 'MMK')}</span>
                </div>
                <div className="flex justify-between font-semibold text-amber-800">
                  <span className="font-sans">Outstanding Balance</span>
                  <span>{formatBillingCurrency(printSettlement.outstandingAmountMmk, 'MMK')}</span>
                </div>
              </div>
              <div className="space-y-1 text-[11px]">
                <div className="font-medium capitalize text-slate-800">
                  Status: <span className="uppercase">{printSettlement.status.replace('_', ' ')}</span>
                </div>
                {printSettlement.paymentRef && (
                  <div className="font-mono text-slate-500">Payment Ref: {printSettlement.paymentRef}</div>
                )}
                {printSettlement.ledgerEntryId && (
                  <div className="font-mono text-[10px] text-slate-400">GL Entry: {printSettlement.ledgerEntryId}</div>
                )}
              </div>
            </div>
            <div className="px-5 py-3 bg-slate-50 border-t border-slate-200 flex justify-end gap-2">
              <button type="button" onClick={() => setPrintSettlement(null)} className="px-3 py-1.5 text-slate-600 cursor-pointer">Close</button>
              <button type="button" onClick={() => window.print()} className="inline-flex items-center gap-1.5 px-3.5 py-1.5 font-semibold text-white bg-teal-700 hover:bg-teal-800 rounded-lg cursor-pointer">
                <Printer className="w-3.5 h-3.5" /> Print / Save PDF
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
