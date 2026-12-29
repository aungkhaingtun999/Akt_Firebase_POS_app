import {
  collection,
  doc,
  getDocs,
  limit,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  where,
  writeBatch,
} from 'firebase/firestore';
import { OperationType, db, handleFirestoreError } from '../lib/firebase';
import {
  aggregateStoreSalesVolume,
  getUtcMonthKey,
  type CommissionSettlementRecord,
  type CommissionSettlementStatus,
  type TenantSalesVolumeSnapshot,
} from '../lib/platformRevenue';
import type { PricingAuditEntry, SaaSJournalEntry } from '../lib/dynamicPricing';
import type { BillingTier, SettlementCycle } from '../lib/saasBilling';
import type { Sale } from '../types/erp';

const SETTLEMENTS_COL = 'commissionSettlements';
const LICENSES_COL = 'tenantLicenses';
const AUDIT_COL = 'pricingAuditLogs';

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
  const monthStart = `${periodKey}-01`;

  await Promise.all(
    uniqueIds.map(async (storeId) => {
      try {
        const q = query(
          collection(db, 'stores', storeId, 'sales'),
          where('saleDate', '>=', monthStart),
          orderBy('saleDate', 'desc'),
          limit(500),
        );
        const snap = await getDocs(q);
        const sales = snap.docs.map((d) => ({ id: d.id, ...(d.data() as Record<string, unknown>) }) as Sale);
        result[storeId] = aggregateStoreSalesVolume(storeId, sales, periodKey);
      } catch {
        // Keep store absent from live map rather than fabricating volume
      }
    }),
  );

  return result;
}

function serializeSettlement(s: CommissionSettlementRecord, isCreate: boolean): Record<string, unknown> {
  const data: Record<string, unknown> = {
    settlementId: s.settlementId,
    tenantId: s.tenantId,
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
    const batch = writeBatch(db);
    batch.set(
      doc(db, SETTLEMENTS_COL, settlement.settlementId),
      serializeSettlement(settlement, isNew),
      isNew ? {} : { merge: true },
    );
    batch.update(doc(db, LICENSES_COL, settlement.tenantId), {
      monthlySalesVolumeMmk: Math.max(0, Math.round(licensePatch.monthlySalesVolumeMmk)),
      monthlyTxCount: Math.max(0, Math.round(licensePatch.monthlyTxCount)),
      commissionAccruedMmk: Math.max(0, Math.round(licensePatch.commissionAccruedMmk)),
      commissionPaidMmk: Math.max(0, Math.round(licensePatch.commissionPaidMmk)),
      commissionOutstandingMmk: Math.max(0, Math.round(licensePatch.commissionOutstandingMmk)),
      lastCommissionPeriod: licensePatch.lastCommissionPeriod.slice(0, 16),
      unpaidBalanceDueAtMs: licensePatch.unpaidBalanceDueAtMs,
      updatedAt: serverTimestamp(),
    });
    batch.set(doc(db, AUDIT_COL, audit.id), {
      id: audit.id,
      action: audit.action,
      actor: audit.actor,
      versionId: audit.versionId,
      summary: audit.summary.slice(0, 400),
      occurredAtMs: audit.occurredAtMs,
      createdAt: serverTimestamp(),
    });
    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `${SETTLEMENTS_COL}/${settlement.settlementId}`);
  }
}
