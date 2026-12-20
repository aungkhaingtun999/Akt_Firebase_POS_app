import React from 'react';

interface State {
  hasError: boolean;
  message: string;
}

const FS_RECOVERY_KEY = 'akt_ass_fs_recovery_at';

function isFirestoreAssertionMessage(msg: string): boolean {
  return (
    msg.includes('INTERNAL ASSERTION FAILED') ||
    msg.includes('(ID: b815)') ||
    msg.includes('(ID: ca9)')
  );
}

export class ErrorBoundary extends React.Component<{ children: React.ReactNode }, State> {
  state: State = { hasError: false, message: '' };

  static getDerivedStateFromError(error: Error): State {
    return { hasError: true, message: error.message || 'An unexpected error occurred.' };
  }

  componentDidCatch(error: Error) {
    console.error('Application error caught:', error);
    const msg = error?.message || '';
    if (isFirestoreAssertionMessage(msg) && typeof window !== 'undefined') {
      try {
        const last = Number(sessionStorage.getItem(FS_RECOVERY_KEY) || '0');
        if (Date.now() - last > 10000) {
          sessionStorage.setItem(FS_RECOVERY_KEY, String(Date.now()));
          window.location.replace(window.location.pathname);
        }
      } catch {
        // Fall through to friendly reload UI
      }
    }
  }

  private handleResetCacheAndReload = async () => {
    try {
      if (typeof indexedDB !== 'undefined' && typeof indexedDB.databases === 'function') {
        const dbs = await indexedDB.databases();
        for (const info of dbs) {
          if (info.name && info.name.startsWith('firestore/')) {
            indexedDB.deleteDatabase(info.name);
          }
        }
      }
    } catch {
      // ignore IndexedDB cleanup errors
    }
    window.location.replace(window.location.pathname);
  };

  render() {
    if (this.state.hasError) {
      const isFsAssertion = isFirestoreAssertionMessage(this.state.message);
      let friendly = this.state.message;
      if (isFsAssertion) {
        friendly = 'Your local database cache needed a quick reset. Click Reload Application (or Reset Cache) to continue.';
      } else {
        try {
          const parsed = JSON.parse(this.state.message);
          if (parsed?.error) {
            friendly = `${parsed.error}${parsed.path ? ` (${parsed.path})` : ''}`;
          }
        } catch {
          // Keep plain message
        }
      }

      return (
        <div className="min-h-screen flex items-center justify-center bg-[#F7F8FA] p-6">
          <div className="max-w-md w-full bg-white border border-slate-200 rounded-xl p-6 space-y-4">
            <h2 className="text-lg font-semibold text-slate-900">Something went wrong</h2>
            <p className="text-sm text-slate-600 break-words">{friendly}</p>
            <div className="flex flex-wrap gap-2">
              <button
                onClick={() => window.location.replace(window.location.pathname)}
                className="px-4 py-2 text-sm font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-lg transition-colors cursor-pointer"
              >
                Reload Application
              </button>
              {isFsAssertion && (
                <button
                  onClick={() => void this.handleResetCacheAndReload()}
                  className="px-4 py-2 text-sm font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg transition-colors cursor-pointer"
                >
                  Reset Local Cache
                </button>
              )}
            </div>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}
