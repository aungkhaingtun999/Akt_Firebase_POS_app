import { useState } from 'react';
import {
  AlertTriangle,
  Clock,
  Laptop,
  LogOut,
  RefreshCw,
  ShieldAlert,
  Smartphone,
  Tablet,
} from 'lucide-react';
import { formatRelativeAge, formatSessionTimestamp } from '../lib/sessionPolicy';
import type { LanguageCode, SessionSecurityPolicy, UserSessionLock } from '../types/erp';

interface SessionBlockedScreenProps {
  mode: 'concurrent_device' | 'duplicate_tab';
  activeSession?: UserSessionLock | null;
  policy: SessionSecurityPolicy;
  userEmail: string;
  lang: LanguageCode;
  onRetry: () => Promise<void>;
  onForceTakeover?: () => Promise<void>;
  onSignOut: () => Promise<void>;
}

export function SessionBlockedScreen({
  mode,
  activeSession,
  policy,
  userEmail,
  lang,
  onRetry,
  onForceTakeover,
  onSignOut,
}: SessionBlockedScreenProps) {
  const [busy, setBusy] = useState<'retry' | 'force' | 'logout' | null>(null);
  const [confirmForce, setConfirmForce] = useState(false);

  const isMy = lang === 'my';
  const DeviceIcon =
    activeSession?.deviceType === 'mobile'
      ? Smartphone
      : activeSession?.deviceType === 'tablet'
        ? Tablet
        : Laptop;

  const autoReleaseAt = activeSession?.leaseExpiresAtMs;
  const minsUntilRelease = autoReleaseAt
    ? Math.max(1, Math.ceil((autoReleaseAt - Date.now()) / 60_000))
    : policy.staleReleaseMinutes;

  return (
    <div className="min-h-screen bg-[#F7F8FA] flex items-center justify-center p-4">
      <div className="w-full max-w-lg bg-white border border-slate-200 rounded-2xl overflow-hidden shadow-sm">
        <div className="px-6 py-5 bg-amber-50 border-b border-amber-200 flex items-start gap-3">
          <div className="w-10 h-10 rounded-xl bg-amber-100 text-amber-800 flex items-center justify-center shrink-0">
            <ShieldAlert className="w-5 h-5" />
          </div>
          <div className="space-y-1">
            <h2 className="text-base font-semibold text-slate-900">
              {mode === 'duplicate_tab'
                ? isMy
                  ? 'ဤ Browser တွင် အခြား Tab ဖွင့်ထားပြီးဖြစ်ပါသည်'
                  : 'Workspace Already Open in Another Tab'
                : isMy
                  ? 'ဤအကောင့်သည် အခြားနေရာတွင် Login ဝင်ထားပြီးဖြစ်ပါသည်'
                  : 'Account Already Signed In Elsewhere'}
            </h2>
            <p className="text-xs text-amber-900/90 leading-relaxed">
              {mode === 'duplicate_tab'
                ? isMy
                  ? 'Strict Single-Tab Mode ဖွင့်ထားသဖြင့် တစ်ချိန်တည်းတွင် Tab တစ်ခုသာ အသုံးပြုနိုင်ပါသည်။ ဖွင့်ထားသော Tab ကို ပိတ်ပြီး သို့မဟုတ် Logout ထွက်ပြီးမှ ပြန်ဝင်ပါ။'
                  : 'Strict Single-Tab Mode is enabled. Please close or sign out of the existing open tab before continuing here.'
                : isMy
                  ? 'Logout မထွက်သေးဘဲ အခြားစက်/Browser မှ Login ထပ်ဝင်ခြင်းကို လုံခြုံရေးအရ ပိတ်ထားပါသည်။ အရင်ဝင်ထားသောစက်တွင် Logout အရင်ထွက်ပြီးမှ ပြန်ဝင်ပါ။'
                  : 'Concurrent login is blocked for security. Please log out from the active device first before signing in here.'}
            </p>
          </div>
        </div>

        <div className="p-6 space-y-4 text-xs">
          <div className="px-3.5 py-2.5 bg-slate-50 border border-slate-200 rounded-lg flex items-center justify-between gap-2">
            <span className="text-slate-500">{isMy ? 'အကောင့်' : 'Account'}</span>
            <span className="font-mono font-medium text-slate-900 truncate">{userEmail}</span>
          </div>

          {mode === 'concurrent_device' && policy.showActiveDeviceDetails && activeSession && (
            <div className="border border-slate-200 rounded-xl p-4 space-y-3 bg-slate-50/50">
              <div className="flex items-center gap-2.5">
                <div className="w-8 h-8 rounded-lg bg-white border border-slate-200 flex items-center justify-center text-slate-700 shrink-0">
                  <DeviceIcon className="w-4 h-4" />
                </div>
                <div className="min-w-0">
                  <div className="font-semibold text-slate-900 truncate">
                    {activeSession.deviceLabel || 'Active Device'}
                  </div>
                  <div className="text-[11px] text-slate-500 font-mono">
                    Session ID: {activeSession.sessionId.slice(0, 12)}…
                  </div>
                </div>
                <span className="ml-auto px-2 py-0.5 text-[10px] font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200 rounded shrink-0">
                  ACTIVE
                </span>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-2 border-t border-slate-200 text-[11px]">
                <div>
                  <div className="text-slate-400">{isMy ? 'Login ဝင်ချိန်' : 'Signed In At'}</div>
                  <div className="font-mono text-slate-800 mt-0.5">
                    {formatSessionTimestamp(activeSession.loginAtMs)}
                  </div>
                </div>
                <div>
                  <div className="text-slate-400">{isMy ? 'နောက်ဆုံးလှုပ်ရှားမှု' : 'Last Activity'}</div>
                  <div className="font-mono text-slate-800 mt-0.5">
                    {formatRelativeAge(activeSession.lastActivityAtMs)} (
                    {formatSessionTimestamp(activeSession.lastActivityAtMs)})
                  </div>
                </div>
              </div>
            </div>
          )}

          <div className="flex items-start gap-2 p-3 bg-slate-50 border border-slate-200 rounded-lg text-[11px] text-slate-600 leading-relaxed">
            <Clock className="w-4 h-4 text-slate-500 shrink-0 mt-0.5" />
            <span>
              {mode === 'duplicate_tab'
                ? isMy
                  ? 'အခြား Tab ကို ပိတ်ပြီးပါက အောက်ပါ "ပြန်စစ်မည်" ခလုတ်ကို နှိပ်ပါ။'
                  : 'Once the other tab is closed, click Recheck Session below.'
                : isMy
                  ? `အရင်စက်တွင် Browser ပိတ်မိခြင်း သို့မဟုတ် အသုံးမပြုဘဲ ထားခဲ့ပါက ${minsUntilRelease} မိနစ်ခန့်အကြာတွင် အလိုအလျောက် session ပြေလျော့သွားပါမည်။`
                  : `If the previous device lost connection or was left idle, the session lock will automatically expire in ~${minsUntilRelease} min.`}
            </span>
          </div>

          {mode === 'concurrent_device' && policy.allowForceTakeover && onForceTakeover && (
            <div className="p-3 bg-red-50 border border-red-200 rounded-lg space-y-2.5">
              {!confirmForce ? (
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 text-[11px] text-red-800">
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                    <span>
                      {isMy
                        ? 'အခြားစက်ကို အတင်း Logout ထုတ်၍ ဤစက်မှ ဝင်နိုင်သည်'
                        : 'Force sign-out is enabled by store policy.'}
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => setConfirmForce(true)}
                    className="px-2.5 py-1 text-[11px] font-medium text-red-700 bg-white border border-red-300 hover:bg-red-100 rounded-md cursor-pointer"
                  >
                    {isMy ? 'အခြားစက်ကို Logout ထုတ်မည်' : 'Force Takeover'}
                  </button>
                </div>
              ) : (
                <div className="space-y-2">
                  <p className="text-[11px] text-red-800 leading-relaxed">
                    {isMy
                      ? 'သတိပေးချက်: ယခုအတည်ပြုပါက အရင်စက်ရှိ user အား ချက်ချင်း Logout ထုတ်ပစ်ပါမည်။ ဆက်လက်လုပ်ဆောင်မည်လား?'
                      : 'Warning: This will immediately disconnect and sign out the other active device. Continue?'}
                  </p>
                  <div className="flex items-center gap-2 justify-end">
                    <button
                      type="button"
                      onClick={() => setConfirmForce(false)}
                      className="px-2.5 py-1 text-[11px] font-medium text-slate-600 bg-white border border-slate-200 rounded-md cursor-pointer"
                    >
                      {isMy ? 'မလုပ်တော့ပါ' : 'Cancel'}
                    </button>
                    <button
                      type="button"
                      disabled={busy !== null}
                      onClick={async () => {
                        setBusy('force');
                        try {
                          await onForceTakeover();
                        } finally {
                          setBusy(null);
                        }
                      }}
                      className="px-3 py-1 text-[11px] font-medium text-white bg-red-600 hover:bg-red-700 disabled:opacity-50 rounded-md cursor-pointer"
                    >
                      {busy === 'force'
                        ? isMy
                          ? 'လုပ်ဆောင်နေ...'
                          : 'Taking over...'
                        : isMy
                          ? 'အတည်ပြုပြီး ဝင်မည်'
                          : 'Confirm Takeover'}
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2.5 pt-2">
            <button
              type="button"
              disabled={busy !== null}
              onClick={async () => {
                setBusy('retry');
                try {
                  await onRetry();
                } finally {
                  setBusy(null);
                }
              }}
              className="flex-1 inline-flex items-center justify-center gap-2 px-4 py-2.5 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 disabled:opacity-50 rounded-lg cursor-pointer"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${busy === 'retry' ? 'animate-spin' : ''}`} />
              <span>
                {busy === 'retry'
                  ? isMy
                    ? 'စစ်ဆေးနေ...'
                    : 'Checking...'
                  : isMy
                    ? 'Session ပြန်စစ်မည်'
                    : 'Recheck Session'}
              </span>
            </button>
            <button
              type="button"
              disabled={busy !== null}
              onClick={async () => {
                setBusy('logout');
                try {
                  await onSignOut();
                } finally {
                  setBusy(null);
                }
              }}
              className="inline-flex items-center justify-center gap-2 px-4 py-2.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 disabled:opacity-50 rounded-lg cursor-pointer"
            >
              <LogOut className="w-3.5 h-3.5" />
              <span>{isMy ? 'Sign Out' : 'Sign Out'}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
