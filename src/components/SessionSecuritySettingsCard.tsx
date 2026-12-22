import { useEffect, useState } from 'react';
import {
  Clock,
  Laptop,
  RotateCcw,
  Save,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import {
  DEFAULT_SESSION_POLICY,
  formatCountdownMmSs,
  formatRelativeAge,
  formatSessionTimestamp,
  getCurrentDeviceInfo,
  resolveSessionPolicy,
} from '../lib/sessionPolicy';
import { useReadOnly } from '../lib/readOnly';
import { forceClearOwnSessionLock, saveSessionPolicy } from '../services/sessionService';
import type { SessionSecurityPolicy, StoreSettings, UserSessionLock } from '../types/erp';

interface SessionSecuritySettingsCardProps {
  store: StoreSettings;
  currentSession?: UserSessionLock | null;
  remainingSeconds?: number;
  lastHeartbeatAtMs?: number;
  onPolicySaved: (policy: SessionSecurityPolicy) => void;
}

const IDLE_PRESETS = [15, 30, 45, 60, 120, 0];

export function SessionSecuritySettingsCard({
  store,
  currentSession,
  remainingSeconds = 0,
  lastHeartbeatAtMs,
  onPolicySaved,
}: SessionSecuritySettingsCardProps) {
  const readOnly = useReadOnly();
  const [draft, setDraft] = useState<SessionSecurityPolicy>(() =>
    resolveSessionPolicy(store.sessionPolicy),
  );
  const [saving, setSaving] = useState(false);
  const [clearingLock, setClearingLock] = useState(false);
  const [msg, setMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  useEffect(() => {
    setDraft(resolveSessionPolicy(store.sessionPolicy));
  }, [store.sessionPolicy]);

  const device = getCurrentDeviceInfo();

  const update = <K extends keyof SessionSecurityPolicy>(
    key: K,
    value: SessionSecurityPolicy[K],
  ) => {
    setDraft((prev) => ({ ...prev, [key]: value }));
    setMsg(null);
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (readOnly) return;
    setSaving(true);
    setMsg(null);
    const normalized = resolveSessionPolicy(draft);
    try {
      await saveSessionPolicy(store.id, normalized);
      setDraft(normalized);
      onPolicySaved(normalized);
      setMsg({
        type: 'ok',
        text: `Session policy saved & audited (single=${normalized.singleSessionEnabled ? 'ON' : 'OFF'}, idle=${normalized.idleTimeoutMinutes > 0 ? `${normalized.idleTimeoutMinutes}m` : 'OFF'}).`,
      });
    } catch (err) {
      setMsg({
        type: 'err',
        text: err instanceof Error ? err.message : 'Failed to save session security policy.',
      });
    } finally {
      setSaving(false);
    }
  };

  const handleResetLock = async () => {
    if (readOnly || !currentSession?.userId) return;
    setClearingLock(true);
    setMsg(null);
    try {
      await forceClearOwnSessionLock(currentSession.userId);
      setMsg({
        type: 'ok',
        text: 'Active remote session lock cleared. Next login on this or another device will claim a fresh lock.',
      });
    } catch (err) {
      setMsg({
        type: 'err',
        text: err instanceof Error ? err.message : 'Could not clear session lock.',
      });
    } finally {
      setClearingLock(false);
    }
  };

  return (
    <form
      onSubmit={handleSave}
      className="bg-white border border-slate-200 rounded-xl p-6 space-y-5 text-xs"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex items-start gap-2.5">
          <ShieldCheck className="w-4 h-4 text-teal-700 shrink-0 mt-0.5" />
          <div>
            <h3 className="text-sm font-semibold text-slate-900">
              Session Security & Auto-Logout Policy
            </h3>
            <p className="text-xs text-slate-500 mt-0.5">
              Prevent concurrent logins without logout, auto-sign-out inactive devices after 45 minutes (configurable), and balance live lock freshness with cloud quota.
            </p>
          </div>
        </div>
        <span
          className={`px-2.5 py-1 text-[11px] font-medium rounded-md border ${
            draft.singleSessionEnabled
              ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
              : 'bg-amber-50 text-amber-800 border-amber-200'
          }`}
        >
          {draft.singleSessionEnabled ? 'Single-Session Enforced' : 'Multi-Device Allowed'}
        </span>
      </div>

      {/* Live Current Session Status Bar */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg">
          <div className="text-[10px] text-slate-500 flex items-center gap-1">
            <Laptop className="w-3 h-3" />
            <span>Current Device</span>
          </div>
          <div className="font-semibold text-slate-900 mt-0.5 truncate">
            {currentSession?.deviceLabel || device.deviceLabel}
          </div>
        </div>
        <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg">
          <div className="text-[10px] text-slate-500">Signed In</div>
          <div className="font-mono text-slate-800 mt-0.5 truncate">
            {formatSessionTimestamp(currentSession?.loginAtMs)}
          </div>
        </div>
        <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg">
          <div className="text-[10px] text-slate-500">Last Lock Sync</div>
          <div className="font-mono text-slate-800 mt-0.5">
            {formatRelativeAge(lastHeartbeatAtMs ?? currentSession?.lastActivityAtMs)}
          </div>
        </div>
        <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg">
          <div className="text-[10px] text-slate-500 flex items-center gap-1">
            <Clock className="w-3 h-3" />
            <span>Idle Auto-Logout</span>
          </div>
          <div className="font-mono font-semibold text-teal-700 mt-0.5 tabular-nums">
            {draft.idleTimeoutMinutes > 0 && remainingSeconds > 0
              ? formatCountdownMmSs(remainingSeconds)
              : draft.idleTimeoutMinutes > 0
                ? `${draft.idleTimeoutMinutes}m`
                : 'Disabled'}
          </div>
        </div>
      </div>

      {/* Group 1: Concurrent Login Controls */}
      <div className="space-y-3 pt-1">
        <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
          Concurrent Login Protection
        </div>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          <label className="flex items-start gap-2.5 p-3 border border-slate-200 rounded-lg cursor-pointer">
            <input
              type="checkbox"
              disabled={readOnly}
              checked={draft.singleSessionEnabled}
              onChange={(e) => update('singleSessionEnabled', e.target.checked)}
              className="mt-0.5 accent-teal-700"
            />
            <span>
              <span className="font-semibold text-slate-900 block">
                Block Concurrent Login (Single Active Session)
              </span>
              <span className="text-[11px] text-slate-500">
                Blocks signing in on another device/browser until the active session logs out or expires.
              </span>
            </span>
          </label>
          <label className="flex items-start gap-2.5 p-3 border border-slate-200 rounded-lg cursor-pointer">
            <input
              type="checkbox"
              disabled={readOnly}
              checked={draft.allowForceTakeover}
              onChange={(e) => update('allowForceTakeover', e.target.checked)}
              className="mt-0.5 accent-teal-700"
            />
            <span>
              <span className="font-semibold text-slate-900 block">
                Allow Force Sign-Out of Previous Device
              </span>
              <span className="text-[11px] text-slate-500">
                Keep OFF for strict blocking. When ON, users see a warning and can kick the old device.
              </span>
            </span>
          </label>
          <label className="flex items-start gap-2.5 p-3 border border-slate-200 rounded-lg cursor-pointer">
            <input
              type="checkbox"
              disabled={readOnly}
              checked={draft.blockMultipleTabs}
              onChange={(e) => update('blockMultipleTabs', e.target.checked)}
              className="mt-0.5 accent-teal-700"
            />
            <span>
              <span className="font-semibold text-slate-900 block">
                Strict Single-Tab Mode (Same Browser)
              </span>
              <span className="text-[11px] text-slate-500">
                Prevents opening a second POS tab in the same browser window using live tab signaling.
              </span>
            </span>
          </label>
          <label className="flex items-start gap-2.5 p-3 border border-slate-200 rounded-lg cursor-pointer">
            <input
              type="checkbox"
              disabled={readOnly}
              checked={draft.showActiveDeviceDetails}
              onChange={(e) => update('showActiveDeviceDetails', e.target.checked)}
              className="mt-0.5 accent-teal-700"
            />
            <span>
              <span className="font-semibold text-slate-900 block">
                Show Active Device Details on Warning
              </span>
              <span className="text-[11px] text-slate-500">
                Displays browser/OS, sign-in time, and last activity on the blocked-login screen.
              </span>
            </span>
          </label>
        </div>
      </div>

      {/* Group 2: Inactivity Auto-Logout */}
      <div className="space-y-3 pt-2 border-t border-slate-100">
        <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
          Inactivity Auto-Logout Timer
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {IDLE_PRESETS.map((min) => (
            <button
              key={min}
              type="button"
              disabled={readOnly}
              onClick={() => update('idleTimeoutMinutes', min)}
              className={`px-3 py-1.5 text-[11px] font-medium rounded-md border transition-colors cursor-pointer disabled:opacity-50 ${
                draft.idleTimeoutMinutes === min
                  ? 'bg-teal-700 text-white border-teal-700'
                  : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100'
              }`}
            >
              {min === 0 ? 'Disabled' : min === 45 ? '45m (Default)' : `${min}m`}
            </button>
          ))}
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
          <div>
            <label className="block text-slate-600 mb-1">Idle Timeout (Minutes)</label>
            <input
              type="number"
              min={0}
              max={480}
              disabled={readOnly}
              value={draft.idleTimeoutMinutes}
              onChange={(e) => update('idleTimeoutMinutes', Math.max(0, Math.min(480, Number(e.target.value) || 0)))}
              className="w-full px-3 py-2 font-mono bg-slate-50 border border-slate-200 rounded-lg"
            />
            <span className="text-[10px] text-slate-400">0 = off, recommended 45 min</span>
          </div>
          <div>
            <label className="block text-slate-600 mb-1">Warning Countdown (Min)</label>
            <input
              type="number"
              min={1}
              max={10}
              disabled={readOnly || draft.idleTimeoutMinutes === 0}
              value={draft.warningBeforeLogoutMinutes}
              onChange={(e) =>
                update('warningBeforeLogoutMinutes', Math.max(1, Math.min(10, Number(e.target.value) || 2)))
              }
              className="w-full px-3 py-2 font-mono bg-slate-50 border border-slate-200 rounded-lg disabled:opacity-50"
            />
            <span className="text-[10px] text-slate-400">Shown before auto-logout fires</span>
          </div>
          <div>
            <label className="block text-slate-600 mb-1">Stale Lock Auto-Release (Min)</label>
            <input
              type="number"
              min={10}
              max={480}
              disabled={readOnly}
              value={draft.staleReleaseMinutes}
              onChange={(e) =>
                update('staleReleaseMinutes', Math.max(10, Math.min(480, Number(e.target.value) || 45)))
              }
              className="w-full px-3 py-2 font-mono bg-slate-50 border border-slate-200 rounded-lg"
            />
            <span className="text-[10px] text-slate-400">Releases lock if device crashes</span>
          </div>
          <div>
            <label className="block text-slate-600 mb-1">Heartbeat Interval (Min)</label>
            <input
              type="number"
              min={1}
              max={15}
              disabled={readOnly}
              value={draft.heartbeatIntervalMinutes}
              onChange={(e) =>
                update('heartbeatIntervalMinutes', Math.max(1, Math.min(15, Number(e.target.value) || 5)))
              }
              className="w-full px-3 py-2 font-mono bg-slate-50 border border-slate-200 rounded-lg"
            />
            <span className="text-[10px] text-slate-400">Higher saves cloud write quota</span>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-3 pt-1">
          <label className="flex items-start gap-2.5 p-3 border border-slate-200 rounded-lg cursor-pointer">
            <input
              type="checkbox"
              disabled={readOnly}
              checked={draft.enforceForOwners}
              onChange={(e) => update('enforceForOwners', e.target.checked)}
              className="mt-0.5 accent-teal-700"
            />
            <span>
              <span className="font-semibold text-slate-900 block">
                Enforce Auto-Logout for Owner & Admin Roles
              </span>
              <span className="text-[11px] text-slate-500">
                Recommended ON for zero-trust security across all privileged accounts.
              </span>
            </span>
          </label>
          <label className="flex items-start gap-2.5 p-3 border border-slate-200 rounded-lg cursor-pointer">
            <input
              type="checkbox"
              disabled={readOnly}
              checked={draft.lockOnWarning}
              onChange={(e) => update('lockOnWarning', e.target.checked)}
              className="mt-0.5 accent-teal-700"
            />
            <span>
              <span className="font-semibold text-slate-900 block">
                Show Store Lock Screen When Warning Starts
              </span>
              <span className="text-[11px] text-slate-500">
                Protects unattended POS registers immediately when the countdown opens (requires Store PIN).
              </span>
            </span>
          </label>
        </div>
      </div>

      {msg && (
        <div
          className={`p-3 rounded-lg border text-xs ${
            msg.type === 'ok'
              ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
              : 'bg-red-50 border-red-200 text-red-700'
          }`}
        >
          {msg.text}
        </div>
      )}

      {!readOnly && (
        <div className="flex flex-wrap items-center justify-between gap-2 pt-3 border-t border-slate-100">
          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              onClick={() => setDraft({ ...DEFAULT_SESSION_POLICY })}
              className="inline-flex items-center gap-1 text-slate-500 hover:text-slate-900 cursor-pointer"
            >
              <RotateCcw className="w-3 h-3" />
              <span>Restore Defaults (45m + Strict Lock)</span>
            </button>
            {currentSession?.userId && (
              <button
                type="button"
                disabled={clearingLock}
                onClick={() => void handleResetLock()}
                className="inline-flex items-center gap-1 text-red-600 hover:text-red-800 disabled:opacity-50 cursor-pointer"
              >
                <Trash2 className="w-3 h-3" />
                <span>{clearingLock ? 'Clearing...' : 'Reset My Session Lock'}</span>
              </button>
            )}
          </div>
          <button
            type="submit"
            disabled={saving}
            className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 disabled:opacity-50 rounded-lg cursor-pointer"
          >
            <Save className="w-3.5 h-3.5" />
            <span>{saving ? 'Saving...' : 'Save Session Policy'}</span>
          </button>
        </div>
      )}
    </form>
  );
}
