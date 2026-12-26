import { buildSaleArtifactsFromLotMap, type CheckoutAllocationLine } from './stock-allocation';
import { todayIsoDate } from './format';
import type { FifoLot, Product, StockMethod } from '../types/erp';

const STORAGE_PREFIX = 'akt_ass_local_stock_cache_v1:';
const MAX_RESERVATIONS = 200;

export interface StockReservation {
  idempotencyKey: string;
  warehouseId: string;
  invoiceNo?: string;
  productQty: Record<string, number>;
  lotQty: Record<string, number>;
  createdAtMs: number;
}

export interface StoreStockSnapshot {
  products: Product[];
  fifoLots: FifoLot[];
  savedAtMs: number;
  reservations: Record<string, StockReservation>;
}

export interface OverlaidStockState {
  products: Product[];
  fifoLots: FifoLot[];
  pendingSaleCount: number;
  fromLocalSnapshot: boolean;
  snapshotSavedAtMs: number;
}

function emptyStore(): StoreStockSnapshot {
  return {
    products: [],
    fifoLots: [],
    savedAtMs: 0,
    reservations: {},
  };
}

class OfflineStockCache {
  private memory = new Map<string, StoreStockSnapshot>();
  private listeners = new Set<() => void>();

  private storageKey(storeId: string): string {
    return `${STORAGE_PREFIX}${storeId}`;
  }

  private emit(): void {
    for (const fn of this.listeners) {
      try {
        fn();
      } catch {
        // Ignore subscriber errors so cache updates remain atomic
      }
    }
  }

  private load(storeId: string): StoreStockSnapshot {
    const existing = this.memory.get(storeId);
    if (existing) return existing;

    let loaded = emptyStore();
    try {
      if (typeof localStorage !== 'undefined') {
        const raw = localStorage.getItem(this.storageKey(storeId));
        if (raw) {
          const parsed = JSON.parse(raw) as Partial<StoreStockSnapshot>;
          loaded = {
            products: Array.isArray(parsed.products) ? parsed.products : [],
            fifoLots: Array.isArray(parsed.fifoLots) ? parsed.fifoLots : [],
            savedAtMs: typeof parsed.savedAtMs === 'number' ? parsed.savedAtMs : 0,
            reservations:
              parsed.reservations && typeof parsed.reservations === 'object'
                ? parsed.reservations
                : {},
          };
        }
      }
    } catch {
      loaded = emptyStore();
    }

    this.memory.set(storeId, loaded);
    return loaded;
  }

  private save(storeId: string, state: StoreStockSnapshot): void {
    // Cap reservation count defensively to protect localStorage quota
    const keys = Object.keys(state.reservations);
    if (keys.length > MAX_RESERVATIONS) {
      const sorted = keys.sort(
        (a, b) =>
          (state.reservations[a]?.createdAtMs ?? 0) -
          (state.reservations[b]?.createdAtMs ?? 0),
      );
      for (const dropKey of sorted.slice(0, keys.length - MAX_RESERVATIONS)) {
        delete state.reservations[dropKey];
      }
    }

    this.memory.set(storeId, state);
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(this.storageKey(storeId), JSON.stringify(state));
      }
    } catch {
      // Ignore quota errors gracefully; in-memory state stays authoritative for session
    }
    this.emit();
  }

  private stripNonSerializable<T extends object>(obj: T): T {
    const clone: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      if (k === 'createdAt' || k === 'updatedAt') {
        if (v && typeof v === 'object' && 'seconds' in (v as Record<string, unknown>)) {
          clone[k] = { seconds: Number((v as { seconds: unknown }).seconds) || 0, nanoseconds: 0 };
        }
        continue;
      }
      clone[k] = v;
    }
    return clone as T;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getSnapshot(storeId: string): StoreStockSnapshot {
    const s = this.load(storeId);
    return {
      products: s.products,
      fifoLots: s.fifoLots,
      savedAtMs: s.savedAtMs,
      reservations: { ...s.reservations },
    };
  }

  getReservations(storeId: string): StockReservation[] {
    return Object.values(this.load(storeId).reservations).sort(
      (a, b) => a.createdAtMs - b.createdAtMs,
    );
  }

  /**
   * Persists the latest online Firestore snapshot as the local offline baseline.
   * Never overwrites a populated cache with an empty array (prevents offline cold-start wipes).
   */
  saveServerSnapshot(storeId: string, products: Product[], fifoLots: FifoLot[]): void {
    if (!storeId) return;
    const state = this.load(storeId);
    const hasIncomingProducts = products.length > 0;
    const hasIncomingLots = fifoLots.length > 0;
    if (!hasIncomingProducts && state.products.length > 0) return;

    const nextState: StoreStockSnapshot = {
      products: hasIncomingProducts
        ? products.map((p) => this.stripNonSerializable(p))
        : state.products,
      fifoLots: hasIncomingLots
        ? fifoLots.map((l) => this.stripNonSerializable(l))
        : products.length > 0 && state.fifoLots.length === 0
          ? []
          : state.fifoLots,
      savedAtMs: Date.now(),
      reservations: state.reservations,
    };
    this.save(storeId, nextState);
  }

  /**
   * Merges server snapshot (when non-empty) or cached local snapshot with active offline
   * reservations so the UI immediately reflects deducted product stock & FIFO lots without
   * double-deducting when the sale later syncs to Firestore.
   */
  applyOverlay(
    storeId: string,
    serverProducts: Product[],
    serverFifoLots: FifoLot[],
  ): OverlaidStockState {
    if (!storeId) {
      return {
        products: serverProducts,
        fifoLots: serverFifoLots,
        pendingSaleCount: 0,
        fromLocalSnapshot: false,
        snapshotSavedAtMs: 0,
      };
    }

    const state = this.load(storeId);
    const usingLocalProducts = serverProducts.length === 0 && state.products.length > 0;
    const usingLocalLots = serverFifoLots.length === 0 && state.fifoLots.length > 0;
    const baseProducts = usingLocalProducts ? state.products : serverProducts;
    const baseLots = usingLocalLots ? state.fifoLots : serverFifoLots;
    const activeReservations = Object.values(state.reservations);

    if (activeReservations.length === 0) {
      return {
        products: baseProducts,
        fifoLots: baseLots,
        pendingSaleCount: 0,
        fromLocalSnapshot: usingLocalProducts || usingLocalLots,
        snapshotSavedAtMs: state.savedAtMs,
      };
    }

    const productReserved = new Map<string, number>();
    const lotReserved = new Map<string, number>();
    for (const res of activeReservations) {
      for (const [pid, qty] of Object.entries(res.productQty)) {
        productReserved.set(pid, (productReserved.get(pid) ?? 0) + Math.max(0, Number(qty) || 0));
      }
      for (const [lid, qty] of Object.entries(res.lotQty)) {
        lotReserved.set(lid, (lotReserved.get(lid) ?? 0) + Math.max(0, Number(qty) || 0));
      }
    }

    const products = baseProducts.map((p) => {
      const deducted = productReserved.get(p.id) ?? 0;
      if (deducted <= 0) return p;
      return {
        ...p,
        stock: Math.max(0, Number(p.stock) - deducted),
      };
    });

    const fifoLots = baseLots.map((l) => {
      const deducted = lotReserved.get(l.id) ?? 0;
      if (deducted <= 0) return l;
      return {
        ...l,
        qtyRemaining: Math.max(0, Number(l.qtyRemaining) - deducted),
      };
    });

    return {
      products,
      fifoLots,
      pendingSaleCount: activeReservations.length,
      fromLocalSnapshot: usingLocalProducts || usingLocalLots,
      snapshotSavedAtMs: state.savedAtMs,
    };
  }

  /**
   * Atomically checks local product stock and unexpired warehouse FIFO/FEFO lots
   * (after subtracting any already-pending offline reservations) and reserves the
   * exact deductions for this offline sale. Throws before persisting if overselling.
   */
  reserveOfflineSale(params: {
    storeId: string;
    idempotencyKey: string;
    warehouseId: string;
    stockMethod: StockMethod;
    cart: CheckoutAllocationLine[];
    baseProducts: Product[];
    baseLots: FifoLot[];
    todayIso?: string;
    invoiceNo?: string;
  }): StockReservation {
    const {
      storeId,
      idempotencyKey,
      warehouseId,
      stockMethod,
      cart,
      baseProducts,
      baseLots,
      todayIso = todayIsoDate(),
      invoiceNo,
    } = params;

    const state = this.load(storeId);
    // Idempotent: return existing reservation if already reserved for this key
    const existing = state.reservations[idempotencyKey];
    if (existing) return existing;

    // Seed the server baseline while recognizing arrays that already include
    // this cache's reservation overlay. POS receives overlaid products/lots;
    // subtracting the same reservations again here would double-deduct stock.
    const reservedProductQty = new Map<string, number>();
    const reservedLotQty = new Map<string, number>();
    for (const reservation of Object.values(state.reservations)) {
      for (const [productId, qty] of Object.entries(reservation.productQty)) {
        reservedProductQty.set(productId, (reservedProductQty.get(productId) ?? 0) + Math.max(0, Number(qty) || 0));
      }
      for (const [lotId, qty] of Object.entries(reservation.lotQty)) {
        reservedLotQty.set(lotId, (reservedLotQty.get(lotId) ?? 0) + Math.max(0, Number(qty) || 0));
      }
    }

    const mergedProductMap = new Map<string, Product>();
    for (const p of state.products) mergedProductMap.set(p.id, p);
    for (const p of baseProducts) {
      const cached = mergedProductMap.get(p.id);
      if (!cached) {
        mergedProductMap.set(p.id, p);
        continue;
      }
      const expectedOverlayStock = Number(cached.stock) - (reservedProductQty.get(p.id) ?? 0);
      const incomingStock = Number(p.stock);
      mergedProductMap.set(
        p.id,
        Number.isFinite(expectedOverlayStock) && incomingStock === expectedOverlayStock
          ? { ...p, stock: cached.stock }
          : p,
      );
    }

    const mergedLotMap = new Map<string, FifoLot>();
    for (const l of state.fifoLots) mergedLotMap.set(l.id, l);
    for (const l of baseLots) {
      const cached = mergedLotMap.get(l.id);
      if (!cached) {
        mergedLotMap.set(l.id, l);
        continue;
      }
      const expectedOverlayQty = Number(cached.qtyRemaining) - (reservedLotQty.get(l.id) ?? 0);
      const incomingQty = Number(l.qtyRemaining);
      mergedLotMap.set(
        l.id,
        Number.isFinite(expectedOverlayQty) && incomingQty === expectedOverlayQty
          ? { ...l, qtyRemaining: cached.qtyRemaining }
          : l,
      );
    }

    const effective = this.applyOverlay(
      storeId,
      Array.from(mergedProductMap.values()),
      Array.from(mergedLotMap.values()),
    );
    const effectiveProductMap = new Map<string, Product>(
      effective.products.map((p) => [p.id, p]),
    );

    // Guard total required quantity per product across duplicate cart lines
    const requiredByProduct = new Map<string, { qty: number; name: string }>();
    for (const line of cart) {
      const qty = Math.floor(Number(line.qty));
      if (!Number.isFinite(qty) || qty <= 0) {
        throw new Error(`Invalid sale quantity for ${line.product.name}.`);
      }
      const prev = requiredByProduct.get(line.product.id);
      requiredByProduct.set(line.product.id, {
        qty: (prev?.qty ?? 0) + qty,
        name: line.product.name,
      });
    }

    for (const [pid, req] of requiredByProduct.entries()) {
      const prod = effectiveProductMap.get(pid);
      if (!prod) {
        throw new Error(`Product ${req.name} is not available in the local offline catalog.`);
      }
      const availStock = Number(prod.stock);
      if (!Number.isFinite(availStock) || availStock < req.qty) {
        throw new Error(
          `Insufficient offline stock for ${prod.name}. Available ${Math.max(0, Number.isFinite(availStock) ? availStock : 0)}, required ${req.qty}.`,
        );
      }
    }

    // Track exact FIFO/FEFO lot deductions locally without mutating baseline arrays
    const lotTracker = new Map<string, { lot: FifoLot; remaining: number; initialRemaining: number }>();
    for (const lot of effective.fifoLots) {
      if (lot.ownerId !== storeId || Number(lot.qtyRemaining) <= 0) continue;
      lotTracker.set(lot.id, {
        lot,
        remaining: Number(lot.qtyRemaining),
        initialRemaining: Number(lot.qtyRemaining),
      });
    }

    const alloc = buildSaleArtifactsFromLotMap({
      cart,
      lotTracker,
      stockMethod,
      warehouseId,
      allowEstimatedCogs: false,
      todayIso,
    });

    const productQty: Record<string, number> = {};
    for (const [pid, req] of requiredByProduct.entries()) {
      productQty[pid] = req.qty;
    }

    const lotQty: Record<string, number> = {};
    for (const lotId of alloc.changedLots) {
      const entry = lotTracker.get(lotId);
      if (!entry) continue;
      const deducted = Math.max(0, entry.initialRemaining - entry.remaining);
      if (deducted > 0) {
        lotQty[lotId] = deducted;
      }
    }

    const reservation: StockReservation = {
      idempotencyKey,
      warehouseId,
      ...(invoiceNo ? { invoiceNo } : {}),
      productQty,
      lotQty,
      createdAtMs: Date.now(),
    };

    const nextState: StoreStockSnapshot = {
      products: state.products.length > 0 ? state.products : baseProducts.map((p) => this.stripNonSerializable(p)),
      fifoLots: state.fifoLots.length > 0 ? state.fifoLots : baseLots.map((l) => this.stripNonSerializable(l)),
      savedAtMs: state.savedAtMs || Date.now(),
      reservations: {
        ...state.reservations,
        [idempotencyKey]: reservation,
      },
    };
    this.save(storeId, nextState);
    return reservation;
  }

  /**
   * Releases a pending offline reservation after the sale either commits online
   * (so server truth takes over cleanly without double-deduction) or aborts into syncConflicts.
   */
  releaseReservation(storeId: string, idempotencyKey: string): void {
    if (!storeId || !idempotencyKey) return;
    const state = this.load(storeId);
    if (!state.reservations[idempotencyKey]) return;
    const nextReservations = { ...state.reservations };
    delete nextReservations[idempotencyKey];
    this.save(storeId, {
      ...state,
      reservations: nextReservations,
    });
  }

  clearStore(storeId: string): void {
    this.memory.delete(storeId);
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.removeItem(this.storageKey(storeId));
      }
    } catch {
      // ignore
    }
    this.emit();
  }

  resetMemoryForTests(): void {
    this.memory.clear();
  }
}

export const offlineStockCache = new OfflineStockCache();
