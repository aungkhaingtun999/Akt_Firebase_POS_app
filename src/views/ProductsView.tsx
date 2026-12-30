import { useMemo, useState } from 'react';
import {
  Camera,
  Database,
  Download,
  FolderPlus,
  HardDrive,
  ImagePlus,
  Images,
  Pencil,
  Plus,
  ScanBarcode,
  Search,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { BulkImageUploadModal } from '../components/BulkImageUploadModal';
import { CameraBarcodeScannerModal } from '../components/CameraBarcodeScannerModal';
import { useCriticalAction } from '../components/CriticalActionModal';
import { ProductImage } from '../components/ProductImage';
import { getDaysUntilExpiry, getExpiryStatus } from '../lib/expiry';
import { exportToCsv, formatMoney, formatNumber } from '../lib/format';
import { t } from '../lib/i18n';
import { useLocalProductImages } from '../lib/localMediaStore';
import { useReadOnly } from '../lib/readOnly';
import { PRODUCT_UNIT_GROUPS, isPresetUnit } from '../lib/units';
import {
  removeCategory,
  removeProduct,
  saveCategory,
  saveProduct,
} from '../services/erpService';
import type {
  Category,
  LanguageCode,
  Product,
  StoreSettings,
  Warehouse,
} from '../types/erp';

interface ProductsViewProps {
  store: StoreSettings;
  products: Product[];
  categories: Category[];
  warehouses: Warehouse[];
  lang: LanguageCode;
  onOpenBatchImport?: () => void;
  onOpenBarcodes?: () => void;
  onSeedSample?: () => Promise<void>;
}

export function ProductsView({
  store,
  products,
  categories,
  warehouses,
  lang,
  onOpenBatchImport,
  onOpenBarcodes,
  onSeedSample,
}: ProductsViewProps) {
  const confirmAction = useCriticalAction();
  const readOnly = useReadOnly();
  const { images: localImages, saveImage, removeImage } = useLocalProductImages(store.id);
  const [seedingSample, setSeedingSample] = useState(false);
  const [seedSampleErr, setSeedSampleErr] = useState<string | null>(null);
  const [imageError, setImageError] = useState('');
  const [pendingImageFile, setPendingImageFile] = useState<File | null>(null);
  const [pendingPreviewUrl, setPendingPreviewUrl] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [categoryFilter, setCategoryFilter] = useState('all');
  const [photoFilter, setPhotoFilter] = useState<'all' | 'with_photo' | 'missing'>('all');
  const [showBulkImages, setShowBulkImages] = useState(false);
  const [editing, setEditing] = useState<Product | null>(null);
  const [showProductModal, setShowProductModal] = useState(false);
  const [showCatModal, setShowCatModal] = useState(false);
  const [saving, setSaving] = useState(false);
  const [catName, setCatName] = useState('');
  const [catNameMm, setCatNameMm] = useState('');
  const [customUnitMode, setCustomUnitMode] = useState(false);
  const [cameraTarget, setCameraTarget] = useState<'search' | 'form' | null>(null);

  const missingPhotoCount = useMemo(
    () => products.filter((p) => !localImages[p.id] && !p.imageUrl).length,
    [products, localImages],
  );

  const [form, setForm] = useState({
    sku: '',
    barcode: '',
    name: '',
    nameMm: '',
    brand: '',
    categoryId: categories[0]?.id ?? 'cat_general',
    unit: 'pcs',
    retailPrice: 0,
    wholesalePrice: 0,
    lastCost: 0,
    initialStock: 0,
    minStock: 5,
    batchNo: '',
    mfgDate: '',
    expiryDate: '',
    location: '',
    supplierName: '',
    description: '',
    imageUrl: '',
    isActive: true,
  });

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return products.filter((p) => {
      if (categoryFilter !== 'all' && p.categoryId !== categoryFilter) return false;
      const hasPhoto = Boolean(localImages[p.id] || p.imageUrl);
      if (photoFilter === 'with_photo' && !hasPhoto) return false;
      if (photoFilter === 'missing' && hasPhoto) return false;
      if (!q) return true;
      return (
        p.name.toLowerCase().includes(q) ||
        p.sku.toLowerCase().includes(q) ||
        (p.barcode?.toLowerCase().includes(q) ?? false) ||
        (p.nameMm?.toLowerCase().includes(q) ?? false)
      );
    });
  }, [products, search, categoryFilter, photoFilter, localImages]);

  const openNew = () => {
    if (readOnly) return;
    setEditing(null);
    setPendingImageFile(null);
    setPendingPreviewUrl(null);
    setImageError('');
    setCustomUnitMode(false);
    setForm({
      sku: `SKU-${Math.floor(1000 + Math.random() * 9000)}`,
      barcode: '',
      name: '',
      nameMm: '',
      brand: '',
      categoryId: categories[0]?.id ?? 'cat_general',
      unit: 'pcs',
      retailPrice: 0,
      wholesalePrice: 0,
      lastCost: 0,
      initialStock: 0,
      minStock: store.lowStockThreshold,
      batchNo: '',
      mfgDate: '',
      expiryDate: '',
      location: '',
      supplierName: '',
      description: '',
      imageUrl: '',
      isActive: true,
    });
    setShowProductModal(true);
  };

  const openEdit = (p: Product) => {
    if (readOnly) return;
    setEditing(p);
    setPendingImageFile(null);
    setPendingPreviewUrl(null);
    setImageError('');
    setCustomUnitMode(!isPresetUnit(p.unit));
    setForm({
      sku: p.sku,
      barcode: p.barcode ?? '',
      name: p.name,
      nameMm: p.nameMm ?? '',
      brand: p.brand ?? '',
      categoryId: p.categoryId,
      unit: p.unit,
      retailPrice: p.retailPrice,
      wholesalePrice: p.wholesalePrice,
      lastCost: p.lastCost,
      initialStock: p.stock,
      minStock: p.minStock,
      batchNo: p.batchNo ?? '',
      mfgDate: p.mfgDate ?? '',
      expiryDate: p.expiryDate ?? '',
      location: p.location ?? '',
      supplierName: p.supplierName ?? '',
      description: p.description ?? '',
      imageUrl: p.imageUrl ?? '',
      isActive: p.isActive,
    });
    setShowProductModal(true);
  };

  const handleQuickLocalUpload = async (productId: string, file?: File | null) => {
    if (!file) return;
    setImageError('');
    try {
      await saveImage(productId, file);
    } catch (err) {
      setImageError(err instanceof Error ? err.message : 'Failed to save image locally.');
    }
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (readOnly || !form.name.trim() || !form.sku.trim()) return;
    if (editing) {
      const priceDiffs: string[] = [];
      if (editing.lastCost !== form.lastCost) {
        priceDiffs.push(
          `cost: ${formatMoney(editing.lastCost, store.currency)} → ${formatMoney(form.lastCost, store.currency)}`,
        );
      }
      if (editing.retailPrice !== form.retailPrice) {
        priceDiffs.push(
          `retail: ${formatMoney(editing.retailPrice, store.currency)} → ${formatMoney(form.retailPrice, store.currency)}`,
        );
      }
      if (editing.wholesalePrice !== form.wholesalePrice) {
        priceDiffs.push(
          `wholesale: ${formatMoney(editing.wholesalePrice, store.currency)} → ${formatMoney(form.wholesalePrice, store.currency)}`,
        );
      }
      if (priceDiffs.length > 0) {
        const check = await confirmAction({
          severity: 'warning',
          title: `Change Prices: ${editing.name}`,
          description: 'Updating cost or selling prices immediately affects POS checkout and profit margin reporting.',
          target: `${editing.name} (${editing.sku})`,
          action: 'UPDATE_PRODUCT_PRICE',
          entity: 'product',
          storeId: store.id,
          beforeAfter: priceDiffs.join(' | '),
          confirmLabel: 'Confirm Price Update',
        });
        if (!check.confirmed) return;
      }
    } else {
      const risks: string[] = [];
      let severity: 'warning' | 'critical' = 'warning';
      if (form.retailPrice <= 0) {
        risks.push(lang === 'my' ? 'လက်လီဈေး 0 ဖြစ်နေပါသည်' : 'Retail price is 0');
        severity = 'critical';
      } else if (form.lastCost >= form.retailPrice) {
        risks.push(
          lang === 'my'
            ? 'ဝယ်ဈေးသည် လက်လီဈေးထက် ကြီးနေ/တူနေပါသည် (အမြတ်မရှိ)'
            : 'Cost is equal to or higher than retail price (no margin)',
        );
        severity = 'critical';
      }
      if (form.wholesalePrice > 0 && form.retailPrice > 0 && form.wholesalePrice > form.retailPrice) {
        risks.push(
          lang === 'my'
            ? 'လက်ကားဈေးသည် လက်လီဈေးထက် ကြီးနေပါသည်'
            : 'Wholesale price is higher than retail price',
        );
        severity = 'critical';
      }
      if (form.initialStock <= 0) {
        risks.push(lang === 'my' ? 'စတော့အရေအတွက် 0 ဖြစ်နေပါသည်' : 'Opening stock is 0');
      }
      const summaryLines = [
        `SKU: ${form.sku.trim()}`,
        `cost: ${formatMoney(form.lastCost, store.currency)}`,
        `retail: ${formatMoney(form.retailPrice, store.currency)}`,
        `wholesale: ${formatMoney(form.wholesalePrice, store.currency)}`,
        `stock: ${form.initialStock}`,
      ];
      const description =
        risks.length > 0
          ? `${risks.join(' · ')}. ${
              lang === 'my'
                ? 'ဤပစ္စည်းအသစ်ကို သိမ်းဆည်းမည်မှာ သေချာပါသလား?'
                : 'Please double-check before saving this new product.'
            }`
          : lang === 'my'
            ? 'ပစ္စည်းအသစ်၏ SKU၊ ဝယ်ဈေး၊ ရောင်းဈေးနှင့် စတော့အရေအတွက် မှန်ကန်ကြောင်း စစ်ဆေးပြီးမှ သိမ်းဆည်းပါ။'
            : 'Please verify SKU, cost, selling prices, and opening stock before adding this new product.';
      const check = await confirmAction({
        severity,
        title:
          lang === 'my'
            ? `ပစ္စည်းအသစ် သိမ်းမည်: ${form.name.trim()}`
            : `Save New Product: ${form.name.trim()}`,
        description,
        target: `${form.name.trim()} (${form.sku.trim()})`,
        action: 'CREATE_PRODUCT',
        entity: 'product',
        storeId: store.id,
        beforeAfter: summaryLines.join(' | '),
        confirmLabel: lang === 'my' ? 'သိမ်းဆည်းမည်' : 'Confirm & Save Product',
      });
      if (!check.confirmed) return;
    }
    setSaving(true);
    try {
      const savedId = await saveProduct(store.id, {
        id: editing?.id,
        sku: form.sku,
        barcode: form.barcode,
        name: form.name,
        nameMm: form.nameMm,
        brand: form.brand,
        categoryId: form.categoryId,
        unit: form.unit,
        retailPrice: form.retailPrice,
        wholesalePrice: form.wholesalePrice,
        lastCost: form.lastCost,
        initialStock: editing ? undefined : form.initialStock,
        minStock: form.minStock,
        batchNo: form.batchNo,
        mfgDate: form.mfgDate,
        expiryDate: form.expiryDate,
        location: form.location,
        supplierName: form.supplierName,
        description: form.description,
        imageUrl: form.imageUrl.startsWith('data:') ? '' : form.imageUrl,
        isActive: form.isActive,
        warehouseId: warehouses.find((w) => w.isDefault)?.id ?? warehouses[0]?.id,
      });
      if (pendingImageFile && savedId) {
        await saveImage(savedId, pendingImageFile);
      }
      setPendingImageFile(null);
      setPendingPreviewUrl(null);
      setShowProductModal(false);
    } finally {
      setSaving(false);
    }
  };

  const handleAddCategory = async (e: React.FormEvent) => {
    e.preventDefault();
    if (readOnly || !catName.trim()) return;
    await saveCategory(store.id, { name: catName, nameMm: catNameMm });
    setCatName('');
    setCatNameMm('');
  };

  const catLookup = (id: string) => categories.find((c) => c.id === id)?.name ?? 'General';

  return (
    <div className="space-y-4">
      <div className="px-4 py-2.5 bg-slate-50 border border-slate-200 rounded-xl flex items-center gap-2 text-[11px] text-slate-600">
        <HardDrive className="w-3.5 h-3.5 text-teal-700 shrink-0" />
        <span>
          {lang === 'my'
            ? 'ကုန်ပစ္စည်းပုံများကို ဤစက်ထဲ (Local IndexedDB) တွင်သာ သိမ်းဆည်းပါသည် — Server ပေါ်မတင်ပါ။'
            : 'Product photos are stored locally on this device only (IndexedDB) — never uploaded to the server.'}
        </span>
      </div>
      {imageError && (
        <div className="p-2.5 bg-red-50 border border-red-200 rounded-lg text-xs text-red-700 flex items-center justify-between">
          <span>{imageError}</span>
          <button onClick={() => setImageError('')} className="cursor-pointer"><X className="w-3.5 h-3.5" /></button>
        </div>
      )}
      <div className="bg-white border border-slate-200 rounded-xl p-4 flex flex-col md:flex-row md:items-center justify-between gap-3">
        <div className="flex flex-col sm:flex-row gap-2.5 flex-1">
          <div className="flex items-center gap-2 flex-1 max-w-md">
            <div className="relative flex-1">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search SKU, barcode, or name..."
                className="w-full pl-9 pr-3 py-2 text-sm bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:border-teal-700"
              />
            </div>
            <button
              type="button"
              onClick={() => setCameraTarget('search')}
              title={lang === 'my' ? 'Camera ဖြင့် ရှာမည်' : 'Scan barcode to search'}
              className="inline-flex items-center justify-center p-2 text-teal-800 bg-teal-50 border border-teal-200 hover:bg-teal-100 rounded-lg shrink-0 cursor-pointer"
            >
              <Camera className="w-4 h-4" />
            </button>
          </div>
          <select
            value={categoryFilter}
            onChange={(e) => setCategoryFilter(e.target.value)}
            className="px-3 py-2 text-sm bg-slate-50 border border-slate-200 rounded-lg"
          >
            <option value="all">All Categories</option>
            {categories.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
          <select
            value={photoFilter}
            onChange={(e) => setPhotoFilter(e.target.value as 'all' | 'with_photo' | 'missing')}
            className="px-3 py-2 text-sm bg-slate-50 border border-slate-200 rounded-lg"
          >
            <option value="all">All Photos</option>
            <option value="with_photo">Has Photo</option>
            <option value="missing">Missing Photo ({missingPhotoCount})</option>
          </select>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {products.length > 0 && (
            <button
              type="button"
              onClick={() => setShowBulkImages(true)}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-teal-800 bg-teal-50 border border-teal-200 hover:bg-teal-100 rounded-lg transition-colors whitespace-nowrap cursor-pointer"
            >
              <Images className="w-3.5 h-3.5" />
              <span>
                {lang === 'my'
                  ? `ပုံအစုလိုက်${missingPhotoCount > 0 ? ` (${missingPhotoCount})` : ''}`
                  : `Bulk Images${missingPhotoCount > 0 ? ` (${missingPhotoCount})` : ''}`}
              </span>
            </button>
          )}
          {onOpenBarcodes && (
            <button
              onClick={onOpenBarcodes}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-teal-800 bg-teal-50 border border-teal-200 hover:bg-teal-100 rounded-lg transition-colors whitespace-nowrap cursor-pointer"
            >
              <ScanBarcode className="w-3.5 h-3.5" />
              <span>{lang === 'my' ? 'Barcode ထုတ်' : 'Barcodes'}</span>
            </button>
          )}
          {!readOnly && (
            <button
              onClick={() => setShowCatModal(true)}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg transition-colors whitespace-nowrap cursor-pointer"
            >
              <FolderPlus className="w-3.5 h-3.5" />
              <span>Categories</span>
            </button>
          )}
          <button
            onClick={() =>
              exportToCsv(
                'akt_a_ss-products.csv',
                [
                  'SKU',
                  'Barcode',
                  'Name',
                  'Brand',
                  'Category',
                  'Unit',
                  'Cost',
                  'Retail',
                  'Wholesale',
                  'Stock',
                  'Min Stock',
                  'Batch No',
                  'Mfg Date',
                  'Expiry Date',
                  'Location',
                  'Supplier',
                  'Description',
                ],
                filtered.map((p) => [
                  p.sku,
                  p.barcode ?? '',
                  p.name,
                  p.brand ?? '',
                  catLookup(p.categoryId),
                  p.unit,
                  p.lastCost,
                  p.retailPrice,
                  p.wholesalePrice,
                  p.stock,
                  p.minStock,
                  p.batchNo ?? '',
                  p.mfgDate ?? '',
                  p.expiryDate ?? '',
                  p.location ?? '',
                  p.supplierName ?? '',
                  p.description ?? '',
                ]),
              )
            }
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg transition-colors whitespace-nowrap cursor-pointer"
          >
            <Download className="w-3.5 h-3.5" />
            <span>{t(lang, 'common.exportCsv')}</span>
          </button>
          {!readOnly && onOpenBatchImport && (
            <button
              onClick={onOpenBatchImport}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-teal-800 bg-teal-50 border border-teal-200 hover:bg-teal-100 rounded-lg transition-colors whitespace-nowrap cursor-pointer"
            >
              <Upload className="w-3.5 h-3.5" />
              <span>Batch Import</span>
            </button>
          )}
          {!readOnly && (
            <button
              onClick={openNew}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-lg transition-colors whitespace-nowrap cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Add Product</span>
            </button>
          )}
        </div>
      </div>

      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        {filtered.length === 0 ? (
          <div className="py-16 px-4 text-center space-y-3">
            <ImagePlus className="w-8 h-8 text-slate-300 mx-auto" />
            <div className="text-sm font-medium text-slate-900">No products found</div>
            <p className="text-xs text-slate-500">
              {products.length === 0
                ? 'Create your first SKU or load 6 ready-to-sell sample products to explore.'
                : 'No products match the current search or category filter.'}
            </p>
            {!readOnly && products.length === 0 && onSeedSample && (
              <div className="flex flex-col items-center gap-2 pt-1">
                <button
                  type="button"
                  disabled={seedingSample}
                  onClick={async () => {
                    setSeedingSample(true);
                    setSeedSampleErr(null);
                    try {
                      await onSeedSample();
                    } catch (err) {
                      let msg = err instanceof Error ? err.message : 'Could not load sample data.';
                      try {
                        const parsed = JSON.parse(msg);
                        if (parsed?.error) msg = String(parsed.error);
                      } catch {
                        // keep raw
                      }
                      setSeedSampleErr(msg);
                    } finally {
                      setSeedingSample(false);
                    }
                  }}
                  className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 disabled:opacity-60 rounded-lg cursor-pointer"
                >
                  <Database className="w-3.5 h-3.5" />
                  <span>{seedingSample ? 'Loading...' : t(lang, 'dash.loadSample')}</span>
                </button>
                {seedSampleErr && (
                  <p className="text-xs text-red-600 max-w-md">{seedSampleErr}</p>
                )}
              </div>
            )}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-medium text-slate-500">
                  <th className="text-left px-4 py-2.5">Product</th>
                  <th className="text-left px-4 py-2.5">SKU</th>
                  <th className="text-left px-4 py-2.5">Category</th>
                  <th className="text-left px-4 py-2.5">Batch / Expire</th>
                  <th className="text-right px-4 py-2.5">Last Cost</th>
                  <th className="text-right px-4 py-2.5">Retail</th>
                  <th className="text-right px-4 py-2.5">Wholesale</th>
                  <th className="text-right px-4 py-2.5">Stock</th>
                  <th className="text-right px-4 py-2.5">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {filtered.map((p) => (
                  <tr key={p.id} className="hover:bg-slate-50/70">
                    <td className="px-4 py-2.5">
                      <div className="flex items-center gap-3">
                        <div className="relative w-10 h-10 rounded-lg bg-slate-100 overflow-hidden flex items-center justify-center shrink-0">
                          <ProductImage
                            product={p}
                            localSrc={localImages[p.id]}
                            iconClassName="w-4 h-4 text-slate-300"
                          />
                        </div>
                        <div className="min-w-0">
                          <div className="text-xs font-medium text-slate-900 truncate">{p.name}</div>
                          {p.nameMm && (
                            <div className="text-[11px] text-slate-500 truncate">{p.nameMm}</div>
                          )}
                          {localImages[p.id] && (
                            <div className="text-[10px] text-teal-700">Local photo</div>
                          )}
                        </div>
                      </div>
                    </td>
                    <td className="px-4 py-2.5 font-mono text-xs text-slate-600">{p.sku}</td>
                    <td className="px-4 py-2.5 text-xs text-slate-600">
                      <div>{catLookup(p.categoryId)}</div>
                      {p.brand && <div className="text-[10px] text-slate-400">{p.brand}</div>}
                    </td>
                    <td className="px-4 py-2.5 text-xs">
                      {(() => {
                        const status = getExpiryStatus(p.expiryDate, store.expiryAlertDays ?? 30);
                        const days = getDaysUntilExpiry(p.expiryDate);
                        if (!p.expiryDate && !p.batchNo) {
                          return <span className="text-slate-300">—</span>;
                        }
                        return (
                          <div className="space-y-0.5">
                            {p.batchNo && (
                              <div className="font-mono text-[10px] text-slate-500">{p.batchNo}</div>
                            )}
                            {p.expiryDate && (
                              <span
                                className={`inline-block font-mono text-[10px] px-1.5 py-0.5 rounded border ${
                                  status === 'expired'
                                    ? 'bg-red-50 text-red-700 border-red-200 font-semibold'
                                    : status === 'expiring_soon'
                                      ? 'bg-amber-50 text-amber-800 border-amber-200 font-semibold'
                                      : 'bg-slate-50 text-slate-600 border-slate-200'
                                }`}
                              >
                                {p.expiryDate}
                                {status === 'expired'
                                  ? ' · EXPIRED'
                                  : status === 'expiring_soon' && days !== null
                                    ? ` · ${days}d`
                                    : ''}
                              </span>
                            )}
                          </div>
                        );
                      })()}
                    </td>
                    <td className="px-4 py-2.5 text-right font-mono text-xs tabular-nums text-slate-600">
                      {formatMoney(p.lastCost, store.currency)}
                    </td>
                    <td className="px-4 py-2.5 text-right font-mono text-xs tabular-nums font-medium text-slate-900">
                      {formatMoney(p.retailPrice, store.currency)}
                    </td>
                    <td className="px-4 py-2.5 text-right font-mono text-xs tabular-nums text-slate-600">
                      {formatMoney(p.wholesalePrice, store.currency)}
                    </td>
                    <td
                      className={`px-4 py-2.5 text-right font-mono text-xs tabular-nums font-medium ${
                        p.stock <= 0
                          ? 'text-red-700'
                          : p.stock <= p.minStock
                            ? 'text-amber-700'
                            : 'text-slate-900'
                      }`}
                    >
                      {formatNumber(p.stock)} {p.unit}
                    </td>
                    <td className="px-4 py-2.5 text-right">
                      <div className="inline-flex items-center gap-1">
                        <label
                          title={lang === 'my' ? 'ပုံတင်မည် (Local သာ)' : 'Upload local photo (never sent to server)'}
                          className="p-1.5 text-teal-700 hover:bg-teal-50 rounded cursor-pointer"
                        >
                          <ImagePlus className="w-3.5 h-3.5" />
                          <input
                            type="file"
                            accept="image/*"
                            onChange={(e) => {
                              void handleQuickLocalUpload(p.id, e.target.files?.[0]);
                              e.target.value = '';
                            }}
                            className="hidden"
                          />
                        </label>
                        {localImages[p.id] && (
                          <button
                            type="button"
                            onClick={() => void removeImage(p.id)}
                            title="Remove local photo"
                            className="p-1.5 text-slate-400 hover:text-amber-700 rounded cursor-pointer"
                          >
                            <X className="w-3.5 h-3.5" />
                          </button>
                        )}
                        {!readOnly && (
                          <>
                            <button
                              onClick={() => openEdit(p)}
                              aria-label="Edit product"
                              className="p-1.5 text-slate-500 hover:text-slate-900 rounded cursor-pointer"
                            >
                              <Pencil className="w-3.5 h-3.5" />
                            </button>
                            <button
                              onClick={async () => {
                                const check = await confirmAction({
                                  severity: 'critical',
                                  title: `Delete Product: ${p.name}`,
                                  description: 'Removing this product hides it permanently from POS and catalog lists. Past invoices keep their historical record.',
                                  target: `${p.name} (${p.sku})`,
                                  action: 'DELETE_PRODUCT',
                                  entity: 'product',
                                  storeId: store.id,
                                  beforeAfter: `stock=${p.stock} ${p.unit}, retail=${p.retailPrice} → DELETED`,
                                  confirmLabel: 'Delete Product',
                                });
                                if (!check.confirmed) return;
                                void removeProduct(store.id, p);
                              }}
                              aria-label="Delete product"
                              className="p-1.5 text-slate-400 hover:text-red-700 rounded cursor-pointer"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Product Modal */}
      {showProductModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
          <form
            onSubmit={handleSave}
            className="bg-white border border-slate-200 rounded-xl w-full max-w-lg max-h-[90vh] flex flex-col overflow-hidden"
          >
            <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between">
              <h3 className="text-sm font-semibold text-slate-900">
                {editing ? 'Edit Product' : 'Add Product'}
              </h3>
              <button
                type="button"
                onClick={() => setShowProductModal(false)}
                className="p-1 text-slate-500 hover:text-slate-900 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-5 overflow-y-auto grid grid-cols-2 gap-3.5 text-xs">
              <div className="col-span-2 sm:col-span-1">
                <label className="block text-slate-600 mb-1">SKU *</label>
                <input
                  required
                  value={form.sku}
                  onChange={(e) => setForm({ ...form, sku: e.target.value })}
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg font-mono"
                />
              </div>
              <div className="col-span-2 sm:col-span-1">
                <label className="block text-slate-600 mb-1">Barcode</label>
                <div className="flex items-center gap-1.5">
                  <input
                    value={form.barcode}
                    onChange={(e) => setForm({ ...form, barcode: e.target.value })}
                    className="flex-1 min-w-0 px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg font-mono"
                  />
                  <button
                    type="button"
                    onClick={() => setCameraTarget('form')}
                    title={lang === 'my' ? 'Camera ဖြင့် Barcode ဖတ်ထည့်မည်' : 'Scan barcode with camera'}
                    className="p-2 text-teal-800 bg-teal-50 border border-teal-200 hover:bg-teal-100 rounded-lg shrink-0 cursor-pointer"
                  >
                    <Camera className="w-4 h-4" />
                  </button>
                </div>
              </div>
              <div className="col-span-2">
                <label className="block text-slate-600 mb-1">Product Name (English) *</label>
                <input
                  required
                  value={form.name}
                  onChange={(e) => setForm({ ...form, name: e.target.value })}
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg"
                />
              </div>
              <div className="col-span-2">
                <label className="block text-slate-600 mb-1">Product Name (Myanmar)</label>
                <input
                  value={form.nameMm}
                  onChange={(e) => setForm({ ...form, nameMm: e.target.value })}
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg"
                />
              </div>
              <div>
                <label className="block text-slate-600 mb-1">Category *</label>
                <select
                  value={form.categoryId}
                  onChange={(e) => setForm({ ...form, categoryId: e.target.value })}
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg"
                >
                  {categories.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-slate-600 mb-1">Unit *</label>
                <select
                  value={customUnitMode ? '__custom__' : form.unit}
                  onChange={(e) => {
                    if (e.target.value === '__custom__') {
                      setCustomUnitMode(true);
                      if (isPresetUnit(form.unit)) setForm({ ...form, unit: '' });
                    } else {
                      setCustomUnitMode(false);
                      setForm({ ...form, unit: e.target.value });
                    }
                  }}
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg"
                >
                  {PRODUCT_UNIT_GROUPS.map((group) => (
                    <optgroup
                      key={group.id}
                      label={lang === 'my' ? `${group.labelMm} (${group.label})` : group.label}
                    >
                      {group.options.map((u) => (
                        <option key={u.value} value={u.value}>
                          {u.value} — {lang === 'my' ? `${u.labelMm} (${u.label})` : `${u.label} (${u.labelMm})`}
                        </option>
                      ))}
                    </optgroup>
                  ))}
                  <option value="__custom__">
                    {lang === 'my' ? 'အခြား ယူနစ် ထည့်ရန် (Custom)' : 'Custom unit...'}
                  </option>
                </select>
                {customUnitMode && (
                  <input
                    required
                    maxLength={32}
                    value={form.unit}
                    onChange={(e) => setForm({ ...form, unit: e.target.value })}
                    placeholder="e.g. carton-24, bundle-10"
                    className="mt-1.5 w-full px-3 py-1.5 bg-white border border-slate-300 rounded-lg text-xs"
                  />
                )}
              </div>
              <div>
                <label className="block text-slate-600 mb-1">Cost Price *</label>
                <input
                  type="number"
                  min={0}
                  required
                  value={form.lastCost}
                  onChange={(e) => setForm({ ...form, lastCost: Number(e.target.value) || 0 })}
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg font-mono"
                />
              </div>
              <div>
                <label className="block text-slate-600 mb-1">Retail Price *</label>
                <input
                  type="number"
                  min={0}
                  required
                  value={form.retailPrice}
                  onChange={(e) => setForm({ ...form, retailPrice: Number(e.target.value) || 0 })}
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg font-mono"
                />
              </div>
              <div>
                <label className="block text-slate-600 mb-1">Wholesale Price *</label>
                <input
                  type="number"
                  min={0}
                  required
                  value={form.wholesalePrice}
                  onChange={(e) =>
                    setForm({ ...form, wholesalePrice: Number(e.target.value) || 0 })
                  }
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg font-mono"
                />
              </div>
              <div>
                <label className="block text-slate-600 mb-1">Min Stock Alert</label>
                <input
                  type="number"
                  min={0}
                  value={form.minStock}
                  onChange={(e) => setForm({ ...form, minStock: Number(e.target.value) || 0 })}
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg font-mono"
                />
              </div>
              {!editing && (
                <div className="col-span-2">
                  <label className="block text-slate-600 mb-1">
                    Opening Stock Quantity (creates initial FIFO/FEFO lot)
                  </label>
                  <input
                    type="number"
                    min={0}
                    value={form.initialStock}
                    onChange={(e) =>
                      setForm({ ...form, initialStock: Number(e.target.value) || 0 })
                    }
                    className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg font-mono"
                  />
                </div>
              )}
              <div>
                <label className="block text-slate-600 mb-1">Brand</label>
                <input
                  value={form.brand}
                  onChange={(e) => setForm({ ...form, brand: e.target.value })}
                  placeholder="Optional brand"
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg"
                />
              </div>
              <div>
                <label className="block text-slate-600 mb-1">Batch / Lot No</label>
                <input
                  value={form.batchNo}
                  onChange={(e) => setForm({ ...form, batchNo: e.target.value })}
                  placeholder="e.g. BATCH-2026-01"
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg font-mono"
                />
              </div>
              <div>
                <label className="block text-slate-600 mb-1">
                  {lang === 'my' ? 'ထုတ်လုပ်ရက် (Mfg Date)' : 'Mfg Date'}
                </label>
                <input
                  type="date"
                  value={form.mfgDate}
                  onChange={(e) => setForm({ ...form, mfgDate: e.target.value })}
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg font-mono"
                />
              </div>
              <div>
                <label className="block text-slate-600 mb-1">
                  {lang === 'my' ? 'သက်တမ်းကုန်ရက် (Expire Date)' : 'Expiry Date'}
                </label>
                <input
                  type="date"
                  value={form.expiryDate}
                  onChange={(e) => setForm({ ...form, expiryDate: e.target.value })}
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg font-mono"
                />
              </div>
              <div>
                <label className="block text-slate-600 mb-1">Shelf / Rack Location</label>
                <input
                  value={form.location}
                  onChange={(e) => setForm({ ...form, location: e.target.value })}
                  placeholder="e.g. Aisle 2 · Shelf B"
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg"
                />
              </div>
              <div>
                <label className="block text-slate-600 mb-1">Supplier</label>
                <input
                  value={form.supplierName}
                  onChange={(e) => setForm({ ...form, supplierName: e.target.value })}
                  placeholder="Optional supplier name"
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg"
                />
              </div>
              <div className="col-span-2">
                <label className="block text-slate-600 mb-1">Description / Note</label>
                <input
                  value={form.description}
                  onChange={(e) => setForm({ ...form, description: e.target.value })}
                  placeholder="Short product note..."
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg"
                />
              </div>
              <div className="col-span-2 space-y-2">
                <label className="block text-slate-600">
                  {lang === 'my'
                    ? 'ကုန်ပစ္စည်းပုံ တင်ရန် (ဤစက်ထဲ Local သာ သိမ်းမည် — Server ပေါ်မတင်ပါ)'
                    : 'Local Product Photo (Saved on this device only — never uploaded to server)'}
                </label>
                <div className="flex items-center gap-3 p-3 bg-slate-50 border border-slate-200 rounded-lg">
                  <div className="w-14 h-14 rounded-lg bg-white border border-slate-200 overflow-hidden flex items-center justify-center shrink-0">
                    {pendingPreviewUrl || (editing && localImages[editing.id]) || form.imageUrl ? (
                      <img
                        src={pendingPreviewUrl || (editing ? localImages[editing.id] : '') || form.imageUrl}
                        alt="Preview"
                        className="w-full h-full object-cover"
                      />
                    ) : (
                      <ImagePlus className="w-5 h-5 text-slate-300" />
                    )}
                  </div>
                  <div className="flex flex-col gap-1.5">
                    <label className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-teal-800 bg-teal-50 border border-teal-200 hover:bg-teal-100 rounded-lg cursor-pointer w-fit">
                      <ImagePlus className="w-3.5 h-3.5" />
                      <span>{lang === 'my' ? 'ပုံရွေးမည် (Local)' : 'Choose Image (Local)'}</span>
                      <input
                        type="file"
                        accept="image/*"
                        onChange={(e) => {
                          const file = e.target.files?.[0];
                          if (!file) return;
                          if (!file.type.startsWith('image/')) {
                            setImageError('Please select a valid image file.');
                            return;
                          }
                          setPendingImageFile(file);
                          setPendingPreviewUrl(URL.createObjectURL(file));
                          e.target.value = '';
                        }}
                        className="hidden"
                      />
                    </label>
                    <span className="text-[10px] text-slate-500">
                      {pendingImageFile
                        ? `Ready to save locally: ${pendingImageFile.name}`
                        : editing && localImages[editing.id]
                          ? 'Local image saved on this device.'
                          : 'PNG / JPG / WebP — compressed and stored in browser IndexedDB.'}
                    </span>
                  </div>
                </div>
              </div>
            </div>
            <div className="px-5 py-3.5 border-t border-slate-200 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowProductModal(false)}
                className="px-4 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-lg cursor-pointer"
              >
                {t(lang, 'common.cancel')}
              </button>
              <button
                type="submit"
                disabled={saving}
                className="px-4 py-2 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-lg cursor-pointer disabled:opacity-60"
              >
                {saving ? 'Saving...' : t(lang, 'common.save')}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Categories Modal */}
      {showCatModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
          <div className="bg-white border border-slate-200 rounded-xl w-full max-w-md overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between">
              <h3 className="text-sm font-semibold text-slate-900">Manage Categories</h3>
              <button
                onClick={() => setShowCatModal(false)}
                className="p-1 text-slate-500 hover:text-slate-900 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-5 space-y-4">
              <form onSubmit={handleAddCategory} className="space-y-2">
                <input
                  required
                  value={catName}
                  onChange={(e) => setCatName(e.target.value)}
                  placeholder="Category name (English)"
                  className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-lg"
                />
                <div className="flex gap-2">
                  <input
                    value={catNameMm}
                    onChange={(e) => setCatNameMm(e.target.value)}
                    placeholder="Myanmar label (optional)"
                    className="flex-1 px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-lg"
                  />
                  <button
                    type="submit"
                    className="px-4 py-2 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-lg cursor-pointer"
                  >
                    Add
                  </button>
                </div>
              </form>

              <div className="divide-y divide-slate-100 max-h-60 overflow-y-auto border-t border-slate-200 pt-2">
                {categories.map((c) => (
                  <div key={c.id} className="py-2 flex items-center justify-between text-xs">
                    <div>
                      <div className="font-medium text-slate-900">{c.name}</div>
                      {c.nameMm && <div className="text-slate-500">{c.nameMm}</div>}
                    </div>
                    {categories.length > 1 && (
                      <button
                        onClick={async () => {
                          const check = await confirmAction({
                            severity: 'critical',
                            title: `Delete Category: ${c.name}`,
                            description: 'Removing this category affects product filtering and grouping across catalog and reports.',
                            target: c.name,
                            action: 'DELETE_CATEGORY',
                            entity: 'category',
                            storeId: store.id,
                            requireKeyword: 'DELETE',
                            confirmLabel: 'Delete Category',
                          });
                          if (!check.confirmed) return;
                          void removeCategory(store.id, c.id);
                        }}
                        className="p-1 text-slate-400 hover:text-red-700 cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      )}
      {cameraTarget && (
        <CameraBarcodeScannerModal
          mode="single"
          lang={lang}
          title={
            cameraTarget === 'form'
              ? lang === 'my'
                ? 'Barcode ထည့်သွင်းရန် Scan ဖတ်ပါ'
                : 'Scan Product Barcode'
              : lang === 'my'
                ? 'ပစ္စည်းရှာရန် Camera Scan'
                : 'Scan to Search Product'
          }
          onScan={(code) => {
            if (cameraTarget === 'form') {
              setForm((prev) => ({ ...prev, barcode: code }));
            } else {
              setSearch(code);
            }
            return { code, message: code, status: 'ok' };
          }}
          onClose={() => setCameraTarget(null)}
        />
      )}
      {showBulkImages && (
        <BulkImageUploadModal
          store={store}
          products={products}
          categories={categories}
          localImages={localImages}
          lang={lang}
          onClose={() => setShowBulkImages(false)}
        />
      )}
    </div>
  );
}
