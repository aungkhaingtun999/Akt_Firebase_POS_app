import type { FifoLot, Product, StockMethod } from '../types/erp';

export type ExpiryStatus = 'expired' | 'expiring_soon' | 'ok' | 'none';

/**
 * Normalizes various Excel/CSV date strings or serial numbers into strict YYYY-MM-DD.
 * Returns '' if blank or unparseable.
 */
export function normalizeDateInput(raw?: string | number | null): string {
  if (raw === null || raw === undefined) return '';
  const text = String(raw).trim();
  if (!text) return '';

  // Already YYYY-MM-DD (or YYYY/MM/DD or YYYY.MM.DD)
  const isoMatch = text.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
  if (isoMatch) {
    const y = Number(isoMatch[1]);
    const m = Number(isoMatch[2]);
    const d = Number(isoMatch[3]);
    if (isValidCalendarDate(y, m, d)) {
      return formatIso(y, m, d);
    }
  }

  // DD/MM/YYYY or DD-MM-YYYY or MM/DD/YYYY
  const dmyMatch = text.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/);
  if (dmyMatch) {
    const a = Number(dmyMatch[1]);
    const b = Number(dmyMatch[2]);
    const y = Number(dmyMatch[3]);
    // Prefer DD/MM/YYYY (standard in Myanmar) unless second part > 12
    const day = b > 12 ? b : a;
    const month = b > 12 ? a : b;
    if (isValidCalendarDate(y, month, day)) {
      return formatIso(y, month, day);
    }
  }

  // Excel serial date number (e.g., 46023 -> 2026-01-01)
  if (/^\d{4,6}(\.\d+)?$/.test(text)) {
    const serial = Number(text);
    if (serial > 20000 && serial < 90000) {
      const epoch = Date.UTC(1899, 11, 30);
      const dt = new Date(epoch + Math.round(serial) * 86400000);
      return formatIso(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
    }
  }

  // Fallback JS Date parse for inputs like "2026 Dec 31" or "Dec 31, 2026"
  const parsed = new Date(text);
  if (!Number.isNaN(parsed.getTime())) {
    const y = parsed.getFullYear();
    if (y >= 1990 && y <= 2100) {
      return formatIso(y, parsed.getMonth() + 1, parsed.getDate());
    }
  }
  return '';
}

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (year < 1990 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const dt = new Date(year, month - 1, day);
  return dt.getFullYear() === year && dt.getMonth() === month - 1 && dt.getDate() === day;
}

function formatIso(year: number, month: number, day: number): string {
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

export function isValidIsoDateString(dateStr?: string | null): boolean {
  if (!dateStr) return false;
  const match = dateStr.trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return false;
  return isValidCalendarDate(Number(match[1]), Number(match[2]), Number(match[3]));
}

/**
 * Returns whole days from local today until expiryDate.
 * < 0 means already expired; 0 means expires today.
 */
export function getDaysUntilExpiry(expiryDate?: string | null): number | null {
  if (!isValidIsoDateString(expiryDate)) return null;
  const [y, m, d] = expiryDate!.trim().split('-').map(Number);
  const expMs = new Date(y, m - 1, d).getTime();
  const now = new Date();
  const todayMs = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  return Math.round((expMs - todayMs) / 86400000);
}

export function getExpiryStatus(
  expiryDate?: string | null,
  alertDays = 30,
): ExpiryStatus {
  const days = getDaysUntilExpiry(expiryDate);
  if (days === null) return 'none';
  if (days < 0) return 'expired';
  if (days <= Math.max(1, alertDays)) return 'expiring_soon';
  return 'ok';
}

export function expiryDateSortValue(expiryDate?: string | null): number {
  if (!isValidIsoDateString(expiryDate)) return Number.MAX_SAFE_INTEGER;
  const [y, m, d] = expiryDate!.trim().split('-').map(Number);
  return new Date(y, m - 1, d).getTime();
}

/**
 * Orders inventory cost lots according to the active dispatch policy:
 * - FIFO: oldest receivedAtMs first
 * - FEFO: earliest valid expiryDate first (undated lots follow in FIFO order)
 */
export function sortLotsByMethod(lots: FifoLot[], method: StockMethod = 'FIFO'): FifoLot[] {
  const copy = lots.slice();
  const byReceivedAndId = (a: FifoLot, b: FifoLot): number =>
    a.receivedAtMs - b.receivedAtMs || a.id.localeCompare(b.id);

  if (method === 'FEFO') {
    return copy.sort((a, b) => {
      const aExp = expiryDateSortValue(a.expiryDate);
      const bExp = expiryDateSortValue(b.expiryDate);
      if (aExp !== bExp) return aExp - bExp;
      return byReceivedAndId(a, b);
    });
  }
  return copy.sort(byReceivedAndId);
}

export interface ExpiryAlertItem {
  key: string;
  productId: string;
  productName: string;
  sku: string;
  warehouseId?: string;
  batchNo?: string;
  expiryDate: string;
  qty: number;
  unit: string;
  daysLeft: number;
  status: 'expired' | 'expiring_soon';
  source: 'lot' | 'product';
}

export interface ExpiryAlertSummary {
  expiredItems: ExpiryAlertItem[];
  expiringSoonItems: ExpiryAlertItem[];
  expiredCount: number;
  expiringSoonCount: number;
  expiredUnits: number;
  expiringSoonUnits: number;
  productWorstStatus: Map<string, { status: 'expired' | 'expiring_soon'; daysLeft: number; expiryDate: string }>;
}

export function summarizeExpiryAlerts(
  fifoLots: FifoLot[],
  products: Product[],
  alertDays = 30,
  warehouseId?: string,
): ExpiryAlertSummary {
  const filterWh = warehouseId && warehouseId !== 'all' ? warehouseId : undefined;
  const prodById = new Map(products.map((p) => [p.id, p]));
  const expiredItems: ExpiryAlertItem[] = [];
  const expiringSoonItems: ExpiryAlertItem[] = [];
  const coveredProductIds = new Set<string>();
  const productWorstStatus = new Map<
    string,
    { status: 'expired' | 'expiring_soon'; daysLeft: number; expiryDate: string }
  >();

  const registerWorst = (
    productId: string,
    status: 'expired' | 'expiring_soon',
    daysLeft: number,
    expiryDate: string,
  ) => {
    const prev = productWorstStatus.get(productId);
    if (!prev || daysLeft < prev.daysLeft) {
      productWorstStatus.set(productId, { status, daysLeft, expiryDate });
    }
  };

  for (const lot of fifoLots) {
    if (filterWh && lot.warehouseId !== filterWh) continue;
    if (lot.qtyRemaining <= 0 || !isValidIsoDateString(lot.expiryDate)) continue;
    const status = getExpiryStatus(lot.expiryDate, alertDays);
    coveredProductIds.add(lot.productId);
    if (status !== 'expired' && status !== 'expiring_soon') continue;
    const prod = prodById.get(lot.productId);
    const daysLeft = getDaysUntilExpiry(lot.expiryDate) ?? 0;
    const item: ExpiryAlertItem = {
      key: `lot_${lot.id}`,
      productId: lot.productId,
      productName: prod?.name ?? lot.sourceRef ?? lot.productId,
      sku: prod?.sku ?? '',
      warehouseId: lot.warehouseId,
      batchNo: lot.batchNo || lot.sourceRef,
      expiryDate: lot.expiryDate!,
      qty: lot.qtyRemaining,
      unit: prod?.unit ?? 'pcs',
      daysLeft,
      status,
      source: 'lot',
    };
    registerWorst(lot.productId, status, daysLeft, lot.expiryDate!);
    if (status === 'expired') expiredItems.push(item);
    else expiringSoonItems.push(item);
  }

  for (const prod of products) {
    // When scoped to a specific warehouse, do not bleed unallocated product-level expiry alerts
    if (filterWh) continue;
    if (!prod.isActive || prod.stock <= 0 || coveredProductIds.has(prod.id)) continue;
    if (!isValidIsoDateString(prod.expiryDate)) continue;
    const status = getExpiryStatus(prod.expiryDate, alertDays);
    if (status !== 'expired' && status !== 'expiring_soon') continue;
    const daysLeft = getDaysUntilExpiry(prod.expiryDate) ?? 0;
    const item: ExpiryAlertItem = {
      key: `prod_${prod.id}`,
      productId: prod.id,
      productName: prod.name,
      sku: prod.sku,
      batchNo: prod.batchNo,
      expiryDate: prod.expiryDate!,
      qty: prod.stock,
      unit: prod.unit,
      daysLeft,
      status,
      source: 'product',
    };
    registerWorst(prod.id, status, daysLeft, prod.expiryDate!);
    if (status === 'expired') expiredItems.push(item);
    else expiringSoonItems.push(item);
  }

  expiredItems.sort((a, b) => a.daysLeft - b.daysLeft);
  expiringSoonItems.sort((a, b) => a.daysLeft - b.daysLeft);

  return {
    expiredItems,
    expiringSoonItems,
    expiredCount: expiredItems.length,
    expiringSoonCount: expiringSoonItems.length,
    expiredUnits: expiredItems.reduce((acc, i) => acc + i.qty, 0),
    expiringSoonUnits: expiringSoonItems.reduce((acc, i) => acc + i.qty, 0),
    productWorstStatus,
  };
}
