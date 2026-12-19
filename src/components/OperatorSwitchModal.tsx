import { useState } from 'react';
import { Shield, UserCog, X } from 'lucide-react';
import { verifySecret } from '../lib/crypto';
import { ROLE_LABELS } from '../lib/rbac';
import type { StoreMember, StoreSettings } from '../types/erp';

interface OperatorSwitchModalProps {
  store: StoreSettings;
  members: StoreMember[];
  activeOperator: StoreMember | null;
  onSelectOperator: (member: StoreMember | null) => void;
  onClose: () => void;
}

export function OperatorSwitchModal({
  store,
  members,
  activeOperator,
  onSelectOperator,
  onClose,
}: OperatorSwitchModalProps) {
  const [selectedId, setSelectedId] = useState<string>('owner');
  const [pin, setPin] = useState('');
  const [error, setError] = useState('');
  const [checking, setChecking] = useState(false);

  const pinMembers = members.filter((m) => m.status === 'active' && m.pinHash && m.pinSalt);

  const handleSwitch = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setChecking(true);
    try {
      if (selectedId === 'owner') {
        if (store.adminPinHash && store.adminPinSalt) {
          const ok = await verifySecret(pin, store.adminPinSalt, store.adminPinHash);
          if (!ok) {
            setError('Incorrect Store Owner password / PIN.');
            return;
          }
        }
        onSelectOperator(null);
        onClose();
        return;
      }

      const target = pinMembers.find((m) => m.id === selectedId);
      if (!target || !target.pinHash || !target.pinSalt) return;
      const ok = await verifySecret(pin, target.pinSalt, target.pinHash);
      if (!ok) {
        setError('Incorrect operator PIN.');
        return;
      }
      onSelectOperator(target);
      onClose();
    } finally {
      setChecking(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
      <div className="w-full max-w-md bg-white border border-slate-200 rounded-xl overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <UserCog className="w-4 h-4 text-teal-700" />
            <h3 className="text-sm font-semibold text-slate-900">Switch Active Operator</h3>
          </div>
          <button
            onClick={onClose}
            className="p-1 text-slate-400 hover:text-slate-700 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleSwitch} className="p-5 space-y-4 text-xs">
          <div className="space-y-2 max-h-56 overflow-y-auto">
            <label
              className={`flex items-center justify-between p-3 border rounded-lg cursor-pointer ${
                selectedId === 'owner'
                  ? 'border-teal-700 bg-teal-50/50'
                  : 'border-slate-200 hover:bg-slate-50'
              }`}
            >
              <div className="flex items-center gap-2.5">
                <input
                  type="radio"
                  name="op"
                  checked={selectedId === 'owner'}
                  onChange={() => {
                    setSelectedId('owner');
                    setPin('');
                    setError('');
                  }}
                  className="accent-teal-700"
                />
                <div>
                  <div className="font-medium text-slate-900">Primary Account (Owner / Admin)</div>
                  <div className="text-[11px] text-slate-500">
                    {activeOperator === null ? 'Currently active' : 'Requires store lock PIN if set'}
                  </div>
                </div>
              </div>
              <Shield className="w-4 h-4 text-teal-700" />
            </label>

            {pinMembers.length === 0 ? (
              <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg text-slate-500">
                No staff members have a quick-switch PIN set yet. Add one under Users & Access.
              </div>
            ) : (
              pinMembers.map((m) => (
                <label
                  key={m.id}
                  className={`flex items-center justify-between p-3 border rounded-lg cursor-pointer ${
                    selectedId === m.id
                      ? 'border-teal-700 bg-teal-50/50'
                      : 'border-slate-200 hover:bg-slate-50'
                  }`}
                >
                  <div className="flex items-center gap-2.5">
                    <input
                      type="radio"
                      name="op"
                      checked={selectedId === m.id}
                      onChange={() => {
                        setSelectedId(m.id);
                        setPin('');
                        setError('');
                      }}
                      className="accent-teal-700"
                    />
                    <div>
                      <div className="font-medium text-slate-900">{m.displayName}</div>
                      <div className="text-[11px] text-slate-500">
                        {ROLE_LABELS[m.role]} · Max disc {m.maxDiscountPct}%
                        {activeOperator?.id === m.id ? ' · Active' : ''}
                      </div>
                    </div>
                  </div>
                </label>
              ))
            )}
          </div>

          {(selectedId !== 'owner' || Boolean(store.adminPinHash)) && (
            <div>
              <label className="block text-slate-600 mb-1">
                {selectedId === 'owner' ? 'Store Owner Password / PIN' : 'Operator PIN'}
              </label>
              <input
                required
                autoFocus
                type="password"
                value={pin}
                onChange={(e) => setPin(e.target.value)}
                placeholder="Enter PIN"
                className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg font-mono text-center tracking-widest"
              />
            </div>
          )}

          {error && (
            <div className="p-2.5 bg-red-50 border border-red-200 text-red-700 rounded-lg">
              {error}
            </div>
          )}

          <div className="flex justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={onClose}
              className="px-3 py-2 text-slate-600 cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={checking}
              className="px-4 py-2 font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-lg cursor-pointer"
            >
              {checking ? 'Verifying...' : 'Switch Operator'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
