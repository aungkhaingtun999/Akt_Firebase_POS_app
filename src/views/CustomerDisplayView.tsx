import { useEffect, useMemo, useRef, useState } from 'react';
import { onAuthStateChanged } from 'firebase/auth';
import {
  CheckCircle2,
  Maximize2,
  Minimize2,
  Monitor,
  RefreshCw,
  ShoppingBag,
  Wifi,
  WifiOff,
} from 'lucide-react';
import { QRCodeSVG } from 'qrcode.react';
import {
  sanitizeTerminalId,
  subscribeCustomerDisplay,
  type CfdConnectionStatus,
} from '../lib/cfdChannel';
import { auth, signInWithGoogle } from '../lib/firebase';
import { PAYMENT_METHOD_LABELS, formatMoney, isQrPaymentMethod } from '../lib/format';
import type { CustomerDisplaySnapshot } from '../types/erp';

const STATUS_META: Record<CfdConnectionStatus, { label: string; dot: string; text: string }> = {
  live: { label: 'Live Connected', dot: 'bg-emerald-400', text: 'text-emerald-300' },
  local: { label: 'Local Window Sync', dot: 'bg-teal-400', text: 'text-teal-200' },
  reconnecting: { label: 'Reconnecting...', dot: 'bg-amber-400 animate-pulse', text: 'text-amber-300' },
  offline: { label: 'Offline — Retrying', dot: 'bg-red-400 animate-pulse', text: 'text-red-300' },
  auth_required: { label: 'Sign In to Pair LAN', dot: 'bg-slate-400', text: 'text-slate-300' },
};

export function CustomerDisplayView() {
  const params = useMemo(() => new URLSearchParams(window.location.search), []);
  const terminalId = useMemo(
    () => sanitizeTerminalId(params.get('terminal') || '1'),
    [params],
  );
  const queryStoreId = useMemo(() => (params.get('store') || '').trim(), [params]);

  const [authUid, setAuthUid] = useState<string | null>(auth.currentUser?.uid ?? null);
  const [authChecked, setAuthChecked] = useState(false);
  const [snapshot, setSnapshot] = useState<CustomerDisplaySnapshot | null>(null);
  const [status, setStatus] = useState<CfdConnectionStatus>('reconnecting');
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [clock, setClock] = useState(() =>
    new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }),
  );
  const [completedCooldown, setCompletedCooldown] = useState(false);
  const [signingIn, setSigningIn] = useState(false);
  const listEndRef = useRef<HTMLDivElement>(null);
  const idleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const effectiveStoreId = queryStoreId || authUid || '';

  useEffect(() => {
    const unsub = onAuthStateChanged(auth, (u) => {
      setAuthUid(u?.uid ?? null);
      setAuthChecked(true);
    });
    return unsub;
  }, []);

  useEffect(() => {
    const timer = setInterval(() => {
      setClock(new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }));
    }, 15000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!authChecked) return;
    if (!effectiveStoreId) {
      setStatus('auth_required');
      return;
    }

    const unsub = subscribeCustomerDisplay(effectiveStoreId, terminalId, {
      onSnapshot: (snap) => {
        setSnapshot(snap);
        setCompletedCooldown(false);
        if (idleTimerRef.current) {
          clearTimeout(idleTimerRef.current);
          idleTimerRef.current = null;
        }
        // Automatically return to Idle welcoming view after showing Completed receipt briefly
        if (snap.state === 'completed') {
          idleTimerRef.current = setTimeout(() => {
            setCompletedCooldown(true);
          }, 9000);
        }
      },
      onStatus: setStatus,
    });

    return () => {
      unsub();
      if (idleTimerRef.current) clearTimeout(idleTimerRef.current);
    };
  }, [authChecked, effectiveStoreId, terminalId]);

  useEffect(() => {
    if (snapshot?.state === 'active') {
      listEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
    }
  }, [snapshot?.items.length, snapshot?.state]);

  useEffect(() => {
    const onFs = () => setIsFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener('fullscreenchange', onFs);
    return () => document.removeEventListener('fullscreenchange', onFs);
  }, []);

  const toggleFullscreen = async () => {
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
      } else {
        await document.documentElement.requestFullscreen();
      }
    } catch {
      // ignore fullscreen restrictions in embedded preview
    }
  };

  const displayState =
    !snapshot || completedCooldown
      ? 'idle'
      : snapshot.state === 'active' && snapshot.items.length === 0
        ? 'idle'
        : snapshot.state;

  const storeName = snapshot?.storeName || 'Akt_A_SS';
  const storeNameMm = snapshot?.storeNameMm;
  const currency = snapshot?.currency || 'MMK';
  const pricingTier = snapshot?.pricingTier || 'retail';
  const meta = STATUS_META[status];

  const handleSignIn = async () => {
    setSigningIn(true);
    try {
      await signInWithGoogle();
    } finally {
      setSigningIn(false);
    }
  };

  return (
    <div className="min-h-screen bg-slate-950 text-white flex flex-col select-none overflow-hidden">
      {/* Top Minimal Status Strip */}
      <header className="px-6 py-3.5 border-b border-white/10 bg-slate-900/90 flex items-center justify-between gap-4 shrink-0">
        <div className="flex items-center gap-3 min-w-0">
          <div className="w-9 h-9 rounded-xl bg-teal-600/20 border border-teal-500/40 text-teal-300 flex items-center justify-center shrink-0">
            <Monitor className="w-4 h-4" />
          </div>
          <div className="min-w-0">
            <div className="text-sm font-bold tracking-tight truncate">{storeName}</div>
            {storeNameMm && <div className="text-[11px] text-slate-400 truncate">{storeNameMm}</div>}
          </div>
          <span className="px-2 py-0.5 text-[10px] font-mono font-semibold bg-white/10 text-slate-200 rounded border border-white/15 shrink-0">
            TERMINAL #{terminalId}
          </span>
          {displayState === 'active' && (
            <span
              className={`px-2 py-0.5 text-[10px] font-bold tracking-wider uppercase rounded shrink-0 ${
                pricingTier === 'wholesale'
                  ? 'bg-amber-400 text-slate-950'
                  : 'bg-teal-500/25 text-teal-200 border border-teal-400/40'
              }`}
            >
              {pricingTier}
            </span>
          )}
        </div>

        <div className="flex items-center gap-3 shrink-0">
          <div className={`inline-flex items-center gap-1.5 text-[11px] font-medium ${meta.text}`}>
            {status === 'offline' ? (
              <WifiOff className="w-3.5 h-3.5" />
            ) : status === 'reconnecting' ? (
              <RefreshCw className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Wifi className="w-3.5 h-3.5" />
            )}
            <span className={`w-1.5 h-1.5 rounded-full ${meta.dot}`} />
            <span className="hidden sm:inline">{meta.label}</span>
          </div>
          <span className="text-xs font-mono text-slate-400 tabular-nums">{clock}</span>
          <button
            type="button"
            onClick={() => void toggleFullscreen()}
            title="Toggle full-screen"
            className="p-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-slate-200 cursor-pointer"
          >
            {isFullscreen ? <Minimize2 className="w-4 h-4" /> : <Maximize2 className="w-4 h-4" />}
          </button>
        </div>
      </header>

      {/* STATE 1: IDLE */}
      {displayState === 'idle' && (
        <main className="flex-1 flex flex-col items-center justify-center p-8 text-center relative">
          <div className="absolute inset-0 bg-[radial-gradient(circle_at_center,rgba(20,184,166,0.14),transparent_60%)] pointer-events-none" />
          <div className="relative space-y-6 max-w-xl">
            <div className="w-20 h-20 rounded-3xl bg-teal-500/15 border border-teal-400/30 text-teal-300 flex items-center justify-center mx-auto shadow-lg">
              <ShoppingBag className="w-10 h-10" />
            </div>
            <div className="space-y-2">
              <h1 className="text-4xl sm:text-5xl font-bold tracking-tight text-white">
                Welcome to {storeName}
              </h1>
              {storeNameMm && (
                <p className="text-xl text-teal-200/90 font-medium">{storeNameMm}</p>
              )}
              <p className="text-base text-slate-400 pt-2">
                {snapshot?.footerText ||
                  'Your items and totals will appear live here as the cashier scans.'}
              </p>
            </div>

            {status === 'auth_required' && !snapshot && (
              <div className="mt-4 p-5 rounded-2xl bg-slate-900/90 border border-white/10 space-y-3 max-w-sm mx-auto">
                <p className="text-xs text-slate-300 leading-relaxed">
                  To sync across separate devices (LAN tablet / monitor), sign in once with your
                  store account. Same-PC popup windows sync instantly without signing in again.
                </p>
                <button
                  type="button"
                  disabled={signingIn}
                  onClick={() => void handleSignIn()}
                  className="w-full py-2.5 text-xs font-semibold bg-teal-600 hover:bg-teal-500 disabled:opacity-60 text-white rounded-lg cursor-pointer"
                >
                  {signingIn ? 'Signing in...' : 'Sign In with Store Account'}
                </button>
              </div>
            )}

            <div className="inline-flex items-center gap-2 px-4 py-2 rounded-full bg-white/5 border border-white/10 text-xs text-slate-400 font-mono">
              <span className={`w-2 h-2 rounded-full ${meta.dot}`} />
              <span>Ready · Terminal #{terminalId}</span>
            </div>
          </div>
        </main>
      )}

      {/* STATE 2: ACTIVE CART */}
      {displayState === 'active' && snapshot && (
        <main className="flex-1 grid grid-cols-1 lg:grid-cols-12 min-h-0 overflow-hidden">
          {/* Left: Live Itemized Digital Receipt */}
          <section className="lg:col-span-7 xl:col-span-8 flex flex-col min-h-0 border-r border-white/10">
            <div className="px-6 py-3.5 border-b border-white/10 flex items-center justify-between text-xs text-slate-400 uppercase tracking-wider shrink-0">
              <span>Your Items ({snapshot.items.reduce((a, b) => a + b.qty, 0)} qty)</span>
              <span>Amount ({currency})</span>
            </div>
            <div className="flex-1 overflow-y-auto px-6 py-3 divide-y divide-white/10">
              {snapshot.items.map((item, idx) => (
                <div
                  key={`${item.productId}-${idx}`}
                  className="py-4 flex items-center justify-between gap-4"
                >
                  <div className="min-w-0 flex-1">
                    <div className="text-lg sm:text-xl font-semibold text-white truncate">
                      {item.name}
                    </div>
                    <div className="text-sm font-mono text-slate-400 tabular-nums mt-0.5 flex flex-wrap items-center gap-2">
                      <span>
                        {item.qty} × {formatMoney(item.unitPrice, currency)}
                      </span>
                      {item.discount > 0 && (
                        <span className="px-1.5 py-0.5 text-xs font-semibold bg-emerald-500/20 text-emerald-300 rounded">
                          -{formatMoney(item.discount, currency)}
                        </span>
                      )}
                    </div>
                  </div>
                  <div className="text-xl sm:text-2xl font-mono font-bold tabular-nums text-white shrink-0">
                    {formatMoney(item.lineTotal, currency)}
                  </div>
                </div>
              ))}
              <div ref={listEndRef} />
            </div>
          </section>

          {/* Right: Summary & Giant Grand Total */}
          <aside className="lg:col-span-5 xl:col-span-4 bg-slate-900 flex flex-col justify-between p-6 sm:p-8 space-y-6">
            <div className="space-y-4">
              <div className="space-y-2.5 text-base font-mono tabular-nums">
                <div className="flex justify-between text-slate-300">
                  <span className="font-sans">Subtotal</span>
                  <span>{formatMoney(snapshot.subtotal, currency)}</span>
                </div>
                {snapshot.discountAmount > 0 && (
                  <div className="flex justify-between text-emerald-300">
                    <span className="font-sans">Discount</span>
                    <span>-{formatMoney(snapshot.discountAmount, currency)}</span>
                  </div>
                )}
                {snapshot.taxAmount > 0 && (
                  <div className="flex justify-between text-slate-300">
                    <span className="font-sans">Tax ({snapshot.taxRate}%)</span>
                    <span>{formatMoney(snapshot.taxAmount, currency)}</span>
                  </div>
                )}
              </div>

              <div className="pt-5 border-t border-white/15 space-y-1">
                <div className="text-xs uppercase tracking-widest text-teal-300 font-semibold">
                  Grand Total
                </div>
                <div className="text-4xl sm:text-5xl xl:text-6xl font-mono font-bold tabular-nums text-white tracking-tight">
                  {formatMoney(snapshot.grandTotal, currency)}
                </div>
              </div>

              {snapshot.paymentMethod && (
                <div className="pt-3 space-y-2 text-sm">
                  <div className="flex justify-between items-center text-slate-300">
                    <span>Payment Method</span>
                    <span className="font-semibold text-white">
                      {PAYMENT_METHOD_LABELS[snapshot.paymentMethod]}
                    </span>
                  </div>
                  {(snapshot.paymentMethod === 'cash' || snapshot.paymentMethod === 'split') &&
                    snapshot.cashReceived > 0 && (
                      <>
                        <div className="flex justify-between font-mono text-slate-300 tabular-nums">
                          <span className="font-sans">
                            {snapshot.paymentMethod === 'split' ? 'Split Paid' : 'Cash Received'}
                          </span>
                          <span>{formatMoney(snapshot.cashReceived, currency)}</span>
                        </div>
                        {snapshot.changeDue > 0 && (
                          <div className="flex justify-between font-mono text-amber-300 font-bold text-lg tabular-nums pt-1">
                            <span className="font-sans">Change Due</span>
                            <span>{formatMoney(snapshot.changeDue, currency)}</span>
                          </div>
                        )}
                      </>
                    )}
                </div>
              )}
            </div>

            {snapshot.qrPayload &&
              snapshot.paymentMethod &&
              isQrPaymentMethod(snapshot.paymentMethod) &&
              snapshot.grandTotal > 0 && (
                <div className="bg-white rounded-2xl p-4 flex flex-col items-center gap-2 text-slate-900 shadow-lg">
                  <QRCodeSVG value={snapshot.qrPayload} size={148} level="M" />
                  <div className="text-xs font-bold">
                    Scan to Pay · {PAYMENT_METHOD_LABELS[snapshot.paymentMethod]}
                  </div>
                  <div className="text-sm font-mono font-bold text-teal-700">
                    {formatMoney(snapshot.grandTotal, currency)}
                  </div>
                </div>
              )}
          </aside>
        </main>
      )}

      {/* STATE 3: COMPLETED / THANK YOU */}
      {displayState === 'completed' && snapshot && (
        <main className="flex-1 flex flex-col items-center justify-center p-8 text-center relative">
          <div className="absolute inset-0 bg-[radial-gradient(circle_at_center,rgba(16,185,129,0.18),transparent_60%)] pointer-events-none" />
          <div className="relative max-w-lg w-full space-y-6 bg-slate-900/80 border border-emerald-500/30 rounded-3xl p-8 sm:p-10 shadow-2xl">
            <div className="w-20 h-20 rounded-full bg-emerald-500/20 border border-emerald-400/50 text-emerald-300 flex items-center justify-center mx-auto">
              <CheckCircle2 className="w-11 h-11" />
            </div>
            <div className="space-y-1.5">
              <h1 className="text-3xl sm:text-4xl font-bold text-white">Thank You!</h1>
              <p className="text-sm text-slate-300">
                {snapshot.footerText || 'We appreciate your purchase. Please come again!'}
              </p>
              {snapshot.invoiceNo && (
                <div className="text-xs font-mono text-teal-300 pt-1">
                  Invoice: {snapshot.invoiceNo}
                </div>
              )}
            </div>

            <div className="border-t border-b border-white/10 py-5 space-y-2.5 text-base font-mono tabular-nums">
              <div className="flex justify-between text-slate-300">
                <span className="font-sans">Total Paid</span>
                <span className="text-white font-semibold">
                  {formatMoney(snapshot.grandTotal, currency)}
                </span>
              </div>
              {snapshot.cashReceived > 0 && (
                <div className="flex justify-between text-slate-400 text-sm">
                  <span className="font-sans">Cash Received</span>
                  <span>{formatMoney(snapshot.cashReceived, currency)}</span>
                </div>
              )}
              {snapshot.changeDue > 0 && (
                <div className="flex justify-between items-center pt-2 text-2xl sm:text-3xl font-bold text-amber-300">
                  <span className="font-sans text-lg">Change Due</span>
                  <span>{formatMoney(snapshot.changeDue, currency)}</span>
                </div>
              )}
            </div>

            <div className="text-[11px] font-mono text-slate-500 uppercase tracking-wider">
              {snapshot.pricingTier} Sale · Terminal #{terminalId}
            </div>
          </div>
        </main>
      )}
    </div>
  );
}
