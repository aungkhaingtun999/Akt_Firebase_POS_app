import {
  collection,
  doc,
  limit,
  onSnapshot,
  orderBy,
  query,
  runTransaction,
  serverTimestamp,
  writeBatch,
} from 'firebase/firestore';
import { OperationType, db, handleFirestoreError } from '../lib/firebase';
import { chunkForBatch } from '../lib/resilience';
import {
  toLegacyPlanConfig,
  type BillingDisplayCurrency,
  type PricingAuditEntry,
  type PricingPlanVersion,
  type PricingVersionStatus,
  type PriceChangePolicy,
  type SubscriptionPriceSnapshot,
} from '../lib/dynamicPricing';
import type { BillingTier } from '../lib/saasBilling';

const VERSIONS_COL = 'pricingVersions';
const SNAPSHOTS_COL = 'subscriptionPriceSnapshots';
const AUDIT_COL = 'pricingAuditLogs';

function serializeVersionDoc(v: PricingPlanVersion, isCreate: boolean): Record<string, unknown> {
  const docData: Record<string, unknown> = {
    versionId: v.versionId,
    versionNumber: v.versionNumber,
    tier: v.tier,
    status: v.status,
    label: v.label.slice(0, 60),
    monthlyFeesJson: JSON.stringify(v.monthlyFees),
    annualFeesJson: JSON.stringify(v.annualFees),
    regionOverridesJson: JSON.stringify(v.regionOverrides),
    featureFlagsJson: JSON.stringify(v.featureFlags),
    commissionBps: v.commissionBps,
    flatTxFeeMmk: v.flatTxFeeMmk,
    durationDays: v.durationDays,
    policy: v.policy,
    effectiveAtMs: v.effectiveAtMs,
    scheduledPublishAtMs: v.scheduledPublishAtMs ?? null,
    impactReviewedAtMs: v.impactReviewedAtMs ?? null,
    impactReviewedBy: v.impactReviewedBy ?? null,
    impactSummaryJson: v.impactSummary ? JSON.stringify(v.impactSummary) : null,
    approvalRef: v.approvalRef ?? null,
    approvedAtMs: v.approvedAtMs ?? null,
    approvedBy: v.approvedBy ?? null,
    changeSummary: v.changeSummary.slice(0, 400),
    rollbackFromVersionId: v.rollbackFromVersionId ?? null,
    createdBy: v.createdBy.slice(0, 120),
    createdAtMs: v.createdAtMs,
    publishedAtMs: v.publishedAtMs ?? null,
    publishedBy: v.publishedBy ?? null,
    updatedAt: serverTimestamp(),
  };
  if (isCreate) docData.createdAt = serverTimestamp();
  return docData;
}

function deserializeVersionDoc(data: Record<string, unknown>): PricingPlanVersion | null {
  try {
    const monthlyFees = JSON.parse(String(data.monthlyFeesJson || '{}')) as Record<BillingDisplayCurrency, number>;
    const annualFees = JSON.parse(String(data.annualFeesJson || '{}')) as Record<BillingDisplayCurrency, number>;
    const regionOverrides = JSON.parse(String(data.regionOverridesJson || '[]'));
    const featureFlags = JSON.parse(String(data.featureFlagsJson || '{}'));
    const impactSummary =
      typeof data.impactSummaryJson === 'string' && data.impactSummaryJson
        ? JSON.parse(data.impactSummaryJson)
        : null;

    return {
      versionId: String(data.versionId),
      versionNumber: Number(data.versionNumber) || 1,
      tier: data.tier as BillingTier,
      status: data.status as PricingVersionStatus,
      label: String(data.label || ''),
      monthlyFees,
      annualFees,
      regionOverrides: Array.isArray(regionOverrides) ? regionOverrides : [],
      featureFlags,
      commissionBps: Number(data.commissionBps) || 0,
      flatTxFeeMmk: Number(data.flatTxFeeMmk) || 0,
      durationDays: Number(data.durationDays) || 30,
      policy: data.policy as PriceChangePolicy,
      effectiveAtMs: Number(data.effectiveAtMs) || Date.now(),
      scheduledPublishAtMs: typeof data.scheduledPublishAtMs === 'number' ? data.scheduledPublishAtMs : null,
      impactReviewedAtMs: typeof data.impactReviewedAtMs === 'number' ? data.impactReviewedAtMs : null,
      impactReviewedBy: typeof data.impactReviewedBy === 'string' ? data.impactReviewedBy : null,
      impactSummary,
      approvalRef: typeof data.approvalRef === 'string' ? data.approvalRef : null,
      approvedAtMs: typeof data.approvedAtMs === 'number' ? data.approvedAtMs : null,
      approvedBy: typeof data.approvedBy === 'string' ? data.approvedBy : null,
      changeSummary: String(data.changeSummary || ''),
      rollbackFromVersionId: typeof data.rollbackFromVersionId === 'string' ? data.rollbackFromVersionId : null,
      createdBy: String(data.createdBy || 'platform_admin'),
      createdAtMs: Number(data.createdAtMs) || Date.now(),
      publishedAtMs: typeof data.publishedAtMs === 'number' ? data.publishedAtMs : null,
      publishedBy: typeof data.publishedBy === 'string' ? data.publishedBy : null,
    };
  } catch {
    return null;
  }
}

function serializeAudit(entry: PricingAuditEntry): Record<string, unknown> {
  return {
    id: entry.id,
    action: entry.action,
    actor: entry.actor.slice(0, 120),
    versionId: entry.versionId ?? null,
    summary: entry.summary.slice(0, 400),
    occurredAtMs: entry.occurredAtMs,
    createdAt: serverTimestamp(),
  };
}

export function subscribePricingVersions(
  onData: (versions: PricingPlanVersion[]) => void,
  onError?: (err: unknown) => void,
): () => void {
  const q = query(collection(db, VERSIONS_COL), orderBy('createdAtMs', 'desc'), limit(100));
  return onSnapshot(
    q,
    (snap) => {
      const parsed: PricingPlanVersion[] = [];
      for (const d of snap.docs) {
        const v = deserializeVersionDoc(d.data() as Record<string, unknown>);
        if (v) parsed.push(v);
      }
      onData(parsed);
    },
    (err) => {
      if (onError) onError(err);
      else handleFirestoreError(err, OperationType.LIST, VERSIONS_COL);
    },
  );
}

export function subscribePricingAuditLogs(
  onData: (logs: PricingAuditEntry[]) => void,
  onError?: (err: unknown) => void,
): () => void {
  const q = query(collection(db, AUDIT_COL), orderBy('occurredAtMs', 'desc'), limit(100));
  return onSnapshot(
    q,
    (snap) => {
      const list = snap.docs.map((d) => {
        const x = d.data() as Record<string, unknown>;
        return {
          id: String(x.id || d.id),
          action: x.action as PricingAuditEntry['action'],
          actor: String(x.actor || 'system'),
          versionId: typeof x.versionId === 'string' ? x.versionId : null,
          summary: String(x.summary || ''),
          occurredAtMs: Number(x.occurredAtMs) || Date.now(),
        };
      });
      onData(list);
    },
    (err) => {
      if (onError) onError(err);
      else handleFirestoreError(err, OperationType.LIST, AUDIT_COL);
    },
  );
}

export function subscribePriceSnapshots(
  onData: (snaps: SubscriptionPriceSnapshot[]) => void,
  onError?: (err: unknown) => void,
): () => void {
  const q = query(collection(db, SNAPSHOTS_COL), orderBy('lockedAtMs', 'desc'), limit(200));
  return onSnapshot(
    q,
    (snap) => {
      const list = snap.docs.map((d) => d.data() as SubscriptionPriceSnapshot);
      onData(list);
    },
    (err) => {
      if (onError) onError(err);
      else handleFirestoreError(err, OperationType.LIST, SNAPSHOTS_COL);
    },
  );
}

export async function persistNewPricingDraft(
  version: PricingPlanVersion,
  audit: PricingAuditEntry,
): Promise<void> {
  try {
    const batch = writeBatch(db);
    batch.set(doc(db, VERSIONS_COL, version.versionId), serializeVersionDoc(version, true));
    batch.set(doc(db, AUDIT_COL, audit.id), serializeAudit(audit));
    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, `${VERSIONS_COL}/${version.versionId}`);
  }
}

export async function persistPricingWorkflowTransition(
  version: PricingPlanVersion,
  audit: PricingAuditEntry,
  allowedFields: (
    | 'status'
    | 'impactReviewedAtMs'
    | 'impactReviewedBy'
    | 'impactSummaryJson'
    | 'approvalRef'
    | 'approvedAtMs'
    | 'approvedBy'
    | 'scheduledPublishAtMs'
    | 'effectiveAtMs'
  )[],
): Promise<void> {
  try {
    const full = serializeVersionDoc(version, false);
    const patch: Record<string, unknown> = { updatedAt: serverTimestamp() };
    for (const k of allowedFields) patch[k] = full[k];

    const batch = writeBatch(db);
    batch.update(doc(db, VERSIONS_COL, version.versionId), patch);
    batch.set(doc(db, AUDIT_COL, audit.id), serializeAudit(audit));
    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `${VERSIONS_COL}/${version.versionId}`);
  }
}

/**
 * Atomic publish batch:
 * 1. Promote approved/scheduled version -> published
 * 2. Archive previous published version (immutable — never deleted or overwritten)
 * 3. Mirror read-only catalog projection to /saasPlans/{legacyId} (for onboarding/lock screens)
 * 4. Write immutable per-tenant locked price snapshots (/subscriptionPriceSnapshots/*)
 * 5. Append immutable audit log entry
 */
export async function persistPublishWithSnapshots(params: {
  published: PricingPlanVersion;
  archivedVersionId: string | null;
  audit: PricingAuditEntry;
  snapshots: SubscriptionPriceSnapshot[];
}): Promise<void> {
  try {
    const pubRef = doc(db, VERSIONS_COL, params.published.versionId);
    const archivedRef = params.archivedVersionId ? doc(db, VERSIONS_COL, params.archivedVersionId) : null;
    const legacy = toLegacyPlanConfig(params.published);

    // 1. Atomically promote version, archive prior published version, update catalog projection, and log audit
    await runTransaction(db, async (tx) => {
      const [pubSnap, archivedSnap] = await Promise.all([
        tx.get(pubRef),
        archivedRef ? tx.get(archivedRef) : Promise.resolve(null),
      ]);
      if (!pubSnap.exists()) {
        throw new Error(`Pricing version "${params.published.versionId}" no longer exists.`);
      }
      const pubRemoteStatus = String((pubSnap.data() as Record<string, unknown>).status ?? '');
      if (pubRemoteStatus === 'published' || pubRemoteStatus === 'archived') {
        throw new Error(`Pricing version "${params.published.versionId}" is already ${pubRemoteStatus}.`);
      }

      tx.update(pubRef, {
        status: 'published',
        approvalRef: params.published.approvalRef,
        publishedAtMs: params.published.publishedAtMs,
        publishedBy: params.published.publishedBy ?? null,
        updatedAt: serverTimestamp(),
      });
      if (archivedRef && archivedSnap?.exists()) {
        tx.update(archivedRef, {
          status: 'archived',
          updatedAt: serverTimestamp(),
        });
      }
      tx.set(doc(db, 'saasPlans', legacy.id), {
        id: legacy.id,
        label: legacy.label,
        labelMm: legacy.labelMm,
        monthlyFeeMmk: legacy.monthlyFeeMmk,
        maxProducts: legacy.maxProducts,
        maxUsers: legacy.maxUsers,
        durationDays: legacy.durationDays,
        summary: legacy.summary,
        updatedAt: serverTimestamp(),
      });
      tx.set(doc(db, AUDIT_COL, params.audit.id), serializeAudit(params.audit));
    });

    // 2. Write all per-tenant locked price snapshots in safe batches (no silent 200-tenant cap)
    const snapshotChunks = chunkForBatch(params.snapshots, 400);
    for (const chunk of snapshotChunks) {
      const batch = writeBatch(db);
      for (const s of chunk) {
        batch.set(doc(db, SNAPSHOTS_COL, s.snapshotId), {
          snapshotId: s.snapshotId,
          tenantId: s.tenantId,
          tier: s.tier,
          versionId: s.versionId,
          versionNumber: s.versionNumber,
          currency: s.currency,
          cycle: s.cycle,
          lockedFee: s.lockedFee,
          lockedCommissionBps: s.lockedCommissionBps,
          lockedFlatTxFee: s.lockedFlatTxFee,
          policy: s.policy,
          lockedAtMs: s.lockedAtMs,
          renewalAtMs: s.renewalAtMs,
          negotiatedContractRef: s.negotiatedContractRef ?? null,
          grandfathered: Boolean(s.grandfathered),
          createdAt: serverTimestamp(),
        });
      }
      await batch.commit();
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `${VERSIONS_COL}/${params.published.versionId}`);
  }
}

/**
 * Deletes an unpublished pricing draft ONLY ('draft' | 'impact_reviewed') and writes
 * an immutable DRAFT_DISCARDED audit log entry atomically.
 * Published, scheduled, approved, and archived versions can never be deleted.
 */
export async function persistDeleteDraftVersion(
  versionId: string,
  audit: PricingAuditEntry,
): Promise<void> {
  try {
    const versionRef = doc(db, VERSIONS_COL, versionId);
    await runTransaction(db, async (tx) => {
      const snap = await tx.get(versionRef);
      if (snap.exists()) {
        const remoteStatus = String((snap.data() as Record<string, unknown>).status ?? '');
        if (remoteStatus !== 'draft' && remoteStatus !== 'impact_reviewed') {
          throw new Error(
            `Refusing to delete "${versionId}" because remote stage is "${remoteStatus}". Only draft or impact_reviewed versions can be discarded.`,
          );
        }
        tx.delete(versionRef);
      }
      tx.set(doc(db, AUDIT_COL, audit.id), serializeAudit(audit));
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, `${VERSIONS_COL}/${versionId}`);
  }
}
