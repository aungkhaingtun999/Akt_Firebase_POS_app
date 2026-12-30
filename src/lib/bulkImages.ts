import type { Category, Product } from '../types/erp';

export type ImageMatchMethod =
  | 'sku_exact'
  | 'barcode_exact'
  | 'sku_prefix'
  | 'barcode_prefix'
  | 'name_exact'
  | 'name_fuzzy'
  | 'manual'
  | 'none';

export type ImageSizePreset = 'compact' | 'standard' | 'sharp';

export const IMAGE_SIZE_PRESETS: Record<
  ImageSizePreset,
  { label: string; labelMm: string; maxDim: number; quality: number; hint: string }
> = {
  compact: {
    label: '400px Compact',
    labelMm: '400px သေး',
    maxDim: 400,
    quality: 0.78,
    hint: 'Fastest for small POS tiles & low storage',
  },
  standard: {
    label: '640px Standard',
    labelMm: '640px ပုံမှန်',
    maxDim: 640,
    quality: 0.82,
    hint: 'Recommended balance of clarity and speed',
  },
  sharp: {
    label: '960px Sharp',
    labelMm: '960px အကြည်',
    maxDim: 960,
    quality: 0.86,
    hint: 'Best for detailed product catalog photos',
  },
};

export interface ImageMatchResult {
  productId: string | null;
  method: ImageMatchMethod;
  confidence: number;
}

export interface BulkImageQueueItem {
  id: string;
  file: File;
  fileName: string;
  relativePath: string;
  fileSize: number;
  previewUrl: string;
  productId: string | null;
  matchMethod: ImageMatchMethod;
  confidence: number;
  skip: boolean;
  /** True when user explicitly resolved a duplicate conflict by choosing this file. */
  selectedWinner?: boolean;
}

export type BulkImageRowStatus = 'ready' | 'replace' | 'skip_existing' | 'conflict' | 'unmatched' | 'skipped';

const SUPPORTED_EXT_RE = /\.(png|jpe?g|webp|gif|avif|bmp)$/i;

export function isSupportedImageFile(file: Pick<File, 'name' | 'type'>): boolean {
  if (file.type && file.type.startsWith('image/')) {
    return file.type !== 'image/svg+xml';
  }
  return SUPPORTED_EXT_RE.test(file.name);
}

/**
 * Strips extension and common variant/duplicate suffixes (e.g. `_1`, `-front`, `(2)`, ` copy`).
 */
export function stripImageFileStem(fileName: string): string {
  const base = fileName.replace(/^.*[\\/]/, '').trim();
  const withoutExt = base.replace(SUPPORTED_EXT_RE, '').replace(/\.[a-z0-9]{1,5}$/i, '').trim();
  return withoutExt;
}

export function normalizeMatchToken(raw: string): string {
  return raw
    .normalize('NFC')
    .toLowerCase()
    .replace(/[\s_\-./]+/g, '')
    .replace(/[^a-z0-9\u1000-\u109f\uAA60-\uAA7F]/g, '');
}

function normalizeWords(raw: string): string[] {
  return raw
    .normalize('NFC')
    .toLowerCase()
    .replace(/[_\-./(),]+/g, ' ')
    .split(/\s+/)
    .map((w) => w.trim())
    .filter((w) => w.length >= 2);
}

export function extractCandidateStems(fileName: string): string[] {
  const fullStem = stripImageFileStem(fileName);
  const stems: string[] = [];
  const pushUnique = (val: string) => {
    const t = val.trim();
    if (t && !stems.includes(t)) stems.push(t);
  };
  pushUnique(fullStem);

  // Iteratively peel trailing copy / angle / sequence suffixes so e.g.
  // `NX-COF-02_front (2)` produces `NX-COF-02_front` AND `NX-COF-02` before `NX-COF`.
  const singleSuffixRe =
    /(?:\s*\(\d+\)|\s+copy(?:\s+\d+)?|[-_\s]+(?:main|front|back|side|left|right|top|detail|thumb|thumbnail|img|image|photo|pic|v\d+|\d+))$/i;
  let cursor = fullStem;
  for (let i = 0; i < 4; i += 1) {
    const next = cursor.replace(singleSuffixRe, '').trim();
    if (!next || next === cursor) break;
    pushUnique(next);
    cursor = next;
  }

  // Test segment before first double underscore or space-dash if structured like `SKU - Name`
  const parts = fullStem.split(/__|\s+[-–]\s+/);
  if (parts.length > 1) {
    pushUnique(parts[0]);
  }
  return stems;
}

export function suggestImageFilename(product: Pick<Product, 'sku' | 'barcode' | 'name'>): string {
  const base = (product.sku || product.barcode || product.name || 'product')
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  return `${base || 'product'}.jpg`;
}

/**
 * Matches a single image filename to the best product using strict priority order:
 * 1. Exact SKU
 * 2. Exact Barcode
 * 3. Longest SKU prefix (followed by separator)
 * 4. Longest Barcode prefix (followed by separator)
 * 5. Exact English/Myanmar name
 * 6. High-confidence token overlap (>= 0.75)
 */
export function matchImageFileToProduct(
  fileName: string,
  products: Product[],
): ImageMatchResult {
  if (!fileName || products.length === 0) {
    return { productId: null, method: 'none', confidence: 0 };
  }

  const stems = extractCandidateStems(fileName);
  const normStems = stems.map(normalizeMatchToken).filter(Boolean);
  if (normStems.length === 0) {
    return { productId: null, method: 'none', confidence: 0 };
  }

  // Build normalized lookup maps
  const skuMap = new Map<string, Product>();
  const barcodeMap = new Map<string, Product>();
  const nameMap = new Map<string, Product>();

  for (const p of products) {
    const skuKey = normalizeMatchToken(p.sku || '');
    if (skuKey && !skuMap.has(skuKey)) skuMap.set(skuKey, p);
    const bcKey = normalizeMatchToken(p.barcode || '');
    if (bcKey && !barcodeMap.has(bcKey)) barcodeMap.set(bcKey, p);
    const enName = normalizeMatchToken(p.name || '');
    if (enName && !nameMap.has(enName)) nameMap.set(enName, p);
    const mmName = normalizeMatchToken(p.nameMm || '');
    if (mmName && !nameMap.has(mmName)) nameMap.set(mmName, p);
  }

  // 1. Exact SKU
  for (const tok of normStems) {
    const hit = skuMap.get(tok);
    if (hit) return { productId: hit.id, method: 'sku_exact', confidence: 1 };
  }

  // 2. Exact Barcode
  for (const tok of normStems) {
    const hit = barcodeMap.get(tok);
    if (hit) return { productId: hit.id, method: 'barcode_exact', confidence: 0.99 };
  }

  const fullStemLower = stripImageFileStem(fileName).toLowerCase();
  const fullStemNorm = normStems[0];

  // 3. Longest SKU prefix (requires boundary separator or full match so NX-10 never steals NX-100)
  let bestSkuPrefix: { product: Product; len: number } | null = null;
  for (const p of products) {
    const rawSku = (p.sku || '').trim().toLowerCase();
    const normSku = normalizeMatchToken(rawSku);
    if (normSku.length < 2) continue;
    const rawHit =
      fullStemLower === rawSku ||
      fullStemLower.startsWith(`${rawSku}_`) ||
      fullStemLower.startsWith(`${rawSku}-`) ||
      fullStemLower.startsWith(`${rawSku} `);
    const normHit =
      rawHit ||
      (fullStemNorm.startsWith(normSku) &&
        normSku.length >= 4 &&
        (fullStemNorm.length === normSku.length || !/^[0-9]/.test(fullStemNorm.slice(normSku.length))));
    if (normHit && (!bestSkuPrefix || normSku.length > bestSkuPrefix.len)) {
      bestSkuPrefix = { product: p, len: normSku.length };
    }
  }
  if (bestSkuPrefix) {
    return { productId: bestSkuPrefix.product.id, method: 'sku_prefix', confidence: 0.9 };
  }

  // 4. Longest Barcode prefix
  let bestBcPrefix: { product: Product; len: number } | null = null;
  for (const p of products) {
    const rawBc = (p.barcode || '').trim().toLowerCase();
    const normBc = normalizeMatchToken(rawBc);
    if (normBc.length < 5) continue;
    const hit =
      fullStemLower.startsWith(`${rawBc}_`) ||
      fullStemLower.startsWith(`${rawBc}-`) ||
      fullStemLower.startsWith(`${rawBc} `) ||
      fullStemNorm.startsWith(normBc);
    if (hit && (!bestBcPrefix || normBc.length > bestBcPrefix.len)) {
      bestBcPrefix = { product: p, len: normBc.length };
    }
  }
  if (bestBcPrefix) {
    return { productId: bestBcPrefix.product.id, method: 'barcode_prefix', confidence: 0.88 };
  }

  // 5. Exact Name (English or Myanmar)
  for (const tok of normStems) {
    const hit = nameMap.get(tok);
    if (hit) return { productId: hit.id, method: 'name_exact', confidence: 0.82 };
  }

  // 6. Token overlap fuzzy name match (>= 0.75 overlap against product name words)
  const fileWords = new Set(normalizeWords(stripImageFileStem(fileName)));
  if (fileWords.size > 0) {
    let bestFuzzy: { product: Product; score: number } | null = null;
    for (const p of products) {
      const prodWords = normalizeWords(p.name || '');
      if (prodWords.length === 0) continue;
      let shared = 0;
      for (const w of prodWords) {
        if (fileWords.has(w)) shared += 1;
      }
      const coverage = shared / prodWords.length;
      const precision = shared / fileWords.size;
      const score = (coverage * 0.65) + (precision * 0.35);
      if (shared >= 2 && coverage >= 0.75 && score >= 0.72) {
        if (!bestFuzzy || score > bestFuzzy.score) {
          bestFuzzy = { product: p, score };
        }
      }
    }
    if (bestFuzzy) {
      return {
        productId: bestFuzzy.product.id,
        method: 'name_fuzzy',
        confidence: Math.round(bestFuzzy.score * 100) / 100,
      };
    }
  }

  return { productId: null, method: 'none', confidence: 0 };
}

/**
 * Returns a map of productId -> array of active (non-skipped) queue item IDs targeting it.
 */
export function computeProductConflictMap(
  items: Pick<BulkImageQueueItem, 'id' | 'productId' | 'skip'>[],
): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const item of items) {
    if (item.skip || !item.productId) continue;
    const list = map.get(item.productId);
    if (list) list.push(item.id);
    else map.set(item.productId, [item.id]);
  }
  return map;
}

export function classifyBulkImageItem(
  item: Pick<BulkImageQueueItem, 'id' | 'productId' | 'skip'>,
  conflictMap: Map<string, string[]>,
  existingLocalImages: Record<string, string>,
  productsById: Map<string, Product>,
  overwriteExisting: boolean,
): BulkImageRowStatus {
  if (item.skip) return 'skipped';
  if (!item.productId) return 'unmatched';
  const contenders = conflictMap.get(item.productId) ?? [];
  if (contenders.length > 1) return 'conflict';
  const product = productsById.get(item.productId);
  const hasPhoto = Boolean(existingLocalImages[item.productId] || product?.imageUrl);
  if (hasPhoto) {
    return overwriteExisting ? 'replace' : 'skip_existing';
  }
  return 'ready';
}

export function computeCatalogPhotoCoverage(
  products: Product[],
  localImages: Record<string, string>,
): { total: number; withPhoto: number; missing: number; coveragePct: number } {
  const total = products.length;
  let withPhoto = 0;
  for (const p of products) {
    if (localImages[p.id] || p.imageUrl) withPhoto += 1;
  }
  const missing = Math.max(0, total - withPhoto);
  const coveragePct = total === 0 ? 0 : Math.round((withPhoto / total) * 100);
  return { total, withPhoto, missing, coveragePct };
}

export function buildImageNamingGuideRows(
  products: Product[],
  categories: Category[],
  localImages: Record<string, string>,
): { headers: string[]; rows: (string | number)[][] } {
  const catName = new Map(categories.map((c) => [c.id, c.name]));
  const headers = [
    'SKU',
    'Barcode',
    'Product Name',
    'Myanmar Name',
    'Category',
    'Suggested Filename',
    'Has Photo',
  ];
  const rows = [...products]
    .sort((a, b) => (a.sku || '').localeCompare(b.sku || ''))
    .map((p) => [
      p.sku,
      p.barcode ?? '',
      p.name,
      p.nameMm ?? '',
      catName.get(p.categoryId) ?? 'General',
      suggestImageFilename(p),
      localImages[p.id] || p.imageUrl ? 'YES' : 'NO',
    ]);
  return { headers, rows };
}

export function formatMatchMethodLabel(method: ImageMatchMethod): string {
  switch (method) {
    case 'sku_exact':
      return 'SKU Exact';
    case 'barcode_exact':
      return 'Barcode Exact';
    case 'sku_prefix':
      return 'SKU Prefix';
    case 'barcode_prefix':
      return 'Barcode Prefix';
    case 'name_exact':
      return 'Name Exact';
    case 'name_fuzzy':
      return 'Name Match';
    case 'manual':
      return 'Manual';
    default:
      return 'Unmatched';
  }
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
