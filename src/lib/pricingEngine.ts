import type {
  CustomerTier,
  PricingRule,
  PricingTier,
  Product,
} from '../types/erp';

export interface EvaluatedPrice {
  baseUnitPrice: number;
  discountPerUnit: number;
  totalAutoDiscount: number;
  finalUnitPrice: number;
  lineTotal: number;
  appliedRule: PricingRule | null;
}

export function evaluateProductPrice(params: {
  product: Product;
  qty: number;
  pricingTier: PricingTier;
  customerTier?: CustomerTier;
  rules: PricingRule[];
  dateIso: string;
}): EvaluatedPrice {
  const { product, qty, pricingTier, customerTier, rules, dateIso } = params;
  const safeQty = Math.max(1, Math.floor(qty));
  const baseUnitPrice =
    pricingTier === 'wholesale' ? product.wholesalePrice : product.retailPrice;
  const effectiveCustomerTier: CustomerTier =
    customerTier ?? (pricingTier === 'wholesale' ? 'wholesale' : 'retail');

  const eligible = rules.filter((r) => {
    if (!r.isActive) return false;
    if (safeQty < r.minQty) return false;
    if (r.customerTier !== 'all' && r.customerTier !== effectiveCustomerTier) return false;
    if (r.scope === 'category' && r.targetId !== product.categoryId) return false;
    if (r.scope === 'product' && r.targetId !== product.id) return false;
    if (r.startDate && dateIso < r.startDate) return false;
    if (r.endDate && dateIso > r.endDate) return false;
    return true;
  });

  if (eligible.length === 0) {
    return {
      baseUnitPrice,
      discountPerUnit: 0,
      totalAutoDiscount: 0,
      finalUnitPrice: baseUnitPrice,
      lineTotal: Math.round(baseUnitPrice * safeQty),
      appliedRule: null,
    };
  }

  // Sort by highest priority first, then pick best per-unit discount
  let bestRule: PricingRule | null = null;
  let bestPerUnit = 0;

  const sorted = [...eligible].sort((a, b) => b.priority - a.priority);
  for (const rule of sorted) {
    const perUnit =
      rule.discountType === 'percent'
        ? (baseUnitPrice * Math.min(100, Math.max(0, rule.discountValue))) / 100
        : Math.min(baseUnitPrice, Math.max(0, rule.discountValue));
    if (
      !bestRule ||
      rule.priority > bestRule.priority ||
      (rule.priority === bestRule.priority && perUnit > bestPerUnit)
    ) {
      bestRule = rule;
      bestPerUnit = perUnit;
    }
  }

  const roundedPerUnit = Math.round(bestPerUnit);
  const finalUnitPrice = Math.max(0, baseUnitPrice - roundedPerUnit);
  const totalAutoDiscount = roundedPerUnit * safeQty;

  return {
    baseUnitPrice,
    discountPerUnit: roundedPerUnit,
    totalAutoDiscount,
    finalUnitPrice,
    lineTotal: Math.round(finalUnitPrice * safeQty),
    appliedRule: roundedPerUnit > 0 ? bestRule : null,
  };
}
