import { useState } from 'react';
import { Lock } from 'lucide-react';
import { verifySecret } from '../lib/crypto';
import type { StoreSettings } from '../types/erp';

interface AppLockModalProps {
  store: StoreSettings;
  onUnlock: () => void;
  onSignOut: () => void;
}

export function AppLockModal({ store, onUnlock, onSignOut }: AppLockModalProps) {
  const [pin, setPin] = useState('');
  const [error, setError] = useState('');
  const [checking, setChecking] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!store.adminPinHash || !store.adminPinSalt) {
      onUnlock();
      return;
    }
    setChecking(true);
    setError('');
    try {
      const ok = await verifySecret(pin, store.adminPinSalt, store.adminPinHash);
      if (ok) {
        setPin('');
        onUnlock();
      } else {
        setError('Incorrect store password / PIN. Please try again.');
      }
    } finally {
      setChecking(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-sm flex items-center justify-center p-4">
      <div className="w-full max-w-sm bg-white border border-slate-200 rounded-xl p-6 space-y-5">
        <div className="flex flex-col items-center text-center space-y-2">
          <div className="w-10 h-10 rounded-full bg-teal-50 text-teal-700 flex items-center justify-center">
            <Lock className="w-5 h-5" />
          </div>
          <h2 className="text-base font-semibold text-slate-900">{store.name} Locked</h2>
          <p className="text-xs text-slate-500">
            Enter your store admin password or PIN to continue.
          </p>
        </div>

        <form onSubmit={handleSubmit} className="space-y-3 text-xs">
          <input
            type="password"
            autoFocus
            required
            value={pin}
            onChange={(e) => setPin(e.target.value)}
            placeholder="Store password / PIN"
            className="w-full px-3.5 py-2.5 bg-slate-50 border border-slate-200 rounded-lg text-center font-mono tracking-widest"
          />
          {error && (
            <div className="p-2.5 bg-red-50 border border-red-200 text-red-700 rounded-lg text-center">
              {error}
            </div>
          )}
          <button
            type="submit"
            disabled={checking}
            className="w-full py-2.5 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-lg cursor-pointer"
          >
            {checking ? 'Verifying...' : 'Unlock Workspace'}
          </button>
        </form>

        <div className="pt-2 border-t border-slate-100 text-center">
          <button
            type="button"
            onClick={onSignOut}
            className="text-xs text-slate-500 hover:text-slate-800 cursor-pointer"
          >
            Sign out of Google account
          </button>
        </div>
      </div>
    </div>
  );
}
