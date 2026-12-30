import { useState } from 'react';
import { CalendarClock, Check, Copy, LogOut, RefreshCw } from 'lucide-react';
import { formatMoney } from '../lib/format';
import {
  PLATFORM_ADMIN_EMAIL,
  SAAS_PLANS,
  SAAS_PLAN_ORDER,
  formatDateShort,
  getCombinedUnpaidBalanceMmk,
  getEffectiveLicenseStatus,
  type SaasPlanConfig,
} from '../lib/saas';
import type { SubscriptionPlan, TenantLicense } from '../types/erp';

interface SubscriptionLockScreenProps {
  license: TenantLicense;
  planConfigs?: Record<SubscriptionPlan, SaasPlanConfig>;
  onRetry: () => void;
  onSignOut: () => void;
}

export function SubscriptionLockScreen({
  license,
  planConfigs,
  onRetry,
  onSignOut,
}: SubscriptionLockScreenProps) {
  const [copied, setCopied] = useState(false);
  const eff = getEffectiveLicenseStatus(license);
  const unpaid = getCombinedUnpaidBalanceMmk(license);
  const hasCommissionArrears = unpaid.commissionOutstandingMmk > 0;
  const activePlans = planConfigs ?? SAAS_PLANS;
  const activePlanList = SAAS_PLAN_ORDER.map((id) => activePlans[id]);

  const handleCopyStoreId = async () => {
    try {
      await navigator.clipboard.writeText(license.storeId);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // ignore
    }
  };

  return (
    <div className="min-h-screen bg-[#F7F8FA] flex items-center justify-center p-4">
      <div className="w-full max-w-2xl bg-white border border-slate-200 rounded-xl p-6 sm:p-8 space-y-6">
        <div className="flex flex-col items-center text-center space-y-2">
          <div className="w-11 h-11 rounded-full bg-amber-50 text-amber-700 flex items-center justify-center">
            <CalendarClock className="w-5 h-5" />
          </div>
          <h1 className="text-lg font-semibold text-slate-900">
            {eff === 'deleted'
              ? 'Store Account Deleted & Access Revoked'
              : hasCommissionArrears && eff === 'suspended'
                ? 'Account Suspended — Unpaid Billing Balance'
                : eff === 'suspended'
                  ? 'Store Subscription Suspended'
                  : 'Rental Subscription Expired'}
          </h1>
          <p className="text-xs text-slate-500 max-w-md">
            {eff === 'deleted' ? (
              <>
                {license.storeName} has been permanently disabled and all active sessions have been revoked.
                {license.deleteReason ? ` Reason: ${license.deleteReason}` : ''}
              </>
            ) : (
              <>
                {license.storeName} ({activePlans[license.plan]?.label}) ended on{' '}
                <span className="font-mono font-medium text-slate-700">
                  {formatDateShort(license.expiresAtMs)}
                </span>
                . Contact the administrator to renew your rental plan. Your store data remains safely preserved.
              </>
            )}
          </p>
        </div>

        {hasCommissionArrears && (
          <div className="p-4 bg-rose-50 border border-rose-200 rounded-lg text-xs space-y-2">
            <div className="font-semibold text-rose-900">
              Past Due → Grace → Suspended: Outstanding Billing Balance
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 font-mono text-[11px]">
              <div className="bg-white border border-rose-100 rounded p-2">
                <div className="text-slate-500 font-sans">Subscription Due</div>
                <div className="font-semibold text-slate-900">
                  {formatMoney(unpaid.subscriptionUnpaidMmk, 'MMK')}
                </div>
              </div>
              <div className="bg-white border border-rose-100 rounded p-2">
                <div className="text-slate-500 font-sans">Unsettled Commission</div>
                <div className="font-semibold text-rose-700">
                  {formatMoney(unpaid.commissionOutstandingMmk, 'MMK')}
                </div>
              </div>
              <div className="bg-white border border-rose-200 rounded p-2">
                <div className="text-slate-500 font-sans">Combined Total Due</div>
                <div className="font-bold text-rose-800">
                  {formatMoney(unpaid.totalDueMmk, 'MMK')}
                </div>
              </div>
            </div>
          </div>
        )}

        <div className="p-4 bg-slate-50 border border-slate-200 rounded-lg flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
          <div>
            <div className="text-slate-500">Your Store ID (send for renewal)</div>
            <div className="font-mono font-medium text-slate-900 break-all mt-0.5">
              {license.storeId}
            </div>
          </div>
          <button
            onClick={() => void handleCopyStoreId()}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-white border border-slate-200 hover:bg-slate-100 rounded-lg shrink-0 cursor-pointer"
          >
            {copied ? <Check className="w-3.5 h-3.5 text-teal-700" /> : <Copy className="w-3.5 h-3.5" />}
            <span>{copied ? 'Copied' : 'Copy ID'}</span>
          </button>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
          {activePlanList.filter((p) => p.id !== 'trial').map((p) => (
            <div key={p.id} className="p-4 border border-slate-200 rounded-lg space-y-1.5">
              <div className="font-semibold text-slate-900">{p.label}</div>
              <div className="text-sm font-mono font-semibold text-teal-700">
                {formatMoney(p.monthlyFeeMmk, 'MMK')}
                <span className="text-[11px] font-sans font-normal text-slate-500">/mo</span>
              </div>
              <div className="text-[11px] text-slate-500">
                {p.maxProducts.toLocaleString()} SKUs · {p.maxUsers} staff
              </div>
            </div>
          ))}
        </div>

        <div className="text-center text-xs text-slate-500">
          Renewal Contact: <span className="font-mono text-slate-800">{PLATFORM_ADMIN_EMAIL}</span>
        </div>

        <div className="flex flex-wrap items-center justify-center gap-2 pt-2 border-t border-slate-100">
          <button
            onClick={onRetry}
            className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-lg cursor-pointer"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            <span>Check Renewal Status</span>
          </button>
          <button
            onClick={onSignOut}
            className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-slate-600 border border-slate-200 hover:bg-slate-50 rounded-lg cursor-pointer"
          >
            <LogOut className="w-3.5 h-3.5" />
            <span>Sign Out</span>
          </button>
        </div>
      </div>
    </div>
  );
}
