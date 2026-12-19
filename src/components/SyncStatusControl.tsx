import { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Cloud,
  CloudOff,
  HardDrive,
  RefreshCw,
  Trash2,
  UploadCloud,
} from 'lucide-react';
import {
  formatRelativeSyncTime,
  syncManager,
  type SyncState,
} from '../lib/syncManager';
import type { LanguageCode } from '../types/erp';

interface SyncStatusControlProps {
  lang?: LanguageCode;
  onSyncComplete?: () => void;
}

export function useSyncState(): SyncState {
  const [state, setState] = useState<SyncState>(() => syncManager.getState());
  useEffect(() => syncManager.subscribe(setState), []);
  return state;
}

export function SyncStatusControl({ lang = 'en', onSyncComplete }: SyncStatusControlProps) {
  const state = useSyncState();
  const [open, setOpen] = useState(false);
  const [, setTick] = useState(0);
  const panelRef = useRef<HTMLDivElement>(null);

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
                  {state.persistenceReady ? 'IndexedDB Ready' : 'Memory Only'}
                </div>
              </div>
              <div className="p-2.5 bg-slate-50 border border-slate-200 rounded-lg">
                <div className="text-[10px] text-slate-500">
                  {isMy ? 'ပို့ရန်ကျန်' : 'Pending Sync'}
                </div>
                <div className="font-mono font-semibold text-slate-900 mt-1 tabular-nums">
                  {state.pendingCount} {state.pendingCount === 1 ? 'item' : 'items'}
                </div>
              </div>
            </div>

            {state.lastError && (
              <div className="p-2.5 bg-red-50 border border-red-200 text-red-700 rounded-lg text-[11px] leading-relaxed">
                {state.lastError}
              </div>
            )}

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
