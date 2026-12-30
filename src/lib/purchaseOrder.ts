/**
 * Pure, vendor-neutral Purchase Order (PO) Domain Engine.
 * Zero database / framework dependencies — reusable across Firestore, PostgreSQL/SQL, Node, or browser.
 *
 * Lifecycle State Machine:
 *   draft -> pending_checker | cancelled
 *   pending_checker -> approved | rejected | draft | cancelled
 *   rejected -> draft | cancelled
 *   approved -> pending_receive_check | cancelled
 *   pending_receive_check -> partially_received | completed | completed_variance | cancelled
 *   partially_received -> pending_receive_check | completed | completed_variance
 *   Terminal (locked): completed, completed_variance, cancelled
 */

import { autoMapColumns } from './spreadsheetParser';
import { normalizeDateInput } from './expiry';
import { roundHalfAwayFromZero } from './accounting';
import type { Product } from '../types/erp';

// ---------------------------------------------------------------------------
// 1. Canonical Types & Constants
// ---------------------------------------------------------------------------

export type PoStatus =
  | 'draft'
  | 'pending_checker'
  | 'approved'
  | 'rejected'
  | 'pending_receive_check'
  | 'partially_received'
  | 'completed'
  | 'completed_variance'
  | 'cancelled';

export type PoCostPolicy = 'last_cost' | 'wac';

export type PoVarianceReason =
  | 'none'
  | 'short_delivery'
  | 'over_delivery'
  | 'damaged'
  | 'bonus_foc'
  | 'wrong_item'
  | 'price_change'
  | 'extra_item'
  | 'other';

export type PoDuplicateStrategy = 'consolidate' | 'skip';

export type PoAuditAction =
  | 'CREATED'
  | 'IMPORTED_DRAFT'
  | 'UPDATED_DRAFT'
  | 'SUBMITTED_FOR_CHECK'
  | 'RETURNED_TO_DRAFT'
  | 'APPROVED'
  | 'REJECTED'
  | 'ADMIN_OVERRIDE_APPROVED'
  | 'SUBMITTED_FOR_RECEIVE_CHECK'
  | 'RECEIPT_POSTED'
  | 'RECEIPT_POSTED_PARTIAL'
  | 'RECEIPT_POSTED_VARIANCE'
  | 'CANCELLED';

export interface PurchaseOrderLine {
  lineId: string;
  productId?: string;
  sku: string;
  barcode?: string;
  productName: string;
  unit: string;
  isNewProduct: boolean;
  isExtraItem: boolean;
  orderedQty: number;
  unitCostOrdered: number;
  receivedQty: number;
  bonusQty: number;
  unitCostReceived: number;
  varianceReason: PoVarianceReason;
  varianceNote?: string;
  batchNo?: string;
  expiryDate?: string;
  previousStock?: number;
  previousCost?: number;
  appliedUnitCost?: number;
}

export interface PurchaseOrder {
  id: string;
  ownerId: string;
  poNumber: string;
  grnNumber?: string;
  supplierId: string;
  supplierName: string;
  warehouseId: string;
  warehouseName?: string;
  status: PoStatus;
  costPolicy: PoCostPolicy;
  sourceType: 'manual' | 'bulk_import';
  importFileName?: string;
  expectedDate?: string;
  supplierInvoiceNo?: string;
  dueDate?: string;
  note?: string;
  items: PurchaseOrderLine[];
  orderedTotal: number;
  receivedTotal: number;
  paidAmount: number;
  paidMethod?: 'cash' | 'bank' | 'kbzpay' | 'wavepay' | 'ayapay' | 'cbpay' | 'credit_note';
  fundingSource?: 'DRAWER' | 'SAFE' | 'BANK';
  currency: string;
  // Maker-Checker Metadata (Order Approval)
  makerId: string;
  makerName: string;
  makerEmail?: string;
  makerRole?: string;
  checkerId?: string;
  checkerName?: string;
  checkerEmail?: string;
  checkerRole?: string;
  checkedAtMs?: number;
  checkerComment?: string;
  // Admin Override Governance
  adminOverride?: boolean;
  overrideReason?: string;
  // Receipt Checker Metadata
  receiveMakerId?: string;
  receiveMakerName?: string;
  receiveCheckerId?: string;
  receiveCheckerName?: string;
  receiveCheckedAtMs?: number;
  receiveAdminOverride?: boolean;
  receiveOverrideReason?: string;
  // Idempotency & Posting Guard
  revision: number;
  hasVariance: boolean;
  idempotencyKey?: string;
  postedPurchaseId?: string;
  postedAtMs?: number;
  cancelReason?: string;
  createdAtMs: number;
  updatedAtMs: number;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface PoAuditLogEntry {
  id: string;
  ownerId: string;
  poId: string;
  poNumber: string;
  action: PoAuditAction;
  fromStatus?: PoStatus | null;
  toStatus: PoStatus;
  actorId: string;
  actorName: string;
  actorEmail?: string;
  actorRole?: string;
  adminOverride: boolean;
  comment?: string;
  metaJson?: string;
  createdAtMs: number;
  createdAt?: unknown;
}

export const PO_STATUS_LABELS: Record<PoStatus, string> = {
  draft: 'Draft',
  pending_checker: 'Pending Checker',
  approved: 'Approved',
  rejected: 'Rejected',
  pending_receive_check: 'Pending Receive Check',
  partially_received: 'Partially Received',
  completed: 'Completed',
  completed_variance: 'Completed (Variance)',
  cancelled: 'Cancelled',
};

export const PO_VARIANCE_REASON_LABELS: Record<PoVarianceReason, string> = {
  none: 'None (Exact Match)',
  short_delivery: 'Short Delivery',
  over_delivery: 'Over Delivery',
  damaged: 'Damaged in Transit',
  bonus_foc: 'Bonus / FOC Goods',
  wrong_item: 'Wrong Item Substituted',
  price_change: 'Supplier Price Change',
  extra_item: 'Unordered Extra Item',
  other: 'Other (See Note)',
};

export const PO_COST_POLICY_LABELS: Record<PoCostPolicy, string> = {
  last_cost: 'Last Cost',
  wac: 'Weighted Average Cost (WAC)',
};

export const PO_TERMINAL_STATUSES: readonly PoStatus[] = [
  'completed',
  'completed_variance',
  'cancelled',
];

export const PO_ALLOWED_TRANSITIONS: Record<PoStatus, readonly PoStatus[]> = {
  draft: ['pending_checker', 'cancelled'],
  pending_checker: ['approved', 'rejected', 'draft', 'cancelled'],
  rejected: ['draft', 'cancelled'],
  approved: ['pending_receive_check', 'cancelled'],
  pending_receive_check: ['partially_received', 'completed', 'completed_variance', 'cancelled'],
  partially_received: ['pending_receive_check', 'completed', 'completed_variance'],
  completed: [],
  completed_variance: [],
  cancelled: [],
};

// ---------------------------------------------------------------------------
// 2. State Machine & Strict Guards
// ---------------------------------------------------------------------------

export function isPoTerminalStatus(status: PoStatus): boolean {
  return PO_TERMINAL_STATUSES.includes(status);
}

export function canTransitionPoStatus(from: PoStatus, to: PoStatus): boolean {
  return (PO_ALLOWED_TRANSITIONS[from] ?? []).includes(to);
}

export function assertPoTransition(from: PoStatus, to: PoStatus): void {
  if (!canTransitionPoStatus(from, to)) {
    throw new Error(
      `Invalid Purchase Order status transition: "${PO_STATUS_LABELS[from]}" -> "${PO_STATUS_LABELS[to]}".`,
    );
  }
}

export interface PoSoDCheckInput {
  makerId: string;
  checkerId: string;
  checkerRole?: string;
  adminOverride?: boolean;
  overrideReason?: string;
  actionLabel?: string;
}

export interface PoSoDCheckResult {
  allowed: boolean;
  isOverride: boolean;
  reason?: string;
}

/**
 * Enforces Separation of Duties (maker_id != checker_id) with optional audited Admin Override.
 * Only 'owner' or 'admin' roles may invoke override, and a meaningful reason (>= 5 chars) is mandatory.
 */
export function evaluatePoSoD(input: PoSoDCheckInput): PoSoDCheckResult {
  const makerId = (input.makerId || '').trim();
  const checkerId = (input.checkerId || '').trim();
  const label = input.actionLabel || 'approve this Purchase Order';

  if (!makerId || !checkerId) {
    return { allowed: false, isOverride: false, reason: 'Maker and checker identities are required.' };
  }
  if (makerId !== checkerId) {
    return { allowed: true, isOverride: false };
  }

  // Self-approval attempt
  const role = (input.checkerRole || '').toLowerCase();
  const canOverrideRole = role === 'owner' || role === 'admin';
  if (input.adminOverride && canOverrideRole) {
    const cleanReason = (input.overrideReason || '').trim();
    if (cleanReason.length < 5) {
      return {
        allowed: false,
        isOverride: true,
        reason: 'Admin override requires a written audit reason (at least 5 characters).',
      };
    }
    return { allowed: true, isOverride: true };
  }

  return {
    allowed: false,
    isOverride: false,
    reason: canOverrideRole
      ? `Separation of Duties violation: you cannot ${label} that you created without enabling Audited Admin Override and entering a reason.`
      : `Separation of Duties violation: maker (${makerId}) cannot ${label}. A different checker is required.`,
  };
}

export function assertPoSoD(input: PoSoDCheckInput): { isOverride: boolean } {
  const res = evaluatePoSoD(input);
  if (!res.allowed) {
    throw new Error(res.reason || 'Separation of Duties check failed.');
  }
  return { isOverride: res.isOverride };
}

/**
 * STRICT NO-STOCK-ON-CREATE GUARD:
 * Rejects receipt posting for draft, pending_checker, rejected, cancelled, or already-completed POs,
 * and rejects duplicate posting if postedAtMs is already set.
 */
export function assertPoCanPostReceipt(
  po: Pick<PurchaseOrder, 'status' | 'postedAtMs' | 'poNumber'>,
): void {
  if (po.status === 'draft') {
    throw new Error(
      `No-Stock-On-Create Guard: PO ${po.poNumber} is still a Draft and cannot mutate stock.`,
    );
  }
  if (po.status === 'pending_checker') {
    throw new Error(
      `No-Stock-On-Create Guard: PO ${po.poNumber} is Pending Checker approval and cannot mutate stock.`,
    );
  }
  if (po.status === 'rejected') {
    throw new Error(`PO ${po.poNumber} was Rejected and cannot be posted to inventory.`);
  }
  if (po.status === 'cancelled') {
    throw new Error(`PO ${po.poNumber} is Cancelled and permanently locked against stock posting.`);
  }
  if (po.status === 'completed' || po.status === 'completed_variance') {
    throw new Error(`Idempotency Guard: PO ${po.poNumber} has already been finalized (${po.status}).`);
  }
  if (po.postedAtMs && po.postedAtMs > 0 && po.status !== 'partially_received') {
    throw new Error(`Idempotency Guard: PO ${po.poNumber} receipt was already posted.`);
  }
  if (po.status !== 'pending_receive_check' && po.status !== 'partially_received') {
    throw new Error(
      `PO ${po.poNumber} must be in Pending Receive Check status before posting stock (current: ${po.status}).`,
    );
  }
}

/**
 * Deterministic idempotency key for atomic receipt posting.
 * Scoped by tenant + PO ID + revision so double-clicks or network retries cannot double-post stock.
 */
export function buildPoReceiptIdempotencyKey(tenantId: string, poId: string, revision: number): string {
  const safeTenant = tenantId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 32);
  const safePo = poId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48);
  const safeRev = Math.max(1, Math.floor(Number(revision) || 1));
  return `PO_RCV_${safeTenant}_${safePo}_R${safeRev}`;
}

// ---------------------------------------------------------------------------
// 3. Cost Policy Engine (Last Cost & Weighted Average Cost)
// ---------------------------------------------------------------------------

export interface CostCalcInput {
  policy: PoCostPolicy;
  liveStock: number;
  liveUnitCost: number;
  receivedPaidQty: number;
  bonusQty?: number;
  receivedUnitCost: number;
}

/**
 * Computes the next inventory unit cost under 'last_cost' or 'wac' (Weighted Average Cost).
 * - Under 'last_cost': adopts receivedUnitCost (or keeps liveUnitCost if paid qty is 0).
 * - Under 'wac': (liveStock * liveUnitCost + receivedPaidQty * receivedUnitCost) / (liveStock + receivedPaidQty + bonusQty).
 *   Bonus/FOC units dilute the average cost realistically. Guards against negative stock & divide-by-zero.
 */
export function computeNextUnitCost(input: CostCalcInput): number {
  const liveStock = Math.max(0, Number(input.liveStock) || 0);
  const liveCost = Math.max(0, Number(input.liveUnitCost) || 0);
  const paidQty = Math.max(0, Number(input.receivedPaidQty) || 0);
  const bonusQty = Math.max(0, Number(input.bonusQty) || 0);
  const rcvCost = Math.max(0, Number(input.receivedUnitCost) || 0);
  const incomingTotalQty = paidQty + bonusQty;

  if (incomingTotalQty <= 0) return roundHalfAwayFromZero(liveCost);

  if (input.policy === 'last_cost') {
    return paidQty > 0 ? roundHalfAwayFromZero(rcvCost) : roundHalfAwayFromZero(liveCost);
  }

  // WAC
  const totalQty = liveStock + incomingTotalQty;
  if (totalQty <= 0) return roundHalfAwayFromZero(rcvCost);
  const totalValue = liveStock * liveCost + paidQty * rcvCost;
  return Math.max(0, roundHalfAwayFromZero(totalValue / totalQty));
}

// ---------------------------------------------------------------------------
// 4. Totals & Variance Validation
// ---------------------------------------------------------------------------

export interface PoLineValidationError {
  lineId: string;
  productName: string;
  message: string;
}

export interface PoReceiptValidationResult {
  valid: boolean;
  errors: PoLineValidationError[];
  hasVariance: boolean;
  isPartial: boolean;
  recommendedStatus: 'completed' | 'completed_variance' | 'partially_received';
  orderedTotal: number;
  receivedTotal: number;
  varianceLineCount: number;
  extraLineCount: number;
  totalBonusUnits: number;
  totalReceivedUnits: number;
  totalOrderedUnits: number;
}

export function computePoTotals(items: ReadonlyArray<PurchaseOrderLine>): {
  orderedTotal: number;
  receivedTotal: number;
  totalOrderedUnits: number;
  totalReceivedUnits: number;
  totalBonusUnits: number;
} {
  let orderedTotal = 0;
  let receivedTotal = 0;
  let totalOrderedUnits = 0;
  let totalReceivedUnits = 0;
  let totalBonusUnits = 0;

  for (const line of items) {
    const oQty = Math.max(0, Number(line.orderedQty) || 0);
    const oCost = Math.max(0, Number(line.unitCostOrdered) || 0);
    const rQty = Math.max(0, Number(line.receivedQty) || 0);
    const rCost = Math.max(0, Number(line.unitCostReceived) || 0);
    const bQty = Math.max(0, Number(line.bonusQty) || 0);

    orderedTotal += roundHalfAwayFromZero(oQty * oCost);
    receivedTotal += roundHalfAwayFromZero(rQty * rCost);
    totalOrderedUnits += oQty;
    totalReceivedUnits += rQty;
    totalBonusUnits += bQty;
  }

  return { orderedTotal, receivedTotal, totalOrderedUnits, totalReceivedUnits, totalBonusUnits };
}

/**
 * Checks whether a single PO line has a quantity, cost, bonus, or extra-item variance.
 */
export function lineHasDiscrepancy(line: PurchaseOrderLine): boolean {
  if (line.isExtraItem) return true;
  if (Number(line.receivedQty) !== Number(line.orderedQty)) return true;
  if (Number(line.bonusQty) > 0) return true;
  if (roundHalfAwayFromZero(line.unitCostReceived) !== roundHalfAwayFromZero(line.unitCostOrdered)) {
    return true;
  }
  return false;
}

/**
 * Strictly validates receipt lines before posting:
 * - Rejects negative qty/cost/bonus.
 * - Requires variance_reason != 'none' whenever received_qty != ordered_qty OR is_extra_item is true.
 * - Requires varianceNote when variance_reason === 'other'.
 * - Computes recommended status: 'partially_received', 'completed_variance', or 'completed'.
 */
export function validatePoReceiptLines(
  items: ReadonlyArray<PurchaseOrderLine>,
  options?: { markAsPartial?: boolean },
): PoReceiptValidationResult {
  const errors: PoLineValidationError[] = [];
  if (!items.length) {
    errors.push({
      lineId: 'po',
      productName: 'Purchase Order',
      message: 'At least one line item is required.',
    });
  }

  let hasVariance = false;
  let varianceLineCount = 0;
  let extraLineCount = 0;
  let anyShortfall = false;
  let anyDelivered = false;

  for (const line of items) {
    const oQty = Number(line.orderedQty);
    const rQty = Number(line.receivedQty);
    const bQty = Number(line.bonusQty || 0);
    const oCost = Number(line.unitCostOrdered);
    const rCost = Number(line.unitCostReceived);

    if (!Number.isFinite(oQty) || oQty < 0 || !Number.isFinite(rQty) || rQty < 0 || !Number.isFinite(bQty) || bQty < 0) {
      errors.push({
        lineId: line.lineId,
        productName: line.productName,
        message: 'Quantities cannot be negative or invalid.',
      });
      continue;
    }
    if (!Number.isFinite(oCost) || oCost < 0 || !Number.isFinite(rCost) || rCost < 0) {
      errors.push({
        lineId: line.lineId,
        productName: line.productName,
        message: 'Unit costs cannot be negative or invalid.',
      });
      continue;
    }
    if (rQty + bQty > 0) anyDelivered = true;
    if (line.isExtraItem) extraLineCount += 1;
    if (!line.isExtraItem && rQty < oQty) anyShortfall = true;

    const requiresVarianceReason = line.isExtraItem || rQty !== oQty;
    const isLineDiscrepant = lineHasDiscrepancy(line);
    if (isLineDiscrepant) {
      hasVariance = true;
      varianceLineCount += 1;
    }

    if (requiresVarianceReason && (!line.varianceReason || line.varianceReason === 'none')) {
      errors.push({
        lineId: line.lineId,
        productName: line.productName,
        message: line.isExtraItem
          ? 'Variance reason is required for unordered extra items.'
          : `Variance reason is required because received qty (${rQty}) ≠ ordered qty (${oQty}).`,
      });
    }

    if (line.varianceReason === 'other' && !(line.varianceNote || '').trim()) {
      errors.push({
        lineId: line.lineId,
        productName: line.productName,
        message: 'Please provide a note when Variance Reason is "Other".',
      });
    }
  }

  if (!anyDelivered) {
    errors.push({
      lineId: 'po',
      productName: 'Purchase Order',
      message: 'At least one item must have received or bonus quantity greater than 0 to post a receipt.',
    });
  }

  const totals = computePoTotals(items);
  const isPartial = Boolean(options?.markAsPartial && anyShortfall);
  const recommendedStatus: 'completed' | 'completed_variance' | 'partially_received' = isPartial
    ? 'partially_received'
    : hasVariance
      ? 'completed_variance'
      : 'completed';

  return {
    valid: errors.length === 0,
    errors,
    hasVariance,
    isPartial,
    recommendedStatus,
    orderedTotal: totals.orderedTotal,
    receivedTotal: totals.receivedTotal,
    varianceLineCount,
    extraLineCount,
    totalBonusUnits: totals.totalBonusUnits,
    totalReceivedUnits: totals.totalReceivedUnits,
    totalOrderedUnits: totals.totalOrderedUnits,
  };
}

// ---------------------------------------------------------------------------
// 5. Excel / CSV Bulk Import & Pre-Staging Parser
// ---------------------------------------------------------------------------

export type PoImportColumnKey =
  | 'barcode'
  | 'sku'
  | 'productName'
  | 'unit'
  | 'orderedQty'
  | 'unitCost'
  | 'batchNo'
  | 'expiryDate'
  | 'note';

export const PO_IMPORT_COLUMN_ALIASES: Record<PoImportColumnKey, readonly string[]> = {
  barcode: ['barcode', 'ean', 'upc', 'gtin', 'bar code', 'scan code'],
  sku: ['sku', 'item code', 'product code', 'code', 'part no'],
  productName: ['name', 'product', 'product name', 'item', 'item name', 'description'],
  unit: ['unit', 'uom', 'pack unit'],
  orderedQty: ['qty', 'quantity', 'ordered qty', 'order qty', 'po qty', 'units'],
  unitCost: ['cost', 'unit cost', 'unit price', 'buy price', 'purchase cost', 'cost price'],
  batchNo: ['batch', 'batch no', 'lot', 'lot no'],
  expiryDate: ['expiry', 'expiry date', 'exp', 'exp date', 'best before'],
  note: ['note', 'notes', 'remark', 'remarks'],
};

export interface PoImportPreviewRow {
  rowIndex: number;
  lookupKey: string;
  sku: string;
  barcode?: string;
  productName: string;
  unit: string;
  orderedQty: number;
  unitCostOrdered: number;
  batchNo?: string;
  expiryDate?: string;
  note?: string;
  matchedProduct?: Product;
  isNewProduct: boolean;
  isDuplicate: boolean;
  duplicateOfRow?: number;
  error?: string;
}

export interface PoImportPreviewSummary {
  mapping: Partial<Record<PoImportColumnKey, number>>;
  rawRows: PoImportPreviewRow[];
  stagedLines: PurchaseOrderLine[];
  matchedCount: number;
  newProductCount: number;
  duplicateCount: number;
  skippedCount: number;
  errorCount: number;
  orderedTotal: number;
}

export const PO_TEMPLATE_HEADERS = [
  'Barcode',
  'SKU',
  'Product Name',
  'Unit',
  'Ordered Qty',
  'Unit Cost',
  'Batch No',
  'Expiry Date',
  'Note',
] as const;

export const PO_TEMPLATE_SAMPLE_ROWS: ReadonlyArray<ReadonlyArray<string | number>> = [
  ['8850123456789', 'SKU-1001', 'Sample Beverage 500ml', 'pcs', 24, 950, 'B-2026-01', '2027-06-30', ''],
  ['8850987654321', 'SKU-NEW-01', 'New Arrival Snack Pack', 'pack', 10, 1400, '', '', 'New item'],
];

/**
 * Matches spreadsheet rows against existing catalog products by barcode first, then SKU (case-insensitive).
 * Handles duplicate SKU/barcode rows via 'consolidate' (sum qty & weighted cost) or 'skip'.
 * Always pre-stages receipt defaults:
 *   receivedQty = orderedQty
 *   unitCostReceived = unitCostOrdered
 *   bonusQty = 0
 *   isExtraItem = false
 *   varianceReason = 'none'
 */
export function buildPoImportPreview(params: {
  headers: readonly string[];
  rows: ReadonlyArray<ReadonlyArray<string>>;
  catalog: readonly Product[];
  duplicateStrategy?: PoDuplicateStrategy;
  overrideMapping?: Partial<Record<PoImportColumnKey, number>>;
}): PoImportPreviewSummary {
  const mapping = params.overrideMapping ?? autoMapColumns(params.headers, PO_IMPORT_COLUMN_ALIASES);
  const strategy: PoDuplicateStrategy = params.duplicateStrategy ?? 'consolidate';

  const byBarcode = new Map<string, Product>();
  const bySku = new Map<string, Product>();
  for (const p of params.catalog) {
    if (p.barcode && p.barcode.trim()) {
      byBarcode.set(p.barcode.trim().toLowerCase(), p);
    }
    if (p.sku && p.sku.trim()) {
      bySku.set(p.sku.trim().toLowerCase(), p);
    }
  }

  const readCell = (row: readonly string[], key: PoImportColumnKey): string => {
    const idx = mapping[key];
    if (idx === undefined || idx < 0) return '';
    return String(row[idx] ?? '').trim();
  };

  const seenByKey = new Map<string, number>(); // lookupKey -> rowIndex
  const stagedByKey = new Map<string, PurchaseOrderLine>();
  const rawRows: PoImportPreviewRow[] = [];

  let matchedCount = 0;
  let newProductCount = 0;
  let duplicateCount = 0;
  let skippedCount = 0;
  let errorCount = 0;

  params.rows.forEach((row, i) => {
    const rowIndex = i + 2; // 1-based header row = 1
    const barcode = readCell(row, 'barcode');
    const skuRaw = readCell(row, 'sku');
    const nameRaw = readCell(row, 'productName');
    const unitRaw = readCell(row, 'unit');
    const qtyRaw = readCell(row, 'orderedQty').replace(/,/g, '');
    const costRaw = readCell(row, 'unitCost').replace(/,/g, '');
    const batchNo = readCell(row, 'batchNo');
    const expiryRaw = readCell(row, 'expiryDate');
    const note = readCell(row, 'note');

    const matched =
      (barcode ? byBarcode.get(barcode.toLowerCase()) : undefined) ??
      (skuRaw ? bySku.get(skuRaw.toLowerCase()) : undefined);

    const orderedQty = Number(qtyRaw);
    const unitCostOrdered = costRaw === '' ? (matched?.lastCost ?? 0) : Number(costRaw);

    let error: string | undefined;
    if (!barcode && !skuRaw && !nameRaw) {
      error = 'Row must include a Barcode, SKU, or Product Name.';
    } else if (!Number.isFinite(orderedQty) || orderedQty <= 0) {
      error = `Invalid Ordered Qty "${qtyRaw}". Must be > 0.`;
    } else if (!Number.isFinite(unitCostOrdered) || unitCostOrdered < 0) {
      error = `Invalid Unit Cost "${costRaw}". Must be >= 0.`;
    }

    const sku = matched?.sku || skuRaw || (barcode ? `BC-${barcode.slice(-8)}` : `NEW-${rowIndex}`);
    const productName = matched?.name || nameRaw || `New Product (${barcode || sku})`;
    const unit = matched?.unit || unitRaw || 'pcs';
    const lookupKey = matched
      ? `prod:${matched.id}`
      : barcode
        ? `bc:${barcode.toLowerCase()}`
        : skuRaw
          ? `sku:${skuRaw.toLowerCase()}`
          : `name:${productName.toLowerCase()}`;

    const normalizedExpiry = expiryRaw ? normalizeDateInput(expiryRaw) || undefined : undefined;
    const isNewProduct = !matched;
    const prevRow = seenByKey.get(lookupKey);
    const isDuplicate = prevRow !== undefined;

    if (error) {
      errorCount += 1;
    } else {
      if (isDuplicate) {
        duplicateCount += 1;
        if (strategy === 'skip') {
          skippedCount += 1;
        } else {
          const existingLine = stagedByKey.get(lookupKey);
          if (existingLine) {
            const combinedQty = existingLine.orderedQty + orderedQty;
            const weightedCost =
              combinedQty > 0
                ? roundHalfAwayFromZero(
                    (existingLine.orderedQty * existingLine.unitCostOrdered + orderedQty * unitCostOrdered) /
                      combinedQty,
                  )
                : existingLine.unitCostOrdered;
            existingLine.orderedQty = combinedQty;
            existingLine.receivedQty = combinedQty;
            existingLine.unitCostOrdered = weightedCost;
            existingLine.unitCostReceived = weightedCost;
            if (!existingLine.batchNo && batchNo) existingLine.batchNo = batchNo;
            if (!existingLine.expiryDate && normalizedExpiry) existingLine.expiryDate = normalizedExpiry;
          }
        }
      } else {
        seenByKey.set(lookupKey, rowIndex);
        if (matched) matchedCount += 1;
        else newProductCount += 1;

        const cleanCost = roundHalfAwayFromZero(unitCostOrdered);
        stagedByKey.set(lookupKey, {
          lineId: `ln_${rowIndex}_${Math.random().toString(36).slice(2, 6)}`,
          ...(matched ? { productId: matched.id } : {}),
          sku: sku.slice(0, 64),
          ...(barcode ? { barcode: barcode.slice(0, 64) } : {}),
          productName: productName.slice(0, 140),
          unit: unit.slice(0, 24),
          isNewProduct,
          isExtraItem: false,
          orderedQty,
          unitCostOrdered: cleanCost,
          // Pre-staged receipt defaults (exact match):
          receivedQty: orderedQty,
          bonusQty: 0,
          unitCostReceived: cleanCost,
          varianceReason: 'none',
          ...(note ? { varianceNote: note.slice(0, 200) } : {}),
          ...(batchNo ? { batchNo: batchNo.slice(0, 64) } : {}),
          ...(normalizedExpiry ? { expiryDate: normalizedExpiry } : {}),
          ...(matched ? { previousStock: matched.stock, previousCost: matched.lastCost } : {}),
        });
      }
    }

    rawRows.push({
      rowIndex,
      lookupKey,
      sku,
      ...(barcode ? { barcode } : {}),
      productName,
      unit,
      orderedQty: Number.isFinite(orderedQty) ? orderedQty : 0,
      unitCostOrdered: Number.isFinite(unitCostOrdered) ? roundHalfAwayFromZero(unitCostOrdered) : 0,
      ...(batchNo ? { batchNo } : {}),
      ...(normalizedExpiry ? { expiryDate: normalizedExpiry } : {}),
      ...(note ? { note } : {}),
      ...(matched ? { matchedProduct: matched } : {}),
      isNewProduct,
      isDuplicate,
      ...(prevRow !== undefined ? { duplicateOfRow: prevRow } : {}),
      ...(error ? { error } : {}),
    });
  });

  const stagedLines = Array.from(stagedByKey.values());
  const totals = computePoTotals(stagedLines);

  return {
    mapping,
    rawRows,
    stagedLines,
    matchedCount,
    newProductCount,
    duplicateCount,
    skippedCount,
    errorCount,
    orderedTotal: totals.orderedTotal,
  };
}

/**
 * Helper to create a clean manual PO line pre-staged with exact-match receipt defaults.
 */
export function createStagedPoLine(params: {
  product?: Product;
  sku?: string;
  barcode?: string;
  productName?: string;
  unit?: string;
  orderedQty: number;
  unitCostOrdered: number;
  isExtraItem?: boolean;
  batchNo?: string;
  expiryDate?: string;
  varianceReason?: PoVarianceReason;
  varianceNote?: string;
}): PurchaseOrderLine {
  const orderedQty = params.isExtraItem ? 0 : Math.max(0, Number(params.orderedQty) || 0);
  const cleanCost = Math.max(0, roundHalfAwayFromZero(params.unitCostOrdered));
  const receivedQty = params.isExtraItem ? Math.max(1, Number(params.orderedQty) || 1) : orderedQty;

  return {
    lineId: `ln_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    ...(params.product ? { productId: params.product.id } : {}),
    sku: (params.product?.sku || params.sku || 'CUSTOM').slice(0, 64),
    ...((params.product?.barcode || params.barcode)
      ? { barcode: (params.product?.barcode || params.barcode || '').slice(0, 64) }
      : {}),
    productName: (params.product?.name || params.productName || 'Item').slice(0, 140),
    unit: (params.product?.unit || params.unit || 'pcs').slice(0, 24),
    isNewProduct: !params.product,
    isExtraItem: Boolean(params.isExtraItem),
    orderedQty,
    unitCostOrdered: cleanCost,
    receivedQty,
    bonusQty: 0,
    unitCostReceived: cleanCost,
    varianceReason: params.isExtraItem ? (params.varianceReason || 'extra_item') : (params.varianceReason || 'none'),
    ...(params.varianceNote ? { varianceNote: params.varianceNote.slice(0, 200) } : {}),
    ...(params.batchNo ? { batchNo: params.batchNo.slice(0, 64) } : {}),
    ...(params.expiryDate ? { expiryDate: params.expiryDate } : {}),
    ...(params.product ? { previousStock: params.product.stock, previousCost: params.product.lastCost } : {}),
  };
}
