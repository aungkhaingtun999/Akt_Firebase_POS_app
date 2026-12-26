import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocFromCache,
  getDocs,
  getDocsFromServer,
  query,
  runTransaction,
  where,
  serverTimestamp,
  setDoc,
  updateDoc,
  writeBatch,
} from 'firebase/firestore';
import firebaseConfig from '../../firebase-applet-config.json';
import {
  OperationType,
  auth,
  commitOfflineSafe,
  db,
  handleFirestoreError,
} from '../lib/firebase';
import { syncManager } from '../lib/syncManager';
import { offlineQueue } from '../lib/offlineQueue';
import { offlineStockCache } from '../lib/offlineStockCache';
import { isSyncConflictError, syncConflictsStore } from '../lib/syncConflicts';
import {
  assertTenantScope,
  checkoutRateLimiter,
  chunkForBatch,
  extractErrorCode,
  firestoreCircuitBreaker,
  generateIdempotencyKey,
  isTransientError,
  retryWithBackoff,
  runtimeMonitor,
  toSafeDocId,
  validateProductPayload,
  validateSaleRequest,
  writeRateLimiter,
  type RetryInfo,
} from '../lib/resilience';
import { isPlatformAdminEmail } from '../lib/saas';
import { generateDocCode, todayIsoDate } from '../lib/format';
import { isValidIsoDateString, normalizeDateInput, sortLotsByMethod } from '../lib/expiry';
import {
  aggregateSaleItemsByProduct,
  assertValidSaleTotals,
  buildSaleArtifactsFromLotMap,
} from '../lib/stock-allocation';
import {
  computeSaleRefundState,
  resolveRefundDocId,
  validateRefundSubmission,
} from '../lib/refund';
import type {
  Category,
  Customer,
  CustomerTier,
  FifoLot,
  PaymentMethod,
  PricingTier,
  Product,
  PurchaseItem,
  PurchasePaymentStatus,
  Refund,
  RefundItem,
  Sale,
  SaleItem,
  SplitPaymentPart,
  StockMethod,
  StoreSettings,
  Supplier,
  SupplierPaymentMethod,
  CashFundingSource,
  Shift,
  SyncConflict,
  SyncConflictItem,
  SyncConflictResolution,
  Warehouse,
} from '../types/erp';

const SAMPLE_IMAGES = {
  shanTea: '/images/sample/product_shan_tea_1797663014121.jpg',
  coffee: '/images/sample/product_coffee_blend_1797663013745.jpg',
  rice: '/images/sample/product_jasmine_rice_1797663012803.jpg',
  sesameOil: '/images/sample/product_sesame_oil_1797663014665.jpg',
  printer: '/images/sample/product_thermal_printer_1797663014037.jpg',
  water: '/images/sample/product_bottled_water_1797663014606.jpg',
};

function storeRef(storeId: string) {
  return doc(db, 'stores', assertTenantScope(storeId));
}

function subCol(storeId: string, name: string) {
  return collection(db, 'stores', assertTenantScope(storeId), name);
}

function makeAuditPayload(
  storeId: string,
  action: string,
  entity: string,
  summary: string,
  entityRef?: string,
) {
  const base: Record<string, unknown> = {
    ownerId: storeId,
    action: action.slice(0, 64),
    entity: entity.slice(0, 64),
    summary: summary.slice(0, 300),
    createdAt: serverTimestamp(),
  };
  if (entityRef) base.entityRef = entityRef.slice(0, 80);
  if (auth.currentUser?.email) base.actorEmail = auth.currentUser.email.slice(0, 120);
  return base;
}

function nextDocVersion(raw: unknown): number {
  return typeof raw === 'number' && Number.isFinite(raw) ? raw + 1 : 1;
}

function makeMovementMeta(params: {
  balanceAfter?: number;
  idempotencyKey?: string;
  actorEmail?: string;
  actorName?: string;
}): Record<string, unknown> {
  const meta: Record<string, unknown> = {};
  const email = (params.actorEmail || auth.currentUser?.email || '').trim().slice(0, 120);
  const name = (params.actorName || auth.currentUser?.displayName || '').trim().slice(0, 120);
  if (email) meta.actorEmail = email;
  if (name) meta.actorName = name;
  if (typeof params.balanceAfter === 'number' && Number.isFinite(params.balanceAfter)) {
    meta.balanceAfter = Math.max(0, Math.round(params.balanceAfter * 1000000) / 1000000);
  }
  if (params.idempotencyKey?.trim()) {
    meta.idempotencyKey = params.idempotencyKey.trim().slice(0, 128);
  }
  return meta;
}

export interface ProductFullStockAudit {
  product: Product | null;
  fifoLots: FifoLot[];
  movements: import('../types/erp').InventoryMovement[];
  fromServer: boolean;
}

export async function fetchProductFullStockAudit(
  storeId: string,
  productId: string,
): Promise<ProductFullStockAudit> {
  assertTenantScope(storeId);
  const pRef = doc(subCol(storeId, 'products'), productId);
  const lotsQ = query(subCol(storeId, 'fifoLots'), where('productId', '==', productId));
  const movsQ = query(subCol(storeId, 'inventoryMovements'), where('productId', '==', productId));
  let fromServer = false;

  const readOnline = syncManager.isEffectivelyOnline();
  try {
    const [pSnap, lSnap, mSnap] = await Promise.all([
      readOnline ? getDoc(pRef) : getDocFromCache(pRef).catch(() => null),
      readOnline ? getDocsFromServer(lotsQ) : getDocs(lotsQ),
      readOnline ? getDocsFromServer(movsQ) : getDocs(movsQ),
    ]);
    fromServer = readOnline;
    return {
      product:
        pSnap && pSnap.exists()
          ? ({ id: pSnap.id, ...(pSnap.data() as Omit<Product, 'id'>) } as Product)
          : null,
      fifoLots: lSnap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<FifoLot, 'id'>) })),
      movements: mSnap.docs.map((d) => ({
        id: d.id,
        ...(d.data() as Omit<import('../types/erp').InventoryMovement, 'id'>),
      })),
      fromServer,
    };
  } catch (err) {
    const code = extractErrorCode(err);
    if (code === 'permission-denied' || code === 'unauthenticated') throw err;
    const [pSnap, lSnap, mSnap] = await Promise.all([
      getDocFromCache(pRef).catch(() => null),
      getDocs(lotsQ),
      getDocs(movsQ),
    ]);
    return {
      product:
        pSnap && pSnap.exists()
          ? ({ id: pSnap.id, ...(pSnap.data() as Omit<Product, 'id'>) } as Product)
          : null,
      fifoLots: lSnap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<FifoLot, 'id'>) })),
      movements: mSnap.docs.map((d) => ({
        id: d.id,
        ...(d.data() as Omit<import('../types/erp').InventoryMovement, 'id'>),
      })),
      fromServer: false,
    };
  }
}

async function fetchProductLotIds(
  storeId: string,
  productId: string,
  knownLots: FifoLot[] = [],
): Promise<string[]> {
  const ids = new Set<string>();
  for (const lot of knownLots) {
    if (lot.ownerId === storeId && lot.productId === productId && lot.id) {
      ids.add(lot.id);
    }
  }
  const lotQuery = query(subCol(storeId, 'fifoLots'), where('productId', '==', productId));
  try {
    const snap = await getDocsFromServer(lotQuery);
    for (const d of snap.docs) ids.add(d.id);
  } catch (err) {
    const code = extractErrorCode(err);
    if (code === 'permission-denied' || code === 'unauthenticated') throw err;
    const snap = await getDocs(lotQuery);
    for (const d of snap.docs) ids.add(d.id);
  }
  return Array.from(ids);
}

function readWithTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Store read timed out after ${ms}ms`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

export async function ensureStoreExists(
  storeId: string,
  displayName?: string | null,
  options?: { syncAuthorized?: boolean; preferredStoreName?: string | null },
): Promise<StoreSettings> {
  const ref = storeRef(storeId);
  const syncAuthorized = options?.syncAuthorized ?? true;
  const preferredName = options?.preferredStoreName?.trim();
  const defaultName = preferredName || (displayName ? `${displayName} Store` : 'Akt_A_SS Store');

  const fallbackStore: StoreSettings = {
    id: storeId,
    ownerId: storeId,
    name: defaultName.slice(0, 120),
    nameMm: 'Akt_A_SS အရောင်းဆိုင်',
    phone: '',
    address: 'Yangon, Myanmar',
    currency: 'MMK',
    taxRate: 5,
    lowStockThreshold: 10,
    receiptFooter: 'Thank you for shopping with us!',
    language: 'en',
    paymentAccounts: {
      kbzpay: { accountName: defaultName.slice(0, 60), accountNo: '09-000-000-000' },
      wavepay: { accountName: defaultName.slice(0, 60), accountNo: '09-000-000-000' },
    },
    sampleSeeded: false,
  };

  try {
    let snap = null;
    if (!syncManager.isEffectivelyOnline()) {
      try {
        snap = await readWithTimeout(getDocFromCache(ref), 2500);
      } catch {
        snap = null;
      }
    } else {
      try {
        snap = await readWithTimeout(getDoc(ref), 6000);
      } catch {
        try {
          snap = await readWithTimeout(getDocFromCache(ref), 2500);
        } catch {
          snap = null;
        }
      }
    }

    if (snap && snap.exists()) {
      return { id: snap.id, ...(snap.data() as Omit<StoreSettings, 'id'>) };
    }

    // Platform admin inspects in read-only mode
    if (isPlatformAdminEmail(auth.currentUser?.email)) {
      return {
        ...fallbackStore,
        paymentAccounts: {},
      };
    }

    const payload = {
      ownerId: storeId,
      name: defaultName.slice(0, 120),
      nameMm: 'Akt_A_SS အရောင်းဆိုင်',
      phone: '',
      address: 'Yangon, Myanmar',
      currency: 'MMK' as const,
      taxRate: 5,
      lowStockThreshold: 10,
      receiptFooter: 'Thank you for shopping with us!',
      language: 'en' as const,
      paymentAccounts: fallbackStore.paymentAccounts,
      sampleSeeded: false,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };

    // Only write default warehouse & category in the batch when cloud sync is authorized;
    // Firestore rules require isTenantSyncAuthorized(storeId) on subcollections.
    if (syncAuthorized && syncManager.isEffectivelyOnline()) {
      try {
        const batch = writeBatch(db);
        batch.set(ref, payload);
        const defaultWhRef = doc(subCol(storeId, 'warehouses'), 'wh_main');
        batch.set(defaultWhRef, {
          ownerId: storeId,
          code: 'MAIN',
          name: 'Main Store Warehouse',
          location: 'Yangon HQ',
          isDefault: true,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
        const defaultCatRef = doc(subCol(storeId, 'categories'), 'cat_general');
        batch.set(defaultCatRef, {
          ownerId: storeId,
          name: 'General',
          nameMm: 'အထွေထွေ',
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
        await commitOfflineSafe(batch.commit(), 'Initialize store workspace');
      } catch (initErr) {
        console.warn('Could not initialize full store batch; continuing with workspace defaults:', initErr);
      }
    } else if (syncManager.isEffectivelyOnline()) {
      // Creating only the root store doc is allowed for store owners even while sync is pending approval.
      try {
        await readWithTimeout(setDoc(ref, payload), 5000);
      } catch (rootErr) {
        console.warn('Store root doc pending sync authorization; continuing in local-only mode:', rootErr);
      }
    }

    return fallbackStore;
  } catch (error) {
    console.warn('ensureStoreExists fallback engaged:', error);
    return fallbackStore;
  }
}

export async function updateStoreSettings(
  storeId: string,
  updates: Partial<
    Pick<
      StoreSettings,
      | 'name'
      | 'nameMm'
      | 'phone'
      | 'address'
      | 'currency'
      | 'taxRate'
      | 'lowStockThreshold'
      | 'receiptFooter'
      | 'language'
      | 'paymentAccounts'
    >
  >,
) {
  const path = `stores/${storeId}`;
  try {
    await commitOfflineSafe(
      updateDoc(storeRef(storeId), {
        ...updates,
        updatedAt: serverTimestamp(),
      }),
      'Update store settings',
    );
    const auditRef = doc(subCol(storeId, 'auditLogs'));
    await commitOfflineSafe(
      setDoc(
        auditRef,
        makeAuditPayload(storeId, 'UPDATE', 'settings', 'Updated store settings and configuration.'),
      ),
      'Audit: update settings',
    );
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

const LOCAL_TRIAL_SAMPLE_PREFIX = 'akt_ass_trial_sample_v1_';

export interface LocalTrialSampleBundle {
  warehouse: Warehouse;
  categories: Category[];
  products: Product[];
  fifoLots: FifoLot[];
  customers: Customer[];
  suppliers: Supplier[];
  movements: {
    id: string;
    ownerId: string;
    productId: string;
    productName: string;
    warehouseId: string;
    type: 'opening';
    qtyChange: number;
    unitCost: number;
    refNo: string;
    note: string;
  }[];
  savedAtMs: number;
}

export function buildLocalTrialSample(
  storeId: string,
  storeFallback?: StoreSettings,
): LocalTrialSampleBundle {
  const nowMs = Date.now();
  const whId = 'wh_main';
  const warehouse: Warehouse = {
    id: whId,
    ownerId: storeId,
    code: 'MAIN',
    name: 'Main Store Warehouse',
    location: storeFallback?.address?.slice(0, 160) || 'Yangon HQ',
    isDefault: true,
  };
  const categories: Category[] = [
    { id: 'cat_tea_coffee', ownerId: storeId, name: 'Tea & Coffee', nameMm: 'လက်ဖက်ရည်နှင့် ကော်ဖီ' },
    { id: 'cat_grocery', ownerId: storeId, name: 'Rice & Oil', nameMm: 'ဆန်နှင့် ဆီ' },
    { id: 'cat_beverage', ownerId: storeId, name: 'Beverages', nameMm: 'အဖျော်ယမကာ' },
    { id: 'cat_hardware', ownerId: storeId, name: 'POS Hardware', nameMm: 'POS စက်ပစ္စည်း' },
  ];
  const products: Product[] = [
    {
      id: 'prod_shan_tea',
      ownerId: storeId,
      sku: 'NX-TEA-01',
      barcode: '885000100101',
      name: 'Shan Green Tea 50g',
      nameMm: 'ရှမ်းလက်ဖက်ခြောက် ၅၀ ဂရမ်',
      categoryId: 'cat_tea_coffee',
      unit: 'pack',
      retailPrice: 4500,
      wholesalePrice: 3800,
      lastCost: 2600,
      stock: 48,
      minStock: 10,
      imageUrl: SAMPLE_IMAGES.shanTea,
      isActive: true,
    },
    {
      id: 'prod_coffee_blend',
      ownerId: storeId,
      sku: 'NX-COF-02',
      barcode: '885000100102',
      name: 'Eclipse Coffee Beans 250g',
      nameMm: 'ကော်ဖီစေ့အထူး ၂၅၀ ဂရမ်',
      categoryId: 'cat_tea_coffee',
      unit: 'bag',
      retailPrice: 18500,
      wholesalePrice: 15500,
      lastCost: 11200,
      stock: 28,
      minStock: 8,
      imageUrl: SAMPLE_IMAGES.coffee,
      isActive: true,
    },
    {
      id: 'prod_jasmine_rice',
      ownerId: storeId,
      sku: 'NX-RICE-03',
      barcode: '885000100103',
      name: 'Premium Jasmine Rice 5kg',
      nameMm: 'ပေါ်ဆန်းမွှေးဆန် ၅ ကီလို',
      categoryId: 'cat_grocery',
      unit: 'sack',
      retailPrice: 24000,
      wholesalePrice: 21500,
      lastCost: 17000,
      stock: 32,
      minStock: 10,
      imageUrl: SAMPLE_IMAGES.rice,
      isActive: true,
    },
    {
      id: 'prod_sesame_oil',
      ownerId: storeId,
      sku: 'NX-OIL-04',
      barcode: '885000100104',
      name: 'Cold-Pressed Sesame Oil 500ml',
      nameMm: 'နှမ်းဆီစစ် ၅၀၀ မီလီ',
      categoryId: 'cat_grocery',
      unit: 'bottle',
      retailPrice: 14500,
      wholesalePrice: 12800,
      lastCost: 9500,
      stock: 22,
      minStock: 6,
      imageUrl: SAMPLE_IMAGES.sesameOil,
      isActive: true,
    },
    {
      id: 'prod_sparkling_water',
      ownerId: storeId,
      sku: 'NX-BEV-05',
      barcode: '885000100105',
      name: 'Sparkling Mineral Water 750ml',
      nameMm: 'ဆိုဒါရေသန့် ၇၅၀ မီလီ',
      categoryId: 'cat_beverage',
      unit: 'bottle',
      retailPrice: 3500,
      wholesalePrice: 2800,
      lastCost: 1900,
      stock: 7,
      minStock: 12,
      imageUrl: SAMPLE_IMAGES.water,
      isActive: true,
    },
    {
      id: 'prod_thermal_printer',
      ownerId: storeId,
      sku: 'NX-POS-06',
      barcode: '885000100106',
      name: '80mm Thermal Receipt Printer',
      nameMm: '၈၀ မီလီ ဘောက်ချာပရင်တာ',
      categoryId: 'cat_hardware',
      unit: 'unit',
      retailPrice: 135000,
      wholesalePrice: 120000,
      lastCost: 92000,
      stock: 5,
      minStock: 3,
      imageUrl: SAMPLE_IMAGES.printer,
      isActive: true,
    },
  ];
  const fifoLots: FifoLot[] = products.map((p, i) => ({
    id: `lot_open_${p.id}`,
    ownerId: storeId,
    productId: p.id,
    warehouseId: whId,
    sourceType: 'opening',
    sourceRef: 'OPENING-BAL',
    unitCost: p.lastCost,
    qtyInitial: p.stock,
    qtyRemaining: p.stock,
    receivedAtMs: nowMs - (6 - i) * 86400000,
  }));
  const movements = products.map((p) => ({
    id: `mov_open_${p.id}`,
    ownerId: storeId,
    productId: p.id,
    productName: p.name,
    warehouseId: whId,
    type: 'opening' as const,
    qtyChange: p.stock,
    unitCost: p.lastCost,
    refNo: 'OPENING-BAL',
    note: 'Initial sample inventory batch (local trial demo)',
  }));
  const customers: Customer[] = [
    {
      id: 'cust_mg_mg',
      ownerId: storeId,
      name: 'U Kyaw Min',
      phone: '09-450011223',
      address: 'Kamaryut, Yangon',
      tier: 'vip',
      balance: 0,
      totalSpent: 0,
      points: 0,
    },
    {
      id: 'cust_shwe_mart',
      ownerId: storeId,
      name: 'Shwe Yee Minimart',
      phone: '09-798822334',
      address: 'Sanchaung, Yangon',
      tier: 'wholesale',
      balance: 0,
      totalSpent: 0,
      points: 0,
    },
  ];
  const suppliers: Supplier[] = [
    {
      id: 'sup_shan_trading',
      ownerId: storeId,
      name: 'Shan Highland Trading Co.',
      contactName: 'Ko Tun Aung',
      phone: '09-421100998',
      address: 'Taunggyi, Shan State',
      balance: 0,
      totalPurchased: 0,
    },
    {
      id: 'sup_ayeyar_mills',
      ownerId: storeId,
      name: 'Ayeyarwady Rice & Oil Mills',
      contactName: 'Daw Su Su',
      phone: '09-770055441',
      address: 'Bayintnaung, Yangon',
      balance: 0,
      totalPurchased: 0,
    },
  ];
  return {
    warehouse,
    categories,
    products,
    fifoLots,
    customers,
    suppliers,
    movements,
    savedAtMs: nowMs,
  };
}

export function loadLocalTrialSample(storeId: string): LocalTrialSampleBundle | null {
  try {
    const raw = localStorage.getItem(`${LOCAL_TRIAL_SAMPLE_PREFIX}${storeId}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as LocalTrialSampleBundle;
    if (!parsed || !Array.isArray(parsed.products) || parsed.products.length === 0) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function saveLocalTrialSample(storeId: string, bundle: LocalTrialSampleBundle): void {
  try {
    localStorage.setItem(`${LOCAL_TRIAL_SAMPLE_PREFIX}${storeId}`, JSON.stringify(bundle));
  } catch {
    // ignore storage quota errors
  }
}

export function clearLocalTrialSample(storeId: string): void {
  try {
    localStorage.removeItem(`${LOCAL_TRIAL_SAMPLE_PREFIX}${storeId}`);
  } catch {
    // ignore
  }
}

export async function seedSampleData(
  storeId: string,
  storeFallback?: StoreSettings,
): Promise<void> {
  const path = `stores/${storeId}`;
  try {
    const nowMs = Date.now();
    const sRef = storeRef(storeId);
    const whRef = doc(subCol(storeId, 'warehouses'), 'wh_main');

    const [sSnap, wSnap, catCheck, prodCheck, custCheck, supCheck, lotCheck, movCheck] =
      await Promise.all([
        readWithTimeout(getDoc(sRef), 5000).catch(() => null),
        readWithTimeout(getDoc(whRef), 5000).catch(() => null),
        readWithTimeout(getDoc(doc(subCol(storeId, 'categories'), 'cat_tea_coffee')), 4000).catch(() => null),
        readWithTimeout(getDoc(doc(subCol(storeId, 'products'), 'prod_shan_tea')), 4000).catch(() => null),
        readWithTimeout(getDoc(doc(subCol(storeId, 'customers'), 'cust_mg_mg')), 4000).catch(() => null),
        readWithTimeout(getDoc(doc(subCol(storeId, 'suppliers'), 'sup_shan_trading')), 4000).catch(() => null),
        readWithTimeout(getDoc(doc(subCol(storeId, 'fifoLots'), 'lot_open_prod_shan_tea')), 4000).catch(() => null),
        readWithTimeout(getDoc(doc(subCol(storeId, 'inventoryMovements'), 'mov_open_prod_shan_tea')), 4000).catch(() => null),
      ]);

    // Check individual existence; only skip when a snapshot explicitly confirms exists()
    const batch = writeBatch(db);
    const whId = 'wh_main';
    let writeCount = 0;

    if (!wSnap?.exists()) {
      batch.set(whRef, {
        ownerId: storeId,
        code: 'MAIN',
        name: 'Main Store Warehouse',
        location: storeFallback?.address?.slice(0, 160) || 'Yangon HQ',
        isDefault: true,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      writeCount += 1;
    }

    const categories = [
      { id: 'cat_tea_coffee', name: 'Tea & Coffee', nameMm: 'လက်ဖက်ရည်နှင့် ကော်ဖီ' },
      { id: 'cat_grocery', name: 'Rice & Oil', nameMm: 'ဆန်နှင့် ဆီ' },
      { id: 'cat_beverage', name: 'Beverages', nameMm: 'အဖျော်ယမကာ' },
      { id: 'cat_hardware', name: 'POS Hardware', nameMm: 'POS စက်ပစ္စည်း' },
    ];
    if (!catCheck?.exists()) {
      for (const c of categories) {
        batch.set(doc(subCol(storeId, 'categories'), c.id), {
          ownerId: storeId,
          name: c.name,
          nameMm: c.nameMm,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
        writeCount += 1;
      }
    }

    const sampleProducts = [
      {
        id: 'prod_shan_tea',
        sku: 'NX-TEA-01',
        barcode: '885000100101',
        name: 'Shan Green Tea 50g',
        nameMm: 'ရှမ်းလက်ဖက်ခြောက် ၅၀ ဂရမ်',
        categoryId: 'cat_tea_coffee',
        unit: 'pack',
        retailPrice: 4500,
        wholesalePrice: 3800,
        lastCost: 2600,
        stock: 48,
        minStock: 10,
        imageUrl: SAMPLE_IMAGES.shanTea,
      },
      {
        id: 'prod_coffee_blend',
        sku: 'NX-COF-02',
        barcode: '885000100102',
        name: 'Eclipse Coffee Beans 250g',
        nameMm: 'ကော်ဖီစေ့အထူး ၂၅၀ ဂရမ်',
        categoryId: 'cat_tea_coffee',
        unit: 'bag',
        retailPrice: 18500,
        wholesalePrice: 15500,
        lastCost: 11200,
        stock: 28,
        minStock: 8,
        imageUrl: SAMPLE_IMAGES.coffee,
      },
      {
        id: 'prod_jasmine_rice',
        sku: 'NX-RICE-03',
        barcode: '885000100103',
        name: 'Premium Jasmine Rice 5kg',
        nameMm: 'ပေါ်ဆန်းမွှေးဆန် ၅ ကီလို',
        categoryId: 'cat_grocery',
        unit: 'sack',
        retailPrice: 24000,
        wholesalePrice: 21500,
        lastCost: 17000,
        stock: 32,
        minStock: 10,
        imageUrl: SAMPLE_IMAGES.rice,
      },
      {
        id: 'prod_sesame_oil',
        sku: 'NX-OIL-04',
        barcode: '885000100104',
        name: 'Cold-Pressed Sesame Oil 500ml',
        nameMm: 'နှမ်းဆီစစ် ၅၀၀ မီလီ',
        categoryId: 'cat_grocery',
        unit: 'bottle',
        retailPrice: 14500,
        wholesalePrice: 12800,
        lastCost: 9500,
        stock: 22,
        minStock: 6,
        imageUrl: SAMPLE_IMAGES.sesameOil,
      },
      {
        id: 'prod_sparkling_water',
        sku: 'NX-BEV-05',
        barcode: '885000100105',
        name: 'Sparkling Mineral Water 750ml',
        nameMm: 'ဆိုဒါရေသန့် ၇၅၀ မီလီ',
        categoryId: 'cat_beverage',
        unit: 'bottle',
        retailPrice: 3500,
        wholesalePrice: 2800,
        lastCost: 1900,
        stock: 7,
        minStock: 12,
        imageUrl: SAMPLE_IMAGES.water,
      },
      {
        id: 'prod_thermal_printer',
        sku: 'NX-POS-06',
        barcode: '885000100106',
        name: '80mm Thermal Receipt Printer',
        nameMm: '၈၀ မီလီ ဘောက်ချာပရင်တာ',
        categoryId: 'cat_hardware',
        unit: 'unit',
        retailPrice: 135000,
        wholesalePrice: 120000,
        lastCost: 92000,
        stock: 5,
        minStock: 3,
        imageUrl: SAMPLE_IMAGES.printer,
      },
    ];

    const productsMissing = !prodCheck?.exists();
    const lotsMissing = !lotCheck?.exists();
    const movsMissing = !movCheck?.exists();

    for (let i = 0; i < sampleProducts.length; i++) {
      const p = sampleProducts[i];
      if (productsMissing) {
        batch.set(doc(subCol(storeId, 'products'), p.id), {
          ownerId: storeId,
          sku: p.sku,
          barcode: p.barcode,
          name: p.name,
          nameMm: p.nameMm,
          categoryId: p.categoryId,
          unit: p.unit,
          retailPrice: p.retailPrice,
          wholesalePrice: p.wholesalePrice,
          lastCost: p.lastCost,
          stock: p.stock,
          minStock: p.minStock,
          imageUrl: p.imageUrl,
          isActive: true,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
        writeCount += 1;
      }
      // Initial FIFO opening cost lot (use deterministic ID only when missing)
      if (lotsMissing) {
        batch.set(doc(subCol(storeId, 'fifoLots'), `lot_open_${p.id}`), {
          ownerId: storeId,
          productId: p.id,
          warehouseId: whId,
          sourceType: 'opening',
          sourceRef: 'OPENING-BAL',
          unitCost: p.lastCost,
          qtyInitial: p.stock,
          qtyRemaining: p.stock,
          receivedAtMs: nowMs - (6 - i) * 86400000,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
        writeCount += 1;
      }
      if (movsMissing) {
        batch.set(doc(subCol(storeId, 'inventoryMovements'), `mov_open_${p.id}`), {
          ownerId: storeId,
          productId: p.id,
          productName: p.name,
          warehouseId: whId,
          type: 'opening',
          qtyChange: p.stock,
          unitCost: p.lastCost,
          refNo: 'OPENING-BAL',
          note: 'Initial sample inventory batch',
          createdAt: serverTimestamp(),
        });
        writeCount += 1;
      }
    }

    const sampleCustomers = [
      {
        id: 'cust_mg_mg',
        name: 'U Kyaw Min',
        phone: '09-450011223',
        address: 'Kamaryut, Yangon',
        tier: 'vip' as CustomerTier,
      },
      {
        id: 'cust_shwe_mart',
        name: 'Shwe Yee Minimart',
        phone: '09-798822334',
        address: 'Sanchaung, Yangon',
        tier: 'wholesale' as CustomerTier,
      },
    ];
    if (!custCheck?.exists()) {
      for (const c of sampleCustomers) {
        batch.set(doc(subCol(storeId, 'customers'), c.id), {
          ownerId: storeId,
          name: c.name,
          phone: c.phone,
          address: c.address,
          tier: c.tier,
          balance: 0,
          totalSpent: 0,
          points: 0,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
        writeCount += 1;
      }
    }

    const sampleSuppliers = [
      {
        id: 'sup_shan_trading',
        name: 'Shan Highland Trading Co.',
        contactName: 'Ko Tun Aung',
        phone: '09-421100998',
        address: 'Taunggyi, Shan State',
      },
      {
        id: 'sup_ayeyar_mills',
        name: 'Ayeyarwady Rice & Oil Mills',
        contactName: 'Daw Su Su',
        phone: '09-770055441',
        address: 'Bayintnaung, Yangon',
      },
    ];
    if (!supCheck?.exists()) {
      for (const s of sampleSuppliers) {
        batch.set(doc(subCol(storeId, 'suppliers'), s.id), {
          ownerId: storeId,
          name: s.name,
          contactName: s.contactName,
          phone: s.phone,
          address: s.address,
          balance: 0,
          totalPurchased: 0,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
        writeCount += 1;
      }
    }

    if (writeCount > 0) {
      batch.set(
        doc(subCol(storeId, 'auditLogs')),
        makeAuditPayload(storeId, 'SEED', 'store', 'Loaded sample catalog, FIFO cost lots, customers, and suppliers.'),
      );
      await commitOfflineSafe(batch.commit(), 'Seed sample store data');
    }

    // Mark sampleSeeded separately so a legacy root document quirk never rejects the entire sample batch
    try {
      if (sSnap?.exists()) {
        await commitOfflineSafe(
          updateDoc(sRef, { sampleSeeded: true, updatedAt: serverTimestamp() }),
          'Mark sample data seeded',
        );
      } else if (sSnap && !sSnap.exists()) {
        await commitOfflineSafe(
          setDoc(sRef, {
            ownerId: storeId,
            name: (storeFallback?.name?.trim() || 'Akt_A_SS Store').slice(0, 120),
            nameMm: (storeFallback?.nameMm?.trim() || 'Akt_A_SS အရောင်းဆိုင်').slice(0, 160),
            phone: (storeFallback?.phone?.trim() || '').slice(0, 40),
            address: (storeFallback?.address?.trim() || 'Yangon, Myanmar').slice(0, 240),
            currency: storeFallback?.currency || 'MMK',
            taxRate: typeof storeFallback?.taxRate === 'number' ? storeFallback.taxRate : 5,
            lowStockThreshold:
              typeof storeFallback?.lowStockThreshold === 'number'
                ? storeFallback.lowStockThreshold
                : 10,
            receiptFooter: (storeFallback?.receiptFooter?.trim() || 'Thank you for shopping with us!').slice(0, 240),
            language: storeFallback?.language || 'en',
            paymentAccounts: storeFallback?.paymentAccounts || {
              kbzpay: { accountName: 'Akt_A_SS Store', accountNo: '09-000-000-000' },
              wavepay: { accountName: 'Akt_A_SS Store', accountNo: '09-000-000-000' },
            },
            sampleSeeded: true,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          }),
          'Create store doc with sample flag',
        );
      }
    } catch (flagErr) {
      console.warn('Sample data loaded, could not update sampleSeeded flag:', flagErr);
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

// Categories CRUD
export async function saveCategory(
  storeId: string,
  input: { id?: string; name: string; nameMm?: string },
) {
  const col = subCol(storeId, 'categories');
  const ref = input.id ? doc(col, input.id) : doc(col);
  try {
    if (input.id) {
      const payload: Record<string, unknown> = {
        name: input.name.trim().slice(0, 80),
        updatedAt: serverTimestamp(),
      };
      if (input.nameMm !== undefined) payload.nameMm = input.nameMm.trim().slice(0, 120);
      await commitOfflineSafe(updateDoc(ref, payload), `Update category: ${input.name}`);
    } else {
      const payload: Record<string, unknown> = {
        ownerId: storeId,
        name: input.name.trim().slice(0, 80),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      };
      if (input.nameMm?.trim()) payload.nameMm = input.nameMm.trim().slice(0, 120);
      await commitOfflineSafe(setDoc(ref, payload), `Add category: ${input.name}`);
    }
  } catch (error) {
    handleFirestoreError(error, input.id ? OperationType.UPDATE : OperationType.CREATE, `stores/${storeId}/categories/${ref.id}`);
  }
}

export async function removeCategory(storeId: string, id: string) {
  try {
    await commitOfflineSafe(deleteDoc(doc(subCol(storeId, 'categories'), id)), 'Delete category');
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, `stores/${storeId}/categories/${id}`);
  }
}

// Warehouses CRUD
export async function saveWarehouse(
  storeId: string,
  input: { id?: string; code: string; name: string; location?: string; isDefault: boolean },
) {
  const col = subCol(storeId, 'warehouses');
  const ref = input.id ? doc(col, input.id) : doc(col);
  try {
    if (input.id) {
      const payload: Record<string, unknown> = {
        code: input.code.trim().toUpperCase().slice(0, 32),
        name: input.name.trim().slice(0, 100),
        isDefault: input.isDefault,
        updatedAt: serverTimestamp(),
      };
      if (input.location !== undefined) payload.location = input.location.trim().slice(0, 160);
      await commitOfflineSafe(updateDoc(ref, payload), `Update warehouse: ${input.name}`);
    } else {
      const payload: Record<string, unknown> = {
        ownerId: storeId,
        code: input.code.trim().toUpperCase().slice(0, 32),
        name: input.name.trim().slice(0, 100),
        isDefault: input.isDefault,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      };
      if (input.location?.trim()) payload.location = input.location.trim().slice(0, 160);
      await commitOfflineSafe(setDoc(ref, payload), `Add warehouse: ${input.name}`);
    }
  } catch (error) {
    handleFirestoreError(error, input.id ? OperationType.UPDATE : OperationType.CREATE, `stores/${storeId}/warehouses/${ref.id}`);
  }
}

// Products CRUD
export interface SaveProductInput {
  id?: string;
  sku: string;
  barcode?: string;
  name: string;
  nameMm?: string;
  categoryId: string;
  unit: string;
  retailPrice: number;
  wholesalePrice: number;
  lastCost: number;
  initialStock?: number;
  minStock: number;
  imageUrl?: string;
  brand?: string;
  batchNo?: string;
  mfgDate?: string;
  expiryDate?: string;
  location?: string;
  supplierName?: string;
  description?: string;
  isActive: boolean;
  warehouseId?: string;
}

export async function saveProduct(storeId: string, input: SaveProductInput): Promise<string> {
  assertTenantScope(storeId);
  const rl = writeRateLimiter.consume(`prod:${storeId}`);
  if (!rl.allowed) {
    throw new Error(`Too many product updates. Please retry in ${Math.ceil(rl.retryAfterMs / 1000)}s.`);
  }
  const retailPrice = Math.max(0, Number(input.retailPrice) || 0);
  const wholesalePrice = Math.max(0, Number(input.wholesalePrice) || 0);
  const lastCost = Math.max(0, Number(input.lastCost) || 0);
  const openingQty = Math.max(0, Number(input.initialStock) || 0);
  validateProductPayload({
    name: input.name,
    sku: input.sku,
    retailPrice,
    wholesalePrice,
    lastCost,
    stock: input.id ? 0 : openingQty,
  });

  const startMs = Date.now();
  const col = subCol(storeId, 'products');
  const ref = input.id ? doc(col, input.id) : doc(col);
  try {
    const cleanMfg = input.mfgDate !== undefined ? normalizeDateInput(input.mfgDate) : undefined;
    const cleanExp = input.expiryDate !== undefined ? normalizeDateInput(input.expiryDate) : undefined;
    if (input.id) {
      const payload: Record<string, unknown> = {
        sku: input.sku.trim().slice(0, 64),
        name: input.name.trim().slice(0, 140),
        categoryId: input.categoryId,
        unit: input.unit.trim().slice(0, 32),
        retailPrice,
        wholesalePrice,
        lastCost,
        minStock: Math.max(0, Number(input.minStock) || 0),
        isActive: input.isActive,
        updatedAt: serverTimestamp(),
      };
      if (input.barcode !== undefined) payload.barcode = input.barcode.trim().slice(0, 64);
      if (input.nameMm !== undefined) payload.nameMm = input.nameMm.trim().slice(0, 180);
      if (input.imageUrl !== undefined) payload.imageUrl = input.imageUrl.trim().slice(0, 300);
      if (input.brand !== undefined) payload.brand = input.brand.trim().slice(0, 80);
      if (input.batchNo !== undefined) payload.batchNo = input.batchNo.trim().slice(0, 64);
      if (cleanMfg !== undefined) payload.mfgDate = cleanMfg;
      if (cleanExp !== undefined) payload.expiryDate = cleanExp;
      if (input.location !== undefined) payload.location = input.location.trim().slice(0, 80);
      if (input.supplierName !== undefined) payload.supplierName = input.supplierName.trim().slice(0, 120);
      if (input.description !== undefined) payload.description = input.description.trim().slice(0, 300);

      if (syncManager.isEffectivelyOnline() && firestoreCircuitBreaker.canExecute()) {
        const { attempts } = await retryWithBackoff(
          () =>
            runTransaction(db, async (tx) => {
              const snap = await tx.get(ref);
              if (!snap.exists()) {
                throw new Error('Product no longer exists.');
              }
              tx.update(ref, payload);
              tx.set(
                doc(subCol(storeId, 'auditLogs')),
                makeAuditPayload(storeId, 'UPDATE', 'product', `Updated product ${input.name}`, input.sku),
              );
            }),
          { maxAttempts: 3, baseDelayMs: 120, label: 'saveProduct' },
        );
        firestoreCircuitBreaker.recordSuccess();
        runtimeMonitor.recordOp({ op: 'product_update', durationMs: Date.now() - startMs, ok: true, retries: attempts - 1 });
      } else {
        const batch = writeBatch(db);
        batch.update(ref, payload);
        batch.set(
          doc(subCol(storeId, 'auditLogs')),
          makeAuditPayload(storeId, 'UPDATE', 'product', `Updated product ${input.name}`, input.sku),
        );
        await commitOfflineSafe(batch.commit(), `Update product: ${input.name}`);
        runtimeMonitor.recordOp({ op: 'product_update_offline', durationMs: Date.now() - startMs, ok: true });
      }
    } else {
      const batch = writeBatch(db);
      const unitCost = lastCost;
      const payload: Record<string, unknown> = {
        ownerId: storeId,
        sku: input.sku.trim().slice(0, 64),
        name: input.name.trim().slice(0, 140),
        categoryId: input.categoryId,
        unit: input.unit.trim().slice(0, 32),
        retailPrice,
        wholesalePrice,
        lastCost: unitCost,
        stock: openingQty,
        minStock: Math.max(0, Number(input.minStock) || 0),
        isActive: input.isActive,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      };
      if (input.barcode?.trim()) payload.barcode = input.barcode.trim().slice(0, 64);
      if (input.nameMm?.trim()) payload.nameMm = input.nameMm.trim().slice(0, 180);
      if (input.imageUrl?.trim()) payload.imageUrl = input.imageUrl.trim().slice(0, 300);
      if (input.brand?.trim()) payload.brand = input.brand.trim().slice(0, 80);
      if (input.batchNo?.trim()) payload.batchNo = input.batchNo.trim().slice(0, 64);
      if (cleanMfg) payload.mfgDate = cleanMfg;
      if (cleanExp) payload.expiryDate = cleanExp;
      if (input.location?.trim()) payload.location = input.location.trim().slice(0, 80);
      if (input.supplierName?.trim()) payload.supplierName = input.supplierName.trim().slice(0, 120);
      if (input.description?.trim()) payload.description = input.description.trim().slice(0, 300);
      batch.set(ref, payload);

      if (openingQty > 0 && input.warehouseId) {
        const lotRef = doc(subCol(storeId, 'fifoLots'));
        const lotPayload: Record<string, unknown> = {
          ownerId: storeId,
          productId: ref.id,
          warehouseId: input.warehouseId,
          sourceType: 'opening',
          sourceRef: input.sku.trim().slice(0, 64),
          unitCost,
          qtyInitial: openingQty,
          qtyRemaining: openingQty,
          receivedAtMs: Date.now(),
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        };
        if (input.batchNo?.trim()) lotPayload.batchNo = input.batchNo.trim().slice(0, 64);
        if (cleanMfg) lotPayload.mfgDate = cleanMfg;
        if (cleanExp) lotPayload.expiryDate = cleanExp;
        batch.set(lotRef, lotPayload);
        batch.set(doc(subCol(storeId, 'inventoryMovements')), {
          ownerId: storeId,
          productId: ref.id,
          productName: input.name.trim().slice(0, 140),
          warehouseId: input.warehouseId,
          type: 'opening',
          qtyChange: openingQty,
          unitCost,
          refNo: input.sku.trim().slice(0, 64),
          note: cleanExp ? `Opening stock (Exp: ${cleanExp})` : 'Opening stock on creation',
          createdAt: serverTimestamp(),
        });
      }
      batch.set(
        doc(subCol(storeId, 'auditLogs')),
        makeAuditPayload(storeId, 'CREATE', 'product', `Added product ${input.name} (qty ${openingQty})`, input.sku),
      );
      await commitOfflineSafe(batch.commit(), `Add product: ${input.name}`);
      runtimeMonitor.recordOp({ op: 'product_create', durationMs: Date.now() - startMs, ok: true });
    }
    return ref.id;
  } catch (error) {
    firestoreCircuitBreaker.recordFailure(error);
    runtimeMonitor.recordOp({
      op: input.id ? 'product_update' : 'product_create',
      durationMs: Date.now() - startMs,
      ok: false,
      code: extractErrorCode(error),
      message: error instanceof Error ? error.message : 'Product save failed',
    });
    handleFirestoreError(error, input.id ? OperationType.UPDATE : OperationType.CREATE, `stores/${storeId}/products/${ref.id}`);
  }
}

export async function removeProduct(storeId: string, product: Product) {
  try {
    const batch = writeBatch(db);
    batch.delete(doc(subCol(storeId, 'products'), product.id));
    batch.set(
      doc(subCol(storeId, 'auditLogs')),
      makeAuditPayload(storeId, 'DELETE', 'product', `Deleted product ${product.name}`, product.sku),
    );
    await commitOfflineSafe(batch.commit(), `Delete product: ${product.name}`);
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, `stores/${storeId}/products/${product.id}`);
  }
}

// Customers CRUD
export async function saveCustomer(
  storeId: string,
  input: { id?: string; name: string; phone?: string; address?: string; tier: CustomerTier },
) {
  const col = subCol(storeId, 'customers');
  const ref = input.id ? doc(col, input.id) : doc(col);
  try {
    if (input.id) {
      const payload: Record<string, unknown> = {
        name: input.name.trim().slice(0, 120),
        tier: input.tier,
        updatedAt: serverTimestamp(),
      };
      if (input.phone !== undefined) payload.phone = input.phone.trim().slice(0, 40);
      if (input.address !== undefined) payload.address = input.address.trim().slice(0, 240);
      await commitOfflineSafe(updateDoc(ref, payload), `Update customer: ${input.name}`);
    } else {
      const payload: Record<string, unknown> = {
        ownerId: storeId,
        name: input.name.trim().slice(0, 120),
        tier: input.tier,
        balance: 0,
        totalSpent: 0,
        points: 0,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      };
      if (input.phone?.trim()) payload.phone = input.phone.trim().slice(0, 40);
      if (input.address?.trim()) payload.address = input.address.trim().slice(0, 240);
      await commitOfflineSafe(setDoc(ref, payload), `Add customer: ${input.name}`);
    }
  } catch (error) {
    handleFirestoreError(error, input.id ? OperationType.UPDATE : OperationType.CREATE, `stores/${storeId}/customers/${ref.id}`);
  }
}

export async function settleCustomerBalance(storeId: string, customer: Customer, paymentAmount: number) {
  const pay = Math.max(0, Math.min(customer.balance, paymentAmount));
  if (pay <= 0) return;
  try {
    const batch = writeBatch(db);
    batch.update(doc(subCol(storeId, 'customers'), customer.id), {
      balance: Math.max(0, customer.balance - pay),
      updatedAt: serverTimestamp(),
    });
    batch.set(
      doc(subCol(storeId, 'auditLogs')),
      makeAuditPayload(storeId, 'PAYMENT', 'customer', `Received credit payment of ${pay} from ${customer.name}`, customer.name),
    );
    await commitOfflineSafe(batch.commit(), `Customer payment: ${customer.name}`);
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `stores/${storeId}/customers/${customer.id}`);
  }
}

export async function removeCustomer(storeId: string, id: string) {
  try {
    await commitOfflineSafe(deleteDoc(doc(subCol(storeId, 'customers'), id)), 'Delete customer');
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, `stores/${storeId}/customers/${id}`);
  }
}

// Suppliers CRUD
export async function saveSupplier(
  storeId: string,
  input: {
    id?: string;
    name: string;
    contactName?: string;
    phone?: string;
    address?: string;
    paymentTermsDays?: number;
    preferredPaymentMethod?: SupplierPaymentMethod;
    isActive?: boolean;
  },
) {
  const col = subCol(storeId, 'suppliers');
  const ref = input.id ? doc(col, input.id) : doc(col);
  try {
    const terms =
      typeof input.paymentTermsDays === 'number' && Number.isFinite(input.paymentTermsDays)
        ? Math.max(0, Math.min(365, Math.round(input.paymentTermsDays)))
        : 0;
    if (input.id) {
      const payload: Record<string, unknown> = {
        name: input.name.trim().slice(0, 120),
        paymentTermsDays: terms,
        isActive: input.isActive !== false,
        updatedAt: serverTimestamp(),
      };
      if (input.contactName !== undefined) payload.contactName = input.contactName.trim().slice(0, 100);
      if (input.phone !== undefined) payload.phone = input.phone.trim().slice(0, 40);
      if (input.address !== undefined) payload.address = input.address.trim().slice(0, 240);
      if (input.preferredPaymentMethod) payload.preferredPaymentMethod = input.preferredPaymentMethod;
      await commitOfflineSafe(updateDoc(ref, payload), `Update supplier: ${input.name}`);
    } else {
      const payload: Record<string, unknown> = {
        ownerId: storeId,
        name: input.name.trim().slice(0, 120),
        balance: 0,
        creditBalance: 0,
        totalPurchased: 0,
        paymentTermsDays: terms,
        preferredPaymentMethod: input.preferredPaymentMethod || 'cash',
        isActive: input.isActive !== false,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      };
      if (input.contactName?.trim()) payload.contactName = input.contactName.trim().slice(0, 100);
      if (input.phone?.trim()) payload.phone = input.phone.trim().slice(0, 40);
      if (input.address?.trim()) payload.address = input.address.trim().slice(0, 240);
      await commitOfflineSafe(setDoc(ref, payload), `Add supplier: ${input.name}`);
    }
  } catch (error) {
    handleFirestoreError(error, input.id ? OperationType.UPDATE : OperationType.CREATE, `stores/${storeId}/suppliers/${ref.id}`);
  }
}

export async function settleSupplierBalance(storeId: string, supplier: Supplier, paymentAmount: number) {
  const pay = Math.max(0, Math.min(supplier.balance, paymentAmount));
  if (pay <= 0) return;
  try {
    const batch = writeBatch(db);
    batch.update(doc(subCol(storeId, 'suppliers'), supplier.id), {
      balance: Math.max(0, supplier.balance - pay),
      updatedAt: serverTimestamp(),
    });
    batch.set(
      doc(subCol(storeId, 'auditLogs')),
      makeAuditPayload(storeId, 'PAYMENT', 'supplier', `Paid supplier balance of ${pay} to ${supplier.name}`, supplier.name),
    );
    await commitOfflineSafe(batch.commit(), `Supplier payment: ${supplier.name}`);
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `stores/${storeId}/suppliers/${supplier.id}`);
  }
}

export async function removeSupplier(storeId: string, id: string) {
  try {
    await commitOfflineSafe(deleteDoc(doc(subCol(storeId, 'suppliers'), id)), 'Delete supplier');
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, `stores/${storeId}/suppliers/${id}`);
  }
}

// FIFO COGS Sales Checkout
export interface CheckoutCartLine {
  product: Product;
  qty: number;
  unitPrice: number;
  discount: number;
}

export interface CompleteSaleParams {
  storeId: string;
  warehouse: Warehouse;
  customer?: Customer | null;
  pricingTier: PricingTier;
  cart: CheckoutCartLine[];
  fifoLots: FifoLot[];
  stockMethod?: StockMethod;
  orderDiscount: number;
  taxRate: number;
  paymentMethod: PaymentMethod;
  splitPayments?: SplitPaymentPart[];
  paymentRef?: string;
  cashReceived?: number;
  note?: string;
  approvalRequestId?: string;
  manualModeOverride?: boolean;
  modeOverrideReason?: string;
  idempotencyKey?: string;
  invoiceNo?: string;
  onRetry?: (info: RetryInfo) => void;
  onQueued?: (info: { idempotencyKey: string; invoiceNo: string; total: number; reason: 'offline' | 'transient' }) => void;
  /** Internal: when true (replaying from offlineQueue), throw on transient outage so the queue keeps the item. */
  replayMode?: boolean;
}

function normalizeSaleTotals(params: {
  subtotal: number;
  orderDiscount: number;
  taxRate: number;
  totalCogs: number;
  paymentMethod: PaymentMethod;
  splitPayments?: SplitPaymentPart[];
  cashReceived?: number;
  customer?: Customer | null;
}) {
  const safeOrderDiscount = Math.max(0, Math.min(params.subtotal, params.orderDiscount));
  const taxableBase = Math.max(0, params.subtotal - safeOrderDiscount);
  const taxAmount = Math.round((taxableBase * Math.max(0, params.taxRate)) / 100);
  const total = Math.round(taxableBase + taxAmount);
  const roundedCogs = Math.round(params.totalCogs);
  const grossProfit = Math.round(taxableBase - roundedCogs);

  let normalizedSplit: SplitPaymentPart[] | undefined;
  let safeCash = total;
  let changeGiven = 0;
  let addedBalance = 0;

  if (params.paymentMethod === 'split') {
    normalizedSplit = (params.splitPayments || [])
      .map((p) => {
        const cleanAmt = Math.round(Math.max(0, Number(p.amount) || 0));
        const cleanRef = p.ref?.trim().slice(0, 80);
        return cleanRef
          ? { method: p.method, amount: cleanAmt, ref: cleanRef }
          : { method: p.method, amount: cleanAmt };
      })
      .filter((p) => p.amount > 0);
    if (normalizedSplit.length < 2 || normalizedSplit.length > 6) {
      throw new Error('Split payment requires between 2 and 6 payment methods with positive amounts.');
    }
    const splitTotal = normalizedSplit.reduce((acc, p) => acc + p.amount, 0);
    if (splitTotal < total) {
      throw new Error(`Split payment total (${splitTotal}) is less than grand total (${total}).`);
    }
    const nonCashTotal = normalizedSplit
      .filter((p) => p.method !== 'cash')
      .reduce((acc, p) => acc + p.amount, 0);
    if (nonCashTotal > total) {
      throw new Error('Non-cash split amounts cannot exceed the grand total.');
    }
    const creditTotal = normalizedSplit
      .filter((p) => p.method === 'credit')
      .reduce((acc, p) => acc + p.amount, 0);
    if (creditTotal > 0 && !params.customer) {
      throw new Error('Please select a customer when including Credit in a split payment.');
    }
    safeCash = splitTotal;
    changeGiven = Math.max(0, splitTotal - total);
    addedBalance = creditTotal;
  } else {
    safeCash = params.paymentMethod === 'cash' ? Math.max(0, params.cashReceived ?? total) : total;
    changeGiven = params.paymentMethod === 'cash' ? Math.max(0, safeCash - total) : 0;
    addedBalance = params.paymentMethod === 'credit' ? total : 0;
  }

  return {
    safeOrderDiscount,
    taxAmount,
    total,
    roundedCogs,
    grossProfit,
    normalizedSplit,
    safeCash,
    changeGiven,
    addedBalance,
  };
}

async function diagnoseCheckoutPermission(params: {
  storeId: string;
  productIds: string[];
  lotIds: string[];
  txOps: string[];
  salePayload?: Record<string, unknown> | null;
  movementPayloads?: Record<string, unknown>[];
  auditPayload?: Record<string, unknown> | null;
  triedLegacyMov?: boolean;
}): Promise<string> {
  const {
    storeId,
    productIds,
    lotIds,
    txOps,
    salePayload,
    movementPayloads = [],
    auditPayload,
    triedLegacyMov = false,
  } = params;
  const notes: string[] = [];
  const user = auth.currentUser;
  if (!user) return 'no-auth-user';
  const email = (user.email || '').trim().toLowerCase();
  if (!user.emailVerified) notes.push('emailVerified=false');
  if (!email) notes.push('email-missing');

  // 1. Inspect ID token claims (what Firestore Rules actually reads)
  try {
    const tr = await user.getIdTokenResult(false);
    const cEmail = typeof tr.claims.email === 'string' ? tr.claims.email : '';
    const cVerified = tr.claims.email_verified;
    if (cVerified !== true) notes.push(`token.email_verified=${String(cVerified)}`);
    if (!cEmail) notes.push('token.email-missing');
    else if (cEmail.toLowerCase() !== email) notes.push(`token.email=${cEmail}!=${email}`);
  } catch (e) {
    notes.push(`token.err=${extractErrorCode(e)}`);
  }

  // 2. Inspect exact payload keys against firestore.rules hasAll/hasOnly
  const checkKeys = (
    label: string,
    obj: Record<string, unknown>,
    hasAll: string[],
    hasOnly: string[],
  ) => {
    const keys = Object.keys(obj);
    const missing = hasAll.filter((k) => !(k in obj));
    const extra = keys.filter((k) => !hasOnly.includes(k));
    if (missing.length > 0) notes.push(`${label}.missing=[${missing.join(',')}]`);
    if (extra.length > 0) notes.push(`${label}.extra=[${extra.join(',')}]`);
    for (const k of keys) {
      const v = obj[k];
      if (v === undefined) notes.push(`${label}.${k}=undefined`);
      else if (typeof v === 'number' && !Number.isFinite(v)) notes.push(`${label}.${k}=${String(v)}`);
    }
  };

  if (salePayload) {
    checkKeys(
      'sale',
      salePayload,
      ['ownerId', 'invoiceNo', 'warehouseId', 'pricingTier', 'items', 'subtotal', 'discountAmount', 'taxAmount', 'total', 'totalCogs', 'grossProfit', 'refundedAmount', 'paymentMethod', 'status', 'saleDate', 'createdAt', 'updatedAt'],
      ['ownerId', 'invoiceNo', 'warehouseId', 'customerId', 'customerName', 'pricingTier', 'saleType', 'manualModeOverride', 'items', 'subtotal', 'discountAmount', 'taxAmount', 'total', 'totalCogs', 'grossProfit', 'refundedAmount', 'paymentMethod', 'splitPayments', 'paymentRef', 'cashReceived', 'changeGiven', 'status', 'note', 'voidReason', 'voidedAtMs', 'approvalRequestId', 'idempotencyKey', 'version', 'saleDate', 'createdAt', 'updatedAt'],
    );
    if (typeof salePayload.saleDate === 'string' && !/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(salePayload.saleDate)) {
      notes.push(`sale.saleDate-bad=${salePayload.saleDate}`);
    }
    if (Number(salePayload.discountAmount) > Number(salePayload.subtotal)) {
      notes.push('sale.discount>subtotal');
    }
    if (typeof salePayload.idempotencyKey === 'string' && salePayload.idempotencyKey.length > 120) {
      notes.push(`sale.idem-len=${salePayload.idempotencyKey.length}`);
    }
    if (!Array.isArray(salePayload.items) || salePayload.items.length === 0 || salePayload.items.length > 50) {
      notes.push(`sale.items-bad=${Array.isArray(salePayload.items) ? salePayload.items.length : typeof salePayload.items}`);
    }
  }

  for (let i = 0; i < movementPayloads.length; i += 1) {
    const mp = movementPayloads[i];
    checkKeys(
      `mov${i}`,
      mp,
      ['ownerId', 'productId', 'productName', 'warehouseId', 'type', 'qtyChange', 'unitCost', 'createdAt'],
      ['ownerId', 'productId', 'productName', 'warehouseId', 'type', 'qtyChange', 'unitCost', 'refNo', 'note', 'actorEmail', 'actorName', 'balanceAfter', 'idempotencyKey', 'createdAt'],
    );
    if (mp.qtyChange === 0) notes.push(`mov${i}.qtyChange=0`);
    if (typeof mp.actorName === 'string' && mp.actorName.length > 120) notes.push(`mov${i}.actorName-len`);
    if (typeof mp.actorEmail === 'string' && mp.actorEmail.length > 120) notes.push(`mov${i}.actorEmail-len`);
    if (typeof mp.idempotencyKey === 'string' && mp.idempotencyKey.length > 128) notes.push(`mov${i}.idem-len`);
    if (typeof mp.note === 'string' && mp.note.length > 200) notes.push(`mov${i}.note-len=${mp.note.length}`);
  }

  if (auditPayload) {
    checkKeys(
      'audit',
      auditPayload,
      ['ownerId', 'action', 'entity', 'summary', 'createdAt'],
      ['ownerId', 'action', 'entity', 'entityRef', 'summary', 'actorEmail', 'createdAt'],
    );
    if (typeof auditPayload.summary === 'string' && auditPayload.summary.length > 300) {
      notes.push(`audit.summary-len=${auditPayload.summary.length}`);
    }
  }

  // 3. Inspect live tenant license & role
  let licOwner = '';
  let licTypes = 'none';
  try {
    const licSnap = await getDoc(doc(db, 'tenantLicenses', storeId));
    if (!licSnap.exists()) {
      notes.push('license=missing');
    } else {
      const ld = licSnap.data() as Record<string, unknown>;
      licOwner = typeof ld.ownerEmail === 'string' ? ld.ownerEmail : '';
      const syncEnabled = ld.syncEnabled;
      const status = String(ld.status ?? 'missing');
      const exp = typeof ld.expiresAtMs === 'number' ? ld.expiresAtMs : 0;
      licTypes = `st=${typeof ld.status},sy=${typeof ld.syncEnabled}:${String(ld.syncEnabled)},ex=${typeof ld.expiresAtMs},d=${Math.round((exp - Date.now()) / 86400000)}`;
      if (syncEnabled !== true) notes.push(`license.syncEnabled=${String(syncEnabled)}`);
      if (status !== 'trial' && status !== 'active') notes.push(`license.status=${status}`);
      if (exp <= Date.now()) notes.push(`license.expired(${exp})`);
      if (!licOwner) notes.push('license.ownerEmail-missing');
      else if (email && licOwner.toLowerCase() !== email && user.uid !== storeId) {
        notes.push(`license.ownerEmail=${licOwner}!=${email}`);
      }
      if (licOwner && licOwner !== licOwner.toLowerCase()) {
        notes.push('license.ownerEmail-not-lowercase');
      }
    }
  } catch (e) {
    notes.push(`license.read-err=${extractErrorCode(e)}`);
  }

  if (user.uid !== storeId && email && licOwner.toLowerCase() !== email) {
    try {
      const emailKey = email.replace(/[^a-z0-9]/g, '_');
      const mSnap = await getDoc(doc(subCol(storeId, 'members'), emailKey));
      if (!mSnap.exists()) {
        notes.push(`member/${emailKey}=missing`);
      } else {
        const md = mSnap.data() as Record<string, unknown>;
        if (md.status !== 'active') notes.push(`member.status=${String(md.status)}`);
        if (!['admin', 'manager', 'cashier'].includes(String(md.role))) {
          notes.push(`member.role=${String(md.role)}`);
        }
      }
    } catch (e) {
      notes.push(`member.read-err=${extractErrorCode(e)}`);
    }
  }

  const tsKind = (v: unknown): string => {
    if (v === null || v === undefined) return 'missing';
    if (typeof v === 'object' && typeof (v as { toMillis?: unknown }).toMillis === 'function') return 'timestamp';
    return typeof v;
  };

  const prodInfo: string[] = [];
  for (const pid of productIds.slice(0, 3)) {
    try {
      const pSnap = await getDoc(doc(subCol(storeId, 'products'), pid));
      if (!pSnap.exists()) {
        notes.push(`prod/${pid}=missing`);
        continue;
      }
      const pd = pSnap.data() as Record<string, unknown>;
      if (pd.ownerId !== storeId) notes.push(`prod/${pid}.ownerId=${String(pd.ownerId)}`);
      const cKind = tsKind(pd.createdAt);
      if (cKind !== 'timestamp') notes.push(`prod/${pid}.createdAt=${cKind}`);
      if ('version' in pd && pd.version != null && typeof pd.version !== 'number') {
        notes.push(`prod/${pid}.version=${typeof pd.version}:${String(pd.version)}`);
      }
      if (typeof pd.stock !== 'number' || !Number.isFinite(pd.stock)) {
        notes.push(`prod/${pid}.stock=${typeof pd.stock}`);
      }
      prodInfo.push(`${pid}(s=${String(pd.stock)},v=${String(pd.version ?? 'none')},c=${cKind})`);
    } catch (e) {
      notes.push(`prod/${pid}.read-err=${extractErrorCode(e)}`);
    }
  }

  const lotInfo: string[] = [];
  for (const lid of lotIds.slice(0, 3)) {
    try {
      const lSnap = await getDoc(doc(subCol(storeId, 'fifoLots'), lid));
      if (!lSnap.exists()) {
        notes.push(`lot/${lid}=missing`);
        continue;
      }
      const ld = lSnap.data() as Record<string, unknown>;
      if (ld.ownerId !== storeId) notes.push(`lot/${lid}.ownerId=${String(ld.ownerId)}`);
      if (!productIds.includes(String(ld.productId))) notes.push(`lot/${lid}.productId=${String(ld.productId)}`);
      const cKind = tsKind(ld.createdAt);
      if (cKind !== 'timestamp') notes.push(`lot/${lid}.createdAt=${cKind}`);
      if ('version' in ld && ld.version != null && typeof ld.version !== 'number') {
        notes.push(`lot/${lid}.version=${typeof ld.version}:${String(ld.version)}`);
      }
      if (typeof ld.qtyRemaining !== 'number' || typeof ld.qtyInitial !== 'number') {
        notes.push(`lot/${lid}.qty-type-invalid`);
      }
      lotInfo.push(`${lid}(rem=${String(ld.qtyRemaining)}/${String(ld.qtyInitial)},v=${String(ld.version ?? 'none')},c=${cKind})`);
    } catch (e) {
      notes.push(`lot/${lid}.read-err=${extractErrorCode(e)}`);
    }
  }

  if (notes.length === 0) {
    const host = typeof window !== 'undefined' ? window.location.host : 'node';
    const dbShort = String(firebaseConfig.firestoreDatabaseId || 'default').slice(-12);
    const itemsArr = Array.isArray(salePayload?.items) ? (salePayload.items as Record<string, unknown>[]) : [];
    const item0 = itemsArr[0];
    const item0Meta = item0 ? `i0=${Object.keys(item0).length}` : 'i0=none';
    const saleSnap = salePayload
      ? `sale[tot=${String(salePayload.total)},sub=${String(salePayload.subtotal)},disc=${String(salePayload.discountAmount)},tax=${String(salePayload.taxAmount)},cogs=${String(salePayload.totalCogs)},gp=${String(salePayload.grossProfit)},pm=${String(salePayload.paymentMethod)},dt=${String(salePayload.saleDate)},wh=${String(salePayload.warehouseId)},idemLen=${typeof salePayload.idempotencyKey === 'string' ? salePayload.idempotencyKey.length : 0},${item0Meta}]`
      : 'sale[none]';
    const mov0 = movementPayloads[0];
    const movSnap = mov0
      ? `mov[q=${String(mov0.qtyChange)},uc=${String(mov0.unitCost)},t=${String(mov0.type)},keys=${Object.keys(mov0).length}]`
      : 'mov[none]';
    const audSnap = auditPayload
      ? `aud[a=${String(auditPayload.action)},len=${typeof auditPayload.summary === 'string' ? auditPayload.summary.length : 0},keys=${Object.keys(auditPayload).length}]`
      : 'aud[none]';
    notes.push(
      `all-client-checks-passed(host=${host};db=${dbShort};ops=${txOps.length};legacyCompat=${triedLegacyMov};licOwner=${licOwner || 'none'};lic[${licTypes}];${saleSnap};${movSnap};${audSnap};p=${prodInfo.join(',')};l=${lotInfo.join(',')})`,
    );
  }
  return notes.join('; ');
}

export async function completeSale(params: CompleteSaleParams): Promise<Sale> {
  const {
    storeId,
    warehouse,
    customer,
    pricingTier,
    cart,
    fifoLots,
    stockMethod = 'FIFO',
    orderDiscount,
    taxRate,
    paymentMethod,
    splitPayments,
    paymentRef,
    cashReceived,
    note,
    approvalRequestId,
    manualModeOverride,
    modeOverrideReason,
    idempotencyKey,
    onRetry,
    onQueued,
    replayMode = false,
  } = params;

  const startMs = Date.now();
  assertTenantScope(storeId);
  validateSaleRequest({
    storeId,
    warehouseId: warehouse.id,
    items: cart.map((l) => ({
      productId: l.product.id,
      qty: l.qty,
      unitPrice: l.unitPrice,
      discount: l.discount,
    })),
    orderDiscount,
    taxRate,
  });

  const rl = checkoutRateLimiter.consume(`checkout:${storeId}`);
  if (!rl.allowed) {
    throw new Error(`High checkout burst detected. Please retry in ${Math.max(1, Math.ceil(rl.retryAfterMs / 1000))}s.`);
  }

  const effectiveKey = idempotencyKey?.trim() || generateIdempotencyKey('sale');
  const saleDocId = toSafeDocId(effectiveKey, 'sale');
  const saleRef = doc(subCol(storeId, 'sales'), saleDocId);
  const invoiceNo = params.invoiceNo?.trim().slice(0, 48) || generateDocCode('INV');

  // Pre-validate payment math upfront before running transaction
  const previewTracker = new Map<string, { lot: FifoLot; remaining: number }>();
  for (const lot of fifoLots) {
    const qtyRemaining = Number(lot.qtyRemaining);
    if (
      lot.ownerId === storeId &&
      lot.warehouseId === warehouse.id &&
      Number.isFinite(qtyRemaining) &&
      qtyRemaining > 0
    ) {
      previewTracker.set(lot.id, { lot, remaining: qtyRemaining });
    }
  }
  const previewAlloc = buildSaleArtifactsFromLotMap({
    cart,
    lotTracker: previewTracker,
    stockMethod,
    warehouseId: warehouse.id,
    allowEstimatedCogs: true,
  });
  const previewTotals = normalizeSaleTotals({
    subtotal: previewAlloc.subtotal,
    orderDiscount,
    taxRate,
    totalCogs: previewAlloc.totalCogs,
    paymentMethod,
    splitPayments,
    cashReceived,
    customer,
  });

  const buildOptimisticSalePayload = (
    items: SaleItem[],
    subtotal: number,
    totals: ReturnType<typeof normalizeSaleTotals>,
  ): Record<string, unknown> => {
    const safeNum = (value: unknown, fallback = 0): number => {
      const parsed = Number(value);
      return Number.isFinite(parsed) ? parsed : fallback;
    };
    const roundedSubtotal = Math.max(0, Math.round(safeNum(subtotal)));
    const roundedDiscount = Math.max(0, Math.min(roundedSubtotal, Math.round(safeNum(totals.safeOrderDiscount))));
    const safeTax = Math.max(0, Math.round(safeNum(totals.taxAmount)));
    const safeTotal = Math.max(0, Math.round(safeNum(totals.total)));
    const safeCogs = Math.max(0, Math.round(safeNum(totals.roundedCogs)));
    const safeGrossProfit = Math.round(safeNum(totals.grossProfit));
    const safeCash = Math.max(0, Math.round(safeNum(totals.safeCash)));
    const safeChange = Math.max(0, Math.round(safeNum(totals.changeGiven)));
    const cleanItems: SaleItem[] = items.map((item) => ({
      ...item,
      sku: String(item.sku || 'SKU').slice(0, 64),
      name: String(item.name || 'Item').slice(0, 140),
      qty: Math.max(1, Math.floor(safeNum(item.qty, 1))),
      unitPrice: Math.max(0, safeNum(item.unitPrice)),
      discount: Math.max(0, safeNum(item.discount)),
      lineTotal: Math.max(0, safeNum(item.lineTotal)),
      unitCogs: Math.max(0, safeNum(item.unitCogs)),
      lineCogs: Math.max(0, Math.round(safeNum(item.lineCogs))),
    }));
    const payload: Record<string, unknown> = {
      ownerId: storeId,
      invoiceNo,
      idempotencyKey: effectiveKey,
      warehouseId: warehouse.id,
      customerName: customer ? customer.name.slice(0, 120) : 'Walk-in Customer',
      pricingTier,
      saleType: pricingTier,
      items: cleanItems,
      subtotal: roundedSubtotal,
      discountAmount: roundedDiscount,
      taxAmount: safeTax,
      total: safeTotal,
      totalCogs: safeCogs,
      grossProfit: safeGrossProfit,
      refundedAmount: 0,
      paymentMethod,
      cashReceived: safeCash,
      changeGiven: safeChange,
      status: 'completed',
      saleDate: todayIsoDate(),
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };
    if (totals.normalizedSplit) payload.splitPayments = totals.normalizedSplit;
    if (customer) payload.customerId = customer.id;
    if (paymentRef?.trim()) payload.paymentRef = paymentRef.trim().slice(0, 80);
    if (note?.trim()) payload.note = note.trim().slice(0, 240);
    if (approvalRequestId?.trim()) payload.approvalRequestId = approvalRequestId.trim().slice(0, 128);
    if (manualModeOverride) payload.manualModeOverride = true;
    return payload;
  };

  const enqueueGracefulOfflineSale = async (reason: 'offline' | 'transient'): Promise<Sale> => {
    // Guard oversell locally and deduct product + FIFO/FEFO lot stock immediately in the local cache
    offlineStockCache.reserveOfflineSale({
      storeId,
      idempotencyKey: effectiveKey,
      warehouseId: warehouse.id,
      stockMethod,
      cart,
      baseProducts: cart.map((line) => line.product),
      baseLots: fifoLots,
      todayIso: todayIsoDate(),
      invoiceNo,
    });

    const fallbackPayload = buildOptimisticSalePayload(
      previewAlloc.saleItems,
      previewAlloc.subtotal,
      previewTotals,
    );
    // Strip non-serializable callbacks before persisting to localStorage offline queue
    const { onRetry: _onRetry, onQueued: _onQueued, replayMode: _replayMode, ...serializableParams } = params;
    try {
      offlineQueue.enqueue({
        idempotencyKey: effectiveKey,
        storeId,
        kind: 'pos_sale',
        label: `Sale ${invoiceNo} (${previewTotals.total})`,
        payload: {
          ...serializableParams,
          idempotencyKey: effectiveKey,
          invoiceNo,
        } as unknown as Record<string, unknown>,
      });
    } catch (enqueueErr) {
      // Roll back local reservation if durable enqueue fails
      offlineStockCache.releaseReservation(storeId, effectiveKey);
      throw enqueueErr;
    }
    onQueued?.({
      idempotencyKey: effectiveKey,
      invoiceNo,
      total: previewTotals.total,
      reason,
    });
    runtimeMonitor.recordOp({
      op: 'sale_queued_offline',
      durationMs: Date.now() - startMs,
      ok: true,
    });
    return {
      id: saleDocId,
      ...(fallbackPayload as unknown as Omit<Sale, 'id'>),
      createdAt: { seconds: Math.floor(Date.now() / 1000), nanoseconds: 0 },
    };
  };

  // Graceful degradation when offline or circuit breaker is open
  if (!syncManager.isEffectivelyOnline() || !firestoreCircuitBreaker.canExecute()) {
    if (replayMode) {
      const offlineErr = new Error('Still offline or cloud unavailable; keeping sale in queue.') as Error & { code: string };
      offlineErr.code = 'unavailable';
      throw offlineErr;
    }
    return enqueueGracefulOfflineSale('offline');
  }

  // Use fresh product/warehouse-scoped lot queries inside the transaction.
  const uniqueProductIds = Array.from(new Set(cart.map((line) => line.product.id)));

  let failingPath = `stores/${storeId}/sales/${saleRef.id}`;
  let failingOp: OperationType = OperationType.WRITE;
  let txOps: string[] = [];
  let lastSalePayload: Record<string, unknown> | null = null;
  let lastMovementPayloads: Record<string, unknown>[] = [];
  let lastAuditPayload: Record<string, unknown> | null = null;
  let tokenRefreshedOnce = false;
  let triedLegacyMov = false;

  // Wait for Firestore network enablement to settle before starting checkout.
  await syncManager.awaitNetworkReady();
  if (auth.currentUser) {
    try {
      await auth.currentUser.getIdToken(false);
    } catch {
      // Continue with the existing token; Firestore Rules remain authoritative.
    }
  }

  const runCheckoutAttempt = (opts: { includeExtendedMovementMeta: boolean; legacyVersionCompat: boolean }) =>
    retryWithBackoff(
      async () => {
        const { includeExtendedMovementMeta, legacyVersionCompat } = opts;
        // Fetch current lot IDs per product before opening the transaction because
        // the Firestore Web JS SDK's tx.get() only accepts DocumentReference objects.
        const lotIdsByProduct = new Map<string, string[]>();
        await Promise.all(
          uniqueProductIds.map(async (pid) => {
            failingPath = `stores/${storeId}/fifoLots [productId: ${pid}]`;
            failingOp = OperationType.LIST;
            const ids = new Set<string>();
            for (const lot of fifoLots) {
              if (lot.ownerId === storeId && lot.productId === pid && lot.id && Number(lot.qtyRemaining) > 0) {
                ids.add(lot.id);
              }
            }
            const lotQuery = query(subCol(storeId, 'fifoLots'), where('productId', '==', pid));
            try {
              const snap = await getDocsFromServer(lotQuery);
              const skipDepleted = snap.docs.length > 25;
              for (const d of snap.docs) {
                if (!skipDepleted || Number(d.data().qtyRemaining) > 0) {
                  ids.add(d.id);
                }
              }
            } catch (err) {
              const code = extractErrorCode(err);
              if (code === 'permission-denied' || code === 'unauthenticated') throw err;
              const snap = await getDocs(lotQuery);
              const skipDepleted = snap.docs.length > 25;
              for (const d of snap.docs) {
                if (!skipDepleted || Number(d.data().qtyRemaining) > 0) {
                  ids.add(d.id);
                }
              }
            }
            lotIdsByProduct.set(pid, Array.from(ids));
          }),
        );

        return runTransaction(db, async (tx) => {
          txOps = [];
          // 1. Idempotency guard: if this saleDocId already exists, return it without re-deducting stock
          failingPath = `stores/${storeId}/sales/${saleRef.id}`;
          failingOp = OperationType.GET;
          const existingSaleSnap = await tx.get(saleRef);
          if (existingSaleSnap.exists()) {
            const existingData = existingSaleSnap.data();
            if (existingData.idempotencyKey !== effectiveKey) {
              throw new Error('Idempotency key conflict: the sale document belongs to a different checkout request.');
            }
            runtimeMonitor.recordIdempotencyHit();
            return {
              id: existingSaleSnap.id,
              ...(existingData as Omit<Sale, 'id'>),
            };
          }

          // 2. Read authoritative product, warehouse, lot, and customer state before any writes.
          const warehouseRef = doc(subCol(storeId, 'warehouses'), warehouse.id);
          failingPath = `stores/${storeId}/warehouses/${warehouse.id}`;
          failingOp = OperationType.GET;
          const warehouseSnap = await tx.get(warehouseRef);
          if (!warehouseSnap.exists()) {
            throw new Error('Selected warehouse no longer exists. Refresh the POS and try again.');
          }
          const liveWarehouse = warehouseSnap.data();
          if (liveWarehouse.ownerId !== storeId) {
            throw new Error('Selected warehouse does not belong to this store.');
          }

          const productSnaps = new Map<string, {
            stock: number;
            version: unknown;
            ownerId: unknown;
            isActive: boolean;
            name: string;
            sku: string;
            ref: ReturnType<typeof doc>;
          }>();
          for (const pid of uniqueProductIds) {
            failingPath = `stores/${storeId}/products/${pid}`;
            failingOp = OperationType.GET;
            const productRef = doc(subCol(storeId, 'products'), pid);
            const pSnap = await tx.get(productRef);
            if (!pSnap.exists()) {
              throw new Error(`Product ${pid} no longer exists. Refresh the POS and try again.`);
            }
            const pData = pSnap.data();
            const stock = Number(pData.stock);
            if (
              pData.ownerId !== storeId ||
              !Number.isFinite(stock) ||
              stock < 0 ||
              pData.isActive === false
            ) {
              throw new Error(`Product ${String(pData.name ?? pid)} has invalid ownership, status, or stock data.`);
            }
            productSnaps.set(pid, {
              stock,
              version: pData.version,
              ownerId: pData.ownerId,
              isActive: pData.isActive !== false,
              name: String(pData.name ?? pid),
              sku: String(pData.sku ?? ''),
              ref: productRef,
            });
          }

          const liveLotTracker = new Map<string, {
            lot: FifoLot & { version?: unknown };
            remaining: number;
            qtyInitial: number;
            version: unknown;
          }>();
          const driftWarnings: string[] = [];
          for (const pid of uniqueProductIds) {
            failingPath = `stores/${storeId}/fifoLots [productId: ${pid}]`;
            failingOp = OperationType.GET;
            const lotIds = lotIdsByProduct.get(pid) ?? [];
            const lotSnaps = await Promise.all(
              lotIds.map((lotId) => tx.get(doc(subCol(storeId, 'fifoLots'), lotId))),
            );
            let aggregateLotStock = 0;

            for (const lotSnap of lotSnaps) {
              if (!lotSnap.exists()) continue;
              const lotData = lotSnap.data() as unknown as FifoLot;
              const remaining = Number(lotData.qtyRemaining);
              const qtyInitial = Number(lotData.qtyInitial);
              const unitCost = Number(lotData.unitCost);
              const receivedAtMs = Number(lotData.receivedAtMs);

              if (
                lotData.ownerId !== storeId ||
                lotData.productId !== pid ||
                typeof lotData.warehouseId !== 'string' ||
                !Number.isFinite(remaining) ||
                !Number.isFinite(qtyInitial) ||
                !Number.isFinite(unitCost) ||
                !Number.isFinite(receivedAtMs) ||
                remaining < 0 ||
                qtyInitial < 0 ||
                remaining > qtyInitial ||
                unitCost < 0
              ) {
                throw new Error(`FIFO lot ${lotSnap.id} has invalid ownership or quantity/cost data. Stock dispatch was stopped.`);
              }

              aggregateLotStock += remaining;
              if (remaining <= 0) continue;
              liveLotTracker.set(lotSnap.id, {
                lot: { ...lotData, id: lotSnap.id, qtyRemaining: remaining },
                remaining,
                qtyInitial,
                version: lotData.version,
              });
            }

            const liveProduct = productSnaps.get(pid);
            if (!liveProduct) throw new Error(`Product ${pid} could not be loaded.`);
            const tolerance = 0.000001;
            if (Math.abs(aggregateLotStock - liveProduct.stock) > tolerance) {
              // Historical drift (e.g., from earlier offline/legacy ops) must not permanently
              // deadlock checkout when both product stock and warehouse lots cover the sale.
              // Log the mismatch for manager reconciliation in Inventory & FIFO.
              driftWarnings.push(
                `${liveProduct.name}: product ${liveProduct.stock} vs lots ${aggregateLotStock}`,
              );
            }

            const selectedWarehouseStock = Array.from(liveLotTracker.values())
              .filter((entry) => entry.lot.productId === pid && entry.lot.warehouseId === warehouse.id)
              .reduce((sum, entry) => sum + entry.remaining, 0);
            const requiredQty = cart
              .filter((line) => line.product.id === pid)
              .reduce((sum, line) => sum + Math.floor(Number(line.qty)), 0);
            if (selectedWarehouseStock + tolerance < requiredQty) {
              throw new Error(
                `Insufficient stock in the selected warehouse for ${liveProduct.name}. Available ${selectedWarehouseStock}, required ${requiredQty}.`,
              );
            }
          }

          let liveCustomer: {
            balance: number;
            totalSpent: number;
            points: number;
            version: unknown;
          } | null = null;
          if (customer) {
            failingPath = `stores/${storeId}/customers/${customer.id}`;
            failingOp = OperationType.GET;
            const customerSnap = await tx.get(doc(subCol(storeId, 'customers'), customer.id));
            if (!customerSnap.exists()) {
              throw new Error('Selected customer no longer exists. Refresh the POS and try again.');
            }
            const customerData = customerSnap.data();
            const balance = Number(customerData.balance ?? 0);
            const totalSpent = Number(customerData.totalSpent ?? 0);
            const points = Number(customerData.points ?? 0);
            if (
              customerData.ownerId !== storeId ||
              !Number.isFinite(balance) ||
              !Number.isFinite(totalSpent) ||
              !Number.isFinite(points)
            ) {
              throw new Error('Selected customer has invalid ownership or balance data.');
            }
            liveCustomer = {
              balance,
              totalSpent,
              points,
              version: customerData.version,
            };
          }

          // 3. Recompute FIFO/FEFO COGS and totals from live transactional state
          const alloc = buildSaleArtifactsFromLotMap({
            cart,
            lotTracker: liveLotTracker,
            stockMethod,
            warehouseId: warehouse.id,
            allowEstimatedCogs: false,
          });
          const totals = normalizeSaleTotals({
            subtotal: alloc.subtotal,
            orderDiscount,
            taxRate,
            totalCogs: alloc.totalCogs,
            paymentMethod,
            splitPayments,
            cashReceived,
            customer,
          });

          assertValidSaleTotals({
            subtotal: alloc.subtotal,
            discountAmount: totals.safeOrderDiscount,
            taxAmount: totals.taxAmount,
            total: totals.total,
            totalCogs: totals.roundedCogs,
          });

          const salePayload = buildOptimisticSalePayload(alloc.saleItems, alloc.subtotal, totals);

          // 4. Aggregate qty & weighted-average COGS per product (handles duplicate SKU lines accurately)
          const qtyByProduct = aggregateSaleItemsByProduct(alloc.saleItems);

          // Validate all product stock & customer invariants BEFORE staging any transaction writes
          for (const [pid, info] of qtyByProduct.entries()) {
            const liveProd = productSnaps.get(pid);
            if (!liveProd) {
              throw new Error(`Product ${info.name} could not be loaded. Sale was blocked.`);
            }
            if (liveProd.stock < info.qty) {
              throw new Error(`Insufficient product stock for ${liveProd.name}. Available ${liveProd.stock}, required ${info.qty}.`);
            }
          }
          if (customer && !liveCustomer) {
            throw new Error('Customer balance could not be validated. Sale was blocked.');
          }

          const maybeVersionPatch = (raw: unknown): { version: number } | Record<string, never> => {
            if (legacyVersionCompat && (raw === undefined || raw === null)) {
              return {};
            }
            return { version: nextDocVersion(raw) };
          };

          // 5. Commit all writes atomically inside transaction with deterministic idempotent doc IDs
          failingOp = OperationType.WRITE;
          txOps = [];
          lastSalePayload = salePayload;
          lastMovementPayloads = [];
          txOps.push(`sales/${saleRef.id}:create`);
          tx.set(saleRef, salePayload);

          for (const [pid, info] of qtyByProduct.entries()) {
            const liveProd = productSnaps.get(pid);
            if (liveProd) {
              txOps.push(`products/${pid}:update`);
              tx.update(doc(subCol(storeId, 'products'), pid), {
                stock: liveProd.stock - info.qty,
                ...maybeVersionPatch(liveProd.version),
                updatedAt: serverTimestamp(),
              });
            }
            txOps.push('inventoryMovements:create');
            const liveProdAfter = productSnaps.get(pid);
            const movDocId = toSafeDocId(`${effectiveKey}_${pid}`, 'mov');
            const movPayload: Record<string, unknown> = {
              ownerId: storeId,
              productId: pid,
              productName: info.name.slice(0, 140),
              warehouseId: warehouse.id,
              type: 'sale',
              qtyChange: -info.qty,
              unitCost: info.unitCogs,
              refNo: invoiceNo,
              note: `POS sale (${pricingTier} · ${stockMethod})`,
              ...(includeExtendedMovementMeta
                ? makeMovementMeta({
                    balanceAfter: liveProdAfter ? Math.max(0, liveProdAfter.stock - info.qty) : undefined,
                    idempotencyKey: `${effectiveKey}:${pid}`,
                  })
                : {}),
              createdAt: serverTimestamp(),
            };
            lastMovementPayloads.push(movPayload);
            tx.set(doc(subCol(storeId, 'inventoryMovements'), movDocId), movPayload);
          }

          for (const lotId of alloc.changedLots) {
            const entry = liveLotTracker.get(lotId);
            if (entry) {
              txOps.push(`fifoLots/${lotId}:update`);
              tx.update(doc(subCol(storeId, 'fifoLots'), lotId), {
                qtyRemaining: Math.min(entry.qtyInitial, Math.max(0, entry.remaining)),
                ...maybeVersionPatch(entry.version),
                updatedAt: serverTimestamp(),
              });
            }
          }

          if (customer && liveCustomer) {
            const earnedPoints = Math.floor(totals.total / 1000);
            txOps.push(`customers/${customer.id}:update`);
            tx.update(doc(subCol(storeId, 'customers'), customer.id), {
              balance: liveCustomer.balance + totals.addedBalance,
              totalSpent: liveCustomer.totalSpent + totals.total,
              points: liveCustomer.points + earnedPoints,
              ...maybeVersionPatch(liveCustomer.version),
              updatedAt: serverTimestamp(),
            });
          }

          const paymentSummary = totals.normalizedSplit
            ? `SPLIT (${totals.normalizedSplit.map((p) => `${p.method.toUpperCase()} ${p.amount}`).join(' + ')})`
            : paymentMethod.toUpperCase();

          txOps.push('auditLogs:create');
          const auditPayload = makeAuditPayload(
            storeId,
            'SALE',
            'sale',
            `Completed ${invoiceNo} [${pricingTier.toUpperCase()}${manualModeOverride ? ' · MANUAL OVERRIDE' : ''}] · ${totals.total} via ${paymentSummary} (COGS: ${totals.roundedCogs})`.slice(0, 300),
            invoiceNo,
          );
          lastAuditPayload = auditPayload;
          tx.set(doc(subCol(storeId, 'auditLogs'), toSafeDocId(`sale_aud_${effectiveKey}`, 'aud')), auditPayload);

          if (manualModeOverride) {
            txOps.push('auditLogs:override');
            tx.set(
              doc(subCol(storeId, 'auditLogs'), toSafeDocId(`sale_ovr_${effectiveKey}`, 'aud')),
              makeAuditPayload(
                storeId,
                'POS_MODE_OVERRIDE',
                'sale',
                `[WARNING] ${invoiceNo} completed with manual ${pricingTier.toUpperCase()} override (${customer ? customer.name : 'Walk-in'})${modeOverrideReason ? ` · ${modeOverrideReason.slice(0, 100)}` : ''}`.slice(0, 300),
                invoiceNo,
              ),
            );
          }

          if (driftWarnings.length > 0) {
            txOps.push('auditLogs:stock_drift');
            tx.set(
              doc(subCol(storeId, 'auditLogs'), toSafeDocId(`sale_drift_${effectiveKey}`, 'aud')),
              makeAuditPayload(
                storeId,
                'STOCK_DRIFT_WARN',
                'inventory',
                `[WARNING] ${invoiceNo} completed with stock drift (${driftWarnings.join('; ')}). Reconcile in Inventory.`.slice(0, 300),
                invoiceNo,
              ),
            );
          }

          failingPath = `stores/${storeId}/sales/${saleRef.id} [tx: ${txOps.join(', ')}]`;
          failingOp = OperationType.WRITE;

          return {
            id: saleRef.id,
            ...(salePayload as unknown as Omit<Sale, 'id'>),
            createdAt: { seconds: Math.floor(Date.now() / 1000), nanoseconds: 0 },
          };
        });
      },
      {
        maxAttempts: 4,
        baseDelayMs: 140,
        maxDelayMs: 2500,
        jitter: true,
        label: 'completeSale',
        onRetry,
      },
    );

  try {
    let runResult: Awaited<ReturnType<typeof runCheckoutAttempt>>;
    try {
      runResult = await runCheckoutAttempt({
        includeExtendedMovementMeta: true,
        legacyVersionCompat: false,
      });
    } catch (firstErr) {
      if (extractErrorCode(firstErr) === 'permission-denied') {
        if (auth.currentUser && !tokenRefreshedOnce) {
          tokenRefreshedOnce = true;
          await auth.currentUser.getIdToken(true).catch(() => {});
        }
        try {
          runResult = await runCheckoutAttempt({
            includeExtendedMovementMeta: true,
            legacyVersionCompat: false,
          });
        } catch (secondErr) {
          if (extractErrorCode(secondErr) === 'permission-denied') {
            triedLegacyMov = true;
            runResult = await runCheckoutAttempt({
              includeExtendedMovementMeta: false,
              legacyVersionCompat: true,
            });
            console.warn(
              'Checkout succeeded with legacy-compatible movement/version fields; the deployed Firestore ruleset appears older than local firestore.rules.',
            );
          } else {
            throw secondErr;
          }
        }
      } else {
        throw firstErr;
      }
    }
    const { value: committedSale, attempts } = runResult;

    firestoreCircuitBreaker.recordSuccess();
    runtimeMonitor.recordOp({
      op: 'sale_checkout',
      durationMs: Date.now() - startMs,
      ok: true,
      retries: attempts - 1,
    });
    return committedSale;
  } catch (error) {
    firestoreCircuitBreaker.recordFailure(error);
    runtimeMonitor.recordOp({
      op: 'sale_checkout',
      durationMs: Date.now() - startMs,
      ok: false,
      code: extractErrorCode(error),
      message: error instanceof Error ? error.message : 'Checkout failed',
    });
    // Graceful degradation: on transient outage, queue idempotently for auto-replay instead of losing the sale
    if (isTransientError(error)) {
      if (replayMode) throw error;
      return enqueueGracefulOfflineSale('transient');
    }
    if (replayMode && isSyncConflictError(error).isConflict) {
      throw error;
    }
    if (extractErrorCode(error) === 'permission-denied') {
      const updatedLotIds = txOps
        .filter((op) => op.startsWith('fifoLots/') && op.endsWith(':update'))
        .map((op) => op.slice('fifoLots/'.length, -':update'.length));
      const diag = await diagnoseCheckoutPermission({
        storeId,
        productIds: uniqueProductIds,
        lotIds: updatedLotIds,
        txOps,
        salePayload: lastSalePayload,
        movementPayloads: lastMovementPayloads,
        auditPayload: lastAuditPayload,
        triedLegacyMov,
      }).catch(() => '');
      if (diag) {
        failingPath = `${failingPath} | diag: ${diag}`;
      }
    }
    handleFirestoreError(error, failingOp, failingPath);
  }
}

function buildSyncConflictAuditPayload(
  storeId: string,
  action: string,
  summary: string,
  entityRef: string,
) {
  return makeAuditPayload(storeId, action, 'sync_conflict', summary.slice(0, 300), entityRef);
}

async function writeAuditLogSafely(params: {
  storeId: string;
  action: string;
  summary: string;
  entityRef: string;
  idempotencyKey: string;
}): Promise<void> {
  const { storeId, action, summary, entityRef, idempotencyKey } = params;
  if (!syncManager.isEffectivelyOnline() || !firestoreCircuitBreaker.canExecute()) {
    try {
      offlineQueue.enqueue({
        idempotencyKey,
        storeId,
        kind: 'pos_audit_log',
        label: `${action} ${entityRef}`,
        payload: { storeId, action, entity: 'sync_conflict', summary, entityRef },
      });
    } catch {
      // Best-effort offline audit enqueue
    }
    return;
  }
  try {
    await setDoc(
      doc(subCol(storeId, 'auditLogs'), toSafeDocId(idempotencyKey, 'aud')),
      buildSyncConflictAuditPayload(storeId, action, summary, entityRef),
    );
  } catch {
    try {
      offlineQueue.enqueue({
        idempotencyKey,
        storeId,
        kind: 'pos_audit_log',
        label: `${action} ${entityRef}`,
        payload: { storeId, action, entity: 'sync_conflict', summary, entityRef },
      });
    } catch {
      // Best-effort audit persistence
    }
  }
}

async function recordSyncConflict(params: {
  storeId: string;
  idempotencyKey: string;
  saleParams: CompleteSaleParams;
  reasonCode: string;
  errorMessage: string;
}): Promise<SyncConflict> {
  const { storeId, idempotencyKey, saleParams, reasonCode, errorMessage } = params;
  const conflictId = toSafeDocId(`conflict_${idempotencyKey}`, 'cnf');
  const nowMs = Date.now();
  const invoiceNo = (saleParams.invoiceNo?.trim() || generateDocCode('INV')).slice(0, 48);

  const items: SyncConflictItem[] = saleParams.cart.slice(0, 50).map((line) => ({
    productId: String(line.product.id).slice(0, 128),
    sku: String(line.product.sku || 'SKU').slice(0, 64),
    name: String(line.product.name || 'Item').slice(0, 140),
    qty: Math.max(1, Math.floor(Number(line.qty) || 1)),
    unitPrice: Math.max(0, Number(line.unitPrice) || 0),
    discount: Math.max(0, Number(line.discount) || 0),
  }));

  const rawSubtotal = items.reduce(
    (sum, item) => sum + Math.max(0, item.unitPrice * item.qty - item.discount),
    0,
  );
  const safeDisc = Math.max(0, Math.min(rawSubtotal, Number(saleParams.orderDiscount) || 0));
  const taxable = Math.max(0, rawSubtotal - safeDisc);
  const taxAmt = Math.round((taxable * Math.max(0, Number(saleParams.taxRate) || 0)) / 100);
  const total = Math.max(0, Math.round(taxable + taxAmt));

  const {
    onRetry: _onRetry,
    onQueued: _onQueued,
    replayMode: _replayMode,
    fifoLots: _omitLots,
    ...restParams
  } = saleParams;
  let salePayloadJson = JSON.stringify({
    ...restParams,
    fifoLots: [],
    idempotencyKey,
    invoiceNo,
  });
  if (salePayloadJson.length > 58000) {
    // Strip verbose image/description fields from product snapshots if payload is unusually large
    const compactCart = saleParams.cart.map((line) => ({
      ...line,
      product: {
        id: line.product.id,
        ownerId: line.product.ownerId,
        sku: line.product.sku,
        name: line.product.name,
        categoryId: line.product.categoryId,
        unit: line.product.unit,
        retailPrice: line.product.retailPrice,
        wholesalePrice: line.product.wholesalePrice,
        lastCost: line.product.lastCost,
        stock: line.product.stock,
        minStock: line.product.minStock,
        isActive: line.product.isActive,
      },
    }));
    salePayloadJson = JSON.stringify({
      ...restParams,
      cart: compactCart,
      fifoLots: [],
      idempotencyKey,
      invoiceNo,
    }).slice(0, 58000);
  }

  const baseRecord: SyncConflict = {
    id: conflictId,
    ownerId: storeId,
    idempotencyKey: idempotencyKey.slice(0, 128),
    invoiceNo,
    warehouseId: saleParams.warehouse.id,
    ...(saleParams.customer?.id ? { customerId: saleParams.customer.id } : {}),
    ...(saleParams.customer?.name ? { customerName: saleParams.customer.name.slice(0, 120) } : {}),
    pricingTier: saleParams.pricingTier,
    paymentMethod: saleParams.paymentMethod,
    total,
    items,
    reasonCode: reasonCode.slice(0, 64) || 'SYNC_CONFLICT',
    errorMessage: errorMessage.slice(0, 400) || 'Offline sale failed validation during sync.',
    status: 'open',
    salePayloadJson,
    createdAtMs: nowMs,
    localOnly: true,
  };

  // Persist locally immediately so owner/manager never loses visibility
  syncConflictsStore.upsertLocalConflict(baseRecord);

  // Best-effort sync to Firestore syncConflicts collection matching isValidSyncConflict rules
  if (syncManager.isEffectivelyOnline() && firestoreCircuitBreaker.canExecute()) {
    try {
      const firestorePayload: Record<string, unknown> = {
        ownerId: baseRecord.ownerId,
        idempotencyKey: baseRecord.idempotencyKey,
        invoiceNo: baseRecord.invoiceNo,
        warehouseId: baseRecord.warehouseId,
        pricingTier: baseRecord.pricingTier,
        paymentMethod: baseRecord.paymentMethod,
        total: baseRecord.total,
        items: baseRecord.items,
        reasonCode: baseRecord.reasonCode,
        errorMessage: baseRecord.errorMessage,
        status: 'open',
        salePayloadJson: baseRecord.salePayloadJson,
        createdAtMs: baseRecord.createdAtMs,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      };
      if (baseRecord.customerId) firestorePayload.customerId = baseRecord.customerId;
      if (baseRecord.customerName) firestorePayload.customerName = baseRecord.customerName;

      await setDoc(doc(subCol(storeId, 'syncConflicts'), conflictId), firestorePayload);
      syncConflictsStore.upsertLocalConflict({ ...baseRecord, localOnly: false });
      baseRecord.localOnly = false;
    } catch {
      // Keep localOnly: true; manager can still see and resolve locally
    }
  }

  await writeAuditLogSafely({
    storeId,
    action: 'SYNC_CONFLICT_CREATED',
    summary: `Offline sale ${invoiceNo} (${total}) moved to Sync Conflicts [${baseRecord.reasonCode}]: ${baseRecord.errorMessage}`.slice(0, 300),
    entityRef: conflictId,
    idempotencyKey: `aud_cnf_create_${idempotencyKey}`,
  });

  return baseRecord;
}

export async function resolveSyncConflict(params: {
  storeId: string;
  conflict: SyncConflict;
  resolution: SyncConflictResolution;
  note: string;
  refundAmount?: number;
  actorEmail?: string;
  warehouses?: Warehouse[];
  products?: Product[];
  fifoLots?: FifoLot[];
  stockMethod?: StockMethod;
}): Promise<{ resolvedSaleId?: string }> {
  const {
    storeId,
    conflict,
    resolution,
    note,
    refundAmount,
    actorEmail,
    warehouses = [],
    products = [],
    fifoLots = [],
    stockMethod = 'FIFO',
  } = params;

  assertTenantScope(storeId);
  const cleanNote = note.trim().slice(0, 400);
  if (cleanNote.length < 3) {
    throw new Error('Please enter a resolution note (at least 3 characters) for the audit trail.');
  }
  if (conflict.status === 'resolved') {
    throw new Error('This sync conflict has already been resolved.');
  }

  const nowMs = Date.now();
  const safeEmail = (actorEmail || auth.currentUser?.email || '').trim().slice(0, 120) || undefined;
  let resolvedSaleId: string | undefined;
  let normalizedRefund: number | undefined;

  if (resolution === 'partial_refund') {
    const parsedRefund = Math.round(Number(refundAmount));
    if (!Number.isFinite(parsedRefund) || parsedRefund <= 0 || parsedRefund > conflict.total) {
      throw new Error(`Refund amount must be between 1 and ${conflict.total}.`);
    }
    normalizedRefund = parsedRefund;

    // If a matching sale doc somehow exists on server, update its refundedAmount transactionally
    if (syncManager.isEffectivelyOnline() && firestoreCircuitBreaker.canExecute()) {
      const candidateSaleId = toSafeDocId(conflict.idempotencyKey, 'sale');
      const saleRef = doc(subCol(storeId, 'sales'), candidateSaleId);
      try {
        await runTransaction(db, async (tx) => {
          const snap = await tx.get(saleRef);
          if (!snap.exists()) return;
          const data = snap.data();
          if (data.ownerId !== storeId) return;
          if (data.status === 'refunded' || data.status === 'voided') return;
          const saleTotal = Number(data.total) || conflict.total;
          const currentRefunded = Math.max(0, Number(data.refundedAmount) || 0);
          if (currentRefunded >= saleTotal) return;
          const nextRefunded = Math.min(saleTotal, currentRefunded + parsedRefund);
          if (nextRefunded <= currentRefunded) return;
          tx.update(saleRef, {
            refundedAmount: nextRefunded,
            status: nextRefunded >= saleTotal ? 'refunded' : 'partial_refund',
            updatedAt: serverTimestamp(),
          });
          resolvedSaleId = snap.id;
        });
      } catch {
        // Sale doc may not exist for an aborted offline conflict; still log resolution and audit trail
      }
    }
  }

  if (resolution === 'fulfill_from_stock') {
    if (!syncManager.isEffectivelyOnline() || !firestoreCircuitBreaker.canExecute()) {
      throw new Error('Internet connection is required to fulfill a conflict from live server stock.');
    }
    let parsedPayload: CompleteSaleParams;
    try {
      parsedPayload = JSON.parse(conflict.salePayloadJson) as CompleteSaleParams;
    } catch {
      throw new Error('Conflict payload could not be parsed for fulfillment.');
    }
    const matchedWarehouse =
      warehouses.find((w) => w.id === parsedPayload.warehouse?.id) || parsedPayload.warehouse;
    if (!matchedWarehouse?.id) {
      throw new Error('Original warehouse is missing; cannot fulfill from stock.');
    }

    const liveProductMap = new Map<string, Product>(products.map((p) => [p.id, p]));
    const refreshedCart = parsedPayload.cart.map((line) => ({
      ...line,
      product: liveProductMap.get(line.product.id) ?? line.product,
    }));

    const committed = await completeSale({
      ...parsedPayload,
      storeId,
      warehouse: matchedWarehouse,
      cart: refreshedCart,
      fifoLots,
      stockMethod: parsedPayload.stockMethod || stockMethod,
      idempotencyKey: `resolve_${conflict.id}`.slice(0, 120),
      invoiceNo: conflict.invoiceNo,
      note: `[Conflict Resolved] ${cleanNote}`.slice(0, 240),
      replayMode: true,
    });
    resolvedSaleId = committed.id;
  }

  // Persist resolved status to Firestore if online & doc exists
  let persistedCloud = false;
  if (syncManager.isEffectivelyOnline() && firestoreCircuitBreaker.canExecute()) {
    try {
      const conflictRef = doc(subCol(storeId, 'syncConflicts'), conflict.id);
      const existing = await getDoc(conflictRef);
      if (existing.exists()) {
        const updatePatch: Record<string, unknown> = {
          status: 'resolved',
          resolution,
          resolutionNote: cleanNote,
          resolvedAtMs: nowMs,
          updatedAt: serverTimestamp(),
        };
        if (normalizedRefund !== undefined) updatePatch.refundAmount = normalizedRefund;
        if (safeEmail) updatePatch.resolvedByEmail = safeEmail;
        if (resolvedSaleId) updatePatch.resolvedSaleId = resolvedSaleId;
        await updateDoc(conflictRef, updatePatch);
        persistedCloud = true;
      }
    } catch (err) {
      // If conflict is cloud-backed, surface update errors loudly; if localOnly, fall back cleanly
      if (!conflict.localOnly) {
        handleFirestoreError(err, OperationType.UPDATE, `stores/${storeId}/syncConflicts/${conflict.id}`);
      }
    }
  }

  // Ensure local store reflects resolution immediately
  syncConflictsStore.markLocalConflictResolved(storeId, conflict.id, {
    resolution,
    resolutionNote: cleanNote,
    ...(normalizedRefund !== undefined ? { refundAmount: normalizedRefund } : {}),
    ...(safeEmail ? { resolvedByEmail: safeEmail } : {}),
    ...(resolvedSaleId ? { resolvedSaleId } : {}),
    resolvedAtMs: nowMs,
    localOnly: !persistedCloud,
  });

  const actionMap: Record<SyncConflictResolution, string> = {
    void: 'SYNC_CONFLICT_VOID',
    fulfill_from_stock: 'SYNC_CONFLICT_FULFILL',
    partial_refund: 'SYNC_CONFLICT_PARTIAL_REFUND',
  };
  const extraDetail =
    resolution === 'partial_refund'
      ? ` · Refund: ${normalizedRefund}`
      : resolution === 'fulfill_from_stock' && resolvedSaleId
        ? ` · Sale: ${resolvedSaleId}`
        : '';

  await writeAuditLogSafely({
    storeId,
    action: actionMap[resolution],
    summary: `Resolved ${conflict.invoiceNo} (${conflict.total}) via ${resolution.toUpperCase()}${extraDetail}${safeEmail ? ` by ${safeEmail}` : ''} · ${cleanNote}`.slice(0, 300),
    entityRef: conflict.id,
    idempotencyKey: `aud_cnf_res_${conflict.id}_${resolution}`,
  });

  return { resolvedSaleId };
}

// Register durable offline replay handler for queued POS sales (idempotent via saleDocId)
offlineQueue.registerHandler('pos_sale', async (op) => {
  const payload = op.payload as unknown as CompleteSaleParams;
  try {
    await completeSale({
      ...payload,
      idempotencyKey: op.idempotencyKey,
      replayMode: true,
    });
    // Server transaction committed; release local reservation so UI reads server truth without double-deduction
    offlineStockCache.releaseReservation(op.storeId, op.idempotencyKey);
  } catch (err) {
    const classification = isSyncConflictError(err);
    if (classification.isConflict) {
      await recordSyncConflict({
        storeId: op.storeId,
        idempotencyKey: op.idempotencyKey,
        saleParams: payload,
        reasonCode: classification.reasonCode,
        errorMessage: classification.message,
      });
      // Release reservation because server did NOT commit this deduction
      offlineStockCache.releaseReservation(op.storeId, op.idempotencyKey);
      // Return normally so offlineQueue removes the aborted item instead of looping in dead_letter
      return;
    }
    throw err;
  }
});

// Batch-flush queued POS companion audit logs safely under Firestore's 500-op writeBatch limit
offlineQueue.registerBatchHandler('pos_audit_log', async (ops) => {
  if (ops.length === 0) return;
  const chunks = chunkForBatch(ops, 450);
  for (const chunk of chunks) {
    const batch = writeBatch(db);
    for (const op of chunk) {
      const p = op.payload as {
        storeId: string;
        action: string;
        entity: string;
        summary: string;
        entityRef?: string;
      };
      const auditRef = doc(subCol(p.storeId, 'auditLogs'), toSafeDocId(op.idempotencyKey, 'aud'));
      batch.set(
        auditRef,
        makeAuditPayload(p.storeId, p.action, p.entity, p.summary, p.entityRef),
      );
    }
    await batch.commit();
  }
});

export async function logPosModeSwitchAudit(params: {
  storeId: string;
  fromMode: PricingTier;
  toMode: PricingTier;
  oldTotal: number;
  newTotal: number;
  itemCount: number;
  customerName: string;
  actorName?: string;
  actorEmail?: string;
  reason?: string;
}): Promise<void> {
  const {
    storeId,
    fromMode,
    toMode,
    oldTotal,
    newTotal,
    itemCount,
    customerName,
    actorName,
    actorEmail,
    reason,
  } = params;
  const summary = `Switched cart (${itemCount} item${itemCount === 1 ? '' : 's'}, ${customerName}) from ${fromMode.toUpperCase()} (${oldTotal.toLocaleString()}) → ${toMode.toUpperCase()} (${newTotal.toLocaleString()})${actorName ? ` by ${actorName}` : ''}${actorEmail ? ` (${actorEmail})` : ''}${reason?.trim() ? ` · Reason: ${reason.trim().slice(0, 80)}` : ''}`.slice(0, 300);
  const entityRef = `${fromMode}_to_${toMode}`;
  const idemKey = generateIdempotencyKey('pos_aud');
  if (!syncManager.isEffectivelyOnline() || !firestoreCircuitBreaker.canExecute()) {
    try {
      offlineQueue.enqueue({
        idempotencyKey: idemKey,
        storeId,
        kind: 'pos_audit_log',
        label: `Mode switch ${fromMode.toUpperCase()} → ${toMode.toUpperCase()}`,
        payload: { storeId, action: 'POS_MODE_SWITCH', entity: 'pos', summary, entityRef },
      });
    } catch {
      // ignore queue full for non-critical audit log
    }
    return;
  }
  try {
    await commitOfflineSafe(
      setDoc(
        doc(subCol(storeId, 'auditLogs'), toSafeDocId(idemKey, 'aud')),
        makeAuditPayload(storeId, 'POS_MODE_SWITCH', 'pos', summary, entityRef),
      ),
      'Log POS mode switch',
    );
  } catch (error) {
    console.warn('Could not write POS mode switch audit log:', error);
  }
}

// Purchases & FIFO/FEFO Lot Creation
export interface ReceivePurchaseParams {
  storeId: string;
  supplier: Supplier;
  warehouse: Warehouse;
  items: {
    product: Product;
    qty: number;
    unitCost: number;
    batchNo?: string;
    mfgDate?: string;
    expiryDate?: string;
  }[];
  paidAmount: number;
  supplierInvoiceNo?: string;
  dueDate?: string;
  paidMethod?: SupplierPaymentMethod;
  fundingSource?: CashFundingSource;
  activeShift?: Shift | null;
  note?: string;
}

export async function receivePurchase(params: ReceivePurchaseParams) {
  const {
    storeId,
    supplier,
    warehouse,
    items,
    paidAmount,
    supplierInvoiceNo,
    dueDate,
    paidMethod = 'cash',
    fundingSource = 'SAFE',
    activeShift,
    note,
  } = params;
  assertTenantScope(storeId);
  const poNumber = generateDocCode('PO');
  const grnNumber = generateDocCode('GRN');
  const poRef = doc(subCol(storeId, 'purchases'));
  const nowMs = Date.now();
  const purchaseDate = todayIsoDate();

  let total = 0;
  const poItems: PurchaseItem[] = [];
  const qtyByProduct = new Map<string, { qty: number; lastCost: number }>();
  const lotLines: Array<{
    productId: string;
    productName: string;
    qty: number;
    unitCost: number;
    cleanExp?: string;
    cleanMfg?: string;
    batchNo?: string;
  }> = [];

  for (const line of items) {
    const qty = Math.max(1, Math.floor(line.qty));
    const unitCost = Math.max(0, Number(line.unitCost) || 0);
    const lineTotal = Math.round(qty * unitCost);
    const cleanExp = normalizeDateInput(line.expiryDate);
    const cleanMfg = normalizeDateInput(line.mfgDate);
    total += lineTotal;

    poItems.push({
      productId: line.product.id,
      sku: line.product.sku,
      name: line.product.name,
      qty,
      unitCost,
      lineTotal,
    });

    const prev = qtyByProduct.get(line.product.id);
    qtyByProduct.set(line.product.id, {
      qty: (prev?.qty ?? 0) + qty,
      lastCost: unitCost,
    });

    lotLines.push({
      productId: line.product.id,
      productName: line.product.name,
      qty,
      unitCost,
      cleanExp,
      cleanMfg,
      batchNo: line.batchNo?.trim() ? line.batchNo.trim().slice(0, 64) : undefined,
    });
  }

  const safePaid = Math.max(0, Math.min(total, Math.round(paidAmount)));
  const resolvedSource: CashFundingSource =
    paidMethod === 'cash' ? (fundingSource === 'DRAWER' ? 'DRAWER' : 'SAFE') : 'BANK';
  if (safePaid > 0 && paidMethod === 'cash' && resolvedSource === 'DRAWER' && (!activeShift || activeShift.status !== 'open')) {
    throw new Error('No open cash register shift found. Open a shift first or choose Safe / Petty Cash.');
  }
  const paymentStatus: PurchasePaymentStatus =
    safePaid >= total ? 'paid' : safePaid > 0 ? 'partial' : 'credit';

  // Compute due date if omitted and supplier has payment terms
  let resolvedDueDate = normalizeDateInput(dueDate);
  if (!resolvedDueDate && (supplier.paymentTermsDays || 0) > 0) {
    const base = new Date(`${purchaseDate}T00:00:00`);
    base.setDate(base.getDate() + (supplier.paymentTermsDays || 0));
    resolvedDueDate = `${base.getFullYear()}-${String(base.getMonth() + 1).padStart(2, '0')}-${String(
      base.getDate(),
    ).padStart(2, '0')}`;
  }

  const poPayload: Record<string, unknown> = {
    ownerId: storeId,
    poNumber,
    grnNumber,
    supplierId: supplier.id,
    supplierName: supplier.name.slice(0, 120),
    warehouseId: warehouse.id,
    items: poItems,
    total,
    paidAmount: safePaid,
    paymentStatus,
    status: 'received',
    purchaseDate,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };
  if (supplierInvoiceNo?.trim()) poPayload.supplierInvoiceNo = supplierInvoiceNo.trim().slice(0, 64);
  if (resolvedDueDate) poPayload.dueDate = resolvedDueDate;
  if (safePaid > 0) {
    poPayload.paidMethod = paidMethod;
    poPayload.fundingSource = resolvedSource;
  }
  if (note?.trim()) poPayload.note = note.trim().slice(0, 240);

  const unpaid = Math.max(0, total - safePaid);
  const cashFromDrawer = paidMethod === 'cash' && resolvedSource === 'DRAWER' ? safePaid : 0;
  const paymentNo = generateDocCode('SUPPAY');
  const payRef = doc(subCol(storeId, 'supplierPayments'));
  const supplierRef = doc(subCol(storeId, 'suppliers'), supplier.id);
  const shiftRef = cashFromDrawer > 0 && activeShift ? doc(subCol(storeId, 'shifts'), activeShift.id) : null;

  const writeCommonDocs = (
    writer: { set: (ref: ReturnType<typeof doc>, data: Record<string, unknown>) => unknown },
  ) => {
    for (const line of lotLines) {
      const lotPayload: Record<string, unknown> = {
        ownerId: storeId,
        productId: line.productId,
        warehouseId: warehouse.id,
        sourceType: 'purchase',
        sourceRef: poNumber,
        unitCost: line.unitCost,
        qtyInitial: line.qty,
        qtyRemaining: line.qty,
        receivedAtMs: nowMs,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      };
      if (line.batchNo) lotPayload.batchNo = line.batchNo;
      if (line.cleanMfg) lotPayload.mfgDate = line.cleanMfg;
      if (line.cleanExp) lotPayload.expiryDate = line.cleanExp;
      writer.set(doc(subCol(storeId, 'fifoLots')), lotPayload);

      writer.set(doc(subCol(storeId, 'inventoryMovements')), {
        ownerId: storeId,
        productId: line.productId,
        productName: line.productName.slice(0, 140),
        warehouseId: warehouse.id,
        type: 'purchase',
        qtyChange: line.qty,
        unitCost: line.unitCost,
        refNo: poNumber,
        note: line.cleanExp ? `Received from ${supplier.name} (Exp: ${line.cleanExp})` : `Received from ${supplier.name}`,
        ...makeMovementMeta({
          idempotencyKey: `PO:${poNumber}:${line.productId}`,
        }),
        createdAt: serverTimestamp(),
      });
    }

    writer.set(poRef, poPayload);

    if (safePaid > 0) {
      const payDoc: Record<string, unknown> = {
        ownerId: storeId,
        paymentNo,
        supplierId: supplier.id,
        supplierName: supplier.name.slice(0, 120),
        paymentDate: purchaseDate,
        totalAmount: safePaid,
        cashFromDrawer,
        creditNoteUsed: 0,
        creditAdded: 0,
        parts: [{ method: paidMethod, amount: safePaid, fundingSource: resolvedSource }],
        allocations: [{ purchaseId: poRef.id, poNumber, amount: safePaid }],
        status: 'posted',
        idempotencyKey: `SUPPAY_PO_${poNumber}_${nowMs}`.slice(0, 120),
        note: `Initial payment on ${poNumber} (${grnNumber})`.slice(0, 240),
        createdAtMs: nowMs,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      };
      if (cashFromDrawer > 0 && activeShift) payDoc.shiftId = activeShift.id;
      if (auth.currentUser?.email) payDoc.createdByEmail = auth.currentUser.email.slice(0, 120);
      writer.set(payRef, payDoc);

      if (cashFromDrawer > 0 && activeShift) {
        writer.set(doc(subCol(storeId, 'cashDrawerTransactions')), {
          ownerId: storeId,
          shiftId: activeShift.id,
          type: 'PAY_OUT_SUPPLIER',
          direction: 'out',
          amount: cashFromDrawer,
          refNo: paymentNo,
          supplierPaymentId: payRef.id,
          note: `COD Purchase ${poNumber} — ${supplier.name.slice(0, 80)}`.slice(0, 240),
          actorEmail: (auth.currentUser?.email || '').slice(0, 120),
          createdAtMs: nowMs,
          createdAt: serverTimestamp(),
        });
      }
    }

    writer.set(
      doc(subCol(storeId, 'auditLogs')),
      makeAuditPayload(
        storeId,
        'PURCHASE',
        'purchase',
        `Received ${poNumber} (${grnNumber}) from ${supplier.name} · Total ${total}, Paid ${safePaid}${unpaid > 0 ? ` (AP +${unpaid})` : ''}`,
        poNumber,
      ),
    );
  };

  try {
    if (syncManager.isEffectivelyOnline()) {
      await syncManager.awaitNetworkReady();
      await retryWithBackoff(
        () =>
          runTransaction(db, async (tx) => {
            const productEntries = Array.from(qtyByProduct.entries());
            const productRefs = productEntries.map(([pid]) => doc(subCol(storeId, 'products'), pid));
            const [productSnaps, supplierSnap, shiftSnap] = await Promise.all([
              Promise.all(productRefs.map((r) => tx.get(r))),
              tx.get(supplierRef),
              shiftRef ? tx.get(shiftRef) : Promise.resolve(null),
            ]);
            if (!supplierSnap.exists()) {
              throw new Error('Selected supplier no longer exists. Refresh and try again.');
            }
            const liveSupplier = supplierSnap.data();

            for (let i = 0; i < productEntries.length; i += 1) {
              const pSnap = productSnaps[i];
              if (!pSnap.exists()) {
                throw new Error(`Product ${productEntries[i][0]} no longer exists. Refresh and try again.`);
              }
              const pData = pSnap.data();
              const info = productEntries[i][1];
              const liveStock = Math.max(0, Number(pData.stock) || 0);
              tx.update(productRefs[i], {
                stock: liveStock + info.qty,
                lastCost: info.lastCost,
                version: nextDocVersion(pData.version),
                updatedAt: serverTimestamp(),
              });
            }

            tx.update(supplierRef, {
              balance: Math.max(0, Number(liveSupplier.balance) || 0) + unpaid,
              totalPurchased: Math.max(0, Number(liveSupplier.totalPurchased) || 0) + total,
              updatedAt: serverTimestamp(),
            });

            if (shiftRef && shiftSnap) {
              if (!shiftSnap.exists() || shiftSnap.data().status !== 'open') {
                throw new Error('Cash register shift is no longer open.');
              }
              const sData = shiftSnap.data();
              const nextPayOut = Math.round((Number(sData.payOutSupplierCash) || 0) + cashFromDrawer);
              const nextExpected = Math.max(
                0,
                Math.round(
                  (Number(sData.openingCash) || 0) +
                    (Number(sData.cashSalesTotal) || 0) +
                    (Number(sData.payInTotal) || 0) -
                    nextPayOut -
                    (Number(sData.payOutExpensesCash) || 0) -
                    (Number(sData.payOutOtherCash) || 0),
                ),
              );
              tx.update(shiftRef, {
                payOutSupplierCash: nextPayOut,
                expectedCash: nextExpected,
                updatedAt: serverTimestamp(),
              });
            }

            writeCommonDocs({
              set: (ref, data) => tx.set(ref, data),
            });
          }),
        { maxAttempts: 3, baseDelayMs: 120, label: 'receivePurchase' },
      );
    } else {
      const batch = writeBatch(db);
      for (const [pid, info] of qtyByProduct.entries()) {
        const orig = items.find((it) => it.product.id === pid)?.product;
        batch.update(doc(subCol(storeId, 'products'), pid), {
          stock: Math.max(0, Number(orig?.stock) || 0) + info.qty,
          lastCost: info.lastCost,
          updatedAt: serverTimestamp(),
        });
      }
      batch.update(supplierRef, {
        balance: supplier.balance + unpaid,
        totalPurchased: supplier.totalPurchased + total,
        updatedAt: serverTimestamp(),
      });
      if (shiftRef && activeShift) {
        const nextPayOut = Math.round((Number(activeShift.payOutSupplierCash) || 0) + cashFromDrawer);
        const nextExpected = Math.max(
          0,
          Math.round(
            activeShift.openingCash +
              activeShift.cashSalesTotal +
              (Number(activeShift.payInTotal) || 0) -
              nextPayOut -
              (Number(activeShift.payOutExpensesCash) || 0) -
              (Number(activeShift.payOutOtherCash) || 0),
          ),
        );
        batch.update(shiftRef, {
          payOutSupplierCash: nextPayOut,
          expectedCash: nextExpected,
          updatedAt: serverTimestamp(),
        });
      }
      writeCommonDocs({
        set: (ref, data) => batch.set(ref, data),
      });
      await commitOfflineSafe(batch.commit(), `Purchase ${poNumber}`);
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `stores/${storeId}/purchases/${poRef.id}`);
  }
}

// Manual Inventory Adjustment
export async function adjustStock(params: {
  storeId: string;
  product: Product;
  warehouseId: string;
  fifoLots: FifoLot[];
  stockMethod?: StockMethod;
  direction: 'in' | 'out';
  qty: number;
  unitCost: number;
  batchNo?: string;
  mfgDate?: string;
  expiryDate?: string;
  note: string;
}) {
  const {
    storeId,
    product,
    warehouseId,
    fifoLots,
    stockMethod = 'FIFO',
    direction,
    qty,
    unitCost,
    batchNo,
    mfgDate,
    expiryDate,
    note,
  } = params;
  const amount = Math.max(1, Math.floor(qty));
  assertTenantScope(storeId);
  const productRef = doc(subCol(storeId, 'products'), product.id);
  const cleanExp = normalizeDateInput(expiryDate);
  const cleanMfg = normalizeDateInput(mfgDate);

  const buildInLotPayload = (): Record<string, unknown> => {
    const lotPayload: Record<string, unknown> = {
      ownerId: storeId,
      productId: product.id,
      warehouseId,
      sourceType: 'adjustment',
      sourceRef: 'MANUAL-IN',
      unitCost: Math.max(0, unitCost),
      qtyInitial: amount,
      qtyRemaining: amount,
      receivedAtMs: Date.now(),
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };
    if (batchNo?.trim()) lotPayload.batchNo = batchNo.trim().slice(0, 64);
    if (cleanMfg) lotPayload.mfgDate = cleanMfg;
    if (cleanExp) lotPayload.expiryDate = cleanExp;
    return lotPayload;
  };

  try {
    if (syncManager.isEffectivelyOnline()) {
      await syncManager.awaitNetworkReady();
      const lotIds =
        direction === 'out' ? await fetchProductLotIds(storeId, product.id, fifoLots) : [];

      await retryWithBackoff(
        () =>
          runTransaction(db, async (tx) => {
            const pSnap = await tx.get(productRef);
            if (!pSnap.exists()) {
              throw new Error(`Product ${product.name} no longer exists.`);
            }
            const pData = pSnap.data();
            const liveStock = Math.max(0, Number(pData.stock) || 0);

            if (direction === 'in') {
              tx.update(productRef, {
                stock: liveStock + amount,
                version: nextDocVersion(pData.version),
                updatedAt: serverTimestamp(),
              });
              tx.set(doc(subCol(storeId, 'fifoLots')), buildInLotPayload());
            } else {
              const lotSnaps = await Promise.all(
                lotIds.map((id) => tx.get(doc(subCol(storeId, 'fifoLots'), id))),
              );
              const liveLots: Array<{
                id: string;
                data: FifoLot & { version?: unknown };
                remaining: number;
                qtyInitial: number;
              }> = [];
              let available = 0;
              for (const ls of lotSnaps) {
                if (!ls.exists()) continue;
                const ld = ls.data() as unknown as FifoLot & { version?: unknown };
                const rem = Math.max(0, Number(ld.qtyRemaining) || 0);
                if (rem <= 0) continue;
                const init = Math.max(rem, Number(ld.qtyInitial) || 0);
                available += rem;
                liveLots.push({
                  id: ls.id,
                  data: { ...ld, id: ls.id, qtyRemaining: rem },
                  remaining: rem,
                  qtyInitial: init,
                });
              }
              if (available < amount) {
                throw new Error(
                  `Cannot deduct ${amount} units of ${product.name}: only ${available} units remain in open FIFO lots.`,
                );
              }

              // Prefer deducting from the selected warehouse first, then remaining open lots
              const sameWh = sortLotsByMethod(
                liveLots.filter((l) => l.data.warehouseId === warehouseId).map((l) => l.data),
                stockMethod,
              );
              const otherWh = sortLotsByMethod(
                liveLots.filter((l) => l.data.warehouseId !== warehouseId).map((l) => l.data),
                stockMethod,
              );
              let need = amount;
              for (const lot of [...sameWh, ...otherWh]) {
                if (need <= 0) break;
                const entry = liveLots.find((l) => l.id === lot.id);
                if (!entry || entry.remaining <= 0) continue;
                const take = Math.min(entry.remaining, need);
                tx.update(doc(subCol(storeId, 'fifoLots'), lot.id), {
                  qtyRemaining: Math.min(entry.qtyInitial, Math.max(0, entry.remaining - take)),
                  version: nextDocVersion(entry.data.version),
                  updatedAt: serverTimestamp(),
                });
                need -= take;
              }
              tx.update(productRef, {
                stock: Math.max(0, liveStock - amount),
                version: nextDocVersion(pData.version),
                updatedAt: serverTimestamp(),
              });
            }

            tx.set(doc(subCol(storeId, 'inventoryMovements')), {
              ownerId: storeId,
              productId: product.id,
              productName: String(pData.name ?? product.name).slice(0, 140),
              warehouseId,
              type: direction === 'in' ? 'adjustment_in' : 'adjustment_out',
              qtyChange: direction === 'in' ? amount : -amount,
              unitCost: Math.max(0, unitCost),
              refNo: direction === 'in' ? 'ADJ-IN' : 'ADJ-OUT',
              note: note.trim().slice(0, 200) || 'Manual adjustment',
              ...makeMovementMeta({
                balanceAfter:
                  direction === 'in' ? liveStock + amount : Math.max(0, liveStock - amount),
                idempotencyKey: `ADJ:${product.id}:${Date.now()}`,
              }),
              createdAt: serverTimestamp(),
            });

            tx.set(
              doc(subCol(storeId, 'auditLogs')),
              makeAuditPayload(
                storeId,
                'ADJUST_STOCK',
                'inventory',
                `${direction === 'in' ? '+' : '-'}${amount} ${product.name}: ${note}`,
                product.sku,
              ),
            );
          }),
        { maxAttempts: 3, baseDelayMs: 120, label: 'adjustStock' },
      );
    } else {
      const batch = writeBatch(db);
      const newStock =
        direction === 'in' ? product.stock + amount : Math.max(0, product.stock - amount);
      batch.update(productRef, {
        stock: newStock,
        updatedAt: serverTimestamp(),
      });
      if (direction === 'in') {
        batch.set(doc(subCol(storeId, 'fifoLots')), buildInLotPayload());
      } else {
        let need = amount;
        const lots = sortLotsByMethod(
          fifoLots.filter((l) => l.productId === product.id && l.qtyRemaining > 0),
          stockMethod,
        );
        for (const lot of lots) {
          if (need <= 0) break;
          const take = Math.min(lot.qtyRemaining, need);
          batch.update(doc(subCol(storeId, 'fifoLots'), lot.id), {
            qtyRemaining: Math.max(0, lot.qtyRemaining - take),
            updatedAt: serverTimestamp(),
          });
          need -= take;
        }
      }
      batch.set(doc(subCol(storeId, 'inventoryMovements')), {
        ownerId: storeId,
        productId: product.id,
        productName: product.name.slice(0, 140),
        warehouseId,
        type: direction === 'in' ? 'adjustment_in' : 'adjustment_out',
        qtyChange: direction === 'in' ? amount : -amount,
        unitCost: Math.max(0, unitCost),
        refNo: direction === 'in' ? 'ADJ-IN' : 'ADJ-OUT',
        note: note.trim().slice(0, 200) || 'Manual adjustment',
        createdAt: serverTimestamp(),
      });
      batch.set(
        doc(subCol(storeId, 'auditLogs')),
        makeAuditPayload(
          storeId,
          'ADJUST_STOCK',
          'inventory',
          `${direction === 'in' ? '+' : '-'}${amount} ${product.name}: ${note}`,
          product.sku,
        ),
      );
      await commitOfflineSafe(batch.commit(), `Stock adjust: ${product.name}`);
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `stores/${storeId}/products/${product.id}`);
  }
}

export interface ReconcileProductStockResult {
  changed: boolean;
  duplicate?: boolean;
  refNo: string;
  beforeProduct: number;
  beforeLots: number;
  beforeLedger: number;
  afterProduct: number;
  afterLots: number;
  afterLedger: number;
  verifiedProduct: number;
  verifiedLots: number;
  verifiedLedger: number;
  allThreeMatched: boolean;
}

export async function reconcileProductStock(params: {
  storeId: string;
  product: Product;
  fifoLots: FifoLot[];
  target?: 'match_product' | 'match_lots' | 'physical';
  targetStockOverride?: number;
  physicalCount?: number;
  reason?: string;
  idempotencyKey?: string;
  approvedByEmail?: string;
  approvedByName?: string;
  approvedByRole?: string;
  stockMethod?: StockMethod;
  defaultWarehouseId: string;
}): Promise<ReconcileProductStockResult> {
  const {
    storeId,
    product,
    fifoLots,
    target = 'match_product',
    targetStockOverride,
    physicalCount,
    reason,
    idempotencyKey,
    approvedByEmail,
    approvedByName,
    approvedByRole,
    stockMethod = 'FIFO',
    defaultWarehouseId,
  } = params;
  assertTenantScope(storeId);
  if (!syncManager.isEffectivelyOnline()) {
    throw new Error('Stock reconciliation requires an active online connection to guarantee multi-user integrity.');
  }
  const cleanReason = (reason ?? '').trim();
  if (cleanReason.length < 5) {
    throw new Error('A reconciliation reason (at least 5 characters) is required for audit compliance.');
  }

  await syncManager.awaitNetworkReady();
  const effectiveKey = idempotencyKey?.trim() || generateIdempotencyKey('recon');
  const recAuditId = toSafeDocId(`rec_${effectiveKey}`, 'rec');
  const recRefNo = `RECON-${effectiveKey.slice(-6).toUpperCase()}`;
  const recAuditRef = doc(subCol(storeId, 'auditLogs'), recAuditId);
  const productRef = doc(subCol(storeId, 'products'), product.id);

  // Load authoritative live lot IDs and movement ledger before opening the transaction
  const preAudit = await fetchProductFullStockAudit(storeId, product.id);
  const lotIds = Array.from(
    new Set([
      ...fifoLots
        .filter((l) => l.ownerId === storeId && l.productId === product.id && l.id)
        .map((l) => l.id),
      ...preAudit.fifoLots.map((l) => l.id),
    ]),
  );
  const liveLedgerNet =
    Math.round(
      preAudit.movements.reduce((sum, m) => sum + (Number(m.qtyChange) || 0), 0) * 1000000,
    ) / 1000000;

  let txResult: ReconcileProductStockResult;
  try {
    txResult = await runTransaction(db, async (tx) => {
      // 1. Idempotency check: prevent duplicate reconciliation on double-click/retry
      const existingAudit = await tx.get(recAuditRef);
      if (existingAudit.exists()) {
        return {
          changed: false,
          duplicate: true,
          refNo: recRefNo,
          beforeProduct: Number(product.stock) || 0,
          beforeLots: 0,
          beforeLedger: liveLedgerNet,
          afterProduct: Number(product.stock) || 0,
          afterLots: 0,
          afterLedger: liveLedgerNet,
          verifiedProduct: Number(product.stock) || 0,
          verifiedLots: 0,
          verifiedLedger: liveLedgerNet,
          allThreeMatched: false,
        };
      }

      // 2. Read live product + every FIFO lot inside transaction
      const pSnap = await tx.get(productRef);
      if (!pSnap.exists()) {
        throw new Error(`Product ${product.name} no longer exists.`);
      }
      const pData = pSnap.data();
      const beforeProduct = Math.max(0, Number(pData.stock) || 0);
      const lotSnaps = await Promise.all(
        lotIds.map((id) => tx.get(doc(subCol(storeId, 'fifoLots'), id))),
      );

      const liveLots: Array<{
        id: string;
        data: FifoLot & { version?: unknown };
        remaining: number;
        qtyInitial: number;
      }> = [];
      let beforeLots = 0;
      for (const ls of lotSnaps) {
        if (!ls.exists()) continue;
        const ld = ls.data() as unknown as FifoLot & { version?: unknown };
        const rem = Math.max(0, Number(ld.qtyRemaining) || 0);
        const init = Math.max(rem, Number(ld.qtyInitial) || 0);
        beforeLots = Math.round((beforeLots + rem) * 1000000) / 1000000;
        if (rem > 0) {
          liveLots.push({
            id: ls.id,
            data: { ...ld, id: ls.id, qtyRemaining: rem },
            remaining: rem,
            qtyInitial: init,
          });
        }
      }

      // 3. Determine authoritative target stock
      const resolvedTarget =
        typeof targetStockOverride === 'number' && Number.isFinite(targetStockOverride)
          ? Math.max(0, Math.round(targetStockOverride * 1000000) / 1000000)
          : target === 'match_lots'
            ? beforeLots
            : target === 'physical' && typeof physicalCount === 'number' && Number.isFinite(physicalCount)
              ? Math.max(0, Math.round(physicalCount * 1000000) / 1000000)
              : beforeProduct;

      const deltaProduct = Math.round((resolvedTarget - beforeProduct) * 1000000) / 1000000;
      const deltaLots = Math.round((resolvedTarget - beforeLots) * 1000000) / 1000000;
      const deltaLedger = Math.round((resolvedTarget - liveLedgerNet) * 1000000) / 1000000;

      if (
        Math.abs(deltaProduct) < 0.000001 &&
        Math.abs(deltaLots) < 0.000001 &&
        Math.abs(deltaLedger) < 0.000001
      ) {
        return {
          changed: false,
          refNo: recRefNo,
          beforeProduct,
          beforeLots,
          beforeLedger: liveLedgerNet,
          afterProduct: beforeProduct,
          afterLots: beforeLots,
          afterLedger: liveLedgerNet,
          verifiedProduct: beforeProduct,
          verifiedLots: beforeLots,
          verifiedLedger: liveLedgerNet,
          allThreeMatched: true,
        };
      }

      // 4. Adjust Product Stock (only when changed)
      if (Math.abs(deltaProduct) >= 0.000001) {
        tx.update(productRef, {
          stock: resolvedTarget,
          version: nextDocVersion(pData.version),
          updatedAt: serverTimestamp(),
        });
      }

      // 5. Adjust FIFO Lots (NEVER delete lots; only create adjustment lot or reduce qtyRemaining to 0)
      if (deltaLots > 0.000001) {
        tx.set(doc(subCol(storeId, 'fifoLots')), {
          ownerId: storeId,
          productId: product.id,
          warehouseId: defaultWarehouseId,
          sourceType: 'adjustment',
          sourceRef: recRefNo,
          unitCost: Math.max(0, Number(pData.lastCost) || 0),
          qtyInitial: deltaLots,
          qtyRemaining: deltaLots,
          receivedAtMs: Date.now(),
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      } else if (deltaLots < -0.000001) {
        let need = Math.abs(deltaLots);
        const ordered = sortLotsByMethod(
          liveLots.map((l) => l.data),
          stockMethod,
        );
        for (const lot of ordered) {
          if (need <= 0.000001) break;
          const entry = liveLots.find((l) => l.id === lot.id);
          if (!entry || entry.remaining <= 0) continue;
          const take = Math.round(Math.min(entry.remaining, need) * 1000000) / 1000000;
          tx.update(doc(subCol(storeId, 'fifoLots'), lot.id), {
            qtyRemaining: Math.min(entry.qtyInitial, Math.max(0, Math.round((entry.remaining - take) * 1000000) / 1000000)),
            version: nextDocVersion(entry.data.version),
            updatedAt: serverTimestamp(),
          });
          need = Math.round((need - take) * 1000000) / 1000000;
        }
      }

      // 6. Append immutable Stock Movement ONLY for true ledger net delta (never alter history)
      if (Math.abs(deltaLedger) >= 0.000001) {
        const movId = toSafeDocId(`mov_${effectiveKey}`, 'mov');
        tx.set(doc(subCol(storeId, 'inventoryMovements'), movId), {
          ownerId: storeId,
          productId: product.id,
          productName: String(pData.name ?? product.name).slice(0, 140),
          warehouseId: defaultWarehouseId,
          type: deltaLedger > 0 ? 'adjustment_in' : 'adjustment_out',
          qtyChange: deltaLedger,
          unitCost: Math.max(0, Number(pData.lastCost) || 0),
          refNo: recRefNo,
          note: `Reconciled to ${resolvedTarget} (${cleanReason})`.slice(0, 200),
          ...makeMovementMeta({
            balanceAfter: resolvedTarget,
            idempotencyKey: effectiveKey,
            actorEmail: approvedByEmail,
            actorName: approvedByName,
          }),
          createdAt: serverTimestamp(),
        });
      }

      // 7. Write immutable deterministic Audit Log entry
      const approverLabel = approvedByName
        ? `${approvedByName}${approvedByRole ? ` (${approvedByRole})` : ''}`
        : approvedByEmail || 'Manager';
      const physNote =
        typeof physicalCount === 'number' && Number.isFinite(physicalCount)
          ? `, Phys ${physicalCount}`
          : '';
      tx.set(recAuditRef, {
        ...makeAuditPayload(
          storeId,
          'RECONCILE_STOCK',
          'inventory',
          `${recRefNo} ${product.name}: Product ${beforeProduct}→${resolvedTarget}, Lots ${beforeLots}→${resolvedTarget}, Ledger ${liveLedgerNet}→${resolvedTarget}${physNote} · By ${approverLabel} · ${cleanReason}`.slice(0, 300),
          recRefNo,
        ),
        ...(approvedByEmail ? { actorEmail: approvedByEmail.slice(0, 120) } : {}),
      });

      return {
        changed: true,
        refNo: recRefNo,
        beforeProduct,
        beforeLots,
        beforeLedger: liveLedgerNet,
        afterProduct: resolvedTarget,
        afterLots: resolvedTarget,
        afterLedger: resolvedTarget,
        verifiedProduct: resolvedTarget,
        verifiedLots: resolvedTarget,
        verifiedLedger: resolvedTarget,
        allThreeMatched: true,
      };
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `stores/${storeId}/products/${product.id}`);
  }

  // 8. Post-Reconciliation Live 3-Way Verification directly from server
  const verify = await fetchProductFullStockAudit(storeId, product.id);
  const verifiedProduct = Math.max(0, Number(verify.product?.stock ?? txResult.afterProduct) || 0);
  const verifiedLots =
    Math.round(
      verify.fifoLots.reduce((sum, l) => sum + Math.max(0, Number(l.qtyRemaining) || 0), 0) * 1000000,
    ) / 1000000;
  const verifiedLedger =
    Math.round(
      verify.movements.reduce((sum, m) => sum + (Number(m.qtyChange) || 0), 0) * 1000000,
    ) / 1000000;
  const allThreeMatched =
    Math.abs(verifiedProduct - verifiedLots) <= 0.000001 &&
    Math.abs(verifiedProduct - verifiedLedger) <= 0.000001;

  return {
    ...txResult,
    verifiedProduct,
    verifiedLots,
    verifiedLedger,
    allThreeMatched,
  };
}

function withRefundTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${Math.round(ms / 1000)}s. Please check connection and retry.`));
    }, ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

// Refund Processing (strictly transactional, idempotent, double-refund safe)
export async function processRefund(params: {
  storeId: string;
  sale: Sale;
  products: Product[];
  refundItems: RefundItem[];
  restock: boolean;
  reason: string;
  idempotencyKey?: string;
}): Promise<{
  refundId: string;
  alreadyProcessed: boolean;
  refundAmount: number;
  newRefundedAmount: number;
  newStatus: 'partial_refund' | 'refunded';
}> {
  const { storeId, sale, products, refundItems, restock, reason } = params;
  assertTenantScope(storeId);
  if (sale.ownerId && sale.ownerId !== storeId) {
    throw new Error('Cross-tenant refund blocked.');
  }
  if (!Array.isArray(refundItems) || refundItems.length === 0) {
    throw new Error('Select at least one item to refund.');
  }
  if (!syncManager.isEffectivelyOnline()) {
    throw new Error(
      'Internet connection is required to process a refund safely and prevent duplicate refunds.',
    );
  }

  const { idempotencyKey, refundDocId } = resolveRefundDocId(params.idempotencyKey);
  const saleRef = doc(subCol(storeId, 'sales'), sale.id);
  const refundRef = doc(subCol(storeId, 'refunds'), refundDocId);

  let failingPath = `stores/${storeId}/sales/${sale.id}`;
  let failingOp: OperationType = OperationType.WRITE;
  let txOps: string[] = [];

  const loadPriorRefundsFromServer = async (): Promise<Refund[]> => {
    failingPath = `stores/${storeId}/refunds [saleId: ${sale.id}]`;
    failingOp = OperationType.LIST;
    const q = query(subCol(storeId, 'refunds'), where('saleId', '==', sale.id));
    let snap;
    try {
      snap = await withRefundTimeout(getDocsFromServer(q), 8000, 'Loading prior refunds');
    } catch (err) {
      const code = extractErrorCode(err);
      if (code === 'permission-denied' || code === 'unauthenticated') {
        throw err;
      }
      snap = await withRefundTimeout(getDocs(q), 5000, 'Loading prior refunds');
    }
    return snap.docs
      .map((d) => ({ id: d.id, ...(d.data() as Omit<Refund, 'id'>) }))
      .filter((r) => r.ownerId === storeId && r.saleId === sale.id);
  };

  try {
    await withRefundTimeout(syncManager.awaitNetworkReady(), 6000, 'Network sync check');
    if (auth.currentUser) {
      try {
        await auth.currentUser.getIdToken(false);
      } catch {
        // Firestore Rules remain authoritative if token refresh fails offline.
      }
    }

    const { value } = await retryWithBackoff(
      async () => {
        // Query prior refunds OUTSIDE runTransaction so we never mix external queries with tx.get()
        const [preSaleSnap, priorRefunds] = await Promise.all([
          withRefundTimeout(getDoc(saleRef), 8000, 'Loading sale').catch(() => null),
          loadPriorRefundsFromServer(),
        ]);
        const expectedRefundedAmount = preSaleSnap?.exists()
          ? Math.max(0, Number(preSaleSnap.data().refundedAmount) || 0)
          : Math.max(0, Number(sale.refundedAmount) || 0);

        return withRefundTimeout(
          runTransaction(db, async (tx) => {
            txOps = [];
            failingPath = `stores/${storeId}/refunds/${refundDocId}`;
            failingOp = OperationType.GET;
            // 1. Idempotency check FIRST so retries never create duplicate refunds or double-restock
            const [existingRefundSnap, saleSnap] = await Promise.all([
              tx.get(refundRef),
              tx.get(saleRef),
            ]);

            if (existingRefundSnap.exists()) {
              const existingData = existingRefundSnap.data();
              if (existingData.ownerId !== storeId) {
                throw new Error('Cross-tenant refund conflict blocked.');
              }
              const liveData = saleSnap.exists() ? saleSnap.data() : {};
              const liveTotal = Math.max(0, Number(liveData.total) || sale.total);
              const liveRefunded = Math.max(
                0,
                Number(liveData.refundedAmount) || Number(existingData.refundAmount) || 0,
              );
              return {
                refundId: refundDocId,
                alreadyProcessed: true,
                refundAmount: Math.max(0, Number(existingData.refundAmount) || 0),
                newRefundedAmount: liveRefunded,
                newStatus: (liveRefunded >= liveTotal ? 'refunded' : 'partial_refund') as
                  | 'partial_refund'
                  | 'refunded',
              };
            }

            if (!saleSnap.exists()) {
              throw new Error(`Sale ${sale.invoiceNo} no longer exists.`);
            }
            const liveSaleRaw = saleSnap.data() as Omit<Sale, 'id'>;
            if (liveSaleRaw.ownerId !== storeId) {
              throw new Error('Cross-tenant refund blocked.');
            }

            const liveRefundedNow = Math.max(0, Number(liveSaleRaw.refundedAmount) || 0);
            if (liveRefundedNow !== expectedRefundedAmount) {
              // Another refund committed between pre-read and tx; force retry with fresh priorRefunds
              const conflictErr = new Error('Concurrent refund detected — retrying with latest server state.');
              (conflictErr as Error & { code?: string }).code = 'aborted';
              throw conflictErr;
            }

            const liveSale: Sale = {
              ...liveSaleRaw,
              id: sale.id,
            };

            // 2. Validate against BOTH live sale doc AND all committed prior refund docs
            const refundState = computeSaleRefundState(liveSale, priorRefunds);
            const plan = validateRefundSubmission(refundState, refundItems);

            // 3. Pre-read all affected product docs before issuing writes (Firestore tx requirement)
            const productEntries = restock ? Array.from(plan.qtyByProduct.entries()) : [];
            const productRefs = productEntries.map(([pid]) => doc(subCol(storeId, 'products'), pid));
            failingPath = `stores/${storeId}/products [refund read]`;
            failingOp = OperationType.GET;
            const productSnaps = await Promise.all(productRefs.map((r) => tx.get(r)));

            // 4. Commit sale update + restock + immutable refund + FIFO lot + movement + audit atomically
            failingPath = `stores/${storeId}/sales/${sale.id}`;
            failingOp = OperationType.WRITE;

            txOps.push(`sales/${sale.id}:update`);
            tx.update(saleRef, {
              refundedAmount: plan.newRefundedAmount,
              status: plan.newStatus,
              updatedAt: serverTimestamp(),
            });

            for (let i = 0; i < productEntries.length; i += 1) {
              const pSnap = productSnaps[i];
              if (!pSnap.exists()) continue;
              const pData = pSnap.data();
              if (pData.ownerId !== storeId) continue;
              const addQty = productEntries[i][1];
              if (addQty <= 0) continue;
              const versionPatch =
                pData.version === undefined || pData.version === null
                  ? {}
                  : { version: nextDocVersion(pData.version) };
              txOps.push(`products/${productEntries[i][0]}:update`);
              tx.update(productRefs[i], {
                stock: Math.max(0, Number(pData.stock) || 0) + addQty,
                ...versionPatch,
                updatedAt: serverTimestamp(),
              });
            }

            txOps.push(`refunds/${refundDocId}:create`);
            tx.set(refundRef, {
              ownerId: storeId,
              saleId: sale.id,
              invoiceNo: liveSale.invoiceNo,
              items: plan.items,
              refundAmount: plan.totalRefund,
              restock,
              reason: reason.trim().slice(0, 240) || 'Customer return',
              createdAt: serverTimestamp(),
            });

            if (restock) {
              for (const ri of plan.items) {
                const prod = products.find((p) => p.id === ri.productId);
                const lineMeta = refundState.lineMap.get(ri.productId);
                const unitCost = Math.max(0, Number(lineMeta?.unitCogs ?? prod?.lastCost ?? 0) || 0);
                const lotDocId = toSafeDocId(`${idempotencyKey}_${ri.productId}`, 'lot');
                const movDocId = toSafeDocId(`${idempotencyKey}_${ri.productId}`, 'mov');

                txOps.push(`fifoLots/${lotDocId}:create`);
                tx.set(doc(subCol(storeId, 'fifoLots'), lotDocId), {
                  ownerId: storeId,
                  productId: ri.productId,
                  warehouseId: liveSale.warehouseId,
                  sourceType: 'refund',
                  sourceRef: liveSale.invoiceNo,
                  unitCost,
                  qtyInitial: ri.qty,
                  qtyRemaining: ri.qty,
                  receivedAtMs: Date.now(),
                  createdAt: serverTimestamp(),
                  updatedAt: serverTimestamp(),
                });
                txOps.push(`inventoryMovements/${movDocId}:create`);
                tx.set(doc(subCol(storeId, 'inventoryMovements'), movDocId), {
                  ownerId: storeId,
                  productId: ri.productId,
                  productName: (ri.name || prod?.name || ri.productId).slice(0, 140),
                  warehouseId: liveSale.warehouseId,
                  type: 'refund',
                  qtyChange: ri.qty,
                  unitCost,
                  refNo: liveSale.invoiceNo,
                  note: `Refund restock: ${reason.trim().slice(0, 120)}`,
                  ...makeMovementMeta({
                    idempotencyKey: `REF:${idempotencyKey}:${ri.productId}`.slice(0, 128),
                  }),
                  createdAt: serverTimestamp(),
                });
              }
            }

            const auditDocId = toSafeDocId(`${idempotencyKey}_audit`, 'aud');
            txOps.push(`auditLogs/${auditDocId}:create`);
            tx.set(
              doc(subCol(storeId, 'auditLogs'), auditDocId),
              makeAuditPayload(
                storeId,
                'REFUND',
                'sale',
                `Refunded ${plan.totalRefund} on ${liveSale.invoiceNo} (restock: ${restock ? 'yes' : 'no'}, status: ${plan.newStatus})`,
                liveSale.invoiceNo,
              ),
            );

            return {
              refundId: refundDocId,
              alreadyProcessed: false,
              refundAmount: plan.totalRefund,
              newRefundedAmount: plan.newRefundedAmount,
              newStatus: plan.newStatus,
            };
          }),
          15000,
          'Refund transaction',
        );
      },
      { maxAttempts: 3, baseDelayMs: 120, label: 'processRefund' },
    );

    return value;
  } catch (error) {
    // Re-throw business/validation errors cleanly so UI displays exact double-refund warnings
    const code = extractErrorCode(error);
    if (code === 'permission-denied' || code === 'unauthenticated') {
      const detail = txOps.length > 0 ? `${failingPath} [tx: ${txOps.join(', ')}]` : failingPath;
      handleFirestoreError(error, failingOp, detail);
    }
    throw error;
  }
}
