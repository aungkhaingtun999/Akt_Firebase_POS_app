import { useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  FileSpreadsheet,
  Sparkles,
  Upload,
  X,
} from 'lucide-react';
import { formatMoney, todayIsoDate } from '../../lib/format';
import {
  PO_COST_POLICY_LABELS,
  PO_TEMPLATE_HEADERS,
  PO_TEMPLATE_SAMPLE_ROWS,
  buildPoImportPreview,
  type PoCostPolicy,
  type PoDuplicateStrategy,
} from '../../lib/purchaseOrder';
import { downloadXlsxTemplate, parseSpreadsheetFile } from '../../lib/spreadsheetParser';
import { createPoDraft } from '../../services/purchaseOrderService';
import type { ApprovalActor, Product, StoreSettings, Supplier, Warehouse } from '../../types/erp';

interface PoImportModalProps {
  store: StoreSettings;
  suppliers: Supplier[];
  warehouses: Warehouse[];
  products: Product[];
  maker: ApprovalActor;
  onClose: () => void;
  onCreated: (poNumber: string) => void;
}

export function PoImportModal({
  store,
  suppliers,
  warehouses,
  products,
  maker,
  onClose,
  onCreated,
}: PoImportModalProps) {
  const [supplierId, setSupplierId] = useState(suppliers[0]?.id ?? '');
  const [warehouseId, setWarehouseId] = useState(
    warehouses.find((w) => w.isDefault)?.id ?? warehouses[0]?.id ?? 'wh_main',
  );
  const [costPolicy, setCostPolicy] = useState<PoCostPolicy>('wac');
  const [expectedDate, setExpectedDate] = useState(todayIsoDate());
  const [note, setNote] = useState('');
  const [duplicateStrategy, setDuplicateStrategy] = useState<PoDuplicateStrategy>('consolidate');
  const [fileName, setFileName] = useState<string>('');
  const [headers, setHeaders] = useState<string[]>([]);
  const [rows, setRows] = useState<string[][]>([]);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const preview = useMemo(() => {
    if (!headers.length || !rows.length) return null;
    return buildPoImportPreview({
      headers,
      rows,
      catalog: products,
      duplicateStrategy,
    });
  }, [headers, rows, products, duplicateStrategy]);

  const handleFile = async (file?: File | null) => {
    if (!file) return;
    setError(null);
    try {
      const parsed = await parseSpreadsheetFile(file);
      if (!parsed.rows.length) {
        setError('Spreadsheet has headers but zero data rows.');
        return;
      }
      setFileName(file.name);
      setHeaders(parsed.headers);
      setRows(parsed.rows);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to parse spreadsheet.');
    }
  };

  const handleDownloadTemplate = () => {
    downloadXlsxTemplate(
      'PO_Draft_Import_Template.xlsx',
      'PO Draft',
      PO_TEMPLATE_HEADERS,
      PO_TEMPLATE_SAMPLE_ROWS,
    );
  };

  const handleStageDraft = async () => {
    setError(null);
    const supplier = suppliers.find((s) => s.id === supplierId);
    const warehouse = warehouses.find((w) => w.id === warehouseId);
    if (!supplier) {
      setError('Please select a supplier first.');
      return;
    }
    if (!warehouse) {
      setError('Please select a target warehouse.');
      return;
    }
    if (!preview || preview.stagedLines.length === 0) {
      setError('No valid PO lines found to stage.');
      return;
    }
    if (preview.stagedLines.length > 200) {
      setError('Maximum 200 unique lines per Purchase Order.');
      return;
    }

    setSaving(true);
    try {
      const { poNumber } = await createPoDraft({
        storeId: store.id,
        supplier,
        warehouse,
        currency: store.currency,
        items: preview.stagedLines,
        costPolicy,
        sourceType: 'bulk_import',
        importFileName: fileName,
        expectedDate,
        note: note.trim() || undefined,
        maker,
      });
      onCreated(poNumber);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to stage PO draft.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4 backdrop-blur-xs">
      <div className="flex max-h-[92vh] w-full max-w-5xl flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-slate-200 px-6 py-4">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-emerald-50 text-emerald-700">
              <FileSpreadsheet className="h-5 w-5" />
            </div>
            <div>
              <h2 className="text-lg font-bold text-slate-900">Bulk Import PO Draft (Excel / CSV)</h2>
              <p className="text-xs text-slate-500">
                Strict No-Stock-On-Create Guard: imported rows stage a Draft only — inventory is never modified.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-2 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto px-6 py-5 space-y-5">
          {error && (
            <div className="flex items-center gap-2 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700">
              <AlertTriangle className="h-4 w-4 shrink-0" />
              <span>{error}</span>
            </div>
          )}

          {/* Header Metadata */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <label className="block text-xs font-medium text-slate-600">
              Supplier
              <select
                value={supplierId}
                onChange={(e) => setSupplierId(e.target.value)}
                className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900"
              >
                {suppliers.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="block text-xs font-medium text-slate-600">
              Warehouse
              <select
                value={warehouseId}
                onChange={(e) => setWarehouseId(e.target.value)}
                className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900"
              >
                {warehouses.map((w) => (
                  <option key={w.id} value={w.id}>
                    {w.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="block text-xs font-medium text-slate-600">
              Cost Policy on Receipt
              <select
                value={costPolicy}
                onChange={(e) => setCostPolicy(e.target.value as PoCostPolicy)}
                className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900"
              >
                <option value="wac">{PO_COST_POLICY_LABELS.wac}</option>
                <option value="last_cost">{PO_COST_POLICY_LABELS.last_cost}</option>
              </select>
            </label>
            <label className="block text-xs font-medium text-slate-600">
              Expected Delivery Date
              <input
                type="date"
                value={expectedDate}
                onChange={(e) => setExpectedDate(e.target.value)}
                className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900"
              />
            </label>
          </div>

          {/* Upload & Controls */}
          <div className="flex flex-col gap-3 rounded-xl border-2 border-dashed border-slate-300 bg-slate-50/70 p-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="space-y-1">
              <div className="flex items-center gap-2 text-sm font-semibold text-slate-800">
                <Upload className="h-4 w-4 text-emerald-600" />
                <span>{fileName ? `Loaded: ${fileName} (${rows.length} rows)` : 'Upload .xlsx, .xls, or .csv'}</span>
              </div>
              <p className="text-xs text-slate-500">
                Matches Barcode first, then SKU. Pre-stages receipt defaults (received = ordered, cost = ordered, variance = none).
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <select
                value={duplicateStrategy}
                onChange={(e) => setDuplicateStrategy(e.target.value as PoDuplicateStrategy)}
                className="rounded-lg border border-slate-300 bg-white px-2.5 py-2 text-xs font-medium text-slate-700"
                title="How to handle duplicate Barcode/SKU rows"
              >
                <option value="consolidate">Duplicates: Consolidate Qty</option>
                <option value="skip">Duplicates: Skip Repeat Rows</option>
              </select>
              <button
                type="button"
                onClick={handleDownloadTemplate}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50"
              >
                <Download className="h-3.5 w-3.5" />
                Template
              </button>
              <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-2 text-xs font-semibold text-white hover:bg-emerald-700">
                <Upload className="h-3.5 w-3.5" />
                Choose File
                <input
                  type="file"
                  accept=".xlsx,.xls,.csv"
                  className="hidden"
                  onChange={(e) => {
                    void handleFile(e.target.files?.[0]);
                    e.target.value = '';
                  }}
                />
              </label>
            </div>
          </div>

          <label className="block text-xs font-medium text-slate-600">
            Internal Draft Note (Optional)
            <input
              type="text"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="e.g. Monthly restock order from distributor price sheet"
              className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900"
            />
          </label>

          {/* Preview Summary & Table */}
          {preview && (
            <div className="space-y-3">
              <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-5">
                <div className="rounded-xl border border-slate-200 bg-white px-3 py-2">
                  <div className="text-[11px] font-medium text-slate-500">Matched Catalog</div>
                  <div className="text-lg font-bold text-emerald-700">{preview.matchedCount}</div>
                </div>
                <div className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2">
                  <div className="text-[11px] font-medium text-amber-700">New Product Flag</div>
                  <div className="text-lg font-bold text-amber-800">{preview.newProductCount}</div>
                </div>
                <div className="rounded-xl border border-indigo-200 bg-indigo-50 px-3 py-2">
                  <div className="text-[11px] font-medium text-indigo-700">Duplicates ({duplicateStrategy})</div>
                  <div className="text-lg font-bold text-indigo-800">{preview.duplicateCount}</div>
                </div>
                <div className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-2">
                  <div className="text-[11px] font-medium text-rose-700">Invalid Rows</div>
                  <div className="text-lg font-bold text-rose-800">{preview.errorCount}</div>
                </div>
                <div className="rounded-xl border border-slate-200 bg-slate-900 px-3 py-2 text-white">
                  <div className="text-[11px] font-medium text-slate-300">Staged PO Total</div>
                  <div className="text-base font-bold">{formatMoney(preview.orderedTotal, store.currency)}</div>
                </div>
              </div>

              {preview.newProductCount > 0 && (
                <div className="flex items-start gap-2 rounded-xl border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-800">
                  <Sparkles className="mt-0.5 h-4 w-4 shrink-0" />
                  <span>
                    <strong>{preview.newProductCount} item(s)</strong> were not found by barcode or SKU and are flagged{' '}
                    <strong>New Product</strong>. They remain inside the PO Draft & GRN documents but will not mutate stock until created in the Product Catalog.
                  </span>
                </div>
              )}

              <div className="max-h-72 overflow-auto rounded-xl border border-slate-200">
                <table className="w-full text-left text-xs">
                  <thead className="sticky top-0 bg-slate-100 text-[11px] font-semibold uppercase text-slate-600">
                    <tr>
                      <th className="px-3 py-2">Row</th>
                      <th className="px-3 py-2">Barcode / SKU</th>
                      <th className="px-3 py-2">Product</th>
                      <th className="px-3 py-2 text-right">Ordered = Staged Rcv</th>
                      <th className="px-3 py-2 text-right">Unit Cost</th>
                      <th className="px-3 py-2">Match / Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {preview.rawRows.map((r) => (
                      <tr key={r.rowIndex} className={r.error ? 'bg-rose-50/70' : r.isDuplicate ? 'bg-indigo-50/40' : ''}>
                        <td className="px-3 py-2 font-mono text-slate-500">#{r.rowIndex}</td>
                        <td className="px-3 py-2 font-mono text-slate-700">
                          <div>{r.barcode || '—'}</div>
                          <div className="text-[11px] text-slate-500">{r.sku}</div>
                        </td>
                        <td className="px-3 py-2 font-medium text-slate-900">
                          {r.productName}
                          {r.batchNo && <span className="ml-1.5 text-[11px] text-slate-500">Batch: {r.batchNo}</span>}
                        </td>
                        <td className="px-3 py-2 text-right font-semibold text-slate-900">
                          {r.orderedQty} {r.unit}
                        </td>
                        <td className="px-3 py-2 text-right text-slate-700">
                          {formatMoney(r.unitCostOrdered, store.currency)}
                        </td>
                        <td className="px-3 py-2">
                          {r.error ? (
                            <span className="font-semibold text-rose-700">{r.error}</span>
                          ) : r.isDuplicate ? (
                            <span className="rounded bg-indigo-100 px-1.5 py-0.5 text-[11px] font-semibold text-indigo-700">
                              Duplicate of #{r.duplicateOfRow} ({duplicateStrategy})
                            </span>
                          ) : r.isNewProduct ? (
                            <span className="rounded bg-amber-100 px-1.5 py-0.5 text-[11px] font-semibold text-amber-800">
                              New Product
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1 rounded bg-emerald-100 px-1.5 py-0.5 text-[11px] font-semibold text-emerald-800">
                              <CheckCircle2 className="h-3 w-3" />
                              Matched
                            </span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between border-t border-slate-200 bg-slate-50 px-6 py-4">
          <div className="text-xs text-slate-500">
            {preview
              ? `${preview.stagedLines.length} unique line(s) staged · Zero stock changes on import`
              : 'Upload a spreadsheet to preview matches'}
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={saving || !preview || preview.stagedLines.length === 0}
              onClick={() => void handleStageDraft()}
              className="inline-flex items-center gap-2 rounded-lg bg-emerald-600 px-4 py-2 text-sm font-semibold text-white hover:bg-emerald-700 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {saving ? 'Staging Draft...' : `Stage PO Draft (${preview?.stagedLines.length ?? 0} lines)`}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
