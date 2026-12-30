import { useCallback, useEffect, useState } from 'react';
import { assertTenantScope, isValidEntityId } from './resilience';

/**
 * Strictly local IndexedDB storage for product photos and generated barcode label PNGs.
 * Nothing stored here is ever uploaded to Firebase, Firestore, or any remote server.
 */

const DB_NAME = 'nexora_local_media_v1';
const DB_VERSION = 1;
const STORE_IMAGES = 'product_images';
const STORE_BARCODES = 'barcode_labels';

const MAX_INPUT_BYTES = 12 * 1024 * 1024; // 12 MB raw upload guard
const MAX_OUTPUT_DIM = 640;

export interface LocalImageRecord {
  key: string; // `${storeId}:${productId}`
  storeId: string;
  productId: string;
  dataUrl: string;
  mimeType: string;
  byteSize: number;
  updatedAtMs: number;
}

export interface LocalBarcodeRecord {
  key: string; // `${storeId}:${productId}`
  storeId: string;
  productId: string;
  code: string;
  name: string;
  category: string;
  dataUrl: string;
  updatedAtMs: number;
}

type MediaListener = (storeId: string) => void;
const listeners = new Set<MediaListener>();

function emitChange(storeId: string) {
  for (const fn of listeners) fn(storeId);
}

export function onLocalMediaChange(listener: MediaListener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function makeKey(storeId: string, productId: string): string {
  return `${storeId}:${productId}`;
}

function openMediaDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('Local IndexedDB is not supported in this browser.'));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_IMAGES)) {
        const imgStore = db.createObjectStore(STORE_IMAGES, { keyPath: 'key' });
        imgStore.createIndex('storeId', 'storeId', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_BARCODES)) {
        const bcStore = db.createObjectStore(STORE_BARCODES, { keyPath: 'key' });
        bcStore.createIndex('storeId', 'storeId', { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('Failed to open local media store.'));
  });
}

function estimateDataUrlBytes(dataUrl: string): number {
  const comma = dataUrl.indexOf(',');
  if (comma === -1) return dataUrl.length;
  return Math.round(((dataUrl.length - comma - 1) * 3) / 4);
}

export async function compressImageToDataUrl(
  file: File,
  maxDim = MAX_OUTPUT_DIM,
  quality = 0.82,
): Promise<{ dataUrl: string; mimeType: string; byteSize: number }> {
  if (!file.type || !file.type.startsWith('image/')) {
    throw new Error('Please choose a valid image file (PNG, JPG, WebP, etc.).');
  }
  if (file.size > MAX_INPUT_BYTES) {
    throw new Error('Image is too large (max 12 MB).');
  }

  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Could not decode the selected image file.'));
      el.src = objectUrl;
    });

    const scale = Math.min(1, maxDim / Math.max(img.naturalWidth || 1, img.naturalHeight || 1));
    const targetW = Math.max(1, Math.round(img.naturalWidth * scale));
    const targetH = Math.max(1, Math.round(img.naturalHeight * scale));

    const canvas = document.createElement('canvas');
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas is unavailable in this browser.');
    ctx.drawImage(img, 0, 0, targetW, targetH);

    let mimeType = 'image/webp';
    let dataUrl = canvas.toDataURL(mimeType, quality);
    if (!dataUrl.startsWith('data:image/webp')) {
      mimeType = 'image/jpeg';
      dataUrl = canvas.toDataURL(mimeType, quality);
    }
    return {
      dataUrl,
      mimeType,
      byteSize: estimateDataUrlBytes(dataUrl),
    };
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

export async function saveLocalProductImage(
  storeId: string,
  productId: string,
  file: File,
): Promise<LocalImageRecord> {
  const { dataUrl, mimeType, byteSize } = await compressImageToDataUrl(file);
  const record: LocalImageRecord = {
    key: makeKey(storeId, productId),
    storeId,
    productId,
    dataUrl,
    mimeType,
    byteSize,
    updatedAtMs: Date.now(),
  };
  const db = await openMediaDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_IMAGES, 'readwrite');
    tx.objectStore(STORE_IMAGES).put(record);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('Could not save image locally.'));
  });
  db.close();
  emitChange(storeId);
  return record;
}

export interface BatchImageUploadItem {
  productId: string;
  file: File;
}

export interface BatchImageUploadResult {
  saved: number;
  failed: { productId: string; fileName: string; error: string }[];
  totalCompressedBytes: number;
}

/**
 * Compresses and persists multiple product images strictly inside this tenant's local
 * IndexedDB namespace, reporting progress and emitting a single UI refresh when complete.
 */
export async function saveLocalProductImagesBatch(
  storeId: string,
  items: BatchImageUploadItem[],
  options?: {
    maxDim?: number;
    quality?: number;
    onProgress?: (done: number, total: number, currentFileName: string) => void;
  },
): Promise<BatchImageUploadResult> {
  const safeStoreId = assertTenantScope(storeId);
  if (items.length === 0) {
    return { saved: 0, failed: [], totalCompressedBytes: 0 };
  }

  const maxDim = options?.maxDim ?? MAX_OUTPUT_DIM;
  const quality = options?.quality ?? 0.82;
  const records: LocalImageRecord[] = [];
  const failed: { productId: string; fileName: string; error: string }[] = [];
  let totalCompressedBytes = 0;

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    options?.onProgress?.(i, items.length, item.file.name);
    try {
      if (!isValidEntityId(item.productId)) {
        throw new Error('Invalid product assignment.');
      }
      const { dataUrl, mimeType, byteSize } = await compressImageToDataUrl(
        item.file,
        maxDim,
        quality,
      );
      records.push({
        key: makeKey(safeStoreId, item.productId),
        storeId: safeStoreId,
        productId: item.productId,
        dataUrl,
        mimeType,
        byteSize,
        updatedAtMs: Date.now(),
      });
      totalCompressedBytes += byteSize;
    } catch (err) {
      failed.push({
        productId: item.productId,
        fileName: item.file.name,
        error: err instanceof Error ? err.message : 'Could not process image.',
      });
    }
  }

  if (records.length > 0) {
    const db = await openMediaDb();
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(STORE_IMAGES, 'readwrite');
        const store = tx.objectStore(STORE_IMAGES);
        for (const rec of records) store.put(rec);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error('Could not save image batch locally.'));
        tx.onabort = () => reject(tx.error ?? new Error('Image batch save was aborted.'));
      });
    } finally {
      db.close();
    }
    emitChange(safeStoreId);
  }

  options?.onProgress?.(items.length, items.length, '');
  return { saved: records.length, failed, totalCompressedBytes };
}

export async function deleteLocalProductImage(storeId: string, productId: string): Promise<void> {
  const db = await openMediaDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_IMAGES, 'readwrite');
    tx.objectStore(STORE_IMAGES).delete(makeKey(storeId, productId));
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('Could not delete local image.'));
  });
  db.close();
  emitChange(storeId);
}

export async function listLocalProductImages(storeId: string): Promise<Record<string, string>> {
  try {
    const db = await openMediaDb();
    const rows = await new Promise<LocalImageRecord[]>((resolve, reject) => {
      const tx = db.transaction(STORE_IMAGES, 'readonly');
      const idx = tx.objectStore(STORE_IMAGES).index('storeId');
      const req = idx.getAll(IDBKeyRange.only(storeId));
      req.onsuccess = () => resolve((req.result as LocalImageRecord[]) ?? []);
      req.onerror = () => reject(req.error);
    });
    db.close();
    const map: Record<string, string> = {};
    for (const r of rows) {
      map[r.productId] = r.dataUrl;
    }
    return map;
  } catch {
    return {};
  }
}

export async function saveLocalBarcodeImage(
  storeId: string,
  productId: string,
  payload: Omit<LocalBarcodeRecord, 'key' | 'storeId' | 'productId'>,
): Promise<LocalBarcodeRecord> {
  const record: LocalBarcodeRecord = {
    key: makeKey(storeId, productId),
    storeId,
    productId,
    ...payload,
  };
  const db = await openMediaDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_BARCODES, 'readwrite');
    tx.objectStore(STORE_BARCODES).put(record);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('Could not save barcode locally.'));
  });
  db.close();
  emitChange(storeId);
  return record;
}

export async function deleteLocalBarcodeImage(storeId: string, productId: string): Promise<void> {
  const db = await openMediaDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_BARCODES, 'readwrite');
    tx.objectStore(STORE_BARCODES).delete(makeKey(storeId, productId));
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('Could not remove local barcode.'));
  });
  db.close();
  emitChange(storeId);
}

export async function listLocalBarcodeImages(
  storeId: string,
): Promise<Record<string, LocalBarcodeRecord>> {
  try {
    const db = await openMediaDb();
    const rows = await new Promise<LocalBarcodeRecord[]>((resolve, reject) => {
      const tx = db.transaction(STORE_BARCODES, 'readonly');
      const idx = tx.objectStore(STORE_BARCODES).index('storeId');
      const req = idx.getAll(IDBKeyRange.only(storeId));
      req.onsuccess = () => resolve((req.result as LocalBarcodeRecord[]) ?? []);
      req.onerror = () => reject(req.error);
    });
    db.close();
    const map: Record<string, LocalBarcodeRecord> = {};
    for (const r of rows) {
      map[r.productId] = r;
    }
    return map;
  } catch {
    return {};
  }
}

export function useLocalProductImages(storeId: string) {
  const [images, setImages] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);

  const reload = useCallback(async () => {
    if (!storeId) return;
    const map = await listLocalProductImages(storeId);
    setImages(map);
    setLoading(false);
  }, [storeId]);

  useEffect(() => {
    void reload();
    return onLocalMediaChange((changedStoreId) => {
      if (changedStoreId === storeId) {
        void reload();
      }
    });
  }, [storeId, reload]);

  const saveImage = useCallback(
    async (productId: string, file: File) => {
      const rec = await saveLocalProductImage(storeId, productId, file);
      return rec.dataUrl;
    },
    [storeId],
  );

  const removeImage = useCallback(
    async (productId: string) => {
      await deleteLocalProductImage(storeId, productId);
    },
    [storeId],
  );

  return { images, loading, saveImage, removeImage, reload };
}

export interface LocalMediaBackupBundle {
  schemaVersion: 1;
  backupType: 'nexora_local_media';
  exportedAt: string;
  storeId: string;
  images: LocalImageRecord[];
  barcodes: LocalBarcodeRecord[];
}

export async function exportLocalMediaBundle(storeId: string): Promise<LocalMediaBackupBundle> {
  try {
    const db = await openMediaDb();
    const [images, barcodes] = await Promise.all([
      new Promise<LocalImageRecord[]>((resolve, reject) => {
        const tx = db.transaction(STORE_IMAGES, 'readonly');
        const idx = tx.objectStore(STORE_IMAGES).index('storeId');
        const req = idx.getAll(IDBKeyRange.only(storeId));
        req.onsuccess = () => resolve((req.result as LocalImageRecord[]) ?? []);
        req.onerror = () => reject(req.error);
      }),
      new Promise<LocalBarcodeRecord[]>((resolve, reject) => {
        const tx = db.transaction(STORE_BARCODES, 'readonly');
        const idx = tx.objectStore(STORE_BARCODES).index('storeId');
        const req = idx.getAll(IDBKeyRange.only(storeId));
        req.onsuccess = () => resolve((req.result as LocalBarcodeRecord[]) ?? []);
        req.onerror = () => reject(req.error);
      }),
    ]);
    db.close();
    return {
      schemaVersion: 1,
      backupType: 'nexora_local_media',
      exportedAt: new Date().toISOString(),
      storeId,
      images,
      barcodes,
    };
  } catch {
    return {
      schemaVersion: 1,
      backupType: 'nexora_local_media',
      exportedAt: new Date().toISOString(),
      storeId,
      images: [],
      barcodes: [],
    };
  }
}

export async function importLocalMediaBundle(
  storeId: string,
  bundle: LocalMediaBackupBundle,
): Promise<{ imagesRestored: number; barcodesRestored: number }> {
  const images = Array.isArray(bundle.images) ? bundle.images : [];
  const barcodes = Array.isArray(bundle.barcodes) ? bundle.barcodes : [];
  const db = await openMediaDb();

  let imagesRestored = 0;
  let barcodesRestored = 0;

  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction([STORE_IMAGES, STORE_BARCODES], 'readwrite');
    const imgStore = tx.objectStore(STORE_IMAGES);
    const bcStore = tx.objectStore(STORE_BARCODES);

    for (const img of images) {
      if (!img || typeof img.productId !== 'string' || typeof img.dataUrl !== 'string') continue;
      if (!img.dataUrl.startsWith('data:image/')) continue;
      imgStore.put({
        ...img,
        storeId,
        key: makeKey(storeId, img.productId),
      });
      imagesRestored += 1;
    }

    for (const bc of barcodes) {
      if (!bc || typeof bc.productId !== 'string' || typeof bc.dataUrl !== 'string') continue;
      if (!bc.dataUrl.startsWith('data:image/')) continue;
      bcStore.put({
        ...bc,
        storeId,
        key: makeKey(storeId, bc.productId),
      });
      barcodesRestored += 1;
    }

    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('Failed to restore local media.'));
  });

  db.close();
  emitChange(storeId);
  return { imagesRestored, barcodesRestored };
}

