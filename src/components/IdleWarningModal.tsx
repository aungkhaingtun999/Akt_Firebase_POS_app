import { Clock, LogOut, ShieldCheck } from 'lucide-react';
import { formatCountdownMmSs } from '../lib/sessionPolicy';
import type { LanguageCode } from '../types/erp';

interface IdleWarningModalProps {
  remainingSeconds: number;
  idleTimeoutMinutes: number;
  lang: LanguageCode;
  onStaySignedIn: () => void;
  onLogOutNow: () => void;
}

export function IdleWarningModal({
  remainingSeconds,
  idleTimeoutMinutes,
  lang,
  onStaySignedIn,
  onLogOutNow,
}: IdleWarningModalProps) {
  const isMy = lang === 'my';
  return (
    <div className="fixed inset-0 z-[80] flex items-center justify-center bg-slate-900/65 p-4">
      <div className="w-full max-w-md bg-white border border-slate-200 rounded-2xl overflow-hidden shadow-xl">
        <div className="px-6 py-5 bg-amber-50 border-b border-amber-200 flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-amber-100 text-amber-800 flex items-center justify-center shrink-0">
            <Clock className="w-5 h-5" />
          </div>
          <div>
            <h3 className="text-sm font-semibold text-slate-900">
              {isMy ? 'Auto-Logout သတိပေးချက်' : 'Inactivity Auto-Logout Warning'}
            </h3>
            <p className="text-[11px] text-amber-900">
              {isMy
                ? `${idleTimeoutMinutes} မိနစ်အတွင်း လုပ်ဆောင်ချက်မရှိပါ`
                : `No activity detected for nearly ${idleTimeoutMinutes} minutes`}
            </p>
          </div>
        </div>

        <div className="p-6 space-y-5 text-center">
          <div className="space-y-1">
            <div className="text-[11px] uppercase tracking-wider text-slate-400 font-semibold">
              {isMy ? 'အလိုအလျောက် ထွက်မည့်အချိန်' : 'Signing Out In'}
            </div>
            <div className="text-4xl font-mono font-bold text-red-600 tabular-nums">
              {formatCountdownMmSs(remainingSeconds)}
            </div>
          </div>

          <p className="text-xs text-slate-600 leading-relaxed">
            {isMy
              ? 'လုံခြုံရေးအရ အသုံးမပြုဘဲထားပါက အလိုအလျောက် Logout ထွက်သွားပါမည်။ ဆက်လက်အသုံးပြုလိုပါက "ဆက်သုံးမည်" ကို နှိပ်ပါ။'
              : 'For store security, your session will automatically sign out and release your device lock when the countdown ends.'}
          </p>

          <div className="flex items-center gap-2.5">
            <button
              type="button"
              onClick={onLogOutNow}
              className="flex-1 inline-flex items-center justify-center gap-1.5 px-4 py-2.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg cursor-pointer"
            >
              <LogOut className="w-3.5 h-3.5" />
              <span>{isMy ? 'အခု Logout ထွက်မည်' : 'Log Out Now'}</span>
            </button>
            <button
              type="button"
              onClick={onStaySignedIn}
              className="flex-1 inline-flex items-center justify-center gap-1.5 px-4 py-2.5 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-lg cursor-pointer"
            >
              <ShieldCheck className="w-3.5 h-3.5" />
              <span>{isMy ? 'ဆက်သုံးမည်' : 'Stay Signed In'}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
