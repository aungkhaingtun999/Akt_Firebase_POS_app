import {
  collection,
  doc,
  runTransaction,
  serverTimestamp,
} from 'firebase/firestore';
import {
  OperationType,
  auth,
  db,
  handleFirestoreError,
} from '../lib/firebase';
import { generateDocCode, todayIsoDate } from '../lib/format';
import {
  canActAsCheckerRole,
  generateApprovalIdempotencyKey,
  isSelfApproval,
} from '../lib/approvalPolicy';
import { assertTenantScope, toSafeDocId } from '../lib/resilience';
import { CHART_OF_ACCOUNTS, buildSupplierPaymentJournalEntry } from '../lib/accounting';
import type {
  ApprovalActor,
  CashDrawerTxType,
  CashFundingSource,
  Purchase,
  PurchasePaymentStatus,
  Shift,
  StoreSettings,
  Supplier,
  SupplierPayment,
  SupplierPaymentAllocation,
  SupplierPaymentMethod,
  SupplierPaymentPart,
} from '../types/erp';

export const SUPPLIER_PAYMENT_METHOD_LABELS: Record<SupplierPaymentMethod, string> = {
  cash: 'Cash',
  bank: 'Bank Transfer',
  kbzpay: 'KBZPay',
  wavepay: 'WavePay',
  ayapay: 'AYA Pay',
  cbpay: 'CB Pay',
  credit_note: 'Supplier Credit Note',
};

export const CASH_FUNDING_LABELS: Record<CashFundingSource, string> = {
  DRAWER: 'POS Cash Drawer (auto Pay Out)',
  SAFE: 'Back-Office Safe / Petty Cash',
  BANK: 'Bank / Mobile Wallet Account',
};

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
  const payload: Record<string, unknown> = {
    ownerId: storeId,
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

export function computeShiftExpectedCash(shift: {
  openingCash: number;
  cashSalesTotal: number;
  payInTotal?: number;
  payOutSupplierCash?: number;
  payOutExpensesCash?: number;
  payOutOtherCash?: number;
}): number {
  return Math.max(
    0,
    Math.round(
      (Number(shift.openingCash) || 0) +
        (Number(shift.cashSalesTotal) || 0) +
        (Number(shift.payInTotal) || 0) -
        (Number(shift.payOutSupplierCash) || 0) -
        (Number(shift.payOutExpensesCash) || 0) -
        (Number(shift.payOutOtherCash) || 0),
    ),
  );
}

export function addDaysToIsoDate(isoDate: string, days: number): string {
  const base = /^\d{4}-\d{2}-\d{2}$/.test(isoDate) ? new Date(`${isoDate}T00:00:00`) : new Date();
  base.setDate(base.getDate() + Math.max(0, Math.round(days)));
  return `${base.getFullYear()}-${String(base.getMonth() + 1).padStart(2, '0')}-${String(
    base.getDate(),
  ).padStart(2, '0')}`;
}

export function daysOverdue(dueDate?: string, today = todayIsoDate()): number {
  if (!dueDate || !/^\d{4}-\d{2}-\d{2}$/.test(dueDate)) return 0;
  const dueMs = new Date(`${dueDate}T00:00:00`).getTime();
  const todayMs = new Date(`${today}T00:00:00`).getTime();
  if (!Number.isFinite(dueMs) || !Number.isFinite(todayMs)) return 0;
  const diff = Math.floor((todayMs - dueMs) / 86400000);
  return diff > 0 ? diff : 0;
}

export function normalizePaymentParts(parts: SupplierPaymentPart[]): SupplierPaymentPart[] {
  return parts
    .map((p) => {
      const amount = Math.round(Math.max(0, Number(p.amount) || 0));
      const fundingSource: CashFundingSource =
        p.method === 'cash'
          ? p.fundingSource === 'SAFE'
            ? 'SAFE'
            : 'DRAWER'
          : p.method === 'credit_note'
            ? 'SAFE'
            : 'BANK';
      const ref = p.ref?.trim().slice(0, 80);
      return ref
        ? { method: p.method, amount, fundingSource, ref }
        : { method: p.method, amount, fundingSource };
    })
    .filter((p) => p.amount > 0);
}

export function normalizeAllocations(
  allocations: SupplierPaymentAllocation[],
): SupplierPaymentAllocation[] {
  return allocations
    .map((a) => ({
      purchaseId: a.purchaseId,
      poNumber: a.poNumber.slice(0, 48),
      amount: Math.round(Math.max(0, Number(a.amount) || 0)),
    }))
    .filter((a) => a.amount > 0);
}

export interface ExecuteSupplierPaymentTxInput {
  storeId: string;
  supplierId: string;
  paymentDate: string;
  parts: SupplierPaymentPart[];
  allocations: SupplierPaymentAllocation[];
  shiftId?: string;
  note?: string;
  actor: ApprovalActor;
  approvalRequestId?: string;
  idempotencyKey?: string;
  expectedBalance?: number;
  expectedCreditBalance?: number;
}

/**
 * Shared atomic transaction body for recording a supplier payment (used by direct payment,
 * inline PIN approval, and Maker-Checker queue approval execution).
 */
export async function executeSupplierPaymentInTx(
  tx: Parameters<Parameters<typeof runTransaction>[1]>[0],
  input: ExecuteSupplierPaymentTxInput,
): Promise<{ paymentId: string; paymentNo: string }> {
  const cleanParts = normalizePaymentParts(input.parts);
  if (cleanParts.length === 0) {
    throw new Error('Add at least one payment method with a positive amount.');
  }
  if (cleanParts.length > 6) {
    throw new Error('Maximum 6 tender lines are allowed per supplier payment.');
  }
  const cleanAllocs = normalizeAllocations(input.allocations);

  const totalAmount = cleanParts.reduce((acc, p) => acc + p.amount, 0);
  const cashFromDrawer = cleanParts
    .filter((p) => p.method === 'cash' && p.fundingSource === 'DRAWER')
    .reduce((acc, p) => acc + p.amount, 0);
  const creditNoteUsed = cleanParts
    .filter((p) => p.method === 'credit_note')
    .reduce((acc, p) => acc + p.amount, 0);
  const allocatedSum = cleanAllocs.reduce((acc, a) => acc + a.amount, 0);

  if (allocatedSum > totalAmount) {
    throw new Error(
      `Allocated invoice total (${allocatedSum.toLocaleString()}) exceeds payment total (${totalAmount.toLocaleString()}).`,
    );
  }

  // 1. Pre-read all docs BEFORE any writes (Firestore transaction requirement)
  const supplierRef = doc(subCol(input.storeId, 'suppliers'), input.supplierId);
  const supplierSnap = await tx.get(supplierRef);
  if (!supplierSnap.exists()) {
    throw new Error('Stale state: Supplier record no longer exists.');
  }
  const supplier = supplierSnap.data() as Supplier;
  const currentBalance = Math.max(0, Number(supplier.balance) || 0);
  const currentCredit = Math.max(0, Number(supplier.creditBalance) || 0);

  if (
    typeof input.expectedBalance === 'number' &&
    currentBalance !== input.expectedBalance
  ) {
    throw new Error(
      `Stale state: Supplier payable changed (${input.expectedBalance.toLocaleString()} → ${currentBalance.toLocaleString()}). Please resubmit.`,
    );
  }
  if (creditNoteUsed > currentCredit) {
    throw new Error(
      `Insufficient supplier credit balance (${currentCredit.toLocaleString()} available, ${creditNoteUsed.toLocaleString()} requested).`,
    );
  }
  if (creditNoteUsed > currentBalance) {
    throw new Error('Supplier credit note cannot exceed the open payable balance.');
  }

  // Read target POs
  const poEntries: {
    alloc: SupplierPaymentAllocation;
    ref: ReturnType<typeof doc>;
    data: Purchase;
  }[] = [];
  for (const alloc of cleanAllocs) {
    const pRef = doc(subCol(input.storeId, 'purchases'), alloc.purchaseId);
    const pSnap = await tx.get(pRef);
    if (!pSnap.exists()) {
      throw new Error(`Stale state: Purchase order ${alloc.poNumber} no longer exists.`);
    }
    const pData = pSnap.data() as Purchase;
    if (pData.status === 'cancelled') {
      throw new Error(`Stale state: Purchase order ${pData.poNumber} is cancelled.`);
    }
    const unpaid = Math.max(0, (Number(pData.total) || 0) - (Number(pData.paidAmount) || 0));
    if (alloc.amount > unpaid) {
      throw new Error(
        `Stale state: Allocation for ${pData.poNumber} (${alloc.amount.toLocaleString()}) exceeds remaining unpaid balance (${unpaid.toLocaleString()}).`,
      );
    }
    poEntries.push({ alloc, ref: pRef, data: pData });
  }

  // Read active shift if paying cash from POS register drawer
  let shiftRef: ReturnType<typeof doc> | null = null;
  let shiftData: Shift | null = null;
  if (cashFromDrawer > 0) {
    if (!input.shiftId) {
      throw new Error(
        'No open cash register shift found. Open a shift first or switch Cash Funding Source to Safe / Petty Cash.',
      );
    }
    shiftRef = doc(subCol(input.storeId, 'shifts'), input.shiftId);
    const sSnap = await tx.get(shiftRef);
    if (!sSnap.exists()) {
      throw new Error('Stale state: Selected cash register shift no longer exists.');
    }
    shiftData = sSnap.data() as Shift;
    if (shiftData.status !== 'open') {
      throw new Error(
        'Stale state: The cash register shift is already closed. Open a new shift or pay from Safe / Bank.',
      );
    }
  }

  // 2. Compute updated balances
  const overpayment = Math.max(0, totalAmount - currentBalance);
  const nextBalance = Math.max(0, currentBalance - totalAmount);
  const nextCreditBalance = Math.max(0, currentCredit - creditNoteUsed + overpayment);
  const nowMs = Date.now();
  const paymentNo = generateDocCode('SUPPAY');
  const paymentRef = doc(subCol(input.storeId, 'supplierPayments'));
  const idempotencyKey =
    input.idempotencyKey || generateApprovalIdempotencyKey('SUPPLIER_PAYMENT', input.supplierId);

  // 3. Apply writes atomically
  tx.update(supplierRef, {
    balance: nextBalance,
    creditBalance: nextCreditBalance,
    updatedAt: serverTimestamp(),
  });

  for (const { alloc, ref, data } of poEntries) {
    const nextPaid = Math.min(data.total, (Number(data.paidAmount) || 0) + alloc.amount);
    const nextStatus: PurchasePaymentStatus =
      nextPaid >= data.total ? 'paid' : nextPaid > 0 ? 'partial' : 'credit';
    tx.update(ref, {
      paidAmount: Math.round(nextPaid),
      paymentStatus: nextStatus,
      updatedAt: serverTimestamp(),
    });
  }

  if (shiftRef && shiftData && cashFromDrawer > 0) {
    const nextPayOutSupplier = Math.round(
      (Number(shiftData.payOutSupplierCash) || 0) + cashFromDrawer,
    );
    const nextExpected = computeShiftExpectedCash({
      openingCash: shiftData.openingCash,
      cashSalesTotal: shiftData.cashSalesTotal,
      payInTotal: shiftData.payInTotal,
      payOutSupplierCash: nextPayOutSupplier,
      payOutExpensesCash: shiftData.payOutExpensesCash,
      payOutOtherCash: shiftData.payOutOtherCash,
    });
    tx.update(shiftRef, {
      payOutSupplierCash: nextPayOutSupplier,
      expectedCash: nextExpected,
      updatedAt: serverTimestamp(),
    });
    tx.set(doc(subCol(input.storeId, 'cashDrawerTransactions')), {
      ownerId: input.storeId,
      shiftId: input.shiftId!,
      type: 'PAY_OUT_SUPPLIER',
      direction: 'out',
      amount: cashFromDrawer,
      refNo: paymentNo,
      supplierPaymentId: paymentRef.id,
      note: `Supplier payment: ${supplier.name.slice(0, 100)} (${paymentNo})`.slice(0, 240),
      actorEmail: (input.actor.email || auth.currentUser?.email || '').slice(0, 120),
      createdAtMs: nowMs,
      createdAt: serverTimestamp(),
    });
  }

  const paymentDoc: Record<string, unknown> = {
    ownerId: input.storeId,
    paymentNo,
    supplierId: input.supplierId,
    supplierName: supplier.name.slice(0, 120),
    paymentDate: /^\d{4}-\d{2}-\d{2}$/.test(input.paymentDate) ? input.paymentDate : todayIsoDate(),
    totalAmount,
    cashFromDrawer,
    creditNoteUsed,
    creditAdded: overpayment,
    parts: cleanParts,
    allocations: cleanAllocs,
    status: 'posted',
    idempotencyKey,
    createdAtMs: nowMs,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };
  if (input.shiftId && cashFromDrawer > 0) paymentDoc.shiftId = input.shiftId;
  if (input.approvalRequestId) paymentDoc.approvalRequestId = input.approvalRequestId;
  if (input.note?.trim()) paymentDoc.note = input.note.trim().slice(0, 240);
  if (input.actor.email?.trim()) paymentDoc.createdByEmail = input.actor.email.trim().slice(0, 120);
  if (input.actor.name?.trim()) paymentDoc.createdByName = input.actor.name.trim().slice(0, 120);

  tx.set(paymentRef, paymentDoc);

  const methodSummary = cleanParts
    .map((p) => `${p.method.toUpperCase()}${p.method === 'cash' ? `/${p.fundingSource}` : ''} ${p.amount}`)
    .join(' + ');
  tx.set(
    doc(subCol(input.storeId, 'auditLogs')),
    makeAudit(
      input.storeId,
      'SUPPLIER_PAYMENT',
      'supplier_payment',
      `Paid ${supplier.name}: ${totalAmount} (${methodSummary})${cashFromDrawer > 0 ? ` · Drawer PayOut -${cashFromDrawer}` : ''}${overpayment > 0 ? ` · Advance +${overpayment}` : ''}`,
      paymentNo,
      input.actor.email,
    ),
  );

  const supJe = buildSupplierPaymentJournalEntry({
    storeId: input.storeId,
    paymentId: paymentRef.id,
    paymentNo,
    paymentDate: String(paymentDoc.paymentDate),
    supplierName: supplier.name,
    parts: cleanParts,
    totalAmount,
    creditAdded: overpayment,
    shiftId: input.shiftId && cashFromDrawer > 0 ? input.shiftId : undefined,
    idempotencyKey,
    actorEmail: input.actor.email || auth.currentUser?.email || undefined,
  });
  if (supJe) {
    tx.set(doc(subCol(input.storeId, 'journalEntries'), toSafeDocId(`je_suppay_${paymentRef.id}`, 'je')), {
      ...supJe,
      createdAt: serverTimestamp(),
    });
  }

  return { paymentId: paymentRef.id, paymentNo };
}

export async function recordSupplierPayment(
  input: ExecuteSupplierPaymentTxInput,
): Promise<{ paymentId: string; paymentNo: string }> {
  try {
    let result = { paymentId: '', paymentNo: '' };
    await runTransaction(db, async (tx) => {
      result = await executeSupplierPaymentInTx(tx, input);
    });
    return result;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (
      msg.includes('Stale state') ||
      msg.includes('Insufficient') ||
      msg.includes('No open cash register') ||
      msg.includes('exceeds') ||
      msg.includes('Add at least') ||
      msg.includes('Maximum 6')
    ) {
      throw error;
    }
    handleFirestoreError(
      error,
      OperationType.CREATE,
      `stores/${input.storeId}/supplierPayments`,
    );
  }
}

export async function executeInlinePinSupplierPayment(params: {
  store: StoreSettings;
  branchId: string;
  input: ExecuteSupplierPaymentTxInput;
  payloadJson: string;
  reason: string;
  maker: ApprovalActor;
  checker: ApprovalActor;
  checkerNote?: string;
}): Promise<{ paymentId: string; paymentNo: string; approvalId: string }> {
  const { store, branchId, input, payloadJson, reason, maker, checker, checkerNote } = params;
  if (!canActAsCheckerRole(checker.role)) {
    throw new Error('Only Manager, Admin, or Owner can approve supplier payments.');
  }
  if (isSelfApproval(maker.userId, checker.userId)) {
    throw new Error('Separation of Duties violation: Checker cannot equal Maker.');
  }
  const reqRef = doc(subCol(store.id, 'approvalRequests'));
  const nowMs = Date.now();
  const idempotencyKey = generateApprovalIdempotencyKey('SUPPLIER_PAYMENT', input.supplierId);
  const totalAmount = normalizePaymentParts(input.parts).reduce((a, p) => a + p.amount, 0);

  let payRes = { paymentId: '', paymentNo: '' };
  await runTransaction(db, async (tx) => {
    payRes = await executeSupplierPaymentInTx(tx, {
      ...input,
      approvalRequestId: reqRef.id,
      idempotencyKey,
    });
    const reqDoc: Record<string, unknown> = {
      ownerId: store.id,
      tenantId: store.id,
      branchId: branchId || 'wh_main',
      actionType: 'SUPPLIER_PAYMENT',
      entityType: 'supplier_payment',
      entityId: input.supplierId,
      entityRef: payRes.paymentNo.slice(0, 80),
      summary: `Supplier payment ${payRes.paymentNo} (${totalAmount.toLocaleString()} ${store.currency})`.slice(0, 300),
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
  });

  return { ...payRes, approvalId: reqRef.id };
}

/**
 * Non-destructive void/reversal of a posted SupplierPayment.
 * Restores supplier payable, reverses allocated PO paidAmount, and safely handles
 * open vs closed cash register shifts without mutating closed Z-reports.
 */
export async function voidSupplierPayment(params: {
  storeId: string;
  payment: SupplierPayment;
  reason: string;
  actor: ApprovalActor;
  currentOpenShiftId?: string;
  refundIntoCurrentDrawer?: boolean;
}): Promise<void> {
  const { storeId, payment, reason, actor, currentOpenShiftId, refundIntoCurrentDrawer } = params;
  const cleanReason = reason.trim().slice(0, 300);
  if (cleanReason.length < 5) {
    throw new Error('Enter a reversal reason (at least 5 characters).');
  }
  if (!canActAsCheckerRole(actor.role)) {
    throw new Error('Only Manager, Admin, or Owner can void a supplier payment.');
  }

  try {
    await runTransaction(db, async (tx) => {
      const payRef = doc(subCol(storeId, 'supplierPayments'), payment.id);
      const paySnap = await tx.get(payRef);
      if (!paySnap.exists()) throw new Error('Payment record not found.');
      const live = paySnap.data() as SupplierPayment;
      if (live.status !== 'posted') {
        throw new Error(`Payment ${live.paymentNo} is already ${live.status}.`);
      }

      const supplierRef = doc(subCol(storeId, 'suppliers'), live.supplierId);
      const supSnap = await tx.get(supplierRef);
      const poEntries: { ref: ReturnType<typeof doc>; data: Purchase; amount: number }[] = [];
      for (const alloc of live.allocations || []) {
        const pRef = doc(subCol(storeId, 'purchases'), alloc.purchaseId);
        const pSnap = await tx.get(pRef);
        if (pSnap.exists()) {
          poEntries.push({ ref: pRef, data: pSnap.data() as Purchase, amount: alloc.amount });
        }
      }

      let origShiftRef: ReturnType<typeof doc> | null = null;
      let origShift: Shift | null = null;
      if (live.cashFromDrawer > 0 && live.shiftId) {
        origShiftRef = doc(subCol(storeId, 'shifts'), live.shiftId);
        const sSnap = await tx.get(origShiftRef);
        if (sSnap.exists()) origShift = sSnap.data() as Shift;
      }

      let currShiftRef: ReturnType<typeof doc> | null = null;
      let currShift: Shift | null = null;
      const origShiftClosed = Boolean(origShift && origShift.status === 'closed');
      if (live.cashFromDrawer > 0 && origShiftClosed && refundIntoCurrentDrawer && currentOpenShiftId) {
        currShiftRef = doc(subCol(storeId, 'shifts'), currentOpenShiftId);
        const csSnap = await tx.get(currShiftRef);
        if (csSnap.exists()) {
          const cs = csSnap.data() as Shift;
          if (cs.status === 'open') currShift = cs;
        }
      }

      const nowMs = Date.now();
      // 1. Mark payment voided (never delete)
      tx.update(payRef, {
        status: 'voided',
        voidReason: cleanReason,
        voidedAtMs: nowMs,
        voidedBy: actor.name.slice(0, 120),
        updatedAt: serverTimestamp(),
      });

      // 2. Restore supplier payable & credit balance
      if (supSnap.exists()) {
        const sup = supSnap.data() as Supplier;
        const creditAdded = Math.max(0, Number(live.creditAdded) || 0);
        const creditUsed = Math.max(0, Number(live.creditNoteUsed) || 0);
        const restorePayable = Math.max(0, live.totalAmount - creditAdded);
        tx.update(supplierRef, {
          balance: Math.round((Number(sup.balance) || 0) + restorePayable),
          creditBalance: Math.max(0, Math.round((Number(sup.creditBalance) || 0) - creditAdded + creditUsed)),
          updatedAt: serverTimestamp(),
        });
      }

      // 3. Reverse PO allocations
      for (const po of poEntries) {
        const nextPaid = Math.max(0, Math.round((Number(po.data.paidAmount) || 0) - po.amount));
        const nextStatus: PurchasePaymentStatus =
          nextPaid >= po.data.total ? 'paid' : nextPaid > 0 ? 'partial' : 'credit';
        tx.update(po.ref, {
          paidAmount: nextPaid,
          paymentStatus: nextStatus,
          updatedAt: serverTimestamp(),
        });
      }

      // 4. Reverse cash drawer impact cleanly
      let drawerNote = 'No cash drawer impact';
      if (live.cashFromDrawer > 0) {
        if (origShiftRef && origShift && origShift.status === 'open') {
          const nextPayOut = Math.max(
            0,
            Math.round((Number(origShift.payOutSupplierCash) || 0) - live.cashFromDrawer),
          );
          tx.update(origShiftRef, {
            payOutSupplierCash: nextPayOut,
            expectedCash: computeShiftExpectedCash({
              openingCash: origShift.openingCash,
              cashSalesTotal: origShift.cashSalesTotal,
              payInTotal: origShift.payInTotal,
              payOutSupplierCash: nextPayOut,
              payOutExpensesCash: origShift.payOutExpensesCash,
              payOutOtherCash: origShift.payOutOtherCash,
            }),
            updatedAt: serverTimestamp(),
          });
          tx.set(doc(subCol(storeId, 'cashDrawerTransactions')), {
            ownerId: storeId,
            shiftId: live.shiftId!,
            type: 'REVERSAL_IN',
            direction: 'in',
            amount: live.cashFromDrawer,
            refNo: live.paymentNo,
            supplierPaymentId: live.id,
            note: `Reversal of voided payment ${live.paymentNo}: ${cleanReason}`.slice(0, 240),
            actorEmail: (actor.email || auth.currentUser?.email || '').slice(0, 120),
            createdAtMs: nowMs,
            createdAt: serverTimestamp(),
          });
          drawerNote = `Reversed +${live.cashFromDrawer} back into open shift`;
        } else if (currShiftRef && currShift) {
          const nextPayIn = Math.round((Number(currShift.payInTotal) || 0) + live.cashFromDrawer);
          tx.update(currShiftRef, {
            payInTotal: nextPayIn,
            expectedCash: computeShiftExpectedCash({
              openingCash: currShift.openingCash,
              cashSalesTotal: currShift.cashSalesTotal,
              payInTotal: nextPayIn,
              payOutSupplierCash: currShift.payOutSupplierCash,
              payOutExpensesCash: currShift.payOutExpensesCash,
              payOutOtherCash: currShift.payOutOtherCash,
            }),
            updatedAt: serverTimestamp(),
          });
          tx.set(doc(subCol(storeId, 'cashDrawerTransactions')), {
            ownerId: storeId,
            shiftId: currentOpenShiftId!,
            type: 'REVERSAL_IN',
            direction: 'in',
            amount: live.cashFromDrawer,
            refNo: live.paymentNo,
            supplierPaymentId: live.id,
            note: `Reversal of closed-shift payment ${live.paymentNo}: ${cleanReason}`.slice(0, 240),
            actorEmail: (actor.email || auth.currentUser?.email || '').slice(0, 120),
            createdAtMs: nowMs,
            createdAt: serverTimestamp(),
          });
          drawerNote = `Original shift closed; added +${live.cashFromDrawer} to current shift`;
        } else {
          drawerNote = 'Original shift closed; returned via Safe / Bank (no drawer change)';
        }
      }

      // 5. Immutable audit log
      tx.set(
        doc(subCol(storeId, 'auditLogs')),
        makeAudit(
          storeId,
          'VOID_SUPPLIER_PAYMENT',
          'supplier_payment',
          `[CRITICAL] Voided ${live.paymentNo} (${live.supplierName}, ${live.totalAmount}) · ${drawerNote} · Reason: ${cleanReason.slice(0, 90)}`,
          live.paymentNo,
          actor.email,
        ),
      );

      // 6. Immutable reversal GL entry (mirrored debits/credits)
      const creditAdded = Math.max(0, Number(live.creditAdded) || 0);
      const apRestored = Math.max(0, live.totalAmount - creditAdded);
      const revLines: Array<{ accountCode: '1010' | '1020' | '1030' | '2010' | '2200'; accountName: string; debit: number; credit: number; memo?: string }> = [];
      for (const part of live.parts || []) {
        const amt = Math.max(0, Math.round(Number(part.amount) || 0));
        if (amt <= 0) continue;
        const drAcct: '1010' | '1020' | '1030' | '2200' =
          part.method === 'credit_note'
            ? '2200'
            : part.method === 'cash'
              ? part.fundingSource === 'DRAWER'
                ? '1010'
                : '1030'
              : '1020';
        revLines.push({
          accountCode: drAcct,
          accountName: CHART_OF_ACCOUNTS[drAcct].name,
          debit: amt,
          credit: 0,
          memo: `Void ${live.paymentNo}`.slice(0, 120),
        });
      }
      if (apRestored > 0) {
        revLines.push({
          accountCode: '2010',
          accountName: CHART_OF_ACCOUNTS['2010'].name,
          debit: 0,
          credit: apRestored,
          memo: `AP restored: ${live.supplierName}`.slice(0, 120),
        });
      }
      if (creditAdded > 0) {
        revLines.push({
          accountCode: '2200',
          accountName: CHART_OF_ACCOUNTS['2200'].name,
          debit: 0,
          credit: creditAdded,
          memo: 'Advance reversed',
        });
      }
      const totalDr = revLines.reduce((s, l) => s + l.debit, 0);
      const totalCr = revLines.reduce((s, l) => s + l.credit, 0);
      if (revLines.length >= 2 && totalDr > 0 && totalDr === totalCr) {
        tx.set(doc(subCol(storeId, 'journalEntries'), toSafeDocId(`je_supvoid_${live.id}`, 'je')), {
          ownerId: storeId,
          entryNo: generateDocCode('JE').slice(0, 48),
          entryType: 'supplier_payment_void',
          refType: 'supplierPayment',
          refId: live.id,
          refNo: live.paymentNo,
          entryDate: todayIsoDate(),
          memo: `Void supplier payment ${live.paymentNo}: ${cleanReason}`.slice(0, 240),
          lines: revLines,
          totalDebit: totalDr,
          totalCredit: totalCr,
          status: 'reversal',
          idempotencyKey: `JE_SUPVOID_${live.id}`.slice(0, 120),
          ...(actor.email?.trim() ? { actorEmail: actor.email.trim().slice(0, 120) } : {}),
          createdAt: serverTimestamp(),
        });
      }
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (msg.includes('already ') || msg.includes('not found') || msg.includes('Only Manager')) {
      throw error;
    }
    handleFirestoreError(error, OperationType.UPDATE, `stores/${storeId}/supplierPayments/${payment.id}`);
  }
}

export async function recordCashDrawerTx(params: {
  storeId: string;
  shiftId: string;
  type: Exclude<CashDrawerTxType, 'PAY_OUT_SUPPLIER' | 'REVERSAL_IN'>;
  amount: number;
  note: string;
  refNo?: string;
}): Promise<void> {
  const safeAmt = Math.round(Math.max(0, Number(params.amount) || 0));
  if (safeAmt <= 0) throw new Error('Amount must be greater than zero.');
  const cleanNote = params.note.trim().slice(0, 240);
  if (cleanNote.length < 3) throw new Error('Enter a brief note (at least 3 characters).');

  try {
    await runTransaction(db, async (tx) => {
      const shiftRef = doc(subCol(params.storeId, 'shifts'), params.shiftId);
      const snap = await tx.get(shiftRef);
      if (!snap.exists()) throw new Error('Shift not found.');
      const shift = snap.data() as Shift;
      if (shift.status !== 'open') throw new Error('Cannot post drawer entry to a closed shift.');

      const isIn = params.type === 'PAY_IN';
      const nextPayIn = Math.round((Number(shift.payInTotal) || 0) + (isIn ? safeAmt : 0));
      const nextExpOut = Math.round(
        (Number(shift.payOutExpensesCash) || 0) + (params.type === 'PAY_OUT_EXPENSE' ? safeAmt : 0),
      );
      const nextOtherOut = Math.round(
        (Number(shift.payOutOtherCash) || 0) + (params.type === 'PAY_OUT_OTHER' ? safeAmt : 0),
      );
      const nextExpected = computeShiftExpectedCash({
        openingCash: shift.openingCash,
        cashSalesTotal: shift.cashSalesTotal,
        payInTotal: nextPayIn,
        payOutSupplierCash: shift.payOutSupplierCash,
        payOutExpensesCash: nextExpOut,
        payOutOtherCash: nextOtherOut,
      });

      const updateFields: Record<string, unknown> = {
        expectedCash: nextExpected,
        updatedAt: serverTimestamp(),
      };
      if (isIn) updateFields.payInTotal = nextPayIn;
      if (params.type === 'PAY_OUT_EXPENSE') updateFields.payOutExpensesCash = nextExpOut;
      if (params.type === 'PAY_OUT_OTHER') updateFields.payOutOtherCash = nextOtherOut;

      tx.update(shiftRef, updateFields);

      const txDoc: Record<string, unknown> = {
        ownerId: params.storeId,
        shiftId: params.shiftId,
        type: params.type,
        direction: isIn ? 'in' : 'out',
        amount: safeAmt,
        note: cleanNote,
        actorEmail: (auth.currentUser?.email || '').slice(0, 120),
        createdAtMs: Date.now(),
        createdAt: serverTimestamp(),
      };
      if (params.refNo?.trim()) txDoc.refNo = params.refNo.trim().slice(0, 80);
      tx.set(doc(subCol(params.storeId, 'cashDrawerTransactions')), txDoc);

      tx.set(
        doc(subCol(params.storeId, 'auditLogs')),
        makeAudit(
          params.storeId,
          isIn ? 'DRAWER_PAY_IN' : 'DRAWER_PAY_OUT',
          'shift',
          `${params.type}: ${isIn ? '+' : '-'}${safeAmt} · ${cleanNote}`,
          params.refNo || params.shiftId.slice(0, 10),
        ),
      );
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (msg.includes('closed shift') || msg.includes('not found') || msg.includes('Amount')) {
      throw error;
    }
    handleFirestoreError(error, OperationType.WRITE, `stores/${params.storeId}/cashDrawerTransactions`);
  }
}
