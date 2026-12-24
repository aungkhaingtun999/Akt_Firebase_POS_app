import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocFromCache,
  runTransaction,
  serverTimestamp,
  setDoc,
  updateDoc,
  writeBatch,
} from 'firebase/firestore';
import {
  OperationType,
  auth,
  commitOfflineSafe,
  db,
  handleFirestoreError,
} from '../lib/firebase';
import { syncManager } from '../lib/syncManager';
import { offlineQueue } from '../lib/offlineQueue';
import {
  assertTenantScope,
  checkoutRateLimiter,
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
} from '../lib/resilience';
import { isPlatformAdminEmail } from '../lib/saas';
import { generateDocCode, todayIsoDate } from '../lib/format';
import { normalizeDateInput, sortLotsByMethod } from '../lib/expiry';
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
  return doc(db, 'stores', storeId);
}

function subCol(storeId: string, name: string) {
  return collection(db, 'stores', storeId, name);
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
        await syncManager.awaitNetworkReady();
        if (auth.currentUser) {
          try {
            await auth.currentUser.getIdToken(false);
          } catch {
            // proceed with cached token
          }
        }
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

function buildSaleArtifactsFromLotMap(params: {
  cart: CheckoutCartLine[];
  lotTracker: Map<string, { lot: FifoLot; remaining: number }>;
  stockMethod: StockMethod;
}) {
  let subtotal = 0;
  let totalCogs = 0;
  const saleItems: SaleItem[] = [];
  const changedLots = new Set<string>();

  for (const line of params.cart) {
    const qty = Math.max(1, Math.floor(line.qty));
    const lineGross = Math.max(0, line.unitPrice * qty - Math.max(0, line.discount));
    subtotal += lineGross;

    const candidateLots = Array.from(params.lotTracker.values())
      .filter((entry) => entry.lot.productId === line.product.id && entry.remaining > 0)
      .map((entry) => entry.lot);
    const orderedLots = sortLotsByMethod(candidateLots, params.stockMethod);

    let need = qty;
    let lineCogs = 0;
    for (const ordered of orderedLots) {
      if (need <= 0) break;
      const entry = params.lotTracker.get(ordered.id);
      if (!entry || entry.remaining <= 0) continue;
      const take = Math.min(entry.remaining, need);
      lineCogs += take * entry.lot.unitCost;
      entry.remaining -= take;
      need -= take;
      changedLots.add(entry.lot.id);
    }
    if (need > 0) {
      lineCogs += need * line.product.lastCost;
    }

    const unitCogs = qty > 0 ? Math.round((lineCogs / qty) * 100) / 100 : 0;
    totalCogs += lineCogs;

    saleItems.push({
      productId: line.product.id,
      sku: line.product.sku,
      name: line.product.name,
      qty,
      unitPrice: line.unitPrice,
      discount: Math.max(0, line.discount),
      lineTotal: lineGross,
      unitCogs,
      lineCogs: Math.round(lineCogs),
    });
  }

  return { subtotal, totalCogs, saleItems, changedLots };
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
  const invoiceNo = generateDocCode('INV');

  // Pre-validate payment math upfront before running transaction
  const previewTracker = new Map<string, { lot: FifoLot; remaining: number }>();
  for (const lot of fifoLots) {
    if (lot.qtyRemaining > 0) {
      previewTracker.set(lot.id, { lot, remaining: lot.qtyRemaining });
    }
  }
  const previewAlloc = buildSaleArtifactsFromLotMap({ cart, lotTracker: previewTracker, stockMethod });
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
    const safeNum = (v: unknown, fallback = 0): number => {
      const n = Number(v);
      return Number.isFinite(n) ? n : fallback;
    };
    const roundedSubtotal = Math.max(0, Math.round(safeNum(subtotal)));
    const roundedDiscount = Math.max(0, Math.min(roundedSubtotal, Math.round(safeNum(totals.safeOrderDiscount))));
    const safeTax = Math.max(0, Math.round(safeNum(totals.taxAmount)));
    const safeTotal = Math.max(0, Math.round(safeNum(totals.total)));
    const safeCogs = Math.max(0, Math.round(safeNum(totals.roundedCogs)));
    const safeGrossProfit = Math.round(safeNum(totals.grossProfit));
    const safeCashVal = Math.max(0, Math.round(safeNum(totals.safeCash)));
    const safeChangeVal = Math.max(0, Math.round(safeNum(totals.changeGiven)));
    const cleanItems: SaleItem[] = items.map((it) => ({
      ...it,
      sku: String(it.sku || 'SKU').slice(0, 64),
      name: String(it.name || 'Item').slice(0, 140),
      qty: Math.max(1, Math.floor(safeNum(it.qty, 1))),
      unitPrice: Math.max(0, safeNum(it.unitPrice)),
      discount: Math.max(0, safeNum(it.discount)),
      lineTotal: Math.max(0, safeNum(it.lineTotal)),
      unitCogs: Math.max(0, safeNum(it.unitCogs)),
      lineCogs: Math.max(0, Math.round(safeNum(it.lineCogs))),
    }));
    const payload: Record<string, unknown> = {
      ownerId: storeId,
      invoiceNo,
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
      cashReceived: safeCashVal,
      changeGiven: safeChangeVal,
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

  const enqueueGracefulOfflineSale = async (): Promise<Sale> => {
    const fallbackPayload = buildOptimisticSalePayload(
      previewAlloc.saleItems,
      previewAlloc.subtotal,
      previewTotals,
    );
    offlineQueue.enqueue({
      idempotencyKey: effectiveKey,
      storeId,
      kind: 'pos_sale',
      label: `Sale ${invoiceNo} (${previewTotals.total})`,
      payload: {
        ...params,
        idempotencyKey: effectiveKey,
      } as unknown as Record<string, unknown>,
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
    return enqueueGracefulOfflineSale();
  }

  // Unique product IDs and capped candidate FIFO lots belonging to cart items
  const uniqueProductIds = Array.from(new Set(cart.map((l) => l.product.id)));
  const cartProductSet = new Set(uniqueProductIds);
  const candidateLotIds = Array.from(
    new Set(
      fifoLots
        .filter((l) => cartProductSet.has(l.productId) && l.qtyRemaining > 0)
        .slice(0, 10)
        .map((l) => l.id),
    ),
  );

  let failingPath = `stores/${storeId}/sales/${saleRef.id}`;
  let failingOp: OperationType = OperationType.WRITE;
  let txOps: string[] = [];

  // Wait for Go Live -> enableNetwork() transition and ensure a valid Firebase Auth token before transacting
  await syncManager.awaitNetworkReady();
  if (auth.currentUser) {
    try {
      await auth.currentUser.getIdToken(false);
    } catch {
      // proceed with existing token
    }
  }

  try {
    const { value: committedSale, attempts } = await retryWithBackoff(
      () =>
        runTransaction(db, async (tx) => {
          txOps = [];
          // 1. Idempotency guard: if this saleDocId already exists, return it without re-deducting stock
          failingPath = `stores/${storeId}/sales/${saleRef.id}`;
          failingOp = OperationType.GET;
          const existingSaleSnap = await tx.get(saleRef);
          if (existingSaleSnap.exists()) {
            runtimeMonitor.recordIdempotencyHit();
            return {
              id: existingSaleSnap.id,
              ...(existingSaleSnap.data() as Omit<Sale, 'id'>),
            };
          }

          // 2. Read all products, candidate lots, and customer BEFORE any writes (native Firestore optimistic locking)
          const productSnaps = new Map<string, { stock: number; exists: boolean }>();
          for (const pid of uniqueProductIds) {
            failingPath = `stores/${storeId}/products/${pid}`;
            failingOp = OperationType.GET;
            const pSnap = await tx.get(doc(subCol(storeId, 'products'), pid));
            if (pSnap.exists()) {
              const pData = pSnap.data();
              productSnaps.set(pid, {
                stock: Math.max(0, Number(pData.stock) || 0),
                exists: true,
              });
            } else {
              productSnaps.set(pid, { stock: 0, exists: false });
            }
          }

          const liveLotTracker = new Map<string, { lot: FifoLot; remaining: number }>();
          for (const lotId of candidateLotIds) {
            failingPath = `stores/${storeId}/fifoLots/${lotId}`;
            failingOp = OperationType.GET;
            const lSnap = await tx.get(doc(subCol(storeId, 'fifoLots'), lotId));
            if (lSnap.exists()) {
              const lData = lSnap.data() as FifoLot;
              const rem = Math.max(0, Number(lData.qtyRemaining) || 0);
              if (rem > 0) {
                liveLotTracker.set(lotId, {
                  lot: { ...lData, id: lotId, qtyRemaining: rem },
                  remaining: rem,
                });
              }
            }
          }

          let liveCustomer: { balance: number; totalSpent: number; points: number } | null = null;
          if (customer) {
            failingPath = `stores/${storeId}/customers/${customer.id}`;
            failingOp = OperationType.GET;
            const cSnap = await tx.get(doc(subCol(storeId, 'customers'), customer.id));
            if (cSnap.exists()) {
              const cData = cSnap.data();
              liveCustomer = {
                balance: Number(cData.balance) || 0,
                totalSpent: Number(cData.totalSpent) || 0,
                points: Number(cData.points) || 0,
              };
            }
          }

          // 3. Recompute FIFO/FEFO COGS and totals from live transactional state
          const alloc = buildSaleArtifactsFromLotMap({ cart, lotTracker: liveLotTracker, stockMethod });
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

          const salePayload = buildOptimisticSalePayload(alloc.saleItems, alloc.subtotal, totals);

          // 4. Aggregate qty deduction per product (handles duplicate SKU lines safely)
          const qtyByProduct = new Map<string, { qty: number; name: string; unitCogs: number }>();
          for (const item of alloc.saleItems) {
            const prev = qtyByProduct.get(item.productId);
            if (prev) {
              prev.qty += item.qty;
              prev.unitCogs = item.unitCogs;
            } else {
              qtyByProduct.set(item.productId, { qty: item.qty, name: item.name, unitCogs: item.unitCogs });
            }
          }

          // 5. Commit all writes atomically inside transaction
          failingOp = OperationType.WRITE;
          txOps.push(`sales/${saleRef.id}:create`);
          tx.set(saleRef, salePayload);

          for (const [pid, info] of qtyByProduct.entries()) {
            const liveProd = productSnaps.get(pid);
            if (liveProd?.exists) {
              txOps.push(`products/${pid}:update`);
              tx.update(doc(subCol(storeId, 'products'), pid), {
                stock: Math.max(0, liveProd.stock - info.qty),
                updatedAt: serverTimestamp(),
              });
            }
            txOps.push('inventoryMovements:create');
            tx.set(doc(subCol(storeId, 'inventoryMovements')), {
              ownerId: storeId,
              productId: pid,
              productName: info.name.slice(0, 140),
              warehouseId: warehouse.id,
              type: 'sale',
              qtyChange: -info.qty,
              unitCost: info.unitCogs,
              refNo: invoiceNo,
              note: `POS sale (${pricingTier} · ${stockMethod})`,
              createdAt: serverTimestamp(),
            });
          }

          for (const lotId of alloc.changedLots) {
            const entry = liveLotTracker.get(lotId);
            if (entry) {
              txOps.push(`fifoLots/${lotId}:update`);
              tx.update(doc(subCol(storeId, 'fifoLots'), lotId), {
                qtyRemaining: Math.max(0, entry.remaining),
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
              updatedAt: serverTimestamp(),
            });
          }

          const paymentSummary = totals.normalizedSplit
            ? `SPLIT (${totals.normalizedSplit.map((p) => `${p.method.toUpperCase()} ${p.amount}`).join(' + ')})`
            : paymentMethod.toUpperCase();

          txOps.push('auditLogs:create');
          tx.set(
            doc(subCol(storeId, 'auditLogs')),
            makeAuditPayload(
              storeId,
              'SALE',
              'sale',
              `Completed ${invoiceNo} [${pricingTier.toUpperCase()}${manualModeOverride ? ' · MANUAL OVERRIDE' : ''}] · ${totals.total} via ${paymentSummary} (COGS: ${totals.roundedCogs})`,
              invoiceNo,
            ),
          );

          if (manualModeOverride) {
            txOps.push('auditLogs:override');
            tx.set(
              doc(subCol(storeId, 'auditLogs')),
              makeAuditPayload(
                storeId,
                'POS_MODE_OVERRIDE',
                'sale',
                `[WARNING] ${invoiceNo} completed with manual ${pricingTier.toUpperCase()} override (${customer ? customer.name : 'Walk-in'})${modeOverrideReason ? ` · ${modeOverrideReason.slice(0, 100)}` : ''}`,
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
        }),
      { maxAttempts: 4, baseDelayMs: 140, maxDelayMs: 2500, label: 'completeSale' },
    );

    firestoreCircuitBreaker.recordSuccess();
    runtimeMonitor.recordOp({
      op: 'sale_checkout',
      durationMs: Date.now() - startMs,
      ok: true,
      retries: attempts - 1,
    });
    return committedSale;
  } catch (error) {
    const errCode = extractErrorCode(error);
    // Recover from intermittent Go Live token-sync or Firestore 13.5.1 runTransaction permission-denied glitches
    if (errCode === 'permission-denied' && syncManager.isEffectivelyOnline()) {
      try {
        await syncManager.awaitNetworkReady();
        if (auth.currentUser) {
          await auth.currentUser.getIdToken(true);
        }
        // Idempotency check before fallback batch commit
        const existingSnap = await getDoc(saleRef);
        if (existingSnap.exists()) {
          runtimeMonitor.recordIdempotencyHit();
          return {
            id: existingSnap.id,
            ...(existingSnap.data() as Omit<Sale, 'id'>),
          };
        }

        const freshProds = new Map<string, { stock: number; exists: boolean }>();
        await Promise.all(
          uniqueProductIds.map(async (pid) => {
            const pSnap = await getDoc(doc(subCol(storeId, 'products'), pid));
            if (pSnap.exists()) {
              freshProds.set(pid, { stock: Math.max(0, Number(pSnap.data().stock) || 0), exists: true });
            } else {
              freshProds.set(pid, { stock: 0, exists: false });
            }
          }),
        );

        const freshLots = new Map<string, { lot: FifoLot; remaining: number }>();
        await Promise.all(
          candidateLotIds.map(async (lotId) => {
            const lSnap = await getDoc(doc(subCol(storeId, 'fifoLots'), lotId));
            if (lSnap.exists()) {
              const lData = lSnap.data() as FifoLot;
              const rem = Math.max(0, Number(lData.qtyRemaining) || 0);
              if (rem > 0) {
                freshLots.set(lotId, { lot: { ...lData, id: lotId, qtyRemaining: rem }, remaining: rem });
              }
            }
          }),
        );

        let freshCust: { balance: number; totalSpent: number; points: number } | null = null;
        if (customer) {
          const cSnap = await getDoc(doc(subCol(storeId, 'customers'), customer.id));
          if (cSnap.exists()) {
            const cData = cSnap.data();
            freshCust = {
              balance: Number(cData.balance) || 0,
              totalSpent: Number(cData.totalSpent) || 0,
              points: Number(cData.points) || 0,
            };
          }
        }

        const alloc = buildSaleArtifactsFromLotMap({ cart, lotTracker: freshLots, stockMethod });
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
        const salePayload = buildOptimisticSalePayload(alloc.saleItems, alloc.subtotal, totals);

        const qtyByProduct = new Map<string, { qty: number; name: string; unitCogs: number }>();
        for (const item of alloc.saleItems) {
          const prev = qtyByProduct.get(item.productId);
          if (prev) {
            prev.qty += item.qty;
            prev.unitCogs = item.unitCogs;
          } else {
            qtyByProduct.set(item.productId, { qty: item.qty, name: item.name, unitCogs: item.unitCogs });
          }
        }

        const batch = writeBatch(db);
        batch.set(saleRef, salePayload);
        for (const [pid, info] of qtyByProduct.entries()) {
          const liveProd = freshProds.get(pid);
          if (liveProd?.exists) {
            batch.update(doc(subCol(storeId, 'products'), pid), {
              stock: Math.max(0, liveProd.stock - info.qty),
              updatedAt: serverTimestamp(),
            });
          }
          batch.set(doc(subCol(storeId, 'inventoryMovements')), {
            ownerId: storeId,
            productId: pid,
            productName: info.name.slice(0, 140),
            warehouseId: warehouse.id,
            type: 'sale',
            qtyChange: -info.qty,
            unitCost: Math.max(0, Number.isFinite(info.unitCogs) ? info.unitCogs : 0),
            refNo: invoiceNo,
            note: `POS sale (${pricingTier} · ${stockMethod})`,
            createdAt: serverTimestamp(),
          });
        }
        for (const lotId of alloc.changedLots) {
          const entry = freshLots.get(lotId);
          if (entry) {
            batch.update(doc(subCol(storeId, 'fifoLots'), lotId), {
              qtyRemaining: Math.max(0, entry.remaining),
              updatedAt: serverTimestamp(),
            });
          }
        }
        if (customer && freshCust) {
          const earnedPoints = Math.floor(totals.total / 1000);
          batch.update(doc(subCol(storeId, 'customers'), customer.id), {
            balance: freshCust.balance + totals.addedBalance,
            totalSpent: freshCust.totalSpent + totals.total,
            points: freshCust.points + earnedPoints,
            updatedAt: serverTimestamp(),
          });
        }
        const paymentSummary = totals.normalizedSplit
          ? `SPLIT (${totals.normalizedSplit.map((p) => `${p.method.toUpperCase()} ${p.amount}`).join(' + ')})`
          : paymentMethod.toUpperCase();
        batch.set(
          doc(subCol(storeId, 'auditLogs')),
          makeAuditPayload(
            storeId,
            'SALE',
            'sale',
            `Completed ${invoiceNo} [${pricingTier.toUpperCase()}${manualModeOverride ? ' · MANUAL OVERRIDE' : ''}] · ${totals.total} via ${paymentSummary} (COGS: ${totals.roundedCogs})`,
            invoiceNo,
          ),
        );
        if (manualModeOverride) {
          batch.set(
            doc(subCol(storeId, 'auditLogs')),
            makeAuditPayload(
              storeId,
              'POS_MODE_OVERRIDE',
              'sale',
              `[WARNING] ${invoiceNo} completed with manual ${pricingTier.toUpperCase()} override (${customer ? customer.name : 'Walk-in'})${modeOverrideReason ? ` · ${modeOverrideReason.slice(0, 100)}` : ''}`,
              invoiceNo,
            ),
          );
        }

        await batch.commit();
        firestoreCircuitBreaker.recordSuccess();
        runtimeMonitor.recordOp({
          op: 'sale_checkout_batch_recovered',
          durationMs: Date.now() - startMs,
          ok: true,
          retries: 1,
        });
        return {
          id: saleRef.id,
          ...(salePayload as unknown as Omit<Sale, 'id'>),
          createdAt: { seconds: Math.floor(Date.now() / 1000), nanoseconds: 0 },
        };
      } catch (fallbackErr) {
        error = fallbackErr;
      }
    }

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
      return enqueueGracefulOfflineSale();
    }
    handleFirestoreError(error, failingOp, failingPath);
  }
}

// Register durable offline replay handler for queued POS sales (idempotent via saleDocId)
offlineQueue.registerHandler('pos_sale', async (op) => {
  const payload = op.payload as unknown as CompleteSaleParams;
  await completeSale({ ...payload, idempotencyKey: op.idempotencyKey });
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
  try {
    await commitOfflineSafe(
      setDoc(
        doc(subCol(storeId, 'auditLogs')),
        makeAuditPayload(
          storeId,
          'POS_MODE_SWITCH',
          'pos',
          `Switched cart (${itemCount} item${itemCount === 1 ? '' : 's'}, ${customerName}) from ${fromMode.toUpperCase()} (${oldTotal.toLocaleString()}) → ${toMode.toUpperCase()} (${newTotal.toLocaleString()})${actorName ? ` by ${actorName}` : ''}${actorEmail ? ` (${actorEmail})` : ''}${reason?.trim() ? ` · Reason: ${reason.trim().slice(0, 80)}` : ''}`,
          `${fromMode}_to_${toMode}`,
        ),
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
  const poNumber = generateDocCode('PO');
  const grnNumber = generateDocCode('GRN');
  const poRef = doc(subCol(storeId, 'purchases'));
  const batch = writeBatch(db);
  const nowMs = Date.now();
  const purchaseDate = todayIsoDate();

  let total = 0;
  const poItems: PurchaseItem[] = [];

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

    // Update product stock & last cost
    batch.update(doc(subCol(storeId, 'products'), line.product.id), {
      stock: line.product.stock + qty,
      lastCost: unitCost,
      updatedAt: serverTimestamp(),
    });

    // Create new FIFO/FEFO cost lot
    const lotPayload: Record<string, unknown> = {
      ownerId: storeId,
      productId: line.product.id,
      warehouseId: warehouse.id,
      sourceType: 'purchase',
      sourceRef: poNumber,
      unitCost,
      qtyInitial: qty,
      qtyRemaining: qty,
      receivedAtMs: nowMs,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };
    if (line.batchNo?.trim()) lotPayload.batchNo = line.batchNo.trim().slice(0, 64);
    if (cleanMfg) lotPayload.mfgDate = cleanMfg;
    if (cleanExp) lotPayload.expiryDate = cleanExp;
    batch.set(doc(subCol(storeId, 'fifoLots')), lotPayload);

    batch.set(doc(subCol(storeId, 'inventoryMovements')), {
      ownerId: storeId,
      productId: line.product.id,
      productName: line.product.name.slice(0, 140),
      warehouseId: warehouse.id,
      type: 'purchase',
      qtyChange: qty,
      unitCost,
      refNo: poNumber,
      note: cleanExp ? `Received from ${supplier.name} (Exp: ${cleanExp})` : `Received from ${supplier.name}`,
      createdAt: serverTimestamp(),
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

  batch.set(poRef, poPayload);

  const unpaid = Math.max(0, total - safePaid);
  batch.update(doc(subCol(storeId, 'suppliers'), supplier.id), {
    balance: supplier.balance + unpaid,
    totalPurchased: supplier.totalPurchased + total,
    updatedAt: serverTimestamp(),
  });

  // Record initial payment in AP ledger & auto-create Drawer Pay Out if paid from POS cash drawer
  if (safePaid > 0) {
    const paymentNo = generateDocCode('SUPPAY');
    const payRef = doc(subCol(storeId, 'supplierPayments'));
    const cashFromDrawer = paidMethod === 'cash' && resolvedSource === 'DRAWER' ? safePaid : 0;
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
    batch.set(payRef, payDoc);

    if (cashFromDrawer > 0 && activeShift) {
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
      batch.update(doc(subCol(storeId, 'shifts'), activeShift.id), {
        payOutSupplierCash: nextPayOut,
        expectedCash: nextExpected,
        updatedAt: serverTimestamp(),
      });
      batch.set(doc(subCol(storeId, 'cashDrawerTransactions')), {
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

  batch.set(
    doc(subCol(storeId, 'auditLogs')),
    makeAuditPayload(
      storeId,
      'PURCHASE',
      'purchase',
      `Received ${poNumber} (${grnNumber}) from ${supplier.name} · Total ${total}, Paid ${safePaid}${unpaid > 0 ? ` (AP +${unpaid})` : ''}`,
      poNumber,
    ),
  );

  try {
    await commitOfflineSafe(batch.commit(), `Purchase ${poNumber}`);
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
  const batch = writeBatch(db);
  const newStock =
    direction === 'in' ? product.stock + amount : Math.max(0, product.stock - amount);

  batch.update(doc(subCol(storeId, 'products'), product.id), {
    stock: newStock,
    updatedAt: serverTimestamp(),
  });

  if (direction === 'in') {
    const cleanExp = normalizeDateInput(expiryDate);
    const cleanMfg = normalizeDateInput(mfgDate);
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
    batch.set(doc(subCol(storeId, 'fifoLots')), lotPayload);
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

  try {
    await commitOfflineSafe(batch.commit(), `Stock adjust: ${product.name}`);
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `stores/${storeId}/products/${product.id}`);
  }
}

// Refund Processing
export async function processRefund(params: {
  storeId: string;
  sale: Sale;
  products: Product[];
  refundItems: RefundItem[];
  restock: boolean;
  reason: string;
}) {
  const { storeId, sale, products, refundItems, restock, reason } = params;
  const totalRefund = Math.round(refundItems.reduce((acc, i) => acc + i.amount, 0));
  if (totalRefund <= 0) return;

  const newRefunded = Math.min(sale.total, sale.refundedAmount + totalRefund);
  const newStatus = newRefunded >= sale.total ? 'refunded' : 'partial_refund';

  const batch = writeBatch(db);
  batch.set(doc(subCol(storeId, 'refunds')), {
    ownerId: storeId,
    saleId: sale.id,
    invoiceNo: sale.invoiceNo,
    items: refundItems,
    refundAmount: totalRefund,
    restock,
    reason: reason.trim().slice(0, 240) || 'Customer return',
    createdAt: serverTimestamp(),
  });

  batch.update(doc(subCol(storeId, 'sales'), sale.id), {
    refundedAmount: newRefunded,
    status: newStatus,
    updatedAt: serverTimestamp(),
  });

  if (restock) {
    for (const ri of refundItems) {
      const prod = products.find((p) => p.id === ri.productId);
      const origLine = sale.items.find((l) => l.productId === ri.productId);
      const unitCost = origLine?.unitCogs ?? prod?.lastCost ?? 0;
      if (prod) {
        batch.update(doc(subCol(storeId, 'products'), prod.id), {
          stock: prod.stock + ri.qty,
          updatedAt: serverTimestamp(),
        });
      }
      batch.set(doc(subCol(storeId, 'fifoLots')), {
        ownerId: storeId,
        productId: ri.productId,
        warehouseId: sale.warehouseId,
        sourceType: 'refund',
        sourceRef: sale.invoiceNo,
        unitCost,
        qtyInitial: ri.qty,
        qtyRemaining: ri.qty,
        receivedAtMs: Date.now(),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      batch.set(doc(subCol(storeId, 'inventoryMovements')), {
        ownerId: storeId,
        productId: ri.productId,
        productName: ri.name.slice(0, 140),
        warehouseId: sale.warehouseId,
        type: 'refund',
        qtyChange: ri.qty,
        unitCost,
        refNo: sale.invoiceNo,
        note: `Refund restock: ${reason.trim().slice(0, 120)}`,
        createdAt: serverTimestamp(),
      });
    }
  }

  batch.set(
    doc(subCol(storeId, 'auditLogs')),
    makeAuditPayload(
      storeId,
      'REFUND',
      'sale',
      `Refunded ${totalRefund} on ${sale.invoiceNo} (restock: ${restock ? 'yes' : 'no'})`,
      sale.invoiceNo,
    ),
  );

  try {
    await commitOfflineSafe(batch.commit(), `Refund ${sale.invoiceNo}`);
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `stores/${storeId}/sales/${sale.id}`);
  }
}
