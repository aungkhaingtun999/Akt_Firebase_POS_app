import { useEffect, useState } from 'react';
import { Download, WifiOff, X } from 'lucide-react';
import { useOnlineStatus, usePWAInstall } from '../hooks/usePWAInstall';
import { syncManager } from '../lib/syncManager';

export function PWAInstallButton() {
  const { isInstallable, isInstalled, isIOS, install } = usePWAInstall();
  const [showIOSGuide, setShowIOSGuide] = useState(false);

  if (isInstalled) {
    return null;
  }

  if (isInstallable) {
    return (
      <button
        onClick={() => void install()}
        className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-teal-800 bg-teal-50 hover:bg-teal-100 border border-teal-200 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
      >
        <Download className="w-3.5 h-3.5" />
        <span>Install App</span>
      </button>
    );
  }

  if (isIOS) {
    return (
      <>
        <button
          onClick={() => setShowIOSGuide(true)}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white hover:bg-slate-50 border border-slate-200 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
        >
          <Download className="w-3.5 h-3.5" />
          <span>Install</span>
        </button>

        {showIOSGuide && (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
            <div className="w-full max-w-sm bg-white border border-slate-200 rounded-xl p-5 space-y-4">
              <div className="flex items-center justify-between">
                <h3 className="text-sm font-semibold text-slate-900">Install on iPhone / iPad</h3>
                <button
                  onClick={() => setShowIOSGuide(false)}
                  className="p-1 text-slate-500 hover:text-slate-900 cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
              <p className="text-xs text-slate-600 leading-relaxed">
                Tap the <strong>Share</strong> button in Safari, then choose{' '}
                <strong>Add to Home Screen</strong> to launch Akt_A_SS as a standalone app.
              </p>
              <button
                onClick={() => setShowIOSGuide(false)}
                className="w-full py-2 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-lg cursor-pointer"
              >
                Done
              </button>
            </div>
          </div>
        )}
      </>
    );
  }

  return null;
}

export function OfflineIndicator({ variant = 'header' }: { variant?: 'header' | 'mobile-banner' }) {
  const isOnline = useOnlineStatus();
  const [syncState, setSyncState] = useState(() => syncManager.getState());

  useEffect(() => syncManager.subscribe(setSyncState), []);

  const isLocked = syncState.syncStatus === 'unauthorized';
  const offline = !isOnline || syncState.manualOffline;
  if (!offline && syncState.pendingCount === 0) return null;

  const label = isLocked
    ? `Sync paused · ${syncState.pendingCount} queued`
    : offline
      ? syncState.pendingCount > 0
        ? `Offline · ${syncState.pendingCount} queued to sync`
        : syncState.manualOffline
          ? 'Offline (manual) · saved locally'
          : 'Offline · saved locally'
      : `Syncing ${syncState.pendingCount} pending change${syncState.pendingCount === 1 ? '' : 's'}...`;

  if (variant === 'mobile-banner') {
    return (
      <div
        className={`md:hidden mb-3 inline-flex w-full items-center gap-2 rounded-lg px-3 py-2 text-[11px] font-medium text-white ${
          isLocked ? 'bg-slate-700' : offline ? 'bg-amber-600' : 'bg-teal-700'
        }`}
      >
        <WifiOff className="w-3.5 h-3.5 shrink-0" />
        <span className="truncate">{label}</span>
      </div>
    );
  }

  return (
    <div
      title={label}
      className={`hidden md:inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-[11px] font-medium whitespace-nowrap shrink-0 ${
        isLocked
          ? 'bg-slate-100 text-slate-700 border border-slate-300'
          : offline
            ? 'bg-amber-50 text-amber-800 border border-amber-200'
            : 'bg-teal-50 text-teal-800 border border-teal-200'
      }`}
    >
      <WifiOff className="w-3 h-3 shrink-0" />
      <span>{label}</span>
    </div>
  );
}

