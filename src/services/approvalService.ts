import {
  collection,
  doc,
  getDocs,
  getDocsFromServer,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
} from 'firebase/firestore';
import {
  OperationType,
  auth,
  commitOfflineSafe,
  db,
  handleFirestoreError,
} from '../lib/firebase';
import { buildTenantPinScope, verifyScopedSecret } from '../lib/crypto';
import {
  buildPinRateLimitScope,
  clearScopedFailures,
  getRateLimitStatus,
  recordScopedFailure,
} from '../lib/securityRateLimit';
import {
  MAX_APPROVAL_PAYLOAD_LEN,
  appendRevisionHistory,
  canActAsCheckerRole,
  generateApprovalIdempotencyKey,
  isSelfApproval,
  parseApprovalPayload,
  resolveApprovalPolicy,
  resolveApprovalStatusTransition,
  type BatchImportPayloadSnapshot,
  type BulkRetailPricePayloadSnapshot,
  type PurchaseReceivePayloadSnapshot,
  type StockAdjustPayloadSnapshot,
  type VoidPayloadSnapshot,
} from '../lib/approvalPolicy';
import { generateDocCode, todayIsoDate } from '../lib/format';
import { sortLotsByMethod } from '../lib/expiry';
import { normalizeDateInput } from '../lib/expiry';
import { assertTenantScope, toSafeDocId } from '../lib/resilience';
import { computeRemainingRestockLines } from '../lib/refund';
import { buildVoidReversalJournalEntry } from '../lib/accounting';
import {
  batchImportCustomers,
  batchImportProducts,
  batchImportSuppliers,
  type ProductImportRow,
} from './erpAdvancedService';
import { executeSupplierPaymentInTx } from './supplierApService';
import { dispatchStockTransferInTx } from './stockTransferService';
import type {
  ApprovalActionType,
  ApprovalActor,
  ApprovalEntityType,
  ApprovalPolicy,
  ApprovalRequest,
  CashFundingSource,
  Category,
  Customer,
  FifoLot,
  Product,
  PurchaseItem,
  PurchasePaymentStatus,
  Refund,
  Sale,
  Shift,
  StockMethod,
  StoreMember,
  StoreSettings,
  Supplier,
} from '../types/erp';

function subCol(storeId: string, name: string) {
  return collection(db, 'stores', assertTenantScope(storeId), name);
}

function makeAudit(
  storeId: string,
  action: string,
  entity: string,
  summary: string,
  entityRef?: string,
  actorEmail?: string,
) {
  const safeStoreId = assertTenantScope(storeId);
  const payload: Record<string, unknown> = {
    ownerId: safeStoreId,
    action: action.slice(0, 64),
    entity: entity.slice(0, 64),
    summary: summary.slice(0, 300),
    createdAt: serverTimestamp(),
  };
  if (entityRef) payload.entityRef = entityRef.slice(0, 80);
  const email = actorEmail || auth.currentUser?.email;
  if (email) payload.actorEmail = email.slice(0, 120);
  return payload;
}

export interface CheckerCandidate {
  id: string;
  userId: string;
  name: string;
  email: string;
  role: 'owner' | 'admin' | 'manager';
  isOwner: boolean;
  member?: StoreMember;
}

export function getCheckerCandidates(
  store: StoreSettings,
  members: StoreMember[],
  ownerEmail?: string | null,
): CheckerCandidate[] {
  const list: CheckerCandidate[] = [];
  if (store.adminPinHash && store.adminPinSalt) {
    list.push({
      id: 'owner',
      userId: store.ownerId,
      name: 'Store Owner',
      email: ownerEmail || 'owner@store',
      role: 'owner',
      isOwner: true,
    });
  }
  for (const m of members) {
    if (
      m.ownerId === store.id &&
      m.status === 'active' &&
      canActAsCheckerRole(m.role) &&
      m.pinHash &&
      m.pinSalt
    ) {
      list.push({
        id: m.id,
        userId: `op_${m.id}`,
        name: m.displayName,
        email: m.email,
        role: m.role as 'admin' | 'manager',
        isOwner: false,
        member: m,
      });
    }
  }
  return list;
}

export async function verifyCheckerPin(params: {
  store: StoreSettings;
  candidate: CheckerCandidate;
  pin: string;
  makerUserId: string;
}): Promise<ApprovalActor> {
  const { store, candidate, pin, makerUserId } = params;
  const safeStoreId = assertTenantScope(store.id);
  if (!pin.trim()) {
    throw new Error('Please enter the Checker PIN.');
  }
  if (isSelfApproval(makerUserId, candidate.userId)) {
    throw new Error(
      'Separation of Duties: Maker cannot approve their own request. Select a different authorized Manager/Owner.',
    );
  }
  if (!candidate.isOwner && candidate.member?.ownerId !== safeStoreId) {
    throw new Error('Cross-tenant Checker PIN verification blocked.');
  }

  const subjectId = candidate.isOwner ? 'owner' : candidate.id;
  const rlScope = buildPinRateLimitScope(safeStoreId, `approval_${subjectId}`);
  const rl = getRateLimitStatus(rlScope);
  if (rl.locked) {
    throw new Error(`Too many incorrect Checker PIN attempts. Please wait ${rl.remainingSeconds}s.`);
  }

  let ok = false;
  if (candidate.isOwner) {
    if (!store.adminPinHash || !store.adminPinSalt) {
      throw new Error('Store Owner PIN is not configured yet (Settings → Security).');
    }
    ok = await verifyScopedSecret(
      pin,
      store.adminPinSalt,
      store.adminPinHash,
      buildTenantPinScope(safeStoreId, 'owner'),
    );
  } else if (candidate.member?.pinHash && candidate.member?.pinSalt) {
    ok = await verifyScopedSecret(
      pin,
      candidate.member.pinSalt,
      candidate.member.pinHash,
      buildTenantPinScope(safeStoreId, candidate.member.id),
    );
  }

  if (!ok) {
    const next = recordScopedFailure(rlScope);
    if (next.lockUntilMs > Date.now()) {
      const wait = Math.max(1, Math.ceil((next.lockUntilMs - Date.now()) / 1000));
      throw new Error(`Incorrect Checker PIN — locked for ${wait}s.`);
    }
    throw new Error('Incorrect Checker PIN.');
  }

  clearScopedFailures(rlScope);
  return {
    userId: candidate.userId,
    email: candidate.email,
    name: candidate.name,
    role: candidate.role,
  };
}

export interface CreateApprovalRequestInput {
  store: StoreSettings;
  branchId: string;
  actionType: ApprovalActionType;
  entityType: ApprovalEntityType;
  entityId: string;
  entityRef?: string;
  summary: string;
  payloadJson: string;
  reason: string;
  maker: ApprovalActor;
  idempotencyKey?: string;
}

export async function createApprovalRequest(
  input: CreateApprovalRequestInput,
): Promise<ApprovalRequest> {
  const cleanReason = input.reason.trim().slice(0, 400);
  if (cleanReason.length < 5) {
    throw new Error('Please enter a reason (at least 5 characters).');
  }
  if (input.payloadJson.length > MAX_APPROVAL_PAYLOAD_LEN) {
    throw new Error(
      `Approval request payload is too large (max ${Math.round(MAX_APPROVAL_PAYLOAD_LEN / 1000)} KB). Use Manager PIN Override for large batch imports.`,
    );
  }

  const policy = resolveApprovalPolicy(input.store.approvalPolicy, input.branchId);
  const nowMs = Date.now();
  const expiresAtMs = nowMs + policy.requestTtlHours * 3600 * 1000;
  const idempotencyKey =
    input.idempotencyKey || generateApprovalIdempotencyKey(input.actionType, input.entityId);

  const reqRef = doc(subCol(input.store.id, 'approvalRequests'));
  const docData: Record<string, unknown> = {
    ownerId: input.store.id,
    tenantId: input.store.id,
    branchId: input.branchId || 'wh_main',
    actionType: input.actionType,
    entityType: input.entityType,
    entityId: input.entityId,
    summary: input.summary.trim().slice(0, 300),
    payloadJson: input.payloadJson,
    reason: cleanReason,
    status: 'PENDING',
    approvalMode: 'queue',
    makerUserId: input.maker.userId,
    makerName: input.maker.name.slice(0, 120),
    makerRole: input.maker.role,
    idempotencyKey,
    createdAtMs: nowMs,
    expiresAtMs,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };
  if (input.entityRef?.trim()) docData.entityRef = input.entityRef.trim().slice(0, 80);
  if (input.maker.email?.trim()) docData.makerEmail = input.maker.email.trim().slice(0, 120);

  const batch = writeBatch(db);
  batch.set(reqRef, docData);
  batch.set(
    doc(subCol(input.store.id, 'auditLogs')),
    makeAudit(
      input.store.id,
      'APPROVAL_SUBMIT',
      'approval',
      `[${input.actionType}] Submitted by ${input.maker.name} (${input.maker.role}): ${input.summary.slice(0, 120)} · Reason: ${cleanReason.slice(0, 90)}`,
      input.entityRef || reqRef.id.slice(0, 12),
      input.maker.email,
    ),
  );

  try {
    await commitOfflineSafe(batch.commit(), `Submit approval: ${input.actionType}`);
    return {
      id: reqRef.id,
      ...(docData as unknown as Omit<ApprovalRequest, 'id'>),
      createdAt: { seconds: Math.floor(nowMs / 1000), nanoseconds: 0 },
      updatedAt: { seconds: Math.floor(nowMs / 1000), nanoseconds: 0 },
    };
  } catch (error) {
    handleFirestoreError(
      error,
      OperationType.CREATE,
      `stores/${input.store.id}/approvalRequests/${reqRef.id}`,
    );
  }
}

export async function recordInlinePinApproval(params: {
  store: StoreSettings;
  branchId: string;
  actionType: ApprovalActionType;
  entityType: ApprovalEntityType;
  entityId: string;
  entityRef?: string;
  summary: string;
  payloadJson: string;
  reason: string;
  maker: ApprovalActor;
  checker: ApprovalActor;
  checkerNote?: string;
  markExecuted?: boolean;
}): Promise<string> {
  if (!canActAsCheckerRole(params.checker.role)) {
    throw new Error('Only Manager, Admin, or Owner can approve requests.');
  }
  if (isSelfApproval(params.maker.userId, params.checker.userId)) {
    throw new Error('Separation of Duties violation: Checker cannot be the same user as Maker.');
  }
  const cleanReason = params.reason.trim().slice(0, 400);
  if (cleanReason.length < 5) {
    throw new Error('Please enter a reason (at least 5 characters).');
  }

  const nowMs = Date.now();
  const idempotencyKey = generateApprovalIdempotencyKey(params.actionType, params.entityId);
  const reqRef = doc(subCol(params.store.id, 'approvalRequests'));

  const docData: Record<string, unknown> = {
    ownerId: params.store.id,
    tenantId: params.store.id,
    branchId: params.branchId || 'wh_main',
    actionType: params.actionType,
    entityType: params.entityType,
    entityId: params.entityId,
    summary: params.summary.trim().slice(0, 300),
    payloadJson: params.payloadJson,
    reason: cleanReason,
    status: 'APPROVED',
    approvalMode: 'pin',
    makerUserId: params.maker.userId,
    makerName: params.maker.name.slice(0, 120),
    makerRole: params.maker.role,
    checkerUserId: params.checker.userId,
    checkerName: params.checker.name.slice(0, 120),
    checkerRole: params.checker.role,
    idempotencyKey,
    createdAtMs: nowMs,
    decidedAtMs: nowMs,
    expiresAtMs: nowMs + 3600 * 1000,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };
  if (params.entityRef?.trim()) docData.entityRef = params.entityRef.trim().slice(0, 80);
  if (params.maker.email?.trim()) docData.makerEmail = params.maker.email.trim().slice(0, 120);
  if (params.checker.email?.trim()) docData.checkerEmail = params.checker.email.trim().slice(0, 120);
  if (params.checkerNote?.trim()) docData.checkerNote = params.checkerNote.trim().slice(0, 400);
  if (params.markExecuted !== false) docData.executedAtMs = nowMs;

  const batch = writeBatch(db);
  batch.set(reqRef, docData);
  batch.set(
    doc(subCol(params.store.id, 'auditLogs')),
    makeAudit(
      params.store.id,
      'APPROVAL_PIN_OVERRIDE',
      'approval',
      `[CRITICAL] [${params.actionType}] Inline PIN approved by ${params.checker.name} (${params.checker.role}) for ${params.maker.name}: ${params.summary.slice(0, 100)} · Reason: ${cleanReason.slice(0, 70)}`,
      params.entityRef || reqRef.id.slice(0, 12),
      params.checker.email,
    ),
  );

  try {
    await commitOfflineSafe(batch.commit(), `PIN approval: ${params.actionType}`);
    return reqRef.id;
  } catch (error) {
    handleFirestoreError(
      error,
      OperationType.CREATE,
      `stores/${params.store.id}/approvalRequests/${reqRef.id}`,
    );
  }
}

/**
 * Atomically approves and executes a PENDING request inside a Firestore transaction.
 * Enforces Separation of Duties, expiry check, double-approval lock, and stale-state validation.
 */
export async function approveAndExecuteRequest(params: {
  store: StoreSettings;
  request: ApprovalRequest;
  checker: ApprovalActor;
  checkerNote?: string;
  approvalMode?: 'queue' | 'pin';
  fifoLots: FifoLot[];
  stockMethod?: StockMethod;
  products?: Product[];
  categories?: Category[];
  customers?: Customer[];
  suppliers?: Supplier[];
}): Promise<void> {
  const {
    store,
    request,
    checker,
    checkerNote,
    approvalMode = 'queue',
    fifoLots,
    stockMethod = 'FIFO',
    products = [],
    categories = [],
    customers = [],
    suppliers = [],
  } = params;

  if (!canActAsCheckerRole(checker.role)) {
    throw new Error('Only Manager, Admin, or Owner roles can approve requests.');
  }
  if (isSelfApproval(request.makerUserId, checker.userId)) {
    throw new Error(
      'Separation of Duties violation: You cannot approve a request that you submitted.',
    );
  }

  const reqRef = doc(subCol(store.id, 'approvalRequests'), request.id);
  const parsed = parseApprovalPayload(request.payloadJson);
  if (!parsed) {
    throw new Error('Approval payload snapshot is invalid or corrupted.');
  }

  const nowMs = Date.now();
  const noteClean = checkerNote?.trim().slice(0, 400) || '';
  const priorVoidRefunds =
    parsed.kind === 'VOID' && parsed.restock
      ? await loadPriorRefundsForVoid(store.id, parsed.saleId)
      : [];

  try {
    await runTransaction(db, async (tx) => {
      // 1. Re-read request inside transaction (prevents double-approval & replay)
      const freshReqSnap = await tx.get(reqRef);
      if (!freshReqSnap.exists()) {
        throw new Error('Approval request no longer exists.');
      }
      const freshReq = freshReqSnap.data() as ApprovalRequest;
      const approvalTransition = resolveApprovalStatusTransition(freshReq.status, 'APPROVE');
      if (!approvalTransition.ok) {
        throw new Error(approvalTransition.error);
      }
      const expectedRev = request.revision ?? 0;
      const liveRev = freshReq.revision ?? 0;
      if (liveRev !== expectedRev) {
        throw new Error(
          `This request was modified and resubmitted by the maker (Rev #${liveRev}). Please review the updated details before approving.`,
        );
      }
      if (freshReq.expiresAtMs && freshReq.expiresAtMs <= nowMs) {
        throw new Error('This approval request has expired. Please resubmit.');
      }
      if (isSelfApproval(freshReq.makerUserId, checker.userId)) {
        throw new Error('Separation of Duties violation: Checker cannot equal Maker.');
      }

      // 2. Read target docs & run stale-state checks + apply mutation atomically
      if (parsed.kind === 'VOID') {
        await executeVoidInTx(tx, store.id, parsed, request.id, checker, noteClean, nowMs, priorVoidRefunds);
      } else if (parsed.kind === 'STOCK_ADJUSTMENT') {
        await executeStockAdjustInTx(
          tx,
          store.id,
          parsed,
          fifoLots,
          stockMethod,
          checker,
          noteClean,
          nowMs,
        );
      } else if (parsed.kind === 'SUPPLIER_PAYMENT') {
        await executeSupplierPaymentInTx(tx, {
          storeId: store.id,
          supplierId: parsed.supplierId,
          paymentDate: parsed.paymentDate,
          parts: parsed.parts as import('../types/erp').SupplierPaymentPart[],
          allocations: parsed.allocations,
          shiftId: parsed.shiftId,
          note: parsed.note || noteClean || request.reason,
          actor: {
            userId: freshReq.makerUserId,
            email: freshReq.makerEmail || '',
            name: freshReq.makerName,
            role: freshReq.makerRole,
          },
          approvalRequestId: request.id,
          idempotencyKey: freshReq.idempotencyKey,
          expectedBalance: parsed.expectedBalance,
          expectedCreditBalance: parsed.expectedCreditBalance,
        });
      } else if (parsed.kind === 'PURCHASE_RECEIVE') {
        await executePurchaseReceiveInTx(
          tx,
          store.id,
          parsed,
          checker,
          noteClean,
          nowMs,
          freshReq.makerName,
        );
      } else if (parsed.kind === 'BULK_RETAIL_PRICE' && parsed.items.length <= 200) {
        await executeBulkRetailPriceInTx(
          tx,
          store.id,
          parsed,
          checker,
          noteClean,
          freshReq.makerName,
        );
      } else if (parsed.kind === 'STOCK_TRANSFER') {
        await dispatchStockTransferInTx(tx, {
          storeId: store.id,
          transferId: parsed.transferId,
          expectedVersion: parsed.expectedVersion,
          checker,
          stockMethod,
          nowMs,
          note: noteClean || request.reason,
          candidateLots: fifoLots,
          itemIds: parsed.items.map((it) => it.itemId),
        });
      }
      // Note: DISCOUNT & PRICE_OVERRIDE targeting a POS cart are marked APPROVED
      // so the cashier can immediately resume and complete the sale with approvalRequestId attached.

      if (parsed.kind === 'BATCH_IMPORT' && parsed.truncatedForPinOnly) {
        throw new Error(
          'This batch import payload was summary-only (large file). It must be executed via inline Manager PIN Override.',
        );
      }

      // 3. Transition request status PENDING -> APPROVED (immutable afterwards via rules)
      const updatePayload: Record<string, unknown> = {
        status: 'APPROVED',
        approvalMode,
        checkerUserId: checker.userId,
        checkerName: checker.name.slice(0, 120),
        checkerRole: checker.role,
        decidedAtMs: nowMs,
        updatedAt: serverTimestamp(),
      };
      if (checker.email?.trim()) updatePayload.checkerEmail = checker.email.trim().slice(0, 120);
      if (noteClean) updatePayload.checkerNote = noteClean;
      if (
        parsed.kind === 'VOID' ||
        parsed.kind === 'STOCK_ADJUSTMENT' ||
        parsed.kind === 'SUPPLIER_PAYMENT' ||
        parsed.kind === 'BATCH_IMPORT' ||
        parsed.kind === 'PURCHASE_RECEIVE' ||
        parsed.kind === 'BULK_RETAIL_PRICE' ||
        parsed.kind === 'STOCK_TRANSFER'
      ) {
        updatePayload.executedAtMs = nowMs;
      }

      tx.update(reqRef, updatePayload);

      // 4. Write immutable audit log in the same transaction
      tx.set(
        doc(subCol(store.id, 'auditLogs')),
        makeAudit(
          store.id,
          `APPROVAL_EXECUTE`,
          'approval',
          `[CRITICAL] [${freshReq.actionType}] Approved by ${checker.name} (${checker.role}) · Maker: ${freshReq.makerName}${noteClean ? ` · Note: ${noteClean.slice(0, 80)}` : ''}`,
          freshReq.entityRef || request.id.slice(0, 12),
          checker.email,
        ),
      );
    });

    // 5. Execute BATCH_IMPORT / large BULK_RETAIL_PRICE (>200 items) after atomic claim lock
    if (parsed.kind === 'BATCH_IMPORT') {
      await executeBatchImportPayload(store.id, parsed, {
        products,
        categories,
        customers,
        suppliers,
      });
    } else if (parsed.kind === 'BULK_RETAIL_PRICE' && parsed.items.length > 200) {
      await executeBulkRetailPriceChunked(
        store.id,
        parsed,
        checker,
        noteClean,
        request.makerName,
      );
    }
  } catch (error) {
    // Re-throw business/stale errors clearly without wrapping them as permission failures
    const msg = error instanceof Error ? error.message : String(error);
    if (
      msg.includes('Separation of Duties') ||
      msg.includes('double-approval') ||
      msg.includes('expired') ||
      msg.includes('Stale state') ||
      msg.includes('no longer exists') ||
      msg.includes('already ') ||
      msg.includes('summary-only') ||
      msg.includes('No open cash register shift')
    ) {
      throw error;
    }
    handleFirestoreError(
      error,
      OperationType.UPDATE,
      `stores/${store.id}/approvalRequests/${request.id}`,
    );
  }
}

async function executeBatchImportPayload(
  storeId: string,
  snap: BatchImportPayloadSnapshot,
  ctx: {
    products: Product[];
    categories: Category[];
    customers: Customer[];
    suppliers: Supplier[];
  },
) {
  if (!Array.isArray(snap.rows) || snap.rows.length === 0) {
    throw new Error('Batch import approval payload contains no rows to import.');
  }
  if (snap.target === 'products') {
    await batchImportProducts({
      storeId,
      rows: snap.rows as unknown as ProductImportRow[],
      existingProducts: ctx.products,
      categories: ctx.categories,
      warehouseId: snap.warehouseId || 'wh_main',
      updateExisting: snap.updateExisting,
    });
    return;
  }
  if (snap.target === 'customers') {
    await batchImportCustomers(
      storeId,
      snap.rows as unknown as { name: string; phone?: string; address?: string; tier?: string }[],
      ctx.customers,
    );
    return;
  }
  await batchImportSuppliers(
    storeId,
    snap.rows as unknown as { name: string; contactName?: string; phone?: string; address?: string }[],
    ctx.suppliers,
  );
}

async function loadPriorRefundsForVoid(storeId: string, saleId: string): Promise<Refund[]> {
  const refQuery = query(subCol(storeId, 'refunds'), where('saleId', '==', saleId));
  let refSnap;
  try {
    refSnap = await getDocsFromServer(refQuery);
  } catch {
    refSnap = await getDocs(refQuery);
  }
  return refSnap.docs
    .map((d) => ({ id: d.id, ...(d.data() as Omit<Refund, 'id'>) }))
    .filter((r) => r.ownerId === storeId && r.saleId === saleId);
}

function nextDocVersion(raw: unknown): number {
  const n = Number(raw);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) + 1 : 2;
}

async function executeVoidInTx(
  tx: Parameters<Parameters<typeof runTransaction>[1]>[0],
  storeId: string,
  snap: VoidPayloadSnapshot,
  approvalRequestId: string,
  checker: ApprovalActor,
  checkerNote: string,
  nowMs: number,
  priorRefunds: Refund[] = [],
) {
  const saleRef = doc(subCol(storeId, 'sales'), snap.saleId);
  const saleSnap = await tx.get(saleRef);
  if (!saleSnap.exists()) {
    throw new Error('Stale state: Target receipt no longer exists.');
  }
  const sale = saleSnap.data() as Sale;
  if (sale.status === 'voided' || sale.status === 'refunded') {
    throw new Error(`Stale state: Receipt ${sale.invoiceNo} is already ${sale.status}.`);
  }
  if (
    sale.status !== snap.expectedStatus ||
    sale.refundedAmount !== snap.expectedRefundedAmount ||
    sale.total !== snap.expectedTotal
  ) {
    throw new Error(
      `Stale state: Receipt ${sale.invoiceNo} was modified after submission. Please cancel and resubmit.`,
    );
  }

  const remaining = Math.max(0, sale.total - sale.refundedAmount);

  const restockLines = snap.restock
    ? computeRemainingRestockLines({ ...sale, id: snap.saleId }, priorRefunds)
    : [];

  // Pre-read all unique product docs & optional customer doc BEFORE issuing any writes (Firestore tx rule)
  const productRefs = restockLines.map((item) => ({
    item,
    ref: doc(subCol(storeId, 'products'), item.productId),
  }));
  const productSnaps = await Promise.all(productRefs.map((p) => tx.get(p.ref)));

  let customerRef = null;
  let customerData: Customer | null = null;
  if (sale.customerId) {
    customerRef = doc(subCol(storeId, 'customers'), sale.customerId);
    const cSnap = await tx.get(customerRef);
    if (cSnap.exists()) {
      customerData = cSnap.data() as Customer;
    }
  }

  const voidReason = checkerNote || 'Voided via Maker-Checker approval';

  tx.update(saleRef, {
    status: 'voided',
    refundedAmount: sale.total,
    voidReason: voidReason.slice(0, 300),
    voidedAtMs: nowMs,
    approvalRequestId,
    updatedAt: serverTimestamp(),
  });

  if (snap.restock) {
    productRefs.forEach(({ item, ref }, idx) => {
      const pSnap = productSnaps[idx];
      if (pSnap.exists()) {
        const pData = pSnap.data() as Product & { version?: unknown };
        const currentStock = Number(pData.stock) || 0;
        tx.update(ref, {
          stock: currentStock + item.qty,
          version: nextDocVersion(pData.version),
          updatedAt: serverTimestamp(),
        });
      }
      const unitCost = item.unitCost || 0;
      tx.set(doc(subCol(storeId, 'fifoLots')), {
        ownerId: storeId,
        productId: item.productId,
        warehouseId: sale.warehouseId,
        sourceType: 'refund',
        sourceRef: `VOID-${sale.invoiceNo}`.slice(0, 80),
        unitCost: Math.max(0, unitCost),
        qtyInitial: item.qty,
        qtyRemaining: item.qty,
        receivedAtMs: nowMs,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      tx.set(doc(subCol(storeId, 'inventoryMovements')), {
        ownerId: storeId,
        productId: item.productId,
        productName: item.name.slice(0, 140),
        warehouseId: sale.warehouseId,
        type: 'void_restock',
        qtyChange: item.qty,
        unitCost: Math.max(0, unitCost),
        refNo: sale.invoiceNo.slice(0, 80),
        note: `Receipt void approved by ${checker.name}`.slice(0, 200),
        createdAt: serverTimestamp(),
      });
    });
  }

  if (customerRef && customerData) {
    const creditPortion =
      sale.paymentMethod === 'credit'
        ? remaining
        : sale.paymentMethod === 'split' && sale.splitPayments?.length
          ? Math.min(
              remaining,
              sale.splitPayments
                .filter((p) => p.method === 'credit')
                .reduce((acc, p) => acc + Math.max(0, p.amount), 0),
            )
          : 0;
    const deductBalance = Math.max(0, creditPortion);
    const deductPoints = Math.floor(remaining / 1000);
    tx.update(customerRef, {
      balance: Math.max(0, (Number(customerData.balance) || 0) - deductBalance),
      totalSpent: Math.max(0, (Number(customerData.totalSpent) || 0) - remaining),
      points: Math.max(0, (Number(customerData.points) || 0) - deductPoints),
      version: nextDocVersion((customerData as Customer & { version?: unknown }).version),
      updatedAt: serverTimestamp(),
    });
  }

  const restockCogs = snap.restock
    ? productRefs.reduce((sum, { item }) => sum + Math.round(Math.max(0, item.unitCost || 0) * item.qty), 0)
    : 0;
  const voidJe = buildVoidReversalJournalEntry({
    storeId,
    sale,
    restockCogs,
    voidReason,
    approvalRequestId,
    actorEmail: checker.email || auth.currentUser?.email || undefined,
  });
  if (voidJe) {
    tx.set(doc(subCol(storeId, 'journalEntries'), toSafeDocId(`je_void_${sale.id}_${approvalRequestId}`, 'je')), {
      ...voidJe,
      createdAt: serverTimestamp(),
    });
  }
}

async function executeStockAdjustInTx(
  tx: Parameters<Parameters<typeof runTransaction>[1]>[0],
  storeId: string,
  snap: StockAdjustPayloadSnapshot,
  fifoLots: FifoLot[],
  stockMethod: StockMethod,
  checker: ApprovalActor,
  checkerNote: string,
  nowMs: number,
) {
  const prodRef = doc(subCol(storeId, 'products'), snap.productId);
  const prodSnap = await tx.get(prodRef);
  if (!prodSnap.exists()) {
    throw new Error(`Stale state: Product ${snap.sku} no longer exists.`);
  }
  const prod = prodSnap.data() as Product;
  if (prod.stock !== snap.expectedStock) {
    throw new Error(
      `Stale state: ${prod.name} stock changed (${snap.expectedStock} → ${prod.stock}) after submission. Please resubmit.`,
    );
  }

  // Read fresh FIFO/FEFO lots before writes when deducting
  const lotsToUpdate: { ref: ReturnType<typeof doc>; nextRemaining: number; nextVersion: number }[] = [];
  if (snap.direction === 'out') {
    const candidates = sortLotsByMethod(
      fifoLots.filter((l) => l.productId === snap.productId && l.qtyRemaining > 0),
      stockMethod,
    );
    const freshLotSnaps = await Promise.all(
      candidates.map((l) => tx.get(doc(subCol(storeId, 'fifoLots'), l.id))),
    );
    let need = snap.qty;
    for (let i = 0; i < candidates.length && need > 0; i++) {
      const lSnap = freshLotSnaps[i];
      if (!lSnap.exists()) continue;
      const lotData = lSnap.data() as FifoLot & { version?: unknown };
      const liveRem = Number(lotData.qtyRemaining) || 0;
      if (liveRem <= 0) continue;
      const take = Math.min(liveRem, need);
      lotsToUpdate.push({
        ref: doc(subCol(storeId, 'fifoLots'), candidates[i].id),
        nextRemaining: Math.max(0, liveRem - take),
        nextVersion: nextDocVersion(lotData.version),
      });
      need -= take;
    }
    if (need > 0) {
      throw new Error(
        `Stale state: Open FIFO lots cover only ${snap.qty - need}/${snap.qty} units of ${prod.name}. Please refresh inventory and resubmit.`,
      );
    }
  }

  const nextStock =
    snap.direction === 'in' ? prod.stock + snap.qty : Math.max(0, prod.stock - snap.qty);

  tx.update(prodRef, {
    stock: nextStock,
    version: nextDocVersion((prod as Product & { version?: unknown }).version),
    updatedAt: serverTimestamp(),
  });

  if (snap.direction === 'in') {
    const cleanExp = normalizeDateInput(snap.expiryDate);
    const cleanMfg = normalizeDateInput(snap.mfgDate);
    const lotPayload: Record<string, unknown> = {
      ownerId: storeId,
      productId: snap.productId,
      warehouseId: snap.warehouseId,
      sourceType: 'adjustment',
      sourceRef: `ADJ-${snap.category.toUpperCase()}`.slice(0, 80),
      unitCost: Math.max(0, snap.unitCost),
      qtyInitial: snap.qty,
      qtyRemaining: snap.qty,
      receivedAtMs: nowMs,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };
    if (snap.batchNo) lotPayload.batchNo = snap.batchNo;
    if (cleanMfg) lotPayload.mfgDate = cleanMfg;
    if (cleanExp) lotPayload.expiryDate = cleanExp;
    tx.set(doc(subCol(storeId, 'fifoLots')), lotPayload);
  } else {
    for (const lu of lotsToUpdate) {
      tx.update(lu.ref, {
        qtyRemaining: lu.nextRemaining,
        version: lu.nextVersion,
        updatedAt: serverTimestamp(),
      });
    }
  }

  tx.set(doc(subCol(storeId, 'inventoryMovements')), {
    ownerId: storeId,
    productId: snap.productId,
    productName: snap.productName.slice(0, 140),
    warehouseId: snap.warehouseId,
    type: snap.direction === 'in' ? 'adjustment_in' : 'adjustment_out',
    qtyChange: snap.direction === 'in' ? snap.qty : -snap.qty,
    unitCost: Math.max(0, snap.unitCost),
    refNo: `ADJ-${snap.category.toUpperCase()}`.slice(0, 80),
    note: `${snap.category}: approved by ${checker.name}${checkerNote ? ` (${checkerNote})` : ''}`.slice(
      0,
      200,
    ),
    createdAt: serverTimestamp(),
  });
}

async function executePurchaseReceiveInTx(
  tx: Parameters<Parameters<typeof runTransaction>[1]>[0],
  storeId: string,
  snap: PurchaseReceivePayloadSnapshot,
  checker: ApprovalActor,
  checkerNote: string,
  nowMs: number,
  makerName: string,
): Promise<{ poNumber: string; grnNumber: string; purchaseId: string }> {
  // 1. Pre-read supplier, all products, and optional shift BEFORE any writes
  const supplierRef = doc(subCol(storeId, 'suppliers'), snap.supplierId);
  const supplierSnap = await tx.get(supplierRef);
  if (!supplierSnap.exists()) {
    throw new Error(`Stale state: Supplier "${snap.supplierName}" no longer exists.`);
  }
  const liveSupplier = supplierSnap.data() as Supplier;

  const productRefs = snap.items.map((item) => ({
    item,
    ref: doc(subCol(storeId, 'products'), item.productId),
  }));
  const productSnaps = await Promise.all(productRefs.map((p) => tx.get(p.ref)));
  for (let i = 0; i < productRefs.length; i++) {
    if (!productSnaps[i].exists()) {
      throw new Error(`Stale state: Product ${productRefs[i].item.sku} no longer exists.`);
    }
  }

  const cashFromDrawer =
    snap.paidAmount > 0 && snap.paidMethod === 'cash' && snap.fundingSource === 'DRAWER'
      ? Math.round(snap.paidAmount)
      : 0;
  let shiftRef = null;
  let liveShift: Shift | null = null;
  if (cashFromDrawer > 0) {
    if (!snap.shiftId) {
      throw new Error('No open cash register shift found for POS Cash Drawer payout.');
    }
    shiftRef = doc(subCol(storeId, 'shifts'), snap.shiftId);
    const sSnap = await tx.get(shiftRef);
    if (!sSnap.exists()) {
      throw new Error('No open cash register shift found (shift no longer exists).');
    }
    liveShift = sSnap.data() as Shift;
    if (liveShift.status !== 'open') {
      throw new Error('No open cash register shift found (the register shift has already been closed).');
    }
  }

  // 2. Build PO/GRN numbers & execute atomic writes using live values
  const poNumber = generateDocCode('PO');
  const grnNumber = generateDocCode('GRN');
  const poRef = doc(subCol(storeId, 'purchases'));
  const purchaseDate = todayIsoDate();

  let total = 0;
  const poItems: PurchaseItem[] = [];

  for (let i = 0; i < productRefs.length; i++) {
    const { item, ref } = productRefs[i];
    const liveProd = productSnaps[i].data() as Product;
    const qty = Math.max(1, Math.floor(item.qty));
    const unitCost = Math.max(0, Number(item.unitCost) || 0);
    const lineTotal = Math.round(qty * unitCost);
    const cleanExp = normalizeDateInput(item.expiryDate);
    total += lineTotal;

    poItems.push({
      productId: item.productId,
      sku: item.sku,
      name: item.name,
      qty,
      unitCost,
      lineTotal,
    });

    tx.update(ref, {
      stock: (Number(liveProd.stock) || 0) + qty,
      lastCost: unitCost,
      version: nextDocVersion((liveProd as Product & { version?: unknown }).version),
      updatedAt: serverTimestamp(),
    });

    const lotPayload: Record<string, unknown> = {
      ownerId: storeId,
      productId: item.productId,
      warehouseId: snap.warehouseId,
      sourceType: 'purchase',
      sourceRef: poNumber,
      unitCost,
      qtyInitial: qty,
      qtyRemaining: qty,
      receivedAtMs: nowMs,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };
    if (item.batchNo?.trim()) lotPayload.batchNo = item.batchNo.trim().slice(0, 64);
    if (cleanExp) lotPayload.expiryDate = cleanExp;
    tx.set(doc(subCol(storeId, 'fifoLots')), lotPayload);

    tx.set(doc(subCol(storeId, 'inventoryMovements')), {
      ownerId: storeId,
      productId: item.productId,
      productName: item.name.slice(0, 140),
      warehouseId: snap.warehouseId,
      type: 'purchase',
      qtyChange: qty,
      unitCost,
      refNo: poNumber,
      note: (
        cleanExp
          ? `Received from ${liveSupplier.name} (Exp: ${cleanExp}) · Checker: ${checker.name}`
          : `Received from ${liveSupplier.name} · Checker: ${checker.name}`
      ).slice(0, 200),
      createdAt: serverTimestamp(),
    });
  }

  const safePaid = Math.max(0, Math.min(total, Math.round(snap.paidAmount)));
  const resolvedSource: CashFundingSource =
    snap.paidMethod === 'cash'
      ? snap.fundingSource === 'DRAWER'
        ? 'DRAWER'
        : 'SAFE'
      : 'BANK';
  const paymentStatus: PurchasePaymentStatus =
    safePaid >= total ? 'paid' : safePaid > 0 ? 'partial' : 'credit';

  let resolvedDueDate = normalizeDateInput(snap.dueDate);
  if (!resolvedDueDate && (liveSupplier.paymentTermsDays || 0) > 0) {
    const base = new Date(`${purchaseDate}T00:00:00`);
    base.setDate(base.getDate() + (liveSupplier.paymentTermsDays || 0));
    resolvedDueDate = `${base.getFullYear()}-${String(base.getMonth() + 1).padStart(2, '0')}-${String(
      base.getDate(),
    ).padStart(2, '0')}`;
  }

  const poPayload: Record<string, unknown> = {
    ownerId: storeId,
    poNumber,
    grnNumber,
    supplierId: snap.supplierId,
    supplierName: liveSupplier.name.slice(0, 120),
    warehouseId: snap.warehouseId,
    items: poItems,
    total,
    paidAmount: safePaid,
    paymentStatus,
    status: 'received',
    purchaseDate,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };
  if (snap.supplierInvoiceNo?.trim()) poPayload.supplierInvoiceNo = snap.supplierInvoiceNo.trim().slice(0, 64);
  if (resolvedDueDate) poPayload.dueDate = resolvedDueDate;
  if (safePaid > 0) {
    poPayload.paidMethod = snap.paidMethod;
    poPayload.fundingSource = resolvedSource;
  }
  const combinedNote = snap.note?.trim() || checkerNote.trim();
  if (combinedNote) poPayload.note = combinedNote.slice(0, 240);

  tx.set(poRef, poPayload);

  const unpaid = Math.max(0, total - safePaid);
  tx.update(supplierRef, {
    balance: (Number(liveSupplier.balance) || 0) + unpaid,
    totalPurchased: (Number(liveSupplier.totalPurchased) || 0) + total,
    updatedAt: serverTimestamp(),
  });

  if (safePaid > 0) {
    const paymentNo = generateDocCode('SUPPAY');
    const payRef = doc(subCol(storeId, 'supplierPayments'));
    const actualDrawerCash =
      snap.paidMethod === 'cash' && resolvedSource === 'DRAWER' ? safePaid : 0;
    const payDoc: Record<string, unknown> = {
      ownerId: storeId,
      paymentNo,
      supplierId: snap.supplierId,
      supplierName: liveSupplier.name.slice(0, 120),
      paymentDate: purchaseDate,
      totalAmount: safePaid,
      cashFromDrawer: actualDrawerCash,
      creditNoteUsed: 0,
      creditAdded: 0,
      parts: [{ method: snap.paidMethod, amount: safePaid, fundingSource: resolvedSource }],
      allocations: [{ purchaseId: poRef.id, poNumber, amount: safePaid }],
      status: 'posted',
      idempotencyKey: `SUPPAY_PO_${poNumber}_${nowMs}`.slice(0, 120),
      note: `Initial payment on ${poNumber} (${grnNumber}) · Approved by ${checker.name}`.slice(0, 240),
      createdAtMs: nowMs,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };
    if (actualDrawerCash > 0 && snap.shiftId) payDoc.shiftId = snap.shiftId;
    if (checker.email?.trim()) payDoc.createdByEmail = checker.email.trim().slice(0, 120);
    tx.set(payRef, payDoc);

    if (actualDrawerCash > 0 && shiftRef && liveShift) {
      const nextPayOut = Math.round((Number(liveShift.payOutSupplierCash) || 0) + actualDrawerCash);
      const nextExpected = Math.max(
        0,
        Math.round(
          (Number(liveShift.openingCash) || 0) +
            (Number(liveShift.cashSalesTotal) || 0) +
            (Number(liveShift.payInTotal) || 0) -
            nextPayOut -
            (Number(liveShift.payOutExpensesCash) || 0) -
            (Number(liveShift.payOutOtherCash) || 0),
        ),
      );
      tx.update(shiftRef, {
        payOutSupplierCash: nextPayOut,
        expectedCash: nextExpected,
        updatedAt: serverTimestamp(),
      });
      tx.set(doc(subCol(storeId, 'cashDrawerTransactions')), {
        ownerId: storeId,
        shiftId: snap.shiftId,
        type: 'PAY_OUT_SUPPLIER',
        direction: 'out',
        amount: actualDrawerCash,
        refNo: paymentNo,
        supplierPaymentId: payRef.id,
        note: `COD Purchase ${poNumber} — ${liveSupplier.name.slice(0, 80)}`.slice(0, 240),
        actorEmail: (checker.email || auth.currentUser?.email || '').slice(0, 120),
        createdAtMs: nowMs,
        createdAt: serverTimestamp(),
      });
    }
  }

  tx.set(
    doc(subCol(storeId, 'auditLogs')),
    makeAudit(
      storeId,
      'PURCHASE',
      'purchase',
      `Received ${poNumber} (${grnNumber}) from ${liveSupplier.name} · Total ${total}, Paid ${safePaid}${unpaid > 0 ? ` (AP +${unpaid})` : ''} · Maker: ${makerName}, Checker: ${checker.name}`,
      poNumber,
      checker.email,
    ),
  );

  return { poNumber, grnNumber, purchaseId: poRef.id };
}

async function executeBulkRetailPriceInTx(
  tx: Parameters<Parameters<typeof runTransaction>[1]>[0],
  storeId: string,
  snap: BulkRetailPricePayloadSnapshot,
  checker: ApprovalActor,
  checkerNote: string,
  makerName: string,
): Promise<number> {
  if (!Array.isArray(snap.items) || snap.items.length === 0) {
    throw new Error('Stale state: No retail price changes in approval payload.');
  }

  // 1. Pre-read all product docs BEFORE issuing any writes (Firestore transaction rule)
  const productRefs = snap.items.map((item) => ({
    item,
    ref: doc(subCol(storeId, 'products'), item.productId),
  }));
  const productSnaps = await Promise.all(productRefs.map((p) => tx.get(p.ref)));

  // 2. Validate every product exists, belongs to storeId, and matches expectedRetailPrice
  for (let i = 0; i < productRefs.length; i++) {
    const { item } = productRefs[i];
    const pSnap = productSnaps[i];
    if (!pSnap.exists()) {
      throw new Error(`Stale state: Product ${item.sku} no longer exists.`);
    }
    const liveProd = pSnap.data() as Product;
    if (liveProd.ownerId !== storeId) {
      throw new Error(`Tenant scope mismatch for product ${item.sku}.`);
    }
    const livePrice = Math.round(Number(liveProd.retailPrice) || 0);
    if (livePrice !== item.expectedRetailPrice) {
      throw new Error(
        `Stale state: Retail price for ${item.name} changed (${item.expectedRetailPrice} → ${livePrice}) after submission. Cancel and resubmit.`,
      );
    }
  }

  // 3. Apply all price updates atomically with optimistic version bump
  for (let i = 0; i < productRefs.length; i++) {
    const { item, ref } = productRefs[i];
    const liveProd = productSnaps[i].data() as Product;
    const updateData: Record<string, unknown> = {
      retailPrice: Math.max(0, Math.round(item.newRetailPrice)),
      updatedAt: serverTimestamp(),
    };
    if (typeof liveProd.version === 'number' && Number.isFinite(liveProd.version)) {
      updateData.version = liveProd.version + 1;
    }
    tx.update(ref, updateData);
  }

  // 4. Write immutable audit log in the same transaction
  const flagSummary =
    snap.belowGuardrailCount > 0
      ? ` · ${snap.belowGuardrailCount} below floor (${snap.belowCostCount} below cost)`
      : '';
  tx.set(
    doc(subCol(storeId, 'auditLogs')),
    makeAudit(
      storeId,
      'BULK_RETAIL_PRICE',
      'product',
      `Updated ${snap.items.length} retail price(s) (${snap.scopeLabel}, ${snap.formulaLabel}, ${snap.manualOverrideCount} manual${flagSummary}) · Maker: ${makerName}, Checker: ${checker.name}${checkerNote ? ` · ${checkerNote.slice(0, 50)}` : ''}`,
      `BULK-${snap.items.length}`,
      checker.email,
    ),
  );

  return snap.items.length;
}

async function executeBulkRetailPriceChunked(
  storeId: string,
  snap: BulkRetailPricePayloadSnapshot,
  checker: ApprovalActor,
  checkerNote: string,
  makerName: string,
): Promise<number> {
  const CHUNK_SIZE = 200;
  let updated = 0;
  for (let i = 0; i < snap.items.length; i += CHUNK_SIZE) {
    const slice = snap.items.slice(i, i + CHUNK_SIZE);
    await runTransaction(db, async (tx) => {
      const refs = slice.map((item) => ({
        item,
        ref: doc(subCol(storeId, 'products'), item.productId),
      }));
      const snaps = await Promise.all(refs.map((r) => tx.get(r.ref)));
      for (let j = 0; j < refs.length; j++) {
        const { item, ref } = refs[j];
        const pSnap = snaps[j];
        if (!pSnap.exists()) continue;
        const liveProd = pSnap.data() as Product;
        if (liveProd.ownerId !== storeId) continue;
        const updateData: Record<string, unknown> = {
          retailPrice: Math.max(0, Math.round(item.newRetailPrice)),
          updatedAt: serverTimestamp(),
        };
        if (typeof liveProd.version === 'number' && Number.isFinite(liveProd.version)) {
          updateData.version = liveProd.version + 1;
        }
        tx.update(ref, updateData);
        updated += 1;
      }
    });
  }

  await commitOfflineSafe(
    setDoc(
      doc(subCol(storeId, 'auditLogs')),
      makeAudit(
        storeId,
        'BULK_RETAIL_PRICE',
        'product',
        `Updated ${updated}/${snap.items.length} retail price(s) (${snap.scopeLabel}, ${snap.formulaLabel}, ${snap.manualOverrideCount} manual) · Maker: ${makerName}, Checker: ${checker.name}${checkerNote ? ` · ${checkerNote.slice(0, 50)}` : ''}`,
        `BULK-${updated}`,
        checker.email,
      ),
    ),
    'Audit: bulk retail price update',
  );
  return updated;
}

/**
 * Executes an inline PIN-approved Bulk Retail Price update atomically (or chunked when >200 items)
 * and logs an immutable APPROVED ApprovalRequest with approvalMode: 'pin'.
 */
export async function executeInlinePinBulkRetailPrice(params: {
  store: StoreSettings;
  snapshot: BulkRetailPricePayloadSnapshot;
  reason: string;
  maker: ApprovalActor;
  checker: ApprovalActor;
  checkerNote?: string;
  payloadJson: string;
}): Promise<{ updatedCount: number; requestId: string }> {
  const { store, snapshot, reason, maker, checker, checkerNote, payloadJson } = params;
  if (!canActAsCheckerRole(checker.role)) {
    throw new Error('Only Manager, Admin, or Owner can approve bulk retail price updates.');
  }
  if (isSelfApproval(maker.userId, checker.userId)) {
    throw new Error('Separation of Duties violation: Checker cannot equal Maker.');
  }
  if (!snapshot.items.length) {
    throw new Error('No changed product prices to update.');
  }
  if (payloadJson.length > MAX_APPROVAL_PAYLOAD_LEN) {
    throw new Error(
      `Approval request payload is too large (max ${Math.round(MAX_APPROVAL_PAYLOAD_LEN / 1000)} KB). Narrow the scope to a category or selected products.`,
    );
  }

  const reqRef = doc(subCol(store.id, 'approvalRequests'));
  const nowMs = Date.now();
  const idempotencyKey = generateApprovalIdempotencyKey('PRICE_OVERRIDE', 'bulk_retail');
  const noteClean = checkerNote?.trim().slice(0, 400) || '';
  const summary = `Bulk retail price update: ${snapshot.changeCount} product(s) (${snapshot.scopeLabel}, ${snapshot.formulaLabel}${snapshot.belowGuardrailCount > 0 ? `, ${snapshot.belowGuardrailCount} below floor` : ''})`.slice(0, 300);

  const buildReqDoc = (): Record<string, unknown> => {
    const reqDoc: Record<string, unknown> = {
      ownerId: store.id,
      tenantId: store.id,
      branchId: 'wh_main',
      actionType: 'PRICE_OVERRIDE',
      entityType: 'product',
      entityId: 'bulk_retail_pricing',
      entityRef: `BULK-${snapshot.changeCount}`.slice(0, 80),
      summary,
      payloadJson,
      reason: reason.trim().slice(0, 400),
      status: 'APPROVED',
      approvalMode: 'pin',
      makerUserId: maker.userId,
      makerName: maker.name.slice(0, 120),
      makerRole: maker.role,
      checkerUserId: checker.userId,
      checkerName: checker.name.slice(0, 120),
      checkerRole: checker.role,
      idempotencyKey,
      createdAtMs: nowMs,
      decidedAtMs: nowMs,
      executedAtMs: nowMs,
      expiresAtMs: nowMs + 3600 * 1000,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };
    if (maker.email?.trim()) reqDoc.makerEmail = maker.email.trim().slice(0, 120);
    if (checker.email?.trim()) reqDoc.checkerEmail = checker.email.trim().slice(0, 120);
    if (noteClean) reqDoc.checkerNote = noteClean;
    return reqDoc;
  };

  let updatedCount = 0;

  if (snapshot.items.length <= 200) {
    await runTransaction(db, async (tx) => {
      updatedCount = await executeBulkRetailPriceInTx(
        tx,
        store.id,
        snapshot,
        checker,
        noteClean || reason.trim(),
        maker.name,
      );
      tx.set(reqRef, buildReqDoc());
      tx.set(
        doc(subCol(store.id, 'auditLogs')),
        makeAudit(
          store.id,
          'APPROVAL_PIN_OVERRIDE',
          'approval',
          `[BULK_RETAIL_PRICE] Inline PIN approved by ${checker.name} (${checker.role}) for ${maker.name}: ${snapshot.changeCount} product(s)`,
          `BULK-${snapshot.changeCount}`,
          checker.email,
        ),
      );
    });
  } else {
    // Large update (>200 items): atomically write approval claim + audit first, then chunked updates
    const batch = writeBatch(db);
    batch.set(reqRef, buildReqDoc());
    batch.set(
      doc(subCol(store.id, 'auditLogs')),
      makeAudit(
        store.id,
        'APPROVAL_PIN_OVERRIDE',
        'approval',
        `[BULK_RETAIL_PRICE] Inline PIN approved by ${checker.name} (${checker.role}) for ${maker.name}: ${snapshot.changeCount} product(s)`,
        `BULK-${snapshot.changeCount}`,
        checker.email,
      ),
    );
    await commitOfflineSafe(batch.commit(), 'PIN approval: bulk retail price');
    updatedCount = await executeBulkRetailPriceChunked(
      store.id,
      snapshot,
      checker,
      noteClean || reason.trim(),
      maker.name,
    );
  }

  return { updatedCount, requestId: reqRef.id };
}

/**
 * Executes an inline PIN-approved Purchase Receive / GRN atomically inside a Firestore transaction
 * and logs an immutable APPROVED ApprovalRequest with approvalMode: 'pin'.
 */
export async function executeInlinePinPurchaseReceive(params: {
  store: StoreSettings;
  snapshot: PurchaseReceivePayloadSnapshot;
  reason: string;
  maker: ApprovalActor;
  checker: ApprovalActor;
  checkerNote?: string;
  payloadJson: string;
}): Promise<{ poNumber: string; grnNumber: string; requestId: string }> {
  const { store, snapshot, reason, maker, checker, checkerNote, payloadJson } = params;
  if (!canActAsCheckerRole(checker.role)) {
    throw new Error('Only Manager, Admin, or Owner can approve purchase receives.');
  }
  if (isSelfApproval(maker.userId, checker.userId)) {
    throw new Error('Separation of Duties violation: Checker cannot equal Maker.');
  }
  const reqRef = doc(subCol(store.id, 'approvalRequests'));
  const nowMs = Date.now();
  const idempotencyKey = generateApprovalIdempotencyKey('PURCHASE_RECEIVE', snapshot.supplierId);
  let result = { poNumber: '', grnNumber: '', purchaseId: '' };

  await runTransaction(db, async (tx) => {
    result = await executePurchaseReceiveInTx(
      tx,
      store.id,
      snapshot,
      checker,
      checkerNote || reason,
      nowMs,
      maker.name,
    );

    const reqDoc: Record<string, unknown> = {
      ownerId: store.id,
      tenantId: store.id,
      branchId: snapshot.warehouseId || 'wh_main',
      actionType: 'PURCHASE_RECEIVE',
      entityType: 'purchase',
      entityId: result.purchaseId || snapshot.supplierId,
      entityRef: result.poNumber.slice(0, 80),
      summary: `Receive ${result.poNumber} (${snapshot.totalUnits} units) from ${snapshot.supplierName} (${snapshot.total.toLocaleString()} ${store.currency})`.slice(0, 300),
      payloadJson,
      reason: reason.trim().slice(0, 400),
      status: 'APPROVED',
      approvalMode: 'pin',
      makerUserId: maker.userId,
      makerName: maker.name.slice(0, 120),
      makerRole: maker.role,
      checkerUserId: checker.userId,
      checkerName: checker.name.slice(0, 120),
      checkerRole: checker.role,
      idempotencyKey,
      createdAtMs: nowMs,
      decidedAtMs: nowMs,
      executedAtMs: nowMs,
      expiresAtMs: nowMs + 3600 * 1000,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };
    if (maker.email?.trim()) reqDoc.makerEmail = maker.email.trim().slice(0, 120);
    if (checker.email?.trim()) reqDoc.checkerEmail = checker.email.trim().slice(0, 120);
    if (checkerNote?.trim()) reqDoc.checkerNote = checkerNote.trim().slice(0, 400);

    tx.set(reqRef, reqDoc);
    tx.set(
      doc(subCol(store.id, 'auditLogs')),
      makeAudit(
        store.id,
        'APPROVAL_PIN_OVERRIDE',
        'approval',
        `[PURCHASE_RECEIVE] Inline PIN approved by ${checker.name} (${checker.role}) for ${maker.name}: ${result.poNumber} (${snapshot.totalUnits} units)`,
        result.poNumber,
        checker.email,
      ),
    );
  });

  return { poNumber: result.poNumber, grnNumber: result.grnNumber, requestId: reqRef.id };
}

/**
 * Executes an inline PIN-approved VOID directly (atomically inside a Firestore transaction)
 * and logs an immutable APPROVED ApprovalRequest with approvalMode: 'pin'.
 */
export async function executeInlinePinVoid(params: {
  store: StoreSettings;
  sale: Sale;
  restock: boolean;
  reason: string;
  maker: ApprovalActor;
  checker: ApprovalActor;
  checkerNote?: string;
  payloadJson: string;
}): Promise<string> {
  const { store, sale, restock, reason, maker, checker, checkerNote, payloadJson } = params;
  if (!canActAsCheckerRole(checker.role)) {
    throw new Error('Only Manager, Admin, or Owner can approve receipt voids.');
  }
  if (isSelfApproval(maker.userId, checker.userId)) {
    throw new Error('Separation of Duties violation: Checker cannot equal Maker.');
  }
  const reqRef = doc(subCol(store.id, 'approvalRequests'));
  const nowMs = Date.now();
  const idempotencyKey = generateApprovalIdempotencyKey('VOID', sale.id);
  const priorVoidRefunds = restock ? await loadPriorRefundsForVoid(store.id, sale.id) : [];

  await runTransaction(db, async (tx) => {
    const snap: VoidPayloadSnapshot = {
      kind: 'VOID',
      saleId: sale.id,
      invoiceNo: sale.invoiceNo,
      warehouseId: sale.warehouseId,
      customerId: sale.customerId,
      customerName: sale.customerName,
      paymentMethod: sale.paymentMethod,
      restock,
      original: {
        status: sale.status,
        total: sale.total,
        subtotal: sale.subtotal,
        discountAmount: sale.discountAmount,
        refundedAmount: sale.refundedAmount,
        itemsCount: sale.items.length,
      },
      requested: {
        status: 'voided',
        refundedAmount: sale.total,
        restock,
      },
      expectedStatus: sale.status,
      expectedRefundedAmount: sale.refundedAmount,
      expectedTotal: sale.total,
    };

    await executeVoidInTx(
      tx,
      store.id,
      snap,
      reqRef.id,
      checker,
      checkerNote || reason,
      nowMs,
      priorVoidRefunds,
    );

    const reqDoc: Record<string, unknown> = {
      ownerId: store.id,
      tenantId: store.id,
      branchId: sale.warehouseId || 'wh_main',
      actionType: 'VOID',
      entityType: 'sale',
      entityId: sale.id,
      entityRef: sale.invoiceNo.slice(0, 80),
      summary: `Void receipt ${sale.invoiceNo} (${sale.total.toLocaleString()} ${store.currency})`.slice(0, 300),
      payloadJson,
      reason: reason.trim().slice(0, 400),
      status: 'APPROVED',
      approvalMode: 'pin',
      makerUserId: maker.userId,
      makerName: maker.name.slice(0, 120),
      makerRole: maker.role,
      checkerUserId: checker.userId,
      checkerName: checker.name.slice(0, 120),
      checkerRole: checker.role,
      idempotencyKey,
      createdAtMs: nowMs,
      decidedAtMs: nowMs,
      executedAtMs: nowMs,
      expiresAtMs: nowMs + 3600 * 1000,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };
    if (maker.email?.trim()) reqDoc.makerEmail = maker.email.trim().slice(0, 120);
    if (checker.email?.trim()) reqDoc.checkerEmail = checker.email.trim().slice(0, 120);
    if (checkerNote?.trim()) reqDoc.checkerNote = checkerNote.trim().slice(0, 400);

    tx.set(reqRef, reqDoc);
    tx.set(
      doc(subCol(store.id, 'auditLogs')),
      makeAudit(
        store.id,
        'VOID_RECEIPT',
        'sale',
        `[CRITICAL] Voided ${sale.invoiceNo} via PIN (${checker.name} for ${maker.name}) · Reason: ${reason.trim().slice(0, 90)}`,
        sale.invoiceNo,
        checker.email,
      ),
    );
  });

  return reqRef.id;
}

export interface ModifyApprovalRequestInput {
  store: StoreSettings;
  request: ApprovalRequest;
  actor: ApprovalActor;
  summary: string;
  reason: string;
  payloadJson: string;
  modificationNote: string;
  action: 'SAVE_DRAFT' | 'RESUBMIT';
}

export async function modifyAndResubmitApprovalRequest(
  input: ModifyApprovalRequestInput,
): Promise<{
  status: 'PENDING' | 'MODIFIED';
  revision: number;
  lastModifiedAtMs: number;
  expiresAtMs: number;
  revisionHistoryJson: string;
}> {
  const { store, request, actor } = input;
  if (request.approvalMode !== 'queue') {
    throw new Error('PIN override approvals are immutable and cannot be modified.');
  }
  if (!isSelfApproval(request.makerUserId, actor.userId)) {
    throw new Error('Only the original maker who submitted this request can modify and resubmit it.');
  }

  const cleanSummary = input.summary.trim().slice(0, 300);
  const cleanReason = input.reason.trim().slice(0, 400);
  const cleanModNote = input.modificationNote.trim().slice(0, 300);
  if (cleanSummary.length < 1) {
    throw new Error('Request summary cannot be empty.');
  }
  if (cleanReason.length < 5) {
    throw new Error('Please enter a reason (at least 5 characters).');
  }
  if (cleanModNote.length < 5) {
    throw new Error('Please briefly explain what you changed (at least 5 characters).');
  }
  if (input.payloadJson.length > MAX_APPROVAL_PAYLOAD_LEN) {
    throw new Error(
      `Approval request payload is too large (max ${Math.round(MAX_APPROVAL_PAYLOAD_LEN / 1000)} KB).`,
    );
  }
  const parsedNext = parseApprovalPayload(input.payloadJson);
  if (!parsedNext) {
    throw new Error('Updated request payload is invalid.');
  }

  const reqRef = doc(subCol(store.id, 'approvalRequests'), request.id);
  const auditRef = doc(subCol(store.id, 'auditLogs'));
  const policy = resolveApprovalPolicy(store.approvalPolicy, request.branchId);
  const nowMs = Date.now();

  try {
    return await runTransaction(db, async (tx) => {
      const freshSnap = await tx.get(reqRef);
      if (!freshSnap.exists()) {
        throw new Error('Approval request no longer exists.');
      }
      const fresh = freshSnap.data() as ApprovalRequest;

      // Prevent modification once approved, rejected, expired, or cancelled
      const transition = resolveApprovalStatusTransition(fresh.status, input.action);
      if (!transition.ok) {
        throw new Error(transition.error);
      }
      if (fresh.approvalMode !== 'queue') {
        throw new Error('PIN override approvals are immutable and cannot be modified.');
      }
      if (!isSelfApproval(fresh.makerUserId, actor.userId)) {
        throw new Error('Only the original maker can modify this request.');
      }

      // Optimistic revision lock against concurrent edits in another tab/device
      const expectedRev = request.revision ?? 0;
      const liveRev = fresh.revision ?? 0;
      if (liveRev !== expectedRev) {
        throw new Error(
          `This request was already updated to Rev #${liveRev} in another session. Please refresh before saving.`,
        );
      }

      const nextStatus = transition.nextStatus as 'PENDING' | 'MODIFIED';
      const nextRevision = liveRev + 1;
      const nextExpiresAtMs =
        input.action === 'RESUBMIT'
          ? Math.max(fresh.expiresAtMs, nowMs + policy.requestTtlHours * 3600 * 1000)
          : fresh.expiresAtMs;
      const nextHistoryJson = appendRevisionHistory(fresh.revisionHistoryJson, {
        revision: nextRevision,
        action: input.action,
        fromStatus: fresh.status as 'PENDING' | 'MODIFIED',
        toStatus: nextStatus,
        modifiedAtMs: nowMs,
        modifiedBy: actor.name.slice(0, 120),
        modificationNote: cleanModNote,
        previousSummary: fresh.summary,
        nextSummary: cleanSummary,
        previousReason: fresh.reason,
        nextReason: cleanReason,
      });

      tx.update(reqRef, {
        status: nextStatus,
        summary: cleanSummary,
        reason: cleanReason,
        payloadJson: input.payloadJson,
        expiresAtMs: nextExpiresAtMs,
        revision: nextRevision,
        lastModifiedAtMs: nowMs,
        lastModifiedBy: actor.name.slice(0, 120),
        modificationNote: cleanModNote,
        revisionHistoryJson: nextHistoryJson,
        updatedAt: serverTimestamp(),
      });

      tx.set(
        auditRef,
        makeAudit(
          store.id,
          input.action === 'RESUBMIT' ? 'APPROVAL_RESUBMIT' : 'APPROVAL_MODIFY',
          'approval',
          `[${fresh.actionType}] Rev #${nextRevision} (${fresh.status} -> ${nextStatus}) by ${actor.name}: ${cleanModNote.slice(0, 120)}`,
          fresh.entityRef || request.id.slice(0, 12),
          actor.email,
        ),
      );

      return {
        status: nextStatus,
        revision: nextRevision,
        lastModifiedAtMs: nowMs,
        expiresAtMs: nextExpiresAtMs,
        revisionHistoryJson: nextHistoryJson,
      };
    });
  } catch (error) {
    handleFirestoreError(
      error,
      OperationType.UPDATE,
      `stores/${store.id}/approvalRequests/${request.id}`,
    );
  }
}

export async function rejectApprovalRequest(params: {
  store: StoreSettings;
  request: ApprovalRequest;
  checker: ApprovalActor;
  checkerNote: string;
}): Promise<void> {
  const { store, request, checker, checkerNote } = params;
  if (!canActAsCheckerRole(checker.role)) {
    throw new Error('Only Manager, Admin, or Owner roles can reject requests.');
  }
  if (isSelfApproval(request.makerUserId, checker.userId)) {
    throw new Error('Separation of Duties violation: Maker cannot decide their own request.');
  }
  const cleanNote = checkerNote.trim().slice(0, 400);
  if (cleanNote.length < 3) {
    throw new Error('Please provide a brief rejection reason.');
  }

  const reqRef = doc(subCol(store.id, 'approvalRequests'), request.id);
  const nowMs = Date.now();
  const batch = writeBatch(db);
  const updateData: Record<string, unknown> = {
    status: 'REJECTED',
    checkerUserId: checker.userId,
    checkerName: checker.name.slice(0, 120),
    checkerRole: checker.role,
    checkerNote: cleanNote,
    decidedAtMs: nowMs,
    updatedAt: serverTimestamp(),
  };
  if (checker.email?.trim()) updateData.checkerEmail = checker.email.trim().slice(0, 120);

  batch.update(reqRef, updateData);
  batch.set(
    doc(subCol(store.id, 'auditLogs')),
    makeAudit(
      store.id,
      'APPROVAL_REJECT',
      'approval',
      `[${request.actionType}] Rejected by ${checker.name} (${checker.role}) · Note: ${cleanNote.slice(0, 120)}`,
      request.entityRef || request.id.slice(0, 12),
      checker.email,
    ),
  );
  try {
    await commitOfflineSafe(batch.commit(), `Reject approval: ${request.actionType}`);
  } catch (error) {
    handleFirestoreError(
      error,
      OperationType.UPDATE,
      `stores/${store.id}/approvalRequests/${request.id}`,
    );
  }
}

export async function cancelApprovalRequest(params: {
  store: StoreSettings;
  request: ApprovalRequest;
  actor: ApprovalActor;
  note?: string;
}): Promise<void> {
  const reqRef = doc(subCol(params.store.id, 'approvalRequests'), params.request.id);
  const safeActorName = (params.actor.name || 'User').trim().slice(0, 120) || 'User';
  const checkerNote = (params.note?.trim() || `Cancelled by ${safeActorName}`).slice(0, 400);
  const nowMs = Date.now();
  try {
    await commitOfflineSafe(
      updateDoc(reqRef, {
        status: 'CANCELLED',
        checkerNote,
        decidedAtMs: nowMs,
        updatedAt: serverTimestamp(),
      }),
      `Cancel approval: ${params.request.actionType}`,
    );
  } catch (error) {
    handleFirestoreError(
      error,
      OperationType.UPDATE,
      `stores/${params.store.id}/approvalRequests/${params.request.id}`,
    );
  }
  try {
    await commitOfflineSafe(
      setDoc(
        doc(subCol(params.store.id, 'auditLogs')),
        makeAudit(
          params.store.id,
          'APPROVAL_CANCEL',
          'approval',
          `[${params.request.actionType}] Cancelled by ${safeActorName}`,
          params.request.entityRef || params.request.id.slice(0, 12),
          params.actor.email,
        ),
      ),
      `Audit cancel approval: ${params.request.actionType}`,
    );
  } catch (auditErr) {
    console.warn('Approval cancelled, audit log write failed:', auditErr);
  }
}

export async function expireApprovalRequest(storeId: string, request: ApprovalRequest): Promise<void> {
  const reqRef = doc(subCol(storeId, 'approvalRequests'), request.id);
  await commitOfflineSafe(
    updateDoc(reqRef, {
      status: 'EXPIRED',
      decidedAtMs: Date.now(),
      updatedAt: serverTimestamp(),
    }),
    `Expire approval: ${request.actionType}`,
  );
}

export async function saveApprovalPolicy(storeId: string, policy: ApprovalPolicy): Promise<void> {
  const path = `stores/${storeId}`;
  try {
    await commitOfflineSafe(
      updateDoc(doc(db, 'stores', storeId), {
        approvalPolicy: policy,
        updatedAt: serverTimestamp(),
      }),
      'Update Maker-Checker approval policy',
    );
    await commitOfflineSafe(
      setDoc(
        doc(subCol(storeId, 'auditLogs')),
        makeAudit(
          storeId,
          'UPDATE',
          'approval_policy',
          `Updated Maker-Checker thresholds (discount>${policy.discountAutoApprovePct}%, qty>${policy.stockAdjustQtyThreshold}, val>${policy.stockAdjustValueThreshold})`,
        ),
      ),
      'Audit: update approval policy',
    );
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}
