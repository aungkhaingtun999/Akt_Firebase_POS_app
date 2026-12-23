import { useEffect, useRef } from 'react';
import type { AppRoute } from '../types/erp';

export type HotkeyCategory = 'pos' | 'receipt' | 'navigation' | 'general';

export type HotkeyId =
  | 'pos.search'
  | 'pos.qtyFocus'
  | 'pos.paymentFocus'
  | 'pos.cashFocus'
  | 'pos.checkout'
  | 'pos.newSale'
  | 'pos.holdOrder'
  | 'pos.resumeOrder'
  | 'pos.void'
  | 'receipt.print'
  | 'general.help'
  | 'general.escape'
  | 'nav.dashboard'
  | 'nav.pos'
  | 'nav.sales'
  | 'nav.products'
  | 'nav.inventory'
  | 'nav.purchases'
  | 'nav.shifts'
  | 'nav.customers'
  | 'nav.suppliers'
  | 'nav.reports'
  | 'nav.approvals'
  | 'nav.settings';

export interface HotkeyBinding {
  key: string; // e.g. 'f8', '/', 'q', '1', 'r', 'escape'
  code?: string; // optional physical e.code fallback
  alt?: boolean;
  shift?: boolean;
  ctrl?: boolean;
  meta?: boolean;
}

export interface HotkeyDefinition {
  id: HotkeyId;
  category: HotkeyCategory;
  label: string;
  labelMm: string;
  description: string;
  descriptionMm: string;
  displayKey: string; // primary badge text shown in tooltips & Help Modal
  altDisplayKey?: string; // optional secondary alias shown in Help Modal
  bindings: HotkeyBinding[];
  allowWhenModalOpen?: boolean;
  allowInInput?: boolean;
  route?: AppRoute;
}

export const HOTKEY_DEFINITIONS: HotkeyDefinition[] = [
  // POS Checkout & Fast Actions
  {
    id: 'pos.search',
    category: 'pos',
    label: 'Product Search',
    labelMm: 'ပစ္စည်းရှာရန်',
    description: 'Focus product search / barcode input',
    descriptionMm: 'ပစ္စည်းအမည်၊ SKU သို့မဟုတ် Barcode ရှာကွက်သို့ ရွှေ့မည်',
    displayKey: 'F3',
    altDisplayKey: '/',
    bindings: [{ key: 'f3' }, { key: '/' }],
  },
  {
    id: 'pos.qtyFocus',
    category: 'pos',
    label: 'Quantity Focus',
    labelMm: 'အရေအတွက် ပြင်ရန်',
    description: 'Focus quantity input of the last cart item',
    descriptionMm: 'Cart ထဲမှ နောက်ဆုံးပစ္စည်း အရေအတွက်ကွက်သို့ ရွှေ့မည်',
    displayKey: 'F4',
    altDisplayKey: 'Q',
    bindings: [{ key: 'f4' }, { key: 'q' }],
  },
  {
    id: 'pos.paymentFocus',
    category: 'pos',
    label: 'Payment Method',
    labelMm: 'ငွေပေးချေမှုနည်းလမ်း',
    description: 'Focus payment method selector',
    descriptionMm: 'ငွေပေးချေမှုနည်းလမ်း ရွေးချယ်ကွက်သို့ ရွှေ့မည်',
    displayKey: 'F7',
    altDisplayKey: 'P',
    bindings: [{ key: 'f7' }, { key: 'p' }],
  },
  {
    id: 'pos.cashFocus',
    category: 'pos',
    label: 'Cash Received',
    labelMm: 'လက်ခံငွေထည့်ရန်',
    description: 'Switch to Cash & focus received amount',
    descriptionMm: 'ငွေသားရွေးပြီး လက်ခံငွေထည့်ကွက်သို့ ရွှေ့မည်',
    displayKey: 'C',
    bindings: [{ key: 'c' }],
  },
  {
    id: 'pos.checkout',
    category: 'pos',
    label: 'Fast Checkout',
    labelMm: 'အမြန်ငွေရှင်းမည်',
    description: 'Complete sale immediately',
    descriptionMm: 'လက်ရှိအော်ဒါကို ချက်ချင်းငွေရှင်းအတည်ပြုမည်',
    displayKey: 'F8',
    bindings: [{ key: 'f8' }],
  },
  {
    id: 'pos.holdOrder',
    category: 'pos',
    label: 'Hold Order',
    labelMm: 'အော်ဒါခေတ္တသိမ်းမည်',
    description: 'Park the current cart for later',
    descriptionMm: 'လက်ရှိ Cart ကို ခေတ္တသိမ်းထားမည်',
    displayKey: 'F6',
    bindings: [{ key: 'f6' }],
  },
  {
    id: 'pos.resumeOrder',
    category: 'pos',
    label: 'Resume Held Order',
    labelMm: 'သိမ်းထားသောအော်ဒါပြန်ခေါ်မည်',
    description: 'Restore the most recent held order',
    descriptionMm: 'နောက်ဆုံးသိမ်းထားသော အော်ဒါကို ပြန်ခေါ်မည်',
    displayKey: 'Shift+F6',
    altDisplayKey: 'R',
    bindings: [{ key: 'f6', shift: true }, { key: 'r' }],
  },
  {
    id: 'pos.newSale',
    category: 'pos',
    label: 'New Sale / Clear',
    labelMm: 'အရောင်းအသစ် / Cart ရှင်းမည်',
    description: 'Clear current cart and start a new sale',
    descriptionMm: 'Cart ရှင်းပြီး အရောင်းအသစ်ပြန်စမည်',
    displayKey: 'F2',
    bindings: [{ key: 'f2' }],
  },
  {
    id: 'pos.void',
    category: 'pos',
    label: 'Void Order / Invoices',
    labelMm: 'အော်ဒါပယ်ဖျက် / ဘောင်ချာဖျက်',
    description: 'Void current cart or jump to Sales Invoices to void a receipt',
    descriptionMm: 'လက်ရှိအော်ဒါကို ဖျက်ရန် (သို့) ဘောင်ချာပယ်ဖျက်ရန် Sales သို့သွားမည်',
    displayKey: 'F9',
    bindings: [{ key: 'f9' }],
  },

  // Receipt
  {
    id: 'receipt.print',
    category: 'receipt',
    label: 'Print Receipt',
    labelMm: 'ဘောင်ချာ Print ထုတ်မည်',
    description: 'Print open receipt (or open latest sale receipt & print)',
    descriptionMm: 'ဖွင့်ထားသော ဘောင်ချာ (သို့) နောက်ဆုံးဘောင်ချာကို Print ထုတ်မည်',
    displayKey: 'F10',
    bindings: [{ key: 'f10' }],
    allowWhenModalOpen: true,
  },

  // Global Help & Dismiss
  {
    id: 'general.help',
    category: 'general',
    label: 'Shortcut Help',
    labelMm: 'ဖြတ်လမ်းခလုတ်အကူအညီ',
    description: 'Show or hide this keyboard shortcuts modal',
    descriptionMm: 'Keyboard shortcut အကူအညီစာရင်းကို ဖွင့်/ပိတ်မည်',
    displayKey: '?',
    bindings: [{ key: '?', shift: true }, { key: '?' }],
    allowWhenModalOpen: true,
  },
  {
    id: 'general.escape',
    category: 'general',
    label: 'Close / Cancel',
    labelMm: 'ပိတ်မည် / ပယ်ဖျက်',
    description: 'Close open modal or blur active input field',
    descriptionMm: 'ဖွင့်ထားသော modal ပိတ်မည် သို့မဟုတ် input မှထွက်မည်',
    displayKey: 'Esc',
    bindings: [{ key: 'escape' }],
    allowWhenModalOpen: true,
    allowInInput: true,
  },

  // Navigation (Alt + Key so it never collides with typing or browser tabs)
  {
    id: 'nav.dashboard',
    category: 'navigation',
    label: 'Overview',
    labelMm: 'ပင်မစာမျက်နှာ',
    description: 'Go to Dashboard',
    descriptionMm: 'Dashboard သို့ သွားမည်',
    displayKey: 'Alt+1',
    bindings: [{ key: '1', alt: true }],
    route: 'dashboard',
  },
  {
    id: 'nav.pos',
    category: 'navigation',
    label: 'POS Terminal',
    labelMm: 'အရောင်းကောင်တာ (POS)',
    description: 'Go to POS checkout screen',
    descriptionMm: 'POS ငွေရှင်းကောင်တာသို့ သွားမည်',
    displayKey: 'Alt+2',
    bindings: [{ key: '2', alt: true }],
    route: 'pos',
  },
  {
    id: 'nav.sales',
    category: 'navigation',
    label: 'Sales Invoices',
    labelMm: 'အရောင်းဘောင်ချာများ',
    description: 'Go to Sales & Void Receipts',
    descriptionMm: 'အရောင်းဘောင်ချာနှင့် Void စာရင်းသို့ သွားမည်',
    displayKey: 'Alt+3',
    bindings: [{ key: '3', alt: true }],
    route: 'sales',
  },
  {
    id: 'nav.products',
    category: 'navigation',
    label: 'Products',
    labelMm: 'ကုန်ပစ္စည်းများ',
    description: 'Go to Products catalog',
    descriptionMm: 'ကုန်ပစ္စည်းစာရင်းသို့ သွားမည်',
    displayKey: 'Alt+4',
    bindings: [{ key: '4', alt: true }],
    route: 'products',
  },
  {
    id: 'nav.inventory',
    category: 'navigation',
    label: 'Inventory & FEFO',
    labelMm: 'ကုန်လက်ကျန် & FEFO',
    description: 'Go to Inventory & expiry lots',
    descriptionMm: 'ကုန်လက်ကျန်နှင့် သက်တမ်းကုန်စာရင်းသို့ သွားမည်',
    displayKey: 'Alt+5',
    bindings: [{ key: '5', alt: true }],
    route: 'inventory',
  },
  {
    id: 'nav.purchases',
    category: 'navigation',
    label: 'Purchases & GRN',
    labelMm: 'အဝယ်နှင့် GRN',
    description: 'Go to Purchase Orders & GRN',
    descriptionMm: 'အဝယ်အော်ဒါနှင့် GRN စာရင်းသို့ သွားမည်',
    displayKey: 'Alt+6',
    bindings: [{ key: '6', alt: true }],
    route: 'purchases',
  },
  {
    id: 'nav.shifts',
    category: 'navigation',
    label: 'Cash Shifts',
    labelMm: 'ငွေသေတ္တာအဆိုင်း',
    description: 'Go to Cash Drawer Shifts',
    descriptionMm: 'ငွေသေတ္တာအဆိုင်းစာရင်းသို့ သွားမည်',
    displayKey: 'Alt+7',
    bindings: [{ key: '7', alt: true }],
    route: 'shifts',
  },
  {
    id: 'nav.customers',
    category: 'navigation',
    label: 'Customers',
    labelMm: 'ဖောက်သည်များ',
    description: 'Go to Customers directory',
    descriptionMm: 'ဖောက်သည်စာရင်းသို့ သွားမည်',
    displayKey: 'Alt+8',
    bindings: [{ key: '8', alt: true }],
    route: 'customers',
  },
  {
    id: 'nav.suppliers',
    category: 'navigation',
    label: 'Suppliers',
    labelMm: 'ပေးသွင်းသူများ',
    description: 'Go to Suppliers & AP',
    descriptionMm: 'ပေးသွင်းသူနှင့် AP စာရင်းသို့ သွားမည်',
    displayKey: 'Alt+9',
    bindings: [{ key: '9', alt: true }],
    route: 'suppliers',
  },
  {
    id: 'nav.reports',
    category: 'navigation',
    label: 'Reports',
    labelMm: 'အစီရင်ခံစာများ',
    description: 'Go to Reports & Analytics',
    descriptionMm: 'အစီရင်ခံစာများသို့ သွားမည်',
    displayKey: 'Alt+R',
    bindings: [{ key: 'r', alt: true }],
    route: 'reports',
  },
  {
    id: 'nav.approvals',
    category: 'navigation',
    label: 'Approvals',
    labelMm: 'အတည်ပြုချက်များ',
    description: 'Go to Maker-Checker Approvals',
    descriptionMm: 'Maker-Checker အတည်ပြုစာရင်းသို့ သွားမည်',
    displayKey: 'Alt+A',
    bindings: [{ key: 'a', alt: true }],
    route: 'approvals',
  },
  {
    id: 'nav.settings',
    category: 'navigation',
    label: 'Settings',
    labelMm: 'ဆက်တင်များ',
    description: 'Go to Store Settings',
    descriptionMm: 'ဆိုင်ဆက်တင်များသို့ သွားမည်',
    displayKey: 'Alt+S',
    bindings: [{ key: 's', alt: true }],
    route: 'settings',
  },
];

export const HOTKEY_BY_ID: Record<HotkeyId, HotkeyDefinition> = HOTKEY_DEFINITIONS.reduce(
  (acc, item) => {
    acc[item.id] = item;
    return acc;
  },
  {} as Record<HotkeyId, HotkeyDefinition>,
);

export const NAV_HOTKEY_BY_ROUTE: Partial<Record<AppRoute, HotkeyDefinition>> =
  HOTKEY_DEFINITIONS.reduce(
    (acc, item) => {
      if (item.route) acc[item.route] = item;
      return acc;
    },
    {} as Partial<Record<AppRoute, HotkeyDefinition>>,
  );

export function getShortcutHint(id: HotkeyId): string {
  return HOTKEY_BY_ID[id]?.displayKey || '';
}

export function withShortcutTooltip(label: string, id: HotkeyId): string {
  const hint = getShortcutHint(id);
  return hint ? `${label} (${hint})` : label;
}

export function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (target.isContentEditable) return true;
  if (target.closest('[contenteditable="true"]')) return true;
  return false;
}

function matchesBinding(e: KeyboardEvent, b: HotkeyBinding): boolean {
  const key = (e.key || '').toLowerCase();
  const wantKey = b.key.toLowerCase();
  const keyMatch = key === wantKey || (b.code ? e.code === b.code : false);
  if (!keyMatch) return false;

  const wantAlt = Boolean(b.alt);
  const wantCtrl = Boolean(b.ctrl);
  const wantMeta = Boolean(b.meta);
  if (e.altKey !== wantAlt) return false;
  if (e.ctrlKey !== wantCtrl) return false;
  if (e.metaKey !== wantMeta) return false;

  // Special case: '?' is typed with Shift on US keyboards, so accept Shift when matching '?'
  if (wantKey === '?') return true;
  const wantShift = Boolean(b.shift);
  return e.shiftKey === wantShift;
}

export type HotkeyHandlerMap = Partial<Record<HotkeyId, (e: KeyboardEvent) => void>>;

/**
 * Single central hotkey listener for the entire POS workspace.
 * - Strictly ignores shortcuts when typing in input/textarea/select/contentEditable (except Escape).
 * - Respects IME composition (important for Myanmar keyboard input).
 * - Coordinates modal states cleanly so background actions never fire behind overlays.
 */
export function useCentralHotkeyHandler(options: {
  enabled: boolean;
  hasBlockingModal: boolean;
  handlersRef: React.MutableRefObject<HotkeyHandlerMap>;
}): void {
  const enabledRef = useRef(options.enabled);
  const modalRef = useRef(options.hasBlockingModal);
  enabledRef.current = options.enabled;
  modalRef.current = options.hasBlockingModal;

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!enabledRef.current) return;
      if (e.isComposing || e.keyCode === 229) return;

      const inInput = isEditableElement(e.target);
      const modalOpen = modalRef.current;

      // Match definitions in declaration order
      for (const def of HOTKEY_DEFINITIONS) {
        if (inInput && !def.allowInInput) continue;
        if (modalOpen && !def.allowWhenModalOpen) continue;

        const matched = def.bindings.some((b) => matchesBinding(e, b));
        if (!matched) continue;

        const handler = options.handlersRef.current[def.id];
        if (!handler) continue;

        if (def.id === 'general.escape' && inInput) {
          // Blur the active input cleanly even if no modal handler is needed
          (e.target as HTMLElement).blur();
        }
        e.preventDefault();
        handler(e);
        return;
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [options.handlersRef]);
}
