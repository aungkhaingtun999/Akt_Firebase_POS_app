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
    summary: 'Full POS & ERP trial for 14 days (up to 200 SKUs, 3 staff).',
  },
  starter: {
    id: 'starter',
    label: 'Starter Shop',
    labelMm: 'အခြေခံဆိုင်',
    monthlyFeeMmk: 25000,
    maxProducts: 1000,
    maxUsers: 5,
    summary: 'Ideal for single minimarts and retail shops.',
  },
  business: {
    id: 'business',
    label: 'Business Pro',
    labelMm: 'စီးပွားရေး Pro',
    monthlyFeeMmk: 55000,
    maxProducts: 10000,
    maxUsers: 20,
    summary: 'Multi-branch warehouses, wholesale pricing, and full reports.',
  },
  enterprise: {
    id: 'enterprise',
    label: 'Enterprise',
    labelMm: 'လုပ်ငန်းကြီး',
    monthlyFeeMmk: 95000,
    maxProducts: 100000,
    maxUsers: 100,
    summary: 'High-volume retail chains and distribution centers.',
  },
};

export const SAAS_PLAN_LIST: SaasPlanConfig[] = [
  SAAS_PLANS.trial,
  SAAS_PLANS.starter,
  SAAS_PLANS.business,
  SAAS_PLANS.enterprise,
];

export function daysUntilExpiry(expiresAtMs: number): number {
  return Math.ceil((expiresAtMs - Date.now()) / 86400000);
}

export function getEffectiveLicenseStatus(license: TenantLicense | null): SubscriptionStatus {
  if (!license) return 'active';
  if (license.status === 'suspended') return 'suspended';
  if (license.expiresAtMs <= Date.now()) return 'expired';
  return license.status;
}

export function isLicenseBlocked(
  license: TenantLicense | null,
  userEmail?: string | null,
): boolean {
  if (isPlatformAdminEmail(userEmail)) return false;
  if (!license) return false;
  const eff = getEffectiveLicenseStatus(license);
  return eff === 'suspended' || eff === 'expired';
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
