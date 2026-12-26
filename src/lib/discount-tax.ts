import type { CurrencyCode, Sale } from '../types/erp';

export type DiscountType = 'amount' | 'percent';
export type TaxMode = 'exclusive' | 'inclusive';

export interface DiscountTaxItemInput {
  unitPrice: number;
  qty: number;
  discount?: number;
}

export interface DiscountTaxInput {
  /** Net subtotal AFTER line-level discounts (used if items are omitted). */
  subtotal: number;
  /** Currency precision follows the store's configured currency. */
  currency?: CurrencyCode;
  /** Optional raw cart items for exact gross + line-discount breakdown. */
  items?: DiscountTaxItemInput[];
  /** Explicit pre-computed line-level discount sum if items are omitted. */
  lineDiscountTotal?: number;
  /** Order-level discount input value (currency amount or 0..100 percentage). */
  orderDiscountValue: number;
  /** Whether orderDiscountValue is a fixed currency amount or a percentage of subtotal. */
  orderDiscountType?: DiscountType;
  /** Optional reason code/note for audit and receipt display. */
  discountReason?: string;
  /** Tax percentage rate (0..50). */
  taxRate: number;
  /** Whether prices are tax-exclusive (added on top) or tax-inclusive (extracted from total). */
  taxMode?: TaxMode;
  /** Human-readable label printed on receipts and reports (e.g. "Commercial Tax", "VAT"). */
  taxLabel?: string;
  /** Explicit tax-exemption flag (overrides effective tax rate to 0). */
  taxExempt?: boolean;
  /** Required reason when taxExempt is true. */
  taxExemptReason?: string;
}

export interface DiscountTaxResult {
  grossBeforeDiscounts: number;
  lineDiscountTotal: number;
  subtotal: number;
  discountType: DiscountType;
  discountValue: number;
  orderDiscountAmount: number;
  totalDiscountAmount: number;
  effectiveDiscountPct: number;
  discountReason: string;
  netAfterDiscount: number;
  taxRate: number;
  effectiveTaxRate: number;
  taxMode: TaxMode;
  taxLabel: string;
  taxExempt: boolean;
  taxExemptReason: string;
  taxableAmount: number;
  taxAmount: number;
  total: number;
}

export interface DiscountTaxValidationResult {
  valid: boolean;
  errors: string[];
}

export const DEFAULT_TAX_LABEL = 'Commercial Tax';
export const MAX_TAX_RATE_PCT = 50;

function finiteNonNeg(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

export function roundCurrencyAmount(value: number, currency: CurrencyCode = 'MMK'): number {
  const decimals = currency === 'MMK' ? 0 : 2;
  const factor = 10 ** decimals;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

function roundMoney(value: number, currency: CurrencyCode = 'MMK'): number {
  return roundCurrencyAmount(value, currency);
}

function roundPct(value: number): number {
  return Math.round(value * 100) / 100;
}

export function normalizeTaxLabel(raw?: string): string {
  const trimmed = (raw || '').trim().slice(0, 40);
  return trimmed || DEFAULT_TAX_LABEL;
}

export function normalizeTaxMode(raw?: string): TaxMode {
  return raw === 'inclusive' ? 'inclusive' : 'exclusive';
}

export function normalizeDiscountType(raw?: string): DiscountType {
  return raw === 'percent' ? 'percent' : 'amount';
}

/**
 * Validates raw discount & tax inputs BEFORE checkout or persistence.
 * Catches negative numbers, NaN/Infinity, >100% discounts, discounts > subtotal,
 * out-of-range tax rates, and missing tax-exemption reasons.
 */
export function validateDiscountAndTaxInput(
  input: DiscountTaxInput,
): DiscountTaxValidationResult {
  const errors: string[] = [];

  const subtotal = Number(input.subtotal);
  if (!Number.isFinite(subtotal) || subtotal < 0) {
    errors.push('Subtotal must be a valid non-negative number.');
  }

  const discountType = normalizeDiscountType(input.orderDiscountType);
  const rawDiscVal = Number(input.orderDiscountValue);
  if (!Number.isFinite(rawDiscVal) || rawDiscVal < 0) {
    errors.push('Order discount cannot be negative.');
  } else if (discountType === 'percent' && rawDiscVal > 100) {
    errors.push('Percentage discount cannot exceed 100%.');
  } else if (discountType === 'amount' && Number.isFinite(subtotal) && rawDiscVal > subtotal + 0.001) {
    errors.push('Order discount cannot exceed subtotal.');
  }

  const rawTaxRate = Number(input.taxRate);
  if (!Number.isFinite(rawTaxRate) || rawTaxRate < 0 || rawTaxRate > MAX_TAX_RATE_PCT) {
    errors.push(`Tax rate must be between 0% and ${MAX_TAX_RATE_PCT}%.`);
  }

  if (input.items) {
    for (let i = 0; i < input.items.length; i += 1) {
      const it = input.items[i];
      const gross = finiteNonNeg(it.unitPrice) * Math.max(0, Math.floor(Number(it.qty) || 0));
      const disc = Number(it.discount ?? 0);
      if (!Number.isFinite(disc) || disc < 0) {
        errors.push(`Line ${i + 1} discount cannot be negative.`);
      } else if (disc > gross + 0.001) {
        errors.push(`Line ${i + 1} discount cannot exceed line total.`);
      }
    }
  }

  if (input.taxExempt && !(input.taxExemptReason || '').trim()) {
    errors.push('A reason is required when marking a sale as tax-exempt.');
  }

  return { valid: errors.length === 0, errors };
}

/**
 * Single source of truth for POS, backend checkout, receipts, offline queue, and reports.
 * Guarantee:
 * - Tax-exclusive: total === taxableAmount + taxAmount
 * - Tax-inclusive: taxableAmount + taxAmount === total at the currency's minor-unit precision
 * - Tax-exempt: effectiveTaxRate === 0, taxAmount === 0, taxableAmount === 0
 * - Order discount is always clamped to [0, subtotal]
 */
export function calculateDiscountAndTax(input: DiscountTaxInput): DiscountTaxResult {
  const currency = input.currency || 'MMK';
  const discountType = normalizeDiscountType(input.orderDiscountType);
  const taxMode = normalizeTaxMode(input.taxMode);
  const taxLabel = normalizeTaxLabel(input.taxLabel);
  const taxExempt = Boolean(input.taxExempt);
  const taxExemptReason = taxExempt ? (input.taxExemptReason || '').trim().slice(0, 160) : '';
  const discountReason = (input.discountReason || '').trim().slice(0, 160);

  const safeTaxRate = Math.min(MAX_TAX_RATE_PCT, Math.max(0, finiteNonNeg(input.taxRate)));

  let grossBeforeDiscounts: number;
  let lineDiscountTotal: number;
  let subtotal: number;

  if (input.items && input.items.length > 0) {
    grossBeforeDiscounts = 0;
    lineDiscountTotal = 0;
    subtotal = 0;
    for (const item of input.items) {
      const qty = Math.max(0, Math.floor(Number(item.qty) || 0));
      const unitPrice = finiteNonNeg(item.unitPrice);
      const lineGross = roundMoney(unitPrice * qty, currency);
      const lineDisc = Math.min(lineGross, roundMoney(finiteNonNeg(item.discount), currency));
      grossBeforeDiscounts += lineGross;
      lineDiscountTotal += lineDisc;
      subtotal += Math.max(0, lineGross - lineDisc);
    }
  } else {
    subtotal = roundMoney(finiteNonNeg(input.subtotal), currency);
    lineDiscountTotal = roundMoney(finiteNonNeg(input.lineDiscountTotal), currency);
    grossBeforeDiscounts = subtotal + lineDiscountTotal;
  }

  grossBeforeDiscounts = roundMoney(grossBeforeDiscounts, currency);
  lineDiscountTotal = roundMoney(lineDiscountTotal, currency);
  subtotal = roundMoney(subtotal, currency);

  const rawDiscVal = finiteNonNeg(input.orderDiscountValue);
  const normalizedDiscVal =
    discountType === 'percent' ? Math.min(100, roundPct(rawDiscVal)) : roundMoney(rawDiscVal, currency);

  const rawOrderDiscount =
    discountType === 'percent'
      ? roundMoney((subtotal * normalizedDiscVal) / 100, currency)
      : normalizedDiscVal;
  const orderDiscountAmount = Math.max(0, Math.min(subtotal, rawOrderDiscount));

  const totalDiscountAmount = roundMoney(lineDiscountTotal + orderDiscountAmount, currency);
  const effectiveDiscountPct =
    grossBeforeDiscounts > 0 ? roundPct((totalDiscountAmount / grossBeforeDiscounts) * 100) : 0;

  const netAfterDiscount = roundMoney(Math.max(0, subtotal - orderDiscountAmount), currency);
  const effectiveTaxRate = taxExempt ? 0 : safeTaxRate;

  let taxableAmount = 0;
  let taxAmount = 0;
  let total = netAfterDiscount;

  if (taxExempt || effectiveTaxRate <= 0) {
    taxableAmount = taxExempt ? 0 : netAfterDiscount;
    taxAmount = 0;
    total = roundMoney(netAfterDiscount, currency);
  } else if (taxMode === 'inclusive') {
    total = roundMoney(netAfterDiscount, currency);
    taxableAmount = roundMoney(total / (1 + effectiveTaxRate / 100), currency);
    taxAmount = roundMoney(Math.max(0, total - taxableAmount), currency);
  } else {
    taxableAmount = roundMoney(netAfterDiscount, currency);
    taxAmount = roundMoney((taxableAmount * effectiveTaxRate) / 100, currency);
    total = roundMoney(taxableAmount + taxAmount, currency);
  }

  return {
    grossBeforeDiscounts,
    lineDiscountTotal,
    subtotal,
    discountType,
    discountValue: discountType === 'percent' ? normalizedDiscVal : orderDiscountAmount,
    orderDiscountAmount,
    totalDiscountAmount,
    effectiveDiscountPct,
    discountReason,
    netAfterDiscount,
    taxRate: safeTaxRate,
    effectiveTaxRate,
    taxMode,
    taxLabel,
    taxExempt,
    taxExemptReason,
    taxableAmount,
    taxAmount,
    total,
  };
}

export function computeSaleLineDiscountTotal(
  sale: Pick<Sale, 'items' | 'lineDiscountTotal'>,
  currency: CurrencyCode = 'MMK',
): number {
  if (typeof sale.lineDiscountTotal === 'number' && Number.isFinite(sale.lineDiscountTotal)) {
    return Math.max(0, roundCurrencyAmount(sale.lineDiscountTotal, currency));
  }
  return Math.max(
    0,
    roundCurrencyAmount(
      (sale.items || []).reduce((acc, item) => acc + Math.max(0, Number(item.discount) || 0), 0),
      currency,
    ),
  );
}

export function inferSaleTaxRate(sale: Sale): number {
  if (sale.taxExempt) return 0;
  if (typeof sale.taxRate === 'number' && Number.isFinite(sale.taxRate)) {
    return Math.max(0, Math.min(MAX_TAX_RATE_PCT, sale.taxRate));
  }
  const base =
    typeof sale.taxableAmount === 'number' && sale.taxableAmount > 0
      ? sale.taxableAmount
      : Math.max(0, sale.subtotal - (sale.discountAmount || 0));
  if (sale.taxAmount > 0 && base > 0) {
    return roundPct((sale.taxAmount / base) * 100);
  }
  return 0;
}

export function inferSaleTaxableAmount(sale: Sale, currency: CurrencyCode = 'MMK'): number {
  if (sale.taxExempt) return 0;
  if (typeof sale.taxableAmount === 'number' && Number.isFinite(sale.taxableAmount)) {
    return Math.max(0, roundCurrencyAmount(sale.taxableAmount, currency));
  }
  if (sale.taxMode === 'inclusive') {
    return Math.max(0, roundCurrencyAmount(sale.total - (sale.taxAmount || 0), currency));
  }
  return Math.max(0, roundCurrencyAmount(sale.subtotal - (sale.discountAmount || 0), currency));
}

export function formatTaxDisplayLabel(params: {
  taxLabel?: string;
  taxRate?: number;
  taxMode?: TaxMode;
  taxExempt?: boolean;
}): string {
  const label = normalizeTaxLabel(params.taxLabel);
  if (params.taxExempt) return `${label} (Exempt)`;
  const rate = finiteNonNeg(params.taxRate);
  if (rate <= 0) return `${label} (0%)`;
  const modeTag = params.taxMode === 'inclusive' ? 'incl.' : 'excl.';
  return `${label} (${rate}% ${modeTag})`;
}

export function formatOrderDiscountLabel(params: {
  discountType?: DiscountType;
  discountValue?: number;
  discountReason?: string;
}): string {
  if (params.discountType === 'percent' && (params.discountValue ?? 0) > 0) {
    const base = `Order Discount (${params.discountValue}%)`;
    return params.discountReason ? `${base} · ${params.discountReason}` : base;
  }
  return params.discountReason ? `Order Discount · ${params.discountReason}` : 'Order Discount';
}

export function buildDiscountComplianceSummary(invoiceNo: string, calc: DiscountTaxResult): string {
  const discDesc =
    calc.discountType === 'percent' && calc.orderDiscountAmount > 0
      ? `order=${calc.discountValue}% (${calc.orderDiscountAmount})`
      : `order=${calc.orderDiscountAmount}`;
  const reasonPart = calc.discountReason ? ` · reason="${calc.discountReason}"` : '';
  return `[COMPLIANCE] ${invoiceNo} discounts: line=${calc.lineDiscountTotal}, ${discDesc}, total=${calc.totalDiscountAmount} (${calc.effectiveDiscountPct}% of ${calc.grossBeforeDiscounts})${reasonPart}`.slice(
    0,
    300,
  );
}

export function buildTaxExemptionSummary(invoiceNo: string, calc: DiscountTaxResult): string {
  const waivedRate = calc.taxRate;
  const reasonPart = calc.taxExemptReason ? `reason="${calc.taxExemptReason}"` : 'reason=unspecified';
  return `[COMPLIANCE] ${invoiceNo} tax-exempt (${calc.taxLabel} ${waivedRate}% waived on net ${calc.netAfterDiscount}) · ${reasonPart}`.slice(
    0,
    300,
  );
}

export interface TaxRateBucket {
  key: string;
  taxLabel: string;
  taxRate: number;
  taxMode: TaxMode;
  taxExempt: boolean;
  invoices: number;
  taxableSales: number;
  taxCollected: number;
  totalSales: number;
}

export interface TaxDiscountComplianceReport {
  grossBeforeDiscounts: number;
  lineDiscountTotal: number;
  orderDiscountTotal: number;
  totalDiscountsGranted: number;
  discountedInvoiceCount: number;
  percentDiscountInvoiceCount: number;
  reasonRecordedDiscountCount: number;
  taxableSales: number;
  taxExemptSales: number;
  taxExemptInvoiceCount: number;
  taxCollected: number;
  effectiveTaxRatePct: number;
  taxInclusiveSales: number;
  taxExclusiveSales: number;
  byTaxRate: TaxRateBucket[];
}

export function aggregateTaxDiscountReport(
  sales: Sale[],
  currency: CurrencyCode = 'MMK',
): TaxDiscountComplianceReport {
  let grossBeforeDiscounts = 0;
  let lineDiscountTotal = 0;
  let orderDiscountTotal = 0;
  let discountedInvoiceCount = 0;
  let percentDiscountInvoiceCount = 0;
  let reasonRecordedDiscountCount = 0;
  let taxableSales = 0;
  let taxExemptSales = 0;
  let taxExemptInvoiceCount = 0;
  let taxCollected = 0;
  let taxInclusiveSales = 0;
  let taxExclusiveSales = 0;

  const bucketMap = new Map<string, TaxRateBucket>();

  for (const s of sales) {
    const lineDisc = computeSaleLineDiscountTotal(s, currency);
    const orderDisc = Math.max(0, roundCurrencyAmount(Number(s.discountAmount) || 0, currency));
    const totalDisc = lineDisc + orderDisc;
    grossBeforeDiscounts += Math.max(0, roundCurrencyAmount(Number(s.subtotal) || 0, currency)) + lineDisc;
    lineDiscountTotal += lineDisc;
    orderDiscountTotal += orderDisc;

    if (totalDisc > 0) {
      discountedInvoiceCount += 1;
      if (s.discountType === 'percent' && orderDisc > 0) percentDiscountInvoiceCount += 1;
      if (s.discountReason?.trim()) reasonRecordedDiscountCount += 1;
    }

    const mode = normalizeTaxMode(s.taxMode);
    const label = normalizeTaxLabel(s.taxLabel);
    const rate = inferSaleTaxRate(s);
    const isExempt = Boolean(s.taxExempt);
    const taxableAmt = inferSaleTaxableAmount(s, currency);
    const taxAmt = Math.max(0, roundCurrencyAmount(Number(s.taxAmount) || 0, currency));

    if (isExempt) {
      taxExemptInvoiceCount += 1;
      taxExemptSales += Math.max(0, roundCurrencyAmount(s.subtotal - orderDisc, currency));
    } else if (taxAmt > 0 || rate > 0) {
      taxableSales += taxableAmt;
      if (mode === 'inclusive') taxInclusiveSales += s.total;
      else taxExclusiveSales += s.total;
    }

    taxCollected += taxAmt;

    const key = isExempt ? `exempt:${label}` : `${label}:${rate}:${mode}`;
    const existing = bucketMap.get(key) ?? {
      key,
      taxLabel: label,
      taxRate: rate,
      taxMode: mode,
      taxExempt: isExempt,
      invoices: 0,
      taxableSales: 0,
      taxCollected: 0,
      totalSales: 0,
    };
    existing.invoices += 1;
    existing.taxableSales += isExempt ? 0 : taxableAmt;
    existing.taxCollected += taxAmt;
    existing.totalSales += Math.max(0, roundCurrencyAmount(Number(s.total) || 0, currency));
    bucketMap.set(key, existing);
  }

  const totalDiscountsGranted = lineDiscountTotal + orderDiscountTotal;
  const effectiveTaxRatePct = taxableSales > 0 ? roundPct((taxCollected / taxableSales) * 100) : 0;

  return {
    grossBeforeDiscounts: roundCurrencyAmount(grossBeforeDiscounts, currency),
    lineDiscountTotal: roundCurrencyAmount(lineDiscountTotal, currency),
    orderDiscountTotal: roundCurrencyAmount(orderDiscountTotal, currency),
    totalDiscountsGranted: roundCurrencyAmount(totalDiscountsGranted, currency),
    discountedInvoiceCount,
    percentDiscountInvoiceCount,
    reasonRecordedDiscountCount,
    taxableSales: roundCurrencyAmount(taxableSales, currency),
    taxExemptSales: roundCurrencyAmount(taxExemptSales, currency),
    taxExemptInvoiceCount,
    taxCollected: roundCurrencyAmount(taxCollected, currency),
    effectiveTaxRatePct,
    taxInclusiveSales: roundCurrencyAmount(taxInclusiveSales, currency),
    taxExclusiveSales: roundCurrencyAmount(taxExclusiveSales, currency),
    byTaxRate: Array.from(bucketMap.values())
      .map((bucket) => ({
        ...bucket,
        taxableSales: roundCurrencyAmount(bucket.taxableSales, currency),
        taxCollected: roundCurrencyAmount(bucket.taxCollected, currency),
        totalSales: roundCurrencyAmount(bucket.totalSales, currency),
      }))
      .sort((a, b) => b.totalSales - a.totalSales),
  };
}
