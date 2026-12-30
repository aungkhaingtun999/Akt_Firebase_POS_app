import {
  collection,
  doc,
  getDoc,
  getDocFromServer,
  getDocs,
  getDocsFromServer,
  query,
  serverTimestamp,
  updateDoc,
  where,
  writeBatch,
  type Query,
  type DocumentData,
} from 'firebase/firestore';
import { db, commitOfflineSafe } from '../lib/firebase';
import { todayIsoDate } from '../lib/format';
import {
  exportLocalMediaBundle,
  importLocalMediaBundle,
  type LocalMediaBackupBundle,
} from '../lib/localMediaStore';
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
  'supplierPayments',
  'refunds',
  'inventoryMovements',
  'auditLogs',
  'pricingRules',
  'expenses',
  'shifts',
  'cashDrawerTransactions',
  'members',
] as const;

export type StoreBackupCollectionName = (typeof STORE_BACKUP_COLLECTIONS)[number];

/** Safe dependency order when restoring collections with foreign-key IDs. */
export const RESTORE_COLLECTION_ORDER: readonly StoreBackupCollectionName[] = [
  'categories',
  'warehouses',
  'products',
  'fifoLots',
  'customers',
  'suppliers',
  'pricingRules',
  'expenses',
  'members',
  'sales',
  'purchases',
  'refunds',
  'inventoryMovements',
  'shifts',
  'supplierPayments',
  'cashDrawerTransactions',
  'auditLogs',
];

export const STORE_COLLECTION_LABELS: Record<StoreBackupCollectionName, string> = {
  categories: 'Categories',
  warehouses: 'Warehouses',
  products: 'Products',
  fifoLots: 'FIFO Cost Lots',
  customers: 'Customers',
  suppliers: 'Suppliers',
  sales: 'Sales Invoices',
  purchases: 'Purchases',
  supplierPayments: 'Supplier Payments',
  refunds: 'Refunds',
  inventoryMovements: 'Stock Movements',
  auditLogs: 'Audit Logs',
  pricingRules: 'Pricing Rules',
  expenses: 'Expenses',
  shifts: 'Cash Shifts',
  cashDrawerTransactions: 'Cash Drawer Logs',
  members: 'Staff Members',
};

const SENSITIVE_FIELDS = new Set([
  'adminPinHash',
  'adminPinSalt',
  'pinHash',
  'pinSalt',
  'totpSecret',
  'recoveryCodeHashes',
  'recoverySetId',
  'usedRecoveryCount',
  'lastUsedTotpStep',
  'lastVerifiedAtMs',
  'lastAttemptAtMs',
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

async function fetchAllDocs(qRef: Query<DocumentData>): Promise<{
  docs: Record<string, unknown>[];
  fromServer: boolean;
}> {
  const online = typeof navigator === 'undefined' || navigator.onLine;
  if (online) {
    try {
      const snap = await getDocsFromServer(qRef);
      return {
        docs: snap.docs.map(
          (d) => serializeForBackup({ id: d.id, ...d.data() }) as Record<string, unknown>,
        ),
        fromServer: true,
      };
    } catch {
      // Fallback below
    }
  }
  const snap = await getDocs(qRef);
  return {
    docs: snap.docs.map(
      (d) => serializeForBackup({ id: d.id, ...d.data() }) as Record<string, unknown>,
    ),
    fromServer: false,
  };
}

async function fetchSingleDoc(pathSegs: [string, string]): Promise<{
  data: Record<string, unknown> | null;
  fromServer: boolean;
}> {
  const ref = doc(db, pathSegs[0], pathSegs[1]);
  const online = typeof navigator === 'undefined' || navigator.onLine;
  if (online) {
    try {
      const snap = await getDocFromServer(ref);
      return {
        data: snap.exists()
          ? (serializeForBackup({ id: snap.id, ...snap.data() }) as Record<string, unknown>)
          : null,
        fromServer: true,
      };
    } catch {
      // Fallback below
    }
  }
  const snap = await getDoc(ref);
  return {
    data: snap.exists()
      ? (serializeForBackup({ id: snap.id, ...snap.data() }) as Record<string, unknown>)
      : null,
    fromServer: false,
  };
}

export interface SingleTenantBackupSnapshot {
  schemaVersion: 3 | 4;
  backupType: 'tenant';
  exportedAt: string;
  source?: 'server' | 'mixed' | 'local_snapshot';
  storeId: string;
  storeName: string;
  ownerEmail?: string;
  plan?: string;
  status?: string;
  storeCurrency?: string;
  storeProfile: Record<string, unknown> | null;
  license?: Record<string, unknown> | null;
  payments?: Record<string, unknown>[];
  storeInvites?: Record<string, unknown>[];
  localMedia?: LocalMediaBackupBundle | null;
  counts: Record<StoreBackupCollectionName, number>;
  totalRecords: number;
  data: Record<StoreBackupCollectionName, Record<string, unknown>[]>;
  warning?: string;
}

export interface AllTenantsBackupSnapshot {
  schemaVersion: 3 | 4;
  backupType: 'platform_all_tenants';
  exportedAt: string;
  exportedBy: string;
  summary: {
    tenantCount: number;
    totalRecords: number;
    totalPayments: number;
    totalSignupRequests?: number;
    totalTenantEmails?: number;
    totalStoreInvites?: number;
    totalChangeLogs: number;
    warningsCount: number;
  };
  platform: {
    tenantLicenses: Record<string, unknown>[];
    tenantPayments: Record<string, unknown>[];
    signupRequests?: Record<string, unknown>[];
    tenantEmails?: Record<string, unknown>[];
    storeInvites?: Record<string, unknown>[];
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

export interface ExportSingleTenantOptions {
  storeName?: string;
  ownerEmail?: string;
  plan?: string;
  status?: string;
  /** When true, queries payments/invites strictly as platform admin using where('storeId','==',storeId). */
  isPlatformAdmin?: boolean;
  /** Current signed-in user UID (helps tenant owners query own storeInvites/tenantPayments safely). */
  actorUid?: string;
  /** Include device-only product photos & barcode PNGs from local IndexedDB. */
  includeLocalMedia?: boolean;
  /** Optional pre-fetched invites/payments to avoid duplicate reads during ALL_TENANTS backup. */
  prefetchedPayments?: Record<string, unknown>[];
  prefetchedInvites?: Record<string, unknown>[];
  prefetchedLicense?: Record<string, unknown> | null;
  /** Optional in-memory fallback map used only if both server and cache reads fail while offline. */
  fallbackData?: Partial<Record<StoreBackupCollectionName, Record<string, unknown>[]>>;
  onProgress?: (progress: BackupProgress) => void;
}

export async function exportSingleTenantBackup(
  storeId: string,
  meta?: ExportSingleTenantOptions,
): Promise<SingleTenantBackupSnapshot> {
  const data = {} as Record<StoreBackupCollectionName, Record<string, unknown>[]>;
  const counts = {} as Record<StoreBackupCollectionName, number>;
  let storeProfile: Record<string, unknown> | null = null;
  let license: Record<string, unknown> | null = meta?.prefetchedLicense ?? null;
  let payments: Record<string, unknown>[] = meta?.prefetchedPayments ?? [];
  let storeInvites: Record<string, unknown>[] = meta?.prefetchedInvites ?? [];
  let localMedia: LocalMediaBackupBundle | null = null;
  let totalRecords = 0;
  let serverHits = 0;
  let localHits = 0;
  const warnings: string[] = [];

  const totalSteps = STORE_BACKUP_COLLECTIONS.length + (meta?.includeLocalMedia ? 3 : 2);
  let step = 0;

  // 1. Store profile doc
  step += 1;
  meta?.onProgress?.({
    current: step,
    total: totalSteps,
    label: 'Reading store profile & settings...',
    percent: Math.round((step / totalSteps) * 100),
  });
  try {
    const res = await fetchSingleDoc(['stores', storeId]);
    storeProfile = res.data;
    if (res.fromServer) serverHits += 1;
    else localHits += 1;
  } catch (err) {
    warnings.push(`storeProfile: ${err instanceof Error ? err.message : 'read error'}`);
  }

  // 2. All 15 store subcollections (NO limit() cap!)
  for (const colName of STORE_BACKUP_COLLECTIONS) {
    step += 1;
    meta?.onProgress?.({
      current: step,
      total: totalSteps,
      label: `Exporting ${STORE_COLLECTION_LABELS[colName]}...`,
      percent: Math.round((step / totalSteps) * 100),
    });
    try {
      const res = await fetchAllDocs(collection(db, 'stores', storeId, colName));
      data[colName] = res.docs;
      counts[colName] = res.docs.length;
      totalRecords += res.docs.length;
      if (res.fromServer) serverHits += 1;
      else localHits += 1;
    } catch (err) {
      const fb = meta?.fallbackData?.[colName];
      if (Array.isArray(fb)) {
        data[colName] = fb.map((row) => serializeForBackup(row) as Record<string, unknown>);
        counts[colName] = data[colName].length;
        totalRecords += counts[colName];
        localHits += 1;
        warnings.push(`${colName}: exported from local view (${err instanceof Error ? err.message : 'read error'})`);
      } else {
        data[colName] = [];
        counts[colName] = 0;
        warnings.push(`${colName}: ${err instanceof Error ? err.message : 'read error'}`);
      }
    }
  }

  // 3. Store license, payments, and invites (complete metadata)
  step += 1;
  meta?.onProgress?.({
    current: step,
    total: totalSteps,
    label: 'Exporting license, billing & staff invites...',
    percent: Math.round((step / totalSteps) * 100),
  });
  if (meta?.prefetchedLicense === undefined) {
    try {
      const licRes = await fetchSingleDoc(['tenantLicenses', storeId]);
      license = licRes.data;
    } catch {
      // Non-fatal (e.g., platform admin own store has no license doc)
    }
  }

  if (meta?.prefetchedPayments === undefined) {
    try {
      const canQueryByStore = meta?.isPlatformAdmin || (meta?.actorUid && meta.actorUid === storeId);
      const qPay = canQueryByStore
        ? query(collection(db, 'tenantPayments'), where('storeId', '==', storeId))
        : meta?.ownerEmail
          ? query(collection(db, 'tenantPayments'), where('ownerEmail', '==', meta.ownerEmail.toLowerCase()))
          : null;
      if (qPay) {
        const payRes = await fetchAllDocs(qPay);
        payments = payRes.docs;
      }
    } catch {
      // Non-fatal (e.g., staff role)
    }
  }

  if (meta?.prefetchedInvites === undefined) {
    try {
      const qInv = meta?.isPlatformAdmin
        ? query(collection(db, 'storeInvites'), where('storeId', '==', storeId))
        : meta?.actorUid && meta.actorUid === storeId
          ? query(collection(db, 'storeInvites'), where('ownerId', '==', storeId))
          : null;
      if (qInv) {
        const invRes = await fetchAllDocs(qInv);
        storeInvites = invRes.docs;
      }
    } catch {
      // Non-fatal (e.g., staff role or custom storeId)
    }
  }

  // 4. Optional local IndexedDB product photos & barcode labels
  if (meta?.includeLocalMedia) {
    step += 1;
    meta?.onProgress?.({
      current: step,
      total: totalSteps,
      label: 'Bundling local product photos & barcodes...',
      percent: 98,
    });
    try {
      localMedia = await exportLocalMediaBundle(storeId);
    } catch (err) {
      warnings.push(`localMedia: ${err instanceof Error ? err.message : 'local media read error'}`);
    }
  }

  const profileName =
    typeof storeProfile?.name === 'string' && storeProfile.name.trim()
      ? storeProfile.name
      : undefined;
  const storeCurrency =
    typeof storeProfile?.currency === 'string' ? storeProfile.currency : 'MMK';

  const source: SingleTenantBackupSnapshot['source'] =
    serverHits > 0 && localHits === 0
      ? 'server'
      : serverHits > 0 && localHits > 0
        ? 'mixed'
        : 'local_snapshot';

  meta?.onProgress?.({
    current: totalSteps,
    total: totalSteps,
    label: 'Backup ready.',
    percent: 100,
  });

  return {
    schemaVersion: 4,
    backupType: 'tenant',
    exportedAt: new Date().toISOString(),
    source,
    storeId,
    storeName: meta?.storeName || profileName || storeId,
    ownerEmail: meta?.ownerEmail || (typeof license?.ownerEmail === 'string' ? license.ownerEmail : undefined),
    plan: meta?.plan || (typeof license?.plan === 'string' ? license.plan : undefined),
    status: meta?.status || (typeof license?.status === 'string' ? license.status : undefined),
    storeCurrency,
    storeProfile,
    license,
    payments,
    storeInvites,
    ...(meta?.includeLocalMedia ? { localMedia } : {}),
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

  // Fetch freshest, UNLIMITED platform-level collections from server
  let licenseRows: Record<string, unknown>[] = licenses.map(
    (l) => serializeForBackup(l) as Record<string, unknown>,
  );
  let paymentRows: Record<string, unknown>[] = payments.map(
    (p) => serializeForBackup(p) as Record<string, unknown>,
  );
  let signupRequestRows: Record<string, unknown>[] = [];
  let tenantEmailRows: Record<string, unknown>[] = [];
  let storeInviteRows: Record<string, unknown>[] = [];
  let changeLogRows: Record<string, unknown>[] = [];

  const totalSteps = licenses.length + 2;
  onProgress?.({
    current: 0,
    total: totalSteps,
    label: 'Reading all platform collections (licenses, payments, sign-ups, locks, invites, logs)...',
    percent: 4,
  });

  try {
    const res = await fetchAllDocs(collection(db, 'tenantLicenses'));
    licenseRows = res.docs;
  } catch (err) {
    warnings.push(`tenantLicenses: ${err instanceof Error ? err.message : 'read error'}`);
  }

  try {
    const res = await fetchAllDocs(collection(db, 'tenantPayments'));
    paymentRows = res.docs;
  } catch (err) {
    warnings.push(`tenantPayments: ${err instanceof Error ? err.message : 'read error'}`);
  }

  try {
    const res = await fetchAllDocs(collection(db, 'signupRequests'));
    signupRequestRows = res.docs;
  } catch (err) {
    warnings.push(`signupRequests: ${err instanceof Error ? err.message : 'read error'}`);
  }

  try {
    const res = await fetchAllDocs(collection(db, 'tenantEmails'));
    tenantEmailRows = res.docs;
  } catch (err) {
    warnings.push(`tenantEmails: ${err instanceof Error ? err.message : 'read error'}`);
  }

  try {
    const res = await fetchAllDocs(collection(db, 'storeInvites'));
    storeInviteRows = res.docs;
  } catch (err) {
    warnings.push(`storeInvites: ${err instanceof Error ? err.message : 'read error'}`);
  }

  try {
    const res = await fetchAllDocs(collection(db, 'ownerChangeLogs'));
    changeLogRows = res.docs;
  } catch (err) {
    warnings.push(`ownerChangeLogs: ${err instanceof Error ? err.message : 'read error'}`);
  }

  // Group payments, invites, and licenses by storeId for fast per-tenant attachment
  const paymentsByStore = new Map<string, Record<string, unknown>[]>();
  for (const p of paymentRows) {
    const sid = typeof p.storeId === 'string' ? p.storeId : '';
    if (!sid) continue;
    const arr = paymentsByStore.get(sid) ?? [];
    arr.push(p);
    paymentsByStore.set(sid, arr);
  }

  const invitesByStore = new Map<string, Record<string, unknown>[]>();
  for (const inv of storeInviteRows) {
    const sid = typeof inv.storeId === 'string' ? inv.storeId : '';
    if (!sid) continue;
    const arr = invitesByStore.get(sid) ?? [];
    arr.push(inv);
    invitesByStore.set(sid, arr);
  }

  const licenseByStore = new Map<string, Record<string, unknown>>();
  for (const l of licenseRows) {
    const sid = typeof l.storeId === 'string' && l.storeId ? l.storeId : String(l.id ?? '');
    if (!sid) continue;
    licenseByStore.set(sid, l);
  }

  // Collect every unique tenant storeId from licenses, email lock index, and payment ledger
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
  for (const e of tenantEmailRows) {
    const sid = typeof e.storeId === 'string' ? e.storeId : '';
    if (!sid || storeMap.has(sid)) continue;
    storeMap.set(sid, {
      storeId: sid,
      storeName: `Store ${sid.slice(0, 10)}`,
      ownerEmail: typeof e.ownerEmail === 'string' ? e.ownerEmail : undefined,
      status: 'unlicensed',
    });
  }
  for (const p of paymentRows) {
    const sid = typeof p.storeId === 'string' ? p.storeId : '';
    if (!sid || storeMap.has(sid)) continue;
    storeMap.set(sid, {
      storeId: sid,
      storeName: typeof p.storeName === 'string' ? p.storeName : `Store ${sid.slice(0, 10)}`,
      ownerEmail: typeof p.ownerEmail === 'string' ? p.ownerEmail : undefined,
      status: 'archived',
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

    const snapshot = await exportSingleTenantBackup(target.storeId, {
      ...target,
      isPlatformAdmin: true,
      prefetchedLicense: licenseByStore.get(target.storeId) ?? null,
      prefetchedPayments: paymentsByStore.get(target.storeId) ?? [],
      prefetchedInvites: invitesByStore.get(target.storeId) ?? [],
    });
    if (snapshot.warning) {
      warnings.push(`${target.storeName} (${target.storeId}): ${snapshot.warning}`);
    }
    totalRecords += snapshot.totalRecords;
    tenants.push(snapshot);
  }

  onProgress?.({
    current: tenantTargets.length,
    total: tenantTargets.length,
    label: 'Finalizing complete platform backup...',
    percent: 100,
  });

  return {
    schemaVersion: 4,
    backupType: 'platform_all_tenants',
    exportedAt: new Date().toISOString(),
    exportedBy,
    summary: {
      tenantCount: tenants.length,
      totalRecords,
      totalPayments: paymentRows.length,
      totalSignupRequests: signupRequestRows.length,
      totalTenantEmails: tenantEmailRows.length,
      totalStoreInvites: storeInviteRows.length,
      totalChangeLogs: changeLogRows.length,
      warningsCount: warnings.length,
    },
    platform: {
      tenantLicenses: licenseRows,
      tenantPayments: paymentRows,
      signupRequests: signupRequestRows,
      tenantEmails: tenantEmailRows,
      storeInvites: storeInviteRows,
      ownerChangeLogs: changeLogRows,
    },
    tenants,
    warnings,
  };
}

export function buildTenantBackupFilename(storeName: string): string {
  return `akt_a_ss_tenant_${sanitizeBackupFilename(storeName)}_${todayIsoDate()}.json`;
}

export function buildAllTenantsBackupFilename(): string {
  return `akt_a_ss_ALL_TENANTS_FULL_backup_${todayIsoDate()}.json`;
}

/* -------------------------------------------------------------------------- */
/*  Full 15-Collection Restore with Schema Sanitization & ID Preservation     */
/* -------------------------------------------------------------------------- */

const ALLOWED_KEYS_MAP: Record<StoreBackupCollectionName, readonly string[]> = {
  categories: ['ownerId', 'name', 'nameMm', 'createdAt', 'updatedAt'],
  warehouses: [
    'ownerId', 'code', 'name', 'location', 'isDefault',
    'isActive', 'archivedAtMs', 'archivedBy', 'archiveReason',
    'createdAt', 'updatedAt',
  ],
  products: [
    'ownerId', 'sku', 'barcode', 'name', 'nameMm', 'categoryId', 'unit',
    'retailPrice', 'wholesalePrice', 'lastCost', 'stock', 'minStock',
    'imageUrl', 'brand', 'batchNo', 'mfgDate', 'expiryDate', 'location',
    'supplierName', 'description', 'isActive', 'createdAt', 'updatedAt',
  ],
  fifoLots: [
    'ownerId', 'productId', 'warehouseId', 'sourceType', 'sourceRef',
    'batchNo', 'mfgDate', 'expiryDate', 'unitCost', 'qtyInitial',
    'qtyRemaining', 'receivedAtMs', 'createdAt', 'updatedAt',
  ],
  customers: [
    'ownerId', 'name', 'phone', 'address', 'tier',
    'balance', 'totalSpent', 'points', 'createdAt', 'updatedAt',
  ],
  suppliers: [
    'ownerId', 'name', 'contactName', 'phone', 'address',
    'balance', 'creditBalance', 'totalPurchased',
    'paymentTermsDays', 'preferredPaymentMethod', 'isActive',
    'createdAt', 'updatedAt',
  ],
  sales: [
    'ownerId', 'invoiceNo', 'warehouseId', 'customerId', 'customerName',
    'pricingTier', 'items', 'subtotal', 'discountAmount', 'taxAmount',
    'total', 'totalCogs', 'grossProfit', 'refundedAmount', 'paymentMethod',
    'splitPayments', 'paymentRef', 'cashReceived', 'changeGiven', 'status', 'note',
    'saleDate', 'createdAt', 'updatedAt',
  ],
  purchases: [
    'ownerId', 'poNumber', 'grnNumber', 'supplierInvoiceNo', 'dueDate',
    'paidMethod', 'fundingSource', 'supplierId', 'supplierName', 'warehouseId',
    'items', 'total', 'paidAmount', 'paymentStatus', 'status', 'note',
    'purchaseDate', 'createdAt', 'updatedAt',
  ],
  supplierPayments: [
    'ownerId', 'paymentNo', 'supplierId', 'supplierName', 'paymentDate',
    'totalAmount', 'cashFromDrawer', 'creditNoteUsed', 'creditAdded',
    'parts', 'allocations', 'shiftId', 'status', 'approvalRequestId',
    'idempotencyKey', 'note', 'createdByEmail', 'createdByName',
    'voidReason', 'voidedAtMs', 'voidedBy', 'createdAtMs',
    'createdAt', 'updatedAt',
  ],
  refunds: [
    'ownerId', 'saleId', 'invoiceNo', 'items', 'refundAmount',
    'restock', 'reason', 'createdAt',
  ],
  inventoryMovements: [
    'ownerId', 'productId', 'productName', 'warehouseId', 'type',
    'qtyChange', 'unitCost', 'refNo', 'note', 'createdAt',
  ],
  auditLogs: [
    'ownerId', 'action', 'entity', 'entityRef', 'summary', 'actorEmail', 'createdAt',
  ],
  pricingRules: [
    'ownerId', 'name', 'ruleType', 'scope', 'targetId', 'customerTier',
    'minQty', 'discountType', 'discountValue', 'startDate', 'endDate',
    'priority', 'isActive', 'createdAt', 'updatedAt',
  ],
  expenses: [
    'ownerId', 'category', 'title', 'amount', 'expenseDate',
    'paymentMethod', 'note', 'createdAt', 'updatedAt',
  ],
  shifts: [
    'ownerId', 'status', 'cashierEmail', 'openingCash', 'cashSalesTotal',
    'payInTotal', 'payOutSupplierCash', 'payOutExpensesCash', 'payOutOtherCash',
    'expectedCash', 'actualCash', 'variance', 'openedAtMs', 'closedAtMs',
    'note', 'createdAt', 'updatedAt',
  ],
  cashDrawerTransactions: [
    'ownerId', 'shiftId', 'type', 'direction', 'amount', 'refNo',
    'supplierPaymentId', 'note', 'actorEmail', 'createdAtMs', 'createdAt',
  ],
  members: [
    'ownerId', 'email', 'displayName', 'phone', 'role', 'status',
    'permissions', 'maxDiscountPct', 'assignedWarehouseId', 'pinHash',
    'pinSalt', 'note', 'createdAt', 'updatedAt',
  ],
};

const NO_UPDATED_AT = new Set<StoreBackupCollectionName>([
  'refunds',
  'inventoryMovements',
  'auditLogs',
  'cashDrawerTransactions',
]);

const VALID_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;

function sanitizeRestoreDocId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 128);
  return VALID_ID_RE.test(cleaned) ? cleaned : null;
}

function buildSanitizedDoc(
  colName: StoreBackupCollectionName,
  raw: Record<string, unknown>,
  storeId: string,
): {
  payload: Record<string, unknown>;
  followUpUpdate?: Record<string, unknown>;
} {
  const allowed = new Set(ALLOWED_KEYS_MAP[colName]);
  const payload: Record<string, unknown> = {};

  for (const [key, val] of Object.entries(raw)) {
    if (!allowed.has(key)) continue;
    if (val === undefined || val === null) continue;
    if (key === 'ownerId' || key === 'createdAt' || key === 'updatedAt') continue;
    payload[key] = val;
  }

  // Always scope ownership to target store & stamp server timestamps
  payload.ownerId = storeId;
  payload.createdAt = serverTimestamp();
  if (!NO_UPDATED_AT.has(colName)) {
    payload.updatedAt = serverTimestamp();
  }

  // Two-step restore for sales with refunded/partial_refund status (enforced by Firestore rules)
  if (colName === 'sales') {
    const origStatus = typeof payload.status === 'string' ? payload.status : 'completed';
    const origRefunded =
      typeof payload.refundedAmount === 'number' && Number.isFinite(payload.refundedAmount)
        ? Math.max(0, payload.refundedAmount)
        : 0;
    const total =
      typeof payload.total === 'number' && Number.isFinite(payload.total)
        ? Math.max(0, payload.total)
        : 0;
    payload.status = 'completed';
    payload.refundedAmount = 0;

    if (origStatus === 'partial_refund' || origStatus === 'refunded' || origRefunded > 0) {
      const clampedRefunded = Math.min(total, origRefunded);
      if (clampedRefunded > 0) {
        return {
          payload,
          followUpUpdate: {
            status: clampedRefunded >= total ? 'refunded' : 'partial_refund',
            refundedAmount: clampedRefunded,
            updatedAt: serverTimestamp(),
          },
        };
      }
    }
  }

  // Two-step restore for closed cash shifts (create rule requires status == 'open')
  if (colName === 'shifts') {
    const origStatus = typeof payload.status === 'string' ? payload.status : 'open';
    const origActualCash = typeof payload.actualCash === 'number' ? payload.actualCash : undefined;
    const origVariance = typeof payload.variance === 'number' ? payload.variance : undefined;
    const origClosedAtMs = typeof payload.closedAtMs === 'number' ? payload.closedAtMs : undefined;
    const origNote = typeof payload.note === 'string' ? payload.note : undefined;
    const origCashSalesTotal =
      typeof payload.cashSalesTotal === 'number' ? payload.cashSalesTotal : 0;
    const origExpectedCash =
      typeof payload.expectedCash === 'number' ? payload.expectedCash : 0;

    payload.status = 'open';
    if (origStatus === 'closed') {
      const followUp: Record<string, unknown> = {
        status: 'closed',
        cashSalesTotal: origCashSalesTotal,
        expectedCash: origExpectedCash,
        updatedAt: serverTimestamp(),
      };
      if (origActualCash !== undefined) followUp.actualCash = origActualCash;
      if (origVariance !== undefined) followUp.variance = origVariance;
      if (origClosedAtMs !== undefined) followUp.closedAtMs = origClosedAtMs;
      if (origNote !== undefined) followUp.note = origNote;
      return { payload, followUpUpdate: followUp };
    }
  }

  // Ensure string-optional fields that happen to be empty don't break valid ID checks
  for (const idField of ['customerId', 'targetId', 'assignedWarehouseId']) {
    if (idField in payload && (typeof payload[idField] !== 'string' || !VALID_ID_RE.test(payload[idField] as string))) {
      delete payload[idField];
    }
  }

  return { payload };
}

export interface FullRestoreOptions {
  selectedCollections: StoreBackupCollectionName[];
  restoreStoreProfile?: boolean;
  restoreLocalMedia?: boolean;
  preserveIds?: boolean;
  onProgress?: (progress: BackupProgress) => void;
}

export interface FullRestoreResult {
  totalRestored: number;
  totalSkipped: number;
  restoredByCollection: Partial<Record<StoreBackupCollectionName, number>>;
  skippedByCollection: Partial<Record<StoreBackupCollectionName, number>>;
  storeProfileRestored: boolean;
  imagesRestored: number;
  barcodesRestored: number;
  errors: string[];
}

export async function restoreFullTenantBackup(
  storeId: string,
  backup: {
    exportedAt?: string;
    storeName?: string;
    storeProfile?: Record<string, unknown> | null;
    localMedia?: LocalMediaBackupBundle | null;
    data: Partial<Record<StoreBackupCollectionName, Record<string, unknown>[]>>;
  },
  options: FullRestoreOptions,
): Promise<FullRestoreResult> {
  const preserveIds = options.preserveIds !== false;
  const selectedSet = new Set(options.selectedCollections);
  const orderedCols = RESTORE_COLLECTION_ORDER.filter((c) => selectedSet.has(c));

  const restoredByCollection: Partial<Record<StoreBackupCollectionName, number>> = {};
  const skippedByCollection: Partial<Record<StoreBackupCollectionName, number>> = {};
  const errors: string[] = [];
  let totalRestored = 0;
  let totalSkipped = 0;
  let storeProfileRestored = false;
  let imagesRestored = 0;
  let barcodesRestored = 0;

  const totalSteps =
    orderedCols.length +
    (options.restoreStoreProfile && backup.storeProfile ? 1 : 0) +
    (options.restoreLocalMedia && backup.localMedia ? 1 : 0);
  let step = 0;

  // 1. Optional store profile update (safe editable fields only; PIN hashes never touched)
  if (options.restoreStoreProfile && backup.storeProfile) {
    step += 1;
    options.onProgress?.({
      current: step,
      total: Math.max(1, totalSteps),
      label: 'Restoring store settings & profile...',
      percent: Math.round((step / Math.max(1, totalSteps)) * 100),
    });
    const editableKeys = [
      'name', 'nameMm', 'phone', 'address', 'currency', 'taxRate',
      'lowStockThreshold', 'stockMethod', 'expiryAlertDays',
      'receiptFooter', 'language', 'paymentAccounts',
    ] as const;
    const patch: Record<string, unknown> = { updatedAt: serverTimestamp() };
    for (const k of editableKeys) {
      const v = backup.storeProfile[k];
      if (v !== undefined && v !== null) patch[k] = v;
    }
    try {
      await commitOfflineSafe(
        updateDoc(doc(db, 'stores', storeId), patch),
        'Restore store profile',
      );
      storeProfileRestored = true;
    } catch (err) {
      errors.push(`storeProfile: ${err instanceof Error ? err.message : 'update failed'}`);
    }
  }

  // 2. Restore each selected collection in dependency order
  for (const colName of orderedCols) {
    step += 1;
    const rawList = backup.data[colName];
    options.onProgress?.({
      current: step,
      total: Math.max(1, totalSteps),
      label: `Restoring ${STORE_COLLECTION_LABELS[colName]}...`,
      percent: Math.round((step / Math.max(1, totalSteps)) * 100),
    });

    if (!Array.isArray(rawList) || rawList.length === 0) {
      restoredByCollection[colName] = 0;
      skippedByCollection[colName] = 0;
      continue;
    }

    let existingIds = new Set<string>();
    if (preserveIds) {
      try {
        const existingSnap = await getDocs(collection(db, 'stores', storeId, colName));
        existingIds = new Set(existingSnap.docs.map((d) => d.id));
      } catch {
        existingIds = new Set<string>();
      }
    }

    const colRef = collection(db, 'stores', storeId, colName);
    const writes: {
      ref: ReturnType<typeof doc>;
      payload: Record<string, unknown>;
      followUpUpdate?: Record<string, unknown>;
    }[] = [];
    let skipped = 0;

    for (const raw of rawList) {
      if (!raw || typeof raw !== 'object') continue;
      const origId = sanitizeRestoreDocId(raw.id);
      const targetId = preserveIds
        ? origId ?? doc(colRef).id
        : origId
          ? `${origId.slice(0, 118)}_r${Date.now().toString(36).slice(-4)}`
          : doc(colRef).id;

      if (preserveIds && existingIds.has(targetId)) {
        skipped += 1;
        continue;
      }

      const { payload, followUpUpdate } = buildSanitizedDoc(colName, raw, storeId);
      writes.push({
        ref: doc(colRef, targetId),
        payload,
        followUpUpdate,
      });
    }

    let restored = 0;
    const BATCH_SIZE = 200;
    for (let i = 0; i < writes.length; i += BATCH_SIZE) {
      const slice = writes.slice(i, i + BATCH_SIZE);
      try {
        const batch = writeBatch(db);
        for (const w of slice) {
          batch.set(w.ref, w.payload);
        }
        await commitOfflineSafe(batch.commit(), `Restore ${colName}`);
        restored += slice.length;

        // Run follow-up updates for refunded sales or closed shifts
        const followUps = slice.filter((w) => w.followUpUpdate);
        if (followUps.length > 0) {
          const updBatch = writeBatch(db);
          for (const w of followUps) {
            updBatch.update(w.ref, w.followUpUpdate!);
          }
          await commitOfflineSafe(updBatch.commit(), `Finalize ${colName} statuses`);
        }
      } catch (err) {
        // Fallback: retry documents one-by-one so one bad historical row doesn't block all valid rows
        let singleFailCount = 0;
        let firstErr = err instanceof Error ? err.message : 'write failed';
        for (const w of slice) {
          try {
            const b = writeBatch(db);
            b.set(w.ref, w.payload);
            await commitOfflineSafe(b.commit(), `Restore ${colName} item`);
            if (w.followUpUpdate) {
              await commitOfflineSafe(updateDoc(w.ref, w.followUpUpdate), `Finalize ${colName} item`);
            }
            restored += 1;
          } catch (singleErr) {
            singleFailCount += 1;
            if (singleFailCount === 1 && singleErr instanceof Error) {
              firstErr = singleErr.message;
            }
          }
        }
        if (singleFailCount > 0) {
          errors.push(`${colName}: ${singleFailCount} record(s) skipped (${firstErr})`);
        }
      }
    }

    restoredByCollection[colName] = restored;
    skippedByCollection[colName] = skipped;
    totalRestored += restored;
    totalSkipped += skipped;
  }

  // 3. Optional bundled local media restore (device IndexedDB only)
  if (options.restoreLocalMedia && backup.localMedia && backup.localMedia.backupType === 'nexora_local_media') {
    step += 1;
    options.onProgress?.({
      current: step,
      total: Math.max(1, totalSteps),
      label: 'Restoring local product photos & barcodes...',
      percent: 98,
    });
    try {
      const mediaRes = await importLocalMediaBundle(storeId, backup.localMedia);
      imagesRestored = mediaRes.imagesRestored;
      barcodesRestored = mediaRes.barcodesRestored;
    } catch (err) {
      errors.push(`localMedia: ${err instanceof Error ? err.message : 'restore failed'}`);
    }
  }

  options.onProgress?.({
    current: Math.max(1, totalSteps),
    total: Math.max(1, totalSteps),
    label: 'Restore complete.',
    percent: 100,
  });

  return {
    totalRestored,
    totalSkipped,
    restoredByCollection,
    skippedByCollection,
    storeProfileRestored,
    imagesRestored,
    barcodesRestored,
    errors,
  };
}

export function isAllTenantsBackup(obj: unknown): obj is AllTenantsBackupSnapshot {
  if (!obj || typeof obj !== 'object') return false;
  const candidate = obj as Partial<AllTenantsBackupSnapshot>;
  return candidate.backupType === 'platform_all_tenants' && Array.isArray(candidate.tenants);
}
