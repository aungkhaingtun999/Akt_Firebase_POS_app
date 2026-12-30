import {
  collection,
  doc,
  getDocs,
  limit,
  onSnapshot,
  orderBy,
  query,
  runTransaction,
  serverTimestamp,
  where,
  writeBatch,
  type Unsubscribe,
} from 'firebase/firestore';
import { auth, db } from '../lib/firebase';
import { buildGrnJournalEntry, roundHalfAwayFromZero } from '../lib/accounting';
import { normalizeDateInput } from '../lib/expiry';
import { generateDocCode, todayIsoDate } from '../lib/format';
import {
  assertPoCanPostReceipt,
  assertPoSoD,
  assertPoTransition,
  buildPoReceiptIdempotencyKey,
  computeNextUnitCost,
  computePoTotals,
  validatePoReceiptLines,
  type PoAuditAction,
  type PoAuditLogEntry,
  type PoCostPolicy,
  type PoStatus,
  type PurchaseOrder,
  type PurchaseOrderLine,
} from '../lib/purchaseOrder';
import {
  assertTenantScope,
  retryWithBackoff,
  toSafeDocId,
} from '../lib/resilience';
import type {
  ApprovalActor,
  CashFundingSource,
  PurchaseItem,
  PurchasePaymentStatus,
  Shift,
  Supplier,
  SupplierPaymentMethod,
  Warehouse,
} from '../types/erp';

function poCol(storeId: string) {
  assertTenantScope(storeId);
  return collection(db, 'stores', storeId, 'purchaseOrders');
}

function poAuditCol(storeId: string) {
  assertTenantScope(storeId);
  return collection(db, 'stores', storeId, 'poAuditLogs');
}

function subCol(storeId: string, name: string) {
  assertTenantScope(storeId);
  return collection(db, 'stores', storeId, name);
}

function nextDocVersion(raw: unknown): number {
  return typeof raw === 'number' && Number.isFinite(raw) ? raw + 1 : 1;
}

/**
 * Strips undefined keys recursively from an object/array so Firestore never rejects payloads.
 */
function stripUndefined<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => stripUndefined(item)) as unknown as T;
  }
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v !== undefined) {
        out[k] = stripUndefined(v);
      }
    }
    return out as T;
  }
  return value;
}

function buildAuditDoc(params: {
  storeId: string;
  poId: string;
  poNumber: string;
  action: PoAuditAction;
  fromStatus?: PoStatus | null;
  toStatus: PoStatus;
  actor: ApprovalActor;
  adminOverride?: boolean;
  comment?: string;
  meta?: Record<string, unknown>;
  nowMs: number;
}): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    ownerId: params.storeId,
    poId: params.poId,
    poNumber: params.poNumber.slice(0, 48),
    action: params.action,
    toStatus: params.toStatus,
    actorId: (params.actor.userId || 'unknown').slice(0, 128),
    actorName: (params.actor.name || 'User').slice(0, 120),
    adminOverride: Boolean(params.adminOverride),
    createdAtMs: params.nowMs,
    createdAt: serverTimestamp(),
  };
  if (params.fromStatus) payload.fromStatus = params.fromStatus;
  if (params.actor.email) payload.actorEmail = params.actor.email.slice(0, 120);
  if (params.actor.role) payload.actorRole = params.actor.role.slice(0, 40);
  if (params.comment?.trim()) payload.comment = params.comment.trim().slice(0, 300);
  if (params.meta) {
    const encoded = JSON.stringify(params.meta).slice(0, 2000);
    payload.metaJson = encoded;
  }
  return payload;
}

function makeGlobalAuditPayload(
  storeId: string,
  action: string,
  entityRef: string,
  summary: string,
  actor?: ApprovalActor,
): Record<string, unknown> {
  const out: Record<string, unknown> = {
    ownerId: storeId,
    action: action.slice(0, 64),
    entity: 'purchase_order',
    entityRef: entityRef.slice(0, 80),
    summary: summary.slice(0, 300),
    createdAt: serverTimestamp(),
  };
  const email = actor?.email || auth.currentUser?.email;
  if (email) out.actorEmail = email.slice(0, 120);
  return out;
}

// ---------------------------------------------------------------------------
// 1. Live Subscriptions & Audit Fetch
// ---------------------------------------------------------------------------

export function subscribePurchaseOrders(
  storeId: string,
  onData: (orders: PurchaseOrder[]) => void,
  onError?: (err: Error) => void,
): Unsubscribe {
  assertTenantScope(storeId);
  const q = query(poCol(storeId), orderBy('createdAtMs', 'desc'), limit(200));
  return onSnapshot(
    q,
    (snap) => {
      const list = snap.docs.map((d) => ({ id: d.id, ...d.data() }) as PurchaseOrder);
      onData(list);
    },
    (err) => {
      console.error('subscribePurchaseOrders error:', err);
      onError?.(err);
    },
  );
}

export async function fetchPoAuditLogs(
  storeId: string,
  poId: string,
): Promise<PoAuditLogEntry[]> {
  assertTenantScope(storeId);
  const q = query(
    poAuditCol(storeId),
    where('poId', '==', poId),
    orderBy('createdAtMs', 'desc'),
    limit(100),
  );
  const snap = await getDocs(q);
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }) as PoAuditLogEntry);
}

// ---------------------------------------------------------------------------
// 2. Draft Creation & Editing (STRICT ZERO-STOCK-MUTATION)
// ---------------------------------------------------------------------------

export interface CreatePoDraftParams {
  storeId: string;
  supplier: Supplier;
  warehouse: Warehouse;
  currency: string;
  items: PurchaseOrderLine[];
  costPolicy: PoCostPolicy;
  sourceType: 'manual' | 'bulk_import';
  importFileName?: string;
  expectedDate?: string;
  note?: string;
  maker: ApprovalActor;
}

/**
 * Creates a pre-staged PO Draft.
 * STRICT NO-STOCK-ON-CREATE GUARD: Writes ONLY to purchaseOrders and poAuditLogs.
 * Never touches products, fifoLots, inventoryMovements, suppliers, or purchases.
 */
export async function createPoDraft(params: CreatePoDraftParams): Promise<{ poId: string; poNumber: string }> {
  const { storeId, supplier, warehouse, items, maker } = params;
  assertTenantScope(storeId);
  if (!items.length) {
    throw new Error('Cannot create an empty Purchase Order draft. Add at least one item.');
  }
  if (items.length > 200) {
    throw new Error('A single Purchase Order cannot exceed 200 line items.');
  }

  const nowMs = Date.now();
  const poNumber = generateDocCode('PO');
  const poRef = doc(poCol(storeId));
  const auditRef = doc(poAuditCol(storeId));

  // Normalize receipt defaults to ordered values on draft creation
  const normalizedLines: PurchaseOrderLine[] = items.map((ln) => {
    const cleanOrderedQty = Math.max(0, Number(ln.orderedQty) || 0);
    const cleanOrderedCost = Math.max(0, roundHalfAwayFromZero(ln.unitCostOrdered));
    return stripUndefined({
      ...ln,
      orderedQty: cleanOrderedQty,
      unitCostOrdered: cleanOrderedCost,
      receivedQty: ln.isExtraItem ? Math.max(0, Number(ln.receivedQty) || 0) : cleanOrderedQty,
      bonusQty: 0,
      unitCostReceived: cleanOrderedCost,
      varianceReason: ln.isExtraItem ? (ln.varianceReason || 'extra_item') : 'none',
    });
  });

  const totals = computePoTotals(normalizedLines);
  const poPayload: Record<string, unknown> = stripUndefined({
    ownerId: storeId,
    poNumber,
    supplierId: supplier.id,
    supplierName: supplier.name.slice(0, 120),
    warehouseId: warehouse.id,
    warehouseName: warehouse.name.slice(0, 120),
    status: 'draft',
    costPolicy: params.costPolicy,
    sourceType: params.sourceType,
    importFileName: params.importFileName?.trim().slice(0, 160) || undefined,
    expectedDate: normalizeDateInput(params.expectedDate) || undefined,
    note: params.note?.trim().slice(0, 300) || undefined,
    items: normalizedLines,
    orderedTotal: totals.orderedTotal,
    receivedTotal: totals.receivedTotal,
    paidAmount: 0,
    currency: (params.currency || 'MMK').slice(0, 8),
    makerId: (maker.userId || 'unknown').slice(0, 128),
    makerName: (maker.name || 'User').slice(0, 120),
    makerEmail: maker.email?.slice(0, 120) || undefined,
    makerRole: maker.role?.slice(0, 40) || undefined,
    revision: 1,
    hasVariance: false,
    createdAtMs: nowMs,
    updatedAtMs: nowMs,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });

  const batch = writeBatch(db);
  batch.set(poRef, poPayload);
  batch.set(
    auditRef,
    buildAuditDoc({
      storeId,
      poId: poRef.id,
      poNumber,
      action: params.sourceType === 'bulk_import' ? 'IMPORTED_DRAFT' : 'CREATED',
      fromStatus: null,
      toStatus: 'draft',
      actor: maker,
      comment:
        params.sourceType === 'bulk_import'
          ? `Imported ${normalizedLines.length} staged line(s) from ${params.importFileName || 'spreadsheet'} (zero stock mutated)`
          : `Created PO draft with ${normalizedLines.length} line(s) (zero stock mutated)`,
      meta: { lineCount: normalizedLines.length, orderedTotal: totals.orderedTotal, costPolicy: params.costPolicy },
      nowMs,
    }),
  );
  batch.set(
    doc(subCol(storeId, 'auditLogs')),
    makeGlobalAuditPayload(
      storeId,
      'PO_DRAFT_CREATED',
      poNumber,
      `Created PO draft ${poNumber} for ${supplier.name} (${normalizedLines.length} lines, ${totals.orderedTotal}) — no stock changed`,
      maker,
    ),
  );
  await batch.commit();
  return { poId: poRef.id, poNumber };
}

export async function updatePoDraft(params: {
  storeId: string;
  poId: string;
  items: PurchaseOrderLine[];
  costPolicy: PoCostPolicy;
  expectedDate?: string;
  note?: string;
  actor: ApprovalActor;
}): Promise<void> {
  const { storeId, poId, items, actor } = params;
  assertTenantScope(storeId);
  if (!items.length) throw new Error('A Purchase Order must contain at least one item.');
  if (items.length > 200) throw new Error('A Purchase Order cannot exceed 200 line items.');

  const nowMs = Date.now();
  const poRef = doc(poCol(storeId), poId);

  await runTransaction(db, async (tx) => {
    const snap = await tx.get(poRef);
    if (!snap.exists()) throw new Error('Purchase Order not found.');
    const po = snap.data() as PurchaseOrder;
    if (po.status !== 'draft' && po.status !== 'rejected') {
      throw new Error(`Only Draft or Rejected POs can be edited directly (current: ${po.status}).`);
    }

    const normalizedLines = items.map((ln) =>
      stripUndefined({
        ...ln,
        orderedQty: Math.max(0, Number(ln.orderedQty) || 0),
        unitCostOrdered: Math.max(0, roundHalfAwayFromZero(ln.unitCostOrdered)),
        receivedQty: ln.isExtraItem ? Math.max(0, Number(ln.receivedQty) || 0) : Math.max(0, Number(ln.orderedQty) || 0),
        unitCostReceived: Math.max(0, roundHalfAwayFromZero(ln.unitCostOrdered)),
        bonusQty: 0,
        varianceReason: ln.isExtraItem ? (ln.varianceReason || 'extra_item') : 'none',
      }),
    );
    const totals = computePoTotals(normalizedLines);
    const nextRevision = (Number(po.revision) || 1) + 1;

    tx.update(poRef, stripUndefined({
      items: normalizedLines,
      costPolicy: params.costPolicy,
      expectedDate: normalizeDateInput(params.expectedDate) || undefined,
      note: params.note?.trim().slice(0, 300) || undefined,
      orderedTotal: totals.orderedTotal,
      receivedTotal: totals.receivedTotal,
      revision: nextRevision,
      status: 'draft',
      updatedAtMs: nowMs,
      updatedAt: serverTimestamp(),
    }));
    tx.set(
      doc(poAuditCol(storeId)),
      buildAuditDoc({
        storeId,
        poId,
        poNumber: po.poNumber,
        action: 'UPDATED_DRAFT',
        fromStatus: po.status,
        toStatus: 'draft',
        actor,
        comment: `Updated draft revision ${nextRevision} (${normalizedLines.length} lines)`,
        meta: { revision: nextRevision, orderedTotal: totals.orderedTotal },
        nowMs,
      }),
    );
  });
}

// ---------------------------------------------------------------------------
// 3. Maker-Checker Transitions (NO STOCK MUTATION)
// ---------------------------------------------------------------------------

export async function submitPoForApproval(params: {
  storeId: string;
  poId: string;
  actor: ApprovalActor;
  comment?: string;
}): Promise<void> {
  const { storeId, poId, actor, comment } = params;
  assertTenantScope(storeId);
  const nowMs = Date.now();
  const poRef = doc(poCol(storeId), poId);

  await runTransaction(db, async (tx) => {
    const snap = await tx.get(poRef);
    if (!snap.exists()) throw new Error('Purchase Order not found.');
    const po = snap.data() as PurchaseOrder;
    assertPoTransition(po.status, 'pending_checker');

    tx.update(poRef, {
      status: 'pending_checker',
      updatedAtMs: nowMs,
      updatedAt: serverTimestamp(),
    });
    tx.set(
      doc(poAuditCol(storeId)),
      buildAuditDoc({
        storeId,
        poId,
        poNumber: po.poNumber,
        action: 'SUBMITTED_FOR_CHECK',
        fromStatus: po.status,
        toStatus: 'pending_checker',
        actor,
        comment: comment || 'Submitted PO draft to Checker for approval (no stock changed)',
        nowMs,
      }),
    );
  });
}

export async function returnPoToDraft(params: {
  storeId: string;
  poId: string;
  actor: ApprovalActor;
  comment?: string;
}): Promise<void> {
  const { storeId, poId, actor, comment } = params;
  assertTenantScope(storeId);
  const nowMs = Date.now();
  const poRef = doc(poCol(storeId), poId);

  await runTransaction(db, async (tx) => {
    const snap = await tx.get(poRef);
    if (!snap.exists()) throw new Error('Purchase Order not found.');
    const po = snap.data() as PurchaseOrder;
    assertPoTransition(po.status, 'draft');

    tx.update(poRef, {
      status: 'draft',
      updatedAtMs: nowMs,
      updatedAt: serverTimestamp(),
    });
    tx.set(
      doc(poAuditCol(storeId)),
      buildAuditDoc({
        storeId,
        poId,
        poNumber: po.poNumber,
        action: 'RETURNED_TO_DRAFT',
        fromStatus: po.status,
        toStatus: 'draft',
        actor,
        comment: comment || 'Returned PO to Draft for maker revision',
        nowMs,
      }),
    );
  });
}

/**
 * Checker approves or rejects a pending_checker PO.
 * Enforces Separation of Duties (makerId !== checkerId) with optional audited Admin Override.
 * STRICT NO-STOCK-ON-CREATE GUARD: Approval NEVER mutates stock or writes inventoryMovements.
 */
export async function decidePoApproval(params: {
  storeId: string;
  poId: string;
  decision: 'approve' | 'reject';
  checker: ApprovalActor;
  comment?: string;
  adminOverride?: boolean;
  overrideReason?: string;
}): Promise<{ isOverride: boolean }> {
  const { storeId, poId, decision, checker, comment, adminOverride, overrideReason } = params;
  assertTenantScope(storeId);
  const targetStatus: PoStatus = decision === 'approve' ? 'approved' : 'rejected';
  const nowMs = Date.now();
  const poRef = doc(poCol(storeId), poId);

  let usedOverride = false;

  await runTransaction(db, async (tx) => {
    const snap = await tx.get(poRef);
    if (!snap.exists()) throw new Error('Purchase Order not found.');
    const po = snap.data() as PurchaseOrder;
    assertPoTransition(po.status, targetStatus);

    const sod = assertPoSoD({
      makerId: po.makerId,
      checkerId: checker.userId,
      checkerRole: checker.role,
      adminOverride,
      overrideReason,
      actionLabel: decision === 'approve' ? 'approve this Purchase Order' : 'reject this Purchase Order',
    });
    usedOverride = sod.isOverride;

    const updateData: Record<string, unknown> = stripUndefined({
      status: targetStatus,
      checkerId: checker.userId.slice(0, 128),
      checkerName: (checker.name || 'Checker').slice(0, 120),
      checkerEmail: checker.email?.slice(0, 120) || undefined,
      checkerRole: checker.role?.slice(0, 40) || undefined,
      checkedAtMs: nowMs,
      checkerComment: comment?.trim().slice(0, 300) || undefined,
      adminOverride: sod.isOverride,
      overrideReason: sod.isOverride ? (overrideReason || '').trim().slice(0, 300) : undefined,
      updatedAtMs: nowMs,
      updatedAt: serverTimestamp(),
    });
    tx.update(poRef, updateData);

    const action: PoAuditAction =
      decision === 'reject'
        ? 'REJECTED'
        : sod.isOverride
          ? 'ADMIN_OVERRIDE_APPROVED'
          : 'APPROVED';

    tx.set(
      doc(poAuditCol(storeId)),
      buildAuditDoc({
        storeId,
        poId,
        poNumber: po.poNumber,
        action,
        fromStatus: po.status,
        toStatus: targetStatus,
        actor: checker,
        adminOverride: sod.isOverride,
        comment: sod.isOverride
          ? `ADMIN OVERRIDE: ${(overrideReason || '').trim()}${comment ? ` · ${comment.trim()}` : ''}`
          : comment || (decision === 'approve' ? 'Approved PO (no stock mutated until receipt posting)' : 'Rejected PO'),
        nowMs,
      }),
    );

    tx.set(
      doc(subCol(storeId, 'auditLogs')),
      makeGlobalAuditPayload(
        storeId,
        `PO_${action}`,
        po.poNumber,
        `PO ${po.poNumber} ${targetStatus.toUpperCase()} by ${checker.name}${sod.isOverride ? ' [ADMIN OVERRIDE]' : ''} — no stock mutated`,
        checker,
      ),
    );
  });

  return { isOverride: usedOverride };
}

/**
 * Transitions an approved (or partially_received) PO into 'pending_receive_check'
 * with staged arrival quantities / variances ready for Checker verification.
 * Still ZERO stock mutation!
 */
export async function stagePoForReceiveCheck(params: {
  storeId: string;
  poId: string;
  items: PurchaseOrderLine[];
  costPolicy: PoCostPolicy;
  supplierInvoiceNo?: string;
  dueDate?: string;
  paidAmount: number;
  paidMethod?: SupplierPaymentMethod;
  fundingSource?: CashFundingSource;
  note?: string;
  receiveMaker: ApprovalActor;
}): Promise<void> {
  const { storeId, poId, items, receiveMaker } = params;
  assertTenantScope(storeId);
  const validation = validatePoReceiptLines(items);
  if (!validation.valid) {
    throw new Error(validation.errors[0].message);
  }

  const nowMs = Date.now();
  const poRef = doc(poCol(storeId), poId);

  await runTransaction(db, async (tx) => {
    const snap = await tx.get(poRef);
    if (!snap.exists()) throw new Error('Purchase Order not found.');
    const po = snap.data() as PurchaseOrder;
    assertPoTransition(po.status, 'pending_receive_check');

    const safePaid = Math.max(0, Math.min(validation.receivedTotal, roundHalfAwayFromZero(params.paidAmount)));

    tx.update(poRef, stripUndefined({
      status: 'pending_receive_check',
      items: items.map((ln) => stripUndefined(ln)),
      costPolicy: params.costPolicy,
      orderedTotal: validation.orderedTotal,
      receivedTotal: validation.receivedTotal,
      hasVariance: validation.hasVariance,
      paidAmount: safePaid,
      paidMethod: safePaid > 0 ? (params.paidMethod || 'cash') : undefined,
      fundingSource: safePaid > 0 ? (params.fundingSource || 'SAFE') : undefined,
      supplierInvoiceNo: params.supplierInvoiceNo?.trim().slice(0, 64) || undefined,
      dueDate: normalizeDateInput(params.dueDate) || undefined,
      note: params.note?.trim().slice(0, 300) || po.note,
      receiveMakerId: (receiveMaker.userId || 'unknown').slice(0, 128),
      receiveMakerName: (receiveMaker.name || 'User').slice(0, 120),
      updatedAtMs: nowMs,
      updatedAt: serverTimestamp(),
    }));

    tx.set(
      doc(poAuditCol(storeId)),
      buildAuditDoc({
        storeId,
        poId,
        poNumber: po.poNumber,
        action: 'SUBMITTED_FOR_RECEIVE_CHECK',
        fromStatus: po.status,
        toStatus: 'pending_receive_check',
        actor: receiveMaker,
        comment: validation.hasVariance
          ? `Staged receipt for check with ${validation.varianceLineCount} variance line(s)`
          : 'Staged exact-match receipt for final verification',
        meta: {
          receivedTotal: validation.receivedTotal,
          hasVariance: validation.hasVariance,
          varianceLineCount: validation.varianceLineCount,
          extraLineCount: validation.extraLineCount,
        },
        nowMs,
      }),
    );
  });
}

// ---------------------------------------------------------------------------
// 4. Atomic Receipt Posting (THE ONLY PLACE STOCK CHANGES!)
// ---------------------------------------------------------------------------

export interface PostPoReceiptAtomicParams {
  storeId: string;
  poId: string;
  items: PurchaseOrderLine[];
  costPolicy: PoCostPolicy;
  markAsPartial?: boolean;
  paidAmount: number;
  paidMethod?: SupplierPaymentMethod;
  fundingSource?: CashFundingSource;
  supplierInvoiceNo?: string;
  dueDate?: string;
  note?: string;
  activeShift?: Shift | null;
  receiveChecker: ApprovalActor;
  adminOverride?: boolean;
  overrideReason?: string;
}

export interface PostPoReceiptResult {
  poId: string;
  poNumber: string;
  grnNumber: string;
  purchaseId: string;
  finalStatus: 'completed' | 'completed_variance' | 'partially_received';
  idempotencyKey: string;
  skippedNewProductCount: number;
  postedUnits: number;
  isOverride: boolean;
}

/**
 * Atomically posts a PO receipt inside a single Firestore ACID transaction:
 * 1. Pre-reads ALL docs (PO, idempotency GRN doc, supplier, shift, products) BEFORE any write.
 * 2. Enforces STRICT No-Stock-On-Create Guard (rejects draft/pending_checker/rejected/cancelled).
 * 3. Enforces Idempotency Guard (rejects duplicate posting via deterministic purchaseId + postedAtMs).
 * 4. Enforces Separation of Duties on receipt verification (with optional audited Admin Override).
 * 5. Enforces mandatory variance_reason when received_qty != ordered_qty or is_extra_item === true.
 * 6. Computes next unit cost per policy ('last_cost' or 'wac').
 * 7. Updates products, writes fifoLots, inventoryMovements, purchases (GRN), supplier AP,
 *    optional cash drawer payout + shift, balanced GL journal entry, finalizes PO, and logs audit.
 */
export async function postPoReceiptAtomic(
  params: PostPoReceiptAtomicParams,
): Promise<PostPoReceiptResult> {
  const {
    storeId,
    poId,
    items,
    costPolicy,
    markAsPartial = false,
    paidMethod = 'cash',
    fundingSource = 'SAFE',
    activeShift,
    receiveChecker,
    adminOverride,
    overrideReason,
  } = params;
  assertTenantScope(storeId);

  const validation = validatePoReceiptLines(items, { markAsPartial });
  if (!validation.valid) {
    throw new Error(validation.errors[0].message);
  }

  const nowMs = Date.now();
  const purchaseDate = todayIsoDate();
  const poRef = doc(poCol(storeId), poId);

  const uniqueProductIds = Array.from(
    new Set(items.filter((ln) => ln.productId && !ln.isNewProduct).map((ln) => ln.productId as string)),
  );

  let result: PostPoReceiptResult | null = null;

  await retryWithBackoff(
    () =>
      runTransaction(db, async (tx) => {
        // ---- PHASE 1: ALL READS FIRST ----
        const poSnap = await tx.get(poRef);
        if (!poSnap.exists()) throw new Error('Purchase Order not found.');
        const po = { id: poSnap.id, ...poSnap.data() } as PurchaseOrder;

        // STRICT No-Stock-On-Create & Idempotency Guard
        assertPoCanPostReceipt(po);

        const idempotencyKey = buildPoReceiptIdempotencyKey(storeId, po.id, po.revision || 1);
        const purchaseDocId = toSafeDocId(idempotencyKey, 'pogrn');
        const purchaseRef = doc(subCol(storeId, 'purchases'), purchaseDocId);
        const supplierRef = doc(subCol(storeId, 'suppliers'), po.supplierId);
        const productRefs = uniqueProductIds.map((pid) => doc(subCol(storeId, 'products'), pid));

        const safePaid = Math.max(0, Math.min(validation.receivedTotal, roundHalfAwayFromZero(params.paidAmount)));
        const resolvedSource: CashFundingSource =
          paidMethod === 'cash' ? (fundingSource === 'DRAWER' ? 'DRAWER' : 'SAFE') : 'BANK';
        const cashFromDrawer = paidMethod === 'cash' && resolvedSource === 'DRAWER' ? safePaid : 0;
        const shiftRef =
          cashFromDrawer > 0 && activeShift ? doc(subCol(storeId, 'shifts'), activeShift.id) : null;

        const [existingGrnSnap, supplierSnap, shiftSnap, productSnaps] = await Promise.all([
          tx.get(purchaseRef),
          tx.get(supplierRef),
          shiftRef ? tx.get(shiftRef) : Promise.resolve(null),
          Promise.all(productRefs.map((r) => tx.get(r))),
        ]);

        if (existingGrnSnap.exists()) {
          throw new Error(
            `Idempotency Guard: Receipt ${idempotencyKey} was already posted. Duplicate posting blocked.`,
          );
        }
        if (!supplierSnap.exists()) {
          throw new Error('Supplier record no longer exists.');
        }
        if (cashFromDrawer > 0 && (!shiftSnap || !shiftSnap.exists() || shiftSnap.data()?.status !== 'open')) {
          throw new Error('No open cash register shift found for Drawer payout. Select Safe or Bank instead.');
        }

        // Separation of Duties on receipt verification
        const effectiveMakerId = po.receiveMakerId || po.makerId;
        const sod = assertPoSoD({
          makerId: effectiveMakerId,
          checkerId: receiveChecker.userId,
          checkerRole: receiveChecker.role,
          adminOverride,
          overrideReason,
          actionLabel: 'post this Goods Receipt',
        });

        // Build live product map
        const liveProducts = new Map<string, { ref: ReturnType<typeof doc>; stock: number; cost: number; version: number; name: string; sku: string }>();
        uniqueProductIds.forEach((pid, idx) => {
          const ps = productSnaps[idx];
          if (ps.exists()) {
            const d = ps.data();
            liveProducts.set(pid, {
              ref: productRefs[idx],
              stock: Math.max(0, Number(d.stock) || 0),
              cost: Math.max(0, Number(d.lastCost) || 0),
              version: Number(d.version) || 1,
              name: String(d.name || ''),
              sku: String(d.sku || ''),
            });
          }
        });

        // ---- PHASE 2: COMPUTE STOCK & COST DELTAS ----
        const grnNumber = po.grnNumber || generateDocCode('GRN');
        const stockAgg = new Map<
          string,
          { ref: ReturnType<typeof doc>; startStock: number; startCost: number; version: number; addedPaid: number; addedBonus: number; weightedPaidValue: number; lastUnitCost: number }
        >();

        const enrichedLines: PurchaseOrderLine[] = [];
        const grnPurchaseItems: PurchaseItem[] = [];
        let skippedNewProductCount = 0;
        let postedUnits = 0;

        for (const ln of items) {
          const paidQty = Math.max(0, Math.floor(Number(ln.receivedQty) || 0));
          const bonusQty = Math.max(0, Math.floor(Number(ln.bonusQty) || 0));
          const totalLineUnits = paidQty + bonusQty;
          const unitCostRcv = Math.max(0, roundHalfAwayFromZero(ln.unitCostReceived));
          const lineTotal = roundHalfAwayFromZero(paidQty * unitCostRcv);

          if (paidQty > 0 || bonusQty > 0) {
            grnPurchaseItems.push({
              productId: ln.productId || toSafeDocId(`new_${ln.sku}`, 'prod'),
              sku: ln.sku.slice(0, 64),
              name: ln.productName.slice(0, 120),
              qty: totalLineUnits,
              unitCost: paidQty > 0 ? unitCostRcv : 0,
              lineTotal,
            });
          }

          if (!ln.productId || ln.isNewProduct || !liveProducts.has(ln.productId)) {
            if (totalLineUnits > 0) skippedNewProductCount += 1;
            enrichedLines.push(stripUndefined({ ...ln, receivedQty: paidQty, bonusQty, unitCostReceived: unitCostRcv }));
            continue;
          }

          const lp = liveProducts.get(ln.productId)!;
          const prevAgg = stockAgg.get(ln.productId) ?? {
            ref: lp.ref,
            startStock: lp.stock,
            startCost: lp.cost,
            version: lp.version,
            addedPaid: 0,
            addedBonus: 0,
            weightedPaidValue: 0,
            lastUnitCost: lp.cost,
          };

          const runningStock = prevAgg.startStock + prevAgg.addedPaid + prevAgg.addedBonus;
          const runningCost =
            prevAgg.addedPaid + prevAgg.addedBonus === 0
              ? prevAgg.startCost
              : computeNextUnitCost({
                  policy: costPolicy,
                  liveStock: prevAgg.startStock,
                  liveUnitCost: prevAgg.startCost,
                  receivedPaidQty: prevAgg.addedPaid,
                  bonusQty: prevAgg.addedBonus,
                  receivedUnitCost: prevAgg.lastUnitCost,
                });

          const appliedUnitCost = computeNextUnitCost({
            policy: costPolicy,
            liveStock: runningStock,
            liveUnitCost: runningCost,
            receivedPaidQty: paidQty,
            bonusQty,
            receivedUnitCost: unitCostRcv,
          });

          prevAgg.addedPaid += paidQty;
          prevAgg.addedBonus += bonusQty;
          prevAgg.weightedPaidValue += paidQty * unitCostRcv;
          if (paidQty > 0) prevAgg.lastUnitCost = unitCostRcv;
          stockAgg.set(ln.productId, prevAgg);

          postedUnits += totalLineUnits;

          enrichedLines.push(
            stripUndefined({
              ...ln,
              receivedQty: paidQty,
              bonusQty,
              unitCostReceived: unitCostRcv,
              previousStock: runningStock,
              previousCost: runningCost,
              appliedUnitCost,
            }),
          );

          // Write FIFO lot & immutable stock movement for each delivered line
          if (totalLineUnits > 0) {
            const cleanExp = normalizeDateInput(ln.expiryDate);
            const effectiveLotCost =
              paidQty > 0 && bonusQty > 0
                ? roundHalfAwayFromZero((paidQty * unitCostRcv) / totalLineUnits)
                : paidQty > 0
                  ? unitCostRcv
                  : 0;

            const lotPayload: Record<string, unknown> = {
              ownerId: storeId,
              productId: ln.productId,
              warehouseId: po.warehouseId,
              sourceType: 'purchase',
              sourceRef: po.poNumber,
              unitCost: effectiveLotCost,
              qtyInitial: totalLineUnits,
              qtyRemaining: totalLineUnits,
              receivedAtMs: nowMs,
              createdAt: serverTimestamp(),
              updatedAt: serverTimestamp(),
            };
            if (ln.batchNo?.trim()) lotPayload.batchNo = ln.batchNo.trim().slice(0, 64);
            if (cleanExp) lotPayload.expiryDate = cleanExp;
            tx.set(doc(subCol(storeId, 'fifoLots')), lotPayload);

            const movKey = toSafeDocId(`${idempotencyKey}_${ln.lineId}`, 'mov');
            const movPayload: Record<string, unknown> = {
              ownerId: storeId,
              productId: ln.productId,
              productName: ln.productName.slice(0, 140),
              warehouseId: po.warehouseId,
              type: 'purchase',
              qtyChange: totalLineUnits,
              unitCost: effectiveLotCost,
              balanceAfter: runningStock + totalLineUnits,
              refNo: `${po.poNumber} / ${grnNumber}`.slice(0, 80),
              note: (
                ln.isExtraItem
                  ? `Extra item (${ln.varianceReason})`
                  : ln.varianceReason !== 'none'
                    ? `GRN variance: ${ln.varianceReason}${bonusQty > 0 ? ` (+${bonusQty} FOC)` : ''}`
                    : bonusQty > 0
                      ? `GRN received (+${bonusQty} FOC)`
                      : `GRN posted (${costPolicy.toUpperCase()})`
              ).slice(0, 200),
              idempotencyKey: `${idempotencyKey}:${ln.lineId}`.slice(0, 128),
              createdAt: serverTimestamp(),
            };
            if (receiveChecker.email) movPayload.actorEmail = receiveChecker.email.slice(0, 120);
            if (receiveChecker.name) movPayload.actorName = receiveChecker.name.slice(0, 120);
            tx.set(doc(subCol(storeId, 'inventoryMovements'), movKey), movPayload);
          }
        }

        // ---- PHASE 3: ALL ATOMIC WRITES ----
        for (const [, agg] of stockAgg.entries()) {
          const totalAdded = agg.addedPaid + agg.addedBonus;
          if (totalAdded <= 0) continue;
          const avgBatchPaidCost =
            agg.addedPaid > 0 ? agg.weightedPaidValue / agg.addedPaid : agg.startCost;
          const finalCost = computeNextUnitCost({
            policy: costPolicy,
            liveStock: agg.startStock,
            liveUnitCost: agg.startCost,
            receivedPaidQty: agg.addedPaid,
            bonusQty: agg.addedBonus,
            receivedUnitCost: avgBatchPaidCost,
          });
          tx.update(agg.ref, {
            stock: agg.startStock + totalAdded,
            lastCost: finalCost,
            version: nextDocVersion(agg.version),
            updatedAt: serverTimestamp(),
          });
        }

        const total = validation.receivedTotal;
        const unpaid = Math.max(0, total - safePaid);
        const liveSupplier = supplierSnap.data();
        const paymentStatus: PurchasePaymentStatus =
          safePaid >= total ? 'paid' : safePaid > 0 ? 'partial' : 'credit';

        tx.update(supplierRef, {
          balance: Math.max(0, Number(liveSupplier.balance) || 0) + unpaid,
          totalPurchased: Math.max(0, Number(liveSupplier.totalPurchased) || 0) + total,
          updatedAt: serverTimestamp(),
        });

        // Write posted GRN record in `purchases` (existing rules allow up to 50 items)
        const cappedGrnItems =
          grnPurchaseItems.length > 0
            ? grnPurchaseItems.slice(0, 50)
            : [{ productId: 'summary', sku: 'PO-SUMMARY', name: po.poNumber, qty: 1, unitCost: total, lineTotal: total }];

        const grnPayload: Record<string, unknown> = {
          ownerId: storeId,
          poNumber: po.poNumber,
          grnNumber,
          supplierId: po.supplierId,
          supplierName: po.supplierName.slice(0, 120),
          warehouseId: po.warehouseId,
          items: cappedGrnItems,
          total,
          paidAmount: safePaid,
          paymentStatus,
          status: 'received',
          purchaseDate,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        };
        if (params.supplierInvoiceNo?.trim() || po.supplierInvoiceNo) {
          grnPayload.supplierInvoiceNo = (params.supplierInvoiceNo?.trim() || po.supplierInvoiceNo || '').slice(0, 64);
        }
        const resolvedDueDate = normalizeDateInput(params.dueDate) || po.dueDate;
        if (resolvedDueDate) grnPayload.dueDate = resolvedDueDate;
        if (safePaid > 0) {
          grnPayload.paidMethod = paidMethod;
          grnPayload.fundingSource = resolvedSource;
        }
        const grnNote = [
          params.note?.trim() || po.note || '',
          grnPurchaseItems.length > 50 ? `(+${grnPurchaseItems.length - 50} more lines on PO)` : '',
          skippedNewProductCount > 0 ? `(${skippedNewProductCount} new-product line(s) skipped from stock)` : '',
        ]
          .filter(Boolean)
          .join(' ')
          .slice(0, 240);
        if (grnNote) grnPayload.note = grnNote;
        tx.set(purchaseRef, grnPayload);

        // Optional supplier payment & drawer payout
        if (safePaid > 0) {
          const paymentNo = generateDocCode('SUPPAY');
          const payRef = doc(subCol(storeId, 'supplierPayments'));
          const payDoc: Record<string, unknown> = {
            ownerId: storeId,
            paymentNo,
            supplierId: po.supplierId,
            supplierName: po.supplierName.slice(0, 120),
            paymentDate: purchaseDate,
            totalAmount: safePaid,
            cashFromDrawer,
            creditNoteUsed: 0,
            creditAdded: 0,
            parts: [{ method: paidMethod, amount: safePaid, fundingSource: resolvedSource }],
            allocations: [{ purchaseId: purchaseRef.id, poNumber: po.poNumber, amount: safePaid }],
            status: 'posted',
            idempotencyKey: `SUPPAY_${idempotencyKey}`.slice(0, 120),
            note: `Payment on ${po.poNumber} (${grnNumber})`.slice(0, 240),
            createdAtMs: nowMs,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          };
          if (cashFromDrawer > 0 && activeShift) payDoc.shiftId = activeShift.id;
          if (receiveChecker.email) payDoc.createdByEmail = receiveChecker.email.slice(0, 120);
          tx.set(payRef, payDoc);

          if (cashFromDrawer > 0 && activeShift && shiftRef && shiftSnap?.exists()) {
            const sData = shiftSnap.data();
            tx.update(shiftRef, {
              payOutSupplierCash: Math.max(0, Number(sData.payOutSupplierCash) || 0) + cashFromDrawer,
              updatedAt: serverTimestamp(),
            });
            tx.set(doc(subCol(storeId, 'cashDrawerTransactions')), {
              ownerId: storeId,
              shiftId: activeShift.id,
              type: 'PAY_OUT_SUPPLIER',
              direction: 'out',
              amount: cashFromDrawer,
              refNo: paymentNo,
              supplierPaymentId: payRef.id,
              note: `GRN ${grnNumber} (${po.poNumber}) — ${po.supplierName.slice(0, 80)}`.slice(0, 240),
              actorEmail: (receiveChecker.email || '').slice(0, 120),
              createdAtMs: nowMs,
              createdAt: serverTimestamp(),
            });
          }
        }

        // Balanced Double-Entry GL Journal Entry
        const grnJe = buildGrnJournalEntry({
          storeId,
          purchaseId: purchaseRef.id,
          poNumber: po.poNumber,
          grnNumber,
          purchaseDate,
          total,
          paidAmount: safePaid,
          paidMethod,
          fundingSource: resolvedSource,
          shiftId: cashFromDrawer > 0 && activeShift ? activeShift.id : undefined,
          supplierName: po.supplierName,
          actorEmail: receiveChecker.email,
        });
        if (grnJe) {
          tx.set(doc(subCol(storeId, 'journalEntries'), toSafeDocId(`je_grn_${purchaseRef.id}`, 'je')), {
            ...grnJe,
            createdAt: serverTimestamp(),
          });
        }

        // Finalize Purchase Order status + idempotency + audit metadata
        const finalStatus = validation.recommendedStatus;
        tx.update(
          poRef,
          stripUndefined({
            status: finalStatus,
            grnNumber,
            costPolicy,
            items: enrichedLines,
            orderedTotal: validation.orderedTotal,
            receivedTotal: validation.receivedTotal,
            paidAmount: safePaid,
            paidMethod: safePaid > 0 ? paidMethod : undefined,
            fundingSource: safePaid > 0 ? resolvedSource : undefined,
            supplierInvoiceNo: params.supplierInvoiceNo?.trim().slice(0, 64) || po.supplierInvoiceNo,
            dueDate: resolvedDueDate,
            note: params.note?.trim().slice(0, 300) || po.note,
            hasVariance: validation.hasVariance,
            idempotencyKey,
            postedPurchaseId: purchaseRef.id,
            postedAtMs: nowMs,
            receiveCheckerId: (receiveChecker.userId || 'unknown').slice(0, 128),
            receiveCheckerName: (receiveChecker.name || 'Checker').slice(0, 120),
            receiveCheckedAtMs: nowMs,
            receiveAdminOverride: sod.isOverride,
            receiveOverrideReason: sod.isOverride ? (overrideReason || '').trim().slice(0, 300) : undefined,
            updatedAtMs: nowMs,
            updatedAt: serverTimestamp(),
          }),
        );

        const auditAction: PoAuditAction =
          finalStatus === 'partially_received'
            ? 'RECEIPT_POSTED_PARTIAL'
            : finalStatus === 'completed_variance'
              ? 'RECEIPT_POSTED_VARIANCE'
              : 'RECEIPT_POSTED';

        tx.set(
          doc(poAuditCol(storeId)),
          buildAuditDoc({
            storeId,
            poId: po.id,
            poNumber: po.poNumber,
            action: auditAction,
            fromStatus: po.status,
            toStatus: finalStatus,
            actor: receiveChecker,
            adminOverride: sod.isOverride,
            comment: `${grnNumber} posted atomically (${postedUnits} unit(s), policy: ${costPolicy.toUpperCase()})${
              skippedNewProductCount > 0 ? `, ${skippedNewProductCount} new product line(s) awaiting SKU creation` : ''
            }${sod.isOverride ? ` · ADMIN OVERRIDE: ${(overrideReason || '').trim()}` : ''}`,
            meta: {
              grnNumber,
              purchaseId: purchaseRef.id,
              idempotencyKey,
              costPolicy,
              postedUnits,
              receivedTotal: total,
              hasVariance: validation.hasVariance,
              skippedNewProductCount,
            },
            nowMs,
          }),
        );

        tx.set(
          doc(subCol(storeId, 'auditLogs')),
          makeGlobalAuditPayload(
            storeId,
            auditAction,
            po.poNumber,
            `Posted ${grnNumber} for ${po.poNumber} (${finalStatus}) · Total ${total}, Units +${postedUnits}, Cost Policy ${costPolicy.toUpperCase()}`,
            receiveChecker,
          ),
        );

        result = {
          poId: po.id,
          poNumber: po.poNumber,
          grnNumber,
          purchaseId: purchaseRef.id,
          finalStatus,
          idempotencyKey,
          skippedNewProductCount,
          postedUnits,
          isOverride: sod.isOverride,
        };
      }),
    { label: 'postPoReceiptAtomic', maxAttempts: 3 },
  );

  return result!;
}

// ---------------------------------------------------------------------------
// 5. Cancel PO (Non-Terminal Only, Mandatory Reason, Audited)
// ---------------------------------------------------------------------------

export async function cancelPo(params: {
  storeId: string;
  poId: string;
  reason: string;
  actor: ApprovalActor;
}): Promise<void> {
  const { storeId, poId, reason, actor } = params;
  assertTenantScope(storeId);
  const cleanReason = reason.trim();
  if (cleanReason.length < 3) {
    throw new Error('Please provide a cancellation reason (at least 3 characters).');
  }

  const nowMs = Date.now();
  const poRef = doc(poCol(storeId), poId);

  await runTransaction(db, async (tx) => {
    const snap = await tx.get(poRef);
    if (!snap.exists()) throw new Error('Purchase Order not found.');
    const po = snap.data() as PurchaseOrder;
    assertPoTransition(po.status, 'cancelled');

    tx.update(poRef, {
      status: 'cancelled',
      cancelReason: cleanReason.slice(0, 300),
      updatedAtMs: nowMs,
      updatedAt: serverTimestamp(),
    });
    tx.set(
      doc(poAuditCol(storeId)),
      buildAuditDoc({
        storeId,
        poId,
        poNumber: po.poNumber,
        action: 'CANCELLED',
        fromStatus: po.status,
        toStatus: 'cancelled',
        actor,
        comment: cleanReason,
        nowMs,
      }),
    );
    tx.set(
      doc(subCol(storeId, 'auditLogs')),
      makeGlobalAuditPayload(
        storeId,
        'PO_CANCELLED',
        po.poNumber,
        `Cancelled PO ${po.poNumber}: ${cleanReason}`,
        actor,
      ),
    );
  });
}
