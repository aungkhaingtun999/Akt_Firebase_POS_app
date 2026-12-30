import {
  collection,
  doc,
  getDoc,
  getDocs,
  limit,
  onSnapshot,
  orderBy,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  startAfter,
  where,
  type DocumentData,
  type Query,
  type QueryDocumentSnapshot,
  type QuerySnapshot,
} from 'firebase/firestore';
import { OperationType, db, handleFirestoreError } from '../lib/firebase';
import {
  DEFAULT_BULK_BILLING_POLICY,
  aggregateStoreSalesVolume,
  getMonthDateRange,
  getUtcMonthKey,
  isValidBillingPeriod,
  type BulkBillingPlanItem,
  type BulkBillingPolicy,
  type CommissionSettlementRecord,
  type CommissionSettlementStatus,
  type TenantSalesVolumeSnapshot,
} from '../lib/platformRevenue';
import type { PricingAuditEntry, SaaSJournalEntry } from '../lib/dynamicPricing';
import type { BillingTier, SettlementCycle } from '../lib/saasBilling';
import type { Sale, TenantPayment } from '../types/erp';

const SETTLEMENTS_COL = 'commissionSettlements';
const LICENSES_COL = 'tenantLicenses';
const PAYMENTS_COL = 'tenantPayments';
const AUDIT_COL = 'pricingAuditLogs';
const PLATFORM_SETTINGS_COL = 'platformSettings';
const BULK_BILLING_DOC_ID = 'bulkBillingPolicy';

/**
 * Aggregates real completed/partial POS sales volume for each tenant store in a UTC month.
 * Uses a single bounded getDocs query per store (no polling intervals).
 * Platform Admin already has read permission via isStoreMember(storeId).
 */
export async function fetchAllTenantsMonthlyVolume(
  storeIds: string[],
  periodKey: string = getUtcMonthKey(),
): Promise<Record<string, TenantSalesVolumeSnapshot>> {
  const uniqueIds = Array.from(new Set(storeIds.filter((id) => Boolean(id && id.trim()))));
  const result: Record<string, TenantSalesVolumeSnapshot> = {};
  const safePeriod = isValidBillingPeriod(periodKey) ? periodKey : getUtcMonthKey();
  const { startDate, endDate } = getMonthDateRange(safePeriod);
  const PAGE_SIZE = 500;
  const MAX_PAGES = 20; // safety ceiling: up to 10,000 sales per store per month
  const CONCURRENCY = 6;

  let cursorIdx = 0;
  const workers = Array.from({ length: Math.min(CONCURRENCY, uniqueIds.length) }, async () => {
    while (cursorIdx < uniqueIds.length) {
      const storeId = uniqueIds[cursorIdx];
      cursorIdx += 1;
      try {
        const sales: Sale[] = [];
        let lastDoc: QueryDocumentSnapshot<DocumentData> | null = null;
        for (let page = 0; page < MAX_PAGES; page += 1) {
          const q: Query<DocumentData> = lastDoc
            ? query(
                collection(db, 'stores', storeId, 'sales'),
                where('saleDate', '>=', startDate),
                where('saleDate', '<=', endDate),
                orderBy('saleDate', 'desc'),
                startAfter(lastDoc),
                limit(PAGE_SIZE),
              )
            : query(
                collection(db, 'stores', storeId, 'sales'),
                where('saleDate', '>=', startDate),
                where('saleDate', '<=', endDate),
                orderBy('saleDate', 'desc'),
                limit(PAGE_SIZE),
              );
          const snap: QuerySnapshot<DocumentData> = await getDocs(q);
          for (const d of snap.docs) {
            sales.push({ id: d.id, ...(d.data() as Record<string, unknown>) } as Sale);
          }
          if (snap.docs.length < PAGE_SIZE) break;
          lastDoc = snap.docs[snap.docs.length - 1];
        }
        result[storeId] = aggregateStoreSalesVolume(storeId, sales, safePeriod);
      } catch {
        // Keep store absent from live map rather than fabricating volume
      }
    }
  });
  await Promise.all(workers);

  return result;
}

function serializeSettlement(s: CommissionSettlementRecord, isCreate: boolean): Record<string, unknown> {
  const data: Record<string, unknown> = {
    settlementId: s.settlementId,
    tenantId: s.tenantId,
    ownerEmail: s.ownerEmail ? s.ownerEmail.trim().toLowerCase().slice(0, 120) : null,
    businessName: s.businessName.slice(0, 120),
    tier: s.tier,
    periodKey: s.periodKey.slice(0, 16),
    cycle: s.cycle,
    grossVolumeMmk: Math.max(0, Math.round(s.grossVolumeMmk)),
    refundsMmk: Math.max(0, Math.round(s.refundsMmk)),
    netVolumeMmk: Math.max(0, Math.round(s.netVolumeMmk)),
    txCount: Math.max(0, Math.round(s.txCount)),
    commissionBps: Math.max(0, Math.min(2500, Math.round(s.commissionBps))),
    flatFeeMmk: Math.max(0, Math.round(s.flatFeeMmk)),
    commissionAccruedMmk: Math.max(0, Math.round(s.commissionAccruedMmk)),
    flatFeeTotalMmk: Math.max(0, Math.round(s.flatFeeTotalMmk)),
    totalCommissionMmk: Math.max(0, Math.round(s.totalCommissionMmk)),
    paidAmountMmk: Math.max(0, Math.round(s.paidAmountMmk)),
    outstandingAmountMmk: Math.max(0, Math.round(s.outstandingAmountMmk)),
    status: s.status,
    invoiceNo: s.invoiceNo ? s.invoiceNo.slice(0, 64) : null,
    paymentRef: s.paymentRef ? s.paymentRef.slice(0, 80) : null,
    dueAtMs: s.dueAtMs,
    settledAtMs: s.settledAtMs ?? null,
    idempotencyKey: s.idempotencyKey.slice(0, 128),
    ledgerEntryId: s.ledgerEntryId ? s.ledgerEntryId.slice(0, 128) : null,
    createdAtMs: s.createdAtMs,
    updatedAt: serverTimestamp(),
  };
  if (isCreate) data.createdAt = serverTimestamp();
  return data;
}

function deserializeSettlement(d: Record<string, unknown>, id: string): CommissionSettlementRecord {
  return {
    settlementId: String(d.settlementId || id),
    tenantId: String(d.tenantId || ''),
    ownerEmail: typeof d.ownerEmail === 'string' && d.ownerEmail.trim() ? d.ownerEmail.trim().toLowerCase() : null,
    businessName: String(d.businessName || ''),
    tier: (d.tier as BillingTier) || 'basic',
    periodKey: String(d.periodKey || ''),
    cycle: (d.cycle as SettlementCycle) || 'monthly',
    grossVolumeMmk: Number(d.grossVolumeMmk) || 0,
    refundsMmk: Number(d.refundsMmk) || 0,
    netVolumeMmk: Number(d.netVolumeMmk) || 0,
    txCount: Number(d.txCount) || 0,
    commissionBps: Number(d.commissionBps) || 0,
    flatFeeMmk: Number(d.flatFeeMmk) || 0,
    commissionAccruedMmk: Number(d.commissionAccruedMmk) || 0,
    flatFeeTotalMmk: Number(d.flatFeeTotalMmk) || 0,
    totalCommissionMmk: Number(d.totalCommissionMmk) || 0,
    paidAmountMmk: Number(d.paidAmountMmk) || 0,
    outstandingAmountMmk: Number(d.outstandingAmountMmk) || 0,
    status: (d.status as CommissionSettlementStatus) || 'pending',
    invoiceNo: typeof d.invoiceNo === 'string' ? d.invoiceNo : null,
    paymentRef: typeof d.paymentRef === 'string' ? d.paymentRef : null,
    dueAtMs: Number(d.dueAtMs) || Date.now(),
    settledAtMs: typeof d.settledAtMs === 'number' ? d.settledAtMs : null,
    idempotencyKey: String(d.idempotencyKey || id),
    ledgerEntryId: typeof d.ledgerEntryId === 'string' ? d.ledgerEntryId : null,
    createdAtMs: Number(d.createdAtMs) || Date.now(),
  };
}

export function subscribeCommissionSettlements(
  onData: (records: CommissionSettlementRecord[]) => void,
  onError?: (err: unknown) => void,
): () => void {
  const q = query(collection(db, SETTLEMENTS_COL), orderBy('createdAtMs', 'desc'), limit(200));
  return onSnapshot(
    q,
    (snap) => {
      onData(snap.docs.map((docSnap) => deserializeSettlement(docSnap.data() as Record<string, unknown>, docSnap.id)));
    },
    (err) => {
      if (onError) onError(err);
      else handleFirestoreError(err, OperationType.LIST, SETTLEMENTS_COL);
    },
  );
}

function toTimestampMs(val: unknown): number {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (val && typeof val === 'object' && 'seconds' in val && typeof (val as { seconds: number }).seconds === 'number') {
    return (val as { seconds: number }).seconds * 1000;
  }
  return 0;
}

/**
 * Tenant-scoped subscription to commission settlement invoices.
 * Combines:
 *   1) Real-time list query by verified ownerEmail (for all new/updated invoices across months)
 *   2) Real-time list query by tenantId when storeId === authUid
 *   3) Targeted single-doc getDoc for license.lastCommissionPeriod (so already-issued legacy
 *      invoices written before ownerEmail was added still appear immediately via allow get -> isStoreMember)
 */
export function subscribeTenantCommissionSettlements(
  params: {
    storeId: string;
    authUid: string;
    ownerEmail?: string | null;
    authEmail?: string | null;
    lastCommissionPeriod?: string | null;
  },
  onData: (records: CommissionSettlementRecord[]) => void,
  onError?: (err: unknown) => void,
): () => void {
  const { storeId, authUid, lastCommissionPeriod } = params;
  const ownerEmailLower = (params.ownerEmail || '').trim().toLowerCase();
  const authEmailLower = (params.authEmail || '').trim().toLowerCase();
  const byId = new Map<string, CommissionSettlementRecord>();
  const unsubs: Array<() => void> = [];
  let cancelled = false;

  const emit = () => {
    if (cancelled) return;
    const rows = Array.from(byId.values())
      .filter((r) => r.tenantId === storeId)
      .sort((a, b) => {
        const pCmp = (b.periodKey || '').localeCompare(a.periodKey || '');
        if (pCmp !== 0) return pCmp;
        return (b.createdAtMs || 0) - (a.createdAtMs || 0);
      });
    onData(rows);
  };

  const mergeDocs = (records: CommissionSettlementRecord[]) => {
    for (const r of records) {
      if (r.tenantId === storeId) {
        byId.set(r.settlementId, r);
      }
    }
    emit();
  };

  // 1) Targeted legacy getDoc using lastCommissionPeriod from tenantLicenses
  if (lastCommissionPeriod && /^\d{4}-\d{2}$/.test(lastCommissionPeriod.trim())) {
    const period = lastCommissionPeriod.trim();
    const legacyId = `stl_${storeId}_monthly_${period}`;
    getDoc(doc(db, SETTLEMENTS_COL, legacyId))
      .then((snap) => {
        if (cancelled || !snap.exists()) return;
        const rec = deserializeSettlement(snap.data() as Record<string, unknown>, snap.id);
        mergeDocs([rec]);
      })
      .catch((err) => {
        if (onError) onError(err);
      });
  }

  // 2) Owner-email scoped real-time listener (matches Firestore allow list rule safely)
  if (authEmailLower && ownerEmailLower && authEmailLower === ownerEmailLower) {
    const q = query(
      collection(db, SETTLEMENTS_COL),
      where('ownerEmail', '==', authEmailLower),
      limit(100),
    );
    unsubs.push(
      onSnapshot(
        q,
        (snap) => {
          mergeDocs(
            snap.docs.map((d) => deserializeSettlement(d.data() as Record<string, unknown>, d.id)),
          );
        },
        (err) => {
          if (onError) onError(err);
        },
      ),
    );
  }

  // 3) UID-owned store real-time listener (matches tenantId == request.auth.uid)
  if (storeId && authUid && storeId === authUid) {
    const q = query(
      collection(db, SETTLEMENTS_COL),
      where('tenantId', '==', storeId),
      limit(100),
    );
    unsubs.push(
      onSnapshot(
        q,
        (snap) => {
          mergeDocs(
            snap.docs.map((d) => deserializeSettlement(d.data() as Record<string, unknown>, d.id)),
          );
        },
        (err) => {
          if (onError) onError(err);
        },
      ),
    );
  }

  return () => {
    cancelled = true;
    for (const u of unsubs) u();
  };
}

/**
 * Tenant-scoped subscription to immutable SaaS subscription payments (tenantPayments).
 * Strictly filters queries to auth.uid or verified ownerEmail so Firestore rules pass safely.
 */
export function subscribeTenantPayments(
  params: {
    storeId: string;
    authUid: string;
    ownerEmail?: string | null;
    authEmail?: string | null;
  },
  onData: (records: TenantPayment[]) => void,
  onError?: (err: unknown) => void,
): () => void {
  const { storeId, authUid } = params;
  const ownerEmailLower = (params.ownerEmail || '').trim().toLowerCase();
  const authEmailLower = (params.authEmail || '').trim().toLowerCase();
  const byId = new Map<string, TenantPayment>();
  const unsubs: Array<() => void> = [];
  let cancelled = false;

  const emit = () => {
    if (cancelled) return;
    const rows = Array.from(byId.values())
      .filter((p) => p.storeId === storeId)
      .sort((a, b) => toTimestampMs(b.createdAt) - toTimestampMs(a.createdAt));
    onData(rows);
  };

  if (authEmailLower && ownerEmailLower && authEmailLower === ownerEmailLower) {
    const q = query(
      collection(db, PAYMENTS_COL),
      where('ownerEmail', '==', authEmailLower),
      limit(100),
    );
    unsubs.push(
      onSnapshot(
        q,
        (snap) => {
          for (const d of snap.docs) {
            const p = { id: d.id, ...(d.data() as Omit<TenantPayment, 'id'>) };
            if (p.storeId === storeId) byId.set(p.id, p);
          }
          emit();
        },
        (err) => {
          if (onError) onError(err);
        },
      ),
    );
  } else if (storeId && authUid && storeId === authUid) {
    const q = query(
      collection(db, PAYMENTS_COL),
      where('storeId', '==', storeId),
      limit(100),
    );
    unsubs.push(
      onSnapshot(
        q,
        (snap) => {
          for (const d of snap.docs) {
            const p = { id: d.id, ...(d.data() as Omit<TenantPayment, 'id'>) };
            if (p.storeId === storeId) byId.set(p.id, p);
          }
          emit();
        },
        (err) => {
          if (onError) onError(err);
        },
      ),
    );
  }

  return () => {
    cancelled = true;
    for (const u of unsubs) u();
  };
}

export interface PersistCommissionSettlementParams {
  settlement: CommissionSettlementRecord;
  isNew: boolean;
  journalEntry: SaaSJournalEntry | null;
  actor: string;
  licensePatch: {
    monthlySalesVolumeMmk: number;
    monthlyTxCount: number;
    commissionAccruedMmk: number;
    commissionPaidMmk: number;
    commissionOutstandingMmk: number;
    lastCommissionPeriod: string;
    unpaidBalanceDueAtMs: number | null;
  };
}

/**
 * Atomically writes or updates a monthly commission settlement invoice, updates
 * the tenant's cached commission summary fields on tenantLicenses, and appends
 * an immutable audit trail entry to pricingAuditLogs.
 */
export async function persistCommissionSettlement(params: PersistCommissionSettlementParams): Promise<void> {
  const { settlement, isNew, journalEntry, actor, licensePatch } = params;
  const nowMs = Date.now();
  const audit: PricingAuditEntry = {
    id: `pa_stl_${nowMs.toString(36)}_${settlement.tenantId.slice(-4)}`,
    action: settlement.status === 'paid' ? 'COMMISSION_SETTLED' : 'COMMISSION_INVOICED',
    actor: actor.slice(0, 120),
    versionId: settlement.settlementId,
    summary: `${settlement.status === 'paid' ? 'Settled' : 'Invoiced'} ${settlement.periodKey} commission for ${settlement.businessName}: ${settlement.totalCommissionMmk.toLocaleString('en-US')} MMK (paid ${settlement.paidAmountMmk.toLocaleString('en-US')} MMK${journalEntry ? `, GL ${journalEntry.entryId}` : ''})`,
    occurredAtMs: nowMs,
  };

  try {
    const stlRef = doc(db, SETTLEMENTS_COL, settlement.settlementId);
    const licRef = doc(db, LICENSES_COL, settlement.tenantId);
    const auditRef = doc(db, AUDIT_COL, audit.id);

    await runTransaction(db, async (tx) => {
      const [stlSnap, licSnap] = await Promise.all([tx.get(stlRef), tx.get(licRef)]);
      if (!licSnap.exists()) {
        throw new Error(`Tenant license "${settlement.tenantId}" no longer exists.`);
      }
      if (stlSnap.exists()) {
        const existingStatus = String((stlSnap.data() as Record<string, unknown>).status ?? '');
        if (existingStatus === 'paid') {
          throw new Error(
            `Settlement "${settlement.settlementId}" is already paid and cannot be overwritten.`,
          );
        }
      }

      const creating = isNew && !stlSnap.exists();
      tx.set(stlRef, serializeSettlement(settlement, creating), creating ? {} : { merge: true });
      tx.update(licRef, {
        monthlySalesVolumeMmk: Math.max(0, Math.round(licensePatch.monthlySalesVolumeMmk)),
        monthlyTxCount: Math.max(0, Math.round(licensePatch.monthlyTxCount)),
        commissionAccruedMmk: Math.max(0, Math.round(licensePatch.commissionAccruedMmk)),
        commissionPaidMmk: Math.max(0, Math.round(licensePatch.commissionPaidMmk)),
        commissionOutstandingMmk: Math.max(0, Math.round(licensePatch.commissionOutstandingMmk)),
        lastCommissionPeriod: licensePatch.lastCommissionPeriod.slice(0, 16),
        unpaidBalanceDueAtMs: licensePatch.unpaidBalanceDueAtMs,
        updatedAt: serverTimestamp(),
      });
      tx.set(auditRef, {
        id: audit.id,
        action: audit.action,
        actor: audit.actor,
        versionId: audit.versionId,
        summary: audit.summary.slice(0, 400),
        occurredAtMs: audit.occurredAtMs,
        createdAt: serverTimestamp(),
      });
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `${SETTLEMENTS_COL}/${settlement.settlementId}`);
  }
}

function deserializeBulkBillingPolicy(raw: Record<string, unknown> | undefined): BulkBillingPolicy {
  if (!raw) return { ...DEFAULT_BULK_BILLING_POLICY };
  const mode = raw.mode === 'auto' ? 'auto' : 'manual';
  const rawDay = Number(raw.autoRunDay);
  const autoRunDay = Number.isFinite(rawDay) ? Math.max(1, Math.min(28, Math.round(rawDay))) : 1;
  const cleanPeriod = (v: unknown): string | null =>
    typeof v === 'string' && isValidBillingPeriod(v) ? v : null;

  return {
    mode,
    autoEnabled: Boolean(raw.autoEnabled),
    autoRunDay,
    defaultManualPeriod: cleanPeriod(raw.defaultManualPeriod),
    skipZeroCommission: raw.skipZeroCommission === undefined ? true : Boolean(raw.skipZeroCommission),
    skipAlreadyIssued: raw.skipAlreadyIssued === undefined ? true : Boolean(raw.skipAlreadyIssued),
    lastAutoRunPeriod: cleanPeriod(raw.lastAutoRunPeriod),
    lastRunAtMs: typeof raw.lastRunAtMs === 'number' && Number.isFinite(raw.lastRunAtMs) ? raw.lastRunAtMs : null,
    lastRunMode: raw.lastRunMode === 'auto' || raw.lastRunMode === 'manual' ? raw.lastRunMode : null,
    lastRunPeriod: cleanPeriod(raw.lastRunPeriod),
    lastRunSummary: typeof raw.lastRunSummary === 'string' ? raw.lastRunSummary.slice(0, 300) : null,
    updatedByEmail: typeof raw.updatedByEmail === 'string' ? raw.updatedByEmail.slice(0, 120) : null,
  };
}

export function subscribeBulkBillingPolicy(
  onData: (policy: BulkBillingPolicy) => void,
  onError?: (err: unknown) => void,
): () => void {
  return onSnapshot(
    doc(db, PLATFORM_SETTINGS_COL, BULK_BILLING_DOC_ID),
    (snap) => {
      onData(deserializeBulkBillingPolicy(snap.exists() ? (snap.data() as Record<string, unknown>) : undefined));
    },
    (err) => {
      if (onError) onError(err);
    },
  );
}

export async function saveBulkBillingPolicy(
  policy: BulkBillingPolicy,
  updatedByEmail: string,
): Promise<void> {
  const cleanPeriod = (v: string | null | undefined): string | null =>
    typeof v === 'string' && isValidBillingPeriod(v) ? v : null;

  const payload: Record<string, unknown> = {
    mode: policy.mode === 'auto' ? 'auto' : 'manual',
    autoEnabled: Boolean(policy.autoEnabled),
    autoRunDay: Math.max(1, Math.min(28, Math.round(policy.autoRunDay || 1))),
    defaultManualPeriod: cleanPeriod(policy.defaultManualPeriod),
    skipZeroCommission: Boolean(policy.skipZeroCommission),
    skipAlreadyIssued: Boolean(policy.skipAlreadyIssued),
    lastAutoRunPeriod: cleanPeriod(policy.lastAutoRunPeriod),
    lastRunAtMs: typeof policy.lastRunAtMs === 'number' && Number.isFinite(policy.lastRunAtMs) ? Math.max(0, Math.round(policy.lastRunAtMs)) : null,
    lastRunMode: policy.lastRunMode === 'auto' || policy.lastRunMode === 'manual' ? policy.lastRunMode : null,
    lastRunPeriod: cleanPeriod(policy.lastRunPeriod),
    lastRunSummary: policy.lastRunSummary ? policy.lastRunSummary.slice(0, 300) : null,
    updatedByEmail: updatedByEmail.slice(0, 120),
    updatedAt: serverTimestamp(),
  };

  try {
    await setDoc(doc(db, PLATFORM_SETTINGS_COL, BULK_BILLING_DOC_ID), payload, { merge: true });
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `${PLATFORM_SETTINGS_COL}/${BULK_BILLING_DOC_ID}`);
  }
}

/**
 * Executes a planned bulk billing run atomically per tenant (preserving cross-period
 * license balances and immutable audit logs) without aborting other tenants if one fails.
 */
export async function persistBulkCommissionSettlements(params: {
  items: BulkBillingPlanItem[];
  existingSettlementIds: Set<string>;
  actor: string;
}): Promise<{ succeeded: string[]; failed: { tenantId: string; businessName: string; message: string }[] }> {
  const succeeded: string[] = [];
  const failed: { tenantId: string; businessName: string; message: string }[] = [];

  for (const item of params.items) {
    try {
      await persistCommissionSettlement({
        settlement: item.settlement,
        isNew: !params.existingSettlementIds.has(item.settlement.settlementId),
        journalEntry: item.journalEntry,
        actor: params.actor,
        licensePatch: item.licensePatch,
      });
      succeeded.push(item.tenantId);
    } catch (err) {
      failed.push({
        tenantId: item.tenantId,
        businessName: item.businessName,
        message: err instanceof Error ? err.message : 'Write failed',
      });
    }
  }

  return { succeeded, failed };
}
