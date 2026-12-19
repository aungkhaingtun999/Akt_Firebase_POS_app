import { useEffect, useMemo, useState } from 'react';
import {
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
  downloadDataUrl,
  renderBarcodeLabelDataUrl,
  resolveProductBarcode,
} from '../lib/barcode';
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

type LabelFormat = '50x30' | '40x25' | 'a4';

const FORMAT_SPECS: Record<
  LabelFormat,
  { label: string; widthPx: number; heightPx: number; gridClass: string }
> = {
  '50x30': {
    label: 'Thermal 50×30 mm',
    widthPx: 600,
    heightPx: 360,
    gridClass: 'grid-cols-1 sm:grid-cols-2 lg:grid-cols-3',
  },
  '40x25': {
    label: 'Thermal 40×25 mm',
    widthPx: 480,
    heightPx: 300,
    gridClass: 'grid-cols-2 sm:grid-cols-3 lg:grid-cols-4',
  },
  a4: {
    label: 'A4 Sheet (3×8 grid)',
    widthPx: 600,
    heightPx: 360,
    gridClass: 'grid-cols-2 sm:grid-cols-3',
  },
};

export function BarcodesView({ store, products, categories, lang }: BarcodesViewProps) {
  const isMy = lang === 'my';
  const { images: localImages } = useLocalProductImages(store.id);
  const [savedBarcodes, setSavedBarcodes] = useState<Record<string, LocalBarcodeRecord>>({});
  const [search, setSearch] = useState('');
  const [categoryFilter, setCategoryFilter] = useState('all');
  const [inStockOnly, setInStockOnly] = useState(false);
  const [includeMyanmarName, setIncludeMyanmarName] = useState(true);
  const [labelFormat, setLabelFormat] = useState<LabelFormat>('50x30');
  const [copiesMode, setCopiesMode] = useState<'1' | '2' | '5' | 'stock'>('1');
  const [selectedIds, setSelectedIds] = useState<Record<string, boolean>>({});
  const [savingLocal, setSavingLocal] = useState(false);
  const [statusMsg, setStatusMsg] = useState('');

  const catLookup = useMemo(() => {
    const map = new Map<string, string>();
    for (const c of categories) {
      map.set(c.id, isMy && c.nameMm ? c.nameMm : c.name);
    }
    return map;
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

  // Preselect all inventory products initially when products load
  useEffect(() => {
    setSelectedIds((prev) => {
      if (Object.keys(prev).length > 0) return prev;
      const next: Record<string, boolean> = {};
      for (const p of products) next[p.id] = true;
      return next;
    });
  }, [products]);

  const filteredProducts = useMemo(() => {
    const q = search.trim().toLowerCase();
    return products.filter((p) => {
      if (categoryFilter !== 'all' && p.categoryId !== categoryFilter) return false;
      if (inStockOnly && p.stock <= 0) return false;
      if (!q) return true;
      return (
        p.name.toLowerCase().includes(q) ||
        (p.nameMm?.toLowerCase().includes(q) ?? false) ||
        p.sku.toLowerCase().includes(q) ||
        (p.barcode?.toLowerCase().includes(q) ?? false)
      );
    });
  }, [products, categoryFilter, inStockOnly, search]);

  const selectedProducts = useMemo(
    () => filteredProducts.filter((p) => selectedIds[p.id]),
    [filteredProducts, selectedIds],
  );

  // Generate crisp client-side PNG previews (NO PRICE!)
  const spec = FORMAT_SPECS[labelFormat];
  const generatedMap = useMemo(() => {
    const out: Record<string, { code: string; dataUrl: string; categoryName: string }> = {};
    for (const p of filteredProducts) {
      const code = resolveProductBarcode(p);
      const categoryName = catLookup.get(p.categoryId) ?? 'General';
      try {
        const dataUrl = renderBarcodeLabelDataUrl({
          code,
          productName: p.name,
          productNameMm: p.nameMm,
          categoryName,
          sku: p.sku,
          includeMyanmarName,
          width: spec.widthPx,
          height: spec.heightPx,
        });
        out[p.id] = { code, dataUrl, categoryName };
      } catch {
        // Skip invalid barcode chars safely
      }
    }
    return out;
  }, [filteredProducts, catLookup, includeMyanmarName, spec.widthPx, spec.heightPx]);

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
    downloadDataUrl(gen.dataUrl, `barcode_${p.sku || gen.code}.png`);
  };

  const handleDownloadAllSelected = () => {
    // Download up to 20 files directly to avoid browser popup throttling
    const batch = selectedProducts.slice(0, 20);
    batch.forEach((p, idx) => {
      const gen = generatedMap[p.id];
      if (!gen) return;
      setTimeout(() => {
        downloadDataUrl(gen.dataUrl, `barcode_${p.sku || gen.code}.png`);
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

  return (
    <div className="space-y-4">
      {/* Local-Only Policy Notice */}
      <div className="px-4 py-3 bg-teal-50 border border-teal-200 rounded-xl flex flex-wrap items-center justify-between gap-2 text-xs text-teal-900">
        <div className="flex items-center gap-2">
          <HardDrive className="w-4 h-4 text-teal-700 shrink-0" />
          <span>
            {isMy
              ? 'Barcode နှင့် ကုန်ပစ္စည်းပုံများကို ဤစက်ထဲ (Local IndexedDB) တွင်သာ သိမ်းဆည်းပါသည် — Server ပေါ်မတင်ပါ။ Label ပေါ်တွင် ပစ္စည်းအမည်နှင့် အမျိုးအစားသာ ပါဝင်ပြီး ဈေးနှုန်းမပါပါ။'
              : 'Local-only storage: barcode labels & product photos stay on this device (never uploaded to server). Labels show Name & Category only — no prices.'}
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
                placeholder={isMy ? 'ပစ္စည်းအမည် / SKU ရှာရန်...' : 'Search product, SKU, barcode...'}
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
              {selectedProducts.length} / {filteredProducts.length} selected · {printableLabels.length} labels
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
              <span>{isMy ? `Barcode ထုတ်မည် (${printableLabels.length})` : `Print Labels (${printableLabels.length})`}</span>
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
        <div className="bg-white border border-slate-200 rounded-xl py-16 text-center space-y-2">
          <ScanBarcode className="w-8 h-8 text-slate-300 mx-auto" />
          <div className="text-sm font-medium text-slate-900">
            {isMy ? 'Inventory ကုန်ပစ္စည်း မတွေ့ပါ' : 'No inventory products found'}
          </div>
          <p className="text-xs text-slate-500">
            {isMy ? 'ရှာဖွေမှုစာသား သို့မဟုတ် အမျိုးအစားစစ်ထုတ်မှုကို ပြောင်းကြည့်ပါ။' : 'Adjust your search or category filter to generate barcode labels.'}
          </p>
        </div>
      ) : (
        <div className={`grid gap-4 ${spec.gridClass}`}>
          {filteredProducts.map((p) => {
            const gen = generatedMap[p.id];
            const isSelected = Boolean(selectedIds[p.id]);
            const isSavedLocal = Boolean(savedBarcodes[p.id]);
            return (
              <div
                key={p.id}
                className={`bg-white border rounded-xl overflow-hidden transition-colors flex flex-col ${
                  isSelected ? 'border-teal-600' : 'border-slate-200'
                }`}
              >
                <div className="px-3 py-2 border-b border-slate-100 flex items-center justify-between gap-2 bg-slate-50/70">
                  <label className="flex items-center gap-2 min-w-0 cursor-pointer flex-1">
                    <input
                      type="checkbox"
                      checked={isSelected}
                      onChange={(e) =>
                        setSelectedIds((prev) => ({ ...prev, [p.id]: e.target.checked }))
                      }
                      className="accent-teal-700 shrink-0"
                    />
                    <div className="w-6 h-6 rounded bg-slate-200 overflow-hidden shrink-0 flex items-center justify-center">
                      <ProductImage
                        product={p}
                        localSrc={localImages[p.id]}
                        iconClassName="w-3.5 h-3.5 text-slate-400"
                      />
                    </div>
                    <span className="text-xs font-medium text-slate-900 truncate">{p.name}</span>
                  </label>
                  <span className="text-[10px] font-mono text-slate-500 shrink-0">
                    Qty {p.stock}
                  </span>
                </div>

                <div className="p-3 flex-1 flex items-center justify-center bg-white">
                  {gen ? (
                    <img
                      src={gen.dataUrl}
                      alt={`Barcode for ${p.name}`}
                      className="w-full h-auto rounded border border-slate-100"
                    />
                  ) : (
                    <div className="text-xs text-slate-400 py-8">Unable to render barcode</div>
                  )}
                </div>

                <div className="px-3 py-2 border-t border-slate-100 flex items-center justify-between text-[11px] bg-slate-50/40">
                  <span className={isSavedLocal ? 'text-teal-700 font-medium' : 'text-slate-400'}>
                    {isSavedLocal ? (isMy ? 'Local သိမ်းပြီး' : 'Saved locally') : (isMy ? 'Preview သာ' : 'Live preview')}
                  </span>
                  <div className="inline-flex items-center gap-1">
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
                      onClick={() => handleDownloadSingle(p)}
                      title="Download PNG (no price)"
                      className="inline-flex items-center gap-1 px-2 py-1 text-slate-700 hover:bg-slate-200/70 rounded cursor-pointer"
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

      {/* Print-Only Barcode Sheet (strictly Name + Category + Barcode, NO PRICE) */}
      <div
        id="nexora-print-barcodes"
        className={`hidden ${
          labelFormat === 'a4' ? 'barcode-sheet-a4' : 'barcode-sheet-thermal'
        }`}
      >
        {printableLabels.map((lbl) => (
          <div key={lbl.key} className="barcode-print-item">
            <img src={lbl.dataUrl} alt={lbl.name} />
          </div>
        ))}
      </div>
    </div>
  );
}
