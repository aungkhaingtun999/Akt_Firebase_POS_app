import { useMemo, useState } from 'react';
import * as XLSX from 'xlsx';
import {
  AlertCircle,
  CheckCircle2,
  DatabaseBackup,
  Download,
  FileSpreadsheet,
  Upload,
} from 'lucide-react';
import { ShieldCheck } from 'lucide-react';
import { ApprovalPinModal } from '../components/ApprovalPinModal';
import { useCriticalAction } from '../components/CriticalActionModal';
import {
  MAX_APPROVAL_PAYLOAD_LEN,
  buildApprovalDiffRows,
  evaluateBatchImportApproval,
  resolveApprovalPolicy,
  type BatchImportPayloadSnapshot,
  type DiffRow,
} from '../lib/approvalPolicy';
import { getExpiryStatus, normalizeDateInput } from '../lib/expiry';
import { exportToCsv, todayIsoDate } from '../lib/format';
import { useReadOnly } from '../lib/readOnly';
import { recordInlinePinApproval } from '../services/approvalService';
import {
  exportLocalMediaBundle,
  importLocalMediaBundle,
  type LocalMediaBackupBundle,
} from '../lib/localMediaStore';
import {
  STORE_BACKUP_COLLECTIONS,
  STORE_COLLECTION_LABELS,
  buildTenantBackupFilename,
  downloadJsonBackup,
  exportSingleTenantBackup,
  restoreFullTenantBackup,
  sanitizeBackupFilename,
  type BackupProgress,
  type StoreBackupCollectionName,
} from '../services/backupService';
import {
  batchImportCustomers,
  batchImportProducts,
  batchImportSuppliers,
  type ProductImportRow,
} from '../services/erpAdvancedService';
import type {
  ApprovalActor,
  ApprovalRequest,
  AuditLog,
  Category,
  Customer,
  Expense,
  FifoLot,
  InventoryMovement,
  PricingRule,
  Product,
  Purchase,
  Refund,
  Sale,
  Shift,
  StoreMember,
  StoreSettings,
  Supplier,
  TenantLicense,
  Warehouse,
} from '../types/erp';

interface ImportExportViewProps {
  store: StoreSettings;
  categories: Category[];
  warehouses: Warehouse[];
  products: Product[];
  fifoLots: FifoLot[];
  customers: Customer[];
  suppliers: Supplier[];
  sales: Sale[];
  purchases: Purchase[];
  refunds: Refund[];
  movements: InventoryMovement[];
  auditLogs: AuditLog[];
  pricingRules: PricingRule[];
  expenses: Expense[];
  shifts: Shift[];
  members?: StoreMember[];
  license?: TenantLicense | null;
  maker?: ApprovalActor;
  ownerEmail?: string | null;
  onOpenApprovals?: () => void;
}

type ImportTarget = 'products' | 'customers' | 'suppliers';
type BackupKey = StoreBackupCollectionName;

interface LoadedTenantBackup {
  schemaVersion?: number;
  exportedAt: string;
  storeName: string;
  storeId?: string;
  source?: string;
  storeProfile?: Record<string, unknown> | null;
  localMedia?: LocalMediaBackupBundle | null;
  storeInvites?: Record<string, unknown>[];
  payments?: Record<string, unknown>[];
  data: Partial<Record<StoreBackupCollectionName, Record<string, unknown>[]>>;
}

const RESTORABLE_KEYS: { key: BackupKey; label: string }[] = STORE_BACKUP_COLLECTIONS.map(
  (key) => ({ key, label: STORE_COLLECTION_LABELS[key] }),
);

type ProductMapField =
  | 'sku'
  | 'barcode'
  | 'name'
  | 'nameMm'
  | 'brand'
  | 'categoryName'
  | 'unit'
  | 'cost'
  | 'retailPrice'
  | 'wholesalePrice'
  | 'stock'
  | 'minStock'
  | 'batchNo'
  | 'mfgDate'
  | 'expiryDate'
  | 'location'
  | 'supplierName'
  | 'description';

const PRODUCT_FIELDS: { key: ProductMapField; label: string; required?: boolean; aliases: string[] }[] = [
  { key: 'sku', label: 'SKU / Code', required: true, aliases: ['sku', 'code', 'productcode', 'itemcode', 'ကုဒ်'] },
  { key: 'name', label: 'Product Name', required: true, aliases: ['name', 'productname', 'title', 'itemname', 'ပစ္စည်းအမည်'] },
  { key: 'nameMm', label: 'Myanmar Name', aliases: ['namemm', 'myanmarname', 'mmname', 'မြန်မာအမည်'] },
  { key: 'brand', label: 'Brand', aliases: ['brand', 'manufacturer', 'make', 'အမှတ်တံဆိပ်', 'ဘရန်း'] },
  { key: 'barcode', label: 'Barcode', aliases: ['barcode', 'ean', 'upc', 'ဘားကုဒ်'] },
  { key: 'categoryName', label: 'Category', aliases: ['category', 'categoryname', 'group', 'အမျိုးအစား'] },
  { key: 'unit', label: 'Unit', aliases: ['unit', 'uom', 'ယူနစ်'] },
  { key: 'cost', label: 'Cost Price', aliases: ['cost', 'lastcost', 'unitcost', 'buyprice', 'အရင်းဈေး'] },
  { key: 'retailPrice', label: 'Retail Price', required: true, aliases: ['retailprice', 'price', 'retail', 'sellprice', 'လက်လီဈေး'] },
  { key: 'wholesalePrice', label: 'Wholesale Price', aliases: ['wholesaleprice', 'wholesale', 'လက်ကားဈေး'] },
  { key: 'stock', label: 'Opening Stock', aliases: ['stock', 'qty', 'quantity', 'openingstock', 'လက်ကျန်'] },
  { key: 'minStock', label: 'Min Stock Alert', aliases: ['minstock', 'reorderlevel', 'alertqty', 'အနည်းဆုံးလက်ကျန်'] },
  { key: 'batchNo', label: 'Batch / Lot No', aliases: ['batchno', 'batch', 'lot', 'lotno', 'lotnumber', 'အသုတ်နံပါတ်'] },
  { key: 'mfgDate', label: 'Manufacture Date', aliases: ['mfgdate', 'mfg', 'manufacturedate', 'productiondate', 'proddate', 'ထုတ်လုပ်ရက်'] },
  { key: 'expiryDate', label: 'Expire Date (YYYY-MM-DD)', aliases: ['expirydate', 'expiredate', 'expdate', 'expiry', 'exp', 'bestbefore', 'သက်တမ်းကုန်ရက်'] },
  { key: 'location', label: 'Shelf / Rack Location', aliases: ['location', 'rack', 'shelf', 'aisle', 'bin', 'ထားရှိရာနေရာ'] },
  { key: 'supplierName', label: 'Supplier Name', aliases: ['supplier', 'suppliername', 'vendor', 'ပေးသွင်းသူ'] },
  { key: 'description', label: 'Description / Note', aliases: ['description', 'note', 'notes', 'remark', 'မှတ်ချက်'] },
];

function normalizeHeader(h: string): string {
  return h.trim().toLowerCase().replace(/[\s_-]+/g, '');
}

function autoMapProductHeaders(headers: string[]): Record<ProductMapField, number> {
  const result = {} as Record<ProductMapField, number>;
  const norm = headers.map((h) => normalizeHeader(h));
  for (const field of PRODUCT_FIELDS) {
    const idx = norm.findIndex((h) => field.aliases.includes(h));
    result[field.key] = idx;
  }
  return result;
}

function getHeaderMap(headers: string[]) {
  const map = new Map<string, number>();
  headers.forEach((h, i) => map.set(normalizeHeader(h), i));
  return (keys: string[], row: string[]) => {
    for (const k of keys) {
      const idx = map.get(normalizeHeader(k));
      if (idx !== undefined && row[idx] !== undefined) return row[idx];
    }
    return '';
  };
}

export function ImportExportView({
  store,
  categories,
  warehouses,
  products,
  fifoLots,
  customers,
  suppliers,
  sales,
  purchases,
  refunds,
  movements,
  auditLogs,
  pricingRules,
  expenses,
  shifts,
  members = [],
  license,
  maker,
  ownerEmail,
  onOpenApprovals,
}: ImportExportViewProps) {
  const effectiveMaker: ApprovalActor = maker ?? {
    userId: store.ownerId,
    email: ownerEmail || '',
    name: 'Store Owner',
    role: 'owner',
  };
  const confirmAction = useCriticalAction();
  const readOnly = useReadOnly();
  const [importTarget, setImportTarget] = useState<ImportTarget>('products');
  const [updateExisting, setUpdateExisting] = useState(true);
  const [warehouseId, setWarehouseId] = useState(
    warehouses.find((w) => w.isDefault)?.id ?? warehouses[0]?.id ?? 'wh_main',
  );
  const [parsedRows, setParsedRows] = useState<string[][]>([]);
  const [headers, setHeaders] = useState<string[]>([]);
  const [columnMap, setColumnMap] = useState<Record<ProductMapField, number>>(
    () => autoMapProductHeaders([]),
  );
  const [fileName, setFileName] = useState('');
  const [importing, setImporting] = useState(false);
  const [importResult, setImportResult] = useState('');
  const [importQueued, setImportQueued] = useState(false);
  const [importError, setImportError] = useState('');
  const [pendingBatchApproval, setPendingBatchApproval] = useState<{
    target: ImportTarget;
    entityId: string;
    entityRef: string;
    summary: string;
    payloadJson: string;
    pinSummaryPayloadJson: string;
    reasons: string[];
    severity: 'warning' | 'critical';
    diffRows: DiffRow[];
    allowQueue: boolean;
    rows: Record<string, unknown>[];
    productRows?: ProductImportRow[];
    customerRows?: { name: string; phone?: string; address?: string; tier?: string }[];
    supplierRows?: { name: string; contactName?: string; phone?: string; address?: string }[];
    rowCount: number;
    createCount: number;
    updateCount: number;
    skipCount: number;
  } | null>(null);

  // Backup state
  const [backupFile, setBackupFile] = useState<LoadedTenantBackup | null>(null);
  const [backupError, setBackupError] = useState('');
  const [exportingBackup, setExportingBackup] = useState(false);
  const [includeLocalMedia, setIncludeLocalMedia] = useState(true);
  const [backupProgress, setBackupProgress] = useState<BackupProgress | null>(null);
  const [backupExportMsg, setBackupExportMsg] = useState('');
  const [selectedBackupKeys, setSelectedBackupKeys] = useState<BackupKey[]>([
    ...STORE_BACKUP_COLLECTIONS,
  ]);
  const [preserveIds, setPreserveIds] = useState(true);
  const [restoreStoreProfile, setRestoreStoreProfile] = useState(true);
  const [restoreBundledMedia, setRestoreBundledMedia] = useState(true);
  const [restoring, setRestoring] = useState(false);
  const [restoreProgress, setRestoreProgress] = useState<BackupProgress | null>(null);
  const [restoreResult, setRestoreResult] = useState('');
  const [mediaMsg, setMediaMsg] = useState('');
  const [mediaErr, setMediaErr] = useState('');
  const [mediaBusy, setMediaBusy] = useState(false);

  const sampleProductRows = [
    {
      sku: 'TEA-101',
      barcode: '8850000101',
      name: 'Shan Green Tea 250g',
      nameMm: 'ရှမ်းလက်ဖက်ခြောက် ၂၅၀ ဂရမ်',
      brand: 'Shan Hills',
      category: 'Beverages',
      unit: 'pack',
      cost: 2500,
      retailPrice: 3500,
      wholesalePrice: 3000,
      stock: 40,
      minStock: 10,
      batchNo: 'B-2026-01',
      mfgDate: '2026-01-15',
      expiryDate: '2027-01-15',
      location: 'A1-Shelf2',
      supplier: 'Highland Tea Co.',
      description: 'Organic loose-leaf green tea',
    },
    {
      sku: 'OIL-202',
      barcode: '8850000202',
      name: 'Pure Peanut Oil 1L',
      nameMm: 'ပဲဆီစစ် ၁ လီတာ',
      brand: 'Shwe Oil',
      category: 'Groceries',
      unit: 'bottle',
      cost: 12000,
      retailPrice: 14500,
      wholesalePrice: 13500,
      stock: 25,
      minStock: 5,
      batchNo: 'B-2026-08',
      mfgDate: '2026-02-01',
      expiryDate: '2027-08-01',
      location: 'B2-Rack1',
      supplier: 'Shwe Myanmar Trading',
      description: 'Cold pressed pure groundnut oil',
    },
  ];

  const handleDownloadExcelTemplate = () => {
    const ws = XLSX.utils.json_to_sheet(
      importTarget === 'products'
        ? sampleProductRows
        : importTarget === 'customers'
          ? [{ name: 'Ko Min Thu', phone: '09450012345', address: 'Kamayut, Yangon', tier: 'wholesale' }]
          : [{ name: 'Shwe Myanmar Trading', contactName: 'U Kyaw Zin', phone: '09770098765', address: 'Yangon' }],
    );
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, importTarget);
    XLSX.writeFile(wb, `akt_a_ss_${importTarget}_template.xlsx`);
  };

  const handleDownloadCsvTemplate = () => {
    if (importTarget === 'products') {
      exportToCsv(
        'akt_a_ss_products_template.csv',
        [
          'sku',
          'barcode',
          'name',
          'nameMm',
          'brand',
          'category',
          'unit',
          'cost',
          'retailPrice',
          'wholesalePrice',
          'stock',
          'minStock',
          'batchNo',
          'mfgDate',
          'expiryDate',
          'location',
          'supplier',
          'description',
        ],
        sampleProductRows.map((r) => [
          r.sku,
          r.barcode,
          r.name,
          r.nameMm,
          r.brand,
          r.category,
          r.unit,
          r.cost,
          r.retailPrice,
          r.wholesalePrice,
          r.stock,
          r.minStock,
          r.batchNo,
          r.mfgDate,
          r.expiryDate,
          r.location,
          r.supplier,
          r.description,
        ]),
      );
      return;
    }
    if (importTarget === 'customers') {
      exportToCsv(
        'akt_a_ss_customers_template.csv',
        ['name', 'phone', 'address', 'tier'],
        [['Ko Min Thu', '09450012345', 'Kamayut, Yangon', 'wholesale']],
      );
      return;
    }
    exportToCsv(
      'akt_a_ss_suppliers_template.csv',
      ['name', 'contactName', 'phone', 'address'],
      [['Shwe Myanmar Trading', 'U Kyaw Zin', '09770098765', 'Bayintnaung, Yangon']],
    );
  };

  const handleExportProductsExcel = () => {
    const catMap = new Map(categories.map((c) => [c.id, c.name]));
    const rows = products.map((p) => ({
      sku: p.sku,
      barcode: p.barcode ?? '',
      name: p.name,
      nameMm: p.nameMm ?? '',
      brand: p.brand ?? '',
      category: catMap.get(p.categoryId) ?? 'General',
      unit: p.unit,
      cost: p.lastCost,
      retailPrice: p.retailPrice,
      wholesalePrice: p.wholesalePrice,
      stock: p.stock,
      minStock: p.minStock,
      batchNo: p.batchNo ?? '',
      mfgDate: p.mfgDate ?? '',
      expiryDate: p.expiryDate ?? '',
      location: p.location ?? '',
      supplier: p.supplierName ?? '',
      description: p.description ?? '',
    }));
    const ws = XLSX.utils.json_to_sheet(rows);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'products');
    XLSX.writeFile(wb, `akt_a_ss_products_${todayIsoDate()}.xlsx`);
  };

  const handleSpreadsheetUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setImportResult('');
    setImportError('');
    setFileName(file.name);
    try {
      const buf = await file.arrayBuffer();
      const workbook = XLSX.read(buf, { type: 'array' });
      const firstSheet = workbook.SheetNames[0];
      if (!firstSheet) {
        setImportError('No worksheet found in the selected file.');
        return;
      }
      const raw = XLSX.utils.sheet_to_json<unknown[]>(workbook.Sheets[firstSheet], {
        header: 1,
        defval: '',
      });
      const cleaned = raw
        .map((r) => (Array.isArray(r) ? r.map((c) => String(c ?? '').trim()) : []))
        .filter((r) => r.some((c) => c.length > 0));

      if (cleaned.length < 2) {
        setImportError('File must contain a header row and at least one data row.');
        setHeaders([]);
        setParsedRows([]);
        return;
      }
      setHeaders(cleaned[0]);
      setParsedRows(cleaned.slice(1));
      setColumnMap(autoMapProductHeaders(cleaned[0]));
    } catch {
      setImportError('Could not read file. Supported formats: .xlsx, .xls, .csv');
    }
    e.target.value = '';
  };

  // Validate product rows before importing
  const existingSkus = useMemo(
    () => new Set(products.map((p) => p.sku.trim().toLowerCase())),
    [products],
  );

  const productPreview = useMemo(() => {
    if (importTarget !== 'products' || parsedRows.length === 0) return null;
    const seen = new Set<string>();
    const rows = parsedRows.map((r, idx) => {
      const val = (f: ProductMapField) => (columnMap[f] >= 0 ? (r[columnMap[f]] ?? '') : '');
      const sku = val('sku');
      const name = val('name');
      const retailPrice = Number(val('retailPrice').replace(/,/g, '')) || 0;
      const cost = Number(val('cost').replace(/,/g, '')) || 0;
      const wholesalePrice = Number(val('wholesalePrice').replace(/,/g, '')) || 0;
      const stock = Number(val('stock').replace(/,/g, '')) || 0;
      const minStock = Number(val('minStock').replace(/,/g, '')) || 5;
      const skuLow = sku.toLowerCase();

      const rawExp = val('expiryDate');
      const normalizedExp = normalizeDateInput(rawExp);
      const rawMfg = val('mfgDate');
      const normalizedMfg = normalizeDateInput(rawMfg);
      const expAlert = normalizedExp ? getExpiryStatus(normalizedExp, store.expiryAlertDays ?? 30) : 'none';

      let issue = '';
      let action: 'create' | 'update' | 'skip' | 'error' = 'create';
      if (!sku || !name) {
        issue = 'Missing SKU or Name';
        action = 'error';
      } else if (seen.has(skuLow)) {
        issue = 'Duplicate SKU in file';
        action = 'skip';
      } else {
        seen.add(skuLow);
        if (existingSkus.has(skuLow)) {
          action = updateExisting ? 'update' : 'skip';
          issue = updateExisting ? 'Will update existing' : 'SKU exists (skip)';
        } else if (expAlert === 'expired') {
          issue = 'Expired date!';
        } else if (rawExp && !normalizedExp) {
          issue = 'Invalid Exp date';
        }
      }

      return {
        index: idx + 1,
        action,
        issue,
        expAlert,
        mapped: {
          sku,
          barcode: val('barcode'),
          name,
          nameMm: val('nameMm'),
          brand: val('brand'),
          categoryName: val('categoryName'),
          unit: val('unit') || 'pcs',
          cost,
          retailPrice,
          wholesalePrice,
          stock,
          minStock,
          batchNo: val('batchNo'),
          mfgDate: normalizedMfg,
          expiryDate: normalizedExp,
          location: val('location'),
          supplierName: val('supplierName'),
          description: val('description'),
        } satisfies ProductImportRow,
      };
    });

    const createCount = rows.filter((r) => r.action === 'create').length;
    const updateCount = rows.filter((r) => r.action === 'update').length;
    const errorCount = rows.filter((r) => r.action === 'error').length;
    const skipCount = rows.filter((r) => r.action === 'skip').length;
    return { rows, createCount, updateCount, errorCount, skipCount };
  }, [importTarget, parsedRows, columnMap, existingSkus, updateExisting]);

  const runDirectBatchImport = async (ctx: {
    target: ImportTarget;
    productRows?: ProductImportRow[];
    customerRows?: { name: string; phone?: string; address?: string; tier?: string }[];
    supplierRows?: { name: string; contactName?: string; phone?: string; address?: string }[];
  }): Promise<{ created: number; updated: number; skipped: number }> => {
    if (ctx.target === 'products' && ctx.productRows) {
      return batchImportProducts({
        storeId: store.id,
        rows: ctx.productRows,
        existingProducts: products,
        categories,
        warehouseId,
        updateExisting,
      });
    }
    if (ctx.target === 'customers' && ctx.customerRows) {
      const res = await batchImportCustomers(store.id, ctx.customerRows, customers);
      return { created: res.created, updated: 0, skipped: res.skipped };
    }
    if (ctx.target === 'suppliers' && ctx.supplierRows) {
      const res = await batchImportSuppliers(store.id, ctx.supplierRows, suppliers);
      return { created: res.created, updated: 0, skipped: res.skipped };
    }
    return { created: 0, updated: 0, skipped: 0 };
  };

  const resetParsedImport = () => {
    setParsedRows([]);
    setHeaders([]);
    setFileName('');
  };

  const handleExecuteImport = async () => {
    if (readOnly || parsedRows.length === 0) return;
    setImportResult('');
    setImportQueued(false);
    setImportError('');

    const policy = resolveApprovalPolicy(store.approvalPolicy, warehouseId);
    const col = getHeaderMap(headers);
    const safeRef = (fileName || `${importTarget}_${todayIsoDate()}`).slice(0, 80);
    const entityId = `batch_${importTarget}_${Date.now()}`.slice(0, 80);

    if (importTarget === 'products' && productPreview) {
      if (license && products.length + productPreview.createCount > license.maxProducts) {
        setImportError(
          `Your rental plan allows up to ${license.maxProducts.toLocaleString()} products (${products.length} currently used). Upgrade your plan or reduce new rows.`,
        );
        return;
      }
      const validRows = productPreview.rows
        .filter((r) => r.action === 'create' || r.action === 'update')
        .map((r) => r.mapped);
      if (validRows.length === 0) {
        setImportError('No valid rows ready to import. Check column mapping above.');
        return;
      }

      const approvalEval = evaluateBatchImportApproval(policy, {
        target: 'products',
        rowCount: validRows.length,
        updateCount: productPreview.updateCount,
        updateExisting,
      });

      if (approvalEval.requiresApproval) {
        const snapshot: BatchImportPayloadSnapshot = {
          kind: 'BATCH_IMPORT',
          target: 'products',
          fileName: safeRef,
          warehouseId,
          updateExisting,
          rowCount: validRows.length,
          createCount: productPreview.createCount,
          updateCount: productPreview.updateCount,
          skipCount: productPreview.skipCount,
          rows: validRows as unknown as Record<string, unknown>[],
          original: { existingCount: products.length },
          requested: {
            createCount: productPreview.createCount,
            updateCount: productPreview.updateCount,
            skipCount: productPreview.skipCount,
          },
        };
        const fullJson = JSON.stringify(snapshot);
        const allowQueue = fullJson.length <= MAX_APPROVAL_PAYLOAD_LEN;
        const pinSummarySnapshot: BatchImportPayloadSnapshot = {
          ...snapshot,
          truncatedForPinOnly: !allowQueue,
          rows: [],
        };
        const pinSummaryJson = JSON.stringify(pinSummarySnapshot);
        const payloadJson = allowQueue ? fullJson : pinSummaryJson;
        const diffRows = buildApprovalDiffRows(
          { payloadJson } as ApprovalRequest,
          store.currency,
        );
        setPendingBatchApproval({
          target: 'products',
          entityId,
          entityRef: safeRef,
          summary: `Batch products import: +${productPreview.createCount} new, ${productPreview.updateCount} update (${safeRef})`.slice(0, 300),
          payloadJson,
          pinSummaryPayloadJson: pinSummaryJson,
          reasons: approvalEval.reasons,
          severity: approvalEval.severity,
          diffRows,
          allowQueue,
          rows: validRows as unknown as Record<string, unknown>[],
          productRows: validRows,
          rowCount: validRows.length,
          createCount: productPreview.createCount,
          updateCount: productPreview.updateCount,
          skipCount: productPreview.skipCount,
        });
        return;
      }

      const willOverwrite = updateExisting && productPreview.updateCount > 0;
      const check = await confirmAction({
        severity: willOverwrite ? 'critical' : 'warning',
        title: willOverwrite
          ? 'Batch Import & Overwrite Existing Products'
          : 'Confirm Batch Product Import',
        description: willOverwrite
          ? `This import will overwrite ${productPreview.updateCount} existing SKU(s) and create ${productPreview.createCount} new product(s). Review column mapping carefully before proceeding.`
          : `This import will create ${productPreview.createCount} new product(s) in your store catalog and opening FIFO lots.`,
        target: fileName || `${validRows.length} product rows`,
        action: willOverwrite ? 'BATCH_IMPORT_PRODUCTS_OVERWRITE' : 'BATCH_IMPORT_PRODUCTS',
        entity: 'product',
        storeId: store.id,
        beforeAfter: `create=${productPreview.createCount}, update=${productPreview.updateCount}, skip=${productPreview.skipCount}`,
        requireKeyword: willOverwrite ? 'IMPORT' : undefined,
        confirmLabel: willOverwrite ? 'Import & Overwrite SKUs' : 'Confirm Batch Import',
      });
      if (!check.confirmed) return;

      setImporting(true);
      try {
        const res = await runDirectBatchImport({ target: 'products', productRows: validRows });
        setImportResult(
          `Batch import complete: ${res.created} created, ${res.updated} updated, ${res.skipped} skipped.`,
        );
        resetParsedImport();
      } catch {
        setImportError('Import failed. Please verify values and try again.');
      } finally {
        setImporting(false);
      }
      return;
    }

    const mappedCustomers =
      importTarget === 'customers'
        ? parsedRows.map((r) => ({
            name: col(['name', 'customername'], r),
            phone: col(['phone', 'tel', 'mobile'], r),
            address: col(['address'], r),
            tier: col(['tier', 'type'], r).toLowerCase(),
          }))
        : undefined;
    const mappedSuppliers =
      importTarget === 'suppliers'
        ? parsedRows.map((r) => ({
            name: col(['name', 'suppliername', 'company'], r),
            contactName: col(['contactname', 'contact'], r),
            phone: col(['phone', 'tel', 'mobile'], r),
            address: col(['address'], r),
          }))
        : undefined;
    const dirRows = mappedCustomers ?? mappedSuppliers ?? [];
    const existingCount = importTarget === 'customers' ? customers.length : suppliers.length;
    const existingNames = new Set(
      (importTarget === 'customers' ? customers : suppliers).map((x) => x.name.toLowerCase()),
    );
    let createCount = 0;
    let skipCount = 0;
    for (const r of dirRows) {
      const key = r.name.trim().toLowerCase();
      if (!key || existingNames.has(key)) {
        skipCount += 1;
      } else {
        existingNames.add(key);
        createCount += 1;
      }
    }

    const dirEval = evaluateBatchImportApproval(policy, {
      target: importTarget,
      rowCount: dirRows.length,
      updateCount: 0,
      updateExisting: false,
    });

    if (dirEval.requiresApproval) {
      const snapshot: BatchImportPayloadSnapshot = {
        kind: 'BATCH_IMPORT',
        target: importTarget,
        fileName: safeRef,
        warehouseId,
        updateExisting: false,
        rowCount: dirRows.length,
        createCount,
        updateCount: 0,
        skipCount,
        rows: dirRows as unknown as Record<string, unknown>[],
        original: { existingCount },
        requested: { createCount, updateCount: 0, skipCount },
      };
      const fullJson = JSON.stringify(snapshot);
      const allowQueue = fullJson.length <= MAX_APPROVAL_PAYLOAD_LEN;
      const pinSummarySnapshot: BatchImportPayloadSnapshot = {
        ...snapshot,
        truncatedForPinOnly: !allowQueue,
        rows: [],
      };
      const pinSummaryJson = JSON.stringify(pinSummarySnapshot);
      const payloadJson = allowQueue ? fullJson : pinSummaryJson;
      const diffRows = buildApprovalDiffRows(
        { payloadJson } as ApprovalRequest,
        store.currency,
      );
      setPendingBatchApproval({
        target: importTarget,
        entityId,
        entityRef: safeRef,
        summary: `Batch ${importTarget} import: +${createCount} new, ${skipCount} skip (${safeRef})`.slice(0, 300),
        payloadJson,
        pinSummaryPayloadJson: pinSummaryJson,
        reasons: dirEval.reasons,
        severity: dirEval.severity,
        diffRows,
        allowQueue,
        rows: dirRows as unknown as Record<string, unknown>[],
        customerRows: mappedCustomers,
        supplierRows: mappedSuppliers,
        rowCount: dirRows.length,
        createCount,
        updateCount: 0,
        skipCount,
      });
      return;
    }

    const dirCheck = await confirmAction({
      severity: 'warning',
      title: `Confirm Batch ${importTarget === 'customers' ? 'Customer' : 'Supplier'} Import`,
      description: `Importing ${parsedRows.length} rows will add new records into your ${importTarget} directory.`,
      target: fileName || `${parsedRows.length} ${importTarget} rows`,
      action: importTarget === 'customers' ? 'BATCH_IMPORT_CUSTOMERS' : 'BATCH_IMPORT_SUPPLIERS',
      entity: importTarget === 'customers' ? 'customer' : 'supplier',
      storeId: store.id,
      beforeAfter: `rows=${parsedRows.length}`,
      confirmLabel: 'Confirm Import',
    });
    if (!dirCheck.confirmed) return;

    setImporting(true);
    try {
      const res = await runDirectBatchImport({
        target: importTarget,
        customerRows: mappedCustomers,
        supplierRows: mappedSuppliers,
      });
      setImportResult(
        `${importTarget === 'customers' ? 'Customers' : 'Suppliers'} imported: ${res.created} created, ${res.skipped} skipped.`,
      );
      resetParsedImport();
    } catch {
      setImportError('Import failed. Please verify your file columns and try again.');
    } finally {
      setImporting(false);
    }
  };

  const handleExportMasterBackup = async () => {
    setExportingBackup(true);
    setBackupError('');
    setBackupExportMsg('');
    setBackupProgress({ current: 0, total: 18, label: 'Starting full cloud backup...', percent: 2 });
    try {
      const snapshot = await exportSingleTenantBackup(store.id, {
        storeName: store.name,
        plan: license?.plan,
        status: license?.status,
        isPlatformAdmin: readOnly,
        actorUid: store.id,
        includeLocalMedia,
        fallbackData: {
          categories: categories as unknown as Record<string, unknown>[],
          warehouses: warehouses as unknown as Record<string, unknown>[],
          products: products as unknown as Record<string, unknown>[],
          fifoLots: fifoLots as unknown as Record<string, unknown>[],
          customers: customers as unknown as Record<string, unknown>[],
          suppliers: suppliers as unknown as Record<string, unknown>[],
          sales: sales as unknown as Record<string, unknown>[],
          purchases: purchases as unknown as Record<string, unknown>[],
          refunds: refunds as unknown as Record<string, unknown>[],
          inventoryMovements: movements as unknown as Record<string, unknown>[],
          auditLogs: auditLogs as unknown as Record<string, unknown>[],
          pricingRules: pricingRules as unknown as Record<string, unknown>[],
          expenses: expenses as unknown as Record<string, unknown>[],
          shifts: shifts as unknown as Record<string, unknown>[],
          members: members as unknown as Record<string, unknown>[],
        },
        onProgress: setBackupProgress,
      });
      downloadJsonBackup(buildTenantBackupFilename(store.name), snapshot);
      const mediaNote =
        includeLocalMedia && snapshot.localMedia
          ? ` + ${snapshot.localMedia.images.length} photo(s) & ${snapshot.localMedia.barcodes.length} barcode(s)`
          : '';
      const sourceLabel =
        snapshot.source === 'server'
          ? 'full cloud server read (no record limits)'
          : snapshot.source === 'mixed'
            ? 'cloud + local cache fallback'
            : 'local offline snapshot';
      setBackupExportMsg(
        `Complete backup downloaded: ${snapshot.totalRecords.toLocaleString()} records across 15 collections${mediaNote} (${sourceLabel}).${
          snapshot.warning ? ` Warnings: ${snapshot.warning}` : ''
        }`,
      );
    } catch (err) {
      setBackupError(
        `Could not create full backup: ${err instanceof Error ? err.message : 'Please check connection and retry.'}`,
      );
    } finally {
      setExportingBackup(false);
      setBackupProgress(null);
    }
  };

  const handleExportLocalMedia = async () => {
    setMediaBusy(true);
    setMediaMsg('');
    setMediaErr('');
    try {
      const bundle = await exportLocalMediaBundle(store.id);
      downloadJsonBackup(
        `akt_a_ss_local_media_${sanitizeBackupFilename(store.name)}_${todayIsoDate()}.json`,
        bundle,
      );
      setMediaMsg(
        `Exported ${bundle.images.length} local photo(s) and ${bundle.barcodes.length} saved barcode(s) directly from this device.`,
      );
    } catch {
      setMediaErr('Could not export local photos/barcodes from browser storage.');
    } finally {
      setMediaBusy(false);
    }
  };

  const handleRestoreLocalMedia = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setMediaBusy(true);
    setMediaMsg('');
    setMediaErr('');
    try {
      const parsed = JSON.parse(await file.text()) as LocalMediaBackupBundle;
      if (!parsed || parsed.backupType !== 'nexora_local_media') {
        setMediaErr('Invalid local media backup file.');
        return;
      }
      const res = await importLocalMediaBundle(store.id, parsed);
      setMediaMsg(
        `Restored ${res.imagesRestored} product photo(s) and ${res.barcodesRestored} barcode label(s) into local IndexedDB (never uploaded to server).`,
      );
    } catch {
      setMediaErr('Could not read local media backup JSON file.');
    } finally {
      setMediaBusy(false);
      e.target.value = '';
    }
  };

  const handleBackupFileSelect = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setBackupError('');
    setRestoreResult('');
    try {
      const json = JSON.parse(await file.text()) as LoadedTenantBackup & { backupType?: string };
      if (!json || typeof json !== 'object' || !json.data) {
        setBackupError('Invalid backup JSON structure.');
        setBackupFile(null);
        return;
      }
      if (json.backupType === 'platform_all_tenants') {
        setBackupError(
          'This is a platform-wide App Owner backup file. Please ask the App Owner to extract your single-store backup file first.',
        );
        setBackupFile(null);
        return;
      }
      setBackupFile(json);
      const nonEmptyKeys = STORE_BACKUP_COLLECTIONS.filter(
        (k) => Array.isArray(json.data[k]) && json.data[k]!.length > 0,
      );
      setSelectedBackupKeys(nonEmptyKeys);
      setRestoreStoreProfile(Boolean(json.storeProfile));
      setRestoreBundledMedia(
        Boolean(json.localMedia && json.localMedia.backupType === 'nexora_local_media'),
      );
    } catch {
      setBackupError('Could not parse JSON backup file.');
      setBackupFile(null);
    }
    e.target.value = '';
  };

  const handleRestoreBackup = async () => {
    if (readOnly || !backupFile) return;
    const hasProfile = restoreStoreProfile && Boolean(backupFile.storeProfile);
    const hasMedia = restoreBundledMedia && Boolean(backupFile.localMedia);
    if (selectedBackupKeys.length === 0 && !hasProfile && !hasMedia) return;

    const check = await confirmAction({
      severity: 'critical',
      title: 'Restore Full Store Backup',
      description: `Restoring from "${backupFile.storeName}" (${backupFile.exportedAt}) across ${selectedBackupKeys.length} collection(s)${
        hasProfile ? ' + store settings' : ''
      }${hasMedia ? ' + local photos/barcodes' : ''}. Existing record IDs are safely skipped when "Preserve Original IDs" is enabled.`,
      target: `${store.name} (${selectedBackupKeys.length} collections)`,
      action: 'RESTORE_FULL_BACKUP',
      entity: 'store',
      storeId: store.id,
      beforeAfter: `preserveIds=${preserveIds}, collections=[${selectedBackupKeys.join(', ')}]`,
      requireKeyword: 'RESTORE',
      confirmLabel: 'Start Full Restore',
    });
    if (!check.confirmed) return;

    setRestoring(true);
    setRestoreResult('');
    setBackupError('');
    setRestoreProgress({ current: 0, total: selectedBackupKeys.length + 1, label: 'Preparing restore...', percent: 2 });
    try {
      const res = await restoreFullTenantBackup(store.id, backupFile, {
        selectedCollections: selectedBackupKeys,
        restoreStoreProfile: hasProfile,
        restoreLocalMedia: hasMedia,
        preserveIds,
        onProgress: setRestoreProgress,
      });
      const extraParts: string[] = [];
      if (res.storeProfileRestored) extraParts.push('store settings restored');
      if (res.imagesRestored > 0 || res.barcodesRestored > 0) {
        extraParts.push(`${res.imagesRestored} photo(s) & ${res.barcodesRestored} barcode(s) restored`);
      }
      if (res.totalSkipped > 0) {
        extraParts.push(`${res.totalSkipped.toLocaleString()} existing record(s) safely skipped`);
      }
      const summary = `Restored ${res.totalRestored.toLocaleString()} record(s)${
        extraParts.length > 0 ? ` · ${extraParts.join(' · ')}` : ''
      }.`;
      setRestoreResult(summary);
      if (res.errors.length > 0) {
        setBackupError(`Some items could not be restored: ${res.errors.slice(0, 3).join('; ')}`);
      } else {
        setBackupFile(null);
      }
    } catch {
      setBackupError('Restore failed. Please check permissions and retry.');
    } finally {
      setRestoring(false);
      setRestoreProgress(null);
    }
  };

  const toggleBackupKey = (key: BackupKey) => {
    setSelectedBackupKeys((prev) =>
      prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key],
    );
  };

  return (
    <div className="space-y-6 max-w-6xl">
      {/* Batch Excel / CSV Import */}
      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        <div className="px-6 py-4 border-b border-slate-200 flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <FileSpreadsheet className="w-4 h-4 text-teal-700" />
            <div>
              <h2 className="text-sm font-semibold text-slate-900">
                Batch Import (Excel .xlsx / .xls & CSV)
              </h2>
              <p className="text-xs text-slate-500">
                Upload products, customers, or suppliers in bulk with auto column mapping, validation preview, and opening FIFO lots.
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            {importTarget === 'products' && products.length > 0 && (
              <button
                onClick={handleExportProductsExcel}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 border border-slate-200 rounded-lg hover:bg-slate-50 cursor-pointer"
              >
                <Download className="w-3.5 h-3.5" />
                <span>Export Products (.xlsx)</span>
              </button>
            )}
            <button
              onClick={handleDownloadExcelTemplate}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-lg cursor-pointer"
            >
              <Download className="w-3.5 h-3.5" />
              <span>Excel Template</span>
            </button>
            <button
              onClick={handleDownloadCsvTemplate}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 border border-slate-200 rounded-lg hover:bg-slate-50 cursor-pointer"
            >
              <span>CSV Template</span>
            </button>
          </div>
        </div>

        <div className="p-6 space-y-4 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2">
              {(['products', 'customers', 'suppliers'] as ImportTarget[]).map((target) => (
                <button
                  key={target}
                  onClick={() => {
                    setImportTarget(target);
                    setParsedRows([]);
                    setHeaders([]);
                    setFileName('');
                    setImportResult('');
                    setImportError('');
                  }}
                  className={`px-3.5 py-1.5 rounded-lg border font-medium capitalize cursor-pointer ${
                    importTarget === target
                      ? 'bg-slate-900 border-slate-900 text-white'
                      : 'bg-white border-slate-200 text-slate-600 hover:bg-slate-50'
                  }`}
                >
                  {target}
                </button>
              ))}
            </div>
            {license && importTarget === 'products' && (
              <div className="text-[11px] text-slate-500 font-mono">
                Plan Quota: {products.length.toLocaleString()} / {license.maxProducts.toLocaleString()} SKUs
              </div>
            )}
          </div>

          {importTarget === 'products' && (
            <div className="flex flex-wrap items-center gap-4 pt-1">
              <label className="inline-flex items-center gap-2 text-slate-700 cursor-pointer">
                <input
                  type="checkbox"
                  checked={updateExisting}
                  onChange={(e) => setUpdateExisting(e.target.checked)}
                  className="accent-teal-700"
                />
                <span>Update existing products when SKU matches</span>
              </label>
              <div className="flex items-center gap-2">
                <span className="text-slate-500">Opening Stock Warehouse:</span>
                <select
                  value={warehouseId}
                  onChange={(e) => setWarehouseId(e.target.value)}
                  className="px-2.5 py-1 bg-slate-50 border border-slate-200 rounded-lg"
                >
                  {warehouses.map((w) => (
                    <option key={w.id} value={w.id}>
                      {w.code} — {w.name}
                    </option>
                  ))}
                </select>
              </div>
            </div>
          )}

          {readOnly ? (
            <div className="p-4 bg-slate-50 border border-slate-200 rounded-xl text-xs text-slate-500">
              Batch import upload is disabled in App Owner Read-Only mode. You can still export products (.xlsx) and download templates above.
            </div>
          ) : (
            <label className="flex flex-col items-center justify-center border border-dashed border-slate-300 bg-slate-50 hover:bg-slate-100/70 rounded-xl py-8 px-4 cursor-pointer transition-colors">
              <Upload className="w-5 h-5 text-slate-400 mb-2" />
              <span className="font-medium text-slate-700">
                {fileName
                  ? `Loaded: ${fileName} (${parsedRows.length} rows)`
                  : 'Choose an Excel (.xlsx / .xls) or CSV file to preview'}
              </span>
              <span className="text-[11px] text-slate-400 mt-0.5">
                Supports English & Myanmar headers with auto column mapping
              </span>
              <input
                type="file"
                accept=".xlsx,.xls,.csv,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.ms-excel"
                onChange={handleSpreadsheetUpload}
                className="hidden"
              />
            </label>
          )}

          {importError && (
            <div className="p-3 bg-red-50 border border-red-200 text-red-700 rounded-lg flex items-center gap-2">
              <AlertCircle className="w-4 h-4 shrink-0" />
              <span>{importError}</span>
            </div>
          )}
          {importResult && (
            <div className="p-3 bg-emerald-50 border border-emerald-200 text-emerald-800 rounded-lg flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                {importQueued ? (
                  <ShieldCheck className="w-4 h-4 shrink-0" />
                ) : (
                  <CheckCircle2 className="w-4 h-4 shrink-0" />
                )}
                <span>{importResult}</span>
              </div>
              {importQueued && onOpenApprovals && (
                <button
                  type="button"
                  onClick={onOpenApprovals}
                  className="px-2.5 py-1 text-[11px] font-medium bg-emerald-700 hover:bg-emerald-800 text-white rounded-md cursor-pointer"
                >
                  Open Approvals Queue
                </button>
              )}
            </div>
          )}

          {/* Column Mapping for Product Import */}
          {importTarget === 'products' && headers.length > 0 && (
            <div className="p-4 bg-slate-50 border border-slate-200 rounded-xl space-y-3">
              <div className="font-semibold text-slate-900">Column Mapping</div>
              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-2.5">
                {PRODUCT_FIELDS.map((field) => (
                  <div key={field.key}>
                    <label className="block text-[11px] text-slate-500 mb-1">
                      {field.label} {field.required ? '*' : ''}
                    </label>
                    <select
                      value={columnMap[field.key]}
                      onChange={(e) =>
                        setColumnMap((prev) => ({
                          ...prev,
                          [field.key]: Number(e.target.value),
                        }))
                      }
                      className="w-full px-2 py-1.5 bg-white border border-slate-200 rounded-lg text-[11px]"
                    >
                      <option value={-1}>— Not mapped —</option>
                      {headers.map((h, i) => (
                        <option key={i} value={i}>
                          {h || `Column ${i + 1}`}
                        </option>
                      ))}
                    </select>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Preview Table */}
          {importTarget === 'products' && productPreview && (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                <div className="flex flex-wrap items-center gap-3 font-mono">
                  <span className="text-teal-700 font-medium">
                    New: {productPreview.createCount}
                  </span>
                  <span className="text-slate-700 font-medium">
                    Update: {productPreview.updateCount}
                  </span>
                  <span className="text-amber-700 font-medium">
                    Skip: {productPreview.skipCount}
                  </span>
                  <span className="text-red-600 font-medium">
                    Error: {productPreview.errorCount}
                  </span>
                </div>
                <button
                  onClick={() => void handleExecuteImport()}
                  disabled={importing || productPreview.createCount + productPreview.updateCount === 0}
                  className="px-4 py-2 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 disabled:opacity-50 rounded-lg cursor-pointer"
                >
                  {importing
                    ? 'Importing Batch...'
                    : `Import ${productPreview.createCount + productPreview.updateCount} Valid Products`}
                </button>
              </div>
              <div className="overflow-x-auto border border-slate-200 rounded-lg max-h-64">
                <table className="w-full text-[11px]">
                  <thead className="bg-slate-50 border-b border-slate-200 text-slate-600 sticky top-0">
                    <tr>
                      <th className="text-left px-3 py-2 font-medium">#</th>
                      <th className="text-left px-3 py-2 font-medium">Action</th>
                      <th className="text-left px-3 py-2 font-medium">SKU</th>
                      <th className="text-left px-3 py-2 font-medium">Name</th>
                      <th className="text-left px-3 py-2 font-medium">Brand / Cat</th>
                      <th className="text-left px-3 py-2 font-medium">Batch / Expire</th>
                      <th className="text-right px-3 py-2 font-medium">Cost</th>
                      <th className="text-right px-3 py-2 font-medium">Retail</th>
                      <th className="text-right px-3 py-2 font-medium">Stock</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {productPreview.rows.slice(0, 25).map((r) => (
                      <tr key={r.index} className={r.action === 'error' ? 'bg-red-50/50' : r.expAlert === 'expired' ? 'bg-red-50/30' : ''}>
                        <td className="px-3 py-1.5 font-mono text-slate-400">{r.index}</td>
                        <td className="px-3 py-1.5 font-medium capitalize">
                          <span
                            className={
                              r.action === 'create'
                                ? r.expAlert === 'expired'
                                  ? 'text-red-600'
                                  : 'text-teal-700'
                                : r.action === 'update'
                                  ? 'text-slate-800'
                                  : r.action === 'skip'
                                    ? 'text-amber-700'
                                    : 'text-red-600'
                            }
                          >
                            {r.issue || r.action}
                          </span>
                        </td>
                        <td className="px-3 py-1.5 font-mono">{r.mapped.sku}</td>
                        <td className="px-3 py-1.5">
                          <div>{r.mapped.name}</div>
                          {r.mapped.location && (
                            <div className="text-[10px] text-slate-400 font-mono">{r.mapped.location}</div>
                          )}
                        </td>
                        <td className="px-3 py-1.5 text-slate-500">
                          {r.mapped.brand ? `${r.mapped.brand} · ` : ''}
                          {r.mapped.categoryName || '—'}
                        </td>
                        <td className="px-3 py-1.5 font-mono whitespace-nowrap">
                          {r.mapped.batchNo && (
                            <div className="text-[10px] text-slate-500">{r.mapped.batchNo}</div>
                          )}
                          {r.mapped.expiryDate ? (
                            <span
                              className={
                                r.expAlert === 'expired'
                                  ? 'text-red-600 font-semibold'
                                  : r.expAlert === 'expiring_soon'
                                    ? 'text-amber-700 font-semibold'
                                    : 'text-slate-700'
                              }
                            >
                              {r.mapped.expiryDate}
                            </span>
                          ) : (
                            <span className="text-slate-400">—</span>
                          )}
                        </td>
                        <td className="px-3 py-1.5 text-right font-mono">{r.mapped.cost}</td>
                        <td className="px-3 py-1.5 text-right font-mono">{r.mapped.retailPrice}</td>
                        <td className="px-3 py-1.5 text-right font-mono">{r.mapped.stock}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {productPreview.rows.length > 25 && (
                <div className="text-[11px] text-slate-400">
                  Previewing first 25 of {productPreview.rows.length} rows. All valid rows will be imported.
                </div>
              )}
            </div>
          )}

          {importTarget !== 'products' && parsedRows.length > 0 && (
            <div className="space-y-3">
              <div className="overflow-x-auto border border-slate-200 rounded-lg max-h-56">
                <table className="w-full text-[11px]">
                  <thead className="bg-slate-50 border-b border-slate-200 text-slate-600 sticky top-0">
                    <tr>
                      {headers.map((h, i) => (
                        <th key={i} className="text-left px-3 py-2 font-medium whitespace-nowrap">
                          {h}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {parsedRows.slice(0, 12).map((row, ri) => (
                      <tr key={ri}>
                        {headers.map((_, ci) => (
                          <td key={ci} className="px-3 py-1.5 whitespace-nowrap text-slate-700">
                            {row[ci] ?? ''}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-slate-500">
                  Showing {Math.min(12, parsedRows.length)} of {parsedRows.length} rows
                </span>
                <button
                  onClick={() => void handleExecuteImport()}
                  disabled={importing}
                  className="px-4 py-2 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-lg cursor-pointer"
                >
                  {importing ? 'Importing...' : `Import ${parsedRows.length} Rows`}
                </button>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Full JSON Backup & Restore */}
      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        <div className="px-6 py-4 border-b border-slate-200 flex items-center gap-2.5">
          <DatabaseBackup className="w-4 h-4 text-teal-700" />
          <div>
            <h2 className="text-sm font-semibold text-slate-900">Complete Store Backup & Restore</h2>
            <p className="text-xs text-slate-500">
              Downloads every record directly from the cloud (no row limits) across all 15 collections, store settings, license, payment history, and optional local photos/barcodes — and restores any or all of them cleanly.
            </p>
          </div>
        </div>

        <div className="p-6 space-y-5 text-xs">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="p-4 bg-slate-50 border border-slate-200 rounded-xl space-y-3">
              <div className="font-semibold text-slate-900">Download Complete Backup</div>
              <p className="text-[11px] text-slate-500">
                Reads straight from Firestore server so older sales, purchases, FIFO lots, movements, and audit logs are never cut off.
              </p>
              <label className="flex items-center gap-2 text-[11px] text-slate-700 cursor-pointer">
                <input
                  type="checkbox"
                  checked={includeLocalMedia}
                  onChange={(e) => setIncludeLocalMedia(e.target.checked)}
                  className="accent-teal-700"
                />
                <span>Include device-only product photos & barcode labels in this file</span>
              </label>
              <button
                onClick={() => void handleExportMasterBackup()}
                disabled={exportingBackup}
                className="w-full inline-flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 disabled:opacity-60 rounded-lg cursor-pointer"
              >
                <Download className="w-3.5 h-3.5" />
                <span>{exportingBackup ? 'Creating Full Backup...' : 'Download Complete Store Backup (.json)'}</span>
              </button>
              {backupProgress && (
                <div className="space-y-1">
                  <div className="flex items-center justify-between text-[11px] text-slate-600">
                    <span>{backupProgress.label}</span>
                    <span className="font-mono">{backupProgress.percent}%</span>
                  </div>
                  <div className="w-full h-1.5 bg-slate-200 rounded-full overflow-hidden">
                    <div
                      className="h-full bg-teal-700 transition-all duration-200"
                      style={{ width: `${backupProgress.percent}%` }}
                    />
                  </div>
                </div>
              )}
              {backupExportMsg && (
                <div className="p-2.5 bg-emerald-50 border border-emerald-200 text-emerald-800 rounded-lg text-[11px]">
                  {backupExportMsg}
                </div>
              )}
            </div>

            <div className="p-4 bg-slate-50 border border-slate-200 rounded-xl space-y-3">
              <div className="font-semibold text-slate-900">Restore from Backup File</div>
              {readOnly ? (
                <p className="text-[11px] text-slate-500">
                  Backup restore is disabled in App Owner Read-Only mode. Complete JSON backup download remains available.
                </p>
              ) : (
                <>
                  <p className="text-[11px] text-slate-500">
                    Supports full 15-collection restore (including sales, purchases, refunds, FIFO lots, stock movements, shifts, staff, audit logs, store settings, and bundled local photos/barcodes).
                  </p>
                  {license && license.syncEnabled !== true && (
                    <div className="p-2 bg-amber-50 border border-amber-200 text-amber-800 rounded-lg text-[11px]">
                      Cloud Sync is currently locked for this account. Ask the App Owner to enable Cloud Sync before restoring cloud database records (local photos & barcodes can still be restored anytime).
                    </div>
                  )}
                  <label className="w-full inline-flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-100 rounded-lg cursor-pointer">
                    <Upload className="w-3.5 h-3.5" />
                    <span>Select Backup JSON File</span>
                    <input
                      type="file"
                      accept=".json,application/json"
                      onChange={handleBackupFileSelect}
                      className="hidden"
                    />
                  </label>
                </>
              )}
            </div>
          </div>

          {/* Device-Only Local Photos & Barcodes Backup */}
          <div className="p-4 bg-slate-50 border border-slate-200 rounded-xl space-y-3">
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
              <div>
                <div className="font-semibold text-slate-900">
                  Local Product Photos & Barcodes Backup (Device-Only)
                </div>
                <p className="text-[11px] text-slate-500 mt-0.5">
                  Product photos and saved barcodes live only in this device’s browser storage (never uploaded to server). Export them separately when moving to another PC.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2 shrink-0">
                <button
                  type="button"
                  disabled={mediaBusy}
                  onClick={() => void handleExportLocalMedia()}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-100 rounded-lg cursor-pointer disabled:opacity-50"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>Export Local Media</span>
                </button>
                <label className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-100 rounded-lg cursor-pointer">
                  <Upload className="w-3.5 h-3.5" />
                  <span>Restore Local Media</span>
                  <input
                    type="file"
                    accept=".json,application/json"
                    disabled={mediaBusy}
                    onChange={(e) => void handleRestoreLocalMedia(e)}
                    className="hidden"
                  />
                </label>
              </div>
            </div>
            {mediaErr && (
              <div className="p-2.5 bg-red-50 border border-red-200 text-red-700 rounded-lg">
                {mediaErr}
              </div>
            )}
            {mediaMsg && (
              <div className="p-2.5 bg-emerald-50 border border-emerald-200 text-emerald-800 rounded-lg">
                {mediaMsg}
              </div>
            )}
          </div>

          {backupError && (
            <div className="p-3 bg-red-50 border border-red-200 text-red-700 rounded-lg">
              {backupError}
            </div>
          )}
          {restoreResult && (
            <div className="p-3 bg-emerald-50 border border-emerald-200 text-emerald-800 rounded-lg">
              {restoreResult}
            </div>
          )}

          {backupFile && (
            <div className="border border-slate-200 rounded-xl p-4 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <div className="font-semibold text-slate-900">
                    Snapshot: {backupFile.storeName || 'Akt_A_SS Store'}
                  </div>
                  <div className="text-[11px] text-slate-500">
                    Exported {backupFile.exportedAt}
                    {backupFile.schemaVersion ? ` · v${backupFile.schemaVersion}` : ''}
                    {backupFile.source ? ` · source: ${backupFile.source}` : ''}
                  </div>
                </div>
                <div className="flex items-center gap-3 text-[11px]">
                  <button
                    type="button"
                    onClick={() =>
                      setSelectedBackupKeys(
                        STORE_BACKUP_COLLECTIONS.filter(
                          (k) => Array.isArray(backupFile.data[k]) && backupFile.data[k]!.length > 0,
                        ),
                      )
                    }
                    className="text-teal-700 hover:underline cursor-pointer"
                  >
                    Select All
                  </button>
                  <button
                    type="button"
                    onClick={() => setSelectedBackupKeys([])}
                    className="text-slate-500 hover:underline cursor-pointer"
                  >
                    Clear
                  </button>
                  <button
                    type="button"
                    onClick={() => setBackupFile(null)}
                    className="text-slate-400 hover:text-slate-700 cursor-pointer"
                  >
                    Cancel
                  </button>
                </div>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-2">
                {RESTORABLE_KEYS.map(({ key, label }) => {
                  const count = Array.isArray(backupFile.data[key])
                    ? backupFile.data[key]!.length
                    : 0;
                  return (
                    <label
                      key={key}
                      className="flex items-center justify-between p-2.5 bg-slate-50 border border-slate-200 rounded-lg cursor-pointer"
                    >
                      <span className="inline-flex items-center gap-1.5 min-w-0">
                        <input
                          type="checkbox"
                          checked={selectedBackupKeys.includes(key)}
                          onChange={() => toggleBackupKey(key)}
                          disabled={count === 0}
                          className="accent-teal-700 shrink-0"
                        />
                        <span className={`truncate ${count === 0 ? 'text-slate-400' : 'text-slate-800'}`}>
                          {label}
                        </span>
                      </span>
                      <span className="font-mono text-slate-500 ml-1 shrink-0">{count}</span>
                    </label>
                  );
                })}
              </div>

              <div className="flex flex-wrap items-center gap-4 pt-2 border-t border-slate-100 text-[11px] text-slate-700">
                <label className="inline-flex items-center gap-1.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={preserveIds}
                    onChange={(e) => setPreserveIds(e.target.checked)}
                    className="accent-teal-700"
                  />
                  <span>Preserve original IDs & skip existing (Recommended)</span>
                </label>
                {backupFile.storeProfile && (
                  <label className="inline-flex items-center gap-1.5 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={restoreStoreProfile}
                      onChange={(e) => setRestoreStoreProfile(e.target.checked)}
                      className="accent-teal-700"
                    />
                    <span>Restore store settings & profile</span>
                  </label>
                )}
                {backupFile.localMedia && backupFile.localMedia.backupType === 'nexora_local_media' && (
                  <label className="inline-flex items-center gap-1.5 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={restoreBundledMedia}
                      onChange={(e) => setRestoreBundledMedia(e.target.checked)}
                      className="accent-teal-700"
                    />
                    <span>
                      Restore bundled photos ({backupFile.localMedia.images?.length ?? 0}) & barcodes ({backupFile.localMedia.barcodes?.length ?? 0})
                    </span>
                  </label>
                )}
              </div>

              {restoreProgress && (
                <div className="space-y-1">
                  <div className="flex items-center justify-between text-[11px] text-slate-600">
                    <span>{restoreProgress.label}</span>
                    <span className="font-mono">{restoreProgress.percent}%</span>
                  </div>
                  <div className="w-full h-1.5 bg-slate-200 rounded-full overflow-hidden">
                    <div
                      className="h-full bg-slate-900 transition-all duration-200"
                      style={{ width: `${restoreProgress.percent}%` }}
                    />
                  </div>
                </div>
              )}

              <div className="flex justify-end">
                <button
                  onClick={() => void handleRestoreBackup()}
                  disabled={
                    restoring ||
                    (selectedBackupKeys.length === 0 &&
                      !(restoreStoreProfile && backupFile.storeProfile) &&
                      !(restoreBundledMedia && backupFile.localMedia))
                  }
                  className="px-4 py-2 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 disabled:opacity-50 rounded-lg cursor-pointer"
                >
                  {restoring ? 'Restoring...' : 'Restore Selected Data'}
                </button>
              </div>
            </div>
          )}
        </div>
      </div>

      {pendingBatchApproval && (
        <ApprovalPinModal
          store={store}
          members={members}
          ownerEmail={ownerEmail}
          maker={effectiveMaker}
          branchId={warehouseId}
          actionType="BATCH_IMPORT"
          entityType="batch_import"
          entityId={pendingBatchApproval.entityId}
          entityRef={pendingBatchApproval.entityRef}
          summary={pendingBatchApproval.summary}
          payloadJson={pendingBatchApproval.payloadJson}
          reasons={pendingBatchApproval.reasons}
          severity={pendingBatchApproval.severity}
          diffRows={pendingBatchApproval.diffRows}
          allowInlinePin={true}
          allowQueue={pendingBatchApproval.allowQueue}
          onApprovedByPin={async (checker, reason, checkerNote) => {
            const pending = pendingBatchApproval;
            setImporting(true);
            try {
              const res = await runDirectBatchImport({
                target: pending.target,
                productRows: pending.productRows,
                customerRows: pending.customerRows,
                supplierRows: pending.supplierRows,
              });
              await recordInlinePinApproval({
                store,
                branchId: warehouseId,
                actionType: 'BATCH_IMPORT',
                entityType: 'batch_import',
                entityId: pending.entityId,
                entityRef: pending.entityRef,
                summary: pending.summary,
                payloadJson: pending.pinSummaryPayloadJson,
                reason,
                maker: effectiveMaker,
                checker,
                checkerNote,
                markExecuted: true,
              });
              setImportQueued(false);
              setImportResult(
                pending.target === 'products'
                  ? `Approved by ${checker.name} · Batch import complete: ${res.created} created, ${res.updated} updated, ${res.skipped} skipped.`
                  : `Approved by ${checker.name} · ${pending.target === 'customers' ? 'Customers' : 'Suppliers'} imported: ${res.created} created, ${res.skipped} skipped.`,
              );
              resetParsedImport();
              setPendingBatchApproval(null);
            } finally {
              setImporting(false);
            }
          }}
          onSubmittedToQueue={async () => {
            setImportQueued(true);
            setImportResult(
              `Batch ${pendingBatchApproval.target} import (${pendingBatchApproval.rowCount} rows) submitted to Maker-Checker Approvals Queue.`,
            );
            resetParsedImport();
          }}
          onClose={() => setPendingBatchApproval(null)}
        />
      )}
    </div>
  );
}
