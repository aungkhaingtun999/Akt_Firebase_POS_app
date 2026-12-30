import { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeftRight,
  ArrowRight,
  CheckCircle2,
  Clock,
  Download,
  Eye,
  Package,
  Plus,
  Search,
  Send,
  ShieldAlert,
  Trash2,
  Truck,
  X,
  XCircle,
} from 'lucide-react';
import { formatMoney, formatNumber, formatTimestamp } from '../lib/format';
import {
  buildStockTransfersCsv,
  buildWarehouseBalancesCsv,
  computeWarehouseStockBalances,
  getAvailableWarehouseQty,
} from '../lib/stockTransfer';
import { isManagerUpRole } from '../lib/rbac';
import {
  cancelStockTransfer,
  createStockTransferDraft,
  dispatchStockTransfer,
  fetchTransferItems,
  receiveStockTransfer,
  submitStockTransferForApproval,
} from '../services/stockTransferService';
import type {
  ApprovalActor,
  EffectiveRole,
  FifoLot,
  InventoryMovement,
  Product,
  StockTransfer,
  StockTransferItem,
  StockTransferStatus,
  StoreSettings,
  TransferReceiveLine,
  Warehouse,
} from '../types/erp';

interface StockTransfersViewProps {
  store: StoreSettings;
  warehouses: Warehouse[];
  products: Product[];
  fifoLots: FifoLot[];
  movements: InventoryMovement[];
  stockTransfers: StockTransfer[];
  actor: ApprovalActor;
  effectiveRole: EffectiveRole;
  onOpenApprovals: () => void;
}

type ActiveTab = 'transfers' | 'balances' | 'ledger';

const STATUS_BADGE: Record<StockTransferStatus, { label: string; cls: string }> = {
  draft: { label: 'Draft', cls: 'bg-slate-100 text-slate-700 border-slate-200' },
  pending_approval: { label: 'Pending Approval', cls: 'bg-amber-50 text-amber-800 border-amber-200' },
  in_transit: { label: 'In-Transit', cls: 'bg-sky-50 text-sky-800 border-sky-200' },
  partially_received: { label: 'Received (Partial)', cls: 'bg-orange-50 text-orange-800 border-orange-200' },
  received: { label: 'Received', cls: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
  cancelled: { label: 'Cancelled', cls: 'bg-red-50 text-red-700 border-red-200' },
};

function downloadCsv(filename: string, csvContent: string) {
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

interface DraftLine {
  productId: string;
  sourceLotId: string;
  qty: string;
}

export function StockTransfersView({
  store,
  warehouses,
  products,
  fifoLots,
  movements,
  stockTransfers,
  actor,
  effectiveRole,
  onOpenApprovals,
}: StockTransfersViewProps) {
  const canMutate = effectiveRole !== 'viewer' && effectiveRole !== 'cashier';
  const canOverrideDispatch = isManagerUpRole(effectiveRole);
  const stockMethod = store.stockMethod ?? 'FIFO';

  const activeWarehouses = useMemo(
    () => warehouses.filter((w) => w.isActive !== false),
    [warehouses],
  );
  const activeProducts = useMemo(() => products.filter((p) => p.isActive), [products]);

  const [tab, setTab] = useState<ActiveTab>('transfers');
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | StockTransferStatus>('all');
  const [warehouseFilter, setWarehouseFilter] = useState<string>('all');
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; msg: string } | null>(null);
  const [busy, setBusy] = useState(false);

  // Create Draft Modal
  const [showCreate, setShowCreate] = useState(false);
  const [srcWhId, setSrcWhId] = useState(activeWarehouses[0]?.id ?? '');
  const [dstWhId, setDstWhId] = useState(activeWarehouses[1]?.id ?? '');
  const [draftNote, setDraftNote] = useState('');
  const [draftLines, setDraftLines] = useState<DraftLine[]>([
    { productId: '', sourceLotId: '', qty: '1' },
  ]);

  // Detail / Workflow Modal
  const [selectedTransfer, setSelectedTransfer] = useState<StockTransfer | null>(null);
  const [selectedItems, setSelectedItems] = useState<StockTransferItem[]>([]);
  const [loadingItems, setLoadingItems] = useState(false);
  const [actionMode, setActionMode] = useState<'view' | 'receive' | 'cancel' | 'dispatch'>('view');
  const [receiveInputs, setReceiveInputs] = useState<Record<string, { receivedQty: string; damagedQty: string; note: string }>>({});
  const [cancelReason, setCancelReason] = useState('');
  const [overrideReason, setOverrideReason] = useState('');

  useEffect(() => {
    if (!srcWhId && activeWarehouses[0]?.id) setSrcWhId(activeWarehouses[0].id);
    if ((!dstWhId || dstWhId === srcWhId) && activeWarehouses.length > 1) {
      const alt = activeWarehouses.find((w) => w.id !== (srcWhId || activeWarehouses[0]?.id));
      if (alt) setDstWhId(alt.id);
    }
  }, [activeWarehouses, srcWhId, dstWhId]);

  const showToast = (type: 'ok' | 'err', msg: string) => {
    setFeedback({ type, msg });
  };

  const kpis = useMemo(() => {
    let drafts = 0;
    let pending = 0;
    let inTransit = 0;
    let discrepancies = 0;
    for (const tr of stockTransfers) {
      if (tr.status === 'draft') drafts += 1;
      else if (tr.status === 'pending_approval') pending += 1;
      else if (tr.status === 'in_transit') inTransit += 1;
      if (tr.status === 'partially_received' || tr.totalDamagedQty > 0) discrepancies += 1;
    }
    return { drafts, pending, inTransit, discrepancies };
  }, [stockTransfers]);

  const filteredTransfers = useMemo(() => {
    const q = search.trim().toLowerCase();
    return stockTransfers.filter((tr) => {
      if (statusFilter !== 'all' && tr.status !== statusFilter) return false;
      if (
        warehouseFilter !== 'all' &&
        tr.sourceWarehouseId !== warehouseFilter &&
        tr.destinationWarehouseId !== warehouseFilter
      ) {
        return false;
      }
      if (!q) return true;
      return (
        tr.transferNo.toLowerCase().includes(q) ||
        tr.sourceWarehouseName.toLowerCase().includes(q) ||
        tr.destinationWarehouseName.toLowerCase().includes(q) ||
        (tr.makerName || '').toLowerCase().includes(q)
      );
    });
  }, [stockTransfers, statusFilter, warehouseFilter, search]);

  const warehouseBalances = useMemo(
    () => computeWarehouseStockBalances(fifoLots, products, warehouses, warehouseFilter),
    [fifoLots, products, warehouses, warehouseFilter],
  );

  const filteredBalances = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return warehouseBalances;
    return warehouseBalances.filter(
      (b) =>
        b.productName.toLowerCase().includes(q) ||
        b.sku.toLowerCase().includes(q) ||
        b.warehouseName.toLowerCase().includes(q),
    );
  }, [warehouseBalances, search]);

  const transferMovements = useMemo(() => {
    const q = search.trim().toLowerCase();
    return movements.filter((m) => {
      const isTransferRelated =
        m.type === 'transfer_out' ||
        m.type === 'transfer_in' ||
        (m.type === 'adjustment_out' && (m.refNo || '').startsWith('TRF-'));
      if (!isTransferRelated) return false;
      if (warehouseFilter !== 'all' && m.warehouseId !== warehouseFilter) return false;
      if (!q) return true;
      return (
        (m.refNo || '').toLowerCase().includes(q) ||
        m.productName.toLowerCase().includes(q) ||
        (m.note || '').toLowerCase().includes(q)
      );
    });
  }, [movements, warehouseFilter, search]);

  const whNameById = useMemo(() => new Map(warehouses.map((w) => [w.id, w.name])), [warehouses]);

  const openTransfer = async (tr: StockTransfer, initialMode: typeof actionMode = 'view') => {
    setSelectedTransfer(tr);
    setActionMode(initialMode);
    setCancelReason('');
    setOverrideReason('');
    setLoadingItems(true);
    setSelectedItems([]);
    try {
      const items = await fetchTransferItems(store.id, tr.id);
      setSelectedItems(items);
      const nextInputs: Record<string, { receivedQty: string; damagedQty: string; note: string }> = {};
      for (const it of items) {
        nextInputs[it.id] = {
          receivedQty: String(it.dispatchedQty || it.requestedQty),
          damagedQty: '0',
          note: '',
        };
      }
      setReceiveInputs(nextInputs);
    } catch (err) {
      showToast('err', err instanceof Error ? err.message : 'Failed to load transfer items.');
    } finally {
      setLoadingItems(false);
    }
  };

  const handleCreateDraft = async () => {
    setBusy(true);
    setFeedback(null);
    try {
      const parsedLines = draftLines
        .filter((l) => l.productId.trim())
        .map((l) => ({
          productId: l.productId,
          sourceLotId: l.sourceLotId || undefined,
          requestedQty: Math.floor(Number(l.qty) || 0),
        }));
      await createStockTransferDraft({
        storeId: store.id,
        sourceWarehouseId: srcWhId,
        destinationWarehouseId: dstWhId,
        warehouses,
        products,
        fifoLots,
        lines: parsedLines,
        stockMethod,
        note: draftNote,
        actor,
      });
      setShowCreate(false);
      setDraftNote('');
      setDraftLines([{ productId: '', sourceLotId: '', qty: '1' }]);
      showToast('ok', 'Draft stock transfer created. Zero stock has been moved yet.');
    } catch (err) {
      showToast('err', err instanceof Error ? err.message : 'Failed to create draft transfer.');
    } finally {
      setBusy(false);
    }
  };

  const handleSubmitApproval = async () => {
    if (!selectedTransfer) return;
    setBusy(true);
    setFeedback(null);
    try {
      await submitStockTransferForApproval({
        storeId: store.id,
        transfer: selectedTransfer,
        items: selectedItems,
        actor,
      });
      setSelectedTransfer(null);
      showToast('ok', `Transfer ${selectedTransfer.transferNo} submitted to Approvals queue.`);
    } catch (err) {
      showToast('err', err instanceof Error ? err.message : 'Failed to submit for approval.');
    } finally {
      setBusy(false);
    }
  };

  const handleDirectDispatch = async () => {
    if (!selectedTransfer) return;
    setBusy(true);
    setFeedback(null);
    try {
      const isSelf = selectedTransfer.makerUserId === actor.userId;
      await dispatchStockTransfer({
        storeId: store.id,
        transfer: selectedTransfer,
        items: selectedItems,
        fifoLots,
        stockMethod,
        checker: actor,
        adminOverride: isSelf && canOverrideDispatch,
        overrideReason: isSelf ? overrideReason : undefined,
      });
      setSelectedTransfer(null);
      showToast('ok', `Transfer ${selectedTransfer.transferNo} dispatched (In-Transit). Source FIFO lots deducted.`);
    } catch (err) {
      showToast('err', err instanceof Error ? err.message : 'Failed to dispatch transfer.');
    } finally {
      setBusy(false);
    }
  };

  const handleReceive = async () => {
    if (!selectedTransfer) return;
    setBusy(true);
    setFeedback(null);
    try {
      const receiveLines: TransferReceiveLine[] = selectedItems.map((it) => {
        const inp = receiveInputs[it.id] ?? { receivedQty: String(it.dispatchedQty), damagedQty: '0', note: '' };
        return {
          itemId: it.id,
          productId: it.productId,
          receivedQty: Math.floor(Number(inp.receivedQty) || 0),
          damagedQty: Math.floor(Number(inp.damagedQty) || 0),
          discrepancyNote: inp.note,
        };
      });
      const res = await receiveStockTransfer({
        storeId: store.id,
        transfer: selectedTransfer,
        items: selectedItems,
        receiveLines,
        actor,
      });
      setSelectedTransfer(null);
      showToast(
        'ok',
        res.finalStatus === 'partially_received'
          ? `Received ${res.totalReceivedQty} unit(s) with ${res.totalLostQty} lost/damaged recorded.`
          : `All ${res.totalReceivedQty} unit(s) received into destination warehouse with FIFO cost preserved.`,
      );
    } catch (err) {
      showToast('err', err instanceof Error ? err.message : 'Failed to receive transfer.');
    } finally {
      setBusy(false);
    }
  };

  const handleCancel = async () => {
    if (!selectedTransfer) return;
    setBusy(true);
    setFeedback(null);
    try {
      await cancelStockTransfer({
        storeId: store.id,
        transfer: selectedTransfer,
        actor,
        reason: cancelReason,
      });
      setSelectedTransfer(null);
      showToast('ok', `Transfer ${selectedTransfer.transferNo} cancelled.`);
    } catch (err) {
      showToast('err', err instanceof Error ? err.message : 'Failed to cancel transfer.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-5">
      {/* Header Banner */}
      <div className="bg-white border border-slate-200 rounded-xl p-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-teal-50 border border-teal-200 flex items-center justify-center">
            <ArrowLeftRight className="w-5 h-5 text-teal-700" />
          </div>
          <div>
            <h2 className="text-base font-semibold text-slate-900">Warehouse &amp; Branch Stock Transfers</h2>
            <p className="text-xs text-slate-500">
              Atomic FIFO/FEFO transfers preserving batch cost &amp; expiry via immutable TRANSFER_OUT / TRANSFER_IN ledger entries.
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          {!canMutate && (
            <span className="px-2.5 py-1 text-xs rounded-lg bg-slate-100 text-slate-600 border border-slate-200">
              Read-Only
            </span>
          )}
          <button
            type="button"
            onClick={() =>
              tab === 'balances'
                ? downloadCsv(
                    `warehouse-balances-${new Date().toISOString().slice(0, 10)}.csv`,
                    buildWarehouseBalancesCsv(filteredBalances),
                  )
                : downloadCsv(
                    `stock-transfers-${new Date().toISOString().slice(0, 10)}.csv`,
                    buildStockTransfersCsv(filteredTransfers),
                  )
            }
            className="px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 inline-flex items-center gap-1.5"
          >
            <Download className="w-3.5 h-3.5" />
            Export CSV
          </button>
          {canMutate && (
            <button
              type="button"
              disabled={activeWarehouses.length < 2}
              onClick={() => setShowCreate(true)}
              className="px-3.5 py-1.5 text-xs font-medium rounded-lg bg-teal-700 hover:bg-teal-800 disabled:opacity-50 text-white inline-flex items-center gap-1.5"
            >
              <Plus className="w-3.5 h-3.5" />
              New Transfer Draft
            </button>
          )}
        </div>
      </div>

      {activeWarehouses.length < 2 && (
        <div className="px-4 py-3 text-xs rounded-xl border bg-amber-50 border-amber-200 text-amber-800 flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0" />
          Add at least two active warehouses in Settings &gt; Warehouses &amp; Branches to create inter-branch stock transfers.
        </div>
      )}

      {feedback && (
        <div
          className={`px-4 py-3 text-xs rounded-xl border flex items-center justify-between ${
            feedback.type === 'ok'
              ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
              : 'bg-red-50 border-red-200 text-red-700'
          }`}
        >
          <span>{feedback.msg}</span>
          <button type="button" onClick={() => setFeedback(null)} className="p-0.5 hover:opacity-70">
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* KPI Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <div className="bg-white border border-slate-200 rounded-xl p-3.5">
          <div className="text-[11px] font-medium text-slate-500">Drafts</div>
          <div className="text-xl font-semibold text-slate-900 mt-1">{kpis.drafts}</div>
        </div>
        <div className="bg-white border border-slate-200 rounded-xl p-3.5">
          <div className="text-[11px] font-medium text-amber-700">Pending Approval</div>
          <div className="text-xl font-semibold text-amber-800 mt-1">{kpis.pending}</div>
        </div>
        <div className="bg-white border border-slate-200 rounded-xl p-3.5">
          <div className="text-[11px] font-medium text-sky-700">In-Transit</div>
          <div className="text-xl font-semibold text-sky-800 mt-1">{kpis.inTransit}</div>
        </div>
        <div className="bg-white border border-slate-200 rounded-xl p-3.5">
          <div className="text-[11px] font-medium text-orange-700">With Discrepancies</div>
          <div className="text-xl font-semibold text-orange-800 mt-1">{kpis.discrepancies}</div>
        </div>
      </div>

      {/* Tabs & Filters */}
      <div className="bg-white border border-slate-200 rounded-xl p-3 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-1 bg-slate-100 p-1 rounded-lg">
          {([
            ['transfers', 'Transfers'],
            ['balances', 'Warehouse Balances'],
            ['ledger', 'Movement Ledger'],
          ] as [ActiveTab, string][]).map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => setTab(id)}
              className={`px-3 py-1.5 text-xs font-medium rounded-md transition ${
                tab === id ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search transfer / SKU / branch..."
              className="pl-8 pr-3 py-1.5 text-xs bg-slate-50 border border-slate-200 rounded-lg w-52"
            />
          </div>
          <select
            value={warehouseFilter}
            onChange={(e) => setWarehouseFilter(e.target.value)}
            className="px-2.5 py-1.5 text-xs bg-slate-50 border border-slate-200 rounded-lg"
          >
            <option value="all">All Warehouses</option>
            {warehouses.map((w) => (
              <option key={w.id} value={w.id}>
                {w.code} · {w.name}
                {w.isActive === false ? ' (Archived)' : ''}
              </option>
            ))}
          </select>
          {tab === 'transfers' && (
            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value as typeof statusFilter)}
              className="px-2.5 py-1.5 text-xs bg-slate-50 border border-slate-200 rounded-lg"
            >
              <option value="all">All Statuses</option>
              <option value="draft">Draft</option>
              <option value="pending_approval">Pending Approval</option>
              <option value="in_transit">In-Transit</option>
              <option value="received">Received</option>
              <option value="partially_received">Received (Partial)</option>
              <option value="cancelled">Cancelled</option>
            </select>
          )}
        </div>
      </div>

      {/* Tab 1: Transfers List */}
      {tab === 'transfers' && (
        <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
          {filteredTransfers.length === 0 ? (
            <div className="py-16 text-center space-y-2">
              <Truck className="w-8 h-8 text-slate-300 mx-auto" />
              <div className="text-sm font-medium text-slate-800">No stock transfers found</div>
              <p className="text-xs text-slate-500">
                Create a draft transfer to move FIFO/FEFO inventory between warehouses.
              </p>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead className="bg-slate-50 border-b border-slate-200 text-slate-500 uppercase tracking-wider text-[10px]">
                  <tr>
                    <th className="text-left px-4 py-2.5">Transfer #</th>
                    <th className="text-left px-4 py-2.5">Route</th>
                    <th className="text-left px-4 py-2.5">Status</th>
                    <th className="text-right px-4 py-2.5">Req / Disp / Recv</th>
                    <th className="text-right px-4 py-2.5">Value (FIFO)</th>
                    <th className="text-left px-4 py-2.5">Maker / Sync</th>
                    <th className="text-right px-4 py-2.5">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {filteredTransfers.map((tr) => {
                    const badge = STATUS_BADGE[tr.status];
                    return (
                      <tr key={tr.id} className="hover:bg-slate-50/70">
                        <td className="px-4 py-3 font-medium text-slate-900">
                          <div>{tr.transferNo}</div>
                          <div className="text-[11px] text-slate-400">
                            {new Date(tr.createdAtMs).toLocaleDateString()} · v{tr.version}
                          </div>
                        </td>
                        <td className="px-4 py-3 text-slate-700">
                          <div className="inline-flex items-center gap-1.5">
                            <span className="font-medium">{tr.sourceWarehouseName}</span>
                            <ArrowRight className="w-3 h-3 text-slate-400" />
                            <span className="font-medium">{tr.destinationWarehouseName}</span>
                          </div>
                          {tr.discrepancySummary && (
                            <div className="text-[11px] text-orange-700 mt-0.5 truncate max-w-xs">
                              {tr.discrepancySummary}
                            </div>
                          )}
                        </td>
                        <td className="px-4 py-3">
                          <span className={`px-2 py-0.5 rounded-full text-[11px] font-medium border ${badge.cls}`}>
                            {badge.label}
                          </span>
                        </td>
                        <td className="px-4 py-3 text-right tabular-nums text-slate-700">
                          {formatNumber(tr.totalRequestedQty)} / {formatNumber(tr.totalDispatchedQty)} /{' '}
                          <span className="font-medium text-slate-900">{formatNumber(tr.totalReceivedQty)}</span>
                          {tr.totalDamagedQty > 0 && (
                            <span className="text-red-600 ml-1">({tr.totalDamagedQty} dmg)</span>
                          )}
                        </td>
                        <td className="px-4 py-3 text-right tabular-nums font-medium text-slate-900">
                          {formatMoney(tr.totalValueSnapshot, store.currency)}
                        </td>
                        <td className="px-4 py-3 text-slate-600">
                          <div>{tr.makerName}</div>
                          <div className="text-[10px] text-slate-400">
                            {tr.syncState === 'conflict'
                              ? 'Sync conflict'
                              : tr.syncState === 'pending'
                                ? 'Pending sync'
                                : 'Synced'}
                          </div>
                        </td>
                        <td className="px-4 py-3 text-right">
                          <div className="inline-flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => openTransfer(tr, 'view')}
                              className="px-2 py-1 text-[11px] rounded-md border border-slate-200 hover:bg-slate-100 text-slate-700 inline-flex items-center gap-1"
                            >
                              <Eye className="w-3 h-3" />
                              View
                            </button>
                            {canMutate && tr.status === 'in_transit' && (
                              <button
                                type="button"
                                onClick={() => openTransfer(tr, 'receive')}
                                className="px-2 py-1 text-[11px] rounded-md bg-teal-700 hover:bg-teal-800 text-white inline-flex items-center gap-1"
                              >
                                <CheckCircle2 className="w-3 h-3" />
                                Receive
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* Tab 2: Warehouse Balances */}
      {tab === 'balances' && (
        <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
          {filteredBalances.length === 0 ? (
            <div className="py-16 text-center space-y-2">
              <Package className="w-8 h-8 text-slate-300 mx-auto" />
              <div className="text-sm font-medium text-slate-800">No active warehouse lots</div>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead className="bg-slate-50 border-b border-slate-200 text-slate-500 uppercase tracking-wider text-[10px]">
                  <tr>
                    <th className="text-left px-4 py-2.5">Warehouse</th>
                    <th className="text-left px-4 py-2.5">Product / SKU</th>
                    <th className="text-right px-4 py-2.5">On Hand</th>
                    <th className="text-right px-4 py-2.5">Lots</th>
                    <th className="text-right px-4 py-2.5">Avg Unit Cost</th>
                    <th className="text-right px-4 py-2.5">FIFO Value</th>
                    <th className="text-left px-4 py-2.5">Earliest Expiry</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {filteredBalances.map((row) => (
                    <tr key={`${row.warehouseId}_${row.productId}`} className="hover:bg-slate-50/70">
                      <td className="px-4 py-2.5">
                        <span className="font-medium text-slate-900">{row.warehouseCode}</span>
                        <span className="text-slate-500 ml-1.5">{row.warehouseName}</span>
                      </td>
                      <td className="px-4 py-2.5">
                        <div className="font-medium text-slate-900">{row.productName}</div>
                        <div className="text-[11px] text-slate-400">{row.sku}</div>
                      </td>
                      <td className="px-4 py-2.5 text-right tabular-nums font-semibold text-slate-900">
                        {formatNumber(row.qtyOnHand)} {row.unit}
                      </td>
                      <td className="px-4 py-2.5 text-right tabular-nums text-slate-600">{row.lotCount}</td>
                      <td className="px-4 py-2.5 text-right tabular-nums text-slate-700">
                        {formatMoney(row.avgUnitCost, store.currency)}
                      </td>
                      <td className="px-4 py-2.5 text-right tabular-nums font-medium text-slate-900">
                        {formatMoney(row.inventoryValue, store.currency)}
                      </td>
                      <td className="px-4 py-2.5 text-slate-600">{row.earliestExpiry || '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* Tab 3: Movement Ledger */}
      {tab === 'ledger' && (
        <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
          {transferMovements.length === 0 ? (
            <div className="py-16 text-center space-y-2">
              <Clock className="w-8 h-8 text-slate-300 mx-auto" />
              <div className="text-sm font-medium text-slate-800">No transfer movements recorded yet</div>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead className="bg-slate-50 border-b border-slate-200 text-slate-500 uppercase tracking-wider text-[10px]">
                  <tr>
                    <th className="text-left px-4 py-2.5">Date</th>
                    <th className="text-left px-4 py-2.5">Type</th>
                    <th className="text-left px-4 py-2.5">Ref #</th>
                    <th className="text-left px-4 py-2.5">Warehouse</th>
                    <th className="text-left px-4 py-2.5">Product</th>
                    <th className="text-right px-4 py-2.5">Qty Change</th>
                    <th className="text-right px-4 py-2.5">Unit Cost</th>
                    <th className="text-left px-4 py-2.5">Note</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {transferMovements.map((m) => (
                    <tr key={m.id} className="hover:bg-slate-50/70">
                      <td className="px-4 py-2.5 text-slate-500 whitespace-nowrap">
                        {formatTimestamp(m.createdAt)}
                      </td>
                      <td className="px-4 py-2.5">
                        <span
                          className={`px-2 py-0.5 rounded-full text-[10px] font-medium border ${
                            m.type === 'transfer_in'
                              ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                              : m.type === 'transfer_out'
                                ? 'bg-sky-50 text-sky-700 border-sky-200'
                                : 'bg-red-50 text-red-700 border-red-200'
                          }`}
                        >
                          {m.type.toUpperCase()}
                        </span>
                      </td>
                      <td className="px-4 py-2.5 font-medium text-slate-800">{m.refNo || '—'}</td>
                      <td className="px-4 py-2.5 text-slate-700">
                        {whNameById.get(m.warehouseId) ?? m.warehouseId}
                      </td>
                      <td className="px-4 py-2.5 text-slate-900">{m.productName}</td>
                      <td
                        className={`px-4 py-2.5 text-right tabular-nums font-semibold ${
                          m.qtyChange > 0 ? 'text-emerald-700' : 'text-red-700'
                        }`}
                      >
                        {m.qtyChange > 0 ? `+${m.qtyChange}` : m.qtyChange}
                      </td>
                      <td className="px-4 py-2.5 text-right tabular-nums text-slate-700">
                        {formatMoney(m.unitCost, store.currency)}
                      </td>
                      <td className="px-4 py-2.5 text-slate-500 max-w-xs truncate">{m.note || '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* Create Draft Modal */}
      {showCreate && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl shadow-2xl w-full max-w-2xl max-h-[90vh] overflow-hidden flex flex-col">
            <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between">
              <div>
                <h3 className="text-sm font-semibold text-slate-900">New Stock Transfer Draft</h3>
                <p className="text-[11px] text-slate-500">
                  No inventory is deducted until the transfer is approved and dispatched.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowCreate(false)}
                className="p-1.5 rounded-lg hover:bg-slate-100 text-slate-500"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-5 space-y-4 overflow-y-auto">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">Source Warehouse</label>
                  <select
                    value={srcWhId}
                    onChange={(e) => {
                      const next = e.target.value;
                      setSrcWhId(next);
                      setDraftLines((prev) => prev.map((l) => ({ ...l, sourceLotId: '' })));
                    }}
                    className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-lg"
                  >
                    {activeWarehouses.map((w) => (
                      <option key={w.id} value={w.id}>
                        {w.code} · {w.name}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">Destination Warehouse</label>
                  <select
                    value={dstWhId}
                    onChange={(e) => setDstWhId(e.target.value)}
                    className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-lg"
                  >
                    {activeWarehouses.map((w) => (
                      <option key={w.id} value={w.id}>
                        {w.code} · {w.name}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <label className="text-xs font-medium text-slate-700">Transfer Items</label>
                  <button
                    type="button"
                    onClick={() =>
                      setDraftLines((prev) => [...prev, { productId: '', sourceLotId: '', qty: '1' }])
                    }
                    className="text-xs text-teal-700 hover:text-teal-800 font-medium inline-flex items-center gap-1"
                  >
                    <Plus className="w-3.5 h-3.5" /> Add Line
                  </button>
                </div>
                {draftLines.map((line, idx) => {
                  const avail = line.productId
                    ? getAvailableWarehouseQty(fifoLots, srcWhId, line.productId)
                    : 0;
                  const productLots = line.productId
                    ? fifoLots.filter(
                        (l) =>
                          l.warehouseId === srcWhId &&
                          l.productId === line.productId &&
                          l.qtyRemaining > 0,
                      )
                    : [];
                  return (
                    <div
                      key={idx}
                      className="grid grid-cols-12 gap-2 items-center bg-slate-50 border border-slate-200 rounded-xl p-2.5"
                    >
                      <div className="col-span-5">
                        <select
                          value={line.productId}
                          onChange={(e) =>
                            setDraftLines((prev) =>
                              prev.map((l, i) =>
                                i === idx ? { ...l, productId: e.target.value, sourceLotId: '' } : l,
                              ),
                            )
                          }
                          className="w-full px-2 py-1.5 text-xs bg-white border border-slate-200 rounded-lg"
                        >
                          <option value="">Select product...</option>
                          {activeProducts.map((p) => {
                            const whQty = getAvailableWarehouseQty(fifoLots, srcWhId, p.id);
                            return (
                              <option key={p.id} value={p.id}>
                                {p.name} ({whQty} {p.unit})
                              </option>
                            );
                          })}
                        </select>
                      </div>
                      <div className="col-span-4">
                        <select
                          value={line.sourceLotId}
                          onChange={(e) =>
                            setDraftLines((prev) =>
                              prev.map((l, i) =>
                                i === idx ? { ...l, sourceLotId: e.target.value } : l,
                              ),
                            )
                          }
                          disabled={!line.productId}
                          className="w-full px-2 py-1.5 text-xs bg-white border border-slate-200 rounded-lg disabled:opacity-50"
                        >
                          <option value="">Auto ({stockMethod} · {avail} avail)</option>
                          {productLots.map((lot) => (
                            <option key={lot.id} value={lot.id}>
                              {lot.batchNo || lot.sourceRef || lot.id.slice(0, 8)} · {lot.qtyRemaining}u ·{' '}
                              {formatMoney(lot.unitCost, store.currency)}
                              {lot.expiryDate ? ` · Exp ${lot.expiryDate}` : ''}
                            </option>
                          ))}
                        </select>
                      </div>
                      <div className="col-span-2">
                        <input
                          type="number"
                          min={1}
                          value={line.qty}
                          onChange={(e) =>
                            setDraftLines((prev) =>
                              prev.map((l, i) => (i === idx ? { ...l, qty: e.target.value } : l)),
                            )
                          }
                          className="w-full px-2 py-1.5 text-xs bg-white border border-slate-200 rounded-lg text-right"
                          placeholder="Qty"
                        />
                      </div>
                      <div className="col-span-1 text-right">
                        {draftLines.length > 1 && (
                          <button
                            type="button"
                            onClick={() => setDraftLines((prev) => prev.filter((_, i) => i !== idx))}
                            className="p-1 text-slate-400 hover:text-red-600"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Note / Reason</label>
                <textarea
                  value={draftNote}
                  onChange={(e) => setDraftNote(e.target.value)}
                  rows={2}
                  placeholder="Optional replenishment note..."
                  className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-lg"
                />
              </div>
            </div>
            <div className="px-5 py-3 border-t border-slate-200 flex items-center justify-end gap-2 bg-slate-50">
              <button
                type="button"
                onClick={() => setShowCreate(false)}
                className="px-3 py-1.5 text-xs rounded-lg border border-slate-200 bg-white text-slate-700"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={handleCreateDraft}
                className="px-4 py-1.5 text-xs font-medium rounded-lg bg-teal-700 hover:bg-teal-800 disabled:opacity-50 text-white"
              >
                {busy ? 'Saving...' : 'Save Draft'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Detail / Workflow Modal */}
      {selectedTransfer && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl shadow-2xl w-full max-w-3xl max-h-[90vh] overflow-hidden flex flex-col">
            <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between">
              <div>
                <div className="flex items-center gap-2">
                  <h3 className="text-sm font-semibold text-slate-900">{selectedTransfer.transferNo}</h3>
                  <span className={`px-2 py-0.5 rounded-full text-[10px] font-medium border ${STATUS_BADGE[selectedTransfer.status].cls}`}>
                    {STATUS_BADGE[selectedTransfer.status].label}
                  </span>
                  <span className="text-[11px] text-slate-400">v{selectedTransfer.version}</span>
                </div>
                <p className="text-xs text-slate-500 mt-0.5 inline-flex items-center gap-1.5">
                  <span>{selectedTransfer.sourceWarehouseName}</span>
                  <ArrowRight className="w-3 h-3" />
                  <span>{selectedTransfer.destinationWarehouseName}</span>
                </p>
              </div>
              <button
                type="button"
                onClick={() => setSelectedTransfer(null)}
                className="p-1.5 rounded-lg hover:bg-slate-100 text-slate-500"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 space-y-4 overflow-y-auto">
              {selectedTransfer.note && (
                <div className="text-xs text-slate-600 bg-slate-50 border border-slate-200 rounded-lg px-3 py-2">
                  <span className="font-medium text-slate-700">Note:</span> {selectedTransfer.note}
                </div>
              )}

              {loadingItems ? (
                <div className="py-10 text-center text-xs text-slate-500">Loading line items...</div>
              ) : (
                <div className="border border-slate-200 rounded-xl overflow-x-auto">
                  <table className="w-full text-xs">
                    <thead className="bg-slate-50 border-b border-slate-200 text-[10px] uppercase text-slate-500">
                      <tr>
                        <th className="text-left px-3 py-2">Product / Batch</th>
                        <th className="text-right px-3 py-2">Req</th>
                        <th className="text-right px-3 py-2">Disp</th>
                        <th className="text-right px-3 py-2">Unit Cost</th>
                        {actionMode === 'receive' ? (
                          <>
                            <th className="text-right px-3 py-2">Received OK</th>
                            <th className="text-right px-3 py-2">Damaged</th>
                            <th className="text-left px-3 py-2">Discrepancy Note</th>
                          </>
                        ) : (
                          <>
                            <th className="text-right px-3 py-2">Recv</th>
                            <th className="text-right px-3 py-2">Dmg / Short</th>
                          </>
                        )}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {selectedItems.map((it) => {
                        const inp = receiveInputs[it.id] ?? {
                          receivedQty: String(it.dispatchedQty),
                          damagedQty: '0',
                          note: '',
                        };
                        const shortCalc = Math.max(
                          0,
                          it.dispatchedQty -
                            (Math.floor(Number(inp.receivedQty) || 0) +
                              Math.floor(Number(inp.damagedQty) || 0)),
                        );
                        return (
                          <tr key={it.id}>
                            <td className="px-3 py-2.5">
                              <div className="font-medium text-slate-900">{it.productName}</div>
                              <div className="text-[11px] text-slate-400">
                                {it.sku}
                                {it.batchNo ? ` · Batch ${it.batchNo}` : ''}
                                {it.expiryDate ? ` · Exp ${it.expiryDate}` : ''}
                              </div>
                            </td>
                            <td className="px-3 py-2.5 text-right tabular-nums">{it.requestedQty}</td>
                            <td className="px-3 py-2.5 text-right tabular-nums">{it.dispatchedQty}</td>
                            <td className="px-3 py-2.5 text-right tabular-nums">
                              {formatMoney(it.unitCostSnapshot, store.currency)}
                            </td>
                            {actionMode === 'receive' ? (
                              <>
                                <td className="px-3 py-2.5 text-right">
                                  <input
                                    type="number"
                                    min={0}
                                    max={it.dispatchedQty}
                                    value={inp.receivedQty}
                                    onChange={(e) =>
                                      setReceiveInputs((prev) => ({
                                        ...prev,
                                        [it.id]: { ...inp, receivedQty: e.target.value },
                                      }))
                                    }
                                    className="w-16 px-1.5 py-1 text-xs border border-slate-300 rounded text-right"
                                  />
                                </td>
                                <td className="px-3 py-2.5 text-right">
                                  <input
                                    type="number"
                                    min={0}
                                    max={it.dispatchedQty}
                                    value={inp.damagedQty}
                                    onChange={(e) =>
                                      setReceiveInputs((prev) => ({
                                        ...prev,
                                        [it.id]: { ...inp, damagedQty: e.target.value },
                                      }))
                                    }
                                    className="w-16 px-1.5 py-1 text-xs border border-slate-300 rounded text-right"
                                  />
                                  {shortCalc > 0 && (
                                    <div className="text-[10px] text-orange-700 mt-0.5">
                                      Short: {shortCalc}
                                    </div>
                                  )}
                                </td>
                                <td className="px-3 py-2.5">
                                  <input
                                    type="text"
                                    value={inp.note}
                                    onChange={(e) =>
                                      setReceiveInputs((prev) => ({
                                        ...prev,
                                        [it.id]: { ...inp, note: e.target.value },
                                      }))
                                    }
                                    placeholder={
                                      shortCalc > 0 || Number(inp.damagedQty) > 0
                                        ? 'Required reason...'
                                        : 'Optional'
                                    }
                                    className="w-40 px-2 py-1 text-xs border border-slate-300 rounded"
                                  />
                                </td>
                              </>
                            ) : (
                              <>
                                <td className="px-3 py-2.5 text-right tabular-nums">{it.receivedQty}</td>
                                <td className="px-3 py-2.5 text-right tabular-nums">
                                  {it.damagedQty > 0 || it.shortageQty > 0 ? (
                                    <span className="text-orange-700">
                                      {it.damagedQty} / {it.shortageQty}
                                    </span>
                                  ) : (
                                    '0 / 0'
                                  )}
                                </td>
                              </>
                            )}
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}

              {actionMode === 'dispatch' && selectedTransfer.makerUserId === actor.userId && (
                <div className="bg-amber-50 border border-amber-200 rounded-xl p-3 space-y-2">
                  <div className="text-xs font-medium text-amber-800 inline-flex items-center gap-1.5">
                    <ShieldAlert className="w-4 h-4" />
                    Separation of Duties: You created this transfer. Provide an audited override reason to dispatch directly, or submit to Approvals.
                  </div>
                  <input
                    type="text"
                    value={overrideReason}
                    onChange={(e) => setOverrideReason(e.target.value)}
                    placeholder="Admin override reason (min 5 characters)..."
                    className="w-full px-3 py-1.5 text-xs bg-white border border-amber-300 rounded-lg"
                  />
                </div>
              )}

              {actionMode === 'cancel' && (
                <div className="bg-red-50 border border-red-200 rounded-xl p-3 space-y-2">
                  <label className="text-xs font-medium text-red-800">Cancellation Reason (required)</label>
                  <input
                    type="text"
                    value={cancelReason}
                    onChange={(e) => setCancelReason(e.target.value)}
                    placeholder="Why is this transfer being cancelled?"
                    className="w-full px-3 py-1.5 text-xs bg-white border border-red-300 rounded-lg"
                  />
                </div>
              )}

              {selectedTransfer.status === 'pending_approval' && (
                <div className="bg-amber-50 border border-amber-200 rounded-xl p-3 flex items-center justify-between gap-3">
                  <span className="text-xs text-amber-800">
                    Waiting for Maker-Checker review before deducting source FIFO lots.
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedTransfer(null);
                      onOpenApprovals();
                    }}
                    className="px-3 py-1 text-xs font-medium rounded-lg bg-amber-600 hover:bg-amber-700 text-white shrink-0"
                  >
                    Open Approvals
                  </button>
                </div>
              )}
            </div>

            <div className="px-5 py-3 border-t border-slate-200 flex flex-wrap items-center justify-between gap-2 bg-slate-50">
              <div className="text-[11px] text-slate-500">
                Idempotency: <span className="font-mono">{selectedTransfer.idempotencyKey}</span>
              </div>
              <div className="flex items-center gap-2">
                {canMutate &&
                  (selectedTransfer.status === 'draft' ||
                    selectedTransfer.status === 'pending_approval') &&
                  actionMode !== 'cancel' && (
                    <button
                      type="button"
                      onClick={() => setActionMode('cancel')}
                      className="px-3 py-1.5 text-xs rounded-lg border border-red-200 text-red-700 hover:bg-red-50 inline-flex items-center gap-1"
                    >
                      <XCircle className="w-3.5 h-3.5" /> Cancel Transfer
                    </button>
                  )}

                {actionMode === 'cancel' && (
                  <button
                    type="button"
                    disabled={busy || cancelReason.trim().length < 3}
                    onClick={handleCancel}
                    className="px-3.5 py-1.5 text-xs font-medium rounded-lg bg-red-600 hover:bg-red-700 disabled:opacity-50 text-white"
                  >
                    Confirm Cancel
                  </button>
                )}

                {canMutate && selectedTransfer.status === 'draft' && actionMode === 'view' && (
                  <>
                    <button
                      type="button"
                      disabled={busy || loadingItems}
                      onClick={handleSubmitApproval}
                      className="px-3.5 py-1.5 text-xs font-medium rounded-lg bg-amber-600 hover:bg-amber-700 disabled:opacity-50 text-white inline-flex items-center gap-1"
                    >
                      <Send className="w-3.5 h-3.5" /> Submit for Approval
                    </button>
                    {canOverrideDispatch && (
                      <button
                        type="button"
                        disabled={busy || loadingItems}
                        onClick={() => setActionMode('dispatch')}
                        className="px-3.5 py-1.5 text-xs font-medium rounded-lg bg-teal-700 hover:bg-teal-800 disabled:opacity-50 text-white inline-flex items-center gap-1"
                      >
                        <Truck className="w-3.5 h-3.5" /> Dispatch Now
                      </button>
                    )}
                  </>
                )}

                {actionMode === 'dispatch' && (
                  <button
                    type="button"
                    disabled={
                      busy ||
                      (selectedTransfer.makerUserId === actor.userId &&
                        overrideReason.trim().length < 5)
                    }
                    onClick={handleDirectDispatch}
                    className="px-4 py-1.5 text-xs font-medium rounded-lg bg-teal-700 hover:bg-teal-800 disabled:opacity-50 text-white"
                  >
                    {busy ? 'Dispatching...' : 'Confirm Dispatch (FIFO Out)'}
                  </button>
                )}

                {canMutate && selectedTransfer.status === 'in_transit' && actionMode === 'view' && (
                  <button
                    type="button"
                    onClick={() => setActionMode('receive')}
                    className="px-4 py-1.5 text-xs font-medium rounded-lg bg-teal-700 hover:bg-teal-800 text-white inline-flex items-center gap-1"
                  >
                    <CheckCircle2 className="w-3.5 h-3.5" /> Receive Transfer
                  </button>
                )}

                {actionMode === 'receive' && (
                  <button
                    type="button"
                    disabled={busy || loadingItems}
                    onClick={handleReceive}
                    className="px-4 py-1.5 text-xs font-medium rounded-lg bg-teal-700 hover:bg-teal-800 disabled:opacity-50 text-white"
                  >
                    {busy ? 'Receiving...' : 'Confirm Receipt (FIFO In)'}
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
