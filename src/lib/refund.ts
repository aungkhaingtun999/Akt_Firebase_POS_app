import { generateIdempotencyKey, toSafeDocId } from './resilience';
import type { Refund, RefundItem, Sale, SaleStatus } from '../types/erp';

export interface RefundableLine {
  productId: string;
  name: string;
  sku: string;
  soldQty: number;
  alreadyRefundedQty: number;
  alreadyRestockedQty: number;
  remainingQty: number;
  /** Net per-unit selling price before order-level tax/discount adjustments. */
  unitPrice: number;
  /** Weighted average unit COGS across original invoice lines for this SKU. */
  unitCogs: number;
  /** Sum of lineTotal across all invoice lines for this SKU. */
  grossLineTotal: number;
}

export interface SaleRefundState {
  saleId: string;
  invoiceNo: string;
  status: SaleStatus;
  saleTotal: number;
  saleTaxAmount: number;
  liveRefundedAmount: number;
  priorRefundSum: number;
  effectiveRefundedAmount: number;
  remainingAmount: number;
  isTerminal: boolean;
  canRefund: boolean;
  totalSoldQty: number;
  totalAlreadyRefundedQty: number;
  totalRemainingQty: number;
  hasRefundHistoryMismatch: boolean;
  /** Sum of all original item lineTotal values (used to detect bill-level discount/tax). */
  linesGrossSum: number;
  lines: RefundableLine[];
  lineMap: Map<string, RefundableLine>;
}

export interface ComputedRefundPlan {
  items: RefundItem[];
  totalRefund: number;
  taxPortion: number;
  netRevenuePortion: number;
  isFullRemainingReturn: boolean;
  newRefundedAmount: number;
  newStatus: 'partial_refund' | 'refunded';
  qtyByProduct: Map<string, number>;
  nextRefundedQtyByProduct: Record<string, number>;
}

function safeNonNegInt(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.floor(n);
}

function safeNonNegMoney(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round(n);
}

/**
 * Generates a safe, deterministic Firestore document ID for a refund transaction.
 */
export function resolveRefundDocId(idempotencyKey?: string): {
  idempotencyKey: string;
  refundDocId: string;
} {
  const key = idempotencyKey?.trim()
    ? idempotencyKey.trim().slice(0, 120)
    : generateIdempotencyKey('ref');
  return {
    idempotencyKey: key,
    refundDocId: toSafeDocId(key, 'ref'),
  };
}

/**
 * Computes remaining refundable amount and per-SKU quantities for a sale,
 * aggregating duplicate SKU lines and accounting for all prior refunds on that sale.
 */
export function computeSaleRefundState(
  sale: Pick<Sale, 'id' | 'invoiceNo' | 'status' | 'total' | 'refundedAmount' | 'items'> & {
    taxAmount?: number;
    refundedQtyByProduct?: Record<string, number>;
  },
  priorRefunds: readonly Pick<Refund, 'saleId' | 'items' | 'refundAmount' | 'restock'>[] = [],
): SaleRefundState {
  const saleTotal = safeNonNegMoney(sale.total);
  const saleTaxAmount = Math.min(saleTotal, safeNonNegMoney(sale.taxAmount));
  const liveRefundedAmount = safeNonNegMoney(sale.refundedAmount);

  const matchingRefunds = priorRefunds.filter((r) => r.saleId === sale.id);
  const priorRefundSum = matchingRefunds.reduce(
    (acc, r) => acc + safeNonNegMoney(r.refundAmount),
    0,
  );

  const refundedQtyByProduct = new Map<string, number>();
  const restockedQtyByProduct = new Map<string, number>();
  let totalRefundDocQty = 0;
  for (const refund of matchingRefunds) {
    if (!Array.isArray(refund.items)) continue;
    for (const ri of refund.items) {
      if (!ri?.productId) continue;
      const q = safeNonNegInt(ri.qty);
      if (q <= 0) continue;
      refundedQtyByProduct.set(ri.productId, (refundedQtyByProduct.get(ri.productId) ?? 0) + q);
      totalRefundDocQty += q;
      if (refund.restock) {
        restockedQtyByProduct.set(
          ri.productId,
          (restockedQtyByProduct.get(ri.productId) ?? 0) + q,
        );
      }
    }
  }

  // Merge strongly consistent per-SKU counts persisted directly on the Sale doc
  const saleDocRefundedQtyByProduct = new Map<string, number>();
  let totalSaleDocRefundedQty = 0;
  if (sale.refundedQtyByProduct && typeof sale.refundedQtyByProduct === 'object') {
    for (const [pid, rawQty] of Object.entries(sale.refundedQtyByProduct)) {
      if (!pid) continue;
      const q = safeNonNegInt(rawQty);
      if (q <= 0) continue;
      saleDocRefundedQtyByProduct.set(pid, q);
      totalSaleDocRefundedQty += q;
    }
  }

  // Aggregate duplicate productId lines on the original invoice
  const lineAgg = new Map<
    string,
    {
      productId: string;
      name: string;
      sku: string;
      soldQty: number;
      grossLineTotal: number;
      totalLineCogs: number;
      fallbackUnitPrice: number;
      fallbackUnitCogs: number;
    }
  >();

  let linesGrossSum = 0;
  for (const item of sale.items ?? []) {
    if (!item?.productId) continue;
    const qty = safeNonNegInt(item.qty);
    const lineTotal = safeNonNegMoney(item.lineTotal);
    const lineCogs = safeNonNegMoney(item.lineCogs) || qty * safeNonNegMoney(item.unitCogs);
    linesGrossSum += lineTotal;

    const existing = lineAgg.get(item.productId);
    if (existing) {
      existing.soldQty += qty;
      existing.grossLineTotal += lineTotal;
      existing.totalLineCogs += lineCogs;
    } else {
      lineAgg.set(item.productId, {
        productId: item.productId,
        name: item.name || item.productId,
        sku: item.sku || '',
        soldQty: qty,
        grossLineTotal: lineTotal,
        totalLineCogs: lineCogs,
        fallbackUnitPrice: safeNonNegMoney(item.unitPrice),
        fallbackUnitCogs: safeNonNegMoney(item.unitCogs),
      });
    }
  }

  const lines: RefundableLine[] = [];
  const lineMap = new Map<string, RefundableLine>();
  let totalSoldQty = 0;
  let totalAlreadyRefundedQty = 0;
  let totalRemainingQty = 0;

  for (const agg of lineAgg.values()) {
    const docQty = refundedQtyByProduct.get(agg.productId) ?? 0;
    const saleMapQty = saleDocRefundedQtyByProduct.get(agg.productId) ?? 0;
    const alreadyRefundedQty = Math.max(docQty, saleMapQty);
    const alreadyRestockedQty = restockedQtyByProduct.get(agg.productId) ?? 0;
    const remainingQty = Math.max(0, agg.soldQty - alreadyRefundedQty);
    const unitPrice =
      agg.soldQty > 0 ? agg.grossLineTotal / agg.soldQty : agg.fallbackUnitPrice;
    const unitCogs =
      agg.soldQty > 0 ? agg.totalLineCogs / agg.soldQty : agg.fallbackUnitCogs;

    const line: RefundableLine = {
      productId: agg.productId,
      name: agg.name,
      sku: agg.sku,
      soldQty: agg.soldQty,
      alreadyRefundedQty,
      alreadyRestockedQty,
      remainingQty,
      unitPrice,
      unitCogs,
      grossLineTotal: agg.grossLineTotal,
    };
    lines.push(line);
    lineMap.set(line.productId, line);
    totalSoldQty += agg.soldQty;
    totalAlreadyRefundedQty += Math.min(agg.soldQty, alreadyRefundedQty);
    totalRemainingQty += remainingQty;
  }

  const effectiveRefundedAmount = Math.max(liveRefundedAmount, priorRefundSum);
  const remainingAmount = Math.max(0, saleTotal - effectiveRefundedAmount);
  const isTerminal = sale.status === 'refunded' || sale.status === 'voided';
  // Detect missing prior refund records when sale.refundedAmount shows money already refunded
  // that neither loaded refund docs nor the authoritative sale.refundedQtyByProduct map explain.
  const hasRefundHistoryMismatch =
    !isTerminal &&
    liveRefundedAmount > priorRefundSum &&
    totalSaleDocRefundedQty <= totalRefundDocQty;
  const canRefund =
    !isTerminal && !hasRefundHistoryMismatch && remainingAmount > 0 && totalRemainingQty > 0;

  return {
    saleId: sale.id,
    invoiceNo: sale.invoiceNo,
    status: sale.status,
    saleTotal,
    saleTaxAmount,
    liveRefundedAmount,
    priorRefundSum,
    effectiveRefundedAmount,
    remainingAmount,
    isTerminal,
    canRefund,
    totalSoldQty,
    totalAlreadyRefundedQty,
    totalRemainingQty,
    hasRefundHistoryMismatch,
    linesGrossSum,
    lines,
    lineMap,
  };
}

/**
 * Reconciles line refund amounts so total equals targetTotal exactly (non-negative integers).
 */
function reconcileItemAmountsToTarget(items: RefundItem[], targetTotal: number): RefundItem[] {
  const safeTarget = Math.max(0, Math.round(targetTotal));
  if (items.length === 0) return [];
  const rawSum = items.reduce((acc, i) => acc + Math.max(0, Math.round(i.amount)), 0);
  if (rawSum === safeTarget) {
    return items.map((i) => ({ ...i, amount: Math.max(0, Math.round(i.amount)) }));
  }

  if (rawSum <= 0) {
    const qtySum = items.reduce((acc, i) => acc + i.qty, 0);
    let allocated = 0;
    return items.map((item, idx) => {
      const amount =
        idx === items.length - 1
          ? Math.max(0, safeTarget - allocated)
          : Math.round((safeTarget * item.qty) / Math.max(1, qtySum));
      allocated += amount;
      return {
        ...item,
        unitPrice: item.qty > 0 ? Math.round(amount / item.qty) : 0,
        amount,
      };
    });
  }

  let allocated = 0;
  return items.map((item, idx) => {
    const base = Math.max(0, Math.round(item.amount));
    const amount =
      idx === items.length - 1
        ? Math.max(0, safeTarget - allocated)
        : Math.max(0, Math.round((base * safeTarget) / rawSum));
    allocated += amount;
    return {
      ...item,
      unitPrice: item.qty > 0 ? Math.round(amount / item.qty) : item.unitPrice,
      amount,
    };
  });
}

/**
 * Builds an exact, validated refund plan from desired quantities per productId.
 * Reconciles bill-level tax/discount/rounding so returning all remaining units
 * always equals remainingAmount and cleanly transitions the invoice to 'refunded'.
 */
export function buildRefundPlanFromQuantities(
  state: SaleRefundState,
  requestedQtyByProduct: Record<string, number>,
): ComputedRefundPlan | null {
  if (!state.canRefund) return null;

  const billDiscountFactor =
    state.linesGrossSum > 0 && state.saleTotal < state.linesGrossSum
      ? state.saleTotal / state.linesGrossSum
      : 1;

  const rawItems: RefundItem[] = [];
  const qtyByProduct = new Map<string, number>();

  for (const line of state.lines) {
    const rawQty = requestedQtyByProduct[line.productId] ?? 0;
    const clampedQty = Math.min(line.remainingQty, safeNonNegInt(rawQty));
    if (clampedQty <= 0) continue;

    const effectiveUnit = line.unitPrice * billDiscountFactor;
    rawItems.push({
      productId: line.productId,
      name: line.name,
      qty: clampedQty,
      unitPrice: Math.round(effectiveUnit),
      amount: Math.round(clampedQty * effectiveUnit),
    });
    qtyByProduct.set(line.productId, clampedQty);
  }

  if (rawItems.length === 0) return null;

  const isFullRemainingReturn = state.lines.every((line) => {
    const q = qtyByProduct.get(line.productId) ?? 0;
    return q === line.remainingQty;
  });

  const rawTotal = rawItems.reduce((acc, i) => acc + i.amount, 0);
  const items = isFullRemainingReturn
    ? reconcileItemAmountsToTarget(rawItems, state.remainingAmount)
    : rawTotal > state.remainingAmount
      ? reconcileItemAmountsToTarget(rawItems, state.remainingAmount)
      : rawItems;

  const totalRefund = items.reduce((acc, i) => acc + i.amount, 0);
  if (totalRefund <= 0) return null;

  const newRefundedAmount = Math.min(
    state.saleTotal,
    state.effectiveRefundedAmount + totalRefund,
  );
  const newStatus: 'partial_refund' | 'refunded' =
    newRefundedAmount >= state.saleTotal ? 'refunded' : 'partial_refund';

  const taxPortion =
    state.saleTotal > 0 && state.saleTaxAmount > 0
      ? Math.min(totalRefund, Math.round((state.saleTaxAmount * totalRefund) / state.saleTotal))
      : 0;
  const netRevenuePortion = Math.max(0, totalRefund - taxPortion);

  const nextRefundedQtyByProduct: Record<string, number> = {};
  for (const line of state.lines) {
    const nextQty = Math.min(
      line.soldQty,
      line.alreadyRefundedQty + (qtyByProduct.get(line.productId) ?? 0),
    );
    if (nextQty > 0) nextRefundedQtyByProduct[line.productId] = nextQty;
  }

  return {
    items,
    totalRefund,
    taxPortion,
    netRevenuePortion,
    isFullRemainingReturn,
    newRefundedAmount,
    newStatus,
    qtyByProduct,
    nextRefundedQtyByProduct,
  };
}

/**
 * Strictly validates an incoming refund submission against the live server sale state
 * and all previously committed refunds for that sale. Throws on any duplicate/over-refund.
 */
export function validateRefundSubmission(
  state: SaleRefundState,
  requestedItems: readonly RefundItem[],
): ComputedRefundPlan {
  if (state.isTerminal) {
    throw new Error(`Sale ${state.invoiceNo} has already been ${state.status}.`);
  }
  if (state.hasRefundHistoryMismatch) {
    throw new Error(
      `Cannot verify previously refunded item quantities for ${state.invoiceNo} (invoice shows ${state.liveRefundedAmount} refunded vs ${state.priorRefundSum} in loaded refund history). Refresh online and try again.`,
    );
  }
  if (state.remainingAmount <= 0) {
    throw new Error(`Sale ${state.invoiceNo} has already been fully refunded.`);
  }
  if (state.totalRemainingQty <= 0) {
    throw new Error(`All items on sale ${state.invoiceNo} have already been refunded.`);
  }
  if (!Array.isArray(requestedItems) || requestedItems.length === 0) {
    throw new Error('Select at least one item to refund.');
  }

  // Aggregate duplicate productId entries in the request itself
  const merged = new Map<
    string,
    { productId: string; name: string; qty: number; amount: number }
  >();
  for (const raw of requestedItems) {
    if (!raw?.productId) {
      throw new Error('Refund item is missing a product identifier.');
    }
    const rawQtyNum = Number(raw.qty);
    if (!Number.isFinite(rawQtyNum) || !Number.isInteger(rawQtyNum) || rawQtyNum <= 0) {
      throw new Error(`Invalid refund quantity for "${raw.name || raw.productId}".`);
    }
    const rawAmtNum = Number(raw.amount);
    if (!Number.isFinite(rawAmtNum) || rawAmtNum < 0) {
      throw new Error(`Invalid refund amount for "${raw.name || raw.productId}".`);
    }
    const amt = Math.round(rawAmtNum);
    const prev = merged.get(raw.productId);
    if (prev) {
      prev.qty += rawQtyNum;
      prev.amount += amt;
    } else {
      merged.set(raw.productId, {
        productId: raw.productId,
        name: raw.name || raw.productId,
        qty: rawQtyNum,
        amount: amt,
      });
    }
  }

  const normalizedItems: RefundItem[] = [];
  const qtyByProduct = new Map<string, number>();

  for (const entry of merged.values()) {
    const line = state.lineMap.get(entry.productId);
    if (!line) {
      throw new Error(`Product "${entry.name}" does not belong to sale ${state.invoiceNo}.`);
    }
    if (line.remainingQty <= 0) {
      throw new Error(`"${line.name}" on ${state.invoiceNo} has already been fully refunded.`);
    }
    if (entry.qty > line.remainingQty) {
      throw new Error(
        `Cannot refund ${entry.qty} of "${line.name}". Only ${line.remainingQty} remaining refundable.`,
      );
    }
    qtyByProduct.set(entry.productId, entry.qty);
    normalizedItems.push({
      productId: entry.productId,
      name: line.name.slice(0, 140),
      qty: entry.qty,
      unitPrice: entry.qty > 0 ? Math.round(entry.amount / entry.qty) : Math.round(line.unitPrice),
      amount: entry.amount,
    });
  }

  const totalRefund = normalizedItems.reduce((acc, i) => acc + i.amount, 0);
  if (totalRefund <= 0) {
    throw new Error('Refund amount must be greater than zero.');
  }
  if (totalRefund > state.remainingAmount) {
    throw new Error(
      `Refund amount (${totalRefund}) exceeds remaining refundable balance (${state.remainingAmount}) on ${state.invoiceNo}.`,
    );
  }

  const isFullRemainingReturn = state.lines.every(
    (line) => (qtyByProduct.get(line.productId) ?? 0) === line.remainingQty,
  );

  // If refunding all remaining units but amount is still slightly under due to tax/rounding,
  // keep the exact submitted amount (never silently inflate); otherwise transition when balance hits 0.
  const newRefundedAmount = state.effectiveRefundedAmount + totalRefund;
  if (newRefundedAmount <= state.liveRefundedAmount) {
    throw new Error(`Refund state for ${state.invoiceNo} is out of date. Please refresh and try again.`);
  }
  if (newRefundedAmount > state.saleTotal) {
    throw new Error(
      `Cumulative refund (${newRefundedAmount}) cannot exceed sale total (${state.saleTotal}).`,
    );
  }

  const newStatus: 'partial_refund' | 'refunded' =
    newRefundedAmount >= state.saleTotal ? 'refunded' : 'partial_refund';

  const taxPortion =
    state.saleTotal > 0 && state.saleTaxAmount > 0
      ? Math.min(totalRefund, Math.round((state.saleTaxAmount * totalRefund) / state.saleTotal))
      : 0;
  const netRevenuePortion = Math.max(0, totalRefund - taxPortion);

  const nextRefundedQtyByProduct: Record<string, number> = {};
  for (const line of state.lines) {
    const nextQty = Math.min(
      line.soldQty,
      line.alreadyRefundedQty + (qtyByProduct.get(line.productId) ?? 0),
    );
    if (nextQty > 0) nextRefundedQtyByProduct[line.productId] = nextQty;
  }

  return {
    items: normalizedItems,
    totalRefund,
    taxPortion,
    netRevenuePortion,
    isFullRemainingReturn,
    newRefundedAmount,
    newStatus,
    qtyByProduct,
    nextRefundedQtyByProduct,
  };
}

/**
 * Computes remaining un-restocked quantities per productId when voiding a sale
 * so a void after a partial refund never double-restocks previously returned items.
 */
export function computeRemainingRestockLines(
  sale: Pick<Sale, 'id' | 'invoiceNo' | 'status' | 'total' | 'refundedAmount' | 'items'>,
  priorRefunds: readonly Pick<Refund, 'saleId' | 'items' | 'refundAmount' | 'restock'>[] = [],
): Array<{ productId: string; name: string; qty: number; unitCost: number }> {
  const state = computeSaleRefundState(sale, priorRefunds);
  const out: Array<{ productId: string; name: string; qty: number; unitCost: number }> = [];
  for (const line of state.lines) {
    const qtyToRestock = Math.max(0, line.soldQty - line.alreadyRestockedQty);
    if (qtyToRestock <= 0) continue;
    out.push({
      productId: line.productId,
      name: line.name,
      qty: qtyToRestock,
      unitCost: Math.max(0, line.unitCogs),
    });
  }
  return out;
}
