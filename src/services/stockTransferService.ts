import {
  collection,
  doc,
  getDocs,
  query,
  runTransaction,
  serverTimestamp,
  where,
  writeBatch,
  type Transaction,
} from 'firebase/firestore';
import {
  OperationType,
  commitOfflineSafe,
  db,
  handleFirestoreError,
} from '../lib/firebase';
import {
  canActAsCheckerRole,
  generateApprovalIdempotencyKey,
  isSelfApproval,
  type StockTransferPayloadSnapshot,
} from '../lib/approvalPolicy';
import {
  generateTransferIdempotencyKey,
  generateTransferNumber,
  parseLotAllocations,
  planTransferLotAllocations,
  reconcileTransferReceipt,
  splitAllocationsForReceipt,
  validateTransferDraft,
  type TransferDraftLineInput,
} from '../lib/stockTransfer';
import { assertTenantScope, toSafeDocId } from '../lib/resilience';
import type {
  ApprovalActor,
  ApprovalRequest,
  FifoLot,
  Product,
  StockMethod,
  StockTransfer,
  StockTransferItem,
  TransferReceiveLine,
  Warehouse,
} from '../types/erp';

function subCol(storeId: string, name: string) {
  return collection(db, 'stores', storeId, name);
}

function makeAuditDoc(
  storeId: string,
  action: string,
  summary: string,
  entityRef: string,
  actorEmail?: string,
) {
  const payload: Record<string, unknown> = {
    ownerId: storeId,
    action: action.slice(0, 64),
    entity: 'stock_transfer',
    entityRef: entityRef.slice(0, 80),
    summary: summary.slice(0, 300),
    createdAt: serverTimestamp(),
  };
  if (actorEmail?.trim()) payload.actorEmail = actorEmail.trim().slice(0, 120);
  return payload;
}

export async function fetchTransferItems(
  storeId: string,
  transferId: string,
): Promise<StockTransferItem[]> {
  assertTenantScope(storeId);
  const q = query(
    subCol(storeId, 'stockTransferItems'),
    where('ownerId', '==', storeId),
    where('transferId', '==', transferId),
  );
  const snap = await getDocs(q);
  return snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<StockTransferItem, 'id'>) }));
}

export async function createStockTransferDraft(params: {
  storeId: string;
  sourceWarehouseId: string;
  destinationWarehouseId: string;
  warehouses: Warehouse[];
  products: Product[];
  fifoLots: FifoLot[];
  lines: TransferDraftLineInput[];
  stockMethod?: StockMethod;
  note?: string;
  actor: ApprovalActor;
}): Promise<string> {
  assertTenantScope(params.storeId);
  const validation = validateTransferDraft({
    sourceWarehouseId: params.sourceWarehouseId,
    destinationWarehouseId: params.destinationWarehouseId,
    warehouses: params.warehouses,
    lines: params.lines,
  });
  if (!validation.ok) {
    throw new Error(validation.errors[0]);
  }

  const srcWh = params.warehouses.find((w) => w.id === params.sourceWarehouseId)!;
  const dstWh = params.warehouses.find((w) => w.id === params.destinationWarehouseId)!;
  const prodById = new Map(params.products.map((p) => [p.id, p]));
  const lotById = new Map(params.fifoLots.map((l) => [l.id, l]));

  const nowMs = Date.now();
  const transferRef = doc(subCol(params.storeId, 'stockTransfers'));
  const transferNo = generateTransferNumber(nowMs);
  const idempotencyKey = generateTransferIdempotencyKey(transferRef.id);

  let totalRequestedQty = 0;
  let totalValueSnapshot = 0;
  const itemDocs: { ref: ReturnType<typeof doc>; payload: Record<string, unknown> }[] = [];

  for (let i = 0; i < params.lines.length; i += 1) {
    const line = params.lines[i];
    const prod = prodById.get(line.productId);
    if (!prod) throw new Error(`Line ${i + 1}: Product not found.`);

    const qty = Math.floor(line.requestedQty);
    const plan = planTransferLotAllocations({
      sourceLots: params.fifoLots,
      sourceWarehouseId: srcWh.id,
      productId: prod.id,
      requestedQty: qty,
      preferredLotId: line.sourceLotId || undefined,
      stockMethod: params.stockMethod ?? 'FIFO',
    });

    const preferredLot = line.sourceLotId ? lotById.get(line.sourceLotId) : undefined;
    const estCost = plan.ok
      ? plan.weightedUnitCost
      : preferredLot?.unitCost ?? Math.max(0, prod.lastCost || 0);
    const lineValue = Math.round(qty * estCost * 100) / 100;
    const firstSlice = plan.allocations[0];

    totalRequestedQty += qty;
    totalValueSnapshot += lineValue;

    const itemRef = doc(subCol(params.storeId, 'stockTransferItems'), `${transferRef.id}_L${i + 1}`);
    const itemPayload: Record<string, unknown> = {
      ownerId: params.storeId,
      transferId: transferRef.id,
      productId: prod.id,
      sku: (prod.sku || '').slice(0, 64),
      productName: prod.name.slice(0, 160),
      unit: (prod.unit || 'pcs').slice(0, 32),
      requestedQty: qty,
      dispatchedQty: 0,
      receivedQty: 0,
      damagedQty: 0,
      shortageQty: 0,
      unitCostSnapshot: estCost,
      lineValueSnapshot: lineValue,
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };
    if (line.sourceLotId?.trim()) itemPayload.sourceLotId = line.sourceLotId.trim().slice(0, 128);
    if (preferredLot?.batchNo || firstSlice?.batchNo) {
      itemPayload.batchNo = (preferredLot?.batchNo || firstSlice?.batchNo || '').slice(0, 64);
    }
    if (preferredLot?.mfgDate || firstSlice?.mfgDate) {
      itemPayload.mfgDate = (preferredLot?.mfgDate || firstSlice?.mfgDate || '').slice(0, 16);
    }
    if (preferredLot?.expiryDate || firstSlice?.expiryDate) {
      itemPayload.expiryDate = (preferredLot?.expiryDate || firstSlice?.expiryDate || '').slice(0, 16);
    }
    itemDocs.push({ ref: itemRef, payload: itemPayload });
  }

  const headerPayload: Record<string, unknown> = {
    ownerId: params.storeId,
    transferNo,
    sourceWarehouseId: srcWh.id,
    sourceWarehouseName: srcWh.name.slice(0, 120),
    destinationWarehouseId: dstWh.id,
    destinationWarehouseName: dstWh.name.slice(0, 120),
    status: 'draft',
    itemCount: itemDocs.length,
    totalRequestedQty,
    totalDispatchedQty: 0,
    totalReceivedQty: 0,
    totalDamagedQty: 0,
    totalValueSnapshot: Math.round(totalValueSnapshot * 100) / 100,
    makerUserId: params.actor.userId.slice(0, 160),
    makerName: params.actor.name.slice(0, 120),
    makerRole: params.actor.role,
    version: 1,
    idempotencyKey,
    syncState: 'synced',
    lastSyncedAtMs: nowMs,
    createdAtMs: nowMs,
    updatedAtMs: nowMs,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };
  if (params.actor.email?.trim()) headerPayload.makerEmail = params.actor.email.trim().slice(0, 120);
  if (params.note?.trim()) headerPayload.note = params.note.trim().slice(0, 400);

  const batch = writeBatch(db);
  batch.set(transferRef, headerPayload);
  for (const item of itemDocs) {
    batch.set(item.ref, item.payload);
  }
  batch.set(
    doc(subCol(params.storeId, 'auditLogs')),
    makeAuditDoc(
      params.storeId,
      'TRANSFER_DRAFT_CREATE',
      `Draft transfer ${transferNo}: ${srcWh.name} → ${dstWh.name} (${totalRequestedQty} units, no stock moved yet)`,
      transferNo,
      params.actor.email,
    ),
  );

  try {
    await commitOfflineSafe(batch.commit(), `Create stock transfer draft ${transferNo}`);
    return transferRef.id;
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, `stores/${params.storeId}/stockTransfers`);
    throw error;
  }
}

export async function submitStockTransferForApproval(params: {
  storeId: string;
  transfer: StockTransfer;
  items: StockTransferItem[];
  actor: ApprovalActor;
  reason?: string;
}): Promise<string> {
  assertTenantScope(params.storeId);
  if (params.transfer.status !== 'draft') {
    throw new Error(`Only draft transfers can be submitted for approval (current: ${params.transfer.status}).`);
  }
  if (!params.items.length) {
    throw new Error('Cannot submit an empty transfer.');
  }

  const nowMs = Date.now();
  const reasonText =
    params.reason?.trim() ||
    params.transfer.note?.trim() ||
    `Stock transfer ${params.transfer.transferNo} from ${params.transfer.sourceWarehouseName} to ${params.transfer.destinationWarehouseName}`;

  const transferRef = doc(db, 'stores', params.storeId, 'stockTransfers', params.transfer.id);
  const approvalId = toSafeDocId(`trf_${params.transfer.id}`, 'apr');
  const approvalRef = doc(db, 'stores', params.storeId, 'approvalRequests', approvalId);

  const snapshot: StockTransferPayloadSnapshot = {
    kind: 'STOCK_TRANSFER',
    transferId: params.transfer.id,
    transferNo: params.transfer.transferNo,
    sourceWarehouseId: params.transfer.sourceWarehouseId,
    sourceWarehouseName: params.transfer.sourceWarehouseName,
    destinationWarehouseId: params.transfer.destinationWarehouseId,
    destinationWarehouseName: params.transfer.destinationWarehouseName,
    expectedVersion: params.transfer.version,
    itemCount: params.items.length,
    totalQty: params.transfer.totalRequestedQty,
    totalValue: params.transfer.totalValueSnapshot,
    ...(params.transfer.note ? { note: params.transfer.note } : {}),
    items: params.items.map((it) => ({
      itemId: it.id,
      productId: it.productId,
      sku: it.sku,
      productName: it.productName,
      qty: it.requestedQty,
      unit: it.unit,
      ...(it.batchNo ? { batchNo: it.batchNo } : {}),
      ...(it.expiryDate ? { expiryDate: it.expiryDate } : {}),
      unitCostSnapshot: it.unitCostSnapshot,
    })),
    original: {
      status: 'pending_approval',
      sourceWarehouseName: params.transfer.sourceWarehouseName,
    },
    requested: {
      status: 'in_transit',
      destinationWarehouseName: params.transfer.destinationWarehouseName,
      totalQty: params.transfer.totalRequestedQty,
      totalValue: params.transfer.totalValueSnapshot,
    },
  };

  try {
    await runTransaction(db, async (tx) => {
      const freshSnap = await tx.get(transferRef);
      if (!freshSnap.exists()) throw new Error('Stock transfer no longer exists.');
      const fresh = freshSnap.data() as StockTransfer;
      if (fresh.status !== 'draft') {
        throw new Error(`Transfer is already ${fresh.status}.`);
      }
      if (fresh.version !== params.transfer.version) {
        throw new Error('Stale state: Transfer was modified by another user. Please refresh.');
      }

      const approvalPayload: Record<string, unknown> = {
        ownerId: params.storeId,
        tenantId: params.storeId,
        branchId: fresh.sourceWarehouseId,
        actionType: 'STOCK_TRANSFER',
        entityType: 'stock_transfer',
        entityId: params.transfer.id,
        entityRef: fresh.transferNo.slice(0, 80),
        summary: `Transfer ${fresh.totalRequestedQty} unit(s): ${fresh.sourceWarehouseName} → ${fresh.destinationWarehouseName}`.slice(0, 300),
        payloadJson: JSON.stringify(snapshot),
        reason: (reasonText.length >= 5 ? reasonText : `${reasonText} request`).slice(0, 400),
        status: 'PENDING',
        approvalMode: 'queue',
        makerUserId: params.actor.userId.slice(0, 160),
        makerName: params.actor.name.slice(0, 120),
        makerRole: params.actor.role,
        idempotencyKey: generateApprovalIdempotencyKey('STOCK_TRANSFER', params.transfer.id),
        createdAtMs: nowMs,
        expiresAtMs: nowMs + 72 * 3600 * 1000,
        revision: 0,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      };
      if (params.actor.email?.trim()) {
        approvalPayload.makerEmail = params.actor.email.trim().slice(0, 120);
      }

      tx.set(approvalRef, approvalPayload);
      tx.update(transferRef, {
        status: 'pending_approval',
        approvalRequestId: approvalId,
        version: fresh.version + 1,
        syncState: 'synced',
        lastSyncedAtMs: nowMs,
        updatedAtMs: nowMs,
        updatedAt: serverTimestamp(),
      });
      tx.set(
        doc(subCol(params.storeId, 'auditLogs')),
        makeAuditDoc(
          params.storeId,
          'TRANSFER_SUBMIT',
          `Submitted ${fresh.transferNo} for Maker-Checker approval (${fresh.sourceWarehouseName} → ${fresh.destinationWarehouseName})`,
          fresh.transferNo,
          params.actor.email,
        ),
      );
    });
    return approvalId;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (msg.includes('Stale state') || msg.includes('already ') || msg.includes('no longer exists')) {
      throw error;
    }
    handleFirestoreError(
      error,
      OperationType.UPDATE,
      `stores/${params.storeId}/stockTransfers/${params.transfer.id}`,
    );
    throw error;
  }
}

/**
 * Atomic dispatch helper invoked inside a Firestore transaction.
 * Used both by approvalService.ts when approving a STOCK_TRANSFER request
 * and by direct admin/manager dispatch on draft transfers.
 */
export async function dispatchStockTransferInTx(
  tx: Transaction,
  params: {
    storeId: string;
    transferId: string;
    expectedVersion?: number;
    checker: ApprovalActor;
    stockMethod: StockMethod;
    adminOverride?: boolean;
    overrideReason?: string;
    nowMs?: number;
    note?: string;
    /** Pre-fetched source warehouse lots (Firestore tx does not support queries). */
    candidateLots: FifoLot[];
    /** Pre-fetched transfer items (read via tx.get inside transaction for consistency). */
    itemIds: string[];
  },
): Promise<{ transferNo: string; totalDispatchedQty: number; totalValue: number }> {
  const nowMs = params.nowMs ?? Date.now();
  const transferRef = doc(db, 'stores', params.storeId, 'stockTransfers', params.transferId);

  // --- READ PHASE (strictly before any writes) ---
  const transferSnap = await tx.get(transferRef);
  if (!transferSnap.exists()) {
    throw new Error('Stock transfer no longer exists.');
  }
  const transfer = { id: transferSnap.id, ...(transferSnap.data() as Omit<StockTransfer, 'id'>) };

  if (transfer.status !== 'draft' && transfer.status !== 'pending_approval') {
    throw new Error(`Cannot dispatch transfer in status '${transfer.status}'.`);
  }
  if (typeof params.expectedVersion === 'number' && transfer.version !== params.expectedVersion) {
    throw new Error(
      `Stale state: Transfer version mismatch (expected v${params.expectedVersion}, found v${transfer.version}).`,
    );
  }

  // Separation of Duties enforcement
  if (isSelfApproval(transfer.makerUserId, params.checker.userId)) {
    const cleanOverride = (params.overrideReason ?? '').trim();
    if (!params.adminOverride || cleanOverride.length < 5) {
      throw new Error(
        'Separation of Duties: Transfer maker cannot self-approve/dispatch without an audited admin override reason.',
      );
    }
    if (!canActAsCheckerRole(params.checker.role)) {
      throw new Error('Only Owner/Admin/Manager can override a stock transfer.');
    }
  }

  const itemSnaps = await Promise.all(
    params.itemIds.map((id) => tx.get(doc(db, 'stores', params.storeId, 'stockTransferItems', id))),
  );
  const items: StockTransferItem[] = itemSnaps
    .filter((s) => s.exists())
    .map((s) => ({ id: s.id, ...(s.data() as Omit<StockTransferItem, 'id'>) }));
  if (!items.length) {
    throw new Error('Transfer has no line items to dispatch.');
  }

  // Read fresh versions of all candidate source lots so concurrent sales cannot double-consume stock
  const relevantLotIds = new Set<string>();
  for (const it of items) {
    for (const lot of params.candidateLots) {
      if (lot.warehouseId === transfer.sourceWarehouseId && lot.productId === it.productId && lot.qtyRemaining > 0) {
        relevantLotIds.add(lot.id);
      }
    }
    if (it.sourceLotId) relevantLotIds.add(it.sourceLotId);
  }
  const freshLotSnaps = await Promise.all(
    Array.from(relevantLotIds).map((lid) =>
      tx.get(doc(db, 'stores', params.storeId, 'fifoLots', lid)),
    ),
  );
  const liveLots: FifoLot[] = freshLotSnaps
    .filter((s) => s.exists())
    .map((s) => ({ id: s.id, ...(s.data() as Omit<FifoLot, 'id'>) }));

  // Plan allocations against live transactional lots (track in-memory remaining across duplicate product lines)
  const lotRemainingMap = new Map(liveLots.map((l) => [l.id, l.qtyRemaining]));
  const workingLots = liveLots.map((l) => ({ ...l }));

  interface PlannedLine {
    item: StockTransferItem;
    allocations: ReturnType<typeof planTransferLotAllocations>['allocations'];
    totalQty: number;
    totalValue: number;
    weightedUnitCost: number;
  }
  const plannedLines: PlannedLine[] = [];
  let totalDispatchedQty = 0;
  let totalValue = 0;

  for (const item of items) {
    const plan = planTransferLotAllocations({
      sourceLots: workingLots,
      sourceWarehouseId: transfer.sourceWarehouseId,
      productId: item.productId,
      requestedQty: item.requestedQty,
      preferredLotId: item.sourceLotId || undefined,
      stockMethod: params.stockMethod,
    });
    if (!plan.ok) {
      throw new Error(`${item.productName}: ${plan.error}`);
    }
    for (const slice of plan.allocations) {
      const target = workingLots.find((w) => w.id === slice.lotId);
      if (target) target.qtyRemaining = Math.max(0, target.qtyRemaining - slice.qty);
      lotRemainingMap.set(slice.lotId, Math.max(0, (lotRemainingMap.get(slice.lotId) ?? 0) - slice.qty));
    }
    plannedLines.push({
      item,
      allocations: plan.allocations,
      totalQty: plan.totalQty,
      totalValue: plan.totalValue,
      weightedUnitCost: plan.weightedUnitCost,
    });
    totalDispatchedQty += plan.totalQty;
    totalValue += plan.totalValue;
  }

  // --- WRITE PHASE ---
  // 1. Update deducted source FIFO lots
  for (const lot of liveLots) {
    const nextQty = lotRemainingMap.get(lot.id) ?? lot.qtyRemaining;
    if (nextQty === lot.qtyRemaining) continue;
    tx.update(doc(db, 'stores', params.storeId, 'fifoLots', lot.id), {
      qtyRemaining: nextQty,
      version: (lot.version ?? 0) + 1,
      updatedAt: serverTimestamp(),
    });
  }

  // 2. Write immutable TRANSFER_OUT ledger movements & snapshot allocations on items
  for (let i = 0; i < plannedLines.length; i += 1) {
    const pl = plannedLines[i];
    const firstSlice = pl.allocations[0];
    const itemRef = doc(db, 'stores', params.storeId, 'stockTransferItems', pl.item.id);

    const itemUpdate: Record<string, unknown> = {
      dispatchedQty: pl.totalQty,
      unitCostSnapshot: pl.weightedUnitCost,
      lineValueSnapshot: pl.totalValue,
      lotAllocationsJson: JSON.stringify(pl.allocations),
      updatedAtMs: nowMs,
      updatedAt: serverTimestamp(),
    };
    if (firstSlice?.batchNo) itemUpdate.batchNo = firstSlice.batchNo.slice(0, 64);
    if (firstSlice?.mfgDate) itemUpdate.mfgDate = firstSlice.mfgDate.slice(0, 16);
    if (firstSlice?.expiryDate) itemUpdate.expiryDate = firstSlice.expiryDate.slice(0, 16);
    tx.update(itemRef, itemUpdate);

    const movId = toSafeDocId(`xfer_out_${transfer.id}_${i}`, 'mov');
    const movPayload: Record<string, unknown> = {
      ownerId: params.storeId,
      productId: pl.item.productId,
      productName: pl.item.productName.slice(0, 140),
      warehouseId: transfer.sourceWarehouseId,
      type: 'transfer_out',
      qtyChange: -pl.totalQty,
      unitCost: pl.weightedUnitCost,
      refNo: transfer.transferNo.slice(0, 80),
      note: `Transfer out to ${transfer.destinationWarehouseName}`.slice(0, 200),
      idempotencyKey: `xfer_out_${transfer.id}_${pl.item.id}`.slice(0, 128),
      createdAt: serverTimestamp(),
    };
    if (params.checker.email?.trim()) movPayload.actorEmail = params.checker.email.trim().slice(0, 120);
    if (params.checker.name?.trim()) movPayload.actorName = params.checker.name.trim().slice(0, 120);
    tx.set(doc(db, 'stores', params.storeId, 'inventoryMovements', movId), movPayload);
  }

  // 3. Transition transfer header to in_transit (global product.stock stays unchanged!)
  const headerUpdate: Record<string, unknown> = {
    status: 'in_transit',
    totalDispatchedQty,
    totalValueSnapshot: Math.round(totalValue * 100) / 100,
    checkerUserId: params.checker.userId.slice(0, 160),
    checkerName: params.checker.name.slice(0, 120),
    checkerRole: params.checker.role,
    dispatchedAtMs: nowMs,
    version: transfer.version + 1,
    syncState: 'synced',
    lastSyncedAtMs: nowMs,
    updatedAtMs: nowMs,
    updatedAt: serverTimestamp(),
  };
  if (params.checker.email?.trim()) {
    headerUpdate.checkerEmail = params.checker.email.trim().slice(0, 120);
    headerUpdate.dispatchedByEmail = params.checker.email.trim().slice(0, 120);
  }
  if (params.adminOverride) {
    headerUpdate.adminOverride = true;
    headerUpdate.overrideReason = (params.overrideReason ?? '').trim().slice(0, 300);
  }
  tx.update(transferRef, headerUpdate);

  tx.set(
    doc(subCol(params.storeId, 'auditLogs')),
    makeAuditDoc(
      params.storeId,
      params.adminOverride ? 'TRANSFER_OVERRIDE_DISPATCH' : 'TRANSFER_DISPATCH',
      `Dispatched ${transfer.transferNo} (${totalDispatchedQty} units) from ${transfer.sourceWarehouseName} → ${transfer.destinationWarehouseName}${params.note ? ` · ${params.note}` : ''}`,
      transfer.transferNo,
      params.checker.email,
    ),
  );

  return { transferNo: transfer.transferNo, totalDispatchedQty, totalValue };
}

export async function dispatchStockTransfer(params: {
  storeId: string;
  transfer: StockTransfer;
  items: StockTransferItem[];
  fifoLots: FifoLot[];
  stockMethod: StockMethod;
  checker: ApprovalActor;
  adminOverride?: boolean;
  overrideReason?: string;
}): Promise<void> {
  assertTenantScope(params.storeId);
  try {
    await runTransaction(db, async (tx) => {
      await dispatchStockTransferInTx(tx, {
        storeId: params.storeId,
        transferId: params.transfer.id,
        expectedVersion: params.transfer.version,
        checker: params.checker,
        stockMethod: params.stockMethod,
        adminOverride: params.adminOverride,
        overrideReason: params.overrideReason,
        candidateLots: params.fifoLots,
        itemIds: params.items.map((i) => i.id),
      });
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (
      msg.includes('Separation of Duties') ||
      msg.includes('Stale state') ||
      msg.includes('Insufficient stock') ||
      msg.includes('Selected batch') ||
      msg.includes('Cannot dispatch') ||
      msg.includes('no longer exists')
    ) {
      throw error;
    }
    handleFirestoreError(
      error,
      OperationType.UPDATE,
      `stores/${params.storeId}/stockTransfers/${params.transfer.id}`,
    );
    throw error;
  }
}

export async function receiveStockTransfer(params: {
  storeId: string;
  transfer: StockTransfer;
  items: StockTransferItem[];
  receiveLines: TransferReceiveLine[];
  actor: ApprovalActor;
}): Promise<{ finalStatus: 'received' | 'partially_received'; totalReceivedQty: number; totalLostQty: number }> {
  assertTenantScope(params.storeId);
  const recon = reconcileTransferReceipt(params.items, params.receiveLines);
  if (!recon.ok) {
    throw new Error(recon.errors[0]);
  }

  const nowMs = Date.now();
  const transferRef = doc(db, 'stores', params.storeId, 'stockTransfers', params.transfer.id);

  try {
    await runTransaction(db, async (tx) => {
      // --- READ PHASE ---
      const freshSnap = await tx.get(transferRef);
      if (!freshSnap.exists()) throw new Error('Stock transfer no longer exists.');
      const fresh = { id: freshSnap.id, ...(freshSnap.data() as Omit<StockTransfer, 'id'>) };
      if (fresh.status !== 'in_transit') {
        throw new Error(`Only in-transit transfers can be received (current: ${fresh.status}).`);
      }
      if (fresh.version !== params.transfer.version) {
        throw new Error('Stale state: Transfer was updated by another user. Please refresh.');
      }

      const uniqueProdIds = Array.from(new Set(recon.lines.map((l) => l.item.productId)));
      const prodSnaps = await Promise.all(
        uniqueProdIds.map((pid) => tx.get(doc(db, 'stores', params.storeId, 'products', pid))),
      );
      const prodStockMap = new Map<string, { stock: number; version: number }>();
      prodSnaps.forEach((s) => {
        if (s.exists()) {
          const d = s.data() as Product;
          prodStockMap.set(s.id, { stock: Number(d.stock) || 0, version: Number(d.version) || 0 });
        }
      });

      // --- WRITE PHASE ---
      const prodLossAccum = new Map<string, number>();
      const discrepancyNotes: string[] = [];

      for (let i = 0; i < recon.lines.length; i += 1) {
        const line = recon.lines[i];
        const parsedAllocs = parseLotAllocations(line.item.lotAllocationsJson);
        const fallbackAllocs =
          parsedAllocs.length > 0
            ? parsedAllocs
            : [
                {
                  lotId: line.item.sourceLotId || 'legacy',
                  batchNo: line.item.batchNo,
                  mfgDate: line.item.mfgDate,
                  expiryDate: line.item.expiryDate,
                  unitCost: line.item.unitCostSnapshot,
                  qty: line.item.dispatchedQty,
                  receivedAtMs: fresh.dispatchedAtMs || nowMs,
                },
              ];
        const { receivedSlices, lostSlices } = splitAllocationsForReceipt(
          fallbackAllocs,
          line.receivedQty,
        );

        // Recreate destination FIFO lots preserving original unitCost, batchNo, mfgDate, expiryDate, receivedAtMs
        for (let sIdx = 0; sIdx < receivedSlices.length; sIdx += 1) {
          const slice = receivedSlices[sIdx];
          const destLotId = toSafeDocId(`xlot_${fresh.id}_${line.item.id}_${sIdx}`, 'lot');
          const lotPayload: Record<string, unknown> = {
            ownerId: params.storeId,
            productId: line.item.productId,
            warehouseId: fresh.destinationWarehouseId,
            sourceType: 'transfer',
            sourceRef: fresh.transferNo.slice(0, 80),
            unitCost: Math.max(0, slice.unitCost),
            qtyInitial: slice.qty,
            qtyRemaining: slice.qty,
            receivedAtMs: slice.receivedAtMs || nowMs,
            version: 1,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          };
          if (slice.batchNo) lotPayload.batchNo = slice.batchNo.slice(0, 64);
          if (slice.mfgDate) lotPayload.mfgDate = slice.mfgDate.slice(0, 16);
          if (slice.expiryDate) lotPayload.expiryDate = slice.expiryDate.slice(0, 16);
          tx.set(doc(db, 'stores', params.storeId, 'fifoLots', destLotId), lotPayload);
        }

        // Write TRANSFER_IN movement for received quantity
        if (line.receivedQty > 0) {
          const movInId = toSafeDocId(`xfer_in_${fresh.id}_${i}`, 'mov');
          const movInPayload: Record<string, unknown> = {
            ownerId: params.storeId,
            productId: line.item.productId,
            productName: line.item.productName.slice(0, 140),
            warehouseId: fresh.destinationWarehouseId,
            type: 'transfer_in',
            qtyChange: line.receivedQty,
            unitCost: line.item.unitCostSnapshot,
            refNo: fresh.transferNo.slice(0, 80),
            note: `Transfer in from ${fresh.sourceWarehouseName}`.slice(0, 200),
            idempotencyKey: `xfer_in_${fresh.id}_${line.item.id}`.slice(0, 128),
            createdAt: serverTimestamp(),
          };
          if (params.actor.email?.trim()) movInPayload.actorEmail = params.actor.email.trim().slice(0, 120);
          if (params.actor.name?.trim()) movInPayload.actorName = params.actor.name.trim().slice(0, 120);
          tx.set(doc(db, 'stores', params.storeId, 'inventoryMovements', movInId), movInPayload);
        }

        // Write adjustment_out movement ONLY for damaged/shortage discrepancy quantity
        const lostQty = line.damagedQty + line.shortageQty;
        if (lostQty > 0) {
          const lostCost =
            lostSlices.length > 0
              ? lostSlices.reduce((acc, s) => acc + s.qty * s.unitCost, 0) / lostQty
              : line.item.unitCostSnapshot;
          const movLossId = toSafeDocId(`xfer_loss_${fresh.id}_${i}`, 'mov');
          const movLossPayload: Record<string, unknown> = {
            ownerId: params.storeId,
            productId: line.item.productId,
            productName: line.item.productName.slice(0, 140),
            warehouseId: fresh.destinationWarehouseId,
            type: 'adjustment_out',
            qtyChange: -lostQty,
            unitCost: Math.max(0, Math.round(lostCost * 100) / 100),
            refNo: fresh.transferNo.slice(0, 80),
            note: `Transfer loss (dmg:${line.damagedQty}, short:${line.shortageQty}): ${line.discrepancyNote}`.slice(0, 200),
            idempotencyKey: `xfer_loss_${fresh.id}_${line.item.id}`.slice(0, 128),
            createdAt: serverTimestamp(),
          };
          if (params.actor.email?.trim()) movLossPayload.actorEmail = params.actor.email.trim().slice(0, 120);
          if (params.actor.name?.trim()) movLossPayload.actorName = params.actor.name.trim().slice(0, 120);
          tx.set(doc(db, 'stores', params.storeId, 'inventoryMovements', movLossId), movLossPayload);

          prodLossAccum.set(line.item.productId, (prodLossAccum.get(line.item.productId) ?? 0) + lostQty);
          discrepancyNotes.push(
            `${line.item.sku || line.item.productName}: dmg ${line.damagedQty}, short ${line.shortageQty} (${line.discrepancyNote})`,
          );
        }

        // Update item line reconciliation fields
        const itemUpdate: Record<string, unknown> = {
          receivedQty: line.receivedQty,
          damagedQty: line.damagedQty,
          shortageQty: line.shortageQty,
          updatedAtMs: nowMs,
          updatedAt: serverTimestamp(),
        };
        if (line.discrepancyNote) {
          itemUpdate.discrepancyNote = line.discrepancyNote.slice(0, 400);
        }
        tx.update(doc(db, 'stores', params.storeId, 'stockTransferItems', line.item.id), itemUpdate);
      }

      // Reduce global product.stock ONLY by exact damaged/shortage loss (full transfer = 0 net change!)
      for (const [pid, lostQty] of prodLossAccum.entries()) {
        if (lostQty <= 0) continue;
        const curr = prodStockMap.get(pid);
        if (!curr) continue;
        tx.update(doc(db, 'stores', params.storeId, 'products', pid), {
          stock: Math.max(0, curr.stock - lostQty),
          version: curr.version + 1,
          updatedAt: serverTimestamp(),
        });
      }

      const headerUpdate: Record<string, unknown> = {
        status: recon.finalStatus,
        totalReceivedQty: recon.totalReceivedQty,
        totalDamagedQty: recon.totalDamagedQty,
        receivedByName: params.actor.name.slice(0, 120),
        receivedAtMs: nowMs,
        version: fresh.version + 1,
        syncState: 'synced',
        lastSyncedAtMs: nowMs,
        updatedAtMs: nowMs,
        updatedAt: serverTimestamp(),
      };
      if (params.actor.email?.trim()) {
        headerUpdate.receivedByEmail = params.actor.email.trim().slice(0, 120);
      }
      if (discrepancyNotes.length > 0) {
        headerUpdate.discrepancySummary = discrepancyNotes.join('; ').slice(0, 600);
      }
      tx.update(transferRef, headerUpdate);

      tx.set(
        doc(subCol(params.storeId, 'auditLogs')),
        makeAuditDoc(
          params.storeId,
          recon.hasAnyDiscrepancy ? 'TRANSFER_RECEIVE_PARTIAL' : 'TRANSFER_RECEIVE',
          `Received ${fresh.transferNo} at ${fresh.destinationWarehouseName}: ${recon.totalReceivedQty} OK, ${recon.totalDamagedQty} damaged, ${recon.totalShortageQty} short`,
          fresh.transferNo,
          params.actor.email,
        ),
      );
    });

    return {
      finalStatus: recon.finalStatus,
      totalReceivedQty: recon.totalReceivedQty,
      totalLostQty: recon.totalDamagedQty + recon.totalShortageQty,
    };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (msg.includes('Stale state') || msg.includes('Only in-transit') || msg.includes('no longer exists')) {
      throw error;
    }
    handleFirestoreError(
      error,
      OperationType.UPDATE,
      `stores/${params.storeId}/stockTransfers/${params.transfer.id}`,
    );
    throw error;
  }
}

export async function cancelStockTransfer(params: {
  storeId: string;
  transfer: StockTransfer;
  actor: ApprovalActor;
  reason: string;
}): Promise<void> {
  assertTenantScope(params.storeId);
  const reasonClean = params.reason.trim();
  if (reasonClean.length < 3) {
    throw new Error('Please provide a cancellation reason (at least 3 characters).');
  }

  const nowMs = Date.now();
  const transferRef = doc(db, 'stores', params.storeId, 'stockTransfers', params.transfer.id);

  try {
    await runTransaction(db, async (tx) => {
      const freshSnap = await tx.get(transferRef);
      if (!freshSnap.exists()) throw new Error('Stock transfer no longer exists.');
      const fresh = freshSnap.data() as StockTransfer;
      if (fresh.status !== 'draft' && fresh.status !== 'pending_approval') {
        throw new Error(
          `Cannot cancel transfer in status '${fresh.status}'. In-transit transfers must be received with discrepancy notes.`,
        );
      }

      if (fresh.approvalRequestId) {
        const aprRef = doc(db, 'stores', params.storeId, 'approvalRequests', fresh.approvalRequestId);
        const aprSnap = await tx.get(aprRef);
        if (aprSnap.exists()) {
          const apr = aprSnap.data() as ApprovalRequest;
          if (apr.status === 'PENDING' || apr.status === 'MODIFIED') {
            tx.update(aprRef, {
              status: 'CANCELLED',
              checkerNote: `Transfer cancelled: ${reasonClean}`.slice(0, 400),
              decidedAtMs: nowMs,
              updatedAt: serverTimestamp(),
            });
          }
        }
      }

      const updatePayload: Record<string, unknown> = {
        status: 'cancelled',
        cancelReason: reasonClean.slice(0, 300),
        cancelledAtMs: nowMs,
        version: fresh.version + 1,
        syncState: 'synced',
        lastSyncedAtMs: nowMs,
        updatedAtMs: nowMs,
        updatedAt: serverTimestamp(),
      };
      if (params.actor.email?.trim()) {
        updatePayload.cancelledByEmail = params.actor.email.trim().slice(0, 120);
      }
      tx.update(transferRef, updatePayload);

      tx.set(
        doc(subCol(params.storeId, 'auditLogs')),
        makeAuditDoc(
          params.storeId,
          'TRANSFER_CANCEL',
          `Cancelled transfer ${fresh.transferNo}: ${reasonClean}`,
          fresh.transferNo,
          params.actor.email,
        ),
      );
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (msg.includes('Cannot cancel') || msg.includes('no longer exists')) {
      throw error;
    }
    handleFirestoreError(
      error,
      OperationType.UPDATE,
      `stores/${params.storeId}/stockTransfers/${params.transfer.id}`,
    );
    throw error;
  }
}
