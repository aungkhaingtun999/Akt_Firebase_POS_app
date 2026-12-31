import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  FolderOpen,
  HardDrive,
  ImagePlus,
  Images,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import {
  IMAGE_SIZE_PRESETS,
  buildImageNamingGuideRows,
  classifyBulkImageItem,
  computeCatalogPhotoCoverage,
  computeProductConflictMap,
  formatFileSize,
  formatMatchMethodLabel,
  isSupportedImageFile,
  matchImageFileToProduct,
  suggestImageFilename,
  type BulkImageQueueItem,
  type BulkImageRowStatus,
  type ImageSizePreset,
} from '../lib/bulkImages';
import { exportToCsv } from '../lib/format';
import {
  exportLocalMediaBundle,
  saveLocalProductImagesBatch,
  type BatchImageUploadResult,
} from '../lib/localMediaStore';
import type { Category, LanguageCode, Product, StoreSettings } from '../types/erp';

type ReviewFilter = 'all' | 'ready' | 'conflict' | 'unmatched' | 'missing';

interface BulkImageUploadModalProps {
  store: StoreSettings;
  products: Product[];
  categories: Category[];
  localImages: Record<string, string>;
  lang: LanguageCode;
  onClose: () => void;
}

function makeQueueId(): string {
  return `img_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

export function BulkImageUploadModal({
  store,
  products,
  categories,
  localImages,
  lang,
  onClose,
}: BulkImageUploadModalProps) {
  const isMy = lang === 'my';
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const folderInputRef = useRef<HTMLInputElement | null>(null);
  const previewUrlsRef = useRef<Set<string>>(new Set());

  const [queue, setQueue] = useState<BulkImageQueueItem[]>([]);
  const [filter, setFilter] = useState<ReviewFilter>('all');
  const [sizePreset, setSizePreset] = useState<ImageSizePreset>('standard');
  const [overwriteExisting, setOverwriteExisting] = useState(false);
  const [isDragging, setIsDragging] = useState(false);
  const [ignoredNotice, setIgnoredNotice] = useState('');
  const [uploading, setUploading] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number; fileName: string } | null>(
    null,
  );
  const [result, setResult] = useState<BatchImageUploadResult | null>(null);
  const [backingUp, setBackingUp] = useState(false);
  const [backupNotice, setBackupNotice] = useState('');

  // Revoke any remaining blob preview URLs on unmount
  useEffect(() => {
    const urls = previewUrlsRef.current;
    return () => {
      for (const u of urls) URL.revokeObjectURL(u);
      urls.clear();
    };
  }, []);

  const productsById = useMemo(
    () => new Map(products.map((p) => [p.id, p])),
    [products],
  );
  const categoryNameMap = useMemo(
    () => new Map(categories.map((c) => [c.id, c.name])),
    [categories],
  );
  const groupedProducts = useMemo(() => {
    const groups = new Map<string, Product[]>();
    for (const p of [...products].sort((a, b) => a.name.localeCompare(b.name))) {
      const catLabel = categoryNameMap.get(p.categoryId) ?? 'General';
      const arr = groups.get(catLabel);
      if (arr) arr.push(p);
      else groups.set(catLabel, [p]);
    }
    return [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  }, [products, categoryNameMap]);

  const coverage = useMemo(
    () => computeCatalogPhotoCoverage(products, localImages),
    [products, localImages],
  );

  const missingProducts = useMemo(
    () =>
      products
        .filter((p) => !localImages[p.id] && !p.imageUrl)
        .sort((a, b) => {
          const ca = categoryNameMap.get(a.categoryId) ?? 'General';
          const cb = categoryNameMap.get(b.categoryId) ?? 'General';
          return ca.localeCompare(cb) || a.sku.localeCompare(b.sku);
        }),
    [products, localImages, categoryNameMap],
  );

  const conflictMap = useMemo(() => computeProductConflictMap(queue), [queue]);

  const rowStatuses = useMemo(() => {
    const map = new Map<string, BulkImageRowStatus>();
    for (const item of queue) {
      map.set(
        item.id,
        classifyBulkImageItem(item, conflictMap, localImages, productsById, overwriteExisting),
      );
    }
    return map;
  }, [queue, conflictMap, localImages, productsById, overwriteExisting]);

  const stats = useMemo(() => {
    let readyNew = 0;
    let replace = 0;
    let skipExisting = 0;
    let conflict = 0;
    let unmatched = 0;
    let skipped = 0;
    for (const item of queue) {
      const st = rowStatuses.get(item.id);
      if (st === 'ready') readyNew += 1;
      else if (st === 'replace') replace += 1;
      else if (st === 'skip_existing') skipExisting += 1;
      else if (st === 'conflict') conflict += 1;
      else if (st === 'unmatched') unmatched += 1;
      else skipped += 1;
    }
    return {
      total: queue.length,
      readyToSave: readyNew + replace,
      readyNew,
      replace,
      skipExisting,
      conflict,
      unmatched,
      skipped,
    };
  }, [queue, rowStatuses]);

  const visibleQueue = useMemo(() => {
    if (filter === 'all') return queue;
    if (filter === 'ready') {
      return queue.filter((i) => {
        const st = rowStatuses.get(i.id);
        return st === 'ready' || st === 'replace';
      });
    }
    if (filter === 'conflict') {
      return queue.filter((i) => rowStatuses.get(i.id) === 'conflict');
    }
    if (filter === 'unmatched') {
      return queue.filter((i) => rowStatuses.get(i.id) === 'unmatched');
    }
    return [];
  }, [queue, filter, rowStatuses]);

  const ingestFiles = (rawList: FileList | File[]) => {
    const files = Array.from(rawList);
    if (files.length === 0) return;
    setResult(null);
    setBackupNotice('');

    const added: BulkImageQueueItem[] = [];
    let ignoredCount = 0;
    let tooLargeCount = 0;

    for (const file of files) {
      if (!isSupportedImageFile(file)) {
        ignoredCount += 1;
        continue;
      }
      if (file.size > 12 * 1024 * 1024) {
        tooLargeCount += 1;
        continue;
      }
      const previewUrl = URL.createObjectURL(file);
      previewUrlsRef.current.add(previewUrl);
      const relativePath =
        (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name;
      const match = matchImageFileToProduct(file.name, products);
      added.push({
        id: makeQueueId(),
        file,
        fileName: file.name,
        relativePath,
        fileSize: file.size,
        previewUrl,
        productId: match.productId,
        matchMethod: match.method,
        confidence: match.confidence,
        skip: false,
      });
    }

    const notices: string[] = [];
    if (ignoredCount > 0) {
      notices.push(`${ignoredCount} non-image file(s) skipped`);
    }
    if (tooLargeCount > 0) {
      notices.push(`${tooLargeCount} image(s) exceeded 12 MB limit`);
    }
    setIgnoredNotice(notices.join(' · '));

    if (added.length > 0) {
      setQueue((prev) => [...prev, ...added]);
      if (filter === 'missing') setFilter('all');
    }
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
    if (e.dataTransfer.files?.length) {
      ingestFiles(e.dataTransfer.files);
    }
  };

  const handleAssignProduct = (itemId: string, nextProductId: string) => {
    setQueue((prev) =>
      prev.map((item) => {
        if (item.id !== itemId) return item;
        if (!nextProductId) {
          return {
            ...item,
            productId: null,
            matchMethod: 'none',
            confidence: 0,
            skip: false,
          };
        }
        return {
          ...item,
          productId: nextProductId,
          matchMethod: 'manual',
          confidence: 1,
          skip: false,
        };
      }),
    );
  };

  const handlePickConflictWinner = (winnerId: string, productId: string) => {
    setQueue((prev) =>
      prev.map((item) => {
        if (item.productId !== productId) return item;
        return {
          ...item,
          skip: item.id !== winnerId,
          selectedWinner: item.id === winnerId,
        };
      }),
    );
  };

  const handleRemoveItem = (itemId: string) => {
    setQueue((prev) => {
      const target = prev.find((i) => i.id === itemId);
      if (target) {
        URL.revokeObjectURL(target.previewUrl);
        previewUrlsRef.current.delete(target.previewUrl);
      }
      return prev.filter((i) => i.id !== itemId);
    });
  };

  const handleClearQueue = () => {
    for (const item of queue) {
      URL.revokeObjectURL(item.previewUrl);
      previewUrlsRef.current.delete(item.previewUrl);
    }
    setQueue([]);
    setIgnoredNotice('');
    setResult(null);
    setProgress(null);
  };

  const handleDownloadNamingGuide = () => {
    const { headers, rows } = buildImageNamingGuideRows(products, categories, localImages);
    exportToCsv(`${store.name.toLowerCase().replace(/[^a-z0-9]+/g, '-') || 'store'}-image-naming-guide.csv`, headers, rows);
  };

  const handleSaveBatch = async () => {
    const toSave = queue.filter((item) => {
      const st = rowStatuses.get(item.id);
      return st === 'ready' || st === 'replace';
    });
    if (toSave.length === 0) return;

    setUploading(true);
    setResult(null);
    setBackupNotice('');
    const preset = IMAGE_SIZE_PRESETS[sizePreset];
    try {
      const uploadResult = await saveLocalProductImagesBatch(
        store.id,
        toSave.map((item) => ({ productId: item.productId as string, file: item.file })),
        {
          maxDim: preset.maxDim,
          quality: preset.quality,
          onProgress: (done, total, fileName) => setProgress({ done, total, fileName }),
        },
      );
      setResult(uploadResult);
      // Remove successfully saved items from queue so user can easily review any remaining/failed ones
      const failedIds = new Set(uploadResult.failed.map((f) => f.productId));
      setQueue((prev) => {
        const remaining: BulkImageQueueItem[] = [];
        for (const item of prev) {
          const st = rowStatuses.get(item.id);
          const wasSaved = (st === 'ready' || st === 'replace') && item.productId && !failedIds.has(item.productId);
          if (wasSaved) {
            URL.revokeObjectURL(item.previewUrl);
            previewUrlsRef.current.delete(item.previewUrl);
          } else {
            remaining.push(item);
          }
        }
        return remaining;
      });
    } catch (err) {
      setResult({
        saved: 0,
        failed: [
          {
            productId: '',
            fileName: 'Batch',
            error: err instanceof Error ? err.message : 'Failed to save images locally.',
          },
        ],
        totalCompressedBytes: 0,
      });
    } finally {
      setUploading(false);
    }
  };

  const handleBackupPhotos = async () => {
    setBackingUp(true);
    setBackupNotice('');
    try {
      const bundle = await exportLocalMediaBundle(store.id);
      const blob = new Blob([JSON.stringify(bundle)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      const slug = store.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'store';
      a.download = `${slug}-product-photos-backup.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      setBackupNotice(`Backed up ${bundle.images.length} photo(s) locally.`);
    } catch {
      setBackupNotice('Could not export local photos backup.');
    } finally {
      setBackingUp(false);
    }
  };

  const renderStatusBadge = (item: BulkImageQueueItem, status: BulkImageRowStatus) => {
    if (status === 'conflict') {
      return (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-medium bg-red-50 text-red-700 border border-red-200 rounded">
          <AlertTriangle className="w-3 h-3" />
          Duplicate
        </span>
      );
    }
    if (status === 'unmatched') {
      return (
        <span className="inline-flex items-center px-2 py-0.5 text-[10px] font-medium bg-amber-50 text-amber-800 border border-amber-200 rounded">
          Unmatched
        </span>
      );
    }
    if (status === 'skipped') {
      return (
        <span className="inline-flex items-center px-2 py-0.5 text-[10px] font-medium bg-slate-100 text-slate-500 border border-slate-200 rounded">
          Skipped
        </span>
      );
    }
    if (status === 'skip_existing') {
      return (
        <span className="inline-flex items-center px-2 py-0.5 text-[10px] font-medium bg-slate-100 text-slate-600 border border-slate-200 rounded">
          Has Photo (Skipped)
        </span>
      );
    }
    return (
      <div className="flex flex-wrap items-center gap-1">
        <span className="inline-flex items-center px-2 py-0.5 text-[10px] font-medium bg-teal-50 text-teal-800 border border-teal-200 rounded">
          {formatMatchMethodLabel(item.matchMethod)}
        </span>
        {status === 'replace' && (
          <span className="inline-flex items-center px-1.5 py-0.5 text-[10px] font-medium bg-amber-50 text-amber-800 border border-amber-200 rounded">
            Replace
          </span>
        )}
      </div>
    );
  };

  return (
    <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-3 sm:p-4">
      <div className="bg-white border border-slate-200 rounded-xl w-full max-w-5xl max-h-[92vh] flex flex-col overflow-hidden shadow-xl">
        {/* Header */}
        <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-9 h-9 rounded-lg bg-teal-50 text-teal-700 flex items-center justify-center shrink-0">
              <Images className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <h2 className="text-sm font-semibold text-slate-900 truncate">
                {isMy ? 'ပစ္စည်းပုံများ အစုလိုက် ထည့်သွင်းရန် (Bulk Upload)' : 'Bulk Product Image Studio'}
              </h2>
              <p className="text-[11px] text-slate-500 flex items-center gap-1.5 truncate">
                <HardDrive className="w-3 h-3 text-teal-700 shrink-0" />
                <span>
                  {isMy
                    ? 'ဖိုင်အမည် (SKU / Barcode / အမည်) ဖြင့် အလိုအလျောက် တွဲချိတ်ပြီး ဤစက်ထဲတွင်သာ ချုံ့သိမ်းပါမည်။'
                    : 'Auto-matches filenames by SKU, barcode, or product name. Compressed & stored locally per store.'}
                </span>
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 text-slate-400 hover:text-slate-700 cursor-pointer shrink-0"
            aria-label="Close bulk image upload"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Scrollable body */}
        <div className="flex-1 overflow-y-auto p-5 space-y-4 text-xs">
          {/* Summary metrics */}
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg">
              <div className="text-[11px] text-slate-500">Catalog Photo Coverage</div>
              <div className="text-base font-semibold text-slate-900 font-mono tabular-nums mt-0.5">
                {coverage.withPhoto} / {coverage.total}{' '}
                <span className="text-xs font-normal text-slate-500">({coverage.coveragePct}%)</span>
              </div>
              <div className="h-1.5 bg-slate-200 rounded-full overflow-hidden mt-2">
                <div
                  className="h-full bg-teal-600 transition-all"
                  style={{ width: `${coverage.coveragePct}%` }}
                />
              </div>
            </div>
            <div className="p-3 bg-teal-50/60 border border-teal-200 rounded-lg">
              <div className="text-[11px] text-teal-800">Ready to Save</div>
              <div className="text-base font-semibold text-teal-900 font-mono tabular-nums mt-0.5">
                {stats.readyToSave}
              </div>
              <div className="text-[10px] text-teal-700 mt-1">
                {stats.readyNew} new · {stats.replace} replace
              </div>
            </div>
            <div
              className={`p-3 border rounded-lg ${
                stats.conflict > 0
                  ? 'bg-red-50/70 border-red-200 text-red-900'
                  : 'bg-slate-50 border-slate-200 text-slate-700'
              }`}
            >
              <div className="text-[11px] opacity-80">Duplicate Conflicts</div>
              <div className="text-base font-semibold font-mono tabular-nums mt-0.5">
                {stats.conflict}
              </div>
              <div className="text-[10px] opacity-75 mt-1">
                {stats.conflict > 0 ? 'Pick winner per product' : 'No conflicts'}
              </div>
            </div>
            <div
              className={`p-3 border rounded-lg ${
                stats.unmatched > 0
                  ? 'bg-amber-50/70 border-amber-200 text-amber-900'
                  : 'bg-slate-50 border-slate-200 text-slate-700'
              }`}
            >
              <div className="text-[11px] opacity-80">Unmatched Files</div>
              <div className="text-base font-semibold font-mono tabular-nums mt-0.5">
                {stats.unmatched}
              </div>
              <div className="text-[10px] opacity-75 mt-1">
                {stats.unmatched > 0 ? 'Assign manually below' : 'All files matched'}
              </div>
            </div>
          </div>

          {/* Dropzone & Controls */}
          <div
            onDragOver={(e) => {
              e.preventDefault();
              setIsDragging(true);
            }}
            onDragLeave={() => setIsDragging(false)}
            onDrop={handleDrop}
            className={`border-2 border-dashed rounded-xl p-5 text-center transition-colors ${
              isDragging
                ? 'border-teal-600 bg-teal-50/60'
                : 'border-slate-200 bg-slate-50/60'
            }`}
          >
            <ImagePlus className="w-7 h-7 text-teal-700 mx-auto" />
            <div className="text-sm font-medium text-slate-900 mt-2">
              {isMy
                ? 'ပုံဖိုင်များ သို့မဟုတ် ဖိုဒါတစ်ခုလုံး ဆွဲထည့်ပါ'
                : 'Drag & drop product images or an entire folder here'}
            </div>
            <p className="text-[11px] text-slate-500 mt-1 max-w-xl mx-auto">
              Name files by <span className="font-mono text-slate-700">SKU.jpg</span> (e.g.{' '}
              <span className="font-mono text-slate-700">NX-COF-02.jpg</span>), barcode (
              <span className="font-mono text-slate-700">885000100102.png</span>), or product name.
              PNG, JPG, WebP, GIF, AVIF up to 12 MB each.
            </p>
            <div className="flex flex-wrap items-center justify-center gap-2 mt-3.5">
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-lg cursor-pointer"
              >
                <Upload className="w-3.5 h-3.5" />
                <span>{isMy ? 'ပုံများ ရွေးမည်' : 'Select Images'}</span>
              </button>
              <button
                type="button"
                onClick={() => folderInputRef.current?.click()}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-teal-800 bg-white border border-teal-200 hover:bg-teal-50 rounded-lg cursor-pointer"
              >
                <FolderOpen className="w-3.5 h-3.5" />
                <span>{isMy ? 'ဖိုဒါတစ်ခုလုံး ရွေးမည်' : 'Select Folder'}</span>
              </button>
              <button
                type="button"
                onClick={handleDownloadNamingGuide}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg cursor-pointer"
              >
                <Download className="w-3.5 h-3.5" />
                <span>{isMy ? 'ဖိုင်အမည်ပေး Guide (CSV)' : 'Naming Guide CSV'}</span>
              </button>
            </div>

            <input
              ref={fileInputRef}
              type="file"
              accept="image/*"
              multiple
              className="hidden"
              onChange={(e) => {
                if (e.target.files) ingestFiles(e.target.files);
                e.target.value = '';
              }}
            />
            <input
              ref={folderInputRef}
              type="file"
              accept="image/*"
              multiple
              webkitdirectory=""
              className="hidden"
              onChange={(e) => {
                if (e.target.files) ingestFiles(e.target.files);
                e.target.value = '';
              }}
            />
          </div>

          {ignoredNotice && (
            <div className="p-2.5 bg-amber-50 border border-amber-200 text-amber-800 rounded-lg">
              {ignoredNotice}
            </div>
          )}

          {/* Compression & overwrite options */}
          <div className="flex flex-wrap items-center justify-between gap-3 p-3 bg-white border border-slate-200 rounded-lg">
            <div className="flex flex-wrap items-center gap-3">
              <label className="flex items-center gap-2 text-slate-700">
                <span className="font-medium">Photo Size:</span>
                <select
                  value={sizePreset}
                  onChange={(e) => setSizePreset(e.target.value as ImageSizePreset)}
                  className="px-2.5 py-1.5 text-xs bg-slate-50 border border-slate-200 rounded-lg"
                >
                  {(Object.keys(IMAGE_SIZE_PRESETS) as ImageSizePreset[]).map((k) => (
                    <option key={k} value={k}>
                      {isMy ? IMAGE_SIZE_PRESETS[k].labelMm : IMAGE_SIZE_PRESETS[k].label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="inline-flex items-center gap-2 text-slate-700 cursor-pointer">
                <input
                  type="checkbox"
                  checked={overwriteExisting}
                  onChange={(e) => setOverwriteExisting(e.target.checked)}
                  className="accent-teal-700"
                />
                <span>
                  {isMy
                    ? 'ရှိပြီးသား ပုံများကို အစားထိုးမည်'
                    : 'Replace existing product photos'}
                </span>
              </label>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={backingUp || coverage.withPhoto === 0}
                onClick={() => void handleBackupPhotos()}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-slate-50 border border-slate-200 hover:bg-slate-100 disabled:opacity-50 rounded-lg cursor-pointer"
              >
                <Download className="w-3.5 h-3.5" />
                <span>{backingUp ? 'Exporting...' : 'Backup Photos'}</span>
              </button>
              {queue.length > 0 && !uploading && (
                <button
                  type="button"
                  onClick={handleClearQueue}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs text-slate-500 hover:text-red-700 cursor-pointer"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  <span>Clear</span>
                </button>
              )}
            </div>
          </div>

          {backupNotice && (
            <div className="p-2.5 bg-teal-50 border border-teal-200 text-teal-800 rounded-lg">
              {backupNotice}
            </div>
          )}

          {/* Upload progress / completion result */}
          {uploading && progress && (
            <div className="p-3 bg-teal-50 border border-teal-200 rounded-lg space-y-1.5">
              <div className="flex items-center justify-between text-teal-900 font-medium">
                <span>
                  Compressing & saving {progress.done} / {progress.total}
                  {progress.fileName ? ` · ${progress.fileName}` : '...'}
                </span>
                <span className="font-mono tabular-nums">
                  {Math.round((progress.done / Math.max(1, progress.total)) * 100)}%
                </span>
              </div>
              <div className="h-2 bg-teal-100 rounded-full overflow-hidden">
                <div
                  className="h-full bg-teal-700 transition-all"
                  style={{ width: `${(progress.done / Math.max(1, progress.total)) * 100}%` }}
                />
              </div>
            </div>
          )}

          {result && (
            <div
              className={`p-3 border rounded-lg space-y-1.5 ${
                result.failed.length > 0
                  ? 'bg-amber-50 border-amber-200 text-amber-900'
                  : 'bg-emerald-50 border-emerald-200 text-emerald-900'
              }`}
            >
              <div className="flex items-center gap-2 font-medium">
                <CheckCircle2 className="w-4 h-4 shrink-0" />
                <span>
                  Saved {result.saved} product photo(s) locally ({formatFileSize(result.totalCompressedBytes)}{' '}
                  compressed).
                  {result.failed.length > 0 ? ` ${result.failed.length} failed.` : ' POS Terminal & Catalog updated immediately.'}
                </span>
              </div>
              {result.failed.length > 0 && (
                <ul className="list-disc list-inside text-[11px] space-y-0.5">
                  {result.failed.slice(0, 6).map((f, idx) => (
                    <li key={idx}>
                      {f.fileName}: {f.error}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}

          {/* Filter Tabs */}
          <div className="flex flex-wrap items-center gap-1.5 border-b border-slate-200 pb-2">
            {(
              [
                { id: 'all', label: `All Files (${stats.total})` },
                { id: 'ready', label: `Ready (${stats.readyToSave})` },
                { id: 'conflict', label: `Conflicts (${stats.conflict})` },
                { id: 'unmatched', label: `Unmatched (${stats.unmatched})` },
                { id: 'missing', label: `Missing Photos (${missingProducts.length})` },
              ] as { id: ReviewFilter; label: string }[]
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setFilter(tab.id)}
                className={`px-3 py-1.5 text-xs font-medium rounded-lg border transition-colors cursor-pointer ${
                  filter === tab.id
                    ? 'bg-teal-700 text-white border-teal-700'
                    : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-50'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>

          {/* Missing photos checklist */}
          {filter === 'missing' ? (
            missingProducts.length === 0 ? (
              <div className="py-10 text-center text-emerald-700 bg-emerald-50/50 border border-emerald-200 rounded-lg">
                Every product in your catalog already has a photo!
              </div>
            ) : (
              <div className="border border-slate-200 rounded-lg overflow-hidden">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="bg-slate-50 border-b border-slate-200 text-slate-500 font-medium">
                      <th className="text-left px-3 py-2">Category</th>
                      <th className="text-left px-3 py-2">SKU</th>
                      <th className="text-left px-3 py-2">Barcode</th>
                      <th className="text-left px-3 py-2">Product Name</th>
                      <th className="text-left px-3 py-2">Suggested Filename</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {missingProducts.map((p) => (
                      <tr key={p.id} className="hover:bg-slate-50/70">
                        <td className="px-3 py-2 text-slate-600">
                          {categoryNameMap.get(p.categoryId) ?? 'General'}
                        </td>
                        <td className="px-3 py-2 font-mono text-slate-800">{p.sku}</td>
                        <td className="px-3 py-2 font-mono text-slate-500">{p.barcode || '—'}</td>
                        <td className="px-3 py-2 font-medium text-slate-900">{p.name}</td>
                        <td className="px-3 py-2 font-mono text-teal-800">
                          {suggestImageFilename(p)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )
          ) : queue.length === 0 ? (
            <div className="py-10 text-center text-slate-400">
              Select images or a folder above to preview automatic SKU/barcode matching.
            </div>
          ) : visibleQueue.length === 0 ? (
            <div className="py-8 text-center text-slate-400">
              No files in this filter tab.
            </div>
          ) : (
            <div className="border border-slate-200 rounded-lg overflow-hidden">
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="bg-slate-50 border-b border-slate-200 text-slate-500 font-medium">
                      <th className="text-left px-3 py-2">Preview</th>
                      <th className="text-left px-3 py-2">File</th>
                      <th className="text-left px-3 py-2">Match</th>
                      <th className="text-left px-3 py-2">Assigned Product</th>
                      <th className="text-right px-3 py-2">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {visibleQueue.map((item) => {
                      const status = rowStatuses.get(item.id) ?? 'unmatched';
                      const assignedProd = item.productId ? productsById.get(item.productId) : undefined;
                      const currentThumb = assignedProd
                        ? localImages[assignedProd.id] || assignedProd.imageUrl
                        : undefined;
                      return (
                        <tr
                          key={item.id}
                          className={
                            status === 'conflict'
                              ? 'bg-red-50/40'
                              : status === 'unmatched'
                                ? 'bg-amber-50/30'
                                : 'hover:bg-slate-50/60'
                          }
                        >
                          <td className="px-3 py-2">
                            <div className="flex items-center gap-1.5">
                              <img
                                src={item.previewUrl}
                                alt={item.fileName}
                                className="w-10 h-10 rounded-lg object-cover border border-slate-200 bg-white shrink-0"
                              />
                              {currentThumb && (status === 'replace' || status === 'skip_existing') && (
                                <img
                                  src={currentThumb}
                                  alt="Existing"
                                  title="Current saved photo"
                                  className="w-8 h-8 rounded object-cover border border-slate-200 opacity-60 shrink-0"
                                />
                              )}
                            </div>
                          </td>
                          <td className="px-3 py-2 max-w-[200px]">
                            <div className="font-medium text-slate-900 truncate" title={item.relativePath}>
                              {item.fileName}
                            </div>
                            <div className="text-[10px] text-slate-500 font-mono">
                              {formatFileSize(item.fileSize)}
                              {item.relativePath !== item.fileName ? ` · ${item.relativePath.split('/')[0]}` : ''}
                            </div>
                          </td>
                          <td className="px-3 py-2">{renderStatusBadge(item, status)}</td>
                          <td className="px-3 py-2 min-w-[220px]">
                            <select
                              value={item.productId ?? ''}
                              disabled={uploading}
                              onChange={(e) => handleAssignProduct(item.id, e.target.value)}
                              className="w-full px-2.5 py-1.5 text-xs bg-white border border-slate-200 rounded-lg focus:outline-none focus:border-teal-700"
                            >
                              <option value="">— Skip / Unassigned —</option>
                              {groupedProducts.map(([catLabel, list]) => (
                                <optgroup key={catLabel} label={catLabel}>
                                  {list.map((p) => (
                                    <option key={p.id} value={p.id}>
                                      {p.sku} — {p.name}
                                      {localImages[p.id] || p.imageUrl ? ' (has photo)' : ''}
                                    </option>
                                  ))}
                                </optgroup>
                              ))}
                            </select>
                          </td>
                          <td className="px-3 py-2 text-right whitespace-nowrap">
                            <div className="inline-flex items-center gap-1.5">
                              {status === 'conflict' && item.productId && (
                                <button
                                  type="button"
                                  onClick={() => handlePickConflictWinner(item.id, item.productId!)}
                                  className="px-2 py-1 text-[10px] font-medium text-teal-800 bg-teal-50 border border-teal-200 hover:bg-teal-100 rounded cursor-pointer"
                                >
                                  Use This
                                </button>
                              )}
                              {status === 'skipped' && item.productId && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    setQueue((prev) =>
                                      prev.map((x) => (x.id === item.id ? { ...x, skip: false } : x)),
                                    )
                                  }
                                  className="px-2 py-1 text-[10px] font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded cursor-pointer"
                                >
                                  Restore
                                </button>
                              )}
                              <button
                                type="button"
                                disabled={uploading}
                                onClick={() => handleRemoveItem(item.id)}
                                className="p-1 text-slate-400 hover:text-red-700 cursor-pointer"
                                title="Remove file"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-5 py-3.5 border-t border-slate-200 bg-slate-50/70 flex flex-wrap items-center justify-between gap-2 text-xs">
          <div className="text-[11px] text-slate-500">
            {stats.skipExisting > 0
              ? `${stats.skipExisting} file(s) skipped because products already have photos (enable "Replace existing" to overwrite).`
              : stats.conflict > 0
                ? 'Resolve duplicate conflicts or they will be held back from saving.'
                : `Size preset: ${IMAGE_SIZE_PRESETS[sizePreset].label} · Stored locally in this store’s browser storage.`}
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="px-3.5 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg cursor-pointer"
            >
              Close
            </button>
            <button
              type="button"
              disabled={uploading || stats.readyToSave === 0}
              onClick={() => void handleSaveBatch()}
              className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 disabled:opacity-50 rounded-lg cursor-pointer"
            >
              <Upload className="w-3.5 h-3.5" />
              <span>
                {uploading
                  ? 'Saving...'
                  : `Save ${stats.readyToSave} Photo${stats.readyToSave === 1 ? '' : 's'}`}
              </span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
