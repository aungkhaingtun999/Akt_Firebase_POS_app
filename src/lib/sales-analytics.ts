import {
  computeSaleLineDiscountTotal,
  inferSaleTaxRate,
  inferSaleTaxableAmount,
} from './discount-tax';
import type { Category, Product, Sale, Shift } from '../types/erp';

export interface SalesSummaryMetrics {
  grossBeforeDiscounts: number;
  grossAfterDiscounts: number;
  lineDiscountTotal: number;
  orderDiscountTotal: number;
  totalDiscount: number;
  effectiveDiscountPct: number;
  totalTax: number;
  effectiveTaxRatePct: number;
  grandTotal: number;
  refundCount: number;
  refundTotal: number;
  voidCount: number;
  voidTotal: number;
  netSales: number;
  transactionCount: number;
  averageTransactionValue: number;
  discountedCount: number;
  taxableSales: number;
  nonTaxableSales: number;
  taxExemptSales: number;
  taxExemptCount: number;
}

export interface ComparisonDelta {
  key: string;
  label: string;
  current: number;
  previous: number;
  delta: number;
  deltaPct: number | null;
  isCurrency: boolean;
  /** True when an increase is favorable (e.g. revenue), false for voids/refunds/discounts. */
  positiveIsGood: boolean;
}

export interface CategorySalesRow {
  categoryId: string;
  category: string;
  qty: number;
  grossSales: number;
  discounts: number;
  netSales: number;
  cogs: number;
  profit: number;
  marginPct: number;
  sharePct: number;
}

export interface CashierSalesRow {
  key: string;
  cashierName: string;
  cashierEmail: string;
  transactions: number;
  grossSales: number;
  discounts: number;
  tax: number;
  refunds: number;
  voidCount: number;
  voidTotal: number;
  netSales: number;
  avgTicket: number;
  discountRatePct: number;
}

export interface HourlySalesRow {
  hour: number;
  label: string;
  transactions: number;
  grossSales: number;
  discounts: number;
  tax: number;
  refunds: number;
  netSales: number;
}

export interface MonthlySalesRow {
  month: string;
  transactions: number;
  grossSales: number;
  discounts: number;
  tax: number;
  refunds: number;
  voidCount: number;
  netSales: number;
  avgTicket: number;
  taxableSales: number;
  nonTaxableSales: number;
}

export interface DailyDetailSalesRow {
  date: string;
  transactions: number;
  grossSales: number;
  discounts: number;
  tax: number;
  refunds: number;
  voidCount: number;
  netSales: number;
  avgTicket: number;
  taxableSales: number;
  nonTaxableSales: number;
}

function roundMoney(v: number): number {
  return Math.round(Number.isFinite(v) ? v : 0);
}

function roundPct(v: number): number {
  return Math.round((Number.isFinite(v) ? v : 0) * 100) / 100;
}

function extractSaleMs(sale: Sale): number {
  const ts = sale.createdAt;
  if (ts && typeof ts === 'object' && 'seconds' in ts) {
    const sec = Number((ts as { seconds: number }).seconds);
    if (Number.isFinite(sec) && sec > 0) return sec * 1000;
  }
  if (typeof ts === 'number' && Number.isFinite(ts) && ts > 0) return ts;
  return 0;
}

function parseIsoDateLocal(iso: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Number.isNaN(d.getTime()) ? null : d;
}

function formatIsoDateLocal(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(
    d.getDate(),
  ).padStart(2, '0')}`;
}

/**
 * Returns the immediately preceding date range of the exact same length (in days).
 * Returns null for open-ended / all-time windows.
 */
export function getPreviousPeriodBounds(
  from: string,
  to: string,
): { from: string; to: string; days: number; label: string } | null {
  if (!from || !to || from === '0000-01-01' || to === '9999-12-31') return null;
  const start = parseIsoDateLocal(from);
  const end = parseIsoDateLocal(to);
  if (!start || !end || end.getTime() < start.getTime()) return null;

  const dayMs = 24 * 60 * 60 * 1000;
  const days = Math.round((end.getTime() - start.getTime()) / dayMs) + 1;
  const prevEnd = new Date(start.getTime() - dayMs);
  const prevStart = new Date(prevEnd.getTime() - (days - 1) * dayMs);
  const pFrom = formatIsoDateLocal(prevStart);
  const pTo = formatIsoDateLocal(prevEnd);
  return {
    from: pFrom,
    to: pTo,
    days,
    label: days === 1 ? pFrom : `${pFrom} to ${pTo}`,
  };
}

/**
 * Computes full sales summary metrics over ALL sales in a period (including voided rows
 * so void counts and totals are accounted for accurately).
 */
export function computeSalesSummaryMetrics(allSalesInRange: Sale[]): SalesSummaryMetrics {
  let grossBeforeDiscounts = 0;
  let grossAfterDiscounts = 0;
  let lineDiscountTotal = 0;
  let orderDiscountTotal = 0;
  let totalTax = 0;
  let grandTotal = 0;
  let refundCount = 0;
  let refundTotal = 0;
  let voidCount = 0;
  let voidTotal = 0;
  let transactionCount = 0;
  let discountedCount = 0;
  let taxableSales = 0;
  let nonTaxableSales = 0;
  let taxExemptSales = 0;
  let taxExemptCount = 0;

  for (const s of allSalesInRange) {
    if (s.status === 'voided') {
      voidCount += 1;
      voidTotal += roundMoney(s.total);
      continue;
    }

    transactionCount += 1;
    const lineDisc = computeSaleLineDiscountTotal(s);
    const orderDisc = Math.max(0, roundMoney(s.discountAmount));
    const subtotal = Math.max(0, roundMoney(s.subtotal));
    const total = Math.max(0, roundMoney(s.total));
    const tax = Math.max(0, roundMoney(s.taxAmount));
    const refunded = Math.max(0, roundMoney(s.refundedAmount));

    grossBeforeDiscounts += subtotal + lineDisc;
    grossAfterDiscounts += Math.max(0, subtotal - orderDisc);
    lineDiscountTotal += lineDisc;
    orderDiscountTotal += orderDisc;
    totalTax += tax;
    grandTotal += total;

    if (lineDisc + orderDisc > 0) discountedCount += 1;
    if (refunded > 0 || s.status === 'refunded' || s.status === 'partial_refund') {
      refundCount += 1;
      refundTotal += refunded;
    }

    const rate = inferSaleTaxRate(s);
    const netExOrderDisc = Math.max(0, subtotal - orderDisc);
    if (s.taxExempt) {
      taxExemptCount += 1;
      taxExemptSales += netExOrderDisc;
      nonTaxableSales += netExOrderDisc;
    } else if (tax > 0 || rate > 0) {
      taxableSales += inferSaleTaxableAmount(s);
    } else {
      nonTaxableSales += netExOrderDisc;
    }
  }

  const totalDiscount = lineDiscountTotal + orderDiscountTotal;
  const netSales = grandTotal - refundTotal;
  const averageTransactionValue = transactionCount > 0 ? roundMoney(grandTotal / transactionCount) : 0;
  const effectiveDiscountPct =
    grossBeforeDiscounts > 0 ? roundPct((totalDiscount / grossBeforeDiscounts) * 100) : 0;
  const effectiveTaxRatePct = taxableSales > 0 ? roundPct((totalTax / taxableSales) * 100) : 0;

  return {
    grossBeforeDiscounts,
    grossAfterDiscounts,
    lineDiscountTotal,
    orderDiscountTotal,
    totalDiscount,
    effectiveDiscountPct,
    totalTax,
    effectiveTaxRatePct,
    grandTotal,
    refundCount,
    refundTotal,
    voidCount,
    voidTotal,
    netSales,
    transactionCount,
    averageTransactionValue,
    discountedCount,
    taxableSales,
    nonTaxableSales,
    taxExemptSales,
    taxExemptCount,
  };
}

export function computePeriodComparison(
  current: SalesSummaryMetrics,
  previous: SalesSummaryMetrics,
): ComparisonDelta[] {
  const row = (
    key: string,
    label: string,
    cur: number,
    prev: number,
    isCurrency: boolean,
    positiveIsGood: boolean,
  ): ComparisonDelta => {
    const delta = cur - prev;
    const deltaPct = prev > 0 ? roundPct((delta / prev) * 100) : cur > 0 ? 100 : 0;
    return { key, label, current: cur, previous: prev, delta, deltaPct: prev === 0 && cur === 0 ? 0 : deltaPct, isCurrency, positiveIsGood };
  };

  return [
    row('gross', 'Gross Sales (before discounts)', current.grossBeforeDiscounts, previous.grossBeforeDiscounts, true, true),
    row('discount', 'Total Discounts', current.totalDiscount, previous.totalDiscount, true, false),
    row('tax', 'Total Tax Collected', current.totalTax, previous.totalTax, true, true),
    row('grand', 'Grand Total (invoiced)', current.grandTotal, previous.grandTotal, true, true),
    row('refunds', 'Refunds', current.refundTotal, previous.refundTotal, true, false),
    row('net', 'Net Sales (after refunds)', current.netSales, previous.netSales, true, true),
    row('txns', 'Transaction Count', current.transactionCount, previous.transactionCount, false, true),
    row('atv', 'Avg Transaction Value', current.averageTransactionValue, previous.averageTransactionValue, true, true),
    row('voids', 'Voided Invoices', current.voidCount, previous.voidCount, false, false),
  ];
}

export function aggregateSalesByCategory(
  nonVoidedSales: Sale[],
  products: Product[],
  categories: Category[],
): CategorySalesRow[] {
  const productMap = new Map(products.map((p) => [p.id, p]));
  const categoryMap = new Map(categories.map((c) => [c.id, c.name]));
  const map = new Map<string, Omit<CategorySalesRow, 'marginPct' | 'sharePct'>>();
  let totalNet = 0;

  for (const s of nonVoidedSales) {
    for (const item of s.items || []) {
      const prod = productMap.get(item.productId);
      const catId = prod?.categoryId || '__uncategorized__';
      const catName =
        catId === '__uncategorized__'
          ? 'Uncategorized'
          : categoryMap.get(catId) || 'Uncategorized';
      const lineGross = Math.max(0, roundMoney(item.unitPrice * item.qty));
      const lineDisc = Math.max(0, roundMoney(item.discount || 0));
      const lineNet = Math.max(0, roundMoney(item.lineTotal));
      const lineCogs = Math.max(0, roundMoney(item.lineCogs || 0));

      const cur = map.get(catId) ?? {
        categoryId: catId,
        category: catName,
        qty: 0,
        grossSales: 0,
        discounts: 0,
        netSales: 0,
        cogs: 0,
        profit: 0,
      };
      cur.qty += item.qty;
      cur.grossSales += lineGross;
      cur.discounts += lineDisc;
      cur.netSales += lineNet;
      cur.cogs += lineCogs;
      cur.profit += lineNet - lineCogs;
      totalNet += lineNet;
      map.set(catId, cur);
    }
  }

  return Array.from(map.values())
    .map((r) => ({
      ...r,
      marginPct: r.netSales > 0 ? roundPct((r.profit / r.netSales) * 100) : 0,
      sharePct: totalNet > 0 ? roundPct((r.netSales / totalNet) * 100) : 0,
    }))
    .sort((a, b) => b.netSales - a.netSales);
}

export function resolveSaleCashier(
  sale: Sale,
  shifts: Shift[] = [],
): { key: string; name: string; email: string } {
  const email = (sale.cashierEmail || '').trim().toLowerCase();
  const name = (sale.cashierName || '').trim();
  if (email || name) {
    return {
      key: email || name.toLowerCase(),
      name: name || email.split('@')[0] || 'Staff',
      email,
    };
  }

  const saleMs = extractSaleMs(sale);
  if (saleMs > 0 && shifts.length > 0) {
    const matched = shifts.find((sh) => {
      const start = sh.openedAtMs || 0;
      const end = sh.closedAtMs || Number.MAX_SAFE_INTEGER;
      return saleMs >= start && saleMs <= end && Boolean(sh.cashierEmail);
    });
    if (matched?.cashierEmail) {
      const em = matched.cashierEmail.trim().toLowerCase();
      return {
        key: em,
        name: em.split('@')[0] || em,
        email: em,
      };
    }
  }

  return {
    key: '__legacy__',
    name: 'Store Owner / Legacy',
    email: '',
  };
}

export function aggregateSalesByCashier(
  allSalesInRange: Sale[],
  shifts: Shift[] = [],
): CashierSalesRow[] {
  const map = new Map<string, Omit<CashierSalesRow, 'avgTicket' | 'discountRatePct'>>();

  for (const s of allSalesInRange) {
    const actor = resolveSaleCashier(s, shifts);
    const cur = map.get(actor.key) ?? {
      key: actor.key,
      cashierName: actor.name,
      cashierEmail: actor.email,
      transactions: 0,
      grossSales: 0,
      discounts: 0,
      tax: 0,
      refunds: 0,
      voidCount: 0,
      voidTotal: 0,
      netSales: 0,
    };

    if (s.status === 'voided') {
      cur.voidCount += 1;
      cur.voidTotal += Math.max(0, roundMoney(s.total));
      map.set(actor.key, cur);
      continue;
    }

    const lineDisc = computeSaleLineDiscountTotal(s);
    const orderDisc = Math.max(0, roundMoney(s.discountAmount));
    const totalDisc = lineDisc + orderDisc;
    const total = Math.max(0, roundMoney(s.total));
    const tax = Math.max(0, roundMoney(s.taxAmount));
    const refunded = Math.max(0, roundMoney(s.refundedAmount));

    cur.transactions += 1;
    cur.grossSales += Math.max(0, roundMoney(s.subtotal)) + lineDisc;
    cur.discounts += totalDisc;
    cur.tax += tax;
    cur.refunds += refunded;
    cur.netSales += total - refunded;
    map.set(actor.key, cur);
  }

  return Array.from(map.values())
    .map((r) => ({
      ...r,
      avgTicket: r.transactions > 0 ? roundMoney((r.netSales + r.refunds) / r.transactions) : 0,
      discountRatePct: r.grossSales > 0 ? roundPct((r.discounts / r.grossSales) * 100) : 0,
    }))
    .sort((a, b) => b.netSales - a.netSales);
}

export function aggregateHourlyBreakdown(nonVoidedSales: Sale[]): {
  rows: HourlySalesRow[];
  unknownTimestampCount: number;
} {
  const rows: HourlySalesRow[] = Array.from({ length: 24 }, (_, hour) => ({
    hour,
    label: `${String(hour).padStart(2, '0')}:00`,
    transactions: 0,
    grossSales: 0,
    discounts: 0,
    tax: 0,
    refunds: 0,
    netSales: 0,
  }));
  let unknownTimestampCount = 0;

  for (const s of nonVoidedSales) {
    const ms = extractSaleMs(s);
    if (!ms) {
      unknownTimestampCount += 1;
      continue;
    }
    const hour = new Date(ms).getHours();
    const bucket = rows[hour];
    if (!bucket) continue;
    const lineDisc = computeSaleLineDiscountTotal(s);
    const orderDisc = Math.max(0, roundMoney(s.discountAmount));
    const total = Math.max(0, roundMoney(s.total));
    const refunded = Math.max(0, roundMoney(s.refundedAmount));

    bucket.transactions += 1;
    bucket.grossSales += Math.max(0, roundMoney(s.subtotal)) + lineDisc;
    bucket.discounts += lineDisc + orderDisc;
    bucket.tax += Math.max(0, roundMoney(s.taxAmount));
    bucket.refunds += refunded;
    bucket.netSales += total - refunded;
  }

  return { rows, unknownTimestampCount };
}

export function aggregateMonthlyBreakdown(allSalesInRange: Sale[]): MonthlySalesRow[] {
  const map = new Map<string, Omit<MonthlySalesRow, 'avgTicket'>>();

  for (const s of allSalesInRange) {
    const month = (s.saleDate || '').slice(0, 7);
    if (!/^\d{4}-\d{2}$/.test(month)) continue;
    const cur = map.get(month) ?? {
      month,
      transactions: 0,
      grossSales: 0,
      discounts: 0,
      tax: 0,
      refunds: 0,
      voidCount: 0,
      netSales: 0,
      taxableSales: 0,
      nonTaxableSales: 0,
    };

    if (s.status === 'voided') {
      cur.voidCount += 1;
      map.set(month, cur);
      continue;
    }

    const lineDisc = computeSaleLineDiscountTotal(s);
    const orderDisc = Math.max(0, roundMoney(s.discountAmount));
    const subtotal = Math.max(0, roundMoney(s.subtotal));
    const total = Math.max(0, roundMoney(s.total));
    const tax = Math.max(0, roundMoney(s.taxAmount));
    const refunded = Math.max(0, roundMoney(s.refundedAmount));
    const netExOrderDisc = Math.max(0, subtotal - orderDisc);

    cur.transactions += 1;
    cur.grossSales += subtotal + lineDisc;
    cur.discounts += lineDisc + orderDisc;
    cur.tax += tax;
    cur.refunds += refunded;
    cur.netSales += total - refunded;

    if (!s.taxExempt && (tax > 0 || inferSaleTaxRate(s) > 0)) {
      cur.taxableSales += inferSaleTaxableAmount(s);
    } else {
      cur.nonTaxableSales += netExOrderDisc;
    }
    map.set(month, cur);
  }

  return Array.from(map.values())
    .map((r) => ({
      ...r,
      avgTicket: r.transactions > 0 ? roundMoney((r.netSales + r.refunds) / r.transactions) : 0,
    }))
    .sort((a, b) => a.month.localeCompare(b.month));
}

export function aggregateDailyDetailBreakdown(allSalesInRange: Sale[]): DailyDetailSalesRow[] {
  const map = new Map<string, Omit<DailyDetailSalesRow, 'avgTicket'>>();

  for (const s of allSalesInRange) {
    const date = s.saleDate || '';
    if (!date) continue;
    const cur = map.get(date) ?? {
      date,
      transactions: 0,
      grossSales: 0,
      discounts: 0,
      tax: 0,
      refunds: 0,
      voidCount: 0,
      netSales: 0,
      taxableSales: 0,
      nonTaxableSales: 0,
    };

    if (s.status === 'voided') {
      cur.voidCount += 1;
      map.set(date, cur);
      continue;
    }

    const lineDisc = computeSaleLineDiscountTotal(s);
    const orderDisc = Math.max(0, roundMoney(s.discountAmount));
    const subtotal = Math.max(0, roundMoney(s.subtotal));
    const total = Math.max(0, roundMoney(s.total));
    const tax = Math.max(0, roundMoney(s.taxAmount));
    const refunded = Math.max(0, roundMoney(s.refundedAmount));
    const netExOrderDisc = Math.max(0, subtotal - orderDisc);

    cur.transactions += 1;
    cur.grossSales += subtotal + lineDisc;
    cur.discounts += lineDisc + orderDisc;
    cur.tax += tax;
    cur.refunds += refunded;
    cur.netSales += total - refunded;

    if (!s.taxExempt && (tax > 0 || inferSaleTaxRate(s) > 0)) {
      cur.taxableSales += inferSaleTaxableAmount(s);
    } else {
      cur.nonTaxableSales += netExOrderDisc;
    }
    map.set(date, cur);
  }

  return Array.from(map.values())
    .map((r) => ({
      ...r,
      avgTicket: r.transactions > 0 ? roundMoney((r.netSales + r.refunds) / r.transactions) : 0,
    }))
    .sort((a, b) => a.date.localeCompare(b.date));
}
