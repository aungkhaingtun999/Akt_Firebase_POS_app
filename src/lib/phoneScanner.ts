import {
  collection,
  deleteDoc,
  doc,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
} from 'firebase/firestore';
import { db } from './firebase';

const SCANNER_SESSION_KEY = 'akt_ass_phone_scanner_session_v1';
const SCANNER_BASE_URL_KEY = 'akt_ass_phone_scanner_base_url_v1';

// Published HTTPS origin used when generating QR codes inside local Electron .exe (file:// / http://127.0.0.1),
// because mobile browsers require HTTPS for live camera (getUserMedia).
export const DEFAULT_HTTPS_SCANNER_ORIGIN =
  'https://ais-pre-dqdkltebnijvbfybtr2x5b-1028879796803.europe-west2.run.app';

export type PhoneScannerTransport = 'cloud' | 'lan';

export interface PhoneScannerSession {
  storeId: string;
  sessionId: string;
  pairToken: string;
  shortCode: string;
  terminalId: string;
  expiresAtMs: number;
  createdAtMs: number;
}

export interface IncomingPhoneScan {
  id: string;
  barcode: string;
  scannerName: string;
  scannedAtMs: number;
  transport: PhoneScannerTransport;
}

export interface ParsedScannerLink {
  transport: PhoneScannerTransport;
  storeId: string;
  sessionId: string;
  token: string;
  terminalId: string;
  shortCode: string;
  lanHostUrl?: string;
}

function randomBase64Url(byteCount: number): string {
  const bytes = new Uint8Array(byteCount);
  crypto.getRandomValues(bytes);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 1) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function randomShortCode(): string {
  const arr = new Uint32Array(1);
  crypto.getRandomValues(arr);
  const n = arr[0] % 1000000;
  return String(n).padStart(6, '0');
}

function randomScanId(prefix = 'scn'): string {
  return `${prefix}_${Date.now().toString(36)}_${randomBase64Url(6).replace(/[^a-zA-Z0-9]/g, '')}`;
}

export function getSavedScannerBaseUrl(): string {
  try {
    const saved = localStorage.getItem(SCANNER_BASE_URL_KEY)?.trim();
    if (saved && /^https:\/\//i.test(saved)) {
      return saved.replace(/\/+$/, '');
    }
  } catch {
    // ignore
  }
  if (typeof window !== 'undefined' && window.location.protocol === 'https:') {
    return window.location.origin;
  }
  return DEFAULT_HTTPS_SCANNER_ORIGIN;
}

export function saveScannerBaseUrl(raw: string): string {
  const cleaned = raw.trim().replace(/\/+$/, '');
  try {
    if (cleaned && /^https?:\/\//i.test(cleaned)) {
      localStorage.setItem(SCANNER_BASE_URL_KEY, cleaned);
    } else if (!cleaned) {
      localStorage.removeItem(SCANNER_BASE_URL_KEY);
    }
  } catch {
    // ignore
  }
  return getSavedScannerBaseUrl();
}

export function loadSavedScannerSession(storeId: string): PhoneScannerSession | null {
  try {
    const raw = localStorage.getItem(`${SCANNER_SESSION_KEY}_${storeId}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as PhoneScannerSession;
    if (
      !parsed ||
      parsed.storeId !== storeId ||
      !parsed.sessionId ||
      !parsed.pairToken ||
      parsed.expiresAtMs <= Date.now()
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function saveScannerSession(session: PhoneScannerSession | null, storeId: string): void {
  try {
    const key = `${SCANNER_SESSION_KEY}_${storeId}`;
    if (!session) {
      localStorage.removeItem(key);
    } else {
      localStorage.setItem(key, JSON.stringify(session));
    }
  } catch {
    // ignore
  }
}

/**
 * Creates a fresh zero-trust paired scanner session in Firestore.
 * The 240-bit capability token is stored ONLY on the session doc (member-readable)
 * and inside the QR code URL #fragment (never logged in HTTP Referer headers).
 */
export async function createCloudScannerSession(params: {
  storeId: string;
  terminalId: string;
  ttlHours?: number;
}): Promise<PhoneScannerSession> {
  const now = Date.now();
  const ttlMs = Math.min(23, Math.max(1, params.ttlHours ?? 12)) * 3600 * 1000;
  const session: PhoneScannerSession = {
    storeId: params.storeId,
    sessionId: `ps_${randomBase64Url(18).replace(/[^a-zA-Z0-9_-]/g, 'x')}`,
    pairToken: randomBase64Url(28),
    shortCode: randomShortCode(),
    terminalId: (params.terminalId || '1').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32) || '1',
    createdAtMs: now,
    expiresAtMs: now + ttlMs,
  };

  const ref = doc(db, 'stores', session.storeId, 'remoteScanners', session.sessionId);
  await setDoc(ref, {
    ownerId: session.storeId,
    terminalId: session.terminalId,
    pairToken: session.pairToken,
    shortCode: session.shortCode,
    status: 'waiting',
    expiresAtMs: session.expiresAtMs,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });

  saveScannerSession(session, params.storeId);
  return session;
}

export async function closeCloudScannerSession(session: PhoneScannerSession): Promise<void> {
  try {
    const ref = doc(db, 'stores', session.storeId, 'remoteScanners', session.sessionId);
    await updateDoc(ref, {
      status: 'closed',
      updatedAt: serverTimestamp(),
    });
  } catch {
    // ignore if already deleted or offline
  }
  saveScannerSession(null, session.storeId);
}

export function buildPhoneScannerUrl(params: {
  baseUrl?: string;
  transport: PhoneScannerTransport;
  storeId: string;
  sessionId: string;
  token: string;
  terminalId: string;
  shortCode?: string;
  lanHostUrl?: string;
}): string {
  const base = (params.baseUrl || getSavedScannerBaseUrl()).replace(/\/+$/, '');
  const hashParams = new URLSearchParams({
    m: params.transport,
    s: params.storeId,
    sid: params.sessionId,
    t: params.token,
    term: params.terminalId || '1',
  });
  if (params.shortCode) hashParams.set('c', params.shortCode);
  if (params.lanHostUrl) hashParams.set('lan', params.lanHostUrl.replace(/\/+$/, ''));
  return `${base}/phone-scanner#${hashParams.toString()}`;
}

export function parsePhoneScannerLocation(loc: {
  hash: string;
  search: string;
}): ParsedScannerLink | null {
  const rawHash = loc.hash.startsWith('#') ? loc.hash.slice(1) : loc.hash;
  const hashParams = new URLSearchParams(rawHash);
  const queryParams = new URLSearchParams(loc.search);
  const get = (k: string, alt?: string) =>
    (hashParams.get(k) || queryParams.get(k) || (alt ? hashParams.get(alt) || queryParams.get(alt) : '') || '').trim();

  const transportRaw = get('m', 'mode');
  const transport: PhoneScannerTransport = transportRaw === 'lan' ? 'lan' : 'cloud';
  const storeId = get('s', 'store');
  const sessionId = get('sid', 'session');
  const token = get('t', 'token');
  const terminalId = get('term', 'terminal') || '1';
  const shortCode = get('c', 'code');
  const lanHostUrl = get('lan');

  if (!token) return null;
  if (transport === 'lan' && !lanHostUrl) return null;
  if (transport === 'cloud' && (!storeId || !sessionId)) return null;

  return {
    transport,
    storeId,
    sessionId,
    token,
    terminalId,
    shortCode,
    lanHostUrl: lanHostUrl || undefined,
  };
}

/**
 * Sends a single scanned barcode from the Phone Scanner straight to the paired PC POS.
 * - Cloud mode: create-only doc in stores/{storeId}/remoteScanners/{sessionId}/scans/{scanId}
 *   (pairToken verified atomically against parent doc by Firestore Security Rules).
 * - LAN mode: POST {lanHostUrl}/api/lan/scan (Bearer token verified by Electron LAN Host).
 */
export async function sendPhoneBarcodeScan(params: {
  link: ParsedScannerLink;
  barcode: string;
  scannerName: string;
}): Promise<{ scanId: string; barcode: string; scannedAtMs: number }> {
  const cleanBarcode = params.barcode.trim().slice(0, 128);
  if (!cleanBarcode) throw new Error('Barcode is empty.');
  const scanId = randomScanId('pscan');
  const scannedAtMs = Date.now();
  const safeName = (params.scannerName || 'Phone Scanner').trim().slice(0, 60) || 'Phone Scanner';

  if (params.link.transport === 'lan' && params.link.lanHostUrl) {
    const res = await fetch(`${params.link.lanHostUrl.replace(/\/+$/, '')}/api/lan/scan`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${params.link.token}`,
        'X-Terminal-Id': `phone_${params.link.sessionId || 'cam'}`,
        'X-Terminal-Name': safeName,
      },
      body: JSON.stringify({
        scanId,
        storeId: params.link.storeId,
        barcode: cleanBarcode,
        targetTerminalId: params.link.terminalId,
        scannerName: safeName,
      }),
    });
    if (!res.ok) {
      let msg = `LAN Host error (${res.status})`;
      try {
        const body = (await res.json()) as { error?: string };
        if (body.error) msg = body.error;
      } catch {
        // ignore
      }
      throw new Error(msg);
    }
    return { scanId, barcode: cleanBarcode, scannedAtMs };
  }

  const ref = doc(
    db,
    'stores',
    params.link.storeId,
    'remoteScanners',
    params.link.sessionId,
    'scans',
    scanId,
  );
  await setDoc(ref, {
    ownerId: params.link.storeId,
    sessionId: params.link.sessionId,
    pairToken: params.link.token,
    barcode: cleanBarcode,
    scannerName: safeName,
    scannedAtMs,
    createdAt: serverTimestamp(),
  });
  return { scanId, barcode: cleanBarcode, scannedAtMs };
}

/**
 * Subscribes the PC POS to real-time barcode scans from a paired Cloud Phone Scanner.
 * Automatically deletes consumed scan docs to keep the subcollection lean.
 */
export function subscribeCloudScannerScans(
  session: PhoneScannerSession,
  callbacks: {
    onScan: (scan: IncomingPhoneScan) => void;
    onError?: (err: Error) => void;
  },
): () => void {
  const seenIds = new Set<string>();
  const colRef = collection(
    db,
    'stores',
    session.storeId,
    'remoteScanners',
    session.sessionId,
    'scans',
  );
  const q = query(colRef, orderBy('scannedAtMs', 'asc'));

  return onSnapshot(
    q,
    (snap) => {
      for (const change of snap.docChanges()) {
        if (change.type !== 'added') continue;
        const id = change.doc.id;
        if (seenIds.has(id)) continue;
        seenIds.add(id);
        const data = change.doc.data() as {
          barcode?: string;
          scannerName?: string;
          scannedAtMs?: number;
        };
        const barcode = String(data.barcode || '').trim();
        if (!barcode) continue;
        const scannedAtMs = Number(data.scannedAtMs) || Date.now();
        // Ignore stale scans older than 3 minutes on initial subscribe
        if (Date.now() - scannedAtMs < 3 * 60 * 1000) {
          callbacks.onScan({
            id,
            barcode,
            scannerName: String(data.scannerName || 'Phone Scanner'),
            scannedAtMs,
            transport: 'cloud',
          });
        }
        // Clean up processed scan doc in background (best effort)
        void deleteDoc(change.doc.ref).catch(() => {});
      }
    },
    (err) => {
      callbacks.onError?.(err);
    },
  );
}

export function playScannerBeep(enabled = true, ok = true): void {
  if (!enabled) return;
  try {
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = ok ? 'sine' : 'triangle';
    osc.frequency.value = ok ? 1280 : 320;
    gain.gain.value = 0.08;
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + (ok ? 0.08 : 0.18));
    osc.onended = () => {
      void ctx.close().catch(() => {});
    };
  } catch {
    // ignore audio restrictions
  }
  try {
    if (navigator.vibrate) navigator.vibrate(ok ? 45 : [80, 40, 80]);
  } catch {
    // ignore vibrate errors
  }
}
