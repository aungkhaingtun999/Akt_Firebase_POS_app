import { useEffect, useState } from 'react';
import {
  Clock,
  Laptop,
  Lock,
  RotateCcw,
  Save,
  ShieldCheck,
  Trash2,
  Users,
} from 'lucide-react';
import { useCriticalAction } from './CriticalActionModal';
import {
  DEFAULT_SESSION_POLICY,
  formatCountdownMmSs,
  formatRelativeAge,
  formatSessionTimestamp,
  getCurrentDeviceInfo,
  resolveSessionPolicy,
} from '../lib/sessionPolicy';
import {
  adminReleaseUserSession,
  savePlatformSessionPolicy,
} from '../services/sessionService';
import type { SessionSecurityPolicy, UserSessionLock } from '../types/erp';

interface SessionSecuritySettingsCardProps {
  policy: SessionSecurityPolicy;
  adminEmail?: string | null;
  activeSessions?: UserSessionLock[];
  currentSession?: UserSessionLock | null;
  idleRemainingSeconds?: number;
  lastHeartbeatAtMs?: number;
  onPolicySaved: (policy: SessionSecurityPolicy) => void;
  onForceReleaseUser?: (
    targetUserUid: string,
    meta?: { storeId?: string; targetUserEmail?: string; adminEmail?: string | null; reason?: string },
  ) => Promise<void>;
}

const IDLE_PRESETS = [15, 30, 45, 60, 120, 0];

export function SessionSecuritySettingsCard({
  policy,
  adminEmail,
  activeSessions = [],
  currentSession,
  idleRemainingSeconds = 0,
  lastHeartbeatAtMs,
  onPolicySaved,
  onForceReleaseUser,
}: SessionSecuritySettingsCardProps) {
  const confirmAction = useCriticalAction();
  const [draft, setDraft] = useState<SessionSecurityPolicy>(() =>
    resolveSessionPolicy(policy),
  );
  const [saving, setSaving] = useState(false);
  const [releasingUid, setReleasingUid] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  useEffect(() => {
    setDraft(resolveSessionPolicy(policy));
  }, [policy]);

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
    setSaving(true);
    setMsg(null);
    const normalized = resolveSessionPolicy(draft);
    try {
      await savePlatformSessionPolicy(normalized, adminEmail);
      setDraft(normalized);
      onPolicySaved(normalized);
      setMsg({
        type: 'ok',
        text: `Global platform session policy saved & pushed to all tenants (single=${normalized.singleSessionEnabled ? 'ON' : 'OFF'}, idle=${normalized.idleTimeoutMinutes > 0 ? `${normalized.idleTimeoutMinutes}m` : 'OFF'}).`,
      });
    } catch (err) {
      setMsg({
        type: 'err',
        text: err instanceof Error ? err.message : 'Failed to save global session security policy.',
      });
    } finally {
      setSaving(false);
    }
  };

  const handleForceRelease = async (session: UserSessionLock) => {
    const label = session.email || session.userId;
    const res = await confirmAction({
      severity: 'critical',
      title: 'Force Release Active Session?',
      description: `Release the active login lock for ${label} (${session.deviceLabel})? They will be able to sign in again from another device immediately.`,
      target: label,
      action: 'FORCE_RELEASE_USER_SESSION',
      entity: 'userSessions',
      storeId: session.storeId,
      confirmLabel: 'Release Session Lock',
      minCommentLength: 5,
      commentPlaceholder: 'Reason (e.g., device crashed / lost power)...',
    });
    if (!res.confirmed) return;

    setReleasingUid(session.userId);
    setMsg(null);
    try {
      const releaseMeta = {
        storeId: session.storeId,
        targetUserEmail: session.email || session.userId,
        adminEmail,
        reason: res.comment,
      };
      if (onForceReleaseUser) {
        await onForceReleaseUser(session.userId, releaseMeta);
      } else {
        await adminReleaseUserSession(session.userId, releaseMeta);
      }
      setMsg({
        type: 'ok',
        text: `Session lock released for ${label}.`,
      });
    } catch (err) {
      setMsg({
        type: 'err',
        text: err instanceof Error ? err.message : 'Could not release user session lock.',
      });
    } finally {
      setReleasingUid(null);
    }
  };

  const formatLeaseStatus = (leaseExpiresAtMs?: number) => {
    if (!leaseExpiresAtMs) return 'Expired';
    const diffMin = Math.round((leaseExpiresAtMs - Date.now()) / 60000);
    if (diffMin <= 0) return 'Expired (auto-release ready)';
    return `${diffMin}m left`;
  };

  return (
    <div className="space-y-5">
      <form
        onSubmit={handleSave}
        className="bg-white border border-slate-200 rounded-xl p-6 space-y-5 text-xs"
      >
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex items-start gap-2.5">
            <ShieldCheck className="w-4 h-4 text-teal-700 shrink-0 mt-0.5" />
            <div>
              <h3 className="text-sm font-semibold text-slate-900">
                Global Session Security & Auto-Logout Policy (App Owner Only)
              </h3>
              <p className="text-xs text-slate-500 mt-0.5">
                Platform-wide rules enforced on every tenant store and user account. Tenants can view these rules read-only and cannot modify, disable, or bypass them.
              </p>
            </div>
          </div>
          <span
            className={`px-2.5 py-1 text-[11px] font-medium rounded-md border inline-flex items-center gap-1 ${
              draft.singleSessionEnabled
                ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                : 'bg-amber-50 text-amber-800 border-amber-200'
            }`}
          >
            <Lock className="w-3 h-3" />
            <span>
              {draft.singleSessionEnabled ? 'Single-Session Enforced' : 'Multi-Device Allowed'}
            </span>
          </span>
        </div>

        {/* Governance Notice */}
        <div className="flex items-start gap-2.5 p-3 bg-teal-50/70 border border-teal-200 rounded-lg text-[11px] text-teal-900">
          <ShieldCheck className="w-4 h-4 text-teal-700 shrink-0 mt-0.5" />
          <div>
            <span className="font-semibold">Global Platform Rule — Applies to ALL Tenant Stores & Users.</span>{' '}
            Stored exclusively in <code className="font-mono text-[10px] bg-white/80 px-1 py-0.5 rounded border border-teal-200">/platformSettings/sessionPolicy</code> and protected by Firestore rules. Changes propagate live to all connected terminals and are permanently recorded in owner governance logs.
          </div>
        </div>

        {/* Live Admin Session Bar */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
          <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg">
            <div className="text-[10px] text-slate-500 flex items-center gap-1">
              <Laptop className="w-3 h-3" />
              <span>Your Device</span>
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
              <span>Your Idle Countdown</span>
            </div>
            <div className="font-mono font-semibold text-teal-700 mt-0.5 tabular-nums">
              {draft.idleTimeoutMinutes > 0 && idleRemainingSeconds > 0
                ? formatCountdownMmSs(idleRemainingSeconds)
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
            <label className="flex items-start gap-2.5 p-3 border border-slate-200 rounded-lg cursor-pointer hover:bg-slate-50/50">
              <input
                type="checkbox"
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
            <label className="flex items-start gap-2.5 p-3 border border-slate-200 rounded-lg cursor-pointer hover:bg-slate-50/50">
              <input
                type="checkbox"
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
            <label className="flex items-start gap-2.5 p-3 border border-slate-200 rounded-lg cursor-pointer hover:bg-slate-50/50">
              <input
                type="checkbox"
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
            <label className="flex items-start gap-2.5 p-3 border border-slate-200 rounded-lg cursor-pointer hover:bg-slate-50/50">
              <input
                type="checkbox"
                checked={draft.showActiveDeviceDetails}
                onChange={(e) => update('showActiveDeviceDetails', e.target.checked)}
                className="mt-0.5 accent-teal-700"
              />
              <span>
                <span className="font-semibold text-slate-900 block">
                  Show Active Device Details on Warning
                </span>
                <span className="text-[11px] text-slate-500">
                  Displays browser/OS, sign-in time, and last activity on the blocked-login warning screen.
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
                onClick={() => update('idleTimeoutMinutes', min)}
                className={`px-3 py-1.5 text-[11px] font-medium rounded-md border transition-colors cursor-pointer ${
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
                value={draft.idleTimeoutMinutes}
                onChange={(e) =>
                  update('idleTimeoutMinutes', Math.max(0, Math.min(480, Number(e.target.value) || 0)))
                }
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
                disabled={draft.idleTimeoutMinutes === 0}
                value={draft.warningBeforeLogoutMinutes}
                onChange={(e) =>
                  update(
                    'warningBeforeLogoutMinutes',
                    Math.max(1, Math.min(10, Number(e.target.value) || 2)),
                  )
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
                value={draft.staleReleaseMinutes}
                onChange={(e) =>
                  update(
                    'staleReleaseMinutes',
                    Math.max(10, Math.min(480, Number(e.target.value) || 45)),
                  )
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
                value={draft.heartbeatIntervalMinutes}
                onChange={(e) =>
                  update(
                    'heartbeatIntervalMinutes',
                    Math.max(1, Math.min(15, Number(e.target.value) || 5)),
                  )
                }
                className="w-full px-3 py-2 font-mono bg-slate-50 border border-slate-200 rounded-lg"
              />
              <span className="text-[10px] text-slate-400">Higher saves cloud write quota</span>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-3 pt-1">
            <label className="flex items-start gap-2.5 p-3 border border-slate-200 rounded-lg cursor-pointer hover:bg-slate-50/50">
              <input
                type="checkbox"
                checked={draft.enforceForOwners}
                onChange={(e) => update('enforceForOwners', e.target.checked)}
                className="mt-0.5 accent-teal-700"
              />
              <span>
                <span className="font-semibold text-slate-900 block">
                  Enforce Auto-Logout for Store Owners & Admins
                </span>
                <span className="text-[11px] text-slate-500">
                  Enabled by default (ON) for zero-trust security across all privileged tenant accounts.
                </span>
              </span>
            </label>
            <label className="flex items-start gap-2.5 p-3 border border-slate-200 rounded-lg cursor-pointer hover:bg-slate-50/50">
              <input
                type="checkbox"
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

        <div className="flex flex-wrap items-center justify-between gap-2 pt-3 border-t border-slate-100">
          <button
            type="button"
            onClick={() => {
              setDraft({ ...DEFAULT_SESSION_POLICY });
              setMsg(null);
            }}
            className="inline-flex items-center gap-1 text-slate-500 hover:text-slate-900 cursor-pointer"
          >
            <RotateCcw className="w-3 h-3" />
            <span>Restore Defaults (45m + Strict Lock)</span>
          </button>
          <button
            type="submit"
            disabled={saving}
            className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 disabled:opacity-50 rounded-lg cursor-pointer"
          >
            <Save className="w-3.5 h-3.5" />
            <span>{saving ? 'Saving...' : 'Save Global Session Policy'}</span>
          </button>
        </div>
      </form>

      {/* Live Active User Sessions Monitor (App Owner Exclusive) */}
      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden text-xs">
        <div className="px-6 py-4 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-start gap-2.5">
            <Users className="w-4 h-4 text-teal-700 shrink-0 mt-0.5" />
            <div>
              <h4 className="text-sm font-semibold text-slate-900">
                Live Active User Sessions ({activeSessions.length})
              </h4>
              <p className="text-xs text-slate-500 mt-0.5">
                Every user currently holding a login lock across all tenant stores. Use Force Release only if a user device crashed or lost power before logging out.
              </p>
            </div>
          </div>
          <span className="px-2.5 py-1 text-[11px] font-mono bg-slate-100 text-slate-700 rounded-md border border-slate-200">
            App Owner Monitor
          </span>
        </div>

        {activeSessions.length === 0 ? (
          <div className="px-6 py-10 text-center text-slate-400">
            No active user session locks reported right now.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="bg-slate-50 border-b border-slate-200 text-[11px] text-slate-500 uppercase tracking-wide">
                  <th className="py-2.5 px-4 font-semibold">User</th>
                  <th className="py-2.5 px-4 font-semibold">Store</th>
                  <th className="py-2.5 px-4 font-semibold">Device</th>
                  <th className="py-2.5 px-4 font-semibold">Signed In</th>
                  <th className="py-2.5 px-4 font-semibold">Last Activity</th>
                  <th className="py-2.5 px-4 font-semibold">Auto-Release</th>
                  <th className="py-2.5 px-4 font-semibold text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {activeSessions.map((s) => {
                  const isMe = currentSession?.userId === s.userId && currentSession?.sessionId === s.sessionId;
                  const isExpired = !s.leaseExpiresAtMs || s.leaseExpiresAtMs <= Date.now();
                  return (
                    <tr key={s.userId} className="hover:bg-slate-50/60">
                      <td className="py-3 px-4">
                        <div className="font-medium text-slate-900 flex items-center gap-1.5">
                          <span className="truncate max-w-[200px]">{s.email || s.userId}</span>
                          {isMe && (
                            <span className="px-1.5 py-0.5 text-[10px] font-medium bg-teal-50 text-teal-700 border border-teal-200 rounded">
                              You
                            </span>
                          )}
                        </div>
                        <div className="font-mono text-[10px] text-slate-400 truncate max-w-[200px]">
                          {s.userId}
                        </div>
                      </td>
                      <td className="py-3 px-4 font-mono text-[11px] text-slate-600">
                        <span className="truncate block max-w-[140px]">{s.storeId || '—'}</span>
                      </td>
                      <td className="py-3 px-4 text-slate-700">
                        <div className="truncate max-w-[180px]">{s.deviceLabel || 'Unknown device'}</div>
                      </td>
                      <td className="py-3 px-4 font-mono text-[11px] text-slate-600 whitespace-nowrap">
                        {formatSessionTimestamp(s.loginAtMs)}
                      </td>
                      <td className="py-3 px-4 font-mono text-[11px] text-slate-600 whitespace-nowrap">
                        {formatRelativeAge(s.lastActivityAtMs)}
                      </td>
                      <td className="py-3 px-4 whitespace-nowrap">
                        <span
                          className={`font-mono text-[11px] ${
                            isExpired ? 'text-amber-700 font-medium' : 'text-slate-600'
                          }`}
                        >
                          {formatLeaseStatus(s.leaseExpiresAtMs)}
                        </span>
                      </td>
                      <td className="py-3 px-4 text-right whitespace-nowrap">
                        <button
                          type="button"
                          disabled={releasingUid === s.userId}
                          onClick={() => void handleForceRelease(s)}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 text-[11px] font-medium text-red-700 bg-red-50 hover:bg-red-100 border border-red-200 rounded-md disabled:opacity-50 cursor-pointer"
                        >
                          <Trash2 className="w-3 h-3" />
                          <span>{releasingUid === s.userId ? 'Releasing...' : 'Force Release'}</span>
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
