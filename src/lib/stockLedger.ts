import { getExpiryStatus, sortLotsByMethod } from './expiry';
import type {
  AuditLog,
  FifoLot,
  InventoryMovement,
  MovementType,
  Product,
  StockMethod,
  Warehouse,
} from '../types/erp';

const EPS = 0.000001;

export function roundQty(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(value * 1000000) / 1000000;
}

export function timestampToMs(ts: unknown): number {
  if (!ts) return 0;
  if (typeof ts === 'number' && Number.isFinite(ts)) return ts;
  if (ts instanceof Date) return ts.getTime();
  if (typeof ts === 'object') {
    const obj = ts as { toMillis?: () => number; seconds?: number; nanoseconds?: number };
    if (typeof obj.toMillis === 'function') {
      try {
        return obj.toMillis();
      } catch {
        return 0;
      }
    }
    if (typeof obj.seconds === 'number') {
      return obj.seconds * 1000 + Math.floor((obj.nanoseconds || 0) / 1000000);
    }
  }
  return 0;
}

export function toIsoDay(ms: number): string {
  if (!ms) return '';
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export interface StockLedgerRow {
  id: string;
  movement: InventoryMovement;
  createdAtMs: number;
  isoDate: string;
  type: MovementType;
  refNo: string;
  warehouseId: string;
  warehouseName: string;
  staffLabel: string;
  qtyIn: number;
  qtyOut: number;
  qtyChange: number;
  runningBalance: number;
  unitCost: number;
  lineValue: number;
  recordedBalanceAfter?: number;
  note: string;
}

export interface StockLedgerResult {
  openingBalance: number;
  totalIn: number;
  totalOut: number;
  closingBalance: number;
  ledgerNetAll: number;
  rows: StockLedgerRow[];
  hasDateFilter: boolean;
  hasWarehouseFilter: boolean;
}

export function buildProductStockLedger(params: {
  productId: string;
  movements: InventoryMovement[];
  auditLogs: AuditLog[];
  warehouses: Warehouse[];
  warehouseId?: string;
  typeFilter?: 'all' | MovementType;
  dateFrom?: string;
  dateTo?: string;
  search?: string;
}): StockLedgerResult {
  const {
    productId,
    movements,
    auditLogs,
    warehouses,
    warehouseId,
    typeFilter = 'all',
    dateFrom,
    dateTo,
    search,
  } = params;

  const whMap = new Map(warehouses.map((w) => [w.id, w.name]));
  const auditByRef = new Map<string, string>();
  for (const log of auditLogs) {
    if (log.entityRef && log.actorEmail && !auditByRef.has(log.entityRef)) {
      auditByRef.set(log.entityRef, log.actorEmail);
    }
  }

  const productMovs = movements
    .filter((m) => m.productId === productId)
    .map((m) => ({ m, ms: timestampToMs(m.createdAt) }))
    .sort((a, b) => {
      if (a.ms !== b.ms) return a.ms - b.ms;
      // Put opening balance first when timestamps tie (e.g. sample seeding)
      const aOpen = a.m.type === 'opening' ? 0 : 1;
      const bOpen = b.m.type === 'opening' ? 0 : 1;
      if (aOpen !== bOpen) return aOpen - bOpen;
      return a.m.id.localeCompare(b.m.id);
    });

  const ledgerNetAll = roundQty(
    productMovs.reduce((sum, item) => sum + (Number(item.m.qtyChange) || 0), 0),
  );

  const hasWarehouseFilter = Boolean(warehouseId && warehouseId !== 'all');
  const hasDateFilter = Boolean(dateFrom || dateTo);
  const query = (search || '').trim().toLowerCase();

  let scoped = productMovs;
  if (hasWarehouseFilter) {
    scoped = scoped.filter((x) => x.m.warehouseId === warehouseId);
  }

  let openingBalance = 0;
  let totalIn = 0;
  let totalOut = 0;
  let running = 0;
  const rows: StockLedgerRow[] = [];

  for (const { m, ms } of scoped) {
    const qtyChange = Number(m.qtyChange) || 0;
    const isoDate = toIsoDay(ms);

    // Movements strictly before dateFrom roll into the Opening Balance
    if (dateFrom && isoDate && isoDate < dateFrom) {
      openingBalance = roundQty(openingBalance + qtyChange);
      running = openingBalance;
      continue;
    }

    if (dateTo && isoDate && isoDate > dateTo) {
      continue;
    }

    // Track running balance across the chronological ledger within the window
    running = roundQty(running + qtyChange);

    if (typeFilter !== 'all' && m.type !== typeFilter) {
      continue;
    }

    const refNo = m.refNo || '—';
    const warehouseName = whMap.get(m.warehouseId) || m.warehouseId;
    const staffLabel =
      m.actorName?.trim() ||
      m.actorEmail?.trim() ||
      (m.refNo ? auditByRef.get(m.refNo) : undefined) ||
      'System';
    const note = m.note || '';

    if (query) {
      const hay = `${refNo} ${m.type} ${warehouseName} ${staffLabel} ${note}`.toLowerCase();
      if (!hay.includes(query)) continue;
    }

    const qtyIn = qtyChange > 0 ? roundQty(qtyChange) : 0;
    const qtyOut = qtyChange < 0 ? roundQty(Math.abs(qtyChange)) : 0;
    totalIn = roundQty(totalIn + qtyIn);
    totalOut = roundQty(totalOut + qtyOut);

    const unitCost = Math.max(0, Number(m.unitCost) || 0);
    rows.push({
      id: m.id,
      movement: m,
      createdAtMs: ms,
      isoDate,
      type: m.type,
      refNo,
      warehouseId: m.warehouseId,
      warehouseName,
      staffLabel,
      qtyIn,
      qtyOut,
      qtyChange: roundQty(qtyChange),
      runningBalance: running,
      unitCost,
      lineValue: Math.round(Math.abs(qtyChange) * unitCost),
      recordedBalanceAfter:
        typeof m.balanceAfter === 'number' && Number.isFinite(m.balanceAfter)
          ? m.balanceAfter
          : undefined,
      note,
    });
  }

  return {
    openingBalance,
    totalIn,
    totalOut,
    closingBalance: running,
    ledgerNetAll,
    rows,
    hasDateFilter,
    hasWarehouseFilter,
  };
}

export interface StockDiscrepancyCause {
  severity: 'info' | 'warning' | 'critical';
  title: string;
  detail: string;
}

export interface ProductStockAnalysis {
  product: Product;
  productStock: number;
  fifoLotStock: number;
  ledgerNetStock: number;
  productVsLots: number;
  productVsLedger: number;
  lotsVsLedger: number;
  isBalanced: boolean;
  expiredUnits: number;
  activeLotCount: number;
  valuationLots: number;
  estimatedUnitCost: number;
  causes: StockDiscrepancyCause[];
  recentMovements: InventoryMovement[];
  relatedAudits: AuditLog[];
}

export function analyzeProductStockDiscrepancy(params: {
  product: Product;
  fifoLots: FifoLot[];
  movements: InventoryMovement[];
  auditLogs: AuditLog[];
  alertDays?: number;
}): ProductStockAnalysis {
  const { product, fifoLots, movements, auditLogs, alertDays = 30 } = params;
  const prodLots = fifoLots.filter((l) => l.productId === product.id);
  const prodMovs = movements.filter((m) => m.productId === product.id);

  let fifoLotStock = 0;
  let expiredUnits = 0;
  let activeLotCount = 0;
  let valuationLots = 0;

  for (const lot of prodLots) {
    const rem = Math.max(0, Number(lot.qtyRemaining) || 0);
    if (rem > 0) {
      fifoLotStock = roundQty(fifoLotStock + rem);
      activeLotCount += 1;
      valuationLots += rem * Math.max(0, Number(lot.unitCost) || 0);
      if (getExpiryStatus(lot.expiryDate, alertDays) === 'expired') {
        expiredUnits = roundQty(expiredUnits + rem);
      }
    }
  }

  const ledgerNetStock = roundQty(
    prodMovs.reduce((sum, m) => sum + (Number(m.qtyChange) || 0), 0),
  );
  const productStock = roundQty(Math.max(0, Number(product.stock) || 0));
  const productVsLots = roundQty(productStock - fifoLotStock);
  const productVsLedger = roundQty(productStock - ledgerNetStock);
  const lotsVsLedger = roundQty(fifoLotStock - ledgerNetStock);
  const isBalanced =
    Math.abs(productVsLots) <= EPS &&
    Math.abs(productVsLedger) <= EPS &&
    Math.abs(lotsVsLedger) <= EPS;

  const estimatedUnitCost =
    fifoLotStock > 0
      ? Math.round(valuationLots / fifoLotStock)
      : Math.max(0, Number(product.lastCost) || 0);

  const nameLower = product.name.toLowerCase();
  const skuLower = product.sku.toLowerCase();
  const relatedAudits = auditLogs
    .filter((log) => {
      const refMatch = log.entityRef && log.entityRef.toLowerCase() === skuLower;
      const summaryMatch =
        log.summary.toLowerCase().includes(nameLower) ||
        (skuLower.length >= 3 && log.summary.toLowerCase().includes(skuLower));
      return Boolean(refMatch || summaryMatch);
    })
    .sort((a, b) => timestampToMs(b.createdAt) - timestampToMs(a.createdAt))
    .slice(0, 20);

  const recentMovements = [...prodMovs]
    .sort((a, b) => timestampToMs(b.createdAt) - timestampToMs(a.createdAt))
    .slice(0, 25);

  const causes: StockDiscrepancyCause[] = [];
  const driftAudits = relatedAudits.filter((a) => a.action === 'STOCK_DRIFT_WARN');
  if (driftAudits.length > 0) {
    causes.push({
      severity: 'warning',
      title: `${driftAudits.length} drift warning(s) logged during checkout`,
      detail: driftAudits[0].summary,
    });
  }
  if (productVsLots < -EPS) {
    causes.push({
      severity: 'critical',
      title: `FIFO lots exceed Product Stock by ${Math.abs(productVsLots)}`,
      detail:
        'Likely caused by an earlier sale/adjustment deducting Product Stock without reducing FIFO lots, or a duplicate opening lot.',
    });
  } else if (productVsLots > EPS) {
    causes.push({
      severity: 'critical',
      title: `Product Stock exceeds FIFO lots by ${productVsLots}`,
      detail:
        'Likely caused by stock added directly to the product without creating a FIFO lot, or a concurrent update before atomic transactions.',
    });
  }
  if (Math.abs(productVsLedger) > EPS || Math.abs(lotsVsLedger) > EPS) {
    causes.push({
      severity: 'warning',
      title: `Movement Ledger net (${ledgerNetStock}) differs from system stock`,
      detail:
        prodMovs.length === 0
          ? 'No stock movements recorded yet for this product.'
          : 'Historical stock edits occurred without matching movement entries, or older records preceded full ledger logging.',
    });
  }
  if (expiredUnits > 0) {
    causes.push({
      severity: 'info',
      title: `${expiredUnits} expired unit(s) remain in FIFO lots`,
      detail:
        'Expired lots stay in total inventory for traceability but are automatically excluded from POS dispatch.',
    });
  }

  return {
    product,
    productStock,
    fifoLotStock,
    ledgerNetStock,
    productVsLots,
    productVsLedger,
    lotsVsLedger,
    isBalanced,
    expiredUnits,
    activeLotCount,
    valuationLots: Math.round(valuationLots),
    estimatedUnitCost,
    causes,
    recentMovements,
    relatedAudits,
  };
}

export interface LotAdjustmentPreview {
  lotId: string;
  batchNo?: string;
  sourceRef?: string;
  warehouseId: string;
  unitCost: number;
  beforeRemaining: number;
  afterRemaining: number;
  deductQty: number;
}

export interface ReconciliationPreview {
  targetStock: number;
  deltaProduct: number;
  deltaLots: number;
  deltaLedger: number;
  valuationImpact: number;
  lotDeductions: LotAdjustmentPreview[];
  newLotToCreate: { warehouseId: string; qty: number; unitCost: number } | null;
  movementToAppend: {
    type: 'adjustment_in' | 'adjustment_out';
    qtyChange: number;
    unitCost: number;
    balanceAfter: number;
  } | null;
  predictedBalanced: boolean;
}

export function buildReconciliationPreview(params: {
  analysis: ProductStockAnalysis;
  targetStock: number;
  fifoLots: FifoLot[];
  stockMethod: StockMethod;
  defaultWarehouseId: string;
}): ReconciliationPreview {
  const { analysis, fifoLots, stockMethod, defaultWarehouseId } = params;
  const targetStock = roundQty(Math.max(0, Number(params.targetStock) || 0));
  const deltaProduct = roundQty(targetStock - analysis.productStock);
  const deltaLots = roundQty(targetStock - analysis.fifoLotStock);
  const deltaLedger = roundQty(targetStock - analysis.ledgerNetStock);

  const lotDeductions: LotAdjustmentPreview[] = [];
  let newLotToCreate: ReconciliationPreview['newLotToCreate'] = null;
  let valuationImpact = 0;

  if (deltaLots > EPS) {
    const unitCost = analysis.estimatedUnitCost;
    newLotToCreate = {
      warehouseId: defaultWarehouseId,
      qty: deltaLots,
      unitCost,
    };
    valuationImpact = Math.round(deltaLots * unitCost);
  } else if (deltaLots < -EPS) {
    let need = Math.abs(deltaLots);
    const activeLots = sortLotsByMethod(
      fifoLots.filter((l) => l.productId === analysis.product.id && (Number(l.qtyRemaining) || 0) > 0),
      stockMethod,
    );
    for (const lot of activeLots) {
      if (need <= EPS) break;
      const before = roundQty(Math.max(0, Number(lot.qtyRemaining) || 0));
      const take = roundQty(Math.min(before, need));
      if (take <= 0) continue;
      lotDeductions.push({
        lotId: lot.id,
        batchNo: lot.batchNo,
        sourceRef: lot.sourceRef,
        warehouseId: lot.warehouseId,
        unitCost: Math.max(0, Number(lot.unitCost) || 0),
        beforeRemaining: before,
        afterRemaining: roundQty(before - take),
        deductQty: take,
      });
      valuationImpact -= Math.round(take * Math.max(0, Number(lot.unitCost) || 0));
      need = roundQty(need - take);
    }
  }

  const movementToAppend: ReconciliationPreview['movementToAppend'] =
    Math.abs(deltaLedger) > EPS
      ? {
          type: deltaLedger > 0 ? 'adjustment_in' : 'adjustment_out',
          qtyChange: deltaLedger,
          unitCost: analysis.estimatedUnitCost,
          balanceAfter: targetStock,
        }
      : null;

  return {
    targetStock,
    deltaProduct,
    deltaLots,
    deltaLedger,
    valuationImpact,
    lotDeductions,
    newLotToCreate,
    movementToAppend,
    predictedBalanced: true,
  };
}
