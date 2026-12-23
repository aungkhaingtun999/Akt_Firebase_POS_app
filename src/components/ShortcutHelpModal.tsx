import { Keyboard, X } from 'lucide-react';
import { HOTKEY_DEFINITIONS, type HotkeyCategory } from '../lib/hotkeys';
import type { LanguageCode } from '../types/erp';

interface ShortcutHelpModalProps {
  lang: LanguageCode;
  onClose: () => void;
}

const CATEGORY_META: Record<HotkeyCategory, { en: string; my: string }> = {
  pos: { en: 'POS & Checkout Actions', my: 'POS နှင့် ငွေရှင်းခလုတ်များ' },
  receipt: { en: 'Receipt & Printing', my: 'ဘောင်ချာ Print ထုတ်ရန်' },
  navigation: { en: 'Quick Navigation', my: 'စာမျက်နှာ အမြန်ပြောင်းရန်' },
  general: { en: 'General Controls', my: 'အထွေထွေ ခလုတ်များ' },
};

const CATEGORY_ORDER: HotkeyCategory[] = ['pos', 'receipt', 'navigation', 'general'];

function KeyBadge({ combo }: { combo: string }) {
  const parts = combo.split('+');
  return (
    <span className="inline-flex items-center gap-0.5 shrink-0">
      {parts.map((part, idx) => (
        <span key={`${part}-${idx}`} className="inline-flex items-center gap-0.5">
          {idx > 0 && <span className="text-[10px] text-slate-400">+</span>}
          <kbd className="min-w-[24px] px-1.5 py-0.5 text-[11px] font-mono font-semibold text-slate-800 bg-slate-100 border border-slate-300 border-b-2 rounded text-center shadow-2xs">
            {part}
          </kbd>
        </span>
      ))}
    </span>
  );
}

export function ShortcutHelpModal({ lang, onClose }: ShortcutHelpModalProps) {
  return (
    <div
      className="fixed inset-0 z-[85] flex items-center justify-center bg-slate-900/60 p-3 sm:p-4"
      onClick={onClose}
    >
      <div
        className="bg-white border border-slate-200 rounded-2xl w-full max-w-2xl max-h-[88vh] flex flex-col overflow-hidden shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-teal-50 border border-teal-200 text-teal-700 flex items-center justify-center shrink-0">
              <Keyboard className="w-4 h-4" />
            </div>
            <div>
              <h3 className="text-sm font-semibold text-slate-900">
                {lang === 'my' ? 'Keyboard ဖြတ်လမ်းခလုတ်များ' : 'Keyboard Shortcuts'}
              </h3>
              <p className="text-[11px] text-slate-500">
                {lang === 'my'
                  ? 'စာရိုက်ကွက် (Input) အတွင်း ရောက်နေစဉ် ဖြတ်လမ်းခလုတ်များ အလိုအလျောက် ခေတ္တပိတ်ထားပါသည်'
                  : 'Shortcuts pause automatically while typing inside input fields'}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close shortcuts help"
            title="Close (Esc)"
            className="p-1.5 text-slate-500 hover:text-slate-900 rounded-lg cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Shortcut Groups */}
        <div className="p-5 overflow-y-auto grid grid-cols-1 md:grid-cols-2 gap-5">
          {CATEGORY_ORDER.map((category) => {
            const items = HOTKEY_DEFINITIONS.filter((d) => d.category === category);
            return (
              <div key={category} className="space-y-2">
                <h4 className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 border-b border-slate-100 pb-1">
                  {lang === 'my' ? CATEGORY_META[category].my : CATEGORY_META[category].en}
                </h4>
                <div className="space-y-1.5">
                  {items.map((item) => (
                    <div
                      key={item.id}
                      className="flex items-center justify-between gap-3 py-1.5 px-2 rounded-lg hover:bg-slate-50"
                    >
                      <div className="min-w-0">
                        <div className="text-xs font-medium text-slate-900 truncate">
                          {lang === 'my' ? item.labelMm : item.label}
                        </div>
                        <div className="text-[10px] text-slate-500 truncate">
                          {lang === 'my' ? item.descriptionMm : item.description}
                        </div>
                      </div>
                      <div className="flex items-center gap-1 shrink-0">
                        <KeyBadge combo={item.displayKey} />
                        {item.altDisplayKey && (
                          <>
                            <span className="text-[10px] text-slate-400">/</span>
                            <KeyBadge combo={item.altDisplayKey} />
                          </>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            );
          })}
        </div>

        {/* Footer */}
        <div className="px-5 py-3 border-t border-slate-200 bg-slate-50 flex items-center justify-between text-[11px] text-slate-500 shrink-0">
          <span>
            {lang === 'my' ? 'ဖွင့်/ပိတ်ရန် ' : 'Press '}
            <kbd className="px-1.5 py-0.5 text-[10px] font-mono font-semibold bg-white border border-slate-300 rounded">
              ?
            </kbd>
            {lang === 'my' ? ' သို့မဟုတ် ' : ' anytime, or '}
            <kbd className="px-1.5 py-0.5 text-[10px] font-mono font-semibold bg-white border border-slate-300 rounded">
              Esc
            </kbd>
            {lang === 'my' ? ' နှိပ်ပါ' : ' to close'}
          </span>
          <button
            type="button"
            onClick={onClose}
            className="px-3 py-1.5 text-xs font-semibold text-white bg-teal-700 hover:bg-teal-800 rounded-lg cursor-pointer"
          >
            {lang === 'my' ? 'နားလည်ပါပြီ' : 'Got it'}
          </button>
        </div>
      </div>
    </div>
  );
}
