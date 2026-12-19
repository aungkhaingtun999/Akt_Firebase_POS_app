import {
  createContext,
  useCallback,
  useContext,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { AlertTriangle, ShieldAlert, X } from 'lucide-react';
import { auth } from '../lib/firebase';
import { logOwnerChange } from '../services/ownerGovernanceService';
import type { LanguageCode } from '../types/erp';

export interface CriticalActionOptions {
  severity: 'warning' | 'critical';
  title: string;
  description: string;
  target: string;
  action: string;
  entity: string;
  storeId?: string;
  beforeAfter?: string;
  confirmLabel?: string;
  requireKeyword?: string;
  minCommentLength?: number;
  commentPlaceholder?: string;
}

export interface CriticalActionResult {
  confirmed: boolean;
  comment: string;
}

type ConfirmFn = (options: CriticalActionOptions) => Promise<CriticalActionResult>;

const CriticalActionContext = createContext<ConfirmFn | null>(null);

export function useCriticalAction(): ConfirmFn {
  const ctx = useContext(CriticalActionContext);
  if (!ctx) {
    throw new Error('useCriticalAction must be used inside CriticalActionProvider');
  }
  return ctx;
}

function isTrivialComment(text: string): boolean {
  const clean = text.trim().toLowerCase();
  if (!clean) return true;
  // Reject repeated single character (e.g. "aaaaa" / "-----")
  if (/^(.)\1+$/.test(clean.replace(/\s+/g, ''))) return true;
  return false;
}

export function CriticalActionProvider({
  children,
  lang = 'en',
}: {
  children: ReactNode;
  lang?: LanguageCode;
}) {
  const [options, setOptions] = useState<CriticalActionOptions | null>(null);
  const [comment, setComment] = useState('');
  const [keyword, setKeyword] = useState('');
  const [acknowledged, setAcknowledged] = useState(false);
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const resolverRef = useRef<((res: CriticalActionResult) => void) | null>(null);

  const confirm = useCallback<ConfirmFn>((opts) => {
    setOptions(opts);
    setComment('');
    setKeyword('');
    setAcknowledged(false);
    setError('');
    setSubmitting(false);
    return new Promise<CriticalActionResult>((resolve) => {
      resolverRef.current = resolve;
    });
  }, []);

  const closeWith = (result: CriticalActionResult) => {
    const resolve = resolverRef.current;
    resolverRef.current = null;
    setOptions(null);
    setSubmitting(false);
    if (resolve) resolve(result);
  };

  const handleConfirm = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!options) return;
    const isCritical = options.severity === 'critical';
    const minLen = options.minCommentLength ?? (isCritical ? 12 : 5);
    const trimmed = comment.trim();

    if (trimmed.length < minLen || isTrivialComment(trimmed)) {
      setError(
        lang === 'my'
          ? `ပြောင်းလဲရသည့် အကြောင်းရင်း comment ကို အနည်းဆုံး စာလုံး ${minLen} လုံးဖြင့် တိကျစွာ ရေးသားပါ။`
          : `Please enter a clear, specific reason comment (at least ${minLen} characters).`,
      );
      return;
    }

    if (options.requireKeyword) {
      if (keyword.trim().toUpperCase() !== options.requireKeyword.toUpperCase()) {
        setError(
          lang === 'my'
            ? `အတည်ပြုရန် "${options.requireKeyword.toUpperCase()}" ကို တိကျစွာ ရိုက်ထည့်ပါ။`
            : `Please type "${options.requireKeyword.toUpperCase()}" exactly to confirm.`,
        );
        return;
      }
    }

    if (isCritical && !acknowledged) {
      setError(
        lang === 'my'
          ? 'ဤပြုပြင်မှုကို သတိရှိရှိ စစ်ဆေးပြီးကြောင်း အမှန်ခြစ်ပေးပါ။'
          : 'Please check the acknowledgment box confirming you reviewed this change.',
      );
      return;
    }

    setSubmitting(true);
    setError('');
    try {
      const uid = auth.currentUser?.uid;
      if (uid) {
        await logOwnerChange({
          ownerUid: uid,
          storeId: options.storeId,
          action: options.action,
          severity: options.severity,
          entity: options.entity,
          target: options.target,
          comment: trimmed,
          beforeAfter: options.beforeAfter,
        });
      }
      closeWith({ confirmed: true, comment: trimmed });
    } catch {
      setError('Could not record governance comment. Please retry.');
      setSubmitting(false);
    }
  };

  const isCritical = options?.severity === 'critical';
  const minLen = options ? options.minCommentLength ?? (isCritical ? 12 : 5) : 5;
  const isMy = lang === 'my';

  return (
    <CriticalActionContext.Provider value={confirm}>
      {children}

      {options && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center bg-slate-900/60 p-4">
          <form
            onSubmit={(e) => void handleConfirm(e)}
            className="w-full max-w-lg bg-white border border-slate-200 rounded-xl shadow-xl overflow-hidden text-xs"
          >
            <div
              className={`px-5 py-4 border-b flex items-start justify-between gap-3 ${
                isCritical
                  ? 'bg-red-50 border-red-200'
                  : 'bg-amber-50 border-amber-200'
              }`}
            >
              <div className="flex items-start gap-2.5">
                {isCritical ? (
                  <ShieldAlert className="w-5 h-5 text-red-700 shrink-0 mt-0.5" />
                ) : (
                  <AlertTriangle className="w-5 h-5 text-amber-700 shrink-0 mt-0.5" />
                )}
                <div>
                  <div
                    className={`text-[10px] font-semibold uppercase tracking-wide ${
                      isCritical ? 'text-red-700' : 'text-amber-800'
                    }`}
                  >
                    {isCritical
                      ? isMy
                        ? 'အလွန်အရေးကြီးသော ပြုပြင်မှု — သတိပေးချက်'
                        : 'Critical Owner Action — Review Carefully'
                      : isMy
                        ? 'သတိရှိရှိ အတည်ပြုပါ'
                        : 'Mindful Change Confirmation'}
                  </div>
                  <h3 className="text-sm font-semibold text-slate-900 mt-0.5">
                    {options.title}
                  </h3>
                </div>
              </div>
              <button
                type="button"
                onClick={() => closeWith({ confirmed: false, comment: '' })}
                className="p-1 text-slate-500 hover:text-slate-900 cursor-pointer"
                aria-label="Cancel action"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 space-y-4">
              <p className="text-xs text-slate-700 leading-relaxed">{options.description}</p>

              <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg space-y-1.5">
                <div className="flex items-center justify-between gap-3">
                  <span className="text-slate-500">{isMy ? 'သက်ရောက်မည့်အရာ:' : 'Target:'}</span>
                  <span className="font-semibold text-slate-900 text-right truncate">
                    {options.target}
                  </span>
                </div>
                {options.beforeAfter && (
                  <div className="pt-1.5 border-t border-slate-200">
                    <div className="text-[10px] text-slate-500 mb-0.5">
                      {isMy ? 'ပြောင်းလဲမှု အကျဉ်းချုပ်:' : 'Change Summary (Before → After):'}
                    </div>
                    <div className="font-mono text-[11px] text-slate-800 break-words">
                      {options.beforeAfter}
                    </div>
                  </div>
                )}
              </div>

              {error && (
                <div className="p-2.5 bg-red-50 border border-red-200 text-red-700 rounded-lg">
                  {error}
                </div>
              )}

              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="font-medium text-slate-800">
                    {isMy
                      ? 'ပြောင်းလဲရသည့် အကြောင်းရင်း Comment (မဖြစ်မနေဖြည့်ရန်) *'
                      : 'Mandatory Reason Comment *'}
                  </label>
                  <span
                    className={`font-mono text-[10px] ${
                      comment.trim().length >= minLen ? 'text-emerald-700' : 'text-slate-400'
                    }`}
                  >
                    {comment.trim().length}/{minLen} min
                  </span>
                </div>
                <textarea
                  rows={3}
                  required
                  value={comment}
                  onChange={(e) => setComment(e.target.value)}
                  placeholder={
                    options.commentPlaceholder ||
                    (isMy
                      ? 'ဥပမာ - ငွေပေးချေမှုနောက်ကျနေသောကြောင့် ဖုန်းဆက်အကြောင်းကြားပြီး ယာယီပိတ်ထားသည်'
                      : 'Explain clearly why this change is required (saved permanently to audit log)...')
                  }
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:border-teal-700 resize-none"
                />
                <div className="text-[10px] text-slate-400 mt-1">
                  {isMy
                    ? 'ဤ comment ကို ပြန်ပြင်၍/ဖျက်၍မရသော Owner Governance Audit Log ထဲတွင် အမြဲတမ်း မှတ်တမ်းတင်ပါမည်။'
                    : 'This reason comment is permanently recorded in the immutable Owner Change Audit Log.'}
                </div>
              </div>

              {options.requireKeyword && (
                <div>
                  <label className="block font-medium text-slate-800 mb-1">
                    {isMy ? (
                      <>
                        အတည်ပြုရန်{' '}
                        <span className="font-mono font-bold text-red-700">
                          {options.requireKeyword.toUpperCase()}
                        </span>{' '}
                        ဟု ရိုက်ထည့်ပါ *
                      </>
                    ) : (
                      <>
                        Type{' '}
                        <span className="font-mono font-bold text-red-700">
                          {options.requireKeyword.toUpperCase()}
                        </span>{' '}
                        to unlock confirmation *
                      </>
                    )}
                  </label>
                  <input
                    required
                    value={keyword}
                    onChange={(e) => setKeyword(e.target.value)}
                    placeholder={options.requireKeyword.toUpperCase()}
                    className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg font-mono uppercase focus:outline-none focus:border-red-600"
                  />
                </div>
              )}

              {isCritical && (
                <label className="flex items-start gap-2.5 p-3 bg-red-50/60 border border-red-100 rounded-lg cursor-pointer">
                  <input
                    type="checkbox"
                    checked={acknowledged}
                    onChange={(e) => setAcknowledged(e.target.checked)}
                    className="mt-0.5 accent-red-700"
                  />
                  <span className="text-[11px] text-slate-800 leading-relaxed">
                    {isMy
                      ? 'ဤပြုပြင်ပြောင်းလဲမှုသည် လုပ်ငန်းဒေတာ/အသုံးပြုခွင့်အပေါ် တိုက်ရိုက်သက်ရောက်မှုရှိကြောင်း နားလည်ပြီး သတိရှိရှိ စစ်ဆေးအတည်ပြုပါသည်။'
                      : 'I understand the business impact of this action and have intentionally reviewed the target before confirming.'}
                  </span>
                </label>
              )}

              <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100">
                <button
                  type="button"
                  onClick={() => closeWith({ confirmed: false, comment: '' })}
                  className="px-4 py-2 text-xs font-medium text-slate-600 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg cursor-pointer"
                >
                  {isMy ? 'ပယ်ဖျက်' : 'Cancel'}
                </button>
                <button
                  type="submit"
                  disabled={submitting}
                  className={`px-4 py-2 text-xs font-medium text-white rounded-lg disabled:opacity-60 cursor-pointer ${
                    isCritical
                      ? 'bg-red-700 hover:bg-red-800'
                      : 'bg-amber-700 hover:bg-amber-800'
                  }`}
                >
                  {submitting
                    ? isMy
                      ? 'မှတ်တမ်းတင်နေ...'
                      : 'Recording...'
                    : options.confirmLabel ||
                      (isMy ? 'Comment ဖြင့် အတည်ပြုမည်' : 'Confirm with Comment')}
                </button>
              </div>
            </div>
          </form>
        </div>
      )}
    </CriticalActionContext.Provider>
  );
}
