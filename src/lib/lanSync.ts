import { completeSale, type CheckoutCartLine } from '../services/erpService';
import type {
  Category,
  Customer,
  FifoLot,
  PaymentMethod,
  PricingTier,
  Product,
  Sale,
  SplitPaymentPart,
  StockMethod,
  Warehouse,
} from '../types/erp';

export type DeviceSyncMode = 'standalone' | 'host' | 'secondary';

export interface LanCatalogSnapshot {
  products: Product[];
  categories: Category[];
  customers: Customer[];
  warehouses: Warehouse[];
  fifoLots: FifoLot[];
}

export interface LanTerminalInfo {
  id: string;
  name: string;
  ip: string;
  lastSeenMs: number;
  connected: boolean;
  userAgent?: string;
}

export interface LanQueuedSalePayload {
  invoiceNo?: string;
  warehouseId: string;
  customerId?: string;
  pricingTier: PricingTier;
  items: {
    productId: string;
    sku: string;
    name: string;
    qty: number;
    unitPrice: number;
    discount: number;
  }[];
  orderDiscount: number;
  taxRate: number;
  paymentMethod: PaymentMethod;
  splitPayments?: SplitPaymentPart[];
  paymentRef?: string;
  cashReceived?: number;
  note?: string;
  total: number;
  createdAtMs: number;
}

export interface LanQueuedSale {
  clientSaleId: string;
  terminalId: string;
  terminalName: string;
  storeId: string;
  receivedAtMs: number;
  sale: LanQueuedSalePayload;
}

export interface LanHostStatus {
  running: boolean;
  port: number;
  urls: string[];
  primaryUrl: string;
  storeId: string;
  storeName: string;
  pairingToken: string;
  catalogUpdatedAt: number;
  catalogSummary: {
    products: number;
    customers: number;
    warehouses: number;
  };
  connectedTerminals: LanTerminalInfo[];
  queuedSalesCount: number;
  queuedSales: LanQueuedSale[];
  syncedCount: number;
}

export interface LanHostBridge {
  isElectron: true;
  getStatus: () => Promise<LanHostStatus>;
  startHost: (opts: {
    port?: number;
    storeId: string;
    storeName: string;
    catalog?: LanCatalogSnapshot;
  }) => Promise<LanHostStatus>;
  stopHost: () => Promise<LanHostStatus>;
  regenerateToken: () => Promise<LanHostStatus>;
  pushCatalog: (
    catalog: LanCatalogSnapshot,
    meta?: { storeId?: string; storeName?: string },
  ) => Promise<LanHostStatus>;
  getQueuedSales: () => Promise<LanQueuedSale[]>;
  ackSyncedSales: (clientSaleIds: string[]) => Promise<LanHostStatus>;
  onHostEvent: (
    cb: (payload: { type: string; payload: unknown; status: LanHostStatus; at: number }) => void,
  ) => () => void;
}

declare global {
  interface Window {
    aktLanHost?: LanHostBridge;
  }
}

export interface LanPairingPayload {
  v: 1;
  host: string;
  token: string;
  storeId: string;
  storeName: string;
}

export interface SecondaryLanConfig {
  hostUrl: string;
  pairingToken: string;
  terminalName: string;
  terminalId: string;
  storeId: string;
  storeName?: string;
}

const MODE_KEY = 'akt_ass_device_sync_mode_v1';
const SECONDARY_CONFIG_KEY = 'akt_ass_lan_secondary_cfg_v1';
const SECONDARY_QUEUE_KEY = 'akt_ass_lan_secondary_queue_v1';
const SECONDARY_CATALOG_KEY = 'akt_ass_lan_secondary_catalog_v1';
const TERMINAL_ID_KEY = 'akt_ass_lan_terminal_id_v1';
const HOST_PORT_KEY = 'akt_ass_lan_host_port_v1';
const SYNCED_CLIENT_IDS_KEY = 'akt_ass_lan_synced_client_ids_v1';

export function isElectronLanHostAvailable(): boolean {
  return typeof window !== 'undefined' && Boolean(window.aktLanHost?.isElectron);
}

export function getLanHostBridge(): LanHostBridge | null {
  return typeof window !== 'undefined' ? window.aktLanHost ?? null : null;
}

export function getDeviceSyncMode(): DeviceSyncMode {
  try {
    const raw = localStorage.getItem(MODE_KEY);
    if (raw === 'host' || raw === 'secondary' || raw === 'standalone') return raw;
  } catch {
    // ignore
  }
  return 'standalone';
}

export function setDeviceSyncMode(mode: DeviceSyncMode): void {
  try {
    localStorage.setItem(MODE_KEY, mode);
  } catch {
    // ignore
  }
}

export function getSavedHostPort(): number {
  try {
    const n = Number(localStorage.getItem(HOST_PORT_KEY));
    if (Number.isFinite(n) && n >= 1025 && n <= 65535) return Math.floor(n);
  } catch {
    // ignore
  }
  return 47820;
}

export function saveHostPort(port: number): void {
  try {
    localStorage.setItem(HOST_PORT_KEY, String(Math.max(1025, Math.min(65535, Math.floor(port)))));
  } catch {
    // ignore
  }
}

export function getOrCreateTerminalId(): string {
  try {
    const existing = localStorage.getItem(TERMINAL_ID_KEY);
    if (existing && existing.length >= 6) return existing;
    const fresh =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? `term_${crypto.randomUUID().replace(/-/g, '').slice(0, 10)}`
        : `term_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    localStorage.setItem(TERMINAL_ID_KEY, fresh);
    return fresh;
  } catch {
    return `term_${Date.now().toString(36)}`;
  }
}

export function getSecondaryConfig(): SecondaryLanConfig | null {
  try {
    const raw = localStorage.getItem(SECONDARY_CONFIG_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<SecondaryLanConfig>;
    if (!parsed.hostUrl || !parsed.pairingToken) return null;
    return {
      hostUrl: normalizeHostUrl(parsed.hostUrl),
      pairingToken: String(parsed.pairingToken).trim(),
      terminalName: String(parsed.terminalName || 'Secondary POS').slice(0, 60),
      terminalId: parsed.terminalId || getOrCreateTerminalId(),
      storeId: String(parsed.storeId || ''),
      storeName: parsed.storeName ? String(parsed.storeName) : undefined,
    };
  } catch {
    return null;
  }
}

export function saveSecondaryConfig(cfg: SecondaryLanConfig | null): void {
  try {
    if (!cfg) {
      localStorage.removeItem(SECONDARY_CONFIG_KEY);
      return;
    }
    localStorage.setItem(
      SECONDARY_CONFIG_KEY,
      JSON.stringify({ ...cfg, hostUrl: normalizeHostUrl(cfg.hostUrl) }),
    );
  } catch {
    // ignore
  }
}

export function normalizeHostUrl(raw: string): string {
  let clean = raw.trim().replace(/\/+$/, '');
  if (!clean) return '';
  if (!/^https?:\/\//i.test(clean)) {
    clean = `http://${clean}`;
  }
  return clean;
}

export function encodeLanPairingPayload(p: LanPairingPayload): string {
  return JSON.stringify(p);
}

export function parseLanPairingPayload(raw: string): LanPairingPayload | null {
  try {
    const parsed = JSON.parse(raw.trim()) as Partial<LanPairingPayload>;
    if (parsed && parsed.v === 1 && parsed.host && parsed.token) {
      return {
        v: 1,
        host: normalizeHostUrl(String(parsed.host)),
        token: String(parsed.token).trim(),
        storeId: String(parsed.storeId || ''),
        storeName: String(parsed.storeName || ''),
      };
    }
  } catch {
    // ignore
  }
  return null;
}

export function loadSecondaryPendingSales(): LanQueuedSale[] {
  try {
    const raw = localStorage.getItem(SECONDARY_QUEUE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as LanQueuedSale[]) : [];
  } catch {
    return [];
  }
}

function saveSecondaryPendingSales(items: LanQueuedSale[]): void {
  try {
    localStorage.setItem(SECONDARY_QUEUE_KEY, JSON.stringify(items.slice(-250)));
  } catch {
    // ignore
  }
}

export function enqueueSecondaryPendingSale(item: LanQueuedSale): LanQueuedSale[] {
  const list = loadSecondaryPendingSales();
  if (list.some((x) => x.clientSaleId === item.clientSaleId)) return list;
  const next = [...list, item];
  saveSecondaryPendingSales(next);
  return next;
}

export function removeSecondaryPendingSales(clientSaleIds: string[]): LanQueuedSale[] {
  const set = new Set(clientSaleIds);
  const next = loadSecondaryPendingSales().filter((x) => !set.has(x.clientSaleId));
  saveSecondaryPendingSales(next);
  return next;
}

export function saveCachedHostCatalog(catalog: LanCatalogSnapshot, updatedAt: number): void {
  try {
    localStorage.setItem(SECONDARY_CATALOG_KEY, JSON.stringify({ catalog, updatedAt }));
  } catch {
    // ignore quota errors
  }
}

export function loadCachedHostCatalog(): {
  catalog: LanCatalogSnapshot;
  updatedAt: number;
} | null {
  try {
    const raw = localStorage.getItem(SECONDARY_CATALOG_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed && parsed.catalog && typeof parsed.catalog === 'object') {
      return { catalog: parsed.catalog as LanCatalogSnapshot, updatedAt: Number(parsed.updatedAt) || 0 };
    }
  } catch {
    // ignore
  }
  return null;
}

function loadSyncedClientIds(): Set<string> {
  try {
    const raw = localStorage.getItem(SYNCED_CLIENT_IDS_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(parsed) ? parsed.map(String) : []);
  } catch {
    return new Set();
  }
}

function markClientIdsSynced(ids: string[]): void {
  try {
    const set = loadSyncedClientIds();
    for (const id of ids) set.add(id);
    localStorage.setItem(SYNCED_CLIENT_IDS_KEY, JSON.stringify(Array.from(set).slice(-1000)));
  } catch {
    // ignore
  }
}

function makeHeaders(cfg: SecondaryLanConfig): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${cfg.pairingToken}`,
    'X-Terminal-Id': cfg.terminalId,
    'X-Terminal-Name': cfg.terminalName,
  };
}

export async function pairWithLanHost(
  cfg: SecondaryLanConfig,
): Promise<{
  ok: boolean;
  storeId: string;
  storeName: string;
  catalogUpdatedAt: number;
  catalog: LanCatalogSnapshot | null;
}> {
  const url = `${normalizeHostUrl(cfg.hostUrl)}/api/lan/pair`;
  const res = await fetch(url, {
    method: 'POST',
    headers: makeHeaders(cfg),
    body: JSON.stringify({
      storeId: cfg.storeId || undefined,
      terminalId: cfg.terminalId,
      terminalName: cfg.terminalName,
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.ok) {
    throw new Error(data.error || `Could not connect to Main POS Host (HTTP ${res.status}).`);
  }
  if (data.catalog) {
    saveCachedHostCatalog(data.catalog as LanCatalogSnapshot, Number(data.catalogUpdatedAt) || Date.now());
  }
  return {
    ok: true,
    storeId: String(data.storeId || ''),
    storeName: String(data.storeName || ''),
    catalogUpdatedAt: Number(data.catalogUpdatedAt) || 0,
    catalog: (data.catalog as LanCatalogSnapshot) || null,
  };
}

export async function fetchHostCatalog(cfg: SecondaryLanConfig): Promise<{
  catalog: LanCatalogSnapshot | null;
  catalogUpdatedAt: number;
}> {
  const url = `${normalizeHostUrl(cfg.hostUrl)}/api/lan/catalog`;
  const res = await fetch(url, { method: 'GET', headers: makeHeaders(cfg) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.ok) {
    throw new Error(data.error || `Failed to fetch catalog from host (HTTP ${res.status}).`);
  }
  if (data.catalog) {
    saveCachedHostCatalog(data.catalog as LanCatalogSnapshot, Number(data.catalogUpdatedAt) || Date.now());
  }
  return {
    catalog: (data.catalog as LanCatalogSnapshot) || null,
    catalogUpdatedAt: Number(data.catalogUpdatedAt) || 0,
  };
}

export async function sendSaleToLanHost(
  cfg: SecondaryLanConfig,
  record: LanQueuedSale,
): Promise<{ delivered: boolean; status: 'queued' | 'synced' | 'buffered' }> {
  const url = `${normalizeHostUrl(cfg.hostUrl)}/api/lan/sales`;
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: makeHeaders(cfg),
      body: JSON.stringify(record),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) {
      throw new Error(data.error || `Host rejected sale (HTTP ${res.status}).`);
    }
    removeSecondaryPendingSales([record.clientSaleId]);
    return { delivered: true, status: data.status === 'synced' ? 'synced' : 'queued' };
  } catch {
    enqueueSecondaryPendingSale(record);
    return { delivered: false, status: 'buffered' };
  }
}

export async function flushSecondaryPendingSales(
  cfg: SecondaryLanConfig,
): Promise<{ sent: number; remaining: number }> {
  const queue = loadSecondaryPendingSales();
  let sent = 0;
  for (const item of queue) {
    const res = await sendSaleToLanHost(cfg, item);
    if (res.delivered) sent += 1;
    else break; // Host unreachable right now; stop and retry later
  }
  return { sent, remaining: loadSecondaryPendingSales().length };
}

export interface LanScanBarcodeEvent {
  scanId: string;
  barcode: string;
  targetTerminalId: string;
  scannerName: string;
  scannedAtMs: number;
}

export function openLanEventStream(
  cfg: SecondaryLanConfig,
  handlers: {
    onOpen?: () => void;
    onError?: () => void;
    onCatalogUpdated?: (updatedAt: number) => void;
    onSaleReceived?: (ev: { clientSaleId: string; invoiceNo?: string; total?: number }) => void;
    onSalesSynced?: (ev: { clientSaleIds: string[]; queuedSalesCount: number }) => void;
    onScanBarcode?: (ev: LanScanBarcodeEvent) => void;
  },
): () => void {
  const base = normalizeHostUrl(cfg.hostUrl);
  const qs = new URLSearchParams({
    token: cfg.pairingToken,
    terminalId: cfg.terminalId,
    terminalName: cfg.terminalName,
  });
  const es = new EventSource(`${base}/api/lan/events?${qs.toString()}`);

  es.addEventListener('connected', () => handlers.onOpen?.());
  es.addEventListener('catalog:updated', (e) => {
    try {
      const data = JSON.parse((e as MessageEvent).data);
      handlers.onCatalogUpdated?.(Number(data.catalogUpdatedAt) || Date.now());
    } catch {
      handlers.onCatalogUpdated?.(Date.now());
    }
  });
  es.addEventListener('sale:received', (e) => {
    try {
      handlers.onSaleReceived?.(JSON.parse((e as MessageEvent).data));
    } catch {
      // ignore
    }
  });
  es.addEventListener('sales:synced', (e) => {
    try {
      handlers.onSalesSynced?.(JSON.parse((e as MessageEvent).data));
    } catch {
      // ignore
    }
  });
  es.addEventListener('scan:barcode', (e) => {
    try {
      handlers.onScanBarcode?.(JSON.parse((e as MessageEvent).data));
    } catch {
      // ignore
    }
  });
  es.onerror = () => handlers.onError?.();

  return () => {
    es.close();
  };
}

export function makeClientSaleId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `lan_${crypto.randomUUID().replace(/-/g, '').slice(0, 18)}`;
  }
  return `lan_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Flushes durable LAN sales queued on the Main POS Host up into Cloud Firestore
 * using the normal authenticated completeSale() mutation (idempotent via clientSaleId).
 */
export async function flushHostQueuedSalesToCloud(params: {
  storeId: string;
  products: Product[];
  customers: Customer[];
  warehouses: Warehouse[];
  fifoLots: FifoLot[];
  stockMethod: StockMethod;
}): Promise<{ synced: number; failed: number; remaining: number; lastError: string | null }> {
  const bridge = getLanHostBridge();
  if (!bridge) return { synced: 0, failed: 0, remaining: 0, lastError: null };

  const queued = await bridge.getQueuedSales();
  if (queued.length === 0) {
    return { synced: 0, failed: 0, remaining: 0, lastError: null };
  }

  const alreadySynced = loadSyncedClientIds();
  const ackIds: string[] = [];
  let failed = 0;
  let lastError: string | null = null;

  for (const rec of queued) {
    if (rec.storeId && rec.storeId !== params.storeId) continue;
    if (alreadySynced.has(rec.clientSaleId)) {
      ackIds.push(rec.clientSaleId);
      continue;
    }

    const wh =
      params.warehouses.find((w) => w.id === rec.sale.warehouseId) || params.warehouses[0];
    if (!wh) {
      failed += 1;
      lastError = 'No warehouse available to post LAN sale.';
      continue;
    }

    const cartLines: CheckoutCartLine[] = [];
    for (const item of rec.sale.items || []) {
      const existing = params.products.find((p) => p.id === item.productId);
      const fallbackProd: Product = existing ?? {
        id: item.productId,
        ownerId: params.storeId,
        sku: item.sku,
        name: item.name,
        categoryId: '',
        unit: 'pcs',
        retailPrice: item.unitPrice,
        wholesalePrice: item.unitPrice,
        lastCost: 0,
        stock: item.qty,
        minStock: 0,
        isActive: true,
      };
      cartLines.push({
        product: fallbackProd,
        qty: item.qty,
        unitPrice: item.unitPrice,
        discount: item.discount || 0,
      });
    }

    if (cartLines.length === 0) {
      ackIds.push(rec.clientSaleId);
      continue;
    }

    try {
      const customer = rec.sale.customerId
        ? params.customers.find((c) => c.id === rec.sale.customerId) ?? null
        : null;
      await completeSale({
        storeId: params.storeId,
        warehouse: wh,
        customer,
        pricingTier: rec.sale.pricingTier || 'retail',
        cart: cartLines,
        fifoLots: params.fifoLots,
        stockMethod: params.stockMethod,
        orderDiscount: rec.sale.orderDiscount || 0,
        taxRate: rec.sale.taxRate || 0,
        paymentMethod: rec.sale.paymentMethod || 'cash',
        splitPayments: rec.sale.splitPayments,
        paymentRef: rec.sale.paymentRef,
        cashReceived: rec.sale.cashReceived,
        idempotencyKey: rec.clientSaleId,
        note: `[LAN:${rec.terminalName}] ${rec.sale.note || ''}`.trim().slice(0, 200),
      });
      ackIds.push(rec.clientSaleId);
    } catch (err) {
      failed += 1;
      lastError = err instanceof Error ? err.message : 'Failed to sync LAN sale to cloud.';
      break;
    }
  }

  if (ackIds.length > 0) {
    markClientIdsSynced(ackIds);
    await bridge.ackSyncedSales(ackIds);
  }
  const updated = await bridge.getStatus();
  return {
    synced: ackIds.length,
    failed,
    remaining: updated.queuedSalesCount,
    lastError,
  };
}

// Re-export Sale type usage cleanly for callers
export type { Sale };
