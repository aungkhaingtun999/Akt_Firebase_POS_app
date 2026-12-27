import { generateDocCode } from './format';
import { toSafeDocId } from './resilience';
import type {
  CashDrawerTransaction,
  FifoLot,
  InventoryMovement,
  JournalAccountCode,
  JournalEntry,
  JournalEntryLine,
  JournalEntryType,
  PaymentMethod,
  Product,
  Purchase,
  Refund,
  Sale,
  Shift,
  SplitPaymentPart,
} from '../types/erp';

// ---------------------------------------------------------------------------
// 1. Standard Chart of Accounts (Double-Entry Normal Balance Classification)
// ---------------------------------------------------------------------------

export type AccountCategory = 'asset' | 'liability' | 'equity' | 'revenue' | 'expense';
export type NormalBalance = 'debit' | 'credit';

export interface AccountDefinition {
  code: JournalAccountCode;
  name: string;
  category: AccountCategory;
  normalBalance: NormalBalance;
}

export const CHART_OF_ACCOUNTS: Record<JournalAccountCode, AccountDefinition> = {
  '1010': { code: '1010', name: 'Cash Drawer', category: 'asset', normalBalance: 'debit' },
  '1020': { code: '1020', name: 'Bank & Mobile Wallet', category: 'asset', normalBalance: 'debit' },
  '1030': { code: '1030', name: 'Back-Office Safe / Petty Cash', category: 'asset', normalBalance: 'debit' },
  '1200': { code: '1200', name: 'Accounts Receivable', category: 'asset', normalBalance: 'debit' },
  '1300': { code: '1300', name: 'Inventory Asset', category: 'asset', normalBalance: 'debit' },
  '2010': { code: '2010', name: 'Accounts Payable', category: 'liability', normalBalance: 'credit' },
  '2100': { code: '2100', name: 'Output Tax / VAT Payable', category: 'liability', normalBalance: 'credit' },
  '2200': { code: '2200', name: 'Supplier Advance / Credit', category: 'asset', normalBalance: 'debit' },
  '3010': { code: '3010', name: 'Opening Equity & Adjustments', category: 'equity', normalBalance: 'credit' },
  '4010': { code: '4010', name: 'Sales Revenue', category: 'revenue', normalBalance: 'credit' },
  '4020': { code: '4020', name: 'Sales Discounts', category: 'revenue', normalBalance: 'debit' },
  '4030': { code: '4030', name: 'Sales Returns & Allowances', category: 'revenue', normalBalance: 'debit' },
  '4090': { code: '4090', name: 'Inventory Gain / Other Income', category: 'revenue', normalBalance: 'credit' },
  '5010': { code: '5010', name: 'Cost of Goods Sold (COGS)', category: 'expense', normalBalance: 'debit' },
  '5020': { code: '5020', name: 'Inventory Shrinkage / Write-Off', category: 'expense', normalBalance: 'debit' },
  '5030': { code: '5030', name: 'Cash Over / Short', category: 'expense', normalBalance: 'debit' },
  '5040': { code: '5040', name: 'Operating Expense', category: 'expense', normalBalance: 'debit' },
};

// ---------------------------------------------------------------------------
// 2. Deterministic Rounding & Largest-Remainder Apportionment
// ---------------------------------------------------------------------------

/**
 * Deterministic half-away-from-zero integer rounding for MMK/minor-unit money.
 * Avoids JS floating-point bias like Math.round(-1.5) === -1.
 */
export function roundHalfAwayFromZero(value: number): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n === 0) return 0;
  const sign = n < 0 ? -1 : 1;
  return sign * Math.floor(Math.abs(n) + 0.5 + 1e-9);
}

/**
 * Allocates `totalToAllocate` proportionally across `weights` using the
 * Largest-Remainder Method (Hamilton apportionment).
 * Guarantees: sum(result) === roundHalfAwayFromZero(totalToAllocate).
 */
export function allocateProportionally(totalToAllocate: number, weights: readonly number[]): number[] {
  const target = roundHalfAwayFromZero(totalToAllocate);
  const count = weights.length;
  if (count === 0) return [];
  if (target === 0) return new Array(count).fill(0);

  const safeWeights = weights.map((w) => (Number.isFinite(w) && w > 0 ? w : 0));
  const weightSum = safeWeights.reduce((acc, w) => acc + w, 0);
  if (weightSum <= 0) {
    // Even split when weights are all zero
    const base = Math.trunc(target / count);
    let rem = target - base * count;
    return safeWeights.map(() => {
      if (rem === 0) return base;
      const step = rem > 0 ? 1 : -1;
      rem -= step;
      return base + step;
    });
  }

  const sign = target < 0 ? -1 : 1;
  const absTarget = Math.abs(target);

  const exact = safeWeights.map((w) => (absTarget * w) / weightSum);
  const floors = exact.map((e) => Math.floor(e));
  let remainder = absTarget - floors.reduce((acc, f) => acc + f, 0);

  const order = exact
    .map((e, idx) => ({ idx, frac: e - floors[idx], weight: safeWeights[idx] }))
    .sort((a, b) => {
      if (Math.abs(b.frac - a.frac) > 1e-12) return b.frac - a.frac;
      if (b.weight !== a.weight) return b.weight - a.weight;
      return a.idx - b.idx; // deterministic tie-break by line index
    });

  for (let i = 0; i < order.length && remainder > 0; i += 1) {
    floors[order[i].idx] += 1;
    remainder -= 1;
  }

  return floors.map((f) => sign * f);
}

export interface AllocatedSaleLine {
  productId: string;
  grossLine: number;
  lineDiscount: number;
  netBeforeBillDiscount: number;
  billDiscountShare: number;
  netAfterDiscounts: number;
  taxableShare: number;
  taxShare: number;
  finalLineTotal: number;
}

/**
 * Exact line-level allocation of bill-level discount, taxable base, and tax/VAT.
 * Guarantees exact vertical reconciliation:
 * - sum(billDiscountShare) === orderDiscountAmount
 * - sum(taxableShare) === taxableAmount
 * - sum(taxShare) === taxAmount
 * - sum(finalLineTotal) === total
 */
export function allocateOrderDiscountAndTaxToLines(params: {
  items: ReadonlyArray<{ productId: string; unitPrice: number; qty: number; discount?: number }>;
  orderDiscountAmount: number;
  taxableAmount: number;
  taxAmount: number;
  taxMode: 'exclusive' | 'inclusive';
  taxExempt: boolean;
  total: number;
}): AllocatedSaleLine[] {
  const { items, orderDiscountAmount, taxableAmount, taxAmount, taxMode, taxExempt, total } = params;
  if (items.length === 0) return [];

  const bases = items.map((it) => {
    const qty = Math.max(0, Math.floor(Number(it.qty) || 0));
    const unitPrice = Math.max(0, Number(it.unitPrice) || 0);
    const grossLine = roundHalfAwayFromZero(unitPrice * qty);
    const lineDiscount = Math.min(grossLine, roundHalfAwayFromZero(Math.max(0, Number(it.discount) || 0)));
    const netBeforeBillDiscount = Math.max(0, grossLine - lineDiscount);
    return { productId: it.productId, grossLine, lineDiscount, netBeforeBillDiscount };
  });

  const weights = bases.map((b) => b.netBeforeBillDiscount);
  const billShares = allocateProportionally(Math.max(0, orderDiscountAmount), weights);
  const netAfter = bases.map((b, i) => Math.max(0, b.netBeforeBillDiscount - billShares[i]));

  if (taxExempt || taxAmount <= 0) {
    const finalTotals = allocateProportionally(Math.max(0, total), netAfter);
    return bases.map((b, i) => ({
      ...b,
      billDiscountShare: billShares[i],
      netAfterDiscounts: netAfter[i],
      taxableShare: 0,
      taxShare: 0,
      finalLineTotal: finalTotals[i],
    }));
  }

  const taxShares = allocateProportionally(Math.max(0, taxAmount), netAfter);
  if (taxMode === 'inclusive') {
    const finalTotals = allocateProportionally(Math.max(0, total), netAfter);
    const taxableShares = finalTotals.map((ft, i) => Math.max(0, ft - taxShares[i]));
    return bases.map((b, i) => ({
      ...b,
      billDiscountShare: billShares[i],
      netAfterDiscounts: netAfter[i],
      taxableShare: taxableShares[i],
      taxShare: taxShares[i],
      finalLineTotal: finalTotals[i],
    }));
  }

  const taxableShares = allocateProportionally(Math.max(0, taxableAmount), netAfter);
  return bases.map((b, i) => ({
    ...b,
    billDiscountShare: billShares[i],
    netAfterDiscounts: netAfter[i],
    taxableShare: taxableShares[i],
    taxShare: taxShares[i],
    finalLineTotal: taxableShares[i] + taxShares[i],
  }));
}

// ---------------------------------------------------------------------------
// 3. Multi-Tender Settlement & Change Calculation
// ---------------------------------------------------------------------------

export interface TenderSettlement {
  grandTotal: number;
  grossCashTendered: number;
  changeGiven: number;
  netCashDrawer: number;
  digitalTotal: number;
  creditTotal: number;
  totalCollectedNet: number;
  byMethodNet: Partial<Record<Exclude<PaymentMethod, 'split'>, number>>;
  normalizedSplit?: SplitPaymentPart[];
}

export function computeMultiTenderSettlement(params: {
  total: number;
  paymentMethod: PaymentMethod;
  splitPayments?: SplitPaymentPart[];
  cashReceived?: number;
  hasCustomer: boolean;
}): TenderSettlement {
  const total = Math.max(0, roundHalfAwayFromZero(params.total));
  const byMethodNet: Partial<Record<Exclude<PaymentMethod, 'split'>, number>> = {};

  if (params.paymentMethod === 'split') {
    const normalizedSplit = (params.splitPayments || [])
      .map((p) => {
        const cleanAmt = Math.max(0, roundHalfAwayFromZero(Number(p.amount) || 0));
        const cleanRef = p.ref?.trim().slice(0, 80);
        return cleanRef
          ? { method: p.method, amount: cleanAmt, ref: cleanRef }
          : { method: p.method, amount: cleanAmt };
      })
      .filter((p) => p.amount > 0);

    if (normalizedSplit.length < 2 || normalizedSplit.length > 6) {
      throw new Error('Split payment requires between 2 and 6 payment methods with positive amounts.');
    }

    const splitTotal = normalizedSplit.reduce((acc, p) => acc + p.amount, 0);
    if (splitTotal < total) {
      throw new Error(`Split payment total (${splitTotal}) is less than grand total (${total}).`);
    }

    const nonCashTotal = normalizedSplit
      .filter((p) => p.method !== 'cash')
      .reduce((acc, p) => acc + p.amount, 0);
    if (nonCashTotal > total) {
      throw new Error('Non-cash split amounts cannot exceed the grand total.');
    }

    const grossCash = normalizedSplit
      .filter((p) => p.method === 'cash')
      .reduce((acc, p) => acc + p.amount, 0);
    const overpaid = Math.max(0, splitTotal - total);
    if (overpaid > grossCash) {
      throw new Error('Overpayment change can only be issued from the cash tender portion.');
    }

    const creditTotal = normalizedSplit
      .filter((p) => p.method === 'credit')
      .reduce((acc, p) => acc + p.amount, 0);
    if (creditTotal > 0 && !params.hasCustomer) {
      throw new Error('Please select a customer when including Credit in a split payment.');
    }

    const netCashDrawer = Math.max(0, grossCash - overpaid);
    let digitalTotal = 0;

    for (const part of normalizedSplit) {
      if (part.method === 'cash') continue;
      if (part.method !== 'credit') digitalTotal += part.amount;
      byMethodNet[part.method] = (byMethodNet[part.method] ?? 0) + part.amount;
    }
    if (netCashDrawer > 0) {
      byMethodNet.cash = netCashDrawer;
    }

    return {
      grandTotal: total,
      grossCashTendered: grossCash,
      changeGiven: overpaid,
      netCashDrawer,
      digitalTotal,
      creditTotal,
      totalCollectedNet: netCashDrawer + digitalTotal + creditTotal,
      byMethodNet,
      normalizedSplit,
    };
  }

  if (params.paymentMethod === 'cash') {
    const tendered =
      params.cashReceived === undefined || params.cashReceived === null
        ? total
        : roundHalfAwayFromZero(Number(params.cashReceived));
    if (!Number.isFinite(tendered) || tendered < 0) {
      throw new Error('Cash received must be a valid non-negative number.');
    }
    if (tendered < total) {
      throw new Error(`Cash received (${tendered}) is less than grand total (${total}).`);
    }
    const changeGiven = Math.max(0, tendered - total);
    if (total > 0) byMethodNet.cash = total;
    return {
      grandTotal: total,
      grossCashTendered: tendered,
      changeGiven,
      netCashDrawer: total,
      digitalTotal: 0,
      creditTotal: 0,
      totalCollectedNet: total,
      byMethodNet,
    };
  }

  if (params.paymentMethod === 'credit') {
    if (!params.hasCustomer) {
      throw new Error('Please select a customer for a credit sale.');
    }
    if (total > 0) byMethodNet.credit = total;
    return {
      grandTotal: total,
      grossCashTendered: 0,
      changeGiven: 0,
      netCashDrawer: 0,
      digitalTotal: 0,
      creditTotal: total,
      totalCollectedNet: total,
      byMethodNet,
    };
  }

  if (total > 0) byMethodNet[params.paymentMethod] = total;
  return {
    grandTotal: total,
    grossCashTendered: 0,
    changeGiven: 0,
    netCashDrawer: 0,
    digitalTotal: total,
    creditTotal: 0,
    totalCollectedNet: total,
    byMethodNet,
  };
}

// ---------------------------------------------------------------------------
// 4. Balanced Double-Entry Journal Entry Builders (Sum(Debits) === Sum(Credits))
// ---------------------------------------------------------------------------

export interface JournalEntryPayload {
  ownerId: string;
  entryNo: string;
  entryType: JournalEntryType;
  refType: string;
  refId: string;
  refNo: string;
  entryDate: string;
  shiftId?: string;
  reversesEntryId?: string;
  memo: string;
  lines: JournalEntryLine[];
  totalDebit: number;
  totalCredit: number;
  status: 'posted' | 'reversal';
  idempotencyKey: string;
  actorEmail?: string;
}

function consolidateLines(rawLines: JournalEntryLine[]): JournalEntryLine[] {
  const out: JournalEntryLine[] = [];
  for (const line of rawLines) {
    const debit = Math.max(0, roundHalfAwayFromZero(line.debit));
    const credit = Math.max(0, roundHalfAwayFromZero(line.credit));
    if (debit === 0 && credit === 0) continue;
    if (debit > 0 && credit > 0) {
      throw new Error(`Journal line for account ${line.accountCode} cannot have both debit and credit.`);
    }
    out.push({
      accountCode: line.accountCode,
      accountName: (line.accountName || CHART_OF_ACCOUNTS[line.accountCode].name).slice(0, 80),
      debit,
      credit,
      ...(line.memo ? { memo: line.memo.slice(0, 120) } : {}),
    });
  }
  return out;
}

export function assertBalancedJournal(lines: readonly JournalEntryLine[]): {
  totalDebit: number;
  totalCredit: number;
} {
  if (!Array.isArray(lines) || lines.length < 2) {
    throw new Error('Double-entry journal requires at least 2 lines.');
  }
  let totalDebit = 0;
  let totalCredit = 0;
  for (const line of lines) {
    if (!Object.prototype.hasOwnProperty.call(CHART_OF_ACCOUNTS, line.accountCode)) {
      throw new Error(`Unknown GL account code: ${String(line.accountCode)}`);
    }
    const d = Number(line.debit);
    const c = Number(line.credit);
    if (!Number.isFinite(d) || !Number.isFinite(c) || d < 0 || c < 0) {
      throw new Error(`Invalid debit/credit on account ${line.accountCode}`);
    }
    if (d > 0 && c > 0) {
      throw new Error(`Line for ${line.accountCode} must be strictly debit OR credit.`);
    }
    totalDebit += roundHalfAwayFromZero(d);
    totalCredit += roundHalfAwayFromZero(c);
  }
  if (totalDebit <= 0 || totalCredit <= 0) {
    throw new Error('Journal entry totals must be greater than zero.');
  }
  if (totalDebit !== totalCredit) {
    throw new Error(
      `Unbalanced journal entry rejected: DR ${totalDebit} != CR ${totalCredit}.`,
    );
  }
  return { totalDebit, totalCredit };
}

function finalizeEntry(params: {
  ownerId: string;
  entryType: JournalEntryType;
  refType: string;
  refId: string;
  refNo: string;
  entryDate: string;
  shiftId?: string;
  reversesEntryId?: string;
  memo: string;
  lines: JournalEntryLine[];
  status?: 'posted' | 'reversal';
  idempotencyKey: string;
  actorEmail?: string;
}): JournalEntryPayload | null {
  const cleanLines = consolidateLines(params.lines);
  if (cleanLines.length === 0) return null;
  if (cleanLines.length > 40) {
    throw new Error(`Journal entry exceeds maximum 40 lines (${cleanLines.length}).`);
  }
  const { totalDebit, totalCredit } = assertBalancedJournal(cleanLines);
  const safeDate = /^\d{4}-\d{2}-\d{2}$/.test(params.entryDate)
    ? params.entryDate
    : new Date().toISOString().slice(0, 10);

  const payload: JournalEntryPayload = {
    ownerId: params.ownerId,
    entryNo: generateDocCode('JE').slice(0, 48),
    entryType: params.entryType,
    refType: params.refType.slice(0, 40),
    refId: toSafeDocId(params.refId, 'ref'),
    refNo: params.refNo.slice(0, 64),
    entryDate: safeDate,
    memo: params.memo.trim().slice(0, 240) || params.entryType,
    lines: cleanLines,
    totalDebit,
    totalCredit,
    status: params.status ?? 'posted',
    idempotencyKey: params.idempotencyKey.slice(0, 120),
  };
  if (params.shiftId) payload.shiftId = toSafeDocId(params.shiftId, 'shift');
  if (params.reversesEntryId) payload.reversesEntryId = toSafeDocId(params.reversesEntryId, 'je');
  if (params.actorEmail?.trim()) payload.actorEmail = params.actorEmail.trim().slice(0, 120);
  return payload;
}

export function buildSaleJournalEntry(params: {
  storeId: string;
  saleId: string;
  invoiceNo: string;
  saleDate: string;
  shiftId?: string;
  settlement: TenderSettlement;
  /** Gross revenue before order discount (ex-tax for exclusive/inclusive). */
  grossExTaxRevenue: number;
  orderDiscountAmount: number;
  taxAmount: number;
  totalCogs: number;
  idempotencyKey: string;
  actorEmail?: string;
}): JournalEntryPayload | null {
  const { settlement } = params;
  const lines: JournalEntryLine[] = [];

  if (settlement.netCashDrawer > 0) {
    lines.push({
      accountCode: '1010',
      accountName: CHART_OF_ACCOUNTS['1010'].name,
      debit: settlement.netCashDrawer,
      credit: 0,
      memo: `Cash received (net of change ${settlement.changeGiven})`,
    });
  }
  if (settlement.digitalTotal > 0) {
    lines.push({
      accountCode: '1020',
      accountName: CHART_OF_ACCOUNTS['1020'].name,
      debit: settlement.digitalTotal,
      credit: 0,
      memo: 'Digital / QR / Bank tender',
    });
  }
  if (settlement.creditTotal > 0) {
    lines.push({
      accountCode: '1200',
      accountName: CHART_OF_ACCOUNTS['1200'].name,
      debit: settlement.creditTotal,
      credit: 0,
      memo: 'Credit sale receivable',
    });
  }

  const taxAmt = Math.max(0, roundHalfAwayFromZero(params.taxAmount));
  const discAmt = Math.max(0, roundHalfAwayFromZero(params.orderDiscountAmount));
  const grandTotal = settlement.grandTotal;
  const netRevExTax = Math.max(0, grandTotal - taxAmt);
  const grossRevForCr = netRevExTax + discAmt;

  if (discAmt > 0) {
    lines.push({
      accountCode: '4020',
      accountName: CHART_OF_ACCOUNTS['4020'].name,
      debit: discAmt,
      credit: 0,
      memo: 'Order discount contra-revenue',
    });
  }
  if (grossRevForCr > 0) {
    lines.push({
      accountCode: '4010',
      accountName: CHART_OF_ACCOUNTS['4010'].name,
      debit: 0,
      credit: grossRevForCr,
      memo: `Invoice ${params.invoiceNo}`,
    });
  }
  if (taxAmt > 0) {
    lines.push({
      accountCode: '2100',
      accountName: CHART_OF_ACCOUNTS['2100'].name,
      debit: 0,
      credit: taxAmt,
      memo: 'Output tax / VAT collected',
    });
  }

  const cogs = Math.max(0, roundHalfAwayFromZero(params.totalCogs));
  if (cogs > 0) {
    lines.push({
      accountCode: '5010',
      accountName: CHART_OF_ACCOUNTS['5010'].name,
      debit: cogs,
      credit: 0,
      memo: 'FIFO/FEFO cost of sale',
    });
    lines.push({
      accountCode: '1300',
      accountName: CHART_OF_ACCOUNTS['1300'].name,
      debit: 0,
      credit: cogs,
      memo: 'Inventory relieved on sale',
    });
  }

  return finalizeEntry({
    ownerId: params.storeId,
    entryType: 'sale',
    refType: 'sale',
    refId: params.saleId,
    refNo: params.invoiceNo,
    entryDate: params.saleDate,
    shiftId: params.shiftId,
    memo: `POS Sale ${params.invoiceNo}`,
    lines,
    status: 'posted',
    idempotencyKey: `JE_SALE_${params.idempotencyKey}`,
    actorEmail: params.actorEmail,
  });
}

export function buildRefundJournalEntry(params: {
  storeId: string;
  refundId: string;
  saleId: string;
  invoiceNo: string;
  refundDate: string;
  refundAmount: number;
  taxPortion: number;
  refundMethod: PaymentMethod;
  restockCogs: number;
  shiftId?: string;
  reason: string;
  idempotencyKey: string;
  actorEmail?: string;
}): JournalEntryPayload | null {
  const total = Math.max(0, roundHalfAwayFromZero(params.refundAmount));
  if (total <= 0) return null;
  const taxPortion = Math.min(total, Math.max(0, roundHalfAwayFromZero(params.taxPortion)));
  const netReturn = Math.max(0, total - taxPortion);

  const lines: JournalEntryLine[] = [];
  if (netReturn > 0) {
    lines.push({
      accountCode: '4030',
      accountName: CHART_OF_ACCOUNTS['4030'].name,
      debit: netReturn,
      credit: 0,
      memo: `Return on ${params.invoiceNo}`,
    });
  }
  if (taxPortion > 0) {
    lines.push({
      accountCode: '2100',
      accountName: CHART_OF_ACCOUNTS['2100'].name,
      debit: taxPortion,
      credit: 0,
      memo: 'Output tax reversal on refund',
    });
  }

  const crAccount: JournalAccountCode =
    params.refundMethod === 'credit'
      ? '1200'
      : params.refundMethod === 'cash'
        ? '1010'
        : '1020';
  lines.push({
    accountCode: crAccount,
    accountName: CHART_OF_ACCOUNTS[crAccount].name,
    debit: 0,
    credit: total,
    memo: `Refund paid (${params.refundMethod})`,
  });

  const cogs = Math.max(0, roundHalfAwayFromZero(params.restockCogs));
  if (cogs > 0) {
    lines.push({
      accountCode: '1300',
      accountName: CHART_OF_ACCOUNTS['1300'].name,
      debit: cogs,
      credit: 0,
      memo: 'Restocked FIFO lot valuation',
    });
    lines.push({
      accountCode: '5010',
      accountName: CHART_OF_ACCOUNTS['5010'].name,
      debit: 0,
      credit: cogs,
      memo: 'COGS reversed on restock',
    });
  }

  return finalizeEntry({
    ownerId: params.storeId,
    entryType: 'refund',
    refType: 'refund',
    refId: params.refundId,
    refNo: params.invoiceNo,
    entryDate: params.refundDate,
    shiftId: params.shiftId,
    memo: `Refund ${params.invoiceNo}: ${params.reason}`.slice(0, 240),
    lines,
    status: 'reversal',
    idempotencyKey: `JE_REF_${params.idempotencyKey}`,
    actorEmail: params.actorEmail,
  });
}

export function buildVoidReversalJournalEntry(params: {
  storeId: string;
  sale: Pick<Sale, 'id' | 'invoiceNo' | 'total' | 'refundedAmount' | 'taxAmount' | 'paymentMethod' | 'splitPayments' | 'saleDate'>;
  restockCogs: number;
  voidReason: string;
  approvalRequestId: string;
  actorEmail?: string;
}): JournalEntryPayload | null {
  const remaining = Math.max(0, roundHalfAwayFromZero(params.sale.total - (params.sale.refundedAmount || 0)));
  if (remaining <= 0 && params.restockCogs <= 0) return null;

  const lines: JournalEntryLine[] = [];
  if (remaining > 0) {
    const ratio = params.sale.total > 0 ? remaining / params.sale.total : 1;
    const taxPortion = Math.min(remaining, Math.max(0, roundHalfAwayFromZero((params.sale.taxAmount || 0) * ratio)));
    const netVoid = Math.max(0, remaining - taxPortion);

    if (netVoid > 0) {
      lines.push({
        accountCode: '4030',
        accountName: CHART_OF_ACCOUNTS['4030'].name,
        debit: netVoid,
        credit: 0,
        memo: `Void reversal ${params.sale.invoiceNo}`,
      });
    }
    if (taxPortion > 0) {
      lines.push({
        accountCode: '2100',
        accountName: CHART_OF_ACCOUNTS['2100'].name,
        debit: taxPortion,
        credit: 0,
        memo: 'Output tax reversed on void',
      });
    }

    if (params.sale.paymentMethod === 'split' && params.sale.splitPayments?.length) {
      const creditPart = Math.min(
        remaining,
        params.sale.splitPayments
          .filter((p) => p.method === 'credit')
          .reduce((acc, p) => acc + Math.max(0, roundHalfAwayFromZero(p.amount)), 0),
      );
      const cashPart = Math.min(
        remaining - creditPart,
        params.sale.splitPayments
          .filter((p) => p.method === 'cash')
          .reduce((acc, p) => acc + Math.max(0, roundHalfAwayFromZero(p.amount)), 0),
      );
      const digitalPart = Math.max(0, remaining - creditPart - cashPart);
      if (cashPart > 0) lines.push({ accountCode: '1010', accountName: CHART_OF_ACCOUNTS['1010'].name, debit: 0, credit: cashPart });
      if (digitalPart > 0) lines.push({ accountCode: '1020', accountName: CHART_OF_ACCOUNTS['1020'].name, debit: 0, credit: digitalPart });
      if (creditPart > 0) lines.push({ accountCode: '1200', accountName: CHART_OF_ACCOUNTS['1200'].name, debit: 0, credit: creditPart });
    } else {
      const crAcct: JournalAccountCode =
        params.sale.paymentMethod === 'credit'
          ? '1200'
          : params.sale.paymentMethod === 'cash'
            ? '1010'
            : '1020';
      lines.push({ accountCode: crAcct, accountName: CHART_OF_ACCOUNTS[crAcct].name, debit: 0, credit: remaining });
    }
  }

  const cogs = Math.max(0, roundHalfAwayFromZero(params.restockCogs));
  if (cogs > 0) {
    lines.push({ accountCode: '1300', accountName: CHART_OF_ACCOUNTS['1300'].name, debit: cogs, credit: 0, memo: 'Void restock' });
    lines.push({ accountCode: '5010', accountName: CHART_OF_ACCOUNTS['5010'].name, debit: 0, credit: cogs, memo: 'COGS reversed on void' });
  }

  return finalizeEntry({
    ownerId: params.storeId,
    entryType: 'void_reversal',
    refType: 'sale',
    refId: params.sale.id,
    refNo: params.sale.invoiceNo,
    entryDate: params.sale.saleDate || new Date().toISOString().slice(0, 10),
    memo: `Void ${params.sale.invoiceNo}: ${params.voidReason}`.slice(0, 240),
    lines,
    status: 'reversal',
    idempotencyKey: `JE_VOID_${params.sale.id}_${params.approvalRequestId}`,
    actorEmail: params.actorEmail,
  });
}

export function buildGrnJournalEntry(params: {
  storeId: string;
  purchaseId: string;
  poNumber: string;
  grnNumber: string;
  purchaseDate: string;
  total: number;
  paidAmount: number;
  paidMethod?: string;
  fundingSource?: 'DRAWER' | 'SAFE' | 'BANK';
  shiftId?: string;
  supplierName: string;
  actorEmail?: string;
}): JournalEntryPayload | null {
  const total = Math.max(0, roundHalfAwayFromZero(params.total));
  if (total <= 0) return null;
  const paid = Math.min(total, Math.max(0, roundHalfAwayFromZero(params.paidAmount)));
  const unpaid = Math.max(0, total - paid);

  const lines: JournalEntryLine[] = [
    {
      accountCode: '1300',
      accountName: CHART_OF_ACCOUNTS['1300'].name,
      debit: total,
      credit: 0,
      memo: `GRN ${params.grnNumber} (${params.supplierName})`.slice(0, 120),
    },
  ];
  if (paid > 0) {
    const crAcct: JournalAccountCode =
      params.paidMethod === 'credit_note'
        ? '2200'
        : params.paidMethod === 'cash'
          ? params.fundingSource === 'DRAWER'
            ? '1010'
            : '1030'
          : '1020';
    lines.push({
      accountCode: crAcct,
      accountName: CHART_OF_ACCOUNTS[crAcct].name,
      debit: 0,
      credit: paid,
      memo: `Paid on GRN (${params.paidMethod || 'cash'})`,
    });
  }
  if (unpaid > 0) {
    lines.push({
      accountCode: '2010',
      accountName: CHART_OF_ACCOUNTS['2010'].name,
      debit: 0,
      credit: unpaid,
      memo: `Supplier AP ${params.supplierName}`.slice(0, 120),
    });
  }

  return finalizeEntry({
    ownerId: params.storeId,
    entryType: 'grn',
    refType: 'purchase',
    refId: params.purchaseId,
    refNo: params.poNumber,
    entryDate: params.purchaseDate,
    shiftId: params.shiftId,
    memo: `GRN ${params.grnNumber} / ${params.poNumber} from ${params.supplierName}`.slice(0, 240),
    lines,
    status: 'posted',
    idempotencyKey: `JE_GRN_${params.purchaseId}`,
    actorEmail: params.actorEmail,
  });
}

export function buildStockAdjustmentJournalEntry(params: {
  storeId: string;
  productId: string;
  sku: string;
  direction: 'in' | 'out';
  qty: number;
  unitCost: number;
  note: string;
  refNo: string;
  entryDate: string;
  idempotencyKey: string;
  actorEmail?: string;
}): JournalEntryPayload | null {
  const value = Math.max(0, roundHalfAwayFromZero(Math.max(0, params.qty) * Math.max(0, params.unitCost)));
  if (value <= 0) return null;

  const lines: JournalEntryLine[] =
    params.direction === 'in'
      ? [
          { accountCode: '1300', accountName: CHART_OF_ACCOUNTS['1300'].name, debit: value, credit: 0, memo: `Adj IN ${params.sku}` },
          { accountCode: '4090', accountName: CHART_OF_ACCOUNTS['4090'].name, debit: 0, credit: value, memo: params.note.slice(0, 120) },
        ]
      : [
          { accountCode: '5020', accountName: CHART_OF_ACCOUNTS['5020'].name, debit: value, credit: 0, memo: params.note.slice(0, 120) },
          { accountCode: '1300', accountName: CHART_OF_ACCOUNTS['1300'].name, debit: 0, credit: value, memo: `Adj OUT ${params.sku}` },
        ];

  return finalizeEntry({
    ownerId: params.storeId,
    entryType: params.direction === 'in' ? 'stock_adjust_in' : 'stock_adjust_out',
    refType: 'inventory',
    refId: params.productId,
    refNo: params.refNo,
    entryDate: params.entryDate,
    memo: `Stock adjustment ${params.direction.toUpperCase()} ${params.sku} x${params.qty}: ${params.note}`.slice(0, 240),
    lines,
    status: 'posted',
    idempotencyKey: `JE_ADJ_${params.idempotencyKey}`,
    actorEmail: params.actorEmail,
  });
}

export function buildShiftVarianceJournalEntry(params: {
  storeId: string;
  shiftId: string;
  variance: number;
  closeDate: string;
  note: string;
  actorEmail?: string;
}): JournalEntryPayload | null {
  const variance = roundHalfAwayFromZero(params.variance);
  if (variance === 0) return null;
  const absVar = Math.abs(variance);

  // Short (variance < 0): DR Cash Over/Short (5030), CR Cash Drawer (1010)
  // Over  (variance > 0): DR Cash Drawer (1010), CR Cash Over/Short (5030)
  const lines: JournalEntryLine[] =
    variance < 0
      ? [
          { accountCode: '5030', accountName: CHART_OF_ACCOUNTS['5030'].name, debit: absVar, credit: 0, memo: 'Cash drawer shortage on Z-close' },
          { accountCode: '1010', accountName: CHART_OF_ACCOUNTS['1010'].name, debit: 0, credit: absVar, memo: 'Adjust drawer to counted cash' },
        ]
      : [
          { accountCode: '1010', accountName: CHART_OF_ACCOUNTS['1010'].name, debit: absVar, credit: 0, memo: 'Cash drawer overage on Z-close' },
          { accountCode: '5030', accountName: CHART_OF_ACCOUNTS['5030'].name, debit: 0, credit: absVar, memo: 'Cash overage offset' },
        ];

  return finalizeEntry({
    ownerId: params.storeId,
    entryType: 'shift_variance',
    refType: 'shift',
    refId: params.shiftId,
    refNo: `SHIFT-${params.shiftId.slice(-6).toUpperCase()}`,
    entryDate: params.closeDate,
    shiftId: params.shiftId,
    memo: `Z-Report variance (${variance > 0 ? '+' : ''}${variance}): ${params.note}`.slice(0, 240),
    lines,
    status: 'posted',
    idempotencyKey: `JE_SHIFT_VAR_${params.shiftId}`,
    actorEmail: params.actorEmail,
  });
}

export function buildSupplierPaymentJournalEntry(params: {
  storeId: string;
  paymentId: string;
  paymentNo: string;
  paymentDate: string;
  supplierName: string;
  parts: ReadonlyArray<{ method: string; amount: number; fundingSource: 'DRAWER' | 'SAFE' | 'BANK' }>;
  totalAmount: number;
  creditAdded: number;
  shiftId?: string;
  idempotencyKey: string;
  actorEmail?: string;
}): JournalEntryPayload | null {
  const total = Math.max(0, roundHalfAwayFromZero(params.totalAmount));
  if (total <= 0) return null;
  const creditAdded = Math.min(total, Math.max(0, roundHalfAwayFromZero(params.creditAdded)));
  const apSettled = Math.max(0, total - creditAdded);

  const lines: JournalEntryLine[] = [];
  if (apSettled > 0) {
    lines.push({
      accountCode: '2010',
      accountName: CHART_OF_ACCOUNTS['2010'].name,
      debit: apSettled,
      credit: 0,
      memo: `AP settled: ${params.supplierName}`.slice(0, 120),
    });
  }
  if (creditAdded > 0) {
    lines.push({
      accountCode: '2200',
      accountName: CHART_OF_ACCOUNTS['2200'].name,
      debit: creditAdded,
      credit: 0,
      memo: 'Supplier advance / credit note',
    });
  }

  for (const part of params.parts) {
    const amt = Math.max(0, roundHalfAwayFromZero(part.amount));
    if (amt <= 0) continue;
    const crAcct: JournalAccountCode =
      part.method === 'credit_note'
        ? '2200'
        : part.method === 'cash'
          ? part.fundingSource === 'DRAWER'
            ? '1010'
            : '1030'
          : '1020';
    lines.push({
      accountCode: crAcct,
      accountName: CHART_OF_ACCOUNTS[crAcct].name,
      debit: 0,
      credit: amt,
      memo: `Paid via ${part.method} (${part.fundingSource})`,
    });
  }

  return finalizeEntry({
    ownerId: params.storeId,
    entryType: 'supplier_payment',
    refType: 'supplierPayment',
    refId: params.paymentId,
    refNo: params.paymentNo,
    entryDate: params.paymentDate,
    shiftId: params.shiftId,
    memo: `Supplier Payment ${params.paymentNo} to ${params.supplierName}`.slice(0, 240),
    lines,
    status: 'posted',
    idempotencyKey: `JE_SUPPAY_${params.idempotencyKey}`,
    actorEmail: params.actorEmail,
  });
}

/**
 * Generates an exact mirror-image reversal entry for any immutable posted journal entry.
 */
export function buildReversalJournalEntry(params: {
  storeId: string;
  original: JournalEntry;
  reason: string;
  entryDate: string;
  actorEmail?: string;
}): JournalEntryPayload | null {
  const reversedLines: JournalEntryLine[] = params.original.lines.map((l) => ({
    accountCode: l.accountCode,
    accountName: l.accountName,
    debit: l.credit,
    credit: l.debit,
    memo: `Reversal of ${params.original.entryNo}`,
  }));

  return finalizeEntry({
    ownerId: params.storeId,
    entryType: 'manual_reversal',
    refType: params.original.refType,
    refId: params.original.refId,
    refNo: params.original.refNo,
    entryDate: params.entryDate,
    reversesEntryId: params.original.id,
    memo: `Reversal of ${params.original.entryNo}: ${params.reason}`.slice(0, 240),
    lines: reversedLines,
    status: 'reversal',
    idempotencyKey: `JE_REV_${params.original.id}`,
    actorEmail: params.actorEmail,
  });
}

// ---------------------------------------------------------------------------
// 5. Reconciliation Engine: Z-Report vs. GL vs. Stock Valuation
// ---------------------------------------------------------------------------

export interface TrialBalanceRow {
  accountCode: JournalAccountCode;
  accountName: string;
  category: AccountCategory;
  debitTotal: number;
  creditTotal: number;
  netBalance: number;
}

export interface ReconciliationCheckItem {
  id: string;
  label: string;
  leftLabel: string;
  leftValue: number;
  rightLabel: string;
  rightValue: number;
  diff: number;
  status: 'balanced' | 'mismatch' | 'info';
  explanation: string;
}

export interface FullReconciliationReport {
  trialBalance: TrialBalanceRow[];
  glTotalDebit: number;
  glTotalCredit: number;
  glImbalance: number;
  unbalancedEntries: JournalEntry[];
  checks: ReconciliationCheckItem[];
  mismatchCount: number;
  stockFifoValue: number;
  stockProductLastCostValue: number;
  stockMovementNetValue: number;
  glInventoryBalance: number;
  salesNetCollected: number;
  salesTaxCollected: number;
  salesTotalCogs: number;
  shiftExpectedCashSum: number;
  shiftActualCashSum: number;
  shiftVarianceSum: number;
  drawerNetSum: number;
}

export function buildTrialBalance(entries: readonly JournalEntry[]): {
  rows: TrialBalanceRow[];
  totalDebit: number;
  totalCredit: number;
  unbalancedEntries: JournalEntry[];
} {
  const agg = new Map<JournalAccountCode, { debit: number; credit: number }>();
  const unbalancedEntries: JournalEntry[] = [];
  let totalDebit = 0;
  let totalCredit = 0;

  for (const je of entries) {
    let eDr = 0;
    let eCr = 0;
    for (const line of je.lines || []) {
      const d = Math.max(0, roundHalfAwayFromZero(Number(line.debit) || 0));
      const c = Math.max(0, roundHalfAwayFromZero(Number(line.credit) || 0));
      eDr += d;
      eCr += c;
      const cur = agg.get(line.accountCode) ?? { debit: 0, credit: 0 };
      cur.debit += d;
      cur.credit += c;
      agg.set(line.accountCode, cur);
    }
    totalDebit += eDr;
    totalCredit += eCr;
    if (eDr !== eCr) unbalancedEntries.push(je);
  }

  const rows: TrialBalanceRow[] = Array.from(agg.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([code, v]) => {
      const def = CHART_OF_ACCOUNTS[code] ?? {
        code,
        name: code,
        category: 'asset' as AccountCategory,
        normalBalance: 'debit' as NormalBalance,
      };
      const netBalance =
        def.normalBalance === 'debit' ? v.debit - v.credit : v.credit - v.debit;
      return {
        accountCode: code,
        accountName: def.name,
        category: def.category,
        debitTotal: v.debit,
        creditTotal: v.credit,
        netBalance,
      };
    });

  return { rows, totalDebit, totalCredit, unbalancedEntries };
}

export function reconcileAccountingState(params: {
  journalEntries: readonly JournalEntry[];
  sales: readonly Sale[];
  refunds: readonly Refund[];
  purchases: readonly Purchase[];
  products: readonly Product[];
  fifoLots: readonly FifoLot[];
  movements: readonly InventoryMovement[];
  shifts: readonly Shift[];
  cashDrawerTransactions: readonly CashDrawerTransaction[];
}): FullReconciliationReport {
  const {
    journalEntries,
    sales,
    refunds,
    purchases,
    products,
    fifoLots,
    movements,
    shifts,
    cashDrawerTransactions,
  } = params;

  const tb = buildTrialBalance(journalEntries);
  const tbMap = new Map(tb.rows.map((r) => [r.accountCode, r.netBalance]));

  // Stock Valuations
  const stockFifoValue = roundHalfAwayFromZero(
    fifoLots.reduce(
      (acc, l) => acc + Math.max(0, Number(l.qtyRemaining) || 0) * Math.max(0, Number(l.unitCost) || 0),
      0,
    ),
  );
  const stockProductLastCostValue = roundHalfAwayFromZero(
    products.reduce(
      (acc, p) => acc + Math.max(0, Number(p.stock) || 0) * Math.max(0, Number(p.lastCost) || 0),
      0,
    ),
  );
  const stockMovementNetValue = roundHalfAwayFromZero(
    movements.reduce(
      (acc, m) => acc + (Number(m.qtyChange) || 0) * Math.max(0, Number(m.unitCost) || 0),
      0,
    ),
  );
  const glInventoryBalance = tbMap.get('1300') ?? 0;

  // Sales Subledger Totals (active completed / partial_refund / refunded net of voids)
  let salesNetCollected = 0;
  let salesTaxCollected = 0;
  let salesTotalCogs = 0;
  for (const s of sales) {
    if (s.status === 'voided') continue;
    const net = Math.max(0, roundHalfAwayFromZero(s.total - (s.refundedAmount || 0)));
    const ratio = s.total > 0 ? net / s.total : 0;
    salesNetCollected += net;
    salesTaxCollected += roundHalfAwayFromZero((s.taxAmount || 0) * ratio);
    salesTotalCogs += roundHalfAwayFromZero(s.totalCogs || 0);
  }

  // Purchase Subledger Unpaid AP
  const purchaseOpenAp = roundHalfAwayFromZero(
    purchases
      .filter((p) => p.status !== 'cancelled')
      .reduce((acc, p) => acc + Math.max(0, (Number(p.total) || 0) - (Number(p.paidAmount) || 0)), 0),
  );

  // Shifts / Z-Reports vs Cash Drawer Ledger
  const closedShifts = shifts.filter((s) => s.status === 'closed');
  const shiftExpectedCashSum = roundHalfAwayFromZero(
    closedShifts.reduce((acc, s) => acc + Math.max(0, Number(s.expectedCash) || 0), 0),
  );
  const shiftActualCashSum = roundHalfAwayFromZero(
    closedShifts.reduce((acc, s) => acc + Math.max(0, Number(s.actualCash ?? s.expectedCash) || 0), 0),
  );
  const shiftVarianceSum = shiftActualCashSum - shiftExpectedCashSum;

  const drawerNetSum = roundHalfAwayFromZero(
    cashDrawerTransactions.reduce((acc, tx) => {
      const amt = Math.max(0, Number(tx.amount) || 0);
      return acc + (tx.direction === 'in' ? amt : -amt);
    }, 0),
  );

  const shiftDrawerSum = roundHalfAwayFromZero(
    shifts.reduce(
      (acc, s) =>
        acc +
        (Number(s.payInTotal) || 0) -
        (Number(s.payOutSupplierCash) || 0) -
        (Number(s.payOutExpensesCash) || 0) -
        (Number(s.payOutOtherCash) || 0),
      0,
    ),
  );

  const glHasEntries = journalEntries.length > 0;
  const glSalesNet =
    (tbMap.get('4010') ?? 0) - (tbMap.get('4020') ?? 0) - (tbMap.get('4030') ?? 0) + (tbMap.get('2100') ?? 0);
  const glTaxPayable = tbMap.get('2100') ?? 0;
  const glApBalance = tbMap.get('2010') ?? 0;
  const glCashOverShort = tbMap.get('5030') ?? 0;

  // Refund subledger check
  const refundDocTotal = roundHalfAwayFromZero(
    refunds.reduce((acc, r) => acc + Math.max(0, Number(r.refundAmount) || 0), 0),
  );
  const saleRefundedSum = roundHalfAwayFromZero(
    sales
      .filter((s) => s.status !== 'voided')
      .reduce((acc, s) => acc + Math.max(0, Number(s.refundedAmount) || 0), 0),
  );

  const checks: ReconciliationCheckItem[] = [
    {
      id: 'gl_balance',
      label: 'General Ledger Trial Balance (DR = CR)',
      leftLabel: 'Total Debits',
      leftValue: tb.totalDebit,
      rightLabel: 'Total Credits',
      rightValue: tb.totalCredit,
      diff: tb.totalDebit - tb.totalCredit,
      status: tb.totalDebit === tb.totalCredit && tb.unbalancedEntries.length === 0 ? 'balanced' : 'mismatch',
      explanation:
        tb.unbalancedEntries.length > 0
          ? `${tb.unbalancedEntries.length} unbalanced journal entry(s) detected.`
          : glHasEntries
            ? 'Every posted journal entry balances exactly.'
            : 'No GL journal entries posted yet — new transactions post automatically.',
    },
    {
      id: 'refund_subledger',
      label: 'Refund Ledger vs. Sales Refunded Totals',
      leftLabel: 'Refund Docs Total',
      leftValue: refundDocTotal,
      rightLabel: 'Sales.refundedAmount Sum',
      rightValue: saleRefundedSum,
      diff: refundDocTotal - saleRefundedSum,
      status: refundDocTotal === saleRefundedSum ? 'balanced' : 'mismatch',
      explanation:
        refundDocTotal === saleRefundedSum
          ? 'Immutable refund docs match invoice refundedAmount totals.'
          : 'Mismatch between refund records and invoice refundedAmount fields.',
    },
    {
      id: 'drawer_vs_shifts',
      label: 'Cash Drawer Ledger vs. Shift Pay-In/Out',
      leftLabel: 'Drawer Tx Net',
      leftValue: drawerNetSum,
      rightLabel: 'Shift PayIn−PayOut',
      rightValue: shiftDrawerSum,
      diff: drawerNetSum - shiftDrawerSum,
      status: drawerNetSum === shiftDrawerSum ? 'balanced' : 'mismatch',
      explanation:
        drawerNetSum === shiftDrawerSum
          ? 'Immutable cash drawer transactions reconcile with shift totals.'
          : 'Shift drawer counters differ from immutable cashDrawerTransactions log.',
    },
    {
      id: 'stock_fifo_vs_product',
      label: 'FIFO Lot Valuation vs. Product Stock × Last Cost',
      leftLabel: 'Open FIFO Lots',
      leftValue: stockFifoValue,
      rightLabel: 'Stock × Last Cost',
      rightValue: stockProductLastCostValue,
      diff: stockFifoValue - stockProductLastCostValue,
      status: stockFifoValue === stockProductLastCostValue ? 'balanced' : 'info',
      explanation:
        stockFifoValue === stockProductLastCostValue
          ? 'Open FIFO cost layers match current product last-cost valuation.'
          : 'Expected when multiple purchase lots have different unit costs (FIFO vs. last cost).',
    },
    {
      id: 'stock_fifo_vs_movements',
      label: 'FIFO Lot Valuation vs. Movement Ledger Net Value',
      leftLabel: 'Open FIFO Lots',
      leftValue: stockFifoValue,
      rightLabel: 'Movement Ledger Net',
      rightValue: stockMovementNetValue,
      diff: stockFifoValue - stockMovementNetValue,
      status: Math.abs(stockFifoValue - stockMovementNetValue) <= 1 ? 'balanced' : 'mismatch',
      explanation:
        Math.abs(stockFifoValue - stockMovementNetValue) <= 1
          ? 'FIFO cost layers reconcile with cumulative stock movements.'
          : 'Inventory movements net value differs from remaining FIFO lots — inspect Inventory & FIFO.',
    },
    {
      id: 'gl_vs_sales',
      label: 'Sales Subledger Net vs. GL Revenue + Tax',
      leftLabel: 'Net Sales (inc. Tax)',
      leftValue: salesNetCollected,
      rightLabel: 'GL Net Rev + Tax',
      rightValue: glSalesNet,
      diff: salesNetCollected - glSalesNet,
      status: !glHasEntries ? 'info' : salesNetCollected === glSalesNet ? 'balanced' : 'mismatch',
      explanation: !glHasEntries
        ? 'Historical sales predate GL posting; new sales post balanced GL entries automatically.'
        : salesNetCollected === glSalesNet
          ? 'GL revenue/discounts/returns/tax reconcile with active sales invoices.'
          : 'Gap indicates pre-GL historical invoices or missing reversal entries.',
    },
    {
      id: 'gl_vs_tax',
      label: 'Output Tax Subledger vs. GL Tax Payable (2100)',
      leftLabel: 'Sales Tax Collected',
      leftValue: salesTaxCollected,
      rightLabel: 'GL 2100 Balance',
      rightValue: glTaxPayable,
      diff: salesTaxCollected - glTaxPayable,
      status: !glHasEntries ? 'info' : salesTaxCollected === glTaxPayable ? 'balanced' : 'mismatch',
      explanation: !glHasEntries
        ? 'No GL tax entries posted yet.'
        : salesTaxCollected === glTaxPayable
          ? 'Tax payable liability matches net sales tax collected.'
          : 'Check for historical pre-GL invoices or tax-inclusive rounding adjustments.',
    },
    {
      id: 'gl_vs_inventory',
      label: 'FIFO Inventory Asset vs. GL Inventory (1300)',
      leftLabel: 'FIFO Lot Value',
      leftValue: stockFifoValue,
      rightLabel: 'GL 1300 Balance',
      rightValue: glInventoryBalance,
      diff: stockFifoValue - glInventoryBalance,
      status: !glHasEntries ? 'info' : stockFifoValue === glInventoryBalance ? 'balanced' : 'mismatch',
      explanation: !glHasEntries
        ? 'Opening stock predates GL posting; future GRNs, sales, refunds, and adjustments post to 1300.'
        : stockFifoValue === glInventoryBalance
          ? 'GL Inventory asset matches FIFO cost layers.'
          : 'Gap reflects opening/historical inventory layers created prior to GL enablement.',
    },
    {
      id: 'gl_vs_ap',
      label: 'Open Supplier Payables vs. GL AP (2010)',
      leftLabel: 'Unpaid GRN/PO Total',
      leftValue: purchaseOpenAp,
      rightLabel: 'GL 2010 Balance',
      rightValue: glApBalance,
      diff: purchaseOpenAp - glApBalance,
      status: !glHasEntries ? 'info' : purchaseOpenAp === glApBalance ? 'balanced' : 'mismatch',
      explanation: !glHasEntries
        ? 'No GL AP postings yet.'
        : purchaseOpenAp === glApBalance
          ? 'Accounts Payable matches unpaid supplier purchase orders.'
          : 'Gap reflects historical POs/payments predating GL posting.',
    },
    {
      id: 'zreport_variance',
      label: 'Z-Report Cash Variance vs. GL Cash Over/Short (5030)',
      leftLabel: 'Closed Shift Variance',
      leftValue: -shiftVarianceSum,
      rightLabel: 'GL 5030 Net Debit',
      rightValue: glCashOverShort,
      diff: -shiftVarianceSum - glCashOverShort,
      status: !glHasEntries
        ? 'info'
        : -shiftVarianceSum === glCashOverShort
          ? 'balanced'
          : 'mismatch',
      explanation:
        shiftVarianceSum === 0
          ? 'All closed shifts balanced with zero cash over/short variance.'
          : 'Net debit on 5030 represents shortage; negative represents overage.',
    },
  ];

  const mismatchCount = checks.filter((c) => c.status === 'mismatch').length;

  return {
    trialBalance: tb.rows,
    glTotalDebit: tb.totalDebit,
    glTotalCredit: tb.totalCredit,
    glImbalance: tb.totalDebit - tb.totalCredit,
    unbalancedEntries: tb.unbalancedEntries,
    checks,
    mismatchCount,
    stockFifoValue,
    stockProductLastCostValue,
    stockMovementNetValue,
    glInventoryBalance,
    salesNetCollected,
    salesTaxCollected,
    salesTotalCogs,
    shiftExpectedCashSum,
    shiftActualCashSum,
    shiftVarianceSum,
    drawerNetSum,
  };
}
