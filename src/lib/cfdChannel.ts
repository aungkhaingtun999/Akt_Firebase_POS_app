import { doc, onSnapshot, serverTimestamp, setDoc } from 'firebase/firestore';
import { auth, db } from './firebase';
import type {
  CurrencyCode,
  CustomerDisplayItem,
  CustomerDisplaySnapshot,
  CustomerDisplayState,
  PaymentMethod,
  PricingTier,
} from '../types/erp';

const TERMINAL_STORAGE_KEY = 'akt_ass_cfd_terminal_v1';

export type CfdConnectionStatus = 'live' | 'local' | 'reconnecting' | 'offline' | 'auth_required';

export function sanitizeTerminalId(raw?: string | null): string {
  const cleaned = (raw || '1').trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32);
  return cleaned || '1';
}

export function getSavedTerminalId(): string {
  try {
    return sanitizeTerminalId(localStorage.getItem(TERMINAL_STORAGE_KEY) || '1');
  } catch {
    return '1';
  }
}

export function saveTerminalId(terminalId: string): string {
  const safe = sanitizeTerminalId(terminalId);
  try {
    localStorage.setItem(TERMINAL_STORAGE_KEY, safe);
  } catch {
    // ignore storage errors
  }
  return safe;
}

export function buildCustomerDisplayUrl(storeId: string, terminalId: string): string {
  const safe = sanitizeTerminalId(terminalId);
  const url = new URL('/customer-display', window.location.origin);
  if (storeId) url.searchParams.set('store', storeId);
  url.searchParams.set('terminal', safe);
  return url.toString();
}

export function getCfdBroadcastName(storeId: string, terminalId: string): string {
  return `akt_ass_cfd_${storeId || 'local'}_${sanitizeTerminalId(terminalId)}`;
}

function getLastCacheKey(storeId: string, terminalId: string): string {
  return `akt_ass_cfd_snap_${storeId || 'local'}_${sanitizeTerminalId(terminalId)}`;
}

export function loadCachedCfdSnapshot(
  storeId: string,
  terminalId: string,
): CustomerDisplaySnapshot | null {
  try {
    const raw = localStorage.getItem(getLastCacheKey(storeId, terminalId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as CustomerDisplaySnapshot;
    if (!parsed || typeof parsed.updatedAtMs !== 'number') return null;
    return parsed;
  } catch {
    return null;
  }
}

function saveCachedCfdSnapshot(snapshot: CustomerDisplaySnapshot): void {
  try {
    localStorage.setItem(
      getLastCacheKey(snapshot.ownerId, snapshot.terminalId),
      JSON.stringify(snapshot),
    );
  } catch {
    // ignore quota errors
  }
}

let cloudWriteTimer: ReturnType<typeof setTimeout> | null = null;
let lastCloudPayloadKey = '';

/**
 * Dual-transport real-time publisher:
 * 1) Zero-latency same-browser BroadcastChannel + localStorage mirror (works offline & Trial local-only)
 * 2) Cross-device Cloud Firestore streaming document (stores/{storeId}/customerDisplays/{terminalId})
 */
export function publishCustomerDisplay(
  snapshot: CustomerDisplaySnapshot,
  options: { syncCloud: boolean; immediate?: boolean },
): void {
  const safeTerminal = sanitizeTerminalId(snapshot.terminalId);
  const normalized: CustomerDisplaySnapshot = {
    ...snapshot,
    terminalId: safeTerminal,
    storeName: (snapshot.storeName || 'Akt_A_SS Store').slice(0, 120),
    items: snapshot.items.slice(0, 80),
  };

  saveCachedCfdSnapshot(normalized);

  // 1. Instant same-device multi-window sync via BroadcastChannel
  if (typeof BroadcastChannel !== 'undefined') {
    try {
      const ch = new BroadcastChannel(getCfdBroadcastName(normalized.ownerId, safeTerminal));
      ch.postMessage(normalized);
      ch.close();
    } catch {
      // ignore BroadcastChannel failures on older webviews
    }
  }

  // 2. Cross-device LAN/Internet sync via Firestore streaming WebChannel
  if (!options.syncCloud || !auth.currentUser || !normalized.ownerId) return;

  const itemsJson = JSON.stringify(
    normalized.items.map((i) => ({
      productId: i.productId,
      name: i.name.slice(0, 80),
      qty: i.qty,
      unitPrice: i.unitPrice,
      discount: i.discount,
      lineTotal: i.lineTotal,
    })),
  ).slice(0, 11900);

  const dedupeKey = `${normalized.ownerId}|${safeTerminal}|${normalized.state}|${normalized.pricingTier}|${itemsJson}|${normalized.subtotal}|${normalized.discountAmount}|${normalized.taxAmount}|${normalized.grandTotal}|${normalized.paymentMethod || ''}|${normalized.cashReceived}|${normalized.changeDue}|${normalized.invoiceNo || ''}`;
  if (!options.immediate && dedupeKey === lastCloudPayloadKey) return;

  const writeCloud = () => {
    lastCloudPayloadKey = dedupeKey;
    const payload: Record<string, unknown> = {
      ownerId: normalized.ownerId,
      terminalId: safeTerminal,
      state: normalized.state,
      storeName: normalized.storeName,
      currency: normalized.currency,
      pricingTier: normalized.pricingTier,
      itemsJson,
      subtotal: Math.round(Math.max(0, normalized.subtotal)),
      discountAmount: Math.round(Math.max(0, normalized.discountAmount)),
      taxRate: Math.max(0, Math.min(100, Number(normalized.taxRate) || 0)),
      taxAmount: Math.round(Math.max(0, normalized.taxAmount)),
      grandTotal: Math.round(Math.max(0, normalized.grandTotal)),
      cashReceived: Math.round(Math.max(0, normalized.cashReceived)),
      changeDue: Math.round(Math.max(0, normalized.changeDue)),
      updatedAtMs: normalized.updatedAtMs,
      updatedAt: serverTimestamp(),
    };
    if (normalized.storeNameMm?.trim()) payload.storeNameMm = normalized.storeNameMm.trim().slice(0, 120);
    if (normalized.paymentMethod) payload.paymentMethod = normalized.paymentMethod.slice(0, 32);
    if (normalized.invoiceNo?.trim()) payload.invoiceNo = normalized.invoiceNo.trim().slice(0, 48);
    if (normalized.qrPayload?.trim()) payload.qrPayload = normalized.qrPayload.trim().slice(0, 512);
    if (normalized.footerText?.trim()) payload.footerText = normalized.footerText.trim().slice(0, 240);

    const ref = doc(db, 'stores', normalized.ownerId, 'customerDisplays', safeTerminal);
    void setDoc(ref, payload).catch((err) => {
      // Never block POS checkout if display sync is temporarily offline or rate-limited
      console.warn('CFD cloud sync skipped:', err?.message || err);
    });
  };

  if (cloudWriteTimer) clearTimeout(cloudWriteTimer);
  if (options.immediate) {
    writeCloud();
  } else {
    cloudWriteTimer = setTimeout(writeCloud, 120);
  }
}

export interface CfdSubscribeCallbacks {
  onSnapshot: (snap: CustomerDisplaySnapshot) => void;
  onStatus: (status: CfdConnectionStatus) => void;
}

/**
 * Dual-transport subscriber with automatic exponential-backoff reconnection
 * and idempotent updatedAtMs ordering (prevents stale overwrites across transports).
 */
export function subscribeCustomerDisplay(
  storeId: string,
  terminalId: string,
  callbacks: CfdSubscribeCallbacks,
): () => void {
  const safeTerminal = sanitizeTerminalId(terminalId);
  let latestMs = 0;
  let disposed = false;
  let unsubFirestore: (() => void) | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let retryAttempt = 0;
  let hasLocalChannelData = false;

  const emitIfNewer = (snap: CustomerDisplaySnapshot) => {
    if (disposed) return;
    if (snap.updatedAtMs < latestMs) return;
    latestMs = snap.updatedAtMs;
    saveCachedCfdSnapshot(snap);
    callbacks.onSnapshot(snap);
  };

  // Seed immediately from cached snapshot if available
  const cached = loadCachedCfdSnapshot(storeId, safeTerminal);
  if (cached) emitIfNewer(cached);

  // 1. Same-browser instant BroadcastChannel listener
  let channel: BroadcastChannel | null = null;
  if (typeof BroadcastChannel !== 'undefined') {
    try {
      channel = new BroadcastChannel(getCfdBroadcastName(storeId, safeTerminal));
      channel.onmessage = (event: MessageEvent<CustomerDisplaySnapshot>) => {
        if (event.data && typeof event.data === 'object' && event.data.terminalId === safeTerminal) {
          hasLocalChannelData = true;
          emitIfNewer(event.data);
          if (!auth.currentUser) {
            callbacks.onStatus('local');
          }
        }
      };
    } catch {
      channel = null;
    }
  }

  // Fallback storage event listener (works across tabs in the same browser even without BroadcastChannel)
  const storageKey = getLastCacheKey(storeId, safeTerminal);
  const onStorage = (e: StorageEvent) => {
    if (e.key !== storageKey || !e.newValue) return;
    try {
      const parsed = JSON.parse(e.newValue) as CustomerDisplaySnapshot;
      if (parsed && typeof parsed.updatedAtMs === 'number') {
        hasLocalChannelData = true;
        emitIfNewer(parsed);
      }
    } catch {
      // ignore invalid storage data
    }
  };
  window.addEventListener('storage', onStorage);

  // 2. Cross-device Firestore real-time streaming listener with auto-reconnect
  const attachFirestore = () => {
    if (disposed) return;
    if (!storeId || !auth.currentUser) {
      callbacks.onStatus(hasLocalChannelData ? 'local' : 'auth_required');
      return;
    }
    if (!navigator.onLine) {
      callbacks.onStatus(hasLocalChannelData ? 'local' : 'offline');
      return;
    }

    const ref = doc(db, 'stores', storeId, 'customerDisplays', safeTerminal);
    if (unsubFirestore) {
      unsubFirestore();
      unsubFirestore = null;
    }

    unsubFirestore = onSnapshot(
      ref,
      { includeMetadataChanges: true },
      (docSnap) => {
        if (disposed) return;
        retryAttempt = 0;
        callbacks.onStatus(docSnap.metadata.fromCache && !navigator.onLine ? 'offline' : 'live');
        if (!docSnap.exists()) return;
        const d = docSnap.data() as Record<string, unknown>;
        let items: CustomerDisplayItem[] = [];
        try {
          const parsed = JSON.parse(String(d.itemsJson || '[]'));
          if (Array.isArray(parsed)) items = parsed as CustomerDisplayItem[];
        } catch {
          items = [];
        }
        emitIfNewer({
          ownerId: String(d.ownerId || storeId),
          terminalId: safeTerminal,
          state: (d.state as CustomerDisplayState) || 'idle',
          storeName: String(d.storeName || 'Akt_A_SS Store'),
          storeNameMm: d.storeNameMm ? String(d.storeNameMm) : undefined,
          currency: (d.currency as CurrencyCode) || 'MMK',
          pricingTier: (d.pricingTier as PricingTier) || 'retail',
          items,
          subtotal: Number(d.subtotal) || 0,
          discountAmount: Number(d.discountAmount) || 0,
          taxRate: Number(d.taxRate) || 0,
          taxAmount: Number(d.taxAmount) || 0,
          grandTotal: Number(d.grandTotal) || 0,
          paymentMethod: d.paymentMethod ? (String(d.paymentMethod) as PaymentMethod) : undefined,
          cashReceived: Number(d.cashReceived) || 0,
          changeDue: Number(d.changeDue) || 0,
          invoiceNo: d.invoiceNo ? String(d.invoiceNo) : undefined,
          qrPayload: d.qrPayload ? String(d.qrPayload) : undefined,
          footerText: d.footerText ? String(d.footerText) : undefined,
          updatedAtMs: Number(d.updatedAtMs) || Date.now(),
        });
      },
      (err) => {
        if (disposed) return;
        console.warn('CFD Firestore stream disconnected, scheduling auto-reconnect:', err?.message || err);
        callbacks.onStatus(hasLocalChannelData ? 'local' : 'reconnecting');
        const delayMs = Math.min(15000, 1000 * Math.pow(2, retryAttempt));
        retryAttempt += 1;
        if (reconnectTimer) clearTimeout(reconnectTimer);
        reconnectTimer = setTimeout(attachFirestore, delayMs);
      },
    );
  };

  attachFirestore();

  const onOnline = () => {
    retryAttempt = 0;
    callbacks.onStatus('reconnecting');
    attachFirestore();
  };
  const onOffline = () => {
    callbacks.onStatus(hasLocalChannelData ? 'local' : 'offline');
  };
  window.addEventListener('online', onOnline);
  window.addEventListener('offline', onOffline);

  return () => {
    disposed = true;
    if (reconnectTimer) clearTimeout(reconnectTimer);
    if (unsubFirestore) unsubFirestore();
    if (channel) channel.close();
    window.removeEventListener('storage', onStorage);
    window.removeEventListener('online', onOnline);
    window.removeEventListener('offline', onOffline);
  };
}
