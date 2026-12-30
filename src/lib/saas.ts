import type { SubscriptionPlan, SubscriptionStatus, TenantLicense } from '../types/erp';

export const PLATFORM_ADMIN_EMAIL = 'aungkhaingtun.999@gmail.com';

export function isPlatformAdminEmail(email?: string | null): boolean {
  return Boolean(email && email.trim().toLowerCase() === PLATFORM_ADMIN_EMAIL);
}

export interface SaasPlanConfig {
  id: SubscriptionPlan;
  label: string;
  labelMm: string;
  monthlyFeeMmk: number;
  maxProducts: number;
  maxUsers: number;
  durationDays?: number;
  summary: string;
}

export const SAAS_PLANS: Record<SubscriptionPlan, SaasPlanConfig> = {
  trial: {
    id: 'trial',
    label: '14-Day Trial',
    labelMm: '၁၄ ရက် အစမ်းသုံး',
    monthlyFeeMmk: 0,
    maxProducts: 200,
    maxUsers: 3,
    durationDays: 14,
    summary: 'Full POS & ERP trial for 14 days (up to 200 SKUs, 3 staff).',
  },
  starter: {
    id: 'starter',
    label: 'Starter Shop',
    labelMm: 'အခြေခံဆိုင်',
    monthlyFeeMmk: 25000,
    maxProducts: 1000,
    maxUsers: 5,
    durationDays: 30,
    summary: 'Ideal for single minimarts and retail shops.',
  },
  business: {
    id: 'business',
    label: 'Business Pro',
    labelMm: 'စီးပွားရေး Pro',
    monthlyFeeMmk: 55000,
    maxProducts: 10000,
    maxUsers: 20,
    durationDays: 30,
    summary: 'Multi-branch warehouses, wholesale pricing, and full reports.',
  },
  enterprise: {
    id: 'enterprise',
    label: 'Enterprise',
    labelMm: 'လုပ်ငန်းကြီး',
    monthlyFeeMmk: 95000,
    maxProducts: 100000,
    maxUsers: 100,
    durationDays: 30,
    summary: 'High-volume retail chains and distribution centers.',
  },
};

export const SAAS_PLAN_ORDER: SubscriptionPlan[] = [
  'trial',
  'starter',
  'business',
  'enterprise',
];

export const SAAS_PLAN_LIST: SaasPlanConfig[] = SAAS_PLAN_ORDER.map((id) => SAAS_PLANS[id]);

export function mergeSaasPlans(
  overrides?: Partial<Record<SubscriptionPlan, Partial<SaasPlanConfig>>> | null,
): Record<SubscriptionPlan, SaasPlanConfig> {
  const result = {} as Record<SubscriptionPlan, SaasPlanConfig>;
  for (const id of SAAS_PLAN_ORDER) {
    const base = SAAS_PLANS[id];
    const ov = overrides?.[id];
    result[id] = ov
      ? {
          id,
          label: typeof ov.label === 'string' && ov.label.trim() ? ov.label.trim().slice(0, 60) : base.label,
          labelMm: typeof ov.labelMm === 'string' && ov.labelMm.trim() ? ov.labelMm.trim().slice(0, 80) : base.labelMm,
          monthlyFeeMmk:
            typeof ov.monthlyFeeMmk === 'number' && Number.isFinite(ov.monthlyFeeMmk) && ov.monthlyFeeMmk >= 0
              ? Math.round(ov.monthlyFeeMmk)
              : base.monthlyFeeMmk,
          maxProducts:
            typeof ov.maxProducts === 'number' && Number.isFinite(ov.maxProducts) && ov.maxProducts >= 1
              ? Math.round(ov.maxProducts)
              : base.maxProducts,
          maxUsers:
            typeof ov.maxUsers === 'number' && Number.isFinite(ov.maxUsers) && ov.maxUsers >= 1
              ? Math.round(ov.maxUsers)
              : base.maxUsers,
          durationDays:
            typeof ov.durationDays === 'number' && Number.isFinite(ov.durationDays) && ov.durationDays >= 1
              ? Math.round(ov.durationDays)
              : base.durationDays ?? (id === 'trial' ? 14 : 30),
          summary: typeof ov.summary === 'string' ? ov.summary.trim().slice(0, 240) : base.summary,
        }
      : { ...base };
  }
  return result;
}

export function daysUntilExpiry(expiresAtMs: number): number {
  return Math.ceil((expiresAtMs - Date.now()) / 86400000);
}

export type TenantAccessReasonCode =
  | 'missing'
  | 'deleted'
  | 'suspended'
  | 'expired'
  | 'sync_disabled';

export interface TenantAccessCheck {
  allowed: boolean;
  reasonCode?: TenantAccessReasonCode;
  message?: string;
}

export function getEffectiveLicenseStatus(
  license: TenantLicense | null,
  nowMs: number = Date.now(),
): SubscriptionStatus {
  if (!license) return 'active';
  if (license.status === 'deleted') return 'deleted';
  if (license.status === 'suspended') return 'suspended';
  if (license.expiresAtMs <= nowMs) return 'expired';
  return license.status;
}

export function verifyTenantAccess(
  license: TenantLicense | null | undefined,
  opts?: {
    userEmail?: string | null;
    requireSyncEnabled?: boolean;
    allowTrial?: boolean;
    nowMs?: number;
  },
): TenantAccessCheck {
  if (isPlatformAdminEmail(opts?.userEmail)) {
    return { allowed: true };
  }
  const nowMs = opts?.nowMs ?? Date.now();
  if (!license) {
    return {
      allowed: false,
      reasonCode: 'missing',
      message: 'This store account no longer exists or has been removed by the platform administrator.',
    };
  }
  if (license.status === 'deleted') {
    return {
      allowed: false,
      reasonCode: 'deleted',
      message: 'This store account has been deleted and all access has been revoked.',
    };
  }
  if (license.status === 'suspended') {
    return {
      allowed: false,
      reasonCode: 'suspended',
      message: 'This store account is currently suspended. Contact the platform administrator.',
    };
  }
  if (license.status === 'expired' || !(Number(license.expiresAtMs) > nowMs)) {
    return {
      allowed: false,
      reasonCode: 'expired',
      message: 'This store subscription has expired. Please renew to restore access.',
    };
  }
  const allowTrial = opts?.allowTrial ?? true;
  if (license.status !== 'active' && !(allowTrial && license.status === 'trial')) {
    return {
      allowed: false,
      reasonCode: 'suspended',
      message: 'This store account is not active.',
    };
  }
  if (opts?.requireSyncEnabled && license.syncEnabled !== true) {
    return {
      allowed: false,
      reasonCode: 'sync_disabled',
      message: 'Cloud sync and API access are disabled for this store.',
    };
  }
  return { allowed: true };
}

export function getCombinedUnpaidBalanceMmk(license: TenantLicense | null): {
  subscriptionUnpaidMmk: number;
  commissionOutstandingMmk: number;
  totalDueMmk: number;
  daysOverdue: number;
} {
  if (!license) {
    return { subscriptionUnpaidMmk: 0, commissionOutstandingMmk: 0, totalDueMmk: 0, daysOverdue: 0 };
  }
  const nowMs = Date.now();
  const expiredDays = license.expiresAtMs <= nowMs ? Math.floor((nowMs - license.expiresAtMs) / 86400000) : 0;
  const commDueDays =
    license.unpaidBalanceDueAtMs && license.unpaidBalanceDueAtMs <= nowMs
      ? Math.floor((nowMs - license.unpaidBalanceDueAtMs) / 86400000)
      : 0;
  const subscriptionUnpaidMmk = expiredDays > 0 ? Math.max(0, Math.round(license.monthlyFee || 0)) : 0;
  const commissionOutstandingMmk = Math.max(0, Math.round(license.commissionOutstandingMmk || 0));
  return {
    subscriptionUnpaidMmk,
    commissionOutstandingMmk,
    totalDueMmk: subscriptionUnpaidMmk + commissionOutstandingMmk,
    daysOverdue: Math.max(expiredDays, commDueDays),
  };
}

export function isLicenseBlocked(
  license: TenantLicense | null,
  userEmail?: string | null,
): boolean {
  if (isPlatformAdminEmail(userEmail)) return false;
  if (!license) return false;
  const eff = getEffectiveLicenseStatus(license);
  if (eff === 'deleted' || eff === 'suspended' || eff === 'expired') return true;
  // Enforce Past Due -> Grace -> Suspended lock when commission invoice stays unpaid past 14-day grace window
  const arrears = getCombinedUnpaidBalanceMmk(license);
  return arrears.commissionOutstandingMmk > 0 && arrears.daysOverdue >= 14;
}

export function isTenantSyncAuthorized(
  license: TenantLicense | null,
  userEmail?: string | null,
): boolean {
  if (isPlatformAdminEmail(userEmail)) return true;
  if (!license) return false;
  const eff = getEffectiveLicenseStatus(license);
  return license.syncEnabled === true && (eff === 'trial' || eff === 'active');
}

export function formatDateShort(ms: number): string {
  if (!ms) return '—';
  return new Date(ms).toLocaleDateString('en-GB', {
    year: 'numeric',
    month: 'short',
    day: '2-digit',
  });
}
