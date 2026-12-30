import { sortLotsByMethod } from './expiry';
import type {
  FifoLot,
  Product,
  StockMethod,
  StockTransfer,
  StockTransferItem,
  StockTransferStatus,
  TransferLotAllocation,
  TransferReceiveLine,
  Warehouse,
} from '../types/erp';

export const ALLOWED_TRANSFER_TRANSITIONS: Record<StockTransferStatus, StockTransferStatus[]> = {
  draft: ['draft', 'pending_approval', 'in_transit', 'cancelled'],
  pending_approval: ['in_transit', 'cancelled'],
  in_transit: ['received', 'partially_received'],
  partially_received: [],
  received: [],
  cancelled: [],
};

export function canTransitionTransferStatus(
  from: StockTransferStatus,
  to: StockTransferStatus,
): boolean {
  return ALLOWED_TRANSFER_TRANSITIONS[from]?.includes(to) ?? false;
}

export function isTerminalTransferStatus(status: StockTransferStatus): boolean {
  return status === 'received' || status === 'partially_received' || status === 'cancelled';
}

export interface TransferDraftLineInput {
  productId: string;
  sourceLotId?: string;
  requestedQty: number;
}

export interface TransferValidationResult {
  ok: boolean;
  errors: string[];
}

export function validateTransferDraft(params: {
  sourceWarehouseId: string;
  destinationWarehouseId: string;
  warehouses: Warehouse[];
  lines: TransferDraftLineInput[];
}): TransferValidationResult {
  const errors: string[] = [];
  const srcId = params.sourceWarehouseId.trim();
  const dstId = params.destinationWarehouseId.trim();

  if (!srcId) errors.push('Source warehouse is required.');
  if (!dstId) errors.push('Destination warehouse is required.');
  if (srcId && dstId && srcId === dstId) {
    errors.push('Source and destination warehouses must be different.');
  }

  const srcWh = params.warehouses.find((w) => w.id === srcId);
  const dstWh = params.warehouses.find((w) => w.id === dstId);

  if (srcId && (!srcWh || srcWh.isActive === false)) {
    errors.push('Source warehouse must be an active warehouse.');
  }
  if (dstId && (!dstWh || dstWh.isActive === false)) {
    errors.push('Destination warehouse must be an active warehouse.');
  }

  if (!params.lines.length) {
    errors.push('Add at least one item to transfer.');
  }

  const seenKeys = new Set<string>();
  params.lines.forEach((line, idx) => {
    if (!line.productId.trim()) {
      errors.push(`Line ${idx + 1}: Product is required.`);
    }
    if (!Number.isFinite(line.requestedQty) || line.requestedQty <= 0) {
      errors.push(`Line ${idx + 1}: Quantity must be greater than zero.`);
    }
    const dedupeKey = `${line.productId.trim()}::${(line.sourceLotId ?? '').trim()}`;
    if (seenKeys.has(dedupeKey)) {
      errors.push(`Line ${idx + 1}: Duplicate product/batch entry in transfer.`);
    }
    seenKeys.add(dedupeKey);
  });

  return { ok: errors.length === 0, errors };
}

export interface LotAllocationPlan {
  ok: boolean;
  error?: string;
  allocations: TransferLotAllocation[];
  totalQty: number;
  totalValue: number;
  weightedUnitCost: number;
}

/**
 * Pure FIFO/FEFO lot slice allocator for outbound transfers.
 * Never mutates the input lots array. Preserves exact unitCost, batchNo,
 * mfgDate, and expiryDate so destination lots retain original FIFO COGS basis.
 */
export function planTransferLotAllocations(params: {
  sourceLots: FifoLot[];
  sourceWarehouseId: string;
  productId: string;
  requestedQty: number;
  preferredLotId?: string;
  stockMethod?: StockMethod;
}): LotAllocationPlan {
  const qtyNeeded = Math.floor(Math.max(0, Number(params.requestedQty) || 0));
  if (qtyNeeded <= 0) {
    return {
      ok: false,
      error: 'Transfer quantity must be a positive whole number.',
      allocations: [],
      totalQty: 0,
      totalValue: 0,
      weightedUnitCost: 0,
    };
  }

  const eligible = params.sourceLots.filter(
    (lot) =>
      lot.warehouseId === params.sourceWarehouseId &&
      lot.productId === params.productId &&
      lot.qtyRemaining > 0 &&
      (!params.preferredLotId || lot.id === params.preferredLotId),
  );

  const ordered = sortLotsByMethod(eligible, params.stockMethod ?? 'FIFO');
  const allocations: TransferLotAllocation[] = [];
  let remaining = qtyNeeded;
  let totalValue = 0;

  for (const lot of ordered) {
    if (remaining <= 0) break;
    const take = Math.min(lot.qtyRemaining, remaining);
    if (take <= 0) continue;
    allocations.push({
      lotId: lot.id,
      ...(lot.batchNo ? { batchNo: lot.batchNo } : {}),
      ...(lot.mfgDate ? { mfgDate: lot.mfgDate } : {}),
      ...(lot.expiryDate ? { expiryDate: lot.expiryDate } : {}),
      unitCost: Math.max(0, Number(lot.unitCost) || 0),
      qty: take,
      receivedAtMs: lot.receivedAtMs || Date.now(),
    });
    totalValue += take * Math.max(0, Number(lot.unitCost) || 0);
    remaining -= take;
  }

  if (remaining > 0) {
    const avail = qtyNeeded - remaining;
    return {
      ok: false,
      error: params.preferredLotId
        ? `Selected batch only has ${avail} unit(s) available (need ${qtyNeeded}).`
        : `Insufficient stock in source warehouse: ${avail} available (need ${qtyNeeded}).`,
      allocations: [],
      totalQty: 0,
      totalValue: 0,
      weightedUnitCost: 0,
    };
  }

  const weightedUnitCost = qtyNeeded > 0 ? Math.round((totalValue / qtyNeeded) * 100) / 100 : 0;
  return {
    ok: true,
    allocations,
    totalQty: qtyNeeded,
    totalValue: Math.round(totalValue * 100) / 100,
    weightedUnitCost,
  };
}

export function parseLotAllocations(raw?: string): TransferLotAllocation[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (a): a is TransferLotAllocation =>
        Boolean(a) &&
        typeof a === 'object' &&
        typeof a.lotId === 'string' &&
        typeof a.qty === 'number' &&
        a.qty > 0 &&
        typeof a.unitCost === 'number' &&
        a.unitCost >= 0,
    );
  } catch {
    return [];
  }
}

export interface ReconciledReceiveLine {
  item: StockTransferItem;
  receivedQty: number;
  damagedQty: number;
  shortageQty: number;
  hasDiscrepancy: boolean;
  discrepancyNote: string;
}

export interface ReconcileReceiveResult {
  ok: boolean;
  errors: string[];
  lines: ReconciledReceiveLine[];
  hasAnyDiscrepancy: boolean;
  finalStatus: 'received' | 'partially_received';
  totalReceivedQty: number;
  totalDamagedQty: number;
  totalShortageQty: number;
}

/**
 * Validates and reconciles inbound receipt quantities against dispatched quantities.
 * Conserves total stock mathematically: received + damaged + shortage === dispatched.
 * Requires discrepancyNote whenever received < dispatched or damaged > 0.
 */
export function reconcileTransferReceipt(
  items: StockTransferItem[],
  inputs: TransferReceiveLine[],
): ReconcileReceiveResult {
  const inputByItemId = new Map(inputs.map((i) => [i.itemId, i]));
  const errors: string[] = [];
  const lines: ReconciledReceiveLine[] = [];
  let totalReceivedQty = 0;
  let totalDamagedQty = 0;
  let totalShortageQty = 0;
  let hasAnyDiscrepancy = false;

  for (const item of items) {
    const inp = inputByItemId.get(item.id);
    const dispatched = Math.max(0, Math.floor(item.dispatchedQty));
    const receivedQty = inp ? Math.floor(Number(inp.receivedQty) || 0) : dispatched;
    const damagedQty = inp ? Math.floor(Number(inp.damagedQty) || 0) : 0;
    const note = (inp?.discrepancyNote ?? '').trim();

    if (receivedQty < 0 || damagedQty < 0) {
      errors.push(`${item.productName}: Received and damaged quantities cannot be negative.`);
      continue;
    }
    if (receivedQty + damagedQty > dispatched) {
      errors.push(
        `${item.productName}: Received (${receivedQty}) + Damaged (${damagedQty}) exceeds Dispatched (${dispatched}).`,
      );
      continue;
    }

    const shortageQty = Math.max(0, dispatched - receivedQty - damagedQty);
    const hasDiscrepancy = damagedQty > 0 || shortageQty > 0;

    if (hasDiscrepancy && note.length < 3) {
      errors.push(
        `${item.productName}: Discrepancy note (min 3 chars) is required for damaged (${damagedQty}) or short (${shortageQty}) units.`,
      );
    }

    if (hasDiscrepancy) hasAnyDiscrepancy = true;
    totalReceivedQty += receivedQty;
    totalDamagedQty += damagedQty;
    totalShortageQty += shortageQty;

    lines.push({
      item,
      receivedQty,
      damagedQty,
      shortageQty,
      hasDiscrepancy,
      discrepancyNote: note,
    });
  }

  return {
    ok: errors.length === 0,
    errors,
    lines,
    hasAnyDiscrepancy,
    finalStatus: hasAnyDiscrepancy ? 'partially_received' : 'received',
    totalReceivedQty,
    totalDamagedQty,
    totalShortageQty,
  };
}

/**
 * Slices dispatched lot allocations proportionally (in FIFO/FEFO order) into:
 * - receivedSlices (to recreate destination fifoLots preserving exact unitCost/batch/expiry)
 * - lostSlices (damaged + shortage to record as adjustment_out write-off against global stock)
 */
export function splitAllocationsForReceipt(
  allocations: TransferLotAllocation[],
  receivedQty: number,
): {
  receivedSlices: TransferLotAllocation[];
  lostSlices: TransferLotAllocation[];
} {
  let remReceive = Math.max(0, Math.floor(receivedQty));
  const receivedSlices: TransferLotAllocation[] = [];
  const lostSlices: TransferLotAllocation[] = [];

  for (const slice of allocations) {
    if (slice.qty <= 0) continue;
    const takeReceive = Math.min(slice.qty, remReceive);
    if (takeReceive > 0) {
      receivedSlices.push({ ...slice, qty: takeReceive });
      remReceive -= takeReceive;
    }
    const lost = slice.qty - takeReceive;
    if (lost > 0) {
      lostSlices.push({ ...slice, qty: lost });
    }
  }

  return { receivedSlices, lostSlices };
}

export interface WarehouseStockBalanceRow {
  productId: string;
  sku: string;
  productName: string;
  unit: string;
  warehouseId: string;
  warehouseName: string;
  warehouseCode: string;
  qtyOnHand: number;
  lotCount: number;
  inventoryValue: number;
  avgUnitCost: number;
  earliestExpiry?: string;
}

/**
 * Computes exact per-warehouse stock balances and FIFO inventory valuations
 * strictly from active FifoLot records (no raw global qty guessing).
 */
export function computeWarehouseStockBalances(
  fifoLots: FifoLot[],
  products: Product[],
  warehouses: Warehouse[],
  warehouseFilterId?: string,
): WarehouseStockBalanceRow[] {
  const prodById = new Map(products.map((p) => [p.id, p]));
  const whById = new Map(warehouses.map((w) => [w.id, w]));
  const filterWh = warehouseFilterId && warehouseFilterId !== 'all' ? warehouseFilterId : undefined;

  const grouped = new Map<string, WarehouseStockBalanceRow>();

  for (const lot of fifoLots) {
    if (lot.qtyRemaining <= 0) continue;
    if (filterWh && lot.warehouseId !== filterWh) continue;
    const prod = prodById.get(lot.productId);
    const wh = whById.get(lot.warehouseId);
    const key = `${lot.warehouseId}::${lot.productId}`;
    const value = lot.qtyRemaining * Math.max(0, Number(lot.unitCost) || 0);

    const existing = grouped.get(key);
    if (!existing) {
      grouped.set(key, {
        productId: lot.productId,
        sku: prod?.sku ?? '',
        productName: prod?.name ?? lot.productId,
        unit: prod?.unit ?? 'pcs',
        warehouseId: lot.warehouseId,
        warehouseName: wh?.name ?? lot.warehouseId,
        warehouseCode: wh?.code ?? lot.warehouseId,
        qtyOnHand: lot.qtyRemaining,
        lotCount: 1,
        inventoryValue: value,
        avgUnitCost: lot.unitCost,
        earliestExpiry: lot.expiryDate || undefined,
      });
    } else {
      existing.qtyOnHand += lot.qtyRemaining;
      existing.lotCount += 1;
      existing.inventoryValue += value;
      existing.avgUnitCost =
        existing.qtyOnHand > 0
          ? Math.round((existing.inventoryValue / existing.qtyOnHand) * 100) / 100
          : 0;
      if (
        lot.expiryDate &&
        (!existing.earliestExpiry || lot.expiryDate < existing.earliestExpiry)
      ) {
        existing.earliestExpiry = lot.expiryDate;
      }
    }
  }

  return Array.from(grouped.values()).sort(
    (a, b) =>
      a.warehouseName.localeCompare(b.warehouseName) ||
      a.productName.localeCompare(b.productName),
  );
}

/**
 * Returns total available FIFO quantity for a specific product in a specific warehouse.
 */
export function getAvailableWarehouseQty(
  fifoLots: FifoLot[],
  warehouseId: string,
  productId: string,
): number {
  let total = 0;
  for (const lot of fifoLots) {
    if (lot.warehouseId === warehouseId && lot.productId === productId && lot.qtyRemaining > 0) {
      total += lot.qtyRemaining;
    }
  }
  return total;
}

export function generateTransferNumber(nowMs = Date.now()): string {
  const dt = new Date(nowMs);
  const y = String(dt.getFullYear()).slice(-2);
  const m = String(dt.getMonth() + 1).padStart(2, '0');
  const d = String(dt.getDate()).padStart(2, '0');
  const suffix = String(nowMs % 10000).padStart(4, '0');
  return `TRF-${y}${m}${d}-${suffix}`;
}

export function generateTransferIdempotencyKey(transferId: string): string {
  const safe = transferId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 24) || 'trf';
  return `stock_transfer_${safe}`.slice(0, 120);
}

/**
 * Neutralizes CSV spreadsheet formula injection (=, +, -, @, tab, CR).
 */
export function sanitizeCsvCell(value: unknown): string {
  const raw = value === null || value === undefined ? '' : String(value);
  const neutralized = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  return `"${neutralized.replace(/"/g, '""')}"`;
}

export function buildStockTransfersCsv(transfers: StockTransfer[]): string {
  const header = [
    'Transfer No',
    'Status',
    'Source Warehouse',
    'Destination Warehouse',
    'Items',
    'Requested Qty',
    'Dispatched Qty',
    'Received Qty',
    'Damaged Qty',
    'Value Snapshot',
    'Maker',
    'Checker',
    'Discrepancy Summary',
    'Version',
    'Sync State',
    'Created At',
  ];
  const rows = transfers.map((tr) => [
    tr.transferNo,
    tr.status,
    tr.sourceWarehouseName,
    tr.destinationWarehouseName,
    tr.itemCount,
    tr.totalRequestedQty,
    tr.totalDispatchedQty,
    tr.totalReceivedQty,
    tr.totalDamagedQty,
    Math.round(tr.totalValueSnapshot * 100) / 100,
    tr.makerName || tr.makerEmail || '',
    tr.checkerName || tr.checkerEmail || '',
    tr.discrepancySummary || '',
    tr.version,
    tr.syncState || 'synced',
    new Date(tr.createdAtMs).toISOString(),
  ]);
  return [header, ...rows].map((row) => row.map(sanitizeCsvCell).join(',')).join('\n');
}

export function buildWarehouseBalancesCsv(rows: WarehouseStockBalanceRow[]): string {
  const header = [
    'Warehouse Code',
    'Warehouse Name',
    'SKU',
    'Product Name',
    'Unit',
    'Qty On Hand',
    'Active Lots',
    'Avg Unit Cost',
    'FIFO Inventory Value',
    'Earliest Expiry',
  ];
  const data = rows.map((r) => [
    r.warehouseCode,
    r.warehouseName,
    r.sku,
    r.productName,
    r.unit,
    r.qtyOnHand,
    r.lotCount,
    r.avgUnitCost,
    Math.round(r.inventoryValue * 100) / 100,
    r.earliestExpiry || '',
  ]);
  return [header, ...data].map((row) => row.map(sanitizeCsvCell).join(',')).join('\n');
}
