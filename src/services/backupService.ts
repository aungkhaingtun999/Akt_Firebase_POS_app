import {
  collection,
  doc,
  getDoc,
  getDocs,
} from 'firebase/firestore';
import { db } from '../lib/firebase';
import { todayIsoDate } from '../lib/format';
import type { TenantLicense, TenantPayment } from '../types/erp';

export const STORE_BACKUP_COLLECTIONS = [
  'categories',
  'warehouses',
  'products',
  'fifoLots',
  'customers',
  'suppliers',
  'sales',
  'purchases',
  'refunds',
  'inventoryMovements',
  'auditLogs',
  'pricingRules',
  'expenses',
  'shifts',
  'members',
] as const;

export type StoreBackupCollectionName = (typeof STORE_BACKUP_COLLECTIONS)[number];

const SENSITIVE_FIELDS = new Set([
  'adminPinHash',
  'adminPinSalt',
  'pinHash',
  'pinSalt',
  'totpSecret',
  'recoveryCodeHashes',
]);

/**
 * Recursively converts Firestore Timestamps into ISO strings and strips credential hash fields.
 */
export function serializeForBackup(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value !== 'object') return value;
  if (value instanceof Date) return value.toISOString();

  const maybeTs = value as { toDate?: () => Date; seconds?: number; nanoseconds?: number };
  if (typeof maybeTs.toDate === 'function') {
    try {
      return maybeTs.toDate().toISOString();
    } catch {
      return String(value);
    }
  }
  if (typeof maybeTs.seconds === 'number' && typeof maybeTs.nanoseconds === 'number') {
    return new Date(maybeTs.seconds * 1000).toISOString();
  }

  if (Array.isArray(value)) {
    return value.map((item) => serializeForBackup(item));
  }

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_FIELDS.has(k)) continue;
    out[k] = serializeForBackup(v);
  }
  return out;
}

export function sanitizeBackupFilename(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return (cleaned || 'store').slice(0, 48);
}

export function downloadJsonBackup(filename: string, payload: unknown): void {
  const blob = new Blob([JSON.stringify(payload, null, 2)], {
    type: 'application/json;charset=utf-8;',
  });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export interface SingleTenantBackupSnapshot {
  schemaVersion: 3;
  backupType: 'tenant';
  exportedAt: string;
  storeId: string;
  storeName: string;
  ownerEmail?: string;
  plan?: string;
  status?: string;
  storeCurrency?: string;
  storeProfile: Record<string, unknown> | null;
  counts: Record<StoreBackupCollectionName, number>;
  totalRecords: number;
  data: Record<StoreBackupCollectionName, Record<string, unknown>[]>;
  warning?: string;
}

export interface AllTenantsBackupSnapshot {
  schemaVersion: 3;
  backupType: 'platform_all_tenants';
  exportedAt: string;
  exportedBy: string;
  summary: {
    tenantCount: number;
    totalRecords: number;
    totalPayments: number;
    totalChangeLogs: number;
    warningsCount: number;
  };
  platform: {
    tenantLicenses: Record<string, unknown>[];
    tenantPayments: Record<string, unknown>[];
    ownerChangeLogs: Record<string, unknown>[];
  };
  tenants: SingleTenantBackupSnapshot[];
  warnings: string[];
}

export interface BackupProgress {
  current: number;
  total: number;
  label: string;
  percent: number;
}

export async function exportSingleTenantBackup(
  storeId: string,
  meta?: {
    storeName?: string;
    ownerEmail?: string;
    plan?: string;
    status?: string;
  },
): Promise<SingleTenantBackupSnapshot> {
  const data = {} as Record<StoreBackupCollectionName, Record<string, unknown>[]>;
  const counts = {} as Record<StoreBackupCollectionName, number>;
  let storeProfile: Record<string, unknown> | null = null;
  let totalRecords = 0;
  const warnings: string[] = [];

  try {
    const storeSnap = await getDoc(doc(db, 'stores', storeId));
    if (storeSnap.exists()) {
      storeProfile = serializeForBackup({ id: storeSnap.id, ...storeSnap.data() }) as Record<
        string,
        unknown
      >;
    }
  } catch (err) {
    warnings.push(`storeProfile: ${err instanceof Error ? err.message : 'read error'}`);
  }

  for (const colName of STORE_BACKUP_COLLECTIONS) {
    try {
      const snap = await getDocs(collection(db, 'stores', storeId, colName));
      const rows = snap.docs.map(
        (d) => serializeForBackup({ id: d.id, ...d.data() }) as Record<string, unknown>,
      );
      data[colName] = rows;
      counts[colName] = rows.length;
      totalRecords += rows.length;
    } catch (err) {
      data[colName] = [];
      counts[colName] = 0;
      warnings.push(`${colName}: ${err instanceof Error ? err.message : 'read error'}`);
    }
  }

  const profileName =
    typeof storeProfile?.name === 'string' && storeProfile.name.trim()
      ? storeProfile.name
      : undefined;
  const storeCurrency =
    typeof storeProfile?.currency === 'string' ? storeProfile.currency : 'MMK';

  return {
    schemaVersion: 3,
    backupType: 'tenant',
    exportedAt: new Date().toISOString(),
    storeId,
    storeName: meta?.storeName || profileName || storeId,
    ownerEmail: meta?.ownerEmail,
    plan: meta?.plan,
    status: meta?.status,
    storeCurrency,
    storeProfile,
    counts,
    totalRecords,
    data,
    ...(warnings.length > 0 ? { warning: warnings.join('; ') } : {}),
  };
}

export async function exportAllTenantsBackup(params: {
  licenses: TenantLicense[];
  payments: TenantPayment[];
  exportedBy: string;
  onProgress?: (progress: BackupProgress) => void;
}): Promise<AllTenantsBackupSnapshot> {
  const { licenses, payments, exportedBy, onProgress } = params;
  const warnings: string[] = [];

  // Fetch freshest platform-level collections
  let licenseRows: Record<string, unknown>[] = licenses.map(
    (l) => serializeForBackup(l) as Record<string, unknown>,
  );
  let paymentRows: Record<string, unknown>[] = payments.map(
    (p) => serializeForBackup(p) as Record<string, unknown>,
  );
  let changeLogRows: Record<string, unknown>[] = [];

  const totalSteps = licenses.length + 1;
  onProgress?.({
    current: 0,
    total: totalSteps,
    label: 'Reading platform licenses, payments & owner audit trail...',
    percent: 4,
  });

  try {
    const licSnap = await getDocs(collection(db, 'tenantLicenses'));
    licenseRows = licSnap.docs.map(
      (d) => serializeForBackup({ id: d.id, ...d.data() }) as Record<string, unknown>,
    );
  } catch (err) {
    warnings.push(`tenantLicenses: ${err instanceof Error ? err.message : 'read error'}`);
  }

  try {
    const paySnap = await getDocs(collection(db, 'tenantPayments'));
    paymentRows = paySnap.docs.map(
      (d) => serializeForBackup({ id: d.id, ...d.data() }) as Record<string, unknown>,
    );
  } catch (err) {
    warnings.push(`tenantPayments: ${err instanceof Error ? err.message : 'read error'}`);
  }

  try {
    const logSnap = await getDocs(collection(db, 'ownerChangeLogs'));
    changeLogRows = logSnap.docs.map(
      (d) => serializeForBackup({ id: d.id, ...d.data() }) as Record<string, unknown>,
    );
  } catch (err) {
    warnings.push(`ownerChangeLogs: ${err instanceof Error ? err.message : 'read error'}`);
  }

  // Deduplicate store list from live licenses
  const storeMap = new Map<
    string,
    { storeId: string; storeName: string; ownerEmail?: string; plan?: string; status?: string }
  >();
  for (const l of licenseRows) {
    const sid = typeof l.storeId === 'string' && l.storeId ? l.storeId : String(l.id ?? '');
    if (!sid) continue;
    storeMap.set(sid, {
      storeId: sid,
      storeName: typeof l.storeName === 'string' ? l.storeName : sid,
      ownerEmail: typeof l.ownerEmail === 'string' ? l.ownerEmail : undefined,
      plan: typeof l.plan === 'string' ? l.plan : undefined,
      status: typeof l.status === 'string' ? l.status : undefined,
    });
  }

  const tenantTargets = Array.from(storeMap.values());
  const tenants: SingleTenantBackupSnapshot[] = [];
  let totalRecords = 0;

  for (let i = 0; i < tenantTargets.length; i += 1) {
    const target = tenantTargets[i];
    const step = i + 1;
    onProgress?.({
      current: step,
      total: tenantTargets.length,
      label: `Backing up ${step}/${tenantTargets.length}: ${target.storeName}`,
      percent: Math.min(99, Math.round((step / Math.max(1, tenantTargets.length + 1)) * 100)),
    });

    const snapshot = await exportSingleTenantBackup(target.storeId, target);
    if (snapshot.warning) {
      warnings.push(`${target.storeName} (${target.storeId}): ${snapshot.warning}`);
    }
    totalRecords += snapshot.totalRecords;
    tenants.push(snapshot);
  }

  onProgress?.({
    current: tenantTargets.length,
    total: tenantTargets.length,
    label: 'Finalizing backup file...',
    percent: 100,
  });

  return {
    schemaVersion: 3,
    backupType: 'platform_all_tenants',
    exportedAt: new Date().toISOString(),
    exportedBy,
    summary: {
      tenantCount: tenants.length,
      totalRecords,
      totalPayments: paymentRows.length,
      totalChangeLogs: changeLogRows.length,
      warningsCount: warnings.length,
    },
    platform: {
      tenantLicenses: licenseRows,
      tenantPayments: paymentRows,
      ownerChangeLogs: changeLogRows,
    },
    tenants,
    warnings,
  };
}

export function buildTenantBackupFilename(storeName: string): string {
  return `nexora_tenant_${sanitizeBackupFilename(storeName)}_${todayIsoDate()}.json`;
}

export function buildAllTenantsBackupFilename(): string {
  return `nexora_ALL_TENANTS_backup_${todayIsoDate()}.json`;
}
