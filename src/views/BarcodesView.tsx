import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Download,
  HardDrive,
  Printer,
  ScanBarcode,
  Search,
  Trash2,
} from 'lucide-react';
import { ProductImage } from '../components/ProductImage';
import {
  MAX_LABEL_HEIGHT_MM,
  MAX_LABEL_WIDTH_MM,
  MIN_LABEL_HEIGHT_MM,
  MIN_LABEL_WIDTH_MM,
  clampLabelSizeMm,
  downloadDataUrl,
  labelMmToCanvasPx,
  renderBarcodeLabelDataUrl,
  resolveProductBarcode,
} from '../lib/barcode';
import { formatMoney } from '../lib/format';
import {
  deleteLocalBarcodeImage,
  listLocalBarcodeImages,
  onLocalMediaChange,
  saveLocalBarcodeImage,
  useLocalProductImages,
  type LocalBarcodeRecord,
} from '../lib/localMediaStore';
import type { Category, LanguageCode, Product, StoreSettings } from '../types/erp';

interface BarcodesViewProps {
  store: StoreSettings;
  products: Product[];
  categories: Category[];
  lang: LanguageCode;
}

type LabelFormat = '50x30' | '40x25' | 'a4' | 'custom';

const CUSTOM_SIZE_STORAGE_KEY = 'nexora_barcode_custom_size_v1';

const FORMAT_SPECS: Record<
  Exclude<LabelFormat, 'custom'>,
  {
    label: string;
    widthMm: number;
    heightMm: number;
    widthPx: number;
    heightPx: number;
    gridClass: string;
    printClass: string;
  }
> = {
  '50x30': {
    label: 'Thermal 50×30 mm',
    widthMm: 50,
    heightMm: 30,
    widthPx: 600,
    heightPx: 360,
    gridClass: 'grid-cols-1 sm:grid-cols-2 lg:grid-cols-3',
    printClass: 'barcode-sheet-thermal-50',
  },
  '40x25': {
    label: 'Thermal 40×25 mm',
    widthMm: 40,
    heightMm: 25,
    widthPx: 480,
    heightPx: 300,
    gridClass: 'grid-cols-2 sm:grid-cols-3 lg:grid-cols-4',
    printClass: 'barcode-sheet-thermal-40',
  },
  a4: {
    label: 'A4 Sheet (3×8 grid)',
    widthMm: 50,
    heightMm: 30,
    widthPx: 600,
    heightPx: 360,
    gridClass: 'grid-cols-2 sm:grid-cols-3',
    printClass: 'barcode-sheet-a4',
  },
};

function readSavedCustomSize(): { widthMm: number; heightMm: number } {
  try {
    const raw = localStorage.getItem(CUSTOM_SIZE_STORAGE_KEY);
    if (!raw) return { widthMm: 60, heightMm: 40 };
    const parsed = JSON.parse(raw) as { widthMm?: unknown; heightMm?: unknown };
    return clampLabelSizeMm(Number(parsed.widthMm), Number(parsed.heightMm));
  } catch {
    return { widthMm: 60, heightMm: 40 };
  }
}

export function BarcodesView({ store, products, categories, lang }: BarcodesViewProps) {
  const isMy = lang === 'my';
  const { images: localImages } = useLocalProductImages(store.id);
  const [savedBarcodes, setSavedBarcodes] = useState<Record<string, LocalBarcodeRecord>>({});
  const [search, setSearch] = useState('');
  const [categoryFilter, setCategoryFilter] = useState('all');
  const [inStockOnly, setInStockOnly] = useState(false);
  const [includeMyanmarName, setIncludeMyanmarName] = useState(true);
  const [includePrice, setIncludePrice] = useState(true);
  const [labelFormat, setLabelFormat] = useState<LabelFormat>('50x30');
  const [customWidthInput, setCustomWidthInput] = useState(() =>
    String(readSavedCustomSize().widthMm),
  );
  const [customHeightInput, setCustomHeightInput] = useState(() =>
    String(readSavedCustomSize().heightMm),
  );
  const [copiesMode, setCopiesMode] = useState<'1' | '2' | '5' | 'stock'>('1');
  const [selectedIds, setSelectedIds] = useState<Record<string, boolean>>({});
  const [savingLocal, setSavingLocal] = useState(false);
  const [statusMsg, setStatusMsg] = useState('');
  const [fontsTick, setFontsTick] = useState(0);
  const seenIdsRef = useRef<Set<string>>(new Set());

  const customDims = useMemo(
    () => labelMmToCanvasPx(Number(customWidthInput), Number(customHeightInput)),
    [customWidthInput, customHeightInput],
  );

  // Persist custom label size locally for next print session
  useEffect(() => {
    try {
      localStorage.setItem(
        CUSTOM_SIZE_STORAGE_KEY,
        JSON.stringify({ widthMm: customDims.widthMm, heightMm: customDims.heightMm }),
      );
    } catch {
      // Ignore storage quota errors
    }
  }, [customDims.widthMm, customDims.heightMm]);

  // Re-render canvas labels after web fonts (especially Noto Sans Myanmar) finish loading
  useEffect(() => {
    let active = true;
    if (typeof document !== 'undefined' && document.fonts?.ready) {
      void document.fonts.ready.then(() => {
        if (active) setFontsTick((n) => n + 1);
      });
    }
    return () => {
      active = false;
    };
  }, []);

  // Reset tracked product selection when switching stores
  useEffect(() => {
    seenIdsRef.current = new Set();
    setSelectedIds({});
    setCategoryFilter('all');
    setStatusMsg('');
  }, [store.id]);

  // Reset category filter if the currently selected category no longer exists
  useEffect(() => {
    if (categoryFilter === 'all') return;
    if (!categories.some((c) => c.id === categoryFilter)) {
      setCategoryFilter('all');
    }
  }, [categories, categoryFilter]);

  const resolveCategoryName = useMemo(() => {
    const byId = new Map<string, Category>();
    const byName = new Map<string, Category>();
    for (const c of categories) {
      if (c.id) byId.set(c.id, c);
      if (c.name?.trim()) byName.set(c.name.trim().toLowerCase(), c);
      if (c.nameMm?.trim()) byName.set(c.nameMm.trim().toLowerCase(), c);
    }
    return (p: Product): string => {
      const rawId = String(p.categoryId ?? '').trim();
      const matched = byId.get(rawId) ?? byName.get(rawId.toLowerCase());
      if (matched) {
        const label = isMy
          ? matched.nameMm?.trim() || matched.name?.trim()
          : matched.name?.trim() || matched.nameMm?.trim();
        if (label) return label;
      }
      const legacy = p as Product & { category?: string; categoryName?: string };
      const direct = legacy.categoryName?.trim() || legacy.category?.trim();
      if (direct) return direct;
      if (rawId && !rawId.startsWith('cat_') && rawId.length <= 40) return rawId;
      return isMy ? 'အထွေထွေ' : 'General';
    };
  }, [categories, isMy]);

  const reloadLocalBarcodes = async () => {
    const map = await listLocalBarcodeImages(store.id);
    setSavedBarcodes(map);
  };

  useEffect(() => {
    void reloadLocalBarcodes();
    return onLocalMediaChange((changedStoreId) => {
      if (changedStoreId === store.id) {
        void reloadLocalBarcodes();
      }
    });
  }, [store.id]);

  // Automatically preselect newly loaded products while preserving manual unchecks
  useEffect(() => {
    const seen = seenIdsRef.current;
    const newlyAdded: string[] = [];
    for (const p of products) {
      if (!seen.has(p.id)) {
        seen.add(p.id);
        newlyAdded.push(p.id);
      }
    }
    if (newlyAdded.length === 0) return;
    setSelectedIds((prev) => {
      const next = { ...prev };
      for (const id of newlyAdded) next[id] = true;
      return next;
    });
  }, [products]);

  const filteredProducts = useMemo(() => {
    const q = search.trim().toLowerCase();
    return products.filter((p) => {
      if (categoryFilter !== 'all' && p.categoryId !== categoryFilter) return false;
      if (inStockOnly && p.stock <= 0) return false;
      if (!q) return true;
      const catName = resolveCategoryName(p).toLowerCase();
      return (
        String(p.name ?? '').toLowerCase().includes(q) ||
        (p.nameMm?.toLowerCase().includes(q) ?? false) ||
        String(p.sku ?? '').toLowerCase().includes(q) ||
        (p.barcode?.toLowerCase().includes(q) ?? false) ||
        catName.includes(q)
      );
    });
  }, [products, categoryFilter, inStockOnly, search, resolveCategoryName]);

  const selectedProducts = useMemo(
    () => filteredProducts.filter((p) => selectedIds[p.id]),
    [filteredProducts, selectedIds],
  );

  // Active label dimensions (preset or custom mm)
  const spec = useMemo(() => {
    if (labelFormat === 'custom') {
      return {
        label: `Custom ${customDims.widthMm}×${customDims.heightMm} mm`,
        widthMm: customDims.widthMm,
        heightMm: customDims.heightMm,
        widthPx: customDims.widthPx,
        heightPx: customDims.heightPx,
        gridClass:
          customDims.widthMm >= 90
            ? 'grid-cols-1 sm:grid-cols-2'
            : 'grid-cols-1 sm:grid-cols-2 lg:grid-cols-3',
        printClass: 'barcode-sheet-custom',
      };
    }
    return FORMAT_SPECS[labelFormat];
  }, [labelFormat, customDims]);

  const { generatedMap, errorMap } = useMemo(() => {
    const out: Record<
      string,
      { code: string; dataUrl: string; categoryName: string; priceLabel: string }
    > = {};
    const errs: Record<string, string> = {};
    for (const p of filteredProducts) {
      const categoryName = resolveCategoryName(p);
      const priceLabel = formatMoney(Math.max(0, Number(p.retailPrice) || 0), store.currency);
      let code = '';
      try {
        code = resolveProductBarcode(p);
        const dataUrl = renderBarcodeLabelDataUrl({
          code,
          productName: String(p.name ?? '').trim() || 'Unnamed Product',
          productNameMm: p.nameMm,
          categoryName,
          sku: String(p.sku ?? '').trim(),
          priceLabel,
          includePrice,
          includeMyanmarName,
          width: spec.widthPx,
          height: spec.heightPx,
        });
        out[p.id] = { code, dataUrl, categoryName, priceLabel };
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Barcode render failed';
        errs[p.id] = msg;
        console.error('Barcode generation failed for product:', p.id, code, err);
      }
    }
    return { generatedMap: out, errorMap: errs };
    // fontsTick forces canvas redraw once web fonts load
  }, [
    filteredProducts,
    resolveCategoryName,
    store.currency,
    includePrice,
    includeMyanmarName,
    spec.widthPx,
    spec.heightPx,
    fontsTick,
  ]);

  // Expanded list of labels for print sheet
  const printableLabels = useMemo(() => {
    const list: { key: string; dataUrl: string; name: string }[] = [];
    for (const p of selectedProducts) {
      const gen = generatedMap[p.id];
      if (!gen) continue;
      const copies =
        copiesMode === 'stock'
          ? Math.max(1, Math.min(200, Math.floor(p.stock) || 1))
          : Number(copiesMode);
      for (let i = 0; i < copies; i++) {
        list.push({ key: `${p.id}_${i}`, dataUrl: gen.dataUrl, name: p.name });
      }
    }
    return list;
  }, [selectedProducts, generatedMap, copiesMode]);

  const handleToggleAll = (checked: boolean) => {
    setSelectedIds((prev) => {
      const next = { ...prev };
      for (const p of filteredProducts) next[p.id] = checked;
      return next;
    });
  };

  const handleSaveSelectedLocally = async () => {
    if (selectedProducts.length === 0) return;
    setSavingLocal(true);
    setStatusMsg('');
    try {
      let count = 0;
      for (const p of selectedProducts) {
        const gen = generatedMap[p.id];
        if (!gen) continue;
        await saveLocalBarcodeImage(store.id, p.id, {
          code: gen.code,
          name: p.name,
          category: gen.categoryName,
          dataUrl: gen.dataUrl,
          updatedAtMs: Date.now(),
        });
        count += 1;
      }
      setStatusMsg(
        isMy
          ? `Barcode ပုံ ${count} ခုကို ဤစက် (Local IndexedDB) ထဲတွင် သိမ်းဆည်းပြီးပါပြီ (Server ပေါ်မတင်ပါ)။`
          : `Saved ${count} barcode label image(s) locally on this device (never uploaded to server).`,
      );
    } finally {
      setSavingLocal(false);
    }
  };

  const handleDownloadSingle = (p: Product) => {
    const gen = generatedMap[p.id];
    if (!gen) return;
    const sizeTag = labelFormat === 'custom' ? `_${spec.widthMm}x${spec.heightMm}mm` : '';
    downloadDataUrl(gen.dataUrl, `barcode_${p.sku || gen.code}${sizeTag}.png`);
  };

  const handleDownloadAllSelected = () => {
    const sizeTag = labelFormat === 'custom' ? `_${spec.widthMm}x${spec.heightMm}mm` : '';
    // Download up to 20 files directly to avoid browser popup throttling
    const batch = selectedProducts.slice(0, 20);
    batch.forEach((p, idx) => {
      const gen = generatedMap[p.id];
      if (!gen) return;
      setTimeout(() => {
        downloadDataUrl(gen.dataUrl, `barcode_${p.sku || gen.code}${sizeTag}.png`);
      }, idx * 180);
    });
    if (selectedProducts.length > 20) {
      setStatusMsg(
        isMy
          ? 'ပထမ ပစ္စည်း ၂၀ ကို ဒေါင်းလုဒ်ဆွဲပေးထားပါသည်။ အားလုံးထုတ်ရန် "Print Labels" ကို သုံးပါ။'
          : 'Downloaded first 20 PNG labels. Use "Print Labels" for bulk A4/PDF export.',
      );
    }
  };

  const savedCount = Object.keys(savedBarcodes).length;

  // Dynamic @page + exact mm dimensions for custom thermal labels
  const customPrintCss =
    labelFormat === 'custom'
      ? `@media print {
  @page { size: ${spec.widthMm}mm ${spec.heightMm}mm; margin: 0; }
  #nexora-print-barcodes.barcode-sheet-custom {
    display: block !important;
    width: ${spec.widthMm}mm !important;
    padding: 0 !important;
    margin: 0 !important;
  }
  #nexora-print-barcodes.barcode-sheet-custom .barcode-print-item {
    width: ${spec.widthMm}mm !important;
    height: ${spec.heightMm}mm !important;
    page-break-after: always;
    break-after: page;
    overflow: hidden;
  }
  #nexora-print-barcodes.barcode-sheet-custom .barcode-print-item:last-child {
    page-break-after: auto;
    break-after: auto;
  }
  #nexora-print-barcodes.barcode-sheet-custom .barcode-print-item img {
    width: ${spec.widthMm}mm !important;
    height: ${spec.heightMm}mm !important;
    object-fit: contain;
  }
}`
      : '';

  return (
    <div className="space-y-4">
      {customPrintCss && <style>{customPrintCss}</style>}

      {/* Local-Only Policy Notice */}
      <div className="px-4 py-3 bg-teal-50 border border-teal-200 rounded-xl flex flex-wrap items-center justify-between gap-2 text-xs text-teal-900">
        <div className="flex items-center gap-2">
          <HardDrive className="w-4 h-4 text-teal-700 shrink-0" />
          <span>
            {isMy
              ? includePrice
                ? 'Barcode နှင့် ကုန်ပစ္စည်းပုံများကို ဤစက်ထဲ (Local IndexedDB) တွင်သာ သိမ်းဆည်းပါသည် — Label ပေါ်တွင် ပစ္စည်းအမည်၊ အမျိုးအစားနှင့် လက်ရှိရောင်းဈေး (Ks) ပါဝင်ပါသည်။'
                : 'Barcode နှင့် ကုန်ပစ္စည်းပုံများကို ဤစက်ထဲ (Local IndexedDB) တွင်သာ သိမ်းဆည်းပါသည် — Server ပေါ်မတင်ပါ။ Label ပေါ်တွင် ပစ္စည်းအမည်နှင့် အမျိုးအစားသာ ပါဝင်ပြီး ဈေးနှုန်းမပါပါ။'
              : includePrice
                ? 'Local-only storage: barcode labels & product photos stay on this device (never uploaded to server). Labels show Name, Category & current Retail Price.'
                : 'Local-only storage: barcode labels & product photos stay on this device (never uploaded to server). Labels show Name & Category only — prices hidden.'}
          </span>
        </div>
        <span className="font-mono text-[11px] font-medium text-teal-800 whitespace-nowrap">
          {savedCount} {isMy ? 'ခု Local သိမ်းပြီး' : 'saved locally'}
        </span>
      </div>

      {/* Controls Bar */}
      <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-3 text-xs">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2.5 flex-1">
            <div className="relative flex-1 min-w-[200px] max-w-xs">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder={
                  isMy
                    ? 'ပစ္စည်းအမည် / အမျိုးအစား / SKU ရှာရန်...'
                    : 'Search product, category, SKU, barcode...'
                }
                className="w-full pl-9 pr-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:border-teal-700"
              />
            </div>
            <select
              value={categoryFilter}
              onChange={(e) => setCategoryFilter(e.target.value)}
              className="px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg"
            >
              <option value="all">{isMy ? 'အမျိုးအစားအားလုံး' : 'All Categories'}</option>
              {categories.map((c) => (
                <option key={c.id} value={c.id}>
                  {isMy && c.nameMm ? c.nameMm : c.name}
                </option>
              ))}
            </select>
            <label className="inline-flex items-center gap-1.5 text-slate-700 cursor-pointer">
              <input
                type="checkbox"
                checked={inStockOnly}
                onChange={(e) => setInStockOnly(e.target.checked)}
                className="accent-teal-700"
              />
              <span>{isMy ? 'လက်ကျန်ရှိပစ္စည်းသာ' : 'In stock only'}</span>
            </label>
            <label className="inline-flex items-center gap-1.5 text-slate-700 cursor-pointer">
              <input
                type="checkbox"
                checked={includeMyanmarName}
                onChange={(e) => setIncludeMyanmarName(e.target.checked)}
                className="accent-teal-700"
              />
              <span>{isMy ? 'မြန်မာအမည်ထည့်' : 'Show Myanmar name'}</span>
            </label>
            <label className="inline-flex items-center gap-1.5 text-slate-700 cursor-pointer">
              <input
                type="checkbox"
                checked={includePrice}
                onChange={(e) => setIncludePrice(e.target.checked)}
                className="accent-teal-700"
              />
              <span>{isMy ? 'ရောင်းဈေးထည့်' : 'Show price'}</span>
            </label>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <select
              value={labelFormat}
              onChange={(e) => setLabelFormat(e.target.value as LabelFormat)}
              className="px-2.5 py-2 bg-slate-50 border border-slate-200 rounded-lg"
            >
              {Object.entries(FORMAT_SPECS).map(([k, v]) => (
                <option key={k} value={k}>
                  {v.label}
                </option>
              ))}
              <option value="custom">
                {isMy
                  ? `Custom Size (${customDims.widthMm}×${customDims.heightMm} mm)`
                  : `Custom Size (${customDims.widthMm}×${customDims.heightMm} mm)`}
              </option>
            </select>
            <select
              value={copiesMode}
              onChange={(e) => setCopiesMode(e.target.value as typeof copiesMode)}
              className="px-2.5 py-2 bg-slate-50 border border-slate-200 rounded-lg"
            >
              <option value="1">1 copy / SKU</option>
              <option value="2">2 copies / SKU</option>
              <option value="5">5 copies / SKU</option>
              <option value="stock">{isMy ? 'လက်ကျန်အရေအတွက်အတိုင်း' : 'Match stock qty'}</option>
            </select>
          </div>
        </div>

        {/* Custom Width × Height (mm) controls */}
        {labelFormat === 'custom' && (
          <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2.5">
              <span className="font-medium text-slate-700">
                {isMy ? 'Label အရွယ်အစား (mm):' : 'Custom label size (mm):'}
              </span>
              <label className="inline-flex items-center gap-1.5 text-slate-600">
                <span>W</span>
                <input
                  type="number"
                  min={MIN_LABEL_WIDTH_MM}
                  max={MAX_LABEL_WIDTH_MM}
                  step="1"
                  aria-label="Custom label width in millimeters"
                  value={customWidthInput}
                  onChange={(e) => setCustomWidthInput(e.target.value)}
                  onBlur={() => setCustomWidthInput(String(customDims.widthMm))}
                  className="w-20 px-2.5 py-1.5 font-mono tabular-nums bg-white border border-slate-300 rounded-lg focus:outline-none focus:border-teal-700"
                />
                <span className="text-slate-400">mm</span>
              </label>
              <span className="text-slate-400 font-semibold">×</span>
              <label className="inline-flex items-center gap-1.5 text-slate-600">
                <span>H</span>
                <input
                  type="number"
                  min={MIN_LABEL_HEIGHT_MM}
                  max={MAX_LABEL_HEIGHT_MM}
                  step="1"
                  aria-label="Custom label height in millimeters"
                  value={customHeightInput}
                  onChange={(e) => setCustomHeightInput(e.target.value)}
                  onBlur={() => setCustomHeightInput(String(customDims.heightMm))}
                  className="w-20 px-2.5 py-1.5 font-mono tabular-nums bg-white border border-slate-300 rounded-lg focus:outline-none focus:border-teal-700"
                />
                <span className="text-slate-400">mm</span>
              </label>
            </div>
            <div className="text-[11px] font-mono text-slate-500">
              {customDims.widthMm}×{customDims.heightMm} mm · {customDims.widthPx}×{customDims.heightPx} px
              <span className="ml-2 text-slate-400">
                ({MIN_LABEL_WIDTH_MM}–{MAX_LABEL_WIDTH_MM} × {MIN_LABEL_HEIGHT_MM}–{MAX_LABEL_HEIGHT_MM} mm)
              </span>
            </div>
          </div>
        )}

        <div className="pt-3 border-t border-slate-100 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={() => handleToggleAll(true)}
              className="text-teal-700 hover:underline font-medium cursor-pointer"
            >
              {isMy ? 'အားလုံးရွေးမည်' : 'Select All'}
            </button>
            <button
              type="button"
              onClick={() => handleToggleAll(false)}
              className="text-slate-500 hover:underline cursor-pointer"
            >
              {isMy ? 'ရွေးချယ်မှုဖျက်မည်' : 'Clear Selection'}
            </button>
            <span className="text-slate-400 font-mono">
              {selectedProducts.length} / {filteredProducts.length} selected · {printableLabels.length} labels · {spec.widthMm}×{spec.heightMm} mm
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={selectedProducts.length === 0 || savingLocal}
              onClick={() => void handleSaveSelectedLocally()}
              className="inline-flex items-center gap-1.5 px-3 py-2 font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 disabled:opacity-50 rounded-lg cursor-pointer"
            >
              <HardDrive className="w-3.5 h-3.5" />
              <span>{savingLocal ? 'Saving...' : isMy ? 'Local သိမ်းမည်' : 'Save Locally'}</span>
            </button>
            <button
              type="button"
              disabled={selectedProducts.length === 0}
              onClick={handleDownloadAllSelected}
              className="inline-flex items-center gap-1.5 px-3 py-2 font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 disabled:opacity-50 rounded-lg cursor-pointer"
            >
              <Download className="w-3.5 h-3.5" />
              <span>{isMy ? 'PNG ဒေါင်းလုဒ်' : 'Download PNG'}</span>
            </button>
            <button
              type="button"
              disabled={printableLabels.length === 0}
              onClick={() => window.print()}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 font-medium text-white bg-teal-700 hover:bg-teal-800 disabled:opacity-50 rounded-lg cursor-pointer"
            >
              <Printer className="w-3.5 h-3.5" />
              <span>
                {isMy ? `Barcode ထုတ်မည် (${printableLabels.length})` : `Print Labels (${printableLabels.length})`}
              </span>
            </button>
          </div>
        </div>
      </div>

      {statusMsg && (
        <div className="p-3 bg-emerald-50 border border-emerald-200 rounded-xl text-xs text-emerald-800 flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 shrink-0" />
          <span>{statusMsg}</span>
        </div>
      )}

      {/* Label Grid Preview */}
      {filteredProducts.length === 0 ? (
        <div className="bg-white border border-slate-200 rounded-xl py-16 text-center space-y-2 px-4">
          <ScanBarcode className="w-8 h-8 text-slate-300 mx-auto" />
          <div className="text-sm font-medium text-slate-900">
            {isMy ? 'Inventory ကုန်ပစ္စည်း မတွေ့ပါ' : 'No inventory products found'}
          </div>
          <p className="text-xs text-slate-500 max-w-md mx-auto">
            {products.length === 0
              ? isMy
                ? 'Barcode ထုတ်ရန် Overview သို့မဟုတ် Products စာမျက်နှာမှ ကုန်ပစ္စည်းထည့်ပါ သို့မဟုတ် Sample Store Data ကို ဖွင့်ပါ။'
                : 'Add products or load Sample Store Data from Overview / Products to generate barcode labels.'
              : isMy
                ? 'ရှာဖွေမှုစာသား သို့မဟုတ် အမျိုးအစားစစ်ထုတ်မှုကို ပြောင်းကြည့်ပါ။'
                : 'Adjust your search or category filter to generate barcode labels.'}
          </p>
        </div>
      ) : (
        <div className={`grid gap-4 ${spec.gridClass}`}>
          {filteredProducts.map((p) => {
            const gen = generatedMap[p.id];
            const renderErr = errorMap[p.id];
            const categoryLabel = gen?.categoryName ?? resolveCategoryName(p);
            const fallbackCode = resolveProductBarcode(p);
            const isSelected = Boolean(selectedIds[p.id]);
            const isSavedLocal = Boolean(savedBarcodes[p.id]);
            return (
              <div
                key={p.id}
                className={`bg-white border rounded-xl overflow-hidden transition-colors flex flex-col ${
                  isSelected ? 'border-teal-600' : 'border-slate-200'
                }`}
              >
                <div className="px-3 py-2.5 border-b border-slate-100 flex items-start justify-between gap-2 bg-slate-50/70">
                  <label className="flex items-start gap-2 min-w-0 cursor-pointer flex-1">
                    <input
                      type="checkbox"
                      checked={isSelected}
                      onChange={(e) =>
                        setSelectedIds((prev) => ({ ...prev, [p.id]: e.target.checked }))
                      }
                      className="accent-teal-700 shrink-0 mt-1"
                    />
                    <div className="w-7 h-7 rounded bg-slate-200 overflow-hidden shrink-0 flex items-center justify-center mt-0.5">
                      <ProductImage
                        product={p}
                        localSrc={localImages[p.id]}
                        iconClassName="w-3.5 h-3.5 text-slate-400"
                      />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="text-xs font-semibold text-slate-900 truncate">{p.name}</div>
                      <div className="text-[11px] font-medium text-teal-700 truncate">
                        {categoryLabel}
                      </div>
                    </div>
                  </label>
                  <div className="text-right shrink-0 mt-0.5">
                    <div className="text-[11px] font-mono font-semibold text-slate-900 tabular-nums">
                      {gen?.priceLabel ?? formatMoney(Math.max(0, Number(p.retailPrice) || 0), store.currency)}
                    </div>
                    <div className="text-[10px] font-mono text-slate-500">Qty {p.stock}</div>
                  </div>
                </div>

                <div className="p-3 flex-1 flex items-center justify-center bg-white min-h-[160px]">
                  {gen ? (
                    <img
                      src={gen.dataUrl}
                      alt={`Barcode for ${p.name} (${categoryLabel})`}
                      className="max-w-full max-h-64 w-auto h-auto rounded border border-slate-100 block"
                    />
                  ) : (
                    <div className="text-center py-6 px-3 space-y-1.5">
                      <AlertCircle className="w-5 h-5 text-red-500 mx-auto" />
                      <div className="text-xs font-medium text-red-700">
                        {isMy ? 'Barcode ပုံထုတ်မရပါ' : 'Unable to render barcode'}
                      </div>
                      <div className="text-[11px] text-slate-500 font-mono break-all">
                        {renderErr || fallbackCode}
                      </div>
                    </div>
                  )}
                </div>

                <div className="px-3 py-2 border-t border-slate-100 flex items-center justify-between gap-2 text-[11px] bg-slate-50/40">
                  <div className="min-w-0 flex items-center gap-2">
                    <span className="font-mono text-slate-700 truncate">
                      {gen?.code ?? fallbackCode}
                    </span>
                    <span
                      className={`shrink-0 text-[10px] ${
                        isSavedLocal ? 'text-teal-700 font-medium' : 'text-slate-400'
                      }`}
                    >
                      {isSavedLocal
                        ? isMy
                          ? '· Local သိမ်းပြီး'
                          : '· Saved'
                        : isMy
                          ? '· Preview'
                          : '· Live'}
                    </span>
                  </div>
                  <div className="inline-flex items-center gap-1 shrink-0">
                    {isSavedLocal && (
                      <button
                        type="button"
                        onClick={() => void deleteLocalBarcodeImage(store.id, p.id)}
                        title="Remove cached local barcode"
                        className="p-1 text-slate-400 hover:text-red-700 cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={!gen}
                      onClick={() => handleDownloadSingle(p)}
                      title={includePrice ? 'Download PNG (with price)' : 'Download PNG (no price)'}
                      className="inline-flex items-center gap-1 px-2 py-1 text-slate-700 hover:bg-slate-200/70 disabled:opacity-40 rounded cursor-pointer"
                    >
                      <Download className="w-3 h-3" />
                      <span>PNG</span>
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Print-Only Barcode Sheet */}
      <div id="nexora-print-barcodes" className={`hidden ${spec.printClass}`}>
        {printableLabels.map((lbl) => (
          <div key={lbl.key} className="barcode-print-item">
            <img src={lbl.dataUrl} alt={lbl.name} />
          </div>
        ))}
      </div>
    </div>
  );
}
