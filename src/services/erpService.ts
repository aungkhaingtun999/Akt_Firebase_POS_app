import {
  collection,
  deleteDoc,
  deleteField,
  doc,
  getDoc,
  getDocFromCache,
  getDocFromServer,
  getDocs,
  getDocsFromServer,
  limit,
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
import {
  buildDiscountComplianceSummary,
  buildTaxExemptionSummary,
  calculateDiscountAndTax,
  formatTaxDisplayLabel,
  validateDiscountAndTaxInput,
  type DiscountType,
  type TaxMode,
} from '../lib/discount-tax';
import {
  buildGrnJournalEntry,
  buildRefundJournalEntry,
  buildSaleJournalEntry,
  buildStockAdjustmentJournalEntry,
  computeMultiTenderSettlement,
} from '../lib/accounting';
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
      | 'taxMode'
      | 'taxLabel'
      | 'taxRegistrationNo'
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
export interface WarehouseReferenceCheck {
  blocked: boolean;
  counts: {
    sales: number;
    purchases: number;
    purchaseOrders: number;
    movements: number;
    activeFifoLots: number;
  };
  reasons: string[];
}

export async function checkWarehouseReferences(
  storeId: string,
  warehouseId: string,
): Promise<WarehouseReferenceCheck> {
  if (!syncManager.isEffectivelyOnline()) {
    throw new Error('Cannot verify warehouse references while offline or Sync Locked.');
  }
  const safeStoreId = assertTenantScope(storeId);
  const fetchCount = async (colName: string, max = 5) => {
    const q = query(
      collection(db, 'stores', safeStoreId, colName),
      where('warehouseId', '==', warehouseId),
      limit(max),
    );
    const snap = await readWithTimeout(getDocsFromServer(q), 8000);
    return snap.docs;
  };

  const [salesDocs, purchaseDocs, poDocs, movementDocs, lotDocs] = await Promise.all([
    fetchCount('sales', 1),
    fetchCount('purchases', 1),
    fetchCount('purchaseOrders', 1).catch(() => []),
    fetchCount('inventoryMovements', 1),
    fetchCount('fifoLots', 50),
  ]);

  const activeFifoLots = lotDocs.filter((d) => Number(d.data()?.qtyRemaining) > 0).length;
  const counts = {
    sales: salesDocs.length,
    purchases: purchaseDocs.length,
    purchaseOrders: poDocs.length,
    movements: movementDocs.length,
    activeFifoLots,
  };
  const reasons: string[] = [];
  if (counts.sales > 0) reasons.push('POS sales transactions');
  if (counts.purchases > 0) reasons.push('purchase receipts (GRN)');
  if (counts.purchaseOrders > 0) reasons.push('purchase orders (PO)');
  if (counts.movements > 0) reasons.push('stock movements');
  if (counts.activeFifoLots > 0) reasons.push(`${counts.activeFifoLots} active FIFO stock lot(s) with qty > 0`);

  return {
    blocked: reasons.length > 0,
    counts,
    reasons,
  };
}

export async function saveWarehouse(
  storeId: string,
  input: {
    id?: string;
    code: string;
    name: string;
    location?: string;
    isDefault: boolean;
    isActive?: boolean;
    archiveReason?: string;
    actorEmail?: string;
    existingWarehouses?: Warehouse[];
  },
) {
  const col = subCol(storeId, 'warehouses');
  const ref = input.id ? doc(col, input.id) : doc(col);
  const cleanCode = input.code.trim().toUpperCase().slice(0, 32);
  const cleanName = input.name.trim().slice(0, 100);
  const cleanLoc = input.location !== undefined ? input.location.trim().slice(0, 160) : undefined;
  const nextActive = input.isActive !== undefined ? input.isActive : true;

  if (!input.id && !/^[A-Z0-9_-]{2,32}$/.test(cleanCode)) {
    throw new Error('Code must be 2–32 characters using A–Z, 0–9, underscore, or hyphen.');
  }
  if (cleanName.length < 2) {
    throw new Error('Warehouse / Branch name must be at least 2 characters.');
  }
  if (!nextActive && input.isDefault) {
    throw new Error('An archived warehouse cannot be set as Default.');
  }

  try {
    const batch = writeBatch(db);
    if (input.isDefault && nextActive && input.existingWarehouses?.length) {
      for (const other of input.existingWarehouses) {
        if (other.id !== input.id && other.isDefault) {
          batch.update(doc(col, other.id), {
            isDefault: false,
            updatedAt: serverTimestamp(),
          });
        }
      }
    }

    if (input.id) {
      const payload: Record<string, unknown> = {
        name: cleanName,
        isDefault: Boolean(input.isDefault && nextActive),
        isActive: nextActive,
        updatedAt: serverTimestamp(),
      };
      if (cleanLoc !== undefined) {
        payload.location = cleanLoc ? cleanLoc : deleteField();
      }
      if (!nextActive) {
        const cleanReason = (input.archiveReason ?? '').trim().slice(0, 300);
        if (cleanReason.length < 5) {
          throw new Error('Archive reason must be at least 5 characters.');
        }
        payload.archivedAtMs = Date.now();
        payload.archivedBy = (input.actorEmail || auth.currentUser?.email || 'admin').slice(0, 120);
        payload.archiveReason = cleanReason;
      } else {
        payload.archivedAtMs = deleteField();
        payload.archivedBy = deleteField();
        payload.archiveReason = deleteField();
      }
      batch.update(ref, payload);
      const auditRef = doc(subCol(storeId, 'auditLogs'));
      batch.set(
        auditRef,
        makeAuditPayload(
          storeId,
          nextActive ? 'WAREHOUSE_UPDATE' : 'WAREHOUSE_ARCHIVE',
          'warehouse',
          nextActive
            ? `Updated warehouse ${cleanCode} (${cleanName})${input.isDefault ? ' [Default]' : ''}`
            : `Archived warehouse ${cleanCode} (${cleanName}) — Reason: ${(input.archiveReason ?? '').trim()}`,
          cleanCode,
        ),
      );
      await commitOfflineSafe(batch.commit(), `Update warehouse: ${cleanName}`);
    } else {
      const payload: Record<string, unknown> = {
        ownerId: storeId,
        code: cleanCode,
        name: cleanName,
        isDefault: Boolean(input.isDefault),
        isActive: true,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      };
      if (cleanLoc) payload.location = cleanLoc;
      batch.set(ref, payload);
      const auditRef = doc(subCol(storeId, 'auditLogs'));
      batch.set(
        auditRef,
        makeAuditPayload(
          storeId,
          'WAREHOUSE_CREATE',
          'warehouse',
          `Created warehouse ${cleanCode} (${cleanName})${input.isDefault ? ' [Default]' : ''}`,
          cleanCode,
        ),
      );
      await commitOfflineSafe(batch.commit(), `Add warehouse: ${cleanName}`);
    }
  } catch (error) {
    if (
      error instanceof Error &&
      /Code must be|name must be|archived warehouse|Archive reason/i.test(error.message)
    ) {
      throw error;
    }
    handleFirestoreError(error, input.id ? OperationType.UPDATE : OperationType.CREATE, `stores/${storeId}/warehouses/${ref.id}`);
  }
}

export async function archiveWarehouse(params: {
  storeId: string;
  warehouse: Warehouse;
  allWarehouses: Warehouse[];
  reason: string;
  actorEmail?: string;
}): Promise<void> {
  const { storeId, warehouse, allWarehouses, reason, actorEmail } = params;
  const cleanReason = reason.trim().slice(0, 300);
  if (cleanReason.length < 5) {
    throw new Error('Archive / delete reason is required (minimum 5 characters).');
  }
  const activeList = allWarehouses.filter((w) => w.isActive !== false);
  if (warehouse.isDefault) {
    throw new Error('Cannot delete the Default warehouse. Assign another active warehouse as Default first.');
  }
  if (activeList.length <= 1 && warehouse.isActive !== false) {
    throw new Error('Cannot delete the last active warehouse.');
  }
  const refCheck = await checkWarehouseReferences(storeId, warehouse.id);
  if (refCheck.blocked) {
    throw new Error(
      `Cannot delete ${warehouse.code}: linked to ${refCheck.reasons.join(', ')}.`,
    );
  }
  const ref = doc(subCol(storeId, 'warehouses'), warehouse.id);
  try {
    const batch = writeBatch(db);
    batch.update(ref, {
      isActive: false,
      isDefault: false,
      archivedAtMs: Date.now(),
      archivedBy: (actorEmail || auth.currentUser?.email || 'admin').slice(0, 120),
      archiveReason: cleanReason,
      updatedAt: serverTimestamp(),
    });
    batch.set(
      doc(subCol(storeId, 'auditLogs')),
      makeAuditPayload(
        storeId,
        'WAREHOUSE_ARCHIVE',
        'warehouse',
        `Soft-deleted (archived) ${warehouse.code} (${warehouse.name}) — Reason: ${cleanReason}`,
        warehouse.code,
      ),
    );
    await commitOfflineSafe(batch.commit(), `Archive warehouse: ${warehouse.name}`);
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `stores/${storeId}/warehouses/${warehouse.id}`);
  }
}

export async function restoreWarehouse(params: {
  storeId: string;
  warehouse: Warehouse;
}): Promise<void> {
  const { storeId, warehouse } = params;
  const ref = doc(subCol(storeId, 'warehouses'), warehouse.id);
  try {
    const batch = writeBatch(db);
    batch.update(ref, {
      isActive: true,
      archivedAtMs: deleteField(),
      archivedBy: deleteField(),
      archiveReason: deleteField(),
      updatedAt: serverTimestamp(),
    });
    batch.set(
      doc(subCol(storeId, 'auditLogs')),
      makeAuditPayload(
        storeId,
        'WAREHOUSE_RESTORE',
        'warehouse',
        `Restored archived warehouse ${warehouse.code} (${warehouse.name})`,
        warehouse.code,
      ),
    );
    await commitOfflineSafe(batch.commit(), `Restore warehouse: ${warehouse.name}`);
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `stores/${storeId}/warehouses/${warehouse.id}`);
  }
}

export async function ensureDefaultWarehouseIfMissing(
  storeId: string,
  location?: string,
): Promise<boolean> {
  if (!storeId || !syncManager.isEffectivelyOnline()) return false;
  const whRef = doc(subCol(storeId, 'warehouses'), 'wh_main');
  try {
    const snap = await readWithTimeout(getDoc(whRef), 5000);
    if (snap.exists()) return false;
    await commitOfflineSafe(
      setDoc(whRef, {
        ownerId: storeId,
        code: 'MAIN',
        name: 'Main Store Warehouse',
        location: (location || 'Yangon HQ').trim().slice(0, 160) || 'Yangon HQ',
        isDefault: true,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      }),
      'Initialize default warehouse',
    );
    return true;
  } catch (err) {
    console.warn('Could not auto-create default warehouse:', err);
    return false;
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
              tx.update(ref, {
                ...payload,
                version: nextDocVersion(snap.data().version),
              });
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
  const requested = Math.max(0, Math.round(Number(paymentAmount) || 0));
  if (requested <= 0) return;
  assertTenantScope(storeId);
  const custRef = doc(subCol(storeId, 'customers'), customer.id);
  try {
    if (syncManager.isEffectivelyOnline()) {
      await retryWithBackoff(
        () =>
          runTransaction(db, async (tx) => {
            const snap = await tx.get(custRef);
            if (!snap.exists()) {
              throw new Error(`Customer "${customer.name}" no longer exists.`);
            }
            const data = snap.data();
            const liveBalance = Math.max(0, Number(data.balance) || 0);
            const pay = Math.min(liveBalance, requested);
            if (pay <= 0) return;
            tx.update(custRef, {
              balance: Math.max(0, liveBalance - pay),
              version: nextDocVersion(data.version),
              updatedAt: serverTimestamp(),
            });
            tx.set(
              doc(subCol(storeId, 'auditLogs')),
              makeAuditPayload(storeId, 'PAYMENT', 'customer', `Received credit payment of ${pay} from ${customer.name}`, customer.name),
            );
          }),
        { maxAttempts: 3, baseDelayMs: 100, label: 'settleCustomerBalance' },
      );
    } else {
      const pay = Math.min(Math.max(0, customer.balance), requested);
      if (pay <= 0) return;
      const batch = writeBatch(db);
      batch.update(custRef, {
        balance: Math.max(0, customer.balance - pay),
        updatedAt: serverTimestamp(),
      });
      batch.set(
        doc(subCol(storeId, 'auditLogs')),
        makeAuditPayload(storeId, 'PAYMENT', 'customer', `Received credit payment of ${pay} from ${customer.name}`, customer.name),
      );
      await commitOfflineSafe(batch.commit(), `Customer payment: ${customer.name}`);
    }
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
  const requested = Math.max(0, Math.round(Number(paymentAmount) || 0));
  if (requested <= 0) return;
  assertTenantScope(storeId);
  const supRef = doc(subCol(storeId, 'suppliers'), supplier.id);
  try {
    if (syncManager.isEffectivelyOnline()) {
      await retryWithBackoff(
        () =>
          runTransaction(db, async (tx) => {
            const snap = await tx.get(supRef);
            if (!snap.exists()) {
              throw new Error(`Supplier "${supplier.name}" no longer exists.`);
            }
            const liveBalance = Math.max(0, Number(snap.data().balance) || 0);
            const pay = Math.min(liveBalance, requested);
            if (pay <= 0) return;
            tx.update(supRef, {
              balance: Math.max(0, liveBalance - pay),
              updatedAt: serverTimestamp(),
            });
            tx.set(
              doc(subCol(storeId, 'auditLogs')),
              makeAuditPayload(storeId, 'PAYMENT', 'supplier', `Paid supplier balance of ${pay} to ${supplier.name}`, supplier.name),
            );
          }),
        { maxAttempts: 3, baseDelayMs: 100, label: 'settleSupplierBalance' },
      );
    } else {
      const pay = Math.min(Math.max(0, supplier.balance), requested);
      if (pay <= 0) return;
      const batch = writeBatch(db);
      batch.update(supRef, {
        balance: Math.max(0, supplier.balance - pay),
        updatedAt: serverTimestamp(),
      });
      batch.set(
        doc(subCol(storeId, 'auditLogs')),
        makeAuditPayload(storeId, 'PAYMENT', 'supplier', `Paid supplier balance of ${pay} to ${supplier.name}`, supplier.name),
      );
      await commitOfflineSafe(batch.commit(), `Supplier payment: ${supplier.name}`);
    }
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
  cashierName?: string;
  cashierEmail?: string;
  pricingTier: PricingTier;
  cart: CheckoutCartLine[];
  fifoLots: FifoLot[];
  stockMethod?: StockMethod;
  orderDiscount: number;
  orderDiscountType?: DiscountType;
  orderDiscountValue?: number;
  discountReason?: string;
  taxRate: number;
  taxMode?: TaxMode;
  taxLabel?: string;
  taxExempt?: boolean;
  taxExemptReason?: string;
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
  items?: Array<{ unitPrice: number; qty: number; discount?: number }>;
  orderDiscount: number;
  orderDiscountType?: DiscountType;
  orderDiscountValue?: number;
  discountReason?: string;
  taxRate: number;
  taxMode?: TaxMode;
  taxLabel?: string;
  taxExempt?: boolean;
  taxExemptReason?: string;
  totalCogs: number;
  paymentMethod: PaymentMethod;
  splitPayments?: SplitPaymentPart[];
  cashReceived?: number;
  customer?: Customer | null;
}) {
  const calc = calculateDiscountAndTax({
    subtotal: params.subtotal,
    items: params.items,
    orderDiscountValue:
      params.orderDiscountValue !== undefined ? params.orderDiscountValue : params.orderDiscount,
    orderDiscountType: params.orderDiscountType,
    discountReason: params.discountReason,
    taxRate: params.taxRate,
    taxMode: params.taxMode,
    taxLabel: params.taxLabel,
    taxExempt: params.taxExempt,
    taxExemptReason: params.taxExemptReason,
  });
  const safeOrderDiscount = calc.orderDiscountAmount;
  const taxAmount = calc.taxAmount;
  const total = calc.total;
  const roundedCogs = Math.round(params.totalCogs);
  // Tax collected is a liability passed through to the tax authority, never gross profit.
  const revenueExTax = calc.taxExempt ? calc.netAfterDiscount : calc.taxableAmount;
  const grossProfit = Math.round(revenueExTax - roundedCogs);

  const settlement = computeMultiTenderSettlement({
    total,
    paymentMethod: params.paymentMethod,
    splitPayments: params.splitPayments,
    cashReceived: params.cashReceived,
    hasCustomer: Boolean(params.customer),
  });
  const normalizedSplit = settlement.normalizedSplit;
  const safeCash =
    params.paymentMethod === 'split'
      ? settlement.grossCashTendered + settlement.digitalTotal + settlement.creditTotal
      : params.paymentMethod === 'cash'
        ? settlement.grossCashTendered
        : total;
  const changeGiven = settlement.changeGiven;
  const addedBalance = settlement.creditTotal;

  return {
    calc,
    safeOrderDiscount,
    taxAmount,
    total,
    roundedCogs,
    grossProfit,
    normalizedSplit,
    safeCash,
    changeGiven,
    addedBalance,
    settlement,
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
      ['ownerId', 'invoiceNo', 'warehouseId', 'customerId', 'customerName', 'cashierName', 'cashierEmail', 'pricingTier', 'saleType', 'manualModeOverride', 'items', 'subtotal', 'lineDiscountTotal', 'discountAmount', 'discountType', 'discountValue', 'discountReason', 'taxRate', 'taxMode', 'taxLabel', 'taxableAmount', 'taxExempt', 'taxExemptReason', 'taxAmount', 'total', 'totalCogs', 'grossProfit', 'refundedAmount', 'paymentMethod', 'splitPayments', 'paymentRef', 'cashReceived', 'changeGiven', 'status', 'note', 'voidReason', 'voidedAtMs', 'approvalRequestId', 'idempotencyKey', 'version', 'saleDate', 'createdAt', 'updatedAt'],
    );
    const idRe = /^[a-zA-Z0-9_-]{1,128}$/;
    if (salePayload.ownerId !== storeId) notes.push(`sale.ownerId=${String(salePayload.ownerId)}!=${storeId}`);
    if (salePayload.status !== 'completed') notes.push(`sale.status=${String(salePayload.status)}`);
    if (salePayload.refundedAmount !== 0) notes.push(`sale.refundedAmount=${String(salePayload.refundedAmount)}`);
    if (typeof salePayload.invoiceNo !== 'string' || salePayload.invoiceNo.length < 1 || salePayload.invoiceNo.length > 48) {
      notes.push(`sale.invoiceNo-bad=${String(salePayload.invoiceNo)}`);
    }
    if (typeof salePayload.warehouseId !== 'string' || !idRe.test(salePayload.warehouseId)) {
      notes.push(`sale.wh-bad=${String(salePayload.warehouseId)}`);
    }
    if ('customerId' in salePayload && (typeof salePayload.customerId !== 'string' || !idRe.test(salePayload.customerId))) {
      notes.push(`sale.custId-bad=${String(salePayload.customerId)}`);
    }
    if ('approvalRequestId' in salePayload && (typeof salePayload.approvalRequestId !== 'string' || !idRe.test(salePayload.approvalRequestId))) {
      notes.push(`sale.approvalId-bad=${String(salePayload.approvalRequestId)}`);
    }
    if (salePayload.pricingTier !== 'retail' && salePayload.pricingTier !== 'wholesale') {
      notes.push(`sale.pricingTier-bad=${String(salePayload.pricingTier)}`);
    }
    if ('saleType' in salePayload && salePayload.saleType !== 'retail' && salePayload.saleType !== 'wholesale') {
      notes.push(`sale.saleType-bad=${String(salePayload.saleType)}`);
    }
    if ('manualModeOverride' in salePayload && typeof salePayload.manualModeOverride !== 'boolean') {
      notes.push(`sale.manualModeOverride-type=${typeof salePayload.manualModeOverride}`);
    }
    if (typeof salePayload.saleDate !== 'string' || !/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(salePayload.saleDate)) {
      notes.push(`sale.saleDate-bad=${String(salePayload.saleDate)}`);
    }
    if (typeof salePayload.subtotal !== 'number' || salePayload.subtotal < 0 || salePayload.subtotal > 10000000000) {
      notes.push(`sale.subtotal-bad=${String(salePayload.subtotal)}`);
    }
    if (typeof salePayload.total !== 'number' || salePayload.total < 0 || salePayload.total > 10000000000) {
      notes.push(`sale.total-bad=${String(salePayload.total)}`);
    }
    if (typeof salePayload.totalCogs !== 'number' || salePayload.totalCogs < 0 || salePayload.totalCogs > 10000000000) {
      notes.push(`sale.totalCogs-bad=${String(salePayload.totalCogs)}`);
    }
    if (typeof salePayload.grossProfit !== 'number' || !Number.isFinite(salePayload.grossProfit)) {
      notes.push(`sale.grossProfit-bad=${String(salePayload.grossProfit)}`);
    }
    if (typeof salePayload.taxAmount !== 'number' || salePayload.taxAmount < 0 || salePayload.taxAmount > 10000000000) {
      notes.push(`sale.taxAmount-bad=${String(salePayload.taxAmount)}`);
    }
    if (!['cash', 'kbzpay', 'wavepay', 'ayapay', 'cbpay', 'mmqr', 'bank', 'credit', 'split'].includes(String(salePayload.paymentMethod))) {
      notes.push(`sale.pm-bad=${String(salePayload.paymentMethod)}`);
    }
    for (const nf of ['cashReceived', 'changeGiven', 'voidedAtMs', 'version'] as const) {
      if (nf in salePayload && salePayload[nf] !== null && (typeof salePayload[nf] !== 'number' || !Number.isFinite(salePayload[nf] as number))) {
        notes.push(`sale.${nf}-bad=${typeof salePayload[nf]}:${String(salePayload[nf])}`);
      }
    }
    if ('splitPayments' in salePayload) {
      const sp = salePayload.splitPayments;
      if (!Array.isArray(sp) || sp.length < 2 || sp.length > 6 || typeof sp[0] !== 'object' || sp[0] === null || Array.isArray(sp[0])) {
        notes.push('sale.splitPayments-bad');
      }
    }
    if (typeof salePayload.discountAmount !== 'number' || salePayload.discountAmount < 0 || salePayload.discountAmount > Number(salePayload.subtotal)) {
      notes.push(`sale.discount-bad=${String(salePayload.discountAmount)}/${String(salePayload.subtotal)}`);
    }
    if ('lineDiscountTotal' in salePayload && (typeof salePayload.lineDiscountTotal !== 'number' || salePayload.lineDiscountTotal < 0 || salePayload.lineDiscountTotal > 10000000000)) {
      notes.push(`sale.lineDiscountTotal-bad=${String(salePayload.lineDiscountTotal)}`);
    }
    if ('discountValue' in salePayload && (typeof salePayload.discountValue !== 'number' || salePayload.discountValue < 0 || salePayload.discountValue > 10000000000)) {
      notes.push(`sale.discountValue-bad=${String(salePayload.discountValue)}`);
    }
    if ('taxableAmount' in salePayload && (typeof salePayload.taxableAmount !== 'number' || salePayload.taxableAmount < 0 || salePayload.taxableAmount > 10000000000)) {
      notes.push(`sale.taxableAmount-bad=${String(salePayload.taxableAmount)}`);
    }
    if ('taxExempt' in salePayload && typeof salePayload.taxExempt !== 'boolean') {
      notes.push(`sale.taxExempt-type=${typeof salePayload.taxExempt}`);
    }
    if (typeof salePayload.idempotencyKey === 'string' && salePayload.idempotencyKey.length > 120) {
      notes.push(`sale.idem-len=${salePayload.idempotencyKey.length}`);
    }
    if (
      !Array.isArray(salePayload.items) ||
      salePayload.items.length === 0 ||
      salePayload.items.length > 50 ||
      typeof salePayload.items[0] !== 'object' ||
      salePayload.items[0] === null ||
      Array.isArray(salePayload.items[0])
    ) {
      notes.push(`sale.items-bad=${Array.isArray(salePayload.items) ? salePayload.items.length : typeof salePayload.items}`);
    }
    if ('taxRate' in salePayload && (typeof salePayload.taxRate !== 'number' || salePayload.taxRate < 0 || salePayload.taxRate > 50)) {
      notes.push(`sale.taxRate-bad=${String(salePayload.taxRate)}`);
    }
    if ('taxMode' in salePayload && salePayload.taxMode !== 'exclusive' && salePayload.taxMode !== 'inclusive') {
      notes.push(`sale.taxMode-bad=${String(salePayload.taxMode)}`);
    }
    if ('discountType' in salePayload && salePayload.discountType !== 'amount' && salePayload.discountType !== 'percent') {
      notes.push(`sale.discountType-bad=${String(salePayload.discountType)}`);
    }
    for (const [f, maxLen] of [
      ['customerName', 120],
      ['cashierName', 120],
      ['cashierEmail', 120],
      ['discountReason', 160],
      ['taxLabel', 40],
      ['taxExemptReason', 160],
      ['paymentRef', 80],
      ['note', 240],
      ['idempotencyKey', 120],
    ] as const) {
      if (f in salePayload && (typeof salePayload[f] !== 'string' || (salePayload[f] as string).length > maxLen)) {
        notes.push(`sale.${f}-bad(${typeof salePayload[f]}:${typeof salePayload[f] === 'string' ? (salePayload[f] as string).length : String(salePayload[f])})`);
      }
    }
  }

  for (let i = 0; i < movementPayloads.length; i += 1) {
    const mp = movementPayloads[i];
    const idRe = /^[a-zA-Z0-9_-]{1,128}$/;
    checkKeys(
      `mov${i}`,
      mp,
      ['ownerId', 'productId', 'productName', 'warehouseId', 'type', 'qtyChange', 'unitCost', 'createdAt'],
      ['ownerId', 'productId', 'productName', 'warehouseId', 'type', 'qtyChange', 'unitCost', 'refNo', 'note', 'actorEmail', 'actorName', 'balanceAfter', 'idempotencyKey', 'createdAt'],
    );
    if (mp.ownerId !== storeId) notes.push(`mov${i}.ownerId-mismatch`);
    if (typeof mp.productId !== 'string' || !idRe.test(mp.productId)) notes.push(`mov${i}.pid-bad=${String(mp.productId)}`);
    if (typeof mp.warehouseId !== 'string' || !idRe.test(mp.warehouseId)) notes.push(`mov${i}.wh-bad=${String(mp.warehouseId)}`);
    if (!['sale', 'purchase', 'adjustment_in', 'adjustment_out', 'refund', 'void_restock', 'opening', 'transfer_out', 'transfer_in'].includes(String(mp.type))) {
      notes.push(`mov${i}.type-bad=${String(mp.type)}`);
    }
    if (typeof mp.qtyChange !== 'number' || mp.qtyChange === 0 || !Number.isFinite(mp.qtyChange)) notes.push(`mov${i}.qtyChange=${String(mp.qtyChange)}`);
    if (typeof mp.unitCost !== 'number' || mp.unitCost < 0 || !Number.isFinite(mp.unitCost)) notes.push(`mov${i}.unitCost=${String(mp.unitCost)}`);
    if (typeof mp.productName !== 'string' || mp.productName.length < 1 || mp.productName.length > 140) {
      notes.push(`mov${i}.productName-bad`);
    }
    if ('balanceAfter' in mp && mp.balanceAfter !== null && (typeof mp.balanceAfter !== 'number' || !Number.isFinite(mp.balanceAfter))) {
      notes.push(`mov${i}.bal-bad=${typeof mp.balanceAfter}`);
    }
    for (const [f, maxLen] of [['refNo', 80], ['note', 200], ['actorEmail', 120], ['actorName', 120], ['idempotencyKey', 128]] as const) {
      if (f in mp && (typeof mp[f] !== 'string' || (mp[f] as string).length > maxLen)) {
        notes.push(`mov${i}.${f}-bad`);
      }
    }
  }

  if (auditPayload) {
    checkKeys(
      'audit',
      auditPayload,
      ['ownerId', 'action', 'entity', 'summary', 'createdAt'],
      ['ownerId', 'action', 'entity', 'entityRef', 'summary', 'actorEmail', 'createdAt'],
    );
    if (auditPayload.ownerId !== storeId) notes.push('audit.ownerId-mismatch');
    if (typeof auditPayload.action !== 'string' || auditPayload.action.length < 1 || auditPayload.action.length > 64) {
      notes.push(`audit.action-bad=${String(auditPayload.action)}`);
    }
    if (typeof auditPayload.entity !== 'string' || auditPayload.entity.length < 1 || auditPayload.entity.length > 64) {
      notes.push(`audit.entity-bad=${String(auditPayload.entity)}`);
    }
    if ('entityRef' in auditPayload && (typeof auditPayload.entityRef !== 'string' || auditPayload.entityRef.length > 80)) {
      notes.push(`audit.entityRef-bad`);
    }
    if ('actorEmail' in auditPayload && (typeof auditPayload.actorEmail !== 'string' || auditPayload.actorEmail.length > 120)) {
      notes.push(`audit.actorEmail-bad`);
    }
    if (typeof auditPayload.summary !== 'string' || auditPayload.summary.length < 1 || auditPayload.summary.length > 300) {
      notes.push(`audit.summary-bad=${typeof auditPayload.summary === 'string' ? auditPayload.summary.length : typeof auditPayload.summary}`);
    }
  }

  // 3. Inspect live tenant license & role directly from server (rule out cache staleness)
  let licOwner = '';
  let licTypes = 'none';
  try {
    const licRef = doc(db, 'tenantLicenses', storeId);
    const licSnap = await getDocFromServer(licRef).catch(() => getDoc(licRef));
    if (!licSnap.exists()) {
      notes.push('license=missing');
    } else {
      const ld = licSnap.data() as Record<string, unknown>;
      licOwner = typeof ld.ownerEmail === 'string' ? ld.ownerEmail : '';
      const syncEnabled = ld.syncEnabled;
      const status = String(ld.status ?? 'missing');
      const exp = typeof ld.expiresAtMs === 'number' ? ld.expiresAtMs : 0;
      licTypes = `st=${status},sy=${typeof ld.syncEnabled}:${String(ld.syncEnabled)},ex=${typeof ld.expiresAtMs},d=${Math.round((exp - Date.now()) / 86400000)}`;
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

  let prodProbe = 'skip';
  let prodVerProbe = 'skip';
  let probedProd: { id: string; stock: number; version: unknown } | null = null;
  const prodInfo: string[] = [];
  for (const pid of productIds.slice(0, 3)) {
    try {
      const pRef = doc(subCol(storeId, 'products'), pid);
      const pSnap = await getDocFromServer(pRef).catch(() => getDoc(pRef));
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
      } else if (prodProbe === 'skip' && pd.ownerId === storeId && pd.stock >= 0) {
        probedProd = { id: pid, stock: pd.stock, version: pd.version };
        // Strictly non-destructive probe: keeps exact stock & version, only tests products:update rule.
        try {
          await updateDoc(pRef, { stock: pd.stock, updatedAt: serverTimestamp() });
          prodProbe = 'ok';
        } catch (probeErr) {
          prodProbe = `ERR:${extractErrorCode(probeErr)}`;
        }
        if (typeof pd.version === 'number') {
          try {
            await updateDoc(pRef, { stock: pd.stock, version: pd.version, updatedAt: serverTimestamp() });
            prodVerProbe = 'ok';
          } catch (probeErr) {
            prodVerProbe = `ERR:${extractErrorCode(probeErr)}`;
          }
        }
      }
      prodInfo.push(`${pid}(s=${String(pd.stock)},v=${String(pd.version ?? 'none')},c=${cKind},act=${String(pd.isActive)})`);
    } catch (e) {
      notes.push(`prod/${pid}.read-err=${extractErrorCode(e)}`);
    }
  }

  let lotProbe = 'skip';
  let lotVerProbe = 'skip';
  let probedLot: { id: string; qtyRemaining: number; version: unknown } | null = null;
  const lotInfo: string[] = [];
  for (const lid of lotIds.slice(0, 3)) {
    try {
      const lRef = doc(subCol(storeId, 'fifoLots'), lid);
      const lSnap = await getDocFromServer(lRef).catch(() => getDoc(lRef));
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
      } else if (lotProbe === 'skip' && ld.ownerId === storeId && ld.qtyRemaining >= 0) {
        probedLot = { id: lid, qtyRemaining: ld.qtyRemaining, version: ld.version };
        // Strictly non-destructive probe: keeps exact qtyRemaining & version, only tests fifoLots:update rule.
        try {
          await updateDoc(lRef, { qtyRemaining: ld.qtyRemaining, updatedAt: serverTimestamp() });
          lotProbe = 'ok';
        } catch (probeErr) {
          lotProbe = `ERR:${extractErrorCode(probeErr)}`;
        }
        if (typeof ld.version === 'number') {
          try {
            await updateDoc(lRef, { qtyRemaining: ld.qtyRemaining, version: ld.version, updatedAt: serverTimestamp() });
            lotVerProbe = 'ok';
          } catch (probeErr) {
            lotVerProbe = `ERR:${extractErrorCode(probeErr)}`;
          }
        }
      }
      lotInfo.push(`${lid}(rem=${String(ld.qtyRemaining)}/${String(ld.qtyInitial)},v=${String(ld.version ?? 'none')},c=${cKind})`);
    } catch (e) {
      notes.push(`lot/${lid}.read-err=${extractErrorCode(e)}`);
    }
  }

  let txProbe = 'skip';
  if (probedProd && probedLot && prodProbe === 'ok' && lotProbe === 'ok') {
    const pRef = doc(subCol(storeId, 'products'), probedProd.id);
    const lRef = doc(subCol(storeId, 'fifoLots'), probedLot.id);
    try {
      await runTransaction(db, async (tx) => {
        const [pSnap, lSnap] = await Promise.all([tx.get(pRef), tx.get(lRef)]);
        if (!pSnap.exists() || !lSnap.exists()) return;
        const pd = pSnap.data();
        const ld = lSnap.data();
        if (pd.ownerId !== storeId || ld.ownerId !== storeId) return;
        tx.update(pRef, {
          stock: pd.stock,
          ...(typeof pd.version === 'number' ? { version: pd.version } : {}),
          updatedAt: serverTimestamp(),
        });
        tx.update(lRef, {
          qtyRemaining: ld.qtyRemaining,
          ...(typeof ld.version === 'number' ? { version: ld.version } : {}),
          updatedAt: serverTimestamp(),
        });
      });
      txProbe = 'ok';
    } catch (probeErr) {
      txProbe = `ERR:${extractErrorCode(probeErr)}`;
    }
  }

  const probeHead = `p=${prodProbe},pv=${prodVerProbe},l=${lotProbe},lv=${lotVerProbe},tx=${txProbe}`;
  if (notes.length === 0) {
    const host = typeof window !== 'undefined' ? window.location.host : 'node';
    const dbShort = String(firebaseConfig.firestoreDatabaseId || 'default').slice(-12);
    const itemsArr = Array.isArray(salePayload?.items) ? (salePayload.items as Record<string, unknown>[]) : [];
    const item0 = itemsArr[0];
    const item0Meta = item0 ? `i0=${Object.keys(item0).length}` : 'i0=none';
    const saleSnap = salePayload
      ? `sale[k=${Object.keys(salePayload).length}:tot=${String(salePayload.total)},sub=${String(salePayload.subtotal)},ldisc=${String(salePayload.lineDiscountTotal)},disc=${String(salePayload.discountAmount)}:${String(salePayload.discountType)}:${String(salePayload.discountValue)},tax=${String(salePayload.taxAmount)}:${String(salePayload.taxRate)}:${String(salePayload.taxMode)}:${String(salePayload.taxLabel)}:${String(salePayload.taxExempt)}:tAmt=${String(salePayload.taxableAmount)},cashier=${String(salePayload.cashierName ?? '')}/${String(salePayload.cashierEmail ?? '')},cogs=${String(salePayload.totalCogs)},gp=${String(salePayload.grossProfit)},pm=${String(salePayload.paymentMethod)},dt=${String(salePayload.saleDate)},wh=${String(salePayload.warehouseId)},idemLen=${typeof salePayload.idempotencyKey === 'string' ? salePayload.idempotencyKey.length : 0},${item0Meta}]`
      : 'sale[none]';
    const mov0 = movementPayloads[0];
    const movSnap = mov0
      ? `mov[q=${String(mov0.qtyChange)},uc=${String(mov0.unitCost)},t=${String(mov0.type)},keys=${Object.keys(mov0).length}]`
      : 'mov[none]';
    const audSnap = auditPayload
      ? `aud[a=${String(auditPayload.action)},len=${typeof auditPayload.summary === 'string' ? auditPayload.summary.length : 0},keys=${Object.keys(auditPayload).length}]`
      : 'aud[none]';
    notes.push(
      `${probeHead};all-client-checks-passed(host=${host};db=${dbShort};uid=${user.uid.slice(0, 8)};ops=${txOps.length};legacyCompat=${triedLegacyMov};licOwner=${licOwner || 'none'};lic[${licTypes}];${saleSnap};${movSnap};${audSnap};p=${prodInfo.join(',')};l=${lotInfo.join(',')})`,
    );
  } else {
    notes.unshift(probeHead);
  }
  return notes.join('; ');
}

export async function completeSale(params: CompleteSaleParams): Promise<Sale> {
  const {
    storeId,
    warehouse,
    customer,
    cashierName,
    cashierEmail,
    pricingTier,
    cart,
    fifoLots,
    stockMethod = 'FIFO',
    orderDiscount,
    orderDiscountType,
    orderDiscountValue,
    discountReason,
    taxRate,
    taxMode,
    taxLabel,
    taxExempt,
    taxExemptReason,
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
  const rawSubtotalCheck = cart.reduce(
    (sum, l) => sum + Math.max(0, l.unitPrice * Math.max(1, Math.floor(l.qty)) - Math.max(0, l.discount)),
    0,
  );
  const dtValidation = validateDiscountAndTaxInput({
    subtotal: rawSubtotalCheck,
    items: cart.map((l) => ({ unitPrice: l.unitPrice, qty: l.qty, discount: l.discount })),
    orderDiscountValue: orderDiscountValue !== undefined ? orderDiscountValue : orderDiscount,
    orderDiscountType,
    discountReason,
    taxRate,
    taxMode,
    taxLabel,
    taxExempt,
    taxExemptReason,
  });
  if (!dtValidation.valid) {
    throw new Error(dtValidation.errors[0]);
  }
  validateSaleRequest({
    storeId,
    warehouseId: warehouse.id,
    items: cart.map((l) => ({
      productId: l.product.id,
      qty: l.qty,
      unitPrice: l.unitPrice,
      discount: l.discount,
    })),
    orderDiscount: orderDiscountType === 'percent' ? 0 : orderDiscount,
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
    items: previewAlloc.saleItems,
    orderDiscount,
    orderDiscountType,
    orderDiscountValue,
    discountReason,
    taxRate,
    taxMode,
    taxLabel,
    taxExempt,
    taxExemptReason,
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
      productId: String(item.productId || ''),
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
      lineDiscountTotal: totals.calc.lineDiscountTotal,
      discountAmount: roundedDiscount,
      discountType: totals.calc.discountType,
      discountValue: totals.calc.discountValue,
      taxRate: totals.calc.effectiveTaxRate,
      taxMode: totals.calc.taxMode,
      taxLabel: totals.calc.taxLabel,
      taxableAmount: totals.calc.taxableAmount,
      taxExempt: totals.calc.taxExempt,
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
    const safeCashierName = (cashierName || auth.currentUser?.displayName || '').trim().slice(0, 120);
    const safeCashierEmail = (cashierEmail || auth.currentUser?.email || '').trim().toLowerCase().slice(0, 120);
    if (safeCashierName) payload.cashierName = safeCashierName;
    if (safeCashierEmail) payload.cashierEmail = safeCashierEmail;
    if (totals.calc.discountReason) payload.discountReason = totals.calc.discountReason.slice(0, 160);
    if (totals.calc.taxExempt && totals.calc.taxExemptReason) {
      payload.taxExemptReason = totals.calc.taxExemptReason.slice(0, 160);
    }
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
    // Strip non-serializable callbacks and bulky lot snapshots before persisting to localStorage
    const {
      onRetry: _onRetry,
      onQueued: _onQueued,
      replayMode: _replayMode,
      fifoLots: _omitLots,
      ...serializableParams
    } = params;
    try {
      offlineQueue.enqueue({
        idempotencyKey: effectiveKey,
        storeId,
        kind: 'pos_sale',
        label: `Sale ${invoiceNo} (${previewTotals.total})`,
        payload: {
          ...serializableParams,
          fifoLots: [],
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

  // Online-first: only queue offline when genuinely offline (manual offline, no browser network, or sync locked).
  // Do NOT divert live online checkouts or forced replays solely because the circuit breaker tripped earlier.
  if (!syncManager.isEffectivelyOnline()) {
    if (replayMode) {
      const offlineErr = new Error('Still offline or sync locked; keeping sale in queue.') as Error & { code: string };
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
            items: alloc.saleItems,
            orderDiscount,
            orderDiscountType,
            orderDiscountValue,
            discountReason,
            taxRate,
            taxMode,
            taxLabel,
            taxExempt,
            taxExemptReason,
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
            taxableAmount: totals.calc.taxableAmount,
            lineDiscountTotal: totals.calc.lineDiscountTotal,
            taxMode: totals.calc.taxMode,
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
          const taxTag = formatTaxDisplayLabel({
            taxLabel: totals.calc.taxLabel,
            taxRate: totals.calc.effectiveTaxRate,
            taxMode: totals.calc.taxMode,
            taxExempt: totals.calc.taxExempt,
          });
          const auditPayload = makeAuditPayload(
            storeId,
            'SALE',
            'sale',
            `Completed ${invoiceNo} [${pricingTier.toUpperCase()}${manualModeOverride ? ' · MANUAL OVERRIDE' : ''}] · total=${totals.total}, disc=${totals.calc.totalDiscountAmount}, ${taxTag}=${totals.taxAmount} via ${paymentSummary} (COGS: ${totals.roundedCogs})`.slice(0, 300),
            invoiceNo,
          );
          lastAuditPayload = auditPayload;
          tx.set(doc(subCol(storeId, 'auditLogs'), toSafeDocId(`sale_aud_${effectiveKey}`, 'aud')), auditPayload);

          const saleJe = buildSaleJournalEntry({
            storeId,
            saleId: saleRef.id,
            invoiceNo,
            saleDate: todayIsoDate(),
            settlement: totals.settlement,
            grossExTaxRevenue: totals.calc.taxExempt ? totals.calc.netAfterDiscount : totals.calc.taxableAmount,
            orderDiscountAmount: totals.safeOrderDiscount,
            taxAmount: totals.taxAmount,
            totalCogs: totals.roundedCogs,
            idempotencyKey: effectiveKey,
            actorEmail: cashierEmail || auth.currentUser?.email || undefined,
          });
          if (saleJe) {
            txOps.push('journalEntries:create');
            tx.set(doc(subCol(storeId, 'journalEntries'), toSafeDocId(`je_sale_${effectiveKey}`, 'je')), {
              ...saleJe,
              createdAt: serverTimestamp(),
            });
          }

          if (totals.calc.totalDiscountAmount > 0) {
            txOps.push('auditLogs:discount_compliance');
            tx.set(
              doc(subCol(storeId, 'auditLogs'), toSafeDocId(`sale_disc_${effectiveKey}`, 'aud')),
              makeAuditPayload(
                storeId,
                'DISCOUNT_APPLIED',
                'compliance',
                buildDiscountComplianceSummary(invoiceNo, totals.calc),
                invoiceNo,
              ),
            );
          }

          if (totals.calc.taxExempt) {
            txOps.push('auditLogs:tax_exempt_compliance');
            tx.set(
              doc(subCol(storeId, 'auditLogs'), toSafeDocId(`sale_taxex_${effectiveKey}`, 'aud')),
              makeAuditPayload(
                storeId,
                'TAX_EXEMPTION',
                'compliance',
                buildTaxExemptionSummary(invoiceNo, totals.calc),
                invoiceNo,
              ),
            );
          }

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
    // Only fall back to offline queue on genuine network unreachability (unavailable / deadline-exceeded / browser offline).
    // Surface contention/permission/validation errors loudly while online instead of silently queuing.
    const errCode = extractErrorCode(error);
    const networkUnreachable =
      (typeof navigator !== 'undefined' && navigator.onLine === false) ||
      errCode === 'unavailable' ||
      errCode === 'deadline-exceeded';
    if (networkUnreachable) {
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

// Guard offline replays so offline/unauthorized sessions never burn retry attempts into dead_letter
offlineQueue.setCanFlushGuard(() => syncManager.isEffectivelyOnline());

// Wire manual Sync Now (header & Settings) to drain both Firestore writes and durable offlineQueue sales
syncManager.registerQueueFlusher((opts) => {
  if (opts.force) {
    firestoreCircuitBreaker.reset();
  }
  return offlineQueue.flush(opts);
});

// Register durable offline replay handler for queued POS sales (idempotent via saleDocId)
offlineQueue.registerHandler('pos_sale', async (op) => {
  const payload = op.payload as unknown as CompleteSaleParams;
  try {
    await completeSale({
      ...payload,
      fifoLots: Array.isArray(payload.fifoLots) ? payload.fifoLots : [],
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

    const grnJe = buildGrnJournalEntry({
      storeId,
      purchaseId: poRef.id,
      poNumber,
      grnNumber,
      purchaseDate,
      total,
      paidAmount: safePaid,
      paidMethod,
      fundingSource: resolvedSource,
      shiftId: cashFromDrawer > 0 && activeShift ? activeShift.id : undefined,
      supplierName: supplier.name,
      actorEmail: auth.currentUser?.email || undefined,
    });
    if (grnJe) {
      writer.set(doc(subCol(storeId, 'journalEntries'), toSafeDocId(`je_grn_${poRef.id}`, 'je')), {
        ...grnJe,
        createdAt: serverTimestamp(),
      });
    }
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
  idempotencyKey?: string;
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
    idempotencyKey,
  } = params;
  const amount = Math.max(1, Math.floor(qty));
  assertTenantScope(storeId);
  const stableAdjKey = idempotencyKey?.trim()
    ? idempotencyKey.trim().slice(0, 96)
    : generateIdempotencyKey('adj');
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
            const movRef = doc(
              subCol(storeId, 'inventoryMovements'),
              toSafeDocId(`mov_adj_${stableAdjKey}`, 'mov'),
            );
            const [pSnap, existingMov] = await Promise.all([
              tx.get(productRef),
              tx.get(movRef),
            ]);
            if (existingMov.exists()) {
              return; // Idempotent replay: already applied
            }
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

            tx.set(movRef, {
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
                idempotencyKey: `ADJ:${product.id}:${stableAdjKey}`,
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

            const adjJe = buildStockAdjustmentJournalEntry({
              storeId,
              productId: product.id,
              sku: product.sku,
              direction,
              qty: amount,
              unitCost: Math.max(0, unitCost),
              note: note.trim() || 'Manual adjustment',
              refNo: direction === 'in' ? 'ADJ-IN' : 'ADJ-OUT',
              entryDate: todayIsoDate(),
              idempotencyKey: `${product.id}_${stableAdjKey}`,
              actorEmail: auth.currentUser?.email || undefined,
            });
            if (adjJe) {
              tx.set(doc(subCol(storeId, 'journalEntries'), toSafeDocId(`je_adj_${product.id}_${stableAdjKey}`, 'je')), {
                ...adjJe,
                createdAt: serverTimestamp(),
              });
            }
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

async function diagnoseRefundPermission(params: {
  storeId: string;
  saleId: string;
  txOps: string[];
  existingSale: Record<string, unknown> | null;
  salePatch: Record<string, unknown> | null;
  refundPayload: Record<string, unknown> | null;
  lotPayloads: Record<string, unknown>[];
  movPayloads: Record<string, unknown>[];
  auditPayload: Record<string, unknown> | null;
  productSnapsMeta: Array<{ id: string; ownerId: unknown; stock: unknown; version: unknown; createdAtKind: string }>;
}): Promise<string> {
  const {
    storeId,
    saleId,
    txOps,
    existingSale,
    salePatch,
    refundPayload,
    lotPayloads,
    movPayloads,
    auditPayload,
    productSnapsMeta,
  } = params;
  const notes: string[] = [];
  const user = auth.currentUser;
  if (!user) return 'no-auth-user';
  const email = (user.email || '').trim().toLowerCase();
  if (!user.emailVerified) notes.push('emailVerified=false');
  if (!email) notes.push('email-missing');

  try {
    const tr = await user.getIdTokenResult(false);
    if (tr.claims.email_verified !== true) notes.push(`token.email_verified=${String(tr.claims.email_verified)}`);
    if (typeof tr.claims.email !== 'string' || !tr.claims.email) notes.push('token.email-missing');
  } catch (e) {
    notes.push(`token.err=${extractErrorCode(e)}`);
  }

  const tsKind = (v: unknown): string => {
    if (v === null || v === undefined) return 'missing';
    if (typeof v === 'object' && typeof (v as { toMillis?: unknown }).toMillis === 'function') return 'timestamp';
    return typeof v;
  };

  const saleHasAll = ['ownerId', 'invoiceNo', 'warehouseId', 'pricingTier', 'items', 'subtotal', 'discountAmount', 'taxAmount', 'total', 'totalCogs', 'grossProfit', 'refundedAmount', 'paymentMethod', 'status', 'saleDate', 'createdAt', 'updatedAt'];
  const saleHasOnly = ['ownerId', 'invoiceNo', 'warehouseId', 'customerId', 'customerName', 'cashierName', 'cashierEmail', 'pricingTier', 'saleType', 'manualModeOverride', 'items', 'subtotal', 'lineDiscountTotal', 'discountAmount', 'discountType', 'discountValue', 'discountReason', 'taxRate', 'taxMode', 'taxLabel', 'taxableAmount', 'taxExempt', 'taxExemptReason', 'taxAmount', 'total', 'totalCogs', 'grossProfit', 'refundedAmount', 'paymentMethod', 'splitPayments', 'paymentRef', 'cashReceived', 'changeGiven', 'status', 'note', 'voidReason', 'voidedAtMs', 'approvalRequestId', 'idempotencyKey', 'version', 'saleDate', 'createdAt', 'updatedAt'];
  const idRe = /^[a-zA-Z0-9_-]{1,128}$/;

  if (existingSale) {
    const keys = Object.keys(existingSale);
    const missing = saleHasAll.filter((k) => !(k in existingSale));
    const extra = keys.filter((k) => !saleHasOnly.includes(k));
    if (!idRe.test(saleId)) notes.push(`saleId-bad=${saleId}`);
    if (missing.length > 0) notes.push(`existingSale.missing=[${missing.join(',')}]`);
    if (extra.length > 0) notes.push(`existingSale.extra=[${extra.join(',')}]`);
    if (existingSale.ownerId !== storeId) notes.push(`existingSale.ownerId=${String(existingSale.ownerId)}`);
    if (existingSale.status === 'refunded' || existingSale.status === 'voided') {
      notes.push(`existingSale.terminal=${String(existingSale.status)}`);
    } else if (existingSale.status !== 'completed' && existingSale.status !== 'partial_refund') {
      notes.push(`existingSale.status-bad=${String(existingSale.status)}`);
    }
    if (tsKind(existingSale.createdAt) !== 'timestamp') notes.push(`existingSale.createdAt=${tsKind(existingSale.createdAt)}`);
    if (tsKind(existingSale.updatedAt) !== 'timestamp') notes.push(`existingSale.updatedAt=${tsKind(existingSale.updatedAt)}`);
    if (typeof existingSale.invoiceNo !== 'string' || existingSale.invoiceNo.length < 1 || existingSale.invoiceNo.length > 48) {
      notes.push(`existingSale.invoiceNo-bad=${typeof existingSale.invoiceNo}:${String(existingSale.invoiceNo)}`);
    }
    if (typeof existingSale.warehouseId !== 'string' || !idRe.test(existingSale.warehouseId)) {
      notes.push(`existingSale.warehouseId-bad=${String(existingSale.warehouseId)}`);
    }
    if (typeof existingSale.saleDate !== 'string' || !/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(existingSale.saleDate)) {
      notes.push(`existingSale.saleDate-bad=${String(existingSale.saleDate)}`);
    }
    for (const [sf, maxLen] of [
      ['customerName', 120],
      ['cashierName', 120],
      ['cashierEmail', 120],
      ['discountReason', 160],
      ['taxLabel', 40],
      ['taxExemptReason', 160],
      ['paymentRef', 80],
      ['note', 240],
      ['voidReason', 300],
      ['idempotencyKey', 120],
    ] as const) {
      if (sf in existingSale && (typeof existingSale[sf] !== 'string' || (existingSale[sf] as string).length > maxLen)) {
        notes.push(`existingSale.${sf}-bad=${existingSale[sf] === null ? 'null' : typeof existingSale[sf]}:${typeof existingSale[sf] === 'string' ? (existingSale[sf] as string).length : String(existingSale[sf])}`);
      }
    }
    if ('customerId' in existingSale && (typeof existingSale.customerId !== 'string' || !idRe.test(existingSale.customerId))) {
      notes.push(`existingSale.customerId-bad=${String(existingSale.customerId)}`);
    }
    if ('approvalRequestId' in existingSale && (typeof existingSale.approvalRequestId !== 'string' || !idRe.test(existingSale.approvalRequestId))) {
      notes.push(`existingSale.approvalRequestId-bad=${String(existingSale.approvalRequestId)}`);
    }
    for (const [nf, minV, maxV] of [
      ['subtotal', 0, 10000000000],
      ['taxAmount', 0, 10000000000],
      ['total', 0, 10000000000],
      ['totalCogs', 0, 10000000000],
      ['refundedAmount', 0, 10000000000],
    ] as const) {
      const v = existingSale[nf];
      if (typeof v !== 'number' || !Number.isFinite(v) || v < minV || v > maxV) {
        notes.push(`existingSale.${nf}-bad=${typeof v}:${String(v)}`);
      }
    }
    if (typeof existingSale.grossProfit !== 'number' || !Number.isFinite(existingSale.grossProfit)) {
      notes.push(`existingSale.grossProfit-bad=${typeof existingSale.grossProfit}:${String(existingSale.grossProfit)}`);
    }
    if (typeof existingSale.discountAmount !== 'number' || !Number.isFinite(existingSale.discountAmount) || existingSale.discountAmount < 0 || existingSale.discountAmount > Number(existingSale.subtotal)) {
      notes.push(`existingSale.disc-bad(${typeof existingSale.discountAmount}:${String(existingSale.discountAmount)}/${String(existingSale.subtotal)})`);
    }
    if (typeof existingSale.refundedAmount === 'number' && typeof existingSale.total === 'number' && existingSale.refundedAmount > existingSale.total) {
      notes.push(`existingSale.ref>tot(${existingSale.refundedAmount}>${existingSale.total})`);
    }
    if (!['cash', 'kbzpay', 'wavepay', 'ayapay', 'cbpay', 'mmqr', 'bank', 'credit', 'split'].includes(String(existingSale.paymentMethod))) {
      notes.push(`existingSale.pm-bad=${String(existingSale.paymentMethod)}`);
    }
    for (const nf of ['cashReceived', 'changeGiven', 'voidedAtMs', 'version'] as const) {
      if (nf in existingSale && existingSale[nf] !== null && (typeof existingSale[nf] !== 'number' || !Number.isFinite(existingSale[nf] as number))) {
        notes.push(`existingSale.${nf}-bad=${typeof existingSale[nf]}:${String(existingSale[nf])}`);
      }
    }
    for (const nf of ['lineDiscountTotal', 'discountValue', 'taxableAmount'] as const) {
      if (nf in existingSale && (typeof existingSale[nf] !== 'number' || !Number.isFinite(existingSale[nf] as number) || (existingSale[nf] as number) < 0 || (existingSale[nf] as number) > 10000000000)) {
        notes.push(`existingSale.${nf}-bad=${typeof existingSale[nf]}:${String(existingSale[nf])}`);
      }
    }
    for (const bf of ['manualModeOverride', 'taxExempt'] as const) {
      if (bf in existingSale && typeof existingSale[bf] !== 'boolean') {
        notes.push(`existingSale.${bf}-type=${typeof existingSale[bf]}`);
      }
    }
    if (!Array.isArray(existingSale.items) || existingSale.items.length === 0 || existingSale.items.length > 50 || typeof existingSale.items[0] !== 'object' || existingSale.items[0] === null || Array.isArray(existingSale.items[0])) {
      notes.push(`existingSale.items-bad`);
    }
    if (existingSale.pricingTier !== 'retail' && existingSale.pricingTier !== 'wholesale') {
      notes.push(`existingSale.pricingTier=${String(existingSale.pricingTier)}`);
    }
    if ('saleType' in existingSale && existingSale.saleType !== 'retail' && existingSale.saleType !== 'wholesale') {
      notes.push(`existingSale.saleType=${String(existingSale.saleType)}`);
    }
    if ('discountType' in existingSale && existingSale.discountType !== 'amount' && existingSale.discountType !== 'percent') {
      notes.push(`existingSale.discountType=${String(existingSale.discountType)}`);
    }
    if ('taxMode' in existingSale && existingSale.taxMode !== 'exclusive' && existingSale.taxMode !== 'inclusive') {
      notes.push(`existingSale.taxMode=${String(existingSale.taxMode)}`);
    }
    if ('taxRate' in existingSale && (typeof existingSale.taxRate !== 'number' || existingSale.taxRate < 0 || existingSale.taxRate > 50)) {
      notes.push(`existingSale.taxRate=${String(existingSale.taxRate)}`);
    }
    if ('splitPayments' in existingSale && (!Array.isArray(existingSale.splitPayments) || existingSale.splitPayments.length < 2 || existingSale.splitPayments.length > 6 || typeof existingSale.splitPayments[0] !== 'object' || existingSale.splitPayments[0] === null || Array.isArray(existingSale.splitPayments[0]))) {
      notes.push('existingSale.splitPayments-bad');
    }
    if (salePatch) {
      const nextRef = Number(salePatch.refundedAmount);
      const prevRef = Number(existingSale.refundedAmount);
      const tot = Number(existingSale.total);
      if (!(nextRef > prevRef && nextRef <= tot)) {
        notes.push(`salePatch.ref-bad(${String(prevRef)}->${String(nextRef)}/${String(tot)})`);
      }
      const expectedStatus = nextRef >= tot ? 'refunded' : 'partial_refund';
      if (salePatch.status !== expectedStatus) {
        notes.push(`salePatch.status=${String(salePatch.status)}!=${expectedStatus}`);
      }
    }
  } else {
    notes.push(`existingSale=not-loaded(${saleId})`);
  }

  let prodProbe = 'skip';
  let prodVerProbe = 'skip';
  let prodTxProbe = 'skip';
  for (const pm of productSnapsMeta) {
    if (pm.ownerId !== storeId) notes.push(`prod/${pm.id}.ownerId=${String(pm.ownerId)}`);
    if (pm.createdAtKind !== 'timestamp') notes.push(`prod/${pm.id}.createdAt=${pm.createdAtKind}`);
    if (pm.version !== undefined && pm.version !== null && typeof pm.version !== 'number') {
      notes.push(`prod/${pm.id}.version=${typeof pm.version}`);
    }
    if (typeof pm.stock !== 'number' || !Number.isFinite(pm.stock)) {
      notes.push(`prod/${pm.id}.stock=${typeof pm.stock}`);
    } else if (prodProbe === 'skip' && pm.ownerId === storeId && pm.stock >= 0) {
      const pRef = doc(subCol(storeId, 'products'), pm.id);
      // Strictly non-destructive probe: keeps exact stock & version, only tests products:update rule.
      try {
        await withRefundTimeout(
          updateDoc(pRef, {
            stock: pm.stock,
            updatedAt: serverTimestamp(),
          }),
          5000,
          'Product rule probe',
        );
        prodProbe = 'ok';
      } catch (probeErr) {
        prodProbe = `ERR:${extractErrorCode(probeErr)}`;
      }
      if (typeof pm.version === 'number') {
        try {
          await withRefundTimeout(
            updateDoc(pRef, {
              stock: pm.stock,
              version: pm.version,
              updatedAt: serverTimestamp(),
            }),
            5000,
            'Product version probe',
          );
          prodVerProbe = 'ok';
        } catch (probeErr) {
          prodVerProbe = `ERR:${extractErrorCode(probeErr)}`;
        }
      }
      if (prodProbe === 'ok') {
        try {
          await withRefundTimeout(
            runTransaction(db, async (tx) => {
              const pSnap = await tx.get(pRef);
              if (!pSnap.exists()) return;
              const pd = pSnap.data();
              if (pd.ownerId !== storeId) return;
              tx.update(pRef, {
                stock: pd.stock,
                ...(typeof pd.version === 'number' ? { version: pd.version } : {}),
                updatedAt: serverTimestamp(),
              });
            }),
            5000,
            'Product tx probe',
          );
          prodTxProbe = 'ok';
        } catch (probeErr) {
          prodTxProbe = `ERR:${extractErrorCode(probeErr)}`;
        }
      }
    }
  }

  if (refundPayload) {
    const rAll = ['ownerId', 'saleId', 'invoiceNo', 'items', 'refundAmount', 'restock', 'reason', 'createdAt'];
    const rKeys = Object.keys(refundPayload);
    const rMissing = rAll.filter((k) => !(k in refundPayload));
    const rExtra = rKeys.filter((k) => !rAll.includes(k));
    if (rMissing.length) notes.push(`refund.missing=[${rMissing.join(',')}]`);
    if (rExtra.length) notes.push(`refund.extra=[${rExtra.join(',')}]`);
    if (refundPayload.ownerId !== storeId) notes.push('refund.ownerId-mismatch');
    if (typeof refundPayload.saleId !== 'string' || !idRe.test(refundPayload.saleId)) notes.push('refund.saleId-bad');
    if (typeof refundPayload.invoiceNo !== 'string' || refundPayload.invoiceNo.length < 1 || refundPayload.invoiceNo.length > 48) notes.push('refund.invoiceNo-bad');
    if (typeof refundPayload.restock !== 'boolean') notes.push('refund.restock-type');
    if (!Array.isArray(refundPayload.items) || refundPayload.items.length === 0 || refundPayload.items.length > 50 || typeof refundPayload.items[0] !== 'object' || refundPayload.items[0] === null || Array.isArray(refundPayload.items[0])) {
      notes.push('refund.items-bad');
    }
    if (typeof refundPayload.refundAmount !== 'number' || !(refundPayload.refundAmount > 0) || refundPayload.refundAmount > 10000000000) {
      notes.push(`refund.amount-bad=${String(refundPayload.refundAmount)}`);
    }
    if (typeof refundPayload.reason !== 'string' || refundPayload.reason.length < 1 || refundPayload.reason.length > 240) {
      notes.push(`refund.reason-bad`);
    }
  }

  for (let i = 0; i < lotPayloads.length; i += 1) {
    const lp = lotPayloads[i];
    const lAll = ['ownerId', 'productId', 'warehouseId', 'sourceType', 'unitCost', 'qtyInitial', 'qtyRemaining', 'receivedAtMs', 'createdAt', 'updatedAt'];
    const lOnly = [...lAll, 'sourceRef', 'batchNo', 'mfgDate', 'expiryDate', 'version'];
    const lMissing = lAll.filter((k) => !(k in lp));
    const lExtra = Object.keys(lp).filter((k) => !lOnly.includes(k));
    if (lMissing.length) notes.push(`lot${i}.missing=[${lMissing.join(',')}]`);
    if (lExtra.length) notes.push(`lot${i}.extra=[${lExtra.join(',')}]`);
    if (lp.ownerId !== storeId) notes.push(`lot${i}.ownerId-mismatch`);
    if (!['opening', 'purchase', 'adjustment', 'refund'].includes(String(lp.sourceType))) notes.push(`lot${i}.srcType=${String(lp.sourceType)}`);
    if ('sourceRef' in lp && (typeof lp.sourceRef !== 'string' || lp.sourceRef.length > 80)) notes.push(`lot${i}.srcRef-bad`);
    if (typeof lp.unitCost !== 'number' || lp.unitCost < 0 || lp.unitCost > 1000000000) notes.push(`lot${i}.uc-bad=${String(lp.unitCost)}`);
    if (typeof lp.qtyInitial !== 'number' || !(lp.qtyInitial > 0) || lp.qtyRemaining !== lp.qtyInitial) {
      notes.push(`lot${i}.qty-bad(${String(lp.qtyRemaining)}/${String(lp.qtyInitial)})`);
    }
    if (typeof lp.receivedAtMs !== 'number' || !(lp.receivedAtMs > 0)) notes.push(`lot${i}.recvMs-bad`);
    if (typeof lp.warehouseId !== 'string' || !idRe.test(lp.warehouseId)) {
      notes.push(`lot${i}.wh-bad=${String(lp.warehouseId)}`);
    }
    if (typeof lp.productId !== 'string' || !idRe.test(lp.productId)) {
      notes.push(`lot${i}.pid-bad=${String(lp.productId)}`);
    }
  }

  for (let i = 0; i < movPayloads.length; i += 1) {
    const mp = movPayloads[i];
    const mAll = ['ownerId', 'productId', 'productName', 'warehouseId', 'type', 'qtyChange', 'unitCost', 'createdAt'];
    const mOnly = [...mAll, 'refNo', 'note', 'actorEmail', 'actorName', 'balanceAfter', 'idempotencyKey'];
    const missing = mAll.filter((k) => !(k in mp));
    const extra = Object.keys(mp).filter((k) => !mOnly.includes(k));
    if (missing.length) notes.push(`mov${i}.missing=[${missing.join(',')}]`);
    if (extra.length) notes.push(`mov${i}.extra=[${extra.join(',')}]`);
    if (mp.ownerId !== storeId) notes.push(`mov${i}.ownerId-mismatch`);
    if (typeof mp.productId !== 'string' || !idRe.test(mp.productId)) notes.push(`mov${i}.pid-bad`);
    if (typeof mp.warehouseId !== 'string' || !idRe.test(mp.warehouseId)) notes.push(`mov${i}.wh-bad`);
    if (typeof mp.productName !== 'string' || mp.productName.length < 1 || mp.productName.length > 140) notes.push(`mov${i}.name-bad`);
    if (!['sale', 'purchase', 'adjustment_in', 'adjustment_out', 'refund', 'void_restock', 'opening', 'transfer_out', 'transfer_in'].includes(String(mp.type))) notes.push(`mov${i}.type-bad`);
    if (typeof mp.qtyChange !== 'number' || mp.qtyChange === 0 || !Number.isFinite(mp.qtyChange)) notes.push(`mov${i}.qty-bad=${String(mp.qtyChange)}`);
    if (typeof mp.unitCost !== 'number' || mp.unitCost < 0 || !Number.isFinite(mp.unitCost)) notes.push(`mov${i}.uc-bad=${String(mp.unitCost)}`);
    for (const [f, maxLen] of [['refNo', 80], ['note', 200], ['actorEmail', 120], ['actorName', 120], ['idempotencyKey', 128]] as const) {
      if (f in mp && (typeof mp[f] !== 'string' || (mp[f] as string).length > maxLen)) notes.push(`mov${i}.${f}-bad`);
    }
  }

  if (auditPayload) {
    const aAll = ['ownerId', 'action', 'entity', 'summary', 'createdAt'];
    const aOnly = [...aAll, 'entityRef', 'actorEmail'];
    const aMissing = aAll.filter((k) => !(k in auditPayload));
    const aExtra = Object.keys(auditPayload).filter((k) => !aOnly.includes(k));
    if (aMissing.length) notes.push(`audit.missing=[${aMissing.join(',')}]`);
    if (aExtra.length) notes.push(`audit.extra=[${aExtra.join(',')}]`);
    if (auditPayload.ownerId !== storeId) notes.push('audit.ownerId-mismatch');
    if (typeof auditPayload.action !== 'string' || auditPayload.action.length < 1 || auditPayload.action.length > 64) notes.push('audit.action-bad');
    if (typeof auditPayload.entity !== 'string' || auditPayload.entity.length < 1 || auditPayload.entity.length > 64) notes.push('audit.entity-bad');
    if ('entityRef' in auditPayload && (typeof auditPayload.entityRef !== 'string' || auditPayload.entityRef.length > 80)) notes.push('audit.entityRef-bad');
    if ('actorEmail' in auditPayload && (typeof auditPayload.actorEmail !== 'string' || auditPayload.actorEmail.length > 120)) notes.push('audit.actorEmail-bad');
    if (typeof auditPayload.summary !== 'string' || auditPayload.summary.length < 1 || auditPayload.summary.length > 300) {
      notes.push(`audit.summary-bad`);
    }
  }

  let licInfo = 'none';
  try {
    const licRef = doc(db, 'tenantLicenses', storeId);
    const licSnap = await withRefundTimeout(
      getDocFromServer(licRef).catch(() => getDoc(licRef)),
      5000,
      'License diagnostic',
    );
    if (!licSnap.exists()) {
      notes.push('license=missing');
    } else {
      const ld = licSnap.data() as Record<string, unknown>;
      const exp = typeof ld.expiresAtMs === 'number' ? ld.expiresAtMs : 0;
      const status = String(ld.status ?? 'missing');
      const ownerEmail = typeof ld.ownerEmail === 'string' ? ld.ownerEmail : '';
      licInfo = `st=${status},sy=${String(ld.syncEnabled)},d=${Math.round((exp - Date.now()) / 86400000)},own=${ownerEmail}`;
      if (ld.syncEnabled !== true) notes.push(`license.syncEnabled=${String(ld.syncEnabled)}`);
      if (status !== 'trial' && status !== 'active') notes.push(`license.status=${status}`);
      if (exp <= Date.now()) notes.push('license.expired');
      if (ownerEmail && email && ownerEmail.toLowerCase() !== email && user.uid !== storeId) {
        notes.push(`license.ownerEmail=${ownerEmail}!=${email}`);
      }
    }
  } catch (e) {
    notes.push(`license.read-err=${extractErrorCode(e)}`);
  }

  const probeHead = `p=${prodProbe},pv=${prodVerProbe},tx=${prodTxProbe}`;
  if (notes.length === 0) {
    const dbShort = String(firebaseConfig.firestoreDatabaseId || 'default').slice(-12);
    const saleSnap = existingSale
      ? `exSale[k=${Object.keys(existingSale).length}:(${Object.keys(existingSale).join(',')}),st=${String(existingSale.status)},ref=${String(existingSale.refundedAmount)},tot=${String(existingSale.total)},sub=${String(existingSale.subtotal)},disc=${String(existingSale.discountAmount)},tax=${String(existingSale.taxAmount)},wh=${String(existingSale.warehouseId)}]`
      : 'exSale[none]';
    const patchSnap = salePatch
      ? `patch[ref=${String(salePatch.refundedAmount)},st=${String(salePatch.status)}]`
      : 'patch[none]';
    notes.push(`${probeHead};all-client-checks-passed(db=${dbShort};ops=${txOps.length};lic[${licInfo}];${saleSnap};${patchSnap};movKeys=${movPayloads[0] ? Object.keys(movPayloads[0]).length : 0})`);
  } else {
    notes.unshift(probeHead);
  }
  return notes.join('; ');
}

export async function fetchSaleRefundsFromServer(storeId: string, saleId: string): Promise<Refund[]> {
  assertTenantScope(storeId);
  const q = query(subCol(storeId, 'refunds'), where('saleId', '==', saleId));
  const snap = await withRefundTimeout(getDocsFromServer(q), 8000, 'Loading prior refunds');
  return snap.docs
    .map((d) => ({ id: d.id, ...(d.data() as Omit<Refund, 'id'>) }))
    .filter((r) => r.ownerId === storeId && r.saleId === saleId);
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
  let lastExistingSale: Record<string, unknown> | null = null;
  let lastSalePatch: Record<string, unknown> | null = null;
  let lastRefundPayload: Record<string, unknown> | null = null;
  let lastLotPayloads: Record<string, unknown>[] = [];
  let lastMovPayloads: Record<string, unknown>[] = [];
  let lastAuditPayload: Record<string, unknown> | null = null;
  let lastProductSnapsMeta: Array<{ id: string; ownerId: unknown; stock: unknown; version: unknown; createdAtKind: string }> = [];

  const tsKind = (v: unknown): string => {
    if (v === null || v === undefined) return 'missing';
    if (typeof v === 'object' && typeof (v as { toMillis?: unknown }).toMillis === 'function') return 'timestamp';
    return typeof v;
  };

  const loadPriorRefundsFromServer = async (): Promise<Refund[]> => {
    failingPath = `stores/${storeId}/refunds [saleId: ${sale.id}]`;
    failingOp = OperationType.LIST;
    return fetchSaleRefundsFromServer(storeId, sale.id);
  };

  const runRefundAttempt = (opts: { includeExtendedMovementMeta: boolean; legacyVersionCompat: boolean }) =>
    retryWithBackoff(
      async () => {
        const { includeExtendedMovementMeta, legacyVersionCompat } = opts;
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
            lastExistingSale = null;
            lastSalePatch = null;
            lastRefundPayload = null;
            lastLotPayloads = [];
            lastMovPayloads = [];
            lastAuditPayload = null;
            lastProductSnapsMeta = [];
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
            lastExistingSale = liveSaleRaw as unknown as Record<string, unknown>;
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

            const salePatchPayload: Record<string, unknown> = {
              refundedAmount: plan.newRefundedAmount,
              ...(Object.keys(plan.nextRefundedQtyByProduct).length > 0
                ? { refundedQtyByProduct: plan.nextRefundedQtyByProduct }
                : {}),
              status: plan.newStatus,
              updatedAt: serverTimestamp(),
            };
            lastSalePatch = salePatchPayload;
            txOps.push(`sales/${sale.id}:update`);
            tx.update(saleRef, salePatchPayload);

            for (let i = 0; i < productEntries.length; i += 1) {
              const pSnap = productSnaps[i];
              if (!pSnap.exists()) continue;
              const pData = pSnap.data();
              lastProductSnapsMeta.push({
                id: productEntries[i][0],
                ownerId: pData.ownerId,
                stock: pData.stock,
                version: pData.version,
                createdAtKind: tsKind(pData.createdAt),
              });
              if (pData.ownerId !== storeId) continue;
              const addQty = productEntries[i][1];
              if (addQty <= 0) continue;
              const versionPatch =
                legacyVersionCompat || pData.version === undefined || pData.version === null
                  ? {}
                  : { version: nextDocVersion(pData.version) };
              txOps.push(`products/${productEntries[i][0]}:update`);
              tx.update(productRefs[i], {
                stock: Math.max(0, Number(pData.stock) || 0) + addQty,
                ...versionPatch,
                updatedAt: serverTimestamp(),
              });
            }

            const refundDocPayload: Record<string, unknown> = {
              ownerId: storeId,
              saleId: sale.id,
              invoiceNo: liveSale.invoiceNo,
              items: plan.items,
              refundAmount: plan.totalRefund,
              restock,
              reason: reason.trim().slice(0, 240) || 'Customer return',
              createdAt: serverTimestamp(),
            };
            lastRefundPayload = refundDocPayload;
            txOps.push(`refunds/${refundDocId}:create`);
            tx.set(refundRef, refundDocPayload);

            if (restock) {
              for (const ri of plan.items) {
                const prod = products.find((p) => p.id === ri.productId);
                const lineMeta = refundState.lineMap.get(ri.productId);
                const unitCost = Math.max(0, Number(lineMeta?.unitCogs ?? prod?.lastCost ?? 0) || 0);
                const lotDocId = toSafeDocId(`${idempotencyKey}_${ri.productId}`, 'lot');
                const movDocId = toSafeDocId(`${idempotencyKey}_${ri.productId}`, 'mov');

                const lotPayload: Record<string, unknown> = {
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
                };
                lastLotPayloads.push(lotPayload);
                txOps.push(`fifoLots/${lotDocId}:create`);
                tx.set(doc(subCol(storeId, 'fifoLots'), lotDocId), lotPayload);

                const movPayload: Record<string, unknown> = {
                  ownerId: storeId,
                  productId: ri.productId,
                  productName: (ri.name || prod?.name || ri.productId).slice(0, 140),
                  warehouseId: liveSale.warehouseId,
                  type: 'refund',
                  qtyChange: ri.qty,
                  unitCost,
                  refNo: liveSale.invoiceNo,
                  note: `Refund restock: ${reason.trim().slice(0, 120)}`,
                  ...(includeExtendedMovementMeta
                    ? makeMovementMeta({
                        idempotencyKey: `REF:${idempotencyKey}:${ri.productId}`.slice(0, 128),
                      })
                    : {}),
                  createdAt: serverTimestamp(),
                };
                lastMovPayloads.push(movPayload);
                txOps.push(`inventoryMovements/${movDocId}:create`);
                tx.set(doc(subCol(storeId, 'inventoryMovements'), movDocId), movPayload);
              }
            }

            const auditDocId = toSafeDocId(`${idempotencyKey}_audit`, 'aud');
            const auditPayload = makeAuditPayload(
              storeId,
              'REFUND',
              'sale',
              `Refunded ${plan.totalRefund} on ${liveSale.invoiceNo} (restock: ${restock ? 'yes' : 'no'}, status: ${plan.newStatus})`,
              liveSale.invoiceNo,
            );
            lastAuditPayload = auditPayload;
            txOps.push(`auditLogs/${auditDocId}:create`);
            tx.set(doc(subCol(storeId, 'auditLogs'), auditDocId), auditPayload);

            const restockCogs = restock
              ? plan.items.reduce((sum, ri) => {
                  const prod = products.find((p) => p.id === ri.productId);
                  const lineMeta = refundState.lineMap.get(ri.productId);
                  const unitCost = Math.max(0, Number(lineMeta?.unitCogs ?? prod?.lastCost ?? 0) || 0);
                  return sum + Math.round(unitCost * ri.qty);
                }, 0)
              : 0;
            const refundMethod: PaymentMethod =
              liveSale.paymentMethod === 'split' ? 'cash' : liveSale.paymentMethod;
            const refJe = buildRefundJournalEntry({
              storeId,
              refundId: refundDocId,
              saleId: sale.id,
              invoiceNo: liveSale.invoiceNo,
              refundDate: todayIsoDate(),
              refundAmount: plan.totalRefund,
              taxPortion: plan.taxPortion,
              refundMethod,
              restockCogs,
              reason: reason.trim() || 'Customer return',
              idempotencyKey,
              actorEmail: auth.currentUser?.email || undefined,
            });
            if (refJe) {
              const jeDocId = toSafeDocId(`je_ref_${idempotencyKey}`, 'je');
              txOps.push(`journalEntries/${jeDocId}:create`);
              tx.set(doc(subCol(storeId, 'journalEntries'), jeDocId), {
                ...refJe,
                createdAt: serverTimestamp(),
              });
            }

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

  try {
    await withRefundTimeout(syncManager.awaitNetworkReady(), 6000, 'Network sync check');
    if (auth.currentUser) {
      try {
        await auth.currentUser.getIdToken(false);
      } catch {
        // Firestore Rules remain authoritative if token refresh fails offline.
      }
    }

    let runResult: Awaited<ReturnType<typeof runRefundAttempt>>;
    try {
      runResult = await runRefundAttempt({
        includeExtendedMovementMeta: true,
        legacyVersionCompat: false,
      });
    } catch (firstErr) {
      if (extractErrorCode(firstErr) === 'permission-denied') {
        if (auth.currentUser) {
          await auth.currentUser.getIdToken(true).catch(() => {});
        }
        try {
          runResult = await runRefundAttempt({
            includeExtendedMovementMeta: true,
            legacyVersionCompat: false,
          });
        } catch (secondErr) {
          if (extractErrorCode(secondErr) === 'permission-denied') {
            runResult = await runRefundAttempt({
              includeExtendedMovementMeta: false,
              legacyVersionCompat: true,
            });
            console.warn(
              'Refund succeeded with legacy-compatible movement/version fields; the deployed Firestore ruleset appears older than local firestore.rules.',
            );
          } else {
            throw secondErr;
          }
        }
      } else {
        throw firstErr;
      }
    }

    return runResult.value;
  } catch (error) {
    // Re-throw business/validation errors cleanly so UI displays exact double-refund warnings
    const code = extractErrorCode(error);
    if (code === 'permission-denied' || code === 'unauthenticated') {
      const diag =
        code === 'permission-denied'
          ? await diagnoseRefundPermission({
              storeId,
              saleId: sale.id,
              txOps,
              existingSale: lastExistingSale,
              salePatch: lastSalePatch,
              refundPayload: lastRefundPayload,
              lotPayloads: lastLotPayloads,
              movPayloads: lastMovPayloads,
              auditPayload: lastAuditPayload,
              productSnapsMeta: lastProductSnapsMeta,
            }).catch(() => '')
          : '';
      const base = txOps.length > 0 ? `${failingPath} [tx: ${txOps.join(', ')}]` : failingPath;
      const detail = diag ? `${base} | diag: ${diag}` : base;
      handleFirestoreError(error, failingOp, detail);
    }
    throw error;
  }
}
