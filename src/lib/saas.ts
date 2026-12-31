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

export const SUBSCRIPTION_GRACE_PERIOD_DAYS = 7;
export const SUBSCRIPTION_GRACE_PERIOD_MS = SUBSCRIPTION_GRACE_PERIOD_DAYS * 86400000;

export function daysUntilExpiry(expiresAtMs: number): number {
  return Math.ceil((expiresAtMs - Date.now()) / 86400000);
}

export function isInSubscriptionGracePeriod(
  license: TenantLicense | null,
  nowMs: number = Date.now(),
): boolean {
  if (!license || license.plan === 'trial' || license.status !== 'active') return false;
  const expiry = Number(license.expiresAtMs);
  return Number.isFinite(expiry)
    && expiry > 0
    && nowMs >= expiry
    && nowMs < expiry + SUBSCRIPTION_GRACE_PERIOD_MS;
}

export function daysRemainingInSubscriptionGracePeriod(
  license: TenantLicense | null,
  nowMs: number = Date.now(),
): number {
  if (!isInSubscriptionGracePeriod(license, nowMs) || !license) return 0;
  return Math.max(0, Math.ceil((Number(license.expiresAtMs) + SUBSCRIPTION_GRACE_PERIOD_MS - nowMs) / 86400000));
}

export function getEffectiveLicenseStatus(
  license: TenantLicense | null,
  nowMs: number = Date.now(),
): SubscriptionStatus {
  if (!license) return 'active';
  if (license.status === 'suspended') return 'suspended';
  // Trial access is retired immediately, including existing Trial licenses.
  if (license.plan === 'trial' || license.status === 'trial') return 'expired';
  const expiry = Number(license.expiresAtMs);
  if (!Number.isFinite(expiry) || expiry <= 0) return 'expired';
  if (license.status === 'expired') return 'expired';
  if (nowMs >= expiry + SUBSCRIPTION_GRACE_PERIOD_MS) return 'expired';
  return license.status;
}

export function isLicenseBlocked(
  license: TenantLicense | null,
  userEmail?: string | null,
): boolean {
  if (isPlatformAdminEmail(userEmail)) return false;
  // A missing tenant license is never an authorization grant. Platform Admin
  // bypass is handled above; ordinary tenant sessions fail closed.
  if (!license) return true;
  const eff = getEffectiveLicenseStatus(license);
  return eff === 'suspended' || eff === 'expired';
}

export function isTenantSyncAuthorized(
  license: TenantLicense | null,
  userEmail?: string | null,
): boolean {
  if (isPlatformAdminEmail(userEmail)) return true;
  if (!license || license.plan === 'trial' || license.status !== 'active') return false;
  const eff = getEffectiveLicenseStatus(license);
  return license.syncEnabled === true && eff === 'active';
}

export function formatDateShort(ms: number): string {
  if (!ms) return '—';
  return new Date(ms).toLocaleDateString('en-GB', {
    year: 'numeric',
    month: 'short',
    day: '2-digit',
  });
}
