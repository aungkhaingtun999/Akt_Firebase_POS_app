import { useMemo, useState } from 'react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Pie,
  PieChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { Download, Printer } from 'lucide-react';
import {
  PAYMENT_METHOD_LABELS,
  exportToCsv,
  formatMoney,
  formatNumber,
  todayIsoDate,
} from '../lib/format';
import type {
  Expense,
  FifoLot,
  PaymentMethod,
  Product,
  Purchase,
  Sale,
  StoreSettings,
} from '../types/erp';

interface ReportsViewProps {
  store: StoreSettings;
  sales: Sale[];
  purchases: Purchase[];
  expenses: Expense[];
  products: Product[];
  fifoLots: FifoLot[];
}

type ReportTab = 'pnl' | 'daily' | 'products' | 'payments' | 'inventory';
type RangePreset = 'today' | '7d' | '30d' | 'all' | 'custom';

const CHART_COLORS = [
  '#0F766E',
  '#334155',
  '#0284C7',
  '#D97706',
  '#64748B',
  '#059669',
  '#4F46E5',
  '#94A3B8',
];

function subtractDays(days: number): string {
  const d = new Date();
  d.setDate(d.getDate() - days);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(
    d.getDate(),
  ).padStart(2, '0')}`;
}

export function ReportsView({
  store,
  sales,
  purchases,
  expenses,
  products,
  fifoLots,
}: ReportsViewProps) {
  const [tab, setTab] = useState<ReportTab>('pnl');
  const [preset, setPreset] = useState<RangePreset>('30d');
  const [customFrom, setCustomFrom] = useState(subtractDays(30));
  const [customTo, setCustomTo] = useState(todayIsoDate());

  const dateBounds = useMemo(() => {
    const today = todayIsoDate();
    if (preset === 'today') return { from: today, to: today };
    if (preset === '7d') return { from: subtractDays(6), to: today };
    if (preset === '30d') return { from: subtractDays(29), to: today };
    if (preset === 'custom') return { from: customFrom || '0000-01-01', to: customTo || '9999-12-31' };
    return { from: '0000-01-01', to: '9999-12-31' };
  }, [preset, customFrom, customTo]);

  const filteredSales = useMemo(
    () =>
      sales.filter((s) => s.saleDate >= dateBounds.from && s.saleDate <= dateBounds.to),
    [sales, dateBounds],
  );

  const filteredPurchases = useMemo(
    () =>
      purchases.filter(
        (p) => p.purchaseDate >= dateBounds.from && p.purchaseDate <= dateBounds.to,
      ),
    [purchases, dateBounds],
  );

  const filteredExpenses = useMemo(
    () =>
      expenses.filter(
        (e) => e.expenseDate >= dateBounds.from && e.expenseDate <= dateBounds.to,
      ),
    [expenses, dateBounds],
  );

  const pnl = useMemo(() => {
    const grossSales = filteredSales.reduce((acc, s) => acc + s.total, 0);
    const totalDiscounts = filteredSales.reduce((acc, s) => acc + (s.discountAmount || 0), 0);
    const totalTax = filteredSales.reduce((acc, s) => acc + (s.taxAmount || 0), 0);
    const totalRefunds = filteredSales.reduce((acc, s) => acc + (s.refundedAmount || 0), 0);
    const netRevenue = grossSales - totalRefunds;
    const fifoCogs = filteredSales.reduce((acc, s) => acc + s.totalCogs, 0);
    const grossProfit = netRevenue - fifoCogs;
    const operatingExpenses = filteredExpenses.reduce((acc, e) => acc + e.amount, 0);
    const netProfit = grossProfit - operatingExpenses;
    const totalPurchases = filteredPurchases.reduce((acc, p) => acc + p.total, 0);
    const grossMarginPct = netRevenue > 0 ? (grossProfit / netRevenue) * 100 : 0;
    const netMarginPct = netRevenue > 0 ? (netProfit / netRevenue) * 100 : 0;
    const avgTicket = filteredSales.length > 0 ? grossSales / filteredSales.length : 0;

    return {
      grossSales,
      totalDiscounts,
      totalTax,
      totalRefunds,
      netRevenue,
      fifoCogs,
      grossProfit,
      operatingExpenses,
      netProfit,
      totalPurchases,
      grossMarginPct,
      netMarginPct,
      avgTicket,
    };
  }, [filteredSales, filteredExpenses, filteredPurchases]);

  const expenseByCategory = useMemo(() => {
    const map = new Map<string, number>();
    for (const e of filteredExpenses) {
      map.set(e.category, (map.get(e.category) ?? 0) + e.amount);
    }
    return Array.from(map.entries())
      .map(([category, amount]) => ({ category, amount }))
      .sort((a, b) => b.amount - a.amount);
  }, [filteredExpenses]);

  const dailySeries = useMemo(() => {
    const map = new Map<
      string,
      { date: string; revenue: number; cogs: number; expenses: number; netProfit: number; invoices: number }
    >();
    for (const s of filteredSales) {
      const cur = map.get(s.saleDate) ?? {
        date: s.saleDate,
        revenue: 0,
        cogs: 0,
        expenses: 0,
        netProfit: 0,
        invoices: 0,
      };
      cur.revenue += s.total - (s.refundedAmount || 0);
      cur.cogs += s.totalCogs;
      cur.invoices += 1;
      map.set(s.saleDate, cur);
    }
    for (const e of filteredExpenses) {
      const cur = map.get(e.expenseDate) ?? {
        date: e.expenseDate,
        revenue: 0,
        cogs: 0,
        expenses: 0,
        netProfit: 0,
        invoices: 0,
      };
      cur.expenses += e.amount;
      map.set(e.expenseDate, cur);
    }
    return Array.from(map.values())
      .map((d) => ({ ...d, netProfit: d.revenue - d.cogs - d.expenses }))
      .sort((a, b) => a.date.localeCompare(b.date));
  }, [filteredSales, filteredExpenses]);

  const productPerf = useMemo(() => {
    const map = new Map<
      string,
      { sku: string; name: string; qty: number; revenue: number; cogs: number; profit: number }
    >();
    for (const s of filteredSales) {
      for (const item of s.items) {
        const cur = map.get(item.productId) ?? {
          sku: item.sku,
          name: item.name,
          qty: 0,
          revenue: 0,
          cogs: 0,
          profit: 0,
        };
        cur.qty += item.qty;
        cur.revenue += item.lineTotal;
        cur.cogs += item.lineCogs;
        cur.profit += item.lineTotal - item.lineCogs;
        map.set(item.productId, cur);
      }
    }
    return Array.from(map.values())
      .map((row) => ({
        ...row,
        marginPct: row.revenue > 0 ? (row.profit / row.revenue) * 100 : 0,
      }))
      .sort((a, b) => b.revenue - a.revenue);
  }, [filteredSales]);

  const paymentBreakdown = useMemo(() => {
    const map = new Map<PaymentMethod, { method: PaymentMethod; label: string; count: number; total: number }>();
    for (const s of filteredSales) {
      const cur = map.get(s.paymentMethod) ?? {
        method: s.paymentMethod,
        label: PAYMENT_METHOD_LABELS[s.paymentMethod] || s.paymentMethod,
        count: 0,
        total: 0,
      };
      cur.count += 1;
      cur.total += s.total;
      map.set(s.paymentMethod, cur);
    }
    return Array.from(map.values()).sort((a, b) => b.total - a.total);
  }, [filteredSales]);

  const inventoryMetrics = useMemo(() => {
    const activeLots = fifoLots.filter((l) => l.qtyRemaining > 0);
    const totalValuation = activeLots.reduce((acc, l) => acc + l.qtyRemaining * l.unitCost, 0);
    const totalUnits = products.reduce((acc, p) => acc + p.stock, 0);
    const potentialRetail = products.reduce((acc, p) => acc + p.stock * p.retailPrice, 0);
    const reorderList = products
      .filter((p) => p.isActive && p.stock <= (p.minStock || store.lowStockThreshold))
      .sort((a, b) => a.stock - b.stock);

    const productMap = new Map(products.map((p) => [p.id, p]));
    const lotByProduct = new Map<string, { sku: string; name: string; units: number; value: number; avgCost: number }>();
    for (const l of activeLots) {
      const prod = productMap.get(l.productId);
      const cur = lotByProduct.get(l.productId) ?? {
        sku: prod?.sku ?? l.productId.slice(0, 8),
        name: prod?.name ?? 'Unknown Product',
        units: 0,
        value: 0,
        avgCost: 0,
      };
      cur.units += l.qtyRemaining;
      cur.value += l.qtyRemaining * l.unitCost;
      cur.avgCost = cur.units > 0 ? cur.value / cur.units : 0;
      lotByProduct.set(l.productId, cur);
    }

    return {
      totalValuation,
      totalUnits,
      potentialRetail,
      reorderList,
      valuationRows: Array.from(lotByProduct.values()).sort((a, b) => b.value - a.value),
    };
  }, [fifoLots, products, store.lowStockThreshold]);

  const handleExportCurrentTab = () => {
    const rangeTag = `${dateBounds.from}_${dateBounds.to}`;
    if (tab === 'pnl') {
      exportToCsv(
        `akt_a_ss_pnl_${rangeTag}.csv`,
        ['Metric', 'Amount'],
        [
          ['Gross Sales', pnl.grossSales],
          ['Discounts', pnl.totalDiscounts],
          ['Tax Collected', pnl.totalTax],
          ['Refunds', pnl.totalRefunds],
          ['Net Revenue', pnl.netRevenue],
          ['FIFO Cost of Goods Sold', pnl.fifoCogs],
          ['Gross Profit', pnl.grossProfit],
          ['Operating Expenses', pnl.operatingExpenses],
          ['Net Profit', pnl.netProfit],
          ['Purchases Total', pnl.totalPurchases],
        ],
      );
      return;
    }
    if (tab === 'daily') {
      exportToCsv(
        `akt_a_ss_daily_${rangeTag}.csv`,
        ['Date', 'Invoices', 'Net Revenue', 'FIFO COGS', 'Expenses', 'Net Profit'],
        dailySeries.map((d) => [d.date, d.invoices, d.revenue, d.cogs, d.expenses, d.netProfit]),
      );
      return;
    }
    if (tab === 'products') {
      exportToCsv(
        `akt_a_ss_product_performance_${rangeTag}.csv`,
        ['SKU', 'Product', 'Qty Sold', 'Revenue', 'FIFO COGS', 'Gross Profit', 'Margin %'],
        productPerf.map((p) => [
          p.sku,
          p.name,
          p.qty,
          p.revenue,
          p.cogs,
          p.profit,
          p.marginPct.toFixed(1),
        ]),
      );
      return;
    }
    if (tab === 'payments') {
      exportToCsv(
        `akt_a_ss_payments_${rangeTag}.csv`,
        ['Payment Method', 'Invoices', 'Total'],
        paymentBreakdown.map((p) => [p.label, p.count, p.total]),
      );
      return;
    }
    exportToCsv(
      `akt_a_ss_inventory_valuation_${todayIsoDate()}.csv`,
      ['SKU', 'Product', 'On Hand (FIFO)', 'Avg Unit Cost', 'Inventory Value'],
      inventoryMetrics.valuationRows.map((r) => [r.sku, r.name, r.units, Math.round(r.avgCost), Math.round(r.value)]),
    );
  };

  const tabs: { id: ReportTab; label: string }[] = [
    { id: 'pnl', label: 'Profit & Loss' },
    { id: 'daily', label: 'Daily Trend' },
    { id: 'products', label: 'Product Margin' },
    { id: 'payments', label: 'Payments & Tax' },
    { id: 'inventory', label: 'Inventory & Reorder' },
  ];

  return (
    <div className="space-y-5">
      {/* Toolbar */}
      <div className="bg-white border border-slate-200 rounded-xl p-4 flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3">
        <div className="flex flex-wrap items-center gap-1.5">
          {(['today', '7d', '30d', 'all', 'custom'] as RangePreset[]).map((p) => (
            <button
              key={p}
              onClick={() => setPreset(p)}
              className={`px-3 py-1.5 text-xs font-medium rounded-lg border transition-colors cursor-pointer ${
                preset === p
                  ? 'bg-teal-700 border-teal-700 text-white'
                  : 'bg-white border-slate-200 text-slate-600 hover:bg-slate-50'
              }`}
            >
              {p === 'today'
                ? 'Today'
                : p === '7d'
                  ? '7 Days'
                  : p === '30d'
                    ? '30 Days'
                    : p === 'all'
                      ? 'All Time'
                      : 'Custom'}
            </button>
          ))}
          {preset === 'custom' && (
            <div className="flex items-center gap-1.5 ml-1">
              <input
                type="date"
                value={customFrom}
                onChange={(e) => setCustomFrom(e.target.value)}
                className="px-2 py-1 text-xs border border-slate-200 rounded-lg bg-slate-50"
              />
              <span className="text-xs text-slate-400">to</span>
              <input
                type="date"
                value={customTo}
                onChange={(e) => setCustomTo(e.target.value)}
                className="px-2 py-1 text-xs border border-slate-200 rounded-lg bg-slate-50"
              />
            </div>
          )}
        </div>

        <div className="flex items-center gap-2 shrink-0 print:hidden">
          <button
            onClick={handleExportCurrentTab}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg cursor-pointer"
          >
            <Download className="w-3.5 h-3.5" />
            <span>Export CSV</span>
          </button>
          <button
            onClick={() => window.print()}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-lg cursor-pointer"
          >
            <Printer className="w-3.5 h-3.5" />
            <span>Print Report</span>
          </button>
        </div>
      </div>

      {/* Tabs */}
      <div className="flex flex-wrap gap-1 border-b border-slate-200 print:hidden">
        {tabs.map((item) => (
          <button
            key={item.id}
            onClick={() => setTab(item.id)}
            className={`px-4 py-2.5 text-xs font-medium border-b-2 transition-colors cursor-pointer ${
              tab === item.id
                ? 'border-teal-700 text-teal-800'
                : 'border-transparent text-slate-500 hover:text-slate-900'
            }`}
          >
            {item.label}
          </button>
        ))}
      </div>

      {/* Tab Content */}
      {tab === 'pnl' && (
        <div className="space-y-5">
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            <div className="bg-white border border-slate-200 rounded-xl p-5">
              <div className="text-xs text-slate-500">Net Revenue</div>
              <div className="text-xl font-semibold text-slate-900 font-mono tabular-nums mt-1">
                {formatMoney(pnl.netRevenue, store.currency)}
              </div>
              <div className="text-[11px] text-slate-400 mt-1">
                {filteredSales.length} invoices · Avg {formatMoney(pnl.avgTicket, store.currency)}
              </div>
            </div>
            <div className="bg-white border border-slate-200 rounded-xl p-5">
              <div className="text-xs text-slate-500">Gross Profit (FIFO)</div>
              <div className="text-xl font-semibold text-slate-900 font-mono tabular-nums mt-1">
                {formatMoney(pnl.grossProfit, store.currency)}
              </div>
              <div className="text-[11px] text-slate-400 mt-1 font-mono tabular-nums">
                Margin: {pnl.grossMarginPct.toFixed(1)}%
              </div>
            </div>
            <div className="bg-white border border-slate-200 rounded-xl p-5">
              <div className="text-xs text-slate-500">Operating Expenses</div>
              <div className="text-xl font-semibold text-slate-900 font-mono tabular-nums mt-1">
                {formatMoney(pnl.operatingExpenses, store.currency)}
              </div>
              <div className="text-[11px] text-slate-400 mt-1">
                {filteredExpenses.length} recorded entries
              </div>
            </div>
            <div className="bg-white border border-slate-200 rounded-xl p-5">
              <div className="text-xs text-slate-500">Net Profit</div>
              <div
                className={`text-xl font-semibold font-mono tabular-nums mt-1 ${
                  pnl.netProfit >= 0 ? 'text-teal-700' : 'text-red-600'
                }`}
              >
                {formatMoney(pnl.netProfit, store.currency)}
              </div>
              <div className="text-[11px] text-slate-400 mt-1 font-mono tabular-nums">
                Net Margin: {pnl.netMarginPct.toFixed(1)}%
              </div>
            </div>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
            <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
              <div className="px-5 py-3.5 border-b border-slate-200">
                <h3 className="text-sm font-semibold text-slate-900">Income Statement Summary</h3>
              </div>
              <div className="divide-y divide-slate-100 text-xs">
                {[
                  { label: 'Gross Sales Revenue', value: pnl.grossSales, sign: '' },
                  { label: 'Less: Customer Refunds', value: pnl.totalRefunds, sign: '-' },
                  { label: 'Net Sales Revenue', value: pnl.netRevenue, sign: '=', bold: true },
                  { label: 'Less: FIFO Cost of Goods Sold', value: pnl.fifoCogs, sign: '-' },
                  { label: 'Gross Profit', value: pnl.grossProfit, sign: '=', bold: true },
                  { label: 'Less: Operating Expenses', value: pnl.operatingExpenses, sign: '-' },
                  {
                    label: 'Net Profit (Loss)',
                    value: pnl.netProfit,
                    sign: '=',
                    bold: true,
                    accent: true,
                  },
                ].map((row) => (
                  <div
                    key={row.label}
                    className={`px-5 py-3 flex items-center justify-between ${
                      row.bold ? 'bg-slate-50 font-semibold' : ''
                    }`}
                  >
                    <span className={row.bold ? 'text-slate-900' : 'text-slate-600'}>
                      {row.label}
                    </span>
                    <span
                      className={`font-mono tabular-nums ${
                        row.accent
                          ? row.value >= 0
                            ? 'text-teal-700'
                            : 'text-red-600'
                          : 'text-slate-900'
                      }`}
                    >
                      {row.sign === '-' && row.value > 0 ? '− ' : ''}
                      {formatMoney(row.value, store.currency)}
                    </span>
                  </div>
                ))}
                <div className="px-5 py-2.5 flex items-center justify-between text-slate-500">
                  <span>Discounts Granted (incl. Pricing Rules)</span>
                  <span className="font-mono tabular-nums">
                    {formatMoney(pnl.totalDiscounts, store.currency)}
                  </span>
                </div>
                <div className="px-5 py-2.5 flex items-center justify-between text-slate-500">
                  <span>Commercial Tax Collected</span>
                  <span className="font-mono tabular-nums">
                    {formatMoney(pnl.totalTax, store.currency)}
                  </span>
                </div>
                <div className="px-5 py-2.5 flex items-center justify-between text-slate-500">
                  <span>Inventory Purchases (Cash/Credit)</span>
                  <span className="font-mono tabular-nums">
                    {formatMoney(pnl.totalPurchases, store.currency)}
                  </span>
                </div>
              </div>
            </div>

            <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
              <div className="px-5 py-3.5 border-b border-slate-200">
                <h3 className="text-sm font-semibold text-slate-900">Expenses by Category</h3>
              </div>
              {expenseByCategory.length === 0 ? (
                <div className="p-8 text-center text-xs text-slate-400">
                  No expenses recorded in this date range.
                </div>
              ) : (
                <div className="divide-y divide-slate-100 text-xs">
                  {expenseByCategory.map((e) => {
                    const pct = pnl.operatingExpenses > 0 ? (e.amount / pnl.operatingExpenses) * 100 : 0;
                    return (
                      <div key={e.category} className="px-5 py-3 space-y-1.5">
                        <div className="flex items-center justify-between">
                          <span className="capitalize font-medium text-slate-800">{e.category}</span>
                          <span className="font-mono tabular-nums text-slate-900">
                            {formatMoney(e.amount, store.currency)} ({pct.toFixed(0)}%)
                          </span>
                        </div>
                        <div className="h-1.5 bg-slate-100 rounded-full overflow-hidden">
                          <div className="h-full bg-teal-700" style={{ width: `${pct}%` }} />
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {tab === 'daily' && (
        <div className="space-y-5">
          <div className="bg-white border border-slate-200 rounded-xl p-5">
            <h3 className="text-sm font-semibold text-slate-900 mb-4">
              Daily Revenue vs FIFO Cost & Expenses
            </h3>
            {dailySeries.length === 0 ? (
              <div className="py-12 text-center text-xs text-slate-400">
                No transactions in the selected period.
              </div>
            ) : (
              <div className="h-[300px] w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={dailySeries}>
                    <CartesianGrid strokeDasharray="3 3" stroke="#E2E8F0" />
                    <XAxis dataKey="date" tick={{ fontSize: 11, fill: '#64748B' }} />
                    <YAxis tick={{ fontSize: 11, fill: '#64748B' }} />
                    <Tooltip
                      formatter={(val: unknown) => formatMoney(Number(val) || 0, store.currency)}
                    />
                    <Bar dataKey="revenue" name="Revenue" fill="#0F766E" radius={[3, 3, 0, 0]} />
                    <Bar dataKey="cogs" name="FIFO COGS" fill="#94A3B8" radius={[3, 3, 0, 0]} />
                    <Bar dataKey="expenses" name="Expenses" fill="#D97706" radius={[3, 3, 0, 0]} />
                  </BarChart>
                </ResponsiveContainer>
              </div>
            )}
          </div>

          <div className="bg-white border border-slate-200 rounded-xl overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="bg-slate-50 border-b border-slate-200 text-slate-500">
                <tr>
                  <th className="text-left px-4 py-3 font-medium">Date</th>
                  <th className="text-right px-4 py-3 font-medium">Invoices</th>
                  <th className="text-right px-4 py-3 font-medium">Net Revenue</th>
                  <th className="text-right px-4 py-3 font-medium">FIFO COGS</th>
                  <th className="text-right px-4 py-3 font-medium">Expenses</th>
                  <th className="text-right px-4 py-3 font-medium">Net Profit</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {dailySeries.map((d) => (
                  <tr key={d.date} className="hover:bg-slate-50">
                    <td className="px-4 py-2.5 font-mono text-slate-800">{d.date}</td>
                    <td className="px-4 py-2.5 text-right font-mono tabular-nums">{d.invoices}</td>
                    <td className="px-4 py-2.5 text-right font-mono tabular-nums">
                      {formatMoney(d.revenue, store.currency)}
                    </td>
                    <td className="px-4 py-2.5 text-right font-mono tabular-nums text-slate-500">
                      {formatMoney(d.cogs, store.currency)}
                    </td>
                    <td className="px-4 py-2.5 text-right font-mono tabular-nums text-amber-700">
                      {formatMoney(d.expenses, store.currency)}
                    </td>
                    <td
                      className={`px-4 py-2.5 text-right font-mono tabular-nums font-medium ${
                        d.netProfit >= 0 ? 'text-teal-700' : 'text-red-600'
                      }`}
                    >
                      {formatMoney(d.netProfit, store.currency)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {tab === 'products' && (
        <div className="bg-white border border-slate-200 rounded-xl overflow-x-auto">
          <table className="w-full text-xs">
            <thead className="bg-slate-50 border-b border-slate-200 text-slate-500">
              <tr>
                <th className="text-left px-4 py-3 font-medium">SKU</th>
                <th className="text-left px-4 py-3 font-medium">Product</th>
                <th className="text-right px-4 py-3 font-medium">Qty Sold</th>
                <th className="text-right px-4 py-3 font-medium">Revenue</th>
                <th className="text-right px-4 py-3 font-medium">FIFO Cost</th>
                <th className="text-right px-4 py-3 font-medium">Gross Profit</th>
                <th className="text-right px-4 py-3 font-medium">Margin</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {productPerf.length === 0 ? (
                <tr>
                  <td colSpan={7} className="px-4 py-10 text-center text-slate-400">
                    No product sales in this period.
                  </td>
                </tr>
              ) : (
                productPerf.map((row) => (
                  <tr key={row.sku + row.name} className="hover:bg-slate-50">
                    <td className="px-4 py-2.5 font-mono text-slate-500">{row.sku}</td>
                    <td className="px-4 py-2.5 font-medium text-slate-900">{row.name}</td>
                    <td className="px-4 py-2.5 text-right font-mono tabular-nums">
                      {formatNumber(row.qty)}
                    </td>
                    <td className="px-4 py-2.5 text-right font-mono tabular-nums">
                      {formatMoney(row.revenue, store.currency)}
                    </td>
                    <td className="px-4 py-2.5 text-right font-mono tabular-nums text-slate-500">
                      {formatMoney(row.cogs, store.currency)}
                    </td>
                    <td className="px-4 py-2.5 text-right font-mono tabular-nums font-medium text-teal-700">
                      {formatMoney(row.profit, store.currency)}
                    </td>
                    <td className="px-4 py-2.5 text-right font-mono tabular-nums">
                      {row.marginPct.toFixed(1)}%
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      )}

      {tab === 'payments' && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
          <div className="bg-white border border-slate-200 rounded-xl p-5">
            <h3 className="text-sm font-semibold text-slate-900 mb-4">
              Payment Channel Distribution
            </h3>
            {paymentBreakdown.length === 0 ? (
              <div className="py-12 text-center text-xs text-slate-400">No sales data.</div>
            ) : (
              <div className="h-[280px] w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <PieChart>
                    <Pie
                      data={paymentBreakdown}
                      dataKey="total"
                      nameKey="label"
                      cx="50%"
                      cy="50%"
                      innerRadius={60}
                      outerRadius={95}
                      paddingAngle={2}
                    >
                      {paymentBreakdown.map((entry, idx) => (
                        <Cell key={entry.method} fill={CHART_COLORS[idx % CHART_COLORS.length]} />
                      ))}
                    </Pie>
                    <Tooltip
                      formatter={(val: unknown) => formatMoney(Number(val) || 0, store.currency)}
                    />
                  </PieChart>
                </ResponsiveContainer>
              </div>
            )}
          </div>

          <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
            <div className="px-5 py-3.5 border-b border-slate-200">
              <h3 className="text-sm font-semibold text-slate-900">Channel & Tax Totals</h3>
            </div>
            <table className="w-full text-xs">
              <thead className="bg-slate-50 border-b border-slate-200 text-slate-500">
                <tr>
                  <th className="text-left px-4 py-2.5 font-medium">Method</th>
                  <th className="text-right px-4 py-2.5 font-medium">Count</th>
                  <th className="text-right px-4 py-2.5 font-medium">Amount</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {paymentBreakdown.map((p, idx) => (
                  <tr key={p.method}>
                    <td className="px-4 py-2.5 flex items-center gap-2 text-slate-800">
                      <span
                        className="w-2.5 h-2.5 rounded-sm shrink-0"
                        style={{ backgroundColor: CHART_COLORS[idx % CHART_COLORS.length] }}
                      />
                      <span>{p.label}</span>
                    </td>
                    <td className="px-4 py-2.5 text-right font-mono tabular-nums">{p.count}</td>
                    <td className="px-4 py-2.5 text-right font-mono tabular-nums font-medium">
                      {formatMoney(p.total, store.currency)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div className="px-5 py-3.5 bg-slate-50 border-t border-slate-200 space-y-1.5 text-xs">
              <div className="flex justify-between">
                <span className="text-slate-500">Total Discounts</span>
                <span className="font-mono tabular-nums">
                  {formatMoney(pnl.totalDiscounts, store.currency)}
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-500">Total Commercial Tax</span>
                <span className="font-mono tabular-nums">
                  {formatMoney(pnl.totalTax, store.currency)}
                </span>
              </div>
            </div>
          </div>
        </div>
      )}

      {tab === 'inventory' && (
        <div className="space-y-5">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div className="bg-white border border-slate-200 rounded-xl p-5">
              <div className="text-xs text-slate-500">FIFO Inventory Valuation</div>
              <div className="text-xl font-semibold text-slate-900 font-mono tabular-nums mt-1">
                {formatMoney(inventoryMetrics.totalValuation, store.currency)}
              </div>
            </div>
            <div className="bg-white border border-slate-200 rounded-xl p-5">
              <div className="text-xs text-slate-500">Potential Retail Value</div>
              <div className="text-xl font-semibold text-teal-700 font-mono tabular-nums mt-1">
                {formatMoney(inventoryMetrics.potentialRetail, store.currency)}
              </div>
            </div>
            <div className="bg-white border border-slate-200 rounded-xl p-5">
              <div className="text-xs text-slate-500">Low Stock / Reorder Items</div>
              <div className="text-xl font-semibold text-amber-700 font-mono tabular-nums mt-1">
                {inventoryMetrics.reorderList.length} SKUs
              </div>
            </div>
          </div>

          {inventoryMetrics.reorderList.length > 0 && (
            <div className="bg-white border border-slate-200 rounded-xl overflow-x-auto">
              <div className="px-5 py-3.5 border-b border-slate-200">
                <h3 className="text-sm font-semibold text-slate-900">Reorder Action List</h3>
              </div>
              <table className="w-full text-xs">
                <thead className="bg-slate-50 border-b border-slate-200 text-slate-500">
                  <tr>
                    <th className="text-left px-4 py-2.5 font-medium">SKU</th>
                    <th className="text-left px-4 py-2.5 font-medium">Product</th>
                    <th className="text-right px-4 py-2.5 font-medium">Stock</th>
                    <th className="text-right px-4 py-2.5 font-medium">Min Level</th>
                    <th className="text-right px-4 py-2.5 font-medium">Last Cost</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {inventoryMetrics.reorderList.map((p) => (
                    <tr key={p.id}>
                      <td className="px-4 py-2.5 font-mono text-slate-500">{p.sku}</td>
                      <td className="px-4 py-2.5 font-medium text-slate-900">{p.name}</td>
                      <td className="px-4 py-2.5 text-right font-mono tabular-nums text-red-600 font-medium">
                        {p.stock} {p.unit}
                      </td>
                      <td className="px-4 py-2.5 text-right font-mono tabular-nums text-slate-500">
                        {p.minStock || store.lowStockThreshold}
                      </td>
                      <td className="px-4 py-2.5 text-right font-mono tabular-nums">
                        {formatMoney(p.lastCost, store.currency)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <div className="bg-white border border-slate-200 rounded-xl overflow-x-auto">
            <div className="px-5 py-3.5 border-b border-slate-200">
              <h3 className="text-sm font-semibold text-slate-900">Active FIFO Lot Valuation</h3>
            </div>
            <table className="w-full text-xs">
              <thead className="bg-slate-50 border-b border-slate-200 text-slate-500">
                <tr>
                  <th className="text-left px-4 py-2.5 font-medium">SKU</th>
                  <th className="text-left px-4 py-2.5 font-medium">Product</th>
                  <th className="text-right px-4 py-2.5 font-medium">FIFO Units</th>
                  <th className="text-right px-4 py-2.5 font-medium">Avg Cost</th>
                  <th className="text-right px-4 py-2.5 font-medium">Total Value</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {inventoryMetrics.valuationRows.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="px-4 py-10 text-center text-slate-400">
                      No active FIFO inventory lots found.
                    </td>
                  </tr>
                ) : (
                  inventoryMetrics.valuationRows.map((r) => (
                    <tr key={r.sku + r.name} className="hover:bg-slate-50">
                      <td className="px-4 py-2.5 font-mono text-slate-500">{r.sku}</td>
                      <td className="px-4 py-2.5 font-medium text-slate-900">{r.name}</td>
                      <td className="px-4 py-2.5 text-right font-mono tabular-nums">
                        {formatNumber(r.units)}
                      </td>
                      <td className="px-4 py-2.5 text-right font-mono tabular-nums text-slate-500">
                        {formatMoney(r.avgCost, store.currency)}
                      </td>
                      <td className="px-4 py-2.5 text-right font-mono tabular-nums font-medium">
                        {formatMoney(r.value, store.currency)}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}
