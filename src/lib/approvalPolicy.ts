import { formatMoney } from './format';
import { isManagerUpRole } from './rbac';
import type {
  ApprovalActionType,
  ApprovalPolicy,
  ApprovalRequest,
  ApprovalThresholdConfig,
  CashFundingSource,
  CurrencyCode,
  EffectiveRole,
  PricingTier,
  Product,
  Sale,
  StockAdjustmentCategory,
  StoreMember,
  SupplierPaymentMethod,
} from '../types/erp';

export const MAX_APPROVAL_PAYLOAD_LEN = 60000;

export const DEFAULT_APPROVAL_POLICY: ApprovalPolicy = {
  enabled: true,
  discountAutoApprovePct: 5,
  stockAdjustQtyThreshold: 10,
  stockAdjustValueThreshold: 50000,
  supplierPaymentApprovalThreshold: 200000,
  voidAlwaysRequiresApproval: true,
  belowCostAlwaysRequiresApproval: true,
  wholesaleOverrideRequiresApproval: true,
  batchImportRequiresApproval: true,
  purchaseReceiveRequiresApproval: true,
  wholesaleMoqMinQty: 5,
  requestTtlHours: 24,
  branchOverrides: {},
};

export function resolveApprovalPolicy(
  storePolicy?: Partial<ApprovalPolicy> | null,
  branchId?: string,
): ApprovalThresholdConfig {
  const base: ApprovalThresholdConfig = {
    enabled: storePolicy?.enabled ?? DEFAULT_APPROVAL_POLICY.enabled,
    discountAutoApprovePct: clampNum(
      storePolicy?.discountAutoApprovePct,
      0,
      100,
      DEFAULT_APPROVAL_POLICY.discountAutoApprovePct,
    ),
    stockAdjustQtyThreshold: clampNum(
      storePolicy?.stockAdjustQtyThreshold,
      0,
      100000,
      DEFAULT_APPROVAL_POLICY.stockAdjustQtyThreshold,
    ),
    stockAdjustValueThreshold: clampNum(
      storePolicy?.stockAdjustValueThreshold,
      0,
      1000000000,
      DEFAULT_APPROVAL_POLICY.stockAdjustValueThreshold,
    ),
    supplierPaymentApprovalThreshold: clampNum(
      storePolicy?.supplierPaymentApprovalThreshold,
      0,
      10000000000,
      DEFAULT_APPROVAL_POLICY.supplierPaymentApprovalThreshold ?? 200000,
    ),
    voidAlwaysRequiresApproval:
      storePolicy?.voidAlwaysRequiresApproval ?? DEFAULT_APPROVAL_POLICY.voidAlwaysRequiresApproval,
    belowCostAlwaysRequiresApproval:
      storePolicy?.belowCostAlwaysRequiresApproval ??
      DEFAULT_APPROVAL_POLICY.belowCostAlwaysRequiresApproval,
    wholesaleOverrideRequiresApproval:
      storePolicy?.wholesaleOverrideRequiresApproval ??
      DEFAULT_APPROVAL_POLICY.wholesaleOverrideRequiresApproval,
    batchImportRequiresApproval:
      storePolicy?.batchImportRequiresApproval ??
      DEFAULT_APPROVAL_POLICY.batchImportRequiresApproval,
    purchaseReceiveRequiresApproval:
      storePolicy?.purchaseReceiveRequiresApproval ??
      DEFAULT_APPROVAL_POLICY.purchaseReceiveRequiresApproval,
    wholesaleMoqMinQty: clampNum(
      storePolicy?.wholesaleMoqMinQty,
      1,
      10000,
      DEFAULT_APPROVAL_POLICY.wholesaleMoqMinQty,
    ),
    requestTtlHours: clampNum(
      storePolicy?.requestTtlHours,
      1,
      168,
      DEFAULT_APPROVAL_POLICY.requestTtlHours,
    ),
  };

  if (branchId && storePolicy?.branchOverrides?.[branchId]) {
    const ov = storePolicy.branchOverrides[branchId];
    return {
      ...base,
      ...(typeof ov.enabled === 'boolean' ? { enabled: ov.enabled } : {}),
      ...(typeof ov.discountAutoApprovePct === 'number'
        ? { discountAutoApprovePct: clampNum(ov.discountAutoApprovePct, 0, 100, base.discountAutoApprovePct) }
        : {}),
      ...(typeof ov.stockAdjustQtyThreshold === 'number'
        ? { stockAdjustQtyThreshold: clampNum(ov.stockAdjustQtyThreshold, 0, 100000, base.stockAdjustQtyThreshold) }
        : {}),
      ...(typeof ov.stockAdjustValueThreshold === 'number'
        ? { stockAdjustValueThreshold: clampNum(ov.stockAdjustValueThreshold, 0, 1000000000, base.stockAdjustValueThreshold) }
        : {}),
      ...(typeof ov.supplierPaymentApprovalThreshold === 'number'
        ? { supplierPaymentApprovalThreshold: clampNum(ov.supplierPaymentApprovalThreshold, 0, 10000000000, base.supplierPaymentApprovalThreshold ?? 200000) }
        : {}),
      ...(typeof ov.voidAlwaysRequiresApproval === 'boolean'
        ? { voidAlwaysRequiresApproval: ov.voidAlwaysRequiresApproval }
        : {}),
      ...(typeof ov.belowCostAlwaysRequiresApproval === 'boolean'
        ? { belowCostAlwaysRequiresApproval: ov.belowCostAlwaysRequiresApproval }
        : {}),
      ...(typeof ov.wholesaleOverrideRequiresApproval === 'boolean'
        ? { wholesaleOverrideRequiresApproval: ov.wholesaleOverrideRequiresApproval }
        : {}),
      ...(typeof ov.batchImportRequiresApproval === 'boolean'
        ? { batchImportRequiresApproval: ov.batchImportRequiresApproval }
        : {}),
      ...(typeof ov.purchaseReceiveRequiresApproval === 'boolean'
        ? { purchaseReceiveRequiresApproval: ov.purchaseReceiveRequiresApproval }
        : {}),
      ...(typeof ov.wholesaleMoqMinQty === 'number'
        ? { wholesaleMoqMinQty: clampNum(ov.wholesaleMoqMinQty, 1, 10000, base.wholesaleMoqMinQty) }
        : {}),
      ...(typeof ov.requestTtlHours === 'number'
        ? { requestTtlHours: clampNum(ov.requestTtlHours, 1, 168, base.requestTtlHours) }
        : {}),
    };
  }
  return base;
}

function clampNum(val: unknown, min: number, max: number, fallback: number): number {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

export function canActAsCheckerRole(role: EffectiveRole): boolean {
  return isManagerUpRole(role);
}

export function isSelfApproval(makerUserId: string, checkerUserId: string): boolean {
  return (
    Boolean(makerUserId) &&
    Boolean(checkerUserId) &&
    makerUserId.trim().toLowerCase() === checkerUserId.trim().toLowerCase()
  );
}

export function generateApprovalIdempotencyKey(
  actionType: ApprovalActionType,
  entityId: string,
): string {
  const rand =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().replace(/-/g, '').slice(0, 12)
      : Math.random().toString(36).slice(2, 14);
  const safeEntity = entityId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 20) || 'item';
  return `${actionType}_${safeEntity}_${Date.now()}_${rand}`.slice(0, 120);
}

export function buildMakerActorId(params: {
  firebaseUid: string;
  activeOperator: StoreMember | null;
  accountMember: StoreMember | null;
}): string {
  if (params.activeOperator) return `op_${params.activeOperator.id}`;
  if (params.accountMember) return `op_${params.accountMember.id}`;
  return params.firebaseUid;
}

export interface PolicyEvaluationResult {
  requiresApproval: boolean;
  actionType: ApprovalActionType;
  reasons: string[];
  severity: 'warning' | 'critical';
}

export interface PriceOverrideLineEval {
  productId: string;
  sku: string;
  name: string;
  qty: number;
  standardPrice: number;
  requestedPrice: number;
  unitCost: number;
  isBelowCost: boolean;
  isWholesaleOverride: boolean;
  isManualOverride: boolean;
}

export function evaluateVoidApproval(
  policy: ApprovalThresholdConfig,
  sale: Sale,
): PolicyEvaluationResult {
  if (!policy.enabled || !policy.voidAlwaysRequiresApproval) {
    return { requiresApproval: false, actionType: 'VOID', reasons: [], severity: 'warning' };
  }
  return {
    requiresApproval: true,
    actionType: 'VOID',
    reasons: [`Receipt void for ${sale.invoiceNo} always requires Maker-Checker approval.`],
    severity: 'critical',
  };
}

export function evaluateStockAdjustmentApproval(
  policy: ApprovalThresholdConfig,
  params: {
    direction: 'in' | 'out';
    qty: number;
    unitCost: number;
    category: StockAdjustmentCategory;
  },
): PolicyEvaluationResult {
  if (!policy.enabled) {
    return {
      requiresApproval: false,
      actionType: 'STOCK_ADJUSTMENT',
      reasons: [],
      severity: 'warning',
    };
  }
  const reasons: string[] = [];
  const totalValue = Math.round(Math.max(0, params.qty) * Math.max(0, params.unitCost));
  const isRiskCategory =
    params.category === 'write_off' ||
    params.category === 'damage' ||
    params.category === 'shrinkage';

  if (params.qty > policy.stockAdjustQtyThreshold) {
    reasons.push(
      `Quantity (${params.qty}) exceeds threshold (${policy.stockAdjustQtyThreshold} units).`,
    );
  }
  if (totalValue > policy.stockAdjustValueThreshold) {
    reasons.push(
      `Adjustment value (${totalValue.toLocaleString()}) exceeds threshold (${policy.stockAdjustValueThreshold.toLocaleString()}).`,
    );
  }
  if (params.direction === 'out' && isRiskCategory && params.qty >= 1 && reasons.length === 0) {
    if (policy.stockAdjustQtyThreshold === 0 || policy.stockAdjustValueThreshold === 0) {
      reasons.push(`Write-off / ${params.category.replace('_', ' ')} requires approval.`);
    }
  }

  return {
    requiresApproval: reasons.length > 0,
    actionType: 'STOCK_ADJUSTMENT',
    reasons,
    severity: params.direction === 'out' || isRiskCategory ? 'critical' : 'warning',
  };
}

export function evaluateSupplierPaymentApproval(
  policy: ApprovalThresholdConfig,
  totalAmount: number,
  cashFromDrawer: number,
): PolicyEvaluationResult {
  if (!policy.enabled) {
    return {
      requiresApproval: false,
      actionType: 'SUPPLIER_PAYMENT',
      reasons: [],
      severity: 'warning',
    };
  }
  const threshold = policy.supplierPaymentApprovalThreshold ?? 200000;
  const reasons: string[] = [];
  if (totalAmount > threshold) {
    reasons.push(
      `Supplier payment (${Math.round(totalAmount).toLocaleString()}) exceeds approval threshold (${threshold.toLocaleString()}).`,
    );
  }
  return {
    requiresApproval: reasons.length > 0,
    actionType: 'SUPPLIER_PAYMENT',
    reasons,
    severity: cashFromDrawer > threshold || totalAmount > threshold * 2 ? 'critical' : 'warning',
  };
}

export function evaluateBatchImportApproval(
  policy: ApprovalThresholdConfig,
  params: {
    target: 'products' | 'customers' | 'suppliers';
    rowCount: number;
    updateCount?: number;
    updateExisting?: boolean;
  },
): PolicyEvaluationResult {
  if (!policy.enabled || policy.batchImportRequiresApproval === false) {
    return {
      requiresApproval: false,
      actionType: 'BATCH_IMPORT',
      reasons: [],
      severity: 'warning',
    };
  }
  const willOverwrite = Boolean(params.updateExisting && (params.updateCount ?? 0) > 0);
  const reasons = [
    willOverwrite
      ? `Batch ${params.target} import will overwrite ${params.updateCount} existing record(s) and add new rows.`
      : `Batch ${params.target} import (${params.rowCount} row(s)) requires Maker-Checker approval before modifying catalog/directory.`,
  ];
  return {
    requiresApproval: true,
    actionType: 'BATCH_IMPORT',
    reasons,
    severity: willOverwrite ? 'critical' : 'warning',
  };
}

export function evaluatePurchaseReceiveApproval(
  policy: ApprovalThresholdConfig,
  params: {
    total: number;
    cashFromDrawer: number;
    totalUnits: number;
  },
): PolicyEvaluationResult {
  if (!policy.enabled || policy.purchaseReceiveRequiresApproval === false) {
    return {
      requiresApproval: false,
      actionType: 'PURCHASE_RECEIVE',
      reasons: [],
      severity: 'warning',
    };
  }
  const reasons: string[] = [
    `Receiving ${params.totalUnits} unit(s) into stock (total ${Math.round(params.total).toLocaleString()}) requires Maker-Checker approval before creating GRN/AP/cost layers.`,
  ];
  if (params.cashFromDrawer > 0) {
    reasons.push(
      `Includes immediate POS cash drawer Pay Out of ${Math.round(params.cashFromDrawer).toLocaleString()}.`,
    );
  }
  return {
    requiresApproval: true,
    actionType: 'PURCHASE_RECEIVE',
    reasons,
    severity: params.cashFromDrawer > 0 || params.total >= 500000 ? 'critical' : 'warning',
  };
}

export function evaluateStockTransferApproval(
  policy: ApprovalThresholdConfig,
  params: {
    totalUnits: number;
    totalValue: number;
    sourceWarehouseName: string;
    destinationWarehouseName: string;
  },
): PolicyEvaluationResult {
  if (!policy.enabled) {
    return {
      requiresApproval: false,
      actionType: 'STOCK_TRANSFER',
      reasons: [],
      severity: 'warning',
    };
  }
  return {
    requiresApproval: true,
    actionType: 'STOCK_TRANSFER',
    reasons: [
      `Stock transfer of ${params.totalUnits} unit(s) (${Math.round(params.totalValue).toLocaleString()}) from ${params.sourceWarehouseName} to ${params.destinationWarehouseName} requires Maker-Checker approval before dispatch.`,
    ],
    severity: params.totalValue >= 500000 || params.totalUnits >= 50 ? 'critical' : 'warning',
  };
}

export function evaluateCartApproval(
  policy: ApprovalThresholdConfig,
  params: {
    grossBeforeDiscount: number;
    totalDiscountAmount: number;
    pricingTier: PricingTier;
    customerTier?: 'retail' | 'wholesale' | 'vip';
    priceOverrides: PriceOverrideLineEval[];
    makerMaxDiscountPct?: number;
  },
): PolicyEvaluationResult {
  if (!policy.enabled) {
    return { requiresApproval: false, actionType: 'DISCOUNT', reasons: [], severity: 'warning' };
  }

  const reasons: string[] = [];
  const hasBelowCost = params.priceOverrides.some((l) => l.isBelowCost);
  const hasWholesaleMismatch = params.priceOverrides.some((l) => l.isWholesaleOverride);
  const hasManualOverride = params.priceOverrides.some((l) => l.isManualOverride);

  if (hasBelowCost && policy.belowCostAlwaysRequiresApproval) {
    reasons.push('Below-cost unit price override always requires manager approval.');
  }
  if (hasWholesaleMismatch && policy.wholesaleOverrideRequiresApproval) {
    reasons.push(
      `Wholesale price applied to non-wholesale customer below MOQ (${policy.wholesaleMoqMinQty}).`,
    );
  }
  if (hasManualOverride && !hasBelowCost) {
    reasons.push('Manual unit price override requires manager approval.');
  }

  const effectiveDiscountPct =
    params.grossBeforeDiscount > 0
      ? Math.round((params.totalDiscountAmount / params.grossBeforeDiscount) * 10000) / 100
      : 0;
  const effectiveCap = Math.min(
    policy.discountAutoApprovePct,
    typeof params.makerMaxDiscountPct === 'number' ? params.makerMaxDiscountPct : 100,
  );
  if (params.totalDiscountAmount > 0 && effectiveDiscountPct > effectiveCap) {
    reasons.push(
      `Total manual discount (${effectiveDiscountPct.toFixed(1)}%) exceeds auto-approve threshold (${effectiveCap}%).`,
    );
  }

  const actionType: ApprovalActionType =
    hasBelowCost || hasWholesaleMismatch || hasManualOverride ? 'PRICE_OVERRIDE' : 'DISCOUNT';

  return {
    requiresApproval: reasons.length > 0,
    actionType,
    reasons,
    severity: hasBelowCost ? 'critical' : 'warning',
  };
}

// Structured payload snapshots for all 4 high-risk actions
export interface VoidPayloadSnapshot {
  kind: 'VOID';
  saleId: string;
  invoiceNo: string;
  warehouseId: string;
  customerId?: string;
  customerName?: string;
  paymentMethod: string;
  restock: boolean;
  original: {
    status: Sale['status'];
    total: number;
    subtotal: number;
    discountAmount: number;
    refundedAmount: number;
    itemsCount: number;
  };
  requested: {
    status: 'voided';
    refundedAmount: number;
    restock: boolean;
  };
  expectedStatus: Sale['status'];
  expectedRefundedAmount: number;
  expectedTotal: number;
}

export interface StockAdjustPayloadSnapshot {
  kind: 'STOCK_ADJUSTMENT';
  productId: string;
  sku: string;
  productName: string;
  warehouseId: string;
  unit: string;
  category: StockAdjustmentCategory;
  direction: 'in' | 'out';
  qty: number;
  unitCost: number;
  batchNo?: string;
  mfgDate?: string;
  expiryDate?: string;
  original: {
    stock: number;
    unitCost: number;
  };
  requested: {
    stock: number;
    qtyChange: number;
    totalValue: number;
    category: StockAdjustmentCategory;
  };
  expectedStock: number;
}

export interface DiscountPayloadSnapshot {
  kind: 'DISCOUNT';
  cartId: string;
  customerName: string;
  pricingTier: PricingTier;
  grossSubtotal: number;
  original: {
    discountAmount: number;
    discountPct: number;
    total: number;
  };
  requested: {
    discountAmount: number;
    discountPct: number;
    total: number;
  };
  lines: {
    productId: string;
    sku: string;
    name: string;
    qty: number;
    unitPrice: number;
    discount: number;
  }[];
  cartSignature: string;
}

export interface PriceOverridePayloadSnapshot {
  kind: 'PRICE_OVERRIDE';
  cartId: string;
  customerName: string;
  pricingTier: PricingTier;
  original: {
    subtotal: number;
    total: number;
    overrides: {
      productId: string;
      sku: string;
      name: string;
      qty: number;
      standardPrice: number;
      unitCost: number;
    }[];
  };
  requested: {
    subtotal: number;
    total: number;
    discountAmount: number;
    overrides: {
      productId: string;
      sku: string;
      name: string;
      qty: number;
      requestedPrice: number;
      isBelowCost: boolean;
      isWholesaleOverride: boolean;
    }[];
  };
  cartSignature: string;
}

export interface SupplierPaymentPayloadSnapshot {
  kind: 'SUPPLIER_PAYMENT';
  supplierId: string;
  supplierName: string;
  paymentDate: string;
  totalAmount: number;
  cashFromDrawer: number;
  shiftId?: string;
  parts: {
    method: string;
    amount: number;
    fundingSource: 'DRAWER' | 'SAFE' | 'BANK';
    ref?: string;
  }[];
  allocations: {
    purchaseId: string;
    poNumber: string;
    amount: number;
  }[];
  note?: string;
  expectedBalance: number;
  expectedCreditBalance: number;
  original: {
    balance: number;
    creditBalance: number;
  };
  requested: {
    totalAmount: number;
    cashFromDrawer: number;
    nextBalance: number;
  };
}

export interface BatchImportPayloadSnapshot {
  kind: 'BATCH_IMPORT';
  target: 'products' | 'customers' | 'suppliers';
  fileName: string;
  warehouseId: string;
  updateExisting: boolean;
  rowCount: number;
  createCount: number;
  updateCount: number;
  skipCount: number;
  truncatedForPinOnly?: boolean;
  rows: Record<string, unknown>[];
  original: {
    existingCount: number;
  };
  requested: {
    createCount: number;
    updateCount: number;
    skipCount: number;
  };
}

export interface PurchaseReceivePayloadSnapshot {
  kind: 'PURCHASE_RECEIVE';
  supplierId: string;
  supplierName: string;
  warehouseId: string;
  warehouseName: string;
  supplierInvoiceNo?: string;
  dueDate?: string;
  paidAmount: number;
  paidMethod: SupplierPaymentMethod;
  fundingSource: CashFundingSource;
  cashFromDrawer: number;
  shiftId?: string;
  note?: string;
  total: number;
  totalUnits: number;
  items: {
    productId: string;
    sku: string;
    name: string;
    qty: number;
    unitCost: number;
    lineTotal: number;
    expectedStock: number;
    batchNo?: string;
    expiryDate?: string;
  }[];
  original: {
    supplierBalance: number;
    totalUnits: number;
  };
  requested: {
    total: number;
    paidAmount: number;
    unpaidAddedToAp: number;
    cashFromDrawer: number;
    nextSupplierBalance: number;
  };
}

export interface BulkRetailPriceItemChange {
  productId: string;
  sku: string;
  name: string;
  cost: number;
  expectedRetailPrice: number;
  newRetailPrice: number;
  newMarginPct: number | null;
  priceFloor: number;
  isManualOverride: boolean;
  belowCost: boolean;
  belowMinMargin: boolean;
}

export interface BulkRetailPricePayloadSnapshot {
  kind: 'BULK_RETAIL_PRICE';
  scope: 'all' | 'category' | 'selected';
  scopeLabel: string;
  formula: string;
  formulaLabel: string;
  formulaValue: number;
  rounding: string;
  minMarginPct: number;
  totalTargets: number;
  changeCount: number;
  manualOverrideCount: number;
  belowGuardrailCount: number;
  belowCostCount: number;
  avgCurrentMarginPct: number | null;
  avgNewMarginPct: number | null;
  avgPriceDeltaPct: number | null;
  items: BulkRetailPriceItemChange[];
  original: {
    changeCount: number;
    avgMarginPct: number | null;
  };
  requested: {
    changeCount: number;
    manualOverrideCount: number;
    belowGuardrailCount: number;
    avgMarginPct: number | null;
  };
}

export interface StockTransferPayloadSnapshot {
  kind: 'STOCK_TRANSFER';
  transferId: string;
  transferNo: string;
  sourceWarehouseId: string;
  sourceWarehouseName: string;
  destinationWarehouseId: string;
  destinationWarehouseName: string;
  expectedVersion: number;
  itemCount: number;
  totalQty: number;
  totalValue: number;
  note?: string;
  items: {
    itemId: string;
    productId: string;
    sku: string;
    productName: string;
    qty: number;
    unit: string;
    batchNo?: string;
    expiryDate?: string;
    unitCostSnapshot: number;
  }[];
  original: {
    status: 'pending_approval';
    sourceWarehouseName: string;
  };
  requested: {
    status: 'in_transit';
    destinationWarehouseName: string;
    totalQty: number;
    totalValue: number;
  };
}

export type ApprovalPayloadSnapshot =
  | VoidPayloadSnapshot
  | StockAdjustPayloadSnapshot
  | DiscountPayloadSnapshot
  | PriceOverridePayloadSnapshot
  | BulkRetailPricePayloadSnapshot
  | SupplierPaymentPayloadSnapshot
  | BatchImportPayloadSnapshot
  | PurchaseReceivePayloadSnapshot
  | StockTransferPayloadSnapshot;

export function buildVoidPayloadSnapshot(sale: Sale, restock: boolean): VoidPayloadSnapshot {
  return {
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
}

export function buildStockAdjustPayloadSnapshot(params: {
  product: Product;
  warehouseId: string;
  direction: 'in' | 'out';
  qty: number;
  unitCost: number;
  category: StockAdjustmentCategory;
  batchNo?: string;
  mfgDate?: string;
  expiryDate?: string;
}): StockAdjustPayloadSnapshot {
  const safeQty = Math.max(1, Math.floor(params.qty));
  const nextStock =
    params.direction === 'in'
      ? params.product.stock + safeQty
      : Math.max(0, params.product.stock - safeQty);
  return {
    kind: 'STOCK_ADJUSTMENT',
    productId: params.product.id,
    sku: params.product.sku,
    productName: params.product.name,
    warehouseId: params.warehouseId,
    unit: params.product.unit,
    category: params.category,
    direction: params.direction,
    qty: safeQty,
    unitCost: Math.max(0, Number(params.unitCost) || 0),
    ...(params.batchNo?.trim() ? { batchNo: params.batchNo.trim().slice(0, 64) } : {}),
    ...(params.mfgDate?.trim() ? { mfgDate: params.mfgDate.trim().slice(0, 16) } : {}),
    ...(params.expiryDate?.trim() ? { expiryDate: params.expiryDate.trim().slice(0, 16) } : {}),
    original: {
      stock: params.product.stock,
      unitCost: params.product.lastCost,
    },
    requested: {
      stock: nextStock,
      qtyChange: params.direction === 'in' ? safeQty : -safeQty,
      totalValue: Math.round(safeQty * Math.max(0, Number(params.unitCost) || 0)),
      category: params.category,
    },
    expectedStock: params.product.stock,
  };
}

export function parseApprovalPayload(payloadJson: string): ApprovalPayloadSnapshot | null {
  try {
    const parsed = JSON.parse(payloadJson) as ApprovalPayloadSnapshot;
    if (!parsed || typeof parsed !== 'object' || !('kind' in parsed)) return null;
    return parsed;
  } catch {
    return null;
  }
}

export interface DiffRow {
  label: string;
  before: string;
  after: string;
  highlight?: 'danger' | 'warning' | 'neutral';
}

export function buildApprovalDiffRows(
  req: ApprovalRequest,
  currency: CurrencyCode,
): DiffRow[] {
  const payload = parseApprovalPayload(req.payloadJson);
  if (!payload) return [];

  if (payload.kind === 'VOID') {
    return [
      {
        label: 'Invoice Status',
        before: payload.original.status,
        after: 'voided',
        highlight: 'danger',
      },
      {
        label: 'Net Invoice Value',
        before: formatMoney(payload.original.total, currency),
        after: formatMoney(0, currency),
        highlight: 'danger',
      },
      {
        label: 'Refunded Amount',
        before: formatMoney(payload.original.refundedAmount, currency),
        after: formatMoney(payload.requested.refundedAmount, currency),
        highlight: 'warning',
      },
      {
        label: 'Restock Inventory',
        before: `${payload.original.itemsCount} line(s) sold`,
        after: payload.restock ? 'Yes (return to FIFO/FEFO)' : 'No (write-off)',
        highlight: 'neutral',
      },
    ];
  }

  if (payload.kind === 'STOCK_ADJUSTMENT') {
    const delta = payload.requested.qtyChange > 0
      ? `+${payload.requested.qtyChange}`
      : `${payload.requested.qtyChange}`;
    return [
      {
        label: 'Stock Quantity',
        before: `${payload.original.stock} ${payload.unit}`,
        after: `${payload.requested.stock} ${payload.unit} (${delta})`,
        highlight: payload.direction === 'out' ? 'danger' : 'warning',
      },
      {
        label: 'Adjustment Reason',
        before: 'Manual request',
        after: payload.category.replace('_', ' ').toUpperCase(),
        highlight: 'neutral',
      },
      {
        label: 'Layer Unit Cost',
        before: formatMoney(payload.original.unitCost, currency),
        after: formatMoney(payload.unitCost, currency),
        highlight: 'neutral',
      },
      {
        label: 'Total Value Impact',
        before: formatMoney(0, currency),
        after: `${payload.direction === 'out' ? '-' : '+'}${formatMoney(payload.requested.totalValue, currency)}`,
        highlight: payload.direction === 'out' ? 'danger' : 'warning',
      },
    ];
  }

  if (payload.kind === 'DISCOUNT') {
    return [
      {
        label: 'Discount Amount',
        before: `${formatMoney(payload.original.discountAmount, currency)} (${payload.original.discountPct.toFixed(1)}%)`,
        after: `${formatMoney(payload.requested.discountAmount, currency)} (${payload.requested.discountPct.toFixed(1)}%)`,
        highlight: 'warning',
      },
      {
        label: 'Order Total',
        before: formatMoney(payload.original.total, currency),
        after: formatMoney(payload.requested.total, currency),
        highlight: 'warning',
      },
    ];
  }

  if (payload.kind === 'SUPPLIER_PAYMENT') {
    const methodSummary = payload.parts
      .map((p) => `${p.method.replace('_', ' ').toUpperCase()} (${p.fundingSource}): ${formatMoney(p.amount, currency)}`)
      .join(' + ');
    const rows: DiffRow[] = [
      {
        label: 'Supplier Payable',
        before: formatMoney(payload.original.balance, currency),
        after: formatMoney(payload.requested.nextBalance, currency),
        highlight: 'warning',
      },
      {
        label: 'Payment Total',
        before: formatMoney(0, currency),
        after: formatMoney(payload.requested.totalAmount, currency),
        highlight: payload.requested.cashFromDrawer > 0 ? 'danger' : 'warning',
      },
      {
        label: 'POS Drawer Pay Out',
        before: formatMoney(0, currency),
        after: payload.requested.cashFromDrawer > 0
          ? `-${formatMoney(payload.requested.cashFromDrawer, currency)}`
          : 'None (Bank/Safe)',
        highlight: payload.requested.cashFromDrawer > 0 ? 'danger' : 'neutral',
      },
      {
        label: 'Tenders',
        before: `${payload.allocations.length} PO(s) allocated`,
        after: methodSummary,
        highlight: 'neutral',
      },
    ];
    return rows;
  }

  if (payload.kind === 'BATCH_IMPORT') {
    const label =
      payload.target === 'products'
        ? 'Products'
        : payload.target === 'customers'
          ? 'Customers'
          : 'Suppliers';
    const nextTotal = payload.original.existingCount + payload.requested.createCount;
    const rows: DiffRow[] = [
      {
        label: `${label} Total`,
        before: `${payload.original.existingCount.toLocaleString()} existing`,
        after: `~${nextTotal.toLocaleString()} (+${payload.requested.createCount})`,
        highlight: payload.requested.updateCount > 0 ? 'danger' : 'warning',
      },
      {
        label: 'Update / Overwrite',
        before: payload.updateExisting ? 'Overwrite enabled' : 'Skip existing',
        after:
          payload.requested.updateCount > 0
            ? `${payload.requested.updateCount} record(s) overwritten`
            : '0 overwritten',
        highlight: payload.requested.updateCount > 0 ? 'danger' : 'neutral',
      },
      {
        label: 'Batch Rows',
        before: payload.fileName || 'Uploaded file',
        after: `${payload.rowCount} valid (${payload.requested.skipCount} skipped)`,
        highlight: 'neutral',
      },
    ];
    if (payload.truncatedForPinOnly) {
      rows.push({
        label: 'Execution Mode',
        before: 'Large file (>60 KB)',
        after: 'Inline Manager PIN Override',
        highlight: 'warning',
      });
    }
    return rows;
  }

  if (payload.kind === 'PURCHASE_RECEIVE') {
    const methodLabel =
      payload.paidAmount > 0
        ? `${payload.paidMethod.replace('_', ' ').toUpperCase()} (${payload.fundingSource})`
        : '100% Credit (AP)';
    const rows: DiffRow[] = [
      {
        label: 'PO / GRN Total',
        before: formatMoney(0, currency),
        after: formatMoney(payload.requested.total, currency),
        highlight: payload.requested.cashFromDrawer > 0 ? 'danger' : 'warning',
      },
      {
        label: 'Stock Received',
        before: `${payload.items.length} line(s)`,
        after: `+${payload.totalUnits.toLocaleString()} units (${payload.warehouseName})`,
        highlight: 'warning',
      },
      {
        label: 'Supplier Payable (AP)',
        before: formatMoney(payload.original.supplierBalance, currency),
        after: formatMoney(payload.requested.nextSupplierBalance, currency),
        highlight: payload.requested.unpaidAddedToAp > 0 ? 'warning' : 'neutral',
      },
      {
        label: 'POS Drawer Pay Out',
        before: formatMoney(0, currency),
        after:
          payload.requested.cashFromDrawer > 0
            ? `-${formatMoney(payload.requested.cashFromDrawer, currency)}`
            : `None (${methodLabel})`,
        highlight: payload.requested.cashFromDrawer > 0 ? 'danger' : 'neutral',
      },
    ];
    if (payload.supplierInvoiceNo || payload.dueDate) {
      rows.push({
        label: 'Invoice / Due Date',
        before: payload.supplierInvoiceNo || 'No Inv #',
        after: payload.dueDate || 'COD / No due date',
        highlight: 'neutral',
      });
    }
    return rows;
  }

  if (payload.kind === 'BULK_RETAIL_PRICE') {
    const rows: DiffRow[] = [
      {
        label: 'Scope & Formula',
        before: `${payload.scopeLabel} (${payload.totalTargets} item${payload.totalTargets === 1 ? '' : 's'})`,
        after: `${payload.formulaLabel} (${payload.formulaValue})`,
        highlight: 'neutral',
      },
      {
        label: 'Average Margin %',
        before:
          payload.avgCurrentMarginPct !== null
            ? `${payload.avgCurrentMarginPct.toFixed(1)}%`
            : '—',
        after:
          payload.avgNewMarginPct !== null
            ? `${payload.avgNewMarginPct.toFixed(1)}%${payload.minMarginPct > 0 ? ` (floor ${payload.minMarginPct}%)` : ''}`
            : '—',
        highlight: payload.belowGuardrailCount > 0 ? 'danger' : 'warning',
      },
      {
        label: 'Guardrail Alerts',
        before: `${payload.changeCount} price change(s) · ${payload.manualOverrideCount} manual`,
        after:
          payload.belowGuardrailCount > 0
            ? `${payload.belowGuardrailCount} BELOW FLOOR (${payload.belowCostCount} below cost)`
            : 'All items meet floor',
        highlight: payload.belowGuardrailCount > 0 ? 'danger' : 'neutral',
      },
    ];
    const previewLimit = 12;
    const shown = payload.items.slice(0, previewLimit);
    for (const item of shown) {
      const flags: string[] = [];
      if (item.belowCost) flags.push('BELOW COST');
      else if (item.belowMinMargin) flags.push('BELOW FLOOR');
      if (item.isManualOverride) flags.push('MANUAL');
      const marginTxt = item.newMarginPct !== null ? ` · M ${item.newMarginPct.toFixed(1)}%` : '';
      rows.push({
        label: `${item.name} (${item.sku})`,
        before: formatMoney(item.expectedRetailPrice, currency),
        after: `${formatMoney(item.newRetailPrice, currency)}${marginTxt}${flags.length ? ` · ${flags.join(' / ')}` : ''}`,
        highlight: item.belowCost || item.belowMinMargin ? 'danger' : item.isManualOverride ? 'warning' : 'neutral',
      });
    }
    if (payload.items.length > previewLimit) {
      rows.push({
        label: 'Additional Products',
        before: `${payload.items.length - previewLimit} more item(s)`,
        after: 'Included in this single approval',
        highlight: 'neutral',
      });
    }
    return rows;
  }

  if (payload.kind === 'STOCK_TRANSFER') {
    const rows: DiffRow[] = [
      {
        label: 'Transfer Route',
        before: payload.sourceWarehouseName,
        after: `→ ${payload.destinationWarehouseName}`,
        highlight: 'warning',
      },
      {
        label: 'Status Transition',
        before: 'pending_approval',
        after: 'in_transit (FIFO deduct)',
        highlight: 'warning',
      },
      {
        label: 'Total Units / Lines',
        before: `${payload.itemCount} line(s)`,
        after: `${payload.totalQty.toLocaleString()} unit(s)`,
        highlight: 'neutral',
      },
      {
        label: 'Estimated Cost Value',
        before: formatMoney(0, currency),
        after: formatMoney(payload.totalValue, currency),
        highlight: 'neutral',
      },
    ];
    for (const item of payload.items.slice(0, 8)) {
      const batchTxt = item.batchNo ? ` · Batch ${item.batchNo}` : '';
      const expTxt = item.expiryDate ? ` · Exp ${item.expiryDate}` : '';
      rows.push({
        label: `${item.productName} (${item.sku})`,
        before: `${item.qty} ${item.unit}`,
        after: `${formatMoney(item.unitCostSnapshot, currency)}/u${batchTxt}${expTxt}`,
        highlight: 'neutral',
      });
    }
    if (payload.items.length > 8) {
      rows.push({
        label: 'Additional Lines',
        before: `${payload.items.length - 8} more item(s)`,
        after: 'Included in transfer dispatch',
        highlight: 'neutral',
      });
    }
    return rows;
  }

  // PRICE_OVERRIDE
  const rows: DiffRow[] = payload.requested.overrides.map((ov) => {
    const orig = payload.original.overrides.find((o) => o.productId === ov.productId);
    const flags: string[] = [];
    if (ov.isBelowCost) flags.push('BELOW COST');
    if (ov.isWholesaleOverride) flags.push('WS OVERRIDE');
    return {
      label: `${ov.name} (×${ov.qty})`,
      before: formatMoney(orig?.standardPrice ?? ov.requestedPrice, currency),
      after: `${formatMoney(ov.requestedPrice, currency)}${flags.length ? ` · ${flags.join(' / ')}` : ''}`,
      highlight: ov.isBelowCost ? 'danger' : 'warning',
    };
  });
  rows.push({
    label: 'Order Total',
    before: formatMoney(payload.original.total, currency),
    after: formatMoney(payload.requested.total, currency),
    highlight: 'warning',
  });
  return rows;
}

// ---------------------------------------------------------------------------
// Maker Re-Edit & Resubmit State Machine (PENDING <-> MODIFIED -> TERMINAL)
// ---------------------------------------------------------------------------

export const MAX_APPROVAL_REVISIONS = 10;
export const MAX_REVISION_HISTORY_JSON_LEN = 16000;

export type ApprovalTransitionAction =
  | 'SAVE_DRAFT'
  | 'RESUBMIT'
  | 'APPROVE'
  | 'REJECT'
  | 'CANCEL'
  | 'EXPIRE';

export interface ApprovalRevisionEntry {
  revision: number;
  action: 'SAVE_DRAFT' | 'RESUBMIT';
  fromStatus: 'PENDING' | 'MODIFIED';
  toStatus: 'PENDING' | 'MODIFIED';
  modifiedAtMs: number;
  modifiedBy: string;
  modificationNote: string;
  previousSummary: string;
  nextSummary: string;
  previousReason: string;
  nextReason: string;
}

export function isOpenApprovalStatus(
  status: ApprovalRequest['status'],
): status is 'PENDING' | 'MODIFIED' {
  return status === 'PENDING' || status === 'MODIFIED';
}

export function isTerminalApprovalStatus(status: ApprovalRequest['status']): boolean {
  return (
    status === 'APPROVED' ||
    status === 'REJECTED' ||
    status === 'EXPIRED' ||
    status === 'CANCELLED'
  );
}

/**
 * Pure finite state machine enforcing:
 * - Only PENDING or MODIFIED requests can be edited/resubmitted by the maker.
 * - Checker approval is strictly allowed ONLY from PENDING (never from a MODIFIED draft).
 * - Terminal states (APPROVED, REJECTED, EXPIRED, CANCELLED) are permanently immutable.
 */
export function resolveApprovalStatusTransition(
  current: ApprovalRequest['status'],
  action: ApprovalTransitionAction,
): { ok: true; nextStatus: ApprovalRequest['status'] } | { ok: false; error: string } {
  if (isTerminalApprovalStatus(current)) {
    return {
      ok: false,
      error: `Request is already ${current} and cannot be modified.`,
    };
  }

  switch (action) {
    case 'SAVE_DRAFT':
      return { ok: true, nextStatus: 'MODIFIED' };
    case 'RESUBMIT':
      return { ok: true, nextStatus: 'PENDING' };
    case 'APPROVE':
      if (current === 'MODIFIED') {
        return {
          ok: false,
          error:
            'Request is currently being modified by the maker. Wait until the maker resubmits it for review.',
        };
      }
      return { ok: true, nextStatus: 'APPROVED' };
    case 'REJECT':
      return { ok: true, nextStatus: 'REJECTED' };
    case 'CANCEL':
      return { ok: true, nextStatus: 'CANCELLED' };
    case 'EXPIRE':
      return { ok: true, nextStatus: 'EXPIRED' };
  }
}

export function canMakerModifyRequest(
  req: Pick<ApprovalRequest, 'status' | 'approvalMode' | 'makerUserId'>,
  actorUserId: string,
): boolean {
  if (!isOpenApprovalStatus(req.status)) return false;
  if (req.approvalMode !== 'queue') return false;
  return isSelfApproval(req.makerUserId, actorUserId);
}

export function parseRevisionHistory(raw?: string): ApprovalRevisionEntry[] {
  if (!raw || typeof raw !== 'string') return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (entry): entry is ApprovalRevisionEntry =>
        Boolean(entry) &&
        typeof entry === 'object' &&
        typeof entry.revision === 'number' &&
        typeof entry.modifiedAtMs === 'number' &&
        typeof entry.modifiedBy === 'string' &&
        typeof entry.modificationNote === 'string',
    );
  } catch {
    return [];
  }
}

export function appendRevisionHistory(
  existingJson: string | undefined,
  entry: ApprovalRevisionEntry,
): string {
  const sanitized: ApprovalRevisionEntry = {
    revision: Math.max(1, Math.floor(entry.revision)),
    action: entry.action,
    fromStatus: entry.fromStatus,
    toStatus: entry.toStatus,
    modifiedAtMs: entry.modifiedAtMs,
    modifiedBy: entry.modifiedBy.trim().slice(0, 120),
    modificationNote: entry.modificationNote.trim().slice(0, 300),
    previousSummary: entry.previousSummary.trim().slice(0, 200),
    nextSummary: entry.nextSummary.trim().slice(0, 200),
    previousReason: entry.previousReason.trim().slice(0, 240),
    nextReason: entry.nextReason.trim().slice(0, 240),
  };
  let list = [...parseRevisionHistory(existingJson), sanitized].slice(-MAX_APPROVAL_REVISIONS);
  let encoded = JSON.stringify(list);
  while (encoded.length > MAX_REVISION_HISTORY_JSON_LEN && list.length > 1) {
    list = list.slice(1);
    encoded = JSON.stringify(list);
  }
  return encoded;
}

