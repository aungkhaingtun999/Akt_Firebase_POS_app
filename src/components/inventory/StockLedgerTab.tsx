import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowDownRight,
  ArrowUpRight,
  CheckCircle2,
  Download,
  RefreshCw,
  Search,
  User,
  Warehouse as WarehouseIcon,
} from 'lucide-react';
import { formatMoney, formatNumber, formatTimestamp } from '../../lib/format';
import { buildProductStockLedger, roundQty } from '../../lib/stockLedger';
import { fetchProductFullStockAudit } from '../../services/erpService';
import type {
  AuditLog,
  InventoryMovement,
  MovementType,
  Product,
  StoreSettings,
  Warehouse,
} from '../../types/erp';

interface StockLedgerTabProps {
  store: StoreSettings;
  products: Product[];
  warehouses: Warehouse[];
  movements: InventoryMovement[];
  auditLogs: AuditLog[];
  initialProductId?: string;
}

const MOVEMENT_TYPE_OPTIONS: { value: 'all' | MovementType; label: string }[] = [
  { value: 'all', label: 'All Types' },
  { value: 'opening', label: 'Opening Balance' },
  { value: 'purchase', label: 'Purchase In' },
  { value: 'sale', label: 'Sale Out' },
  { value: 'refund', label: 'Refund In' },
  { value: 'void_restock', label: 'Void Restock' },
  { value: 'adjustment_in', label: 'Adjustment In' },
  { value: 'adjustment_out', label: 'Adjustment Out' },
  { value: 'transfer_out', label: 'Transfer Out' },
  { value: 'transfer_in', label: 'Transfer In' },
];

const MOVEMENT_BADGE: Record<MovementType, string> = {
  opening: 'bg-slate-100 text-slate-700 border-slate-200',
  purchase: 'bg-teal-50 text-teal-800 border-teal-200',
  sale: 'bg-blue-50 text-blue-800 border-blue-200',
  refund: 'bg-amber-50 text-amber-800 border-amber-200',
  void_restock: 'bg-indigo-50 text-indigo-800 border-indigo-200',
  adjustment_in: 'bg-emerald-50 text-emerald-800 border-emerald-200',
  adjustment_out: 'bg-red-50 text-red-800 border-red-200',
  transfer_out: 'bg-sky-50 text-sky-800 border-sky-200',
  transfer_in: 'bg-cyan-50 text-cyan-800 border-cyan-200',
};

function escapeCsvCell(value: string | number): string {
  const str = String(value ?? '');
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function StockLedgerTab({
  store,
  products,
  warehouses,
  movements,
  auditLogs,
  initialProductId,
}: StockLedgerTabProps) {
  const [selectedProductId, setSelectedProductId] = useState<string>(
    initialProductId || products[0]?.id || '',
  );
  const [warehouseId, setWarehouseId] = useState<string>('all');
  const [typeFilter, setTypeFilter] = useState<'all' | MovementType>('all');
  const [dateFrom, setDateFrom] = useState<string>('');
  const [dateTo, setDateTo] = useState<string>('');
  const [search, setSearch] = useState<string>('');

  const [liveMovements, setLiveMovements] = useState<InventoryMovement[] | null>(null);
  const [liveProductStock, setLiveProductStock] = useState<number | null>(null);
  const [loadingLive, setLoadingLive] = useState<boolean>(false);
  const [isFromServer, setIsFromServer] = useState<boolean>(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    if (initialProductId && products.some((p) => p.id === initialProductId)) {
      setSelectedProductId(initialProductId);
    }
  }, [initialProductId, products]);

  useEffect(() => {
    if (!selectedProductId && products[0]?.id) {
      setSelectedProductId(products[0].id);
    }
  }, [products, selectedProductId]);

  const selectedProduct = useMemo(
    () => products.find((p) => p.id === selectedProductId) ?? null,
    [products, selectedProductId],
  );

  const loadFullLedger = useCallback(
    async (prodId: string) => {
      if (!prodId) return;
      setLoadingLive(true);
      setLoadError(null);
      try {
        const res = await fetchProductFullStockAudit(store.id, prodId);
        setLiveMovements(res.movements);
        setLiveProductStock(
          res.product ? roundQty(Math.max(0, Number(res.product.stock) || 0)) : null,
        );
        setIsFromServer(res.fromServer);
      } catch (err) {
        setLoadError(
          err instanceof Error ? err.message : 'Unable to fetch full ledger from server.',
        );
        setLiveMovements(null);
        setLiveProductStock(null);
        setIsFromServer(false);
      } finally {
        setLoadingLive(false);
      }
    },
    [store.id],
  );

  useEffect(() => {
    if (selectedProductId) {
      setLiveMovements(null);
      setLiveProductStock(null);
      void loadFullLedger(selectedProductId);
    }
  }, [selectedProductId, loadFullLedger]);

  const effectiveMovements = useMemo(() => {
    if (liveMovements) return liveMovements;
    return movements.filter((m) => m.productId === selectedProductId);
  }, [liveMovements, movements, selectedProductId]);

  const ledger = useMemo(() => {
    if (!selectedProductId) {
      return {
        openingBalance: 0,
        totalIn: 0,
        totalOut: 0,
        closingBalance: 0,
        ledgerNetAll: 0,
        rows: [],
        hasDateFilter: false,
        hasWarehouseFilter: false,
      };
    }
    return buildProductStockLedger({
      productId: selectedProductId,
      movements: effectiveMovements,
      auditLogs,
      warehouses,
      warehouseId,
      typeFilter,
      dateFrom,
      dateTo,
      search,
    });
  }, [
    selectedProductId,
    effectiveMovements,
    auditLogs,
    warehouses,
    warehouseId,
    typeFilter,
    dateFrom,
    dateTo,
    search,
  ]);

  const productStock =
    liveProductStock !== null
      ? liveProductStock
      : roundQty(Math.max(0, Number(selectedProduct?.stock) || 0));
  const netDelta = roundQty(productStock - ledger.ledgerNetAll);
  const isLedgerMatched = Math.abs(netDelta) <= 0.000001;

  const handleExportCsv = () => {
    if (!selectedProduct) return;
    const headers = [
      'Date',
      'Reference',
      'Type',
      'Warehouse',
      'Staff / User',
      'Stock In',
      'Stock Out',
      'Running Balance',
      'Unit Cost',
      'Line Value',
      'Note',
    ];
    const lines: string[] = [headers.map(escapeCsvCell).join(',')];
    if (dateFrom) {
      lines.push(
        [
          dateFrom,
          'OPENING',
          'opening_balance',
          warehouseId === 'all' ? 'All Warehouses' : warehouseId,
          'System',
          '',
          '',
          ledger.openingBalance,
          '',
          '',
          'Opening balance prior to selected period',
        ]
          .map(escapeCsvCell)
          .join(','),
      );
    }
    for (const row of ledger.rows) {
      lines.push(
        [
          formatTimestamp(row.createdAtMs),
          row.refNo,
          row.type,
          row.warehouseName,
          row.staffLabel,
          row.qtyIn || '',
          row.qtyOut || '',
          row.runningBalance,
          row.unitCost,
          row.lineValue,
          row.note,
        ]
          .map(escapeCsvCell)
          .join(','),
      );
    }
    const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `stock-ledger-${selectedProduct.sku || selectedProduct.id}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const resetFilters = () => {
    setWarehouseId('all');
    setTypeFilter('all');
    setDateFrom('');
    setDateTo('');
    setSearch('');
  };

  if (products.length === 0) {
    return (
      <div className="py-12 text-center text-xs text-slate-500">
        Add products first to view per-product Stock Ledger history.
      </div>
    );
  }

  return (
    <div className="p-4 sm:p-5 space-y-4">
      {/* Toolbar */}
      <div className="grid grid-cols-1 md:grid-cols-12 gap-2.5 items-end">
        <div className="md:col-span-4">
          <label className="block text-[11px] font-medium text-slate-600 mb-1">
            Product
          </label>
          <select
            value={selectedProductId}
            onChange={(e) => setSelectedProductId(e.target.value)}
            className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:border-teal-700"
          >
            {products.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name} ({p.sku}) · Stock: {formatNumber(p.stock)}
              </option>
            ))}
          </select>
        </div>

        <div className="md:col-span-2">
          <label className="block text-[11px] font-medium text-slate-600 mb-1">
            Warehouse
          </label>
          <select
            value={warehouseId}
            onChange={(e) => setWarehouseId(e.target.value)}
            className="w-full px-2.5 py-2 text-xs bg-slate-50 border border-slate-200 rounded-lg"
          >
            <option value="all">All Warehouses</option>
            {warehouses.map((w) => (
              <option key={w.id} value={w.id}>
                {w.name}
              </option>
            ))}
          </select>
        </div>

        <div className="md:col-span-2">
          <label className="block text-[11px] font-medium text-slate-600 mb-1">
            Movement Type
          </label>
          <select
            value={typeFilter}
            onChange={(e) => setTypeFilter(e.target.value as 'all' | MovementType)}
            className="w-full px-2.5 py-2 text-xs bg-slate-50 border border-slate-200 rounded-lg"
          >
            {MOVEMENT_TYPE_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        </div>

        <div className="md:col-span-2">
          <label className="block text-[11px] font-medium text-slate-600 mb-1">
            From Date
          </label>
          <input
            type="date"
            value={dateFrom}
            onChange={(e) => setDateFrom(e.target.value)}
            className="w-full px-2.5 py-2 text-xs font-mono bg-slate-50 border border-slate-200 rounded-lg"
          />
        </div>

        <div className="md:col-span-2">
          <label className="block text-[11px] font-medium text-slate-600 mb-1">
            To Date
          </label>
          <input
            type="date"
            value={dateTo}
            onChange={(e) => setDateTo(e.target.value)}
            className="w-full px-2.5 py-2 text-xs font-mono bg-slate-50 border border-slate-200 rounded-lg"
          />
        </div>
      </div>

      {/* Search & Actions row */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="relative flex-1 min-w-[200px] max-w-sm">
          <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Filter ref, staff, warehouse, note..."
            className="w-full pl-8 pr-3 py-1.5 text-xs bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:border-teal-700"
          />
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span
            className={`inline-flex items-center gap-1 px-2 py-1 text-[10px] font-medium rounded border ${
              isFromServer
                ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                : 'bg-slate-50 text-slate-600 border-slate-200'
            }`}
          >
            {isFromServer ? 'Full Server History' : 'Local Snapshot'}
          </span>
          {(warehouseId !== 'all' || typeFilter !== 'all' || dateFrom || dateTo || search) && (
            <button
              type="button"
              onClick={resetFilters}
              className="px-2.5 py-1.5 text-[11px] font-medium text-slate-600 hover:text-slate-900 bg-white border border-slate-200 rounded-lg cursor-pointer"
            >
              Reset
            </button>
          )}
          <button
            type="button"
            disabled={loadingLive}
            onClick={() => void loadFullLedger(selectedProductId)}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-[11px] font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 disabled:opacity-50 rounded-lg cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loadingLive ? 'animate-spin' : ''}`} />
            <span>Refresh Live</span>
          </button>
          <button
            type="button"
            onClick={handleExportCsv}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-[11px] font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-lg cursor-pointer"
          >
            <Download className="w-3.5 h-3.5" />
            <span>Export CSV</span>
          </button>
        </div>
      </div>

      {loadError && (
        <div className="px-3 py-2 text-[11px] bg-amber-50 border border-amber-200 text-amber-800 rounded-lg flex items-center gap-2">
          <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
          <span>{loadError} (Showing cached movements.)</span>
        </div>
      )}

      {/* KPI Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-5 gap-3">
        <div className="bg-slate-50 border border-slate-200 rounded-lg p-3">
          <div className="text-[11px] text-slate-500">Opening Balance</div>
          <div className="text-lg font-semibold font-mono tabular-nums text-slate-900 mt-0.5">
            {formatNumber(ledger.openingBalance)}
          </div>
          <div className="text-[10px] text-slate-400">
            {dateFrom ? `Before ${dateFrom}` : 'Start of ledger'}
          </div>
        </div>
        <div className="bg-emerald-50/60 border border-emerald-200 rounded-lg p-3">
          <div className="text-[11px] text-emerald-700">Stock In (+)</div>
          <div className="text-lg font-semibold font-mono tabular-nums text-emerald-800 mt-0.5">
            +{formatNumber(ledger.totalIn)}
          </div>
          <div className="text-[10px] text-emerald-700/80">
            {ledger.rows.filter((r) => r.qtyIn > 0).length} entries
          </div>
        </div>
        <div className="bg-red-50/60 border border-red-200 rounded-lg p-3">
          <div className="text-[11px] text-red-700">Stock Out (-)</div>
          <div className="text-lg font-semibold font-mono tabular-nums text-red-800 mt-0.5">
            -{formatNumber(ledger.totalOut)}
          </div>
          <div className="text-[10px] text-red-700/80">
            {ledger.rows.filter((r) => r.qtyOut > 0).length} entries
          </div>
        </div>
        <div className="bg-slate-50 border border-slate-200 rounded-lg p-3">
          <div className="text-[11px] text-slate-500">Closing Balance</div>
          <div className="text-lg font-semibold font-mono tabular-nums text-slate-900 mt-0.5">
            {formatNumber(ledger.closingBalance)}
          </div>
          <div className="text-[10px] text-slate-400">
            {selectedProduct?.unit || 'units'}
          </div>
        </div>
        <div
          className={`border rounded-lg p-3 col-span-2 lg:col-span-1 ${
            isLedgerMatched
              ? 'bg-emerald-50/50 border-emerald-200'
              : 'bg-amber-50/70 border-amber-200'
          }`}
        >
          <div className="flex items-center justify-between gap-1 text-[11px] text-slate-600">
            <span>Product Stock</span>
            {isLedgerMatched ? (
              <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
            ) : (
              <AlertTriangle className="w-3.5 h-3.5 text-amber-600 shrink-0" />
            )}
          </div>
          <div className="text-lg font-semibold font-mono tabular-nums text-slate-900 mt-0.5">
            {formatNumber(productStock)}
          </div>
          <div
            className={`text-[10px] font-medium ${
              isLedgerMatched ? 'text-emerald-700' : 'text-amber-800'
            }`}
          >
            {isLedgerMatched
              ? 'Matches Ledger Net'
              : `Ledger diff: ${netDelta > 0 ? `+${netDelta}` : netDelta}`}
          </div>
        </div>
      </div>

      {/* Ledger Table */}
      <div className="border border-slate-200 rounded-lg overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50 text-[11px] font-medium text-slate-500">
                <th className="text-left px-3 py-2.5 whitespace-nowrap">Date</th>
                <th className="text-left px-3 py-2.5 whitespace-nowrap">Reference</th>
                <th className="text-left px-3 py-2.5 whitespace-nowrap">Type</th>
                <th className="text-left px-3 py-2.5 whitespace-nowrap">Warehouse</th>
                <th className="text-left px-3 py-2.5 whitespace-nowrap">User / Staff</th>
                <th className="text-right px-3 py-2.5 whitespace-nowrap">In (+)</th>
                <th className="text-right px-3 py-2.5 whitespace-nowrap">Out (-)</th>
                <th className="text-right px-3 py-2.5 whitespace-nowrap">Balance</th>
                <th className="text-right px-3 py-2.5 whitespace-nowrap">Unit Cost</th>
                <th className="text-left px-3 py-2.5">Note</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-xs">
              {dateFrom && (
                <tr className="bg-slate-50/70">
                  <td className="px-3 py-2 font-mono text-[11px] text-slate-500 whitespace-nowrap">
                    {dateFrom}
                  </td>
                  <td className="px-3 py-2 font-mono text-[11px] text-slate-500">OPENING</td>
                  <td className="px-3 py-2">
                    <span className="inline-block px-1.5 py-0.5 text-[10px] font-medium bg-slate-100 text-slate-700 border border-slate-200 rounded">
                      opening balance
                    </span>
                  </td>
                  <td className="px-3 py-2 text-slate-500">
                    {warehouseId === 'all'
                      ? 'All'
                      : warehouses.find((w) => w.id === warehouseId)?.name || warehouseId}
                  </td>
                  <td className="px-3 py-2 text-slate-400">System</td>
                  <td className="px-3 py-2 text-right text-slate-300">—</td>
                  <td className="px-3 py-2 text-right text-slate-300">—</td>
                  <td className="px-3 py-2 text-right font-mono font-semibold tabular-nums text-slate-900">
                    {formatNumber(ledger.openingBalance)}
                  </td>
                  <td className="px-3 py-2 text-right text-slate-300">—</td>
                  <td className="px-3 py-2 text-slate-500 italic">
                    Carried forward prior to {dateFrom}
                  </td>
                </tr>
              )}
              {ledger.rows.length === 0 ? (
                <tr>
                  <td colSpan={10} className="py-12 text-center text-xs text-slate-500">
                    {loadingLive
                      ? 'Loading complete ledger history from server...'
                      : 'No stock movements match the selected filters.'}
                  </td>
                </tr>
              ) : (
                ledger.rows.map((row) => {
                  const hasSnapshotMismatch =
                    !ledger.hasWarehouseFilter &&
                    row.recordedBalanceAfter !== undefined &&
                    Math.abs(row.recordedBalanceAfter - row.runningBalance) > 0.000001;
                  return (
                    <tr key={row.id} className="hover:bg-slate-50/70">
                      <td className="px-3 py-2 text-[11px] text-slate-500 tabular-nums whitespace-nowrap">
                        {formatTimestamp(row.createdAtMs)}
                      </td>
                      <td className="px-3 py-2 font-mono text-[11px] text-slate-700 whitespace-nowrap">
                        {row.refNo}
                      </td>
                      <td className="px-3 py-2 whitespace-nowrap">
                        <span
                          className={`inline-block px-1.5 py-0.5 text-[10px] font-medium capitalize border rounded ${
                            MOVEMENT_BADGE[row.type] || 'bg-slate-100 text-slate-700 border-slate-200'
                          }`}
                        >
                          {row.type.replace('_', ' ')}
                        </span>
                      </td>
                      <td className="px-3 py-2 text-[11px] text-slate-600 whitespace-nowrap">
                        <span className="inline-flex items-center gap-1">
                          <WarehouseIcon className="w-3 h-3 text-slate-400 shrink-0" />
                          <span>{row.warehouseName}</span>
                        </span>
                      </td>
                      <td className="px-3 py-2 text-[11px] text-slate-600 whitespace-nowrap">
                        <span className="inline-flex items-center gap-1 max-w-[160px] truncate" title={row.staffLabel}>
                          <User className="w-3 h-3 text-slate-400 shrink-0" />
                          <span className="truncate">{row.staffLabel}</span>
                        </span>
                      </td>
                      <td className="px-3 py-2 text-right font-mono tabular-nums font-medium text-emerald-700 whitespace-nowrap">
                        {row.qtyIn > 0 ? (
                          <span className="inline-flex items-center gap-0.5">
                            <ArrowUpRight className="w-3 h-3" />+{formatNumber(row.qtyIn)}
                          </span>
                        ) : (
                          <span className="text-slate-300">—</span>
                        )}
                      </td>
                      <td className="px-3 py-2 text-right font-mono tabular-nums font-medium text-red-700 whitespace-nowrap">
                        {row.qtyOut > 0 ? (
                          <span className="inline-flex items-center gap-0.5">
                            <ArrowDownRight className="w-3 h-3" />-{formatNumber(row.qtyOut)}
                          </span>
                        ) : (
                          <span className="text-slate-300">—</span>
                        )}
                      </td>
                      <td className="px-3 py-2 text-right font-mono tabular-nums font-semibold text-slate-900 whitespace-nowrap">
                        <div>{formatNumber(row.runningBalance)}</div>
                        {hasSnapshotMismatch && (
                          <div
                            className="text-[9px] font-normal text-amber-700"
                            title="Recorded balance snapshot at transaction time differed from cumulative ledger balance"
                          >
                            snap: {formatNumber(row.recordedBalanceAfter!)}
                          </div>
                        )}
                      </td>
                      <td className="px-3 py-2 text-right font-mono text-[11px] tabular-nums text-slate-600 whitespace-nowrap">
                        {formatMoney(row.unitCost, store.currency)}
                      </td>
                      <td className="px-3 py-2 text-[11px] text-slate-500 max-w-[220px] truncate" title={row.note}>
                        {row.note || '—'}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
