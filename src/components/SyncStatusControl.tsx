import { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Cloud,
  CloudOff,
  HardDrive,
  Lock,
  RefreshCw,
  Trash2,
  UploadCloud,
} from 'lucide-react';
import {
  formatRelativeSyncTime,
  syncManager,
  type SyncState,
} from '../lib/syncManager';
import { offlineQueue } from '../lib/offlineQueue';
import type { LanguageCode } from '../types/erp';

interface SyncStatusControlProps {
  lang?: LanguageCode;
  storeId?: string | null;
  onSyncComplete?: () => void;
  onCheckAuthorization?: () => Promise<boolean>;
}

export function useSyncState(): SyncState {
  const [state, setState] = useState<SyncState>(() => syncManager.getState());
  useEffect(() => syncManager.subscribe(setState), []);
  return state;
}

export function SyncStatusControl({
  lang = 'en',
  storeId,
  onSyncComplete,
  onCheckAuthorization,
}: SyncStatusControlProps) {
  const state = useSyncState();
  const [open, setOpen] = useState(false);
  const [checkingAuth, setCheckingAuth] = useState(false);
  const [authNote, setAuthNote] = useState('');
  const readQueueStats = () => (storeId ? offlineQueue.getStoreStats(storeId) : offlineQueue.getStats());
  const readDeadLetters = () => offlineQueue.getDeadLetters(storeId ?? undefined);
  const [queueStats, setQueueStats] = useState(() => readQueueStats());
  const [deadLetters, setDeadLetters] = useState(() => readDeadLetters());
  const [, setTick] = useState(0);
  const panelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const syncLocalQueue = () => {
      setQueueStats(storeId ? offlineQueue.getStoreStats(storeId) : offlineQueue.getStats());
      setDeadLetters(offlineQueue.getDeadLetters(storeId ?? undefined));
    };
    syncLocalQueue();
    return offlineQueue.subscribe(syncLocalQueue);
  }, [storeId]);

  // Keep relative "Last synced" timestamp fresh when popover is open
  useEffect(() => {
    if (!open) return;
    const id = window.setInterval(() => setTick((t) => t + 1), 15000);
    return () => window.clearInterval(id);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onOutside = (e: MouseEvent) => {
      if (panelRef.current && !panelRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    window.addEventListener('mousedown', onOutside);
    return () => window.removeEventListener('mousedown', onOutside);
  }, [open]);

  const isMy = lang === 'my';

  const statusMeta = (() => {
    if (state.syncStatus === 'unauthorized') {
      return {
        label: isMy ? 'Sync ပိတ်ထားသည်' : 'Sync Locked',
        className: 'bg-slate-100 text-slate-700 border-slate-300 hover:bg-slate-200/70',
        dotClass: 'bg-slate-500',
        Icon: Lock,
      };
    }
    if (state.syncStatus === 'offline') {
      return {
        label:
          state.pendingCount > 0
            ? isMy
              ? `အော့ဖ်လိုင်း · ${state.pendingCount}`
              : `Offline · ${state.pendingCount}`
            : isMy
              ? 'အော့ဖ်လိုင်း'
              : 'Offline',
        className: 'bg-amber-50 text-amber-800 border-amber-200 hover:bg-amber-100/70',
        dotClass: 'bg-amber-500',
        Icon: CloudOff,
      };
    }
    if (state.syncStatus === 'syncing') {
      return {
        label: isMy ? 'Sync လုပ်နေ...' : 'Syncing...',
        className: 'bg-teal-50 text-teal-800 border-teal-200 hover:bg-teal-100/70',
        dotClass: 'bg-teal-600 animate-pulse',
        Icon: RefreshCw,
      };
    }
    if (state.syncStatus === 'pending') {
      return {
        label: isMy ? `စောင့်ဆိုင်း ${state.pendingCount}` : `${state.pendingCount} pending`,
        className: 'bg-amber-50 text-amber-800 border-amber-200 hover:bg-amber-100/70',
        dotClass: 'bg-amber-500 animate-pulse',
        Icon: UploadCloud,
      };
    }
    if (state.syncStatus === 'error') {
      return {
        label: isMy ? 'Sync အမှား' : 'Sync issue',
        className: 'bg-red-50 text-red-700 border-red-200 hover:bg-red-100/70',
        dotClass: 'bg-red-500',
        Icon: AlertCircle,
      };
    }
    if (queueStats.deadLetter > 0) {
      return {
        label: isMy
          ? `Sync ပြန်ပို့ရန် ${queueStats.deadLetter}`
          : `${queueStats.deadLetter} failed`,
        className: 'bg-red-50 text-red-700 border-red-200 hover:bg-red-100/70',
        dotClass: 'bg-red-500 animate-pulse',
        Icon: AlertCircle,
      };
    }
    return {
      label: isMy ? 'Synced' : 'Synced',
      className: 'bg-emerald-50 text-emerald-800 border-emerald-200 hover:bg-emerald-100/70',
      dotClass: 'bg-emerald-500',
      Icon: Cloud,
    };
  })();

  const Icon = statusMeta.Icon;

  const handleManualSync = async () => {
    const ok = await syncManager.triggerManualSync();
    if (ok && onSyncComplete) {
      onSyncComplete();
    }
  };

  const handleCheckAuth = async () => {
    if (!onCheckAuthorization) return;
    setCheckingAuth(true);
    setAuthNote('');
    try {
      const authorized = await onCheckAuthorization();
      setAuthNote(
        authorized
          ? isMy
            ? 'Sync ခွင့်ပြုချက် ရရှိပါပြီ။'
            : 'Cloud sync is now authorized.'
          : isMy
            ? 'App Owner ၏ Sync ခွင့်ပြုချက် မရရှိသေးပါ။'
            : 'Still waiting for App Owner sync approval.',
      );
    } catch {
      setAuthNote(
        isMy ? 'Server နှင့် ဆက်သွယ်၍မရပါ။' : 'Could not reach server to check approval.',
      );
    } finally {
      setCheckingAuth(false);
    }
  };

  return (
    <div className="relative" ref={panelRef}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-label="Synchronization status"
        className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium border rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${statusMeta.className}`}
      >
        <Icon className={`w-3.5 h-3.5 shrink-0 ${state.syncStatus === 'syncing' ? 'animate-spin' : ''}`} />
        <span className="hidden sm:inline">{statusMeta.label}</span>
        <span className={`sm:hidden w-1.5 h-1.5 rounded-full ${statusMeta.dotClass}`} />
      </button>

      {open && (
        <div className="absolute right-0 mt-2 w-80 bg-white border border-slate-200 rounded-xl shadow-lg z-40 overflow-hidden text-xs">
          <div className="px-4 py-3 border-b border-slate-100 flex items-center justify-between gap-2">
            <div>
              <div className="font-semibold text-slate-900">
                {isMy ? 'Offline-First & Cloud Sync' : 'Offline-First & Cloud Sync'}
              </div>
              <div className="text-[11px] text-slate-500 mt-0.5">
                {isMy ? 'နောက်ဆုံး Sync:' : 'Last synced:'}{' '}
                <span className="font-mono text-slate-700">
                  {formatRelativeSyncTime(state.lastSyncedAt)}
                </span>
              </div>
            </div>
            <span className={`w-2 h-2 rounded-full shrink-0 ${statusMeta.dotClass}`} />
          </div>

          <div className="p-4 space-y-3">
            <div className="grid grid-cols-2 gap-2">
              <div className="p-2.5 bg-slate-50 border border-slate-200 rounded-lg">
                <div className="text-[10px] text-slate-500 flex items-center gap-1">
                  <HardDrive className="w-3 h-3" />
                  <span>{isMy ? 'စက်တွင်းသိမ်းဆည်းမှု' : 'Local Cache'}</span>
                </div>
                <div className="font-medium text-slate-900 mt-1">
                  {state.persistenceReady ? 'IndexedDB Ready' : 'Cloud + Local'}
                </div>
              </div>
              <div className="p-2.5 bg-slate-50 border border-slate-200 rounded-lg">
                <div className="text-[10px] text-slate-500">
                  {isMy ? 'ပို့ရန်ကျန်' : 'Pending Sync'}
                </div>
                <div className="font-mono font-semibold text-slate-900 mt-1 tabular-nums">
                  {state.pendingCount + queueStats.pending}{' '}
                  {state.pendingCount + queueStats.pending === 1 ? 'item' : 'items'}
                </div>
              </div>
            </div>

            {queueStats.deadLetter > 0 && (
              <div className="p-2.5 bg-red-50 border border-red-200 text-red-800 rounded-lg text-[11px] space-y-2">
                <div className="font-semibold flex items-center gap-1.5">
                  <AlertCircle className="w-3.5 h-3.5 text-red-600 shrink-0" />
                  <span>
                    {isMy
                      ? `Offline အရောင်း ${queueStats.deadLetter} ခု Sync မအောင်မြင်သေးပါ`
                      : `${queueStats.deadLetter} queued offline sale(s) failed to sync`}
                  </span>
                </div>
                {deadLetters.length > 0 && (
                  <ul className="space-y-1 max-h-28 overflow-y-auto pr-0.5">
                    {deadLetters.slice(0, 5).map((item) => (
                      <li
                        key={item.idempotencyKey}
                        className="p-1.5 bg-white/80 border border-red-100 rounded text-[10px] flex items-start justify-between gap-1.5"
                      >
                        <div className="min-w-0">
                          <div className="font-medium text-red-900 truncate">{item.label}</div>
                          {item.lastError && (
                            <div className="text-red-700/90 break-words mt-0.5">
                              {item.lastError}
                            </div>
                          )}
                        </div>
                        <button
                          type="button"
                          title={isMy ? 'ဖယ်ရှားမည်' : 'Remove failed item'}
                          onClick={() => offlineQueue.remove(item.idempotencyKey)}
                          className="text-red-400 hover:text-red-700 shrink-0 cursor-pointer"
                        >
                          <Trash2 className="w-3 h-3" />
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
                <button
                  type="button"
                  onClick={() => offlineQueue.retryDeadLetters(storeId ?? undefined)}
                  className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium bg-red-700 hover:bg-red-800 text-white rounded cursor-pointer"
                >
                  <RefreshCw className="w-3 h-3" />
                  <span>{isMy ? 'ပြန်လည်ပို့မည် (Retry)' : 'Retry Failed Sales'}</span>
                </button>
              </div>
            )}

            {!state.syncAuthorized && (
              <div className="p-2.5 bg-slate-50 border border-slate-200 text-slate-700 rounded-lg text-[11px] leading-relaxed space-y-1.5">
                <div className="font-semibold text-slate-900 flex items-center gap-1.5">
                  <Lock className="w-3.5 h-3.5 text-slate-500 shrink-0" />
                  <span>{isMy ? 'Local-Only (Sync ခွင့်မပြုသေးပါ)' : 'Local-Only (Sync Locked)'}</span>
                </div>
                <p>
                  {isMy
                    ? 'App Owner က ခွင့်ပြုပေးထားသော Tenant များသာ Cloud Sync လုပ်ခွင့်ရှိပါသည်။ ခွင့်ပြုချက်ရယူရန် App Owner ထံ ဆက်သွယ်ပါ။'
                    : 'Only App Owner-approved tenants can synchronize with the cloud. Contact the App Owner to enable cloud sync.'}
                </p>
                {authNote && (
                  <p className="font-medium text-teal-800">{authNote}</p>
                )}
              </div>
            )}

            {state.lastError && state.syncAuthorized && (
              <div className="p-2.5 bg-red-50 border border-red-200 text-red-700 rounded-lg text-[11px] leading-relaxed space-y-2">
                <div className="break-words">
                  {state.lastError.includes('INTERNAL ASSERTION FAILED') ||
                  state.lastError.includes('(ID: b815)') ||
                  state.lastError.includes('(ID: ca9)')
                    ? isMy
                      ? 'Database session ပြန်လည်စတင်ရန် လိုအပ်ပါသည်။ Reload နှိပ်ပြီး ပြန်စမ်းပေးပါ။'
                      : 'Database session needs a quick refresh. Please reload the page.'
                    : state.lastError}
                </div>
                {(state.lastError.includes('INTERNAL ASSERTION FAILED') ||
                  state.lastError.includes('(ID: b815)') ||
                  state.lastError.includes('(ID: ca9)')) && (
                  <button
                    type="button"
                    onClick={() => window.location.replace(window.location.pathname)}
                    className="px-2.5 py-1 text-[11px] font-medium bg-red-700 hover:bg-red-800 text-white rounded cursor-pointer"
                  >
                    {isMy ? 'Reload ပြန်လုပ်မည်' : 'Reload App'}
                  </button>
                )}
              </div>
            )}

            {!state.syncAuthorized ? (
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={checkingAuth || !onCheckAuthorization}
                  onClick={() => void handleCheckAuth()}
                  className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 disabled:opacity-60 rounded-lg transition-colors cursor-pointer"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${checkingAuth ? 'animate-spin' : ''}`} />
                  <span>
                    {checkingAuth
                      ? isMy
                        ? 'စစ်ဆေးနေ...'
                        : 'Checking...'
                      : isMy
                        ? 'ခွင့်ပြုချက် ပြန်စစ်မည်'
                        : 'Check Approval'}
                  </span>
                </button>
              </div>
            ) : (
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={state.isManualSyncing}
                  onClick={() => void handleManualSync()}
                  className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 disabled:opacity-60 rounded-lg transition-colors cursor-pointer"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${state.isManualSyncing ? 'animate-spin' : ''}`} />
                  <span>{state.isManualSyncing ? (isMy ? 'Sync လုပ်နေ...' : 'Syncing...') : isMy ? 'ယခု Sync လုပ်မည်' : 'Sync Now'}</span>
                </button>
                <button
                  type="button"
                  onClick={() => void syncManager.setManualOffline(!state.manualOffline)}
                  className={`px-3 py-2 text-xs font-medium border rounded-lg transition-colors cursor-pointer whitespace-nowrap ${
                    state.manualOffline
                      ? 'bg-amber-50 border-amber-300 text-amber-800 hover:bg-amber-100'
                      : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50'
                  }`}
                >
                  {state.manualOffline
                    ? isMy
                      ? 'အွန်လိုင်းဖွင့်'
                      : 'Go Online'
                    : isMy
                      ? 'အော့ဖ်လိုင်းသုံး'
                      : 'Work Offline'}
                </button>
              </div>
            )}

            <div className="pt-2 border-t border-slate-100">
              <div className="flex items-center justify-between mb-1.5">
                <span className="text-[11px] font-medium text-slate-500">
                  {isMy ? 'လတ်တလော Sync မှတ်တမ်း' : 'Recent Sync Queue'}
                </span>
                {state.recentOps.length > 0 && (
                  <button
                    type="button"
                    onClick={() => syncManager.clearSyncLog()}
                    className="inline-flex items-center gap-1 text-[10px] text-slate-400 hover:text-slate-700 cursor-pointer"
                  >
                    <Trash2 className="w-3 h-3" />
                    <span>Clear</span>
                  </button>
                )}
              </div>
              {state.recentOps.length === 0 ? (
                <div className="text-[11px] text-slate-400 py-2 text-center">
                  {isMy ? 'လုပ်ဆောင်မှုမှတ်တမ်း မရှိသေးပါ' : 'All changes are up to date'}
                </div>
              ) : (
                <ul className="space-y-1.5 max-h-44 overflow-y-auto pr-0.5">
                  {state.recentOps.slice(0, 8).map((op) => (
                    <li
                      key={op.id}
                      className="flex items-center justify-between gap-2 px-2 py-1.5 bg-slate-50 rounded-md"
                    >
                      <div className="min-w-0">
                        <div className="text-[11px] text-slate-800 truncate">{op.label}</div>
                        <div className="text-[10px] text-slate-400 font-mono">
                          {new Date(op.createdAt).toLocaleTimeString()}
                        </div>
                      </div>
                      {op.status === 'synced' ? (
                        <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                      ) : op.status === 'failed' ? (
                        <AlertCircle className="w-3.5 h-3.5 text-red-500 shrink-0" />
                      ) : (
                        <UploadCloud className="w-3.5 h-3.5 text-amber-600 shrink-0 animate-pulse" />
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
