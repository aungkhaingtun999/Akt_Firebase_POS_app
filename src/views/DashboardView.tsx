import { useMemo, useState } from 'react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { AlertTriangle, ArrowRight, Database, Eraser, Package, ReceiptText } from 'lucide-react';
import { summarizeExpiryAlerts } from '../lib/expiry';
import {
  formatMoney,
  formatNumber,
  formatPaymentSummary,
  todayIsoDate,
} from '../lib/format';
import { t } from '../lib/i18n';
import { useReadOnly } from '../lib/readOnly';
import type {
  AppRoute,
  FifoLot,
  LanguageCode,
  Product,
  Sale,
  StoreSettings,
} from '../types/erp';

interface DashboardViewProps {
  store: StoreSettings;
  products: Product[];
  sales: Sale[];
  fifoLots?: FifoLot[];
  lang: LanguageCode;
  localSampleMode?: boolean;
  isSyncAuthorized?: boolean;
  onNavigate: (route: AppRoute) => void;
  onSelectSale: (sale: Sale) => void;
  onSeedSample: () => Promise<void>;
  onClearLocalSample?: () => void;
}

export function DashboardView({
  store,
  products,
  sales,
  fifoLots = [],
  lang,
  localSampleMode = false,
  isSyncAuthorized = true,
  onNavigate,
  onSelectSale,
  onSeedSample,
  onClearLocalSample,
}: DashboardViewProps) {
  const readOnly = useReadOnly();
  const [seeding, setSeeding] = useState(false);
  const [seedError, setSeedError] = useState<string | null>(null);

  const metrics = useMemo(() => {
    const today = todayIsoDate();
    let todayRevenue = 0;
    let totalRevenue = 0;
    let totalCogs = 0;
    let totalRefunds = 0;
    let todayCount = 0;

    for (const s of sales) {
      if (s.status === 'voided') continue;
      const netTotal = Math.max(0, s.total - s.refundedAmount);
      totalRevenue += netTotal;
      totalCogs += s.totalCogs;
      totalRefunds += s.refundedAmount;
      if (s.saleDate === today) {
        todayRevenue += netTotal;
        todayCount += 1;
      }
    }

    const grossProfit = totalRevenue - totalCogs;
    const marginPct = totalRevenue > 0 ? (grossProfit / totalRevenue) * 100 : 0;
    const lowStock = products.filter((p) => p.isActive && p.stock <= p.minStock);

    // 7-day trend
    const dailyMap = new Map<string, { date: string; revenue: number; cogs: number }>();
    for (let i = 6; i >= 0; i--) {
      const d = new Date();
      d.setDate(d.getDate() - i);
      const iso = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      dailyMap.set(iso, { date: iso.slice(5), revenue: 0, cogs: 0 });
    }
    for (const s of sales) {
      if (s.status === 'voided') continue;
      const entry = dailyMap.get(s.saleDate);
      if (entry) {
        entry.revenue += Math.max(0, s.total - s.refundedAmount);
        entry.cogs += s.totalCogs;
      }
    }

    // Top products
    const prodAgg = new Map<string, { name: string; qty: number; revenue: number }>();
    for (const s of sales) {
      if (s.status === 'refunded' || s.status === 'voided') continue;
      for (const item of s.items) {
        const cur = prodAgg.get(item.productId) || { name: item.name, qty: 0, revenue: 0 };
        cur.qty += item.qty;
        cur.revenue += item.lineTotal;
        prodAgg.set(item.productId, cur);
      }
    }
    const topProducts = Array.from(prodAgg.values())
      .sort((a, b) => b.revenue - a.revenue)
      .slice(0, 5);

    return {
      todayRevenue,
      todayCount,
      totalRevenue,
      grossProfit,
      marginPct,
      totalRefunds,
      lowStock,
      chartData: Array.from(dailyMap.values()),
      topProducts,
    };
  }, [sales, products]);

  const stockMethod = store.stockMethod ?? 'FIFO';
  const alertDays = store.expiryAlertDays ?? 30;
  const expiryAlerts = useMemo(
    () => summarizeExpiryAlerts(fifoLots, products, alertDays),
    [fifoLots, products, alertDays],
  );
  const topExpiryItems = useMemo(
    () => [...expiryAlerts.expiredItems, ...expiryAlerts.expiringSoonItems].slice(0, 6),
    [expiryAlerts],
  );

  const handleSeed = async () => {
    setSeeding(true);
    setSeedError(null);
    try {
      await onSeedSample();
    } catch (err) {
      let msg = err instanceof Error ? err.message : 'Failed to load sample store data.';
      try {
        const parsed = JSON.parse(msg);
        if (parsed?.error) msg = String(parsed.error);
      } catch {
        // keep raw message
      }
      setSeedError(msg);
    } finally {
      setSeeding(false);
    }
  };

  return (
    <div className="space-y-6">
      {!readOnly && localSampleMode && (
        <div className="bg-teal-50 border border-teal-200 rounded-xl px-5 py-3.5 flex flex-wrap items-center justify-between gap-3 text-xs">
          <div className="space-y-0.5 min-w-0">
            <div className="font-semibold text-teal-900">
              {lang === 'my'
                ? 'အစမ်းသုံး Sample Data ဖွင့်ထားပါသည် (Local Demo Mode)'
                : 'Trial Sample Data Active (Local Demo Mode)'}
            </div>
            <p className="text-teal-800/90">
              {lang === 'my'
                ? 'Sample ပစ္စည်း ၆ မျိုး၊ FIFO လက်ကျန်၊ ဖောက်သည်နှင့် Supplier များကို ဤစက်ထဲတွင်သာ ထည့်သွင်းထားပါသည်။ တိုက်ရိုက် Cloud POS သိမ်းဆည်းရန် App Owner ထံမှ Cloud Sync ခွင့်ပြုချက် (Allowed) တောင်းခံနိုင်ပါသည်။'
                : '6 sample products, FIFO stock layers, customers, and suppliers are loaded locally on this device. Ask the App Owner to switch Cloud Sync to Allowed to save live cloud sales.'}
            </p>
          </div>
          {onClearLocalSample && (
            <button
              type="button"
              onClick={onClearLocalSample}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-teal-900 bg-white border border-teal-300 hover:bg-teal-100 rounded-lg whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Eraser className="w-3.5 h-3.5" />
              <span>{lang === 'my' ? 'Sample Data ဖျက်မည်' : 'Clear Sample Data'}</span>
            </button>
          )}
        </div>
      )}

      {!readOnly && !localSampleMode && products.length === 0 && (
        <div className="bg-white border border-slate-200 rounded-xl p-6 space-y-3">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div className="space-y-1">
              <h2 className="text-base font-semibold text-slate-900">
                Start with sample retail inventory
              </h2>
              <p className="text-sm text-slate-600">
                {isSyncAuthorized
                  ? 'Load 6 ready-to-sell products with studio photos, initial FIFO cost layers, categories, sample customers, and suppliers to test checkout immediately.'
                  : lang === 'my'
                    ? 'Trial အကောင့်ဖြင့် ဤစက်ထဲတွင် Sample ပစ္စည်း ၆ မျိုး၊ ဓာတ်ပုံများနှင့် FIFO စာရင်းများကို ချက်ချင်း စမ်းသပ်အသုံးပြုနိုင်ပါသည် (Cloud Sync ခွင့်ပြုချက် မလိုပါ)။'
                    : 'Load 6 ready-to-sell sample products with studio photos, FIFO cost layers, customers, and suppliers locally on this device to explore immediately (no Cloud Sync approval required).'}
              </p>
            </div>
            <button
              onClick={handleSeed}
              disabled={seeding}
              className="inline-flex items-center justify-center gap-2 px-4 py-2.5 text-sm font-medium text-white bg-teal-700 hover:bg-teal-800 disabled:opacity-60 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Database className="w-4 h-4" />
              <span>{seeding ? 'Loading...' : t(lang, 'dash.loadSample')}</span>
            </button>
          </div>
          {seedError && (
            <div className="p-3 text-xs text-red-700 bg-red-50 border border-red-200 rounded-lg flex flex-wrap items-center justify-between gap-2">
              <span className="break-words">
                {seedError.includes('INTERNAL ASSERTION FAILED') || seedError.includes('(ID: b815)') || seedError.includes('(ID: ca9)')
                  ? lang === 'my'
                    ? 'Database cache ပြန်လည်စတင်ရန် လိုအပ်ပါသည်။ ကျေးဇူးပြု၍ Reload လုပ်ပြီး ပြန်နှိပ်ပေးပါ။'
                    : 'Your database session needs a quick refresh. Please reload the page and try again.'
                  : `Could not load sample data: ${seedError}`}
              </span>
              {(seedError.includes('INTERNAL ASSERTION FAILED') || seedError.includes('(ID: b815)') || seedError.includes('(ID: ca9)')) && (
                <button
                  type="button"
                  onClick={() => window.location.replace(window.location.pathname)}
                  className="px-2.5 py-1 text-[11px] font-medium bg-red-700 hover:bg-red-800 text-white rounded cursor-pointer shrink-0"
                >
                  Reload App
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {/* KPI Strip */}
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
        <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-2">
          <div className="text-xs font-medium text-slate-500">{t(lang, 'dash.todaySales')}</div>
          <div className="text-2xl font-semibold text-slate-900 font-mono tabular-nums tracking-tight">
            {formatMoney(metrics.todayRevenue, store.currency)}
          </div>
          <div className="text-xs text-slate-500 tabular-nums">
            {metrics.todayCount} invoices today
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-2">
          <div className="text-xs font-medium text-slate-500">{t(lang, 'dash.monthSales')}</div>
          <div className="text-2xl font-semibold text-slate-900 font-mono tabular-nums tracking-tight">
            {formatMoney(metrics.totalRevenue, store.currency)}
          </div>
          <div className="text-xs text-slate-500 tabular-nums">
            {sales.length} total · {formatMoney(metrics.totalRefunds, store.currency)} refunded
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-2">
          <div className="text-xs font-medium text-slate-500">{t(lang, 'dash.grossProfit')}</div>
          <div className="text-2xl font-semibold text-emerald-700 font-mono tabular-nums tracking-tight">
            {formatMoney(metrics.grossProfit, store.currency)}
          </div>
          <div className="text-xs text-slate-500 tabular-nums">
            {metrics.marginPct.toFixed(1)}% gross margin
          </div>
        </div>

        <button
          onClick={() => onNavigate('inventory')}
          className="text-left bg-white border border-slate-200 hover:border-slate-300 rounded-xl p-5 space-y-2 transition-colors cursor-pointer"
        >
          <div className="flex items-center justify-between text-xs font-medium text-slate-500">
            <span>{t(lang, 'dash.lowStock')}</span>
            {metrics.lowStock.length > 0 && <AlertTriangle className="w-4 h-4 text-amber-600" />}
          </div>
          <div
            className={`text-2xl font-semibold font-mono tabular-nums tracking-tight ${
              metrics.lowStock.length > 0 ? 'text-amber-700' : 'text-slate-900'
            }`}
          >
            {formatNumber(metrics.lowStock.length)}
          </div>
          <div className="text-xs text-slate-500">
            {formatNumber(products.length)} active SKUs tracked
          </div>
        </button>
      </div>

      {(expiryAlerts.expiredCount > 0 || expiryAlerts.expiringSoonCount > 0) && (
        <div
          className={`border rounded-xl p-4 space-y-3 ${
            expiryAlerts.expiredCount > 0
              ? 'bg-red-50/70 border-red-200'
              : 'bg-amber-50/70 border-amber-200'
          }`}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <AlertTriangle
                className={`w-4 h-4 shrink-0 ${
                  expiryAlerts.expiredCount > 0 ? 'text-red-600' : 'text-amber-600'
                }`}
              />
              <div>
                <h3
                  className={`text-xs font-semibold ${
                    expiryAlerts.expiredCount > 0 ? 'text-red-900' : 'text-amber-900'
                  }`}
                >
                  {lang === 'my'
                    ? 'သက်တမ်းကုန် သတိပေးချက် (Expiry Alarm)'
                    : 'Expiry Alarm Monitor'}
                </h3>
                <p className="text-[11px] text-slate-600">
                  {expiryAlerts.expiredCount} expired ({formatNumber(expiryAlerts.expiredUnits)} units) ·{' '}
                  {expiryAlerts.expiringSoonCount} expiring within {alertDays}d (
                  {formatNumber(expiryAlerts.expiringSoonUnits)} units) · Policy: {stockMethod}
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => onNavigate('inventory')}
              className={`px-3 py-1.5 text-xs font-medium rounded-lg cursor-pointer ${
                expiryAlerts.expiredCount > 0
                  ? 'bg-red-700 hover:bg-red-800 text-white'
                  : 'bg-amber-600 hover:bg-amber-700 text-white'
              }`}
            >
              {lang === 'my' ? 'Inventory စစ်မည်' : 'Inspect Lots'}
            </button>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
            {topExpiryItems.map((item) => (
              <div
                key={item.key}
                className={`px-3 py-2 bg-white border rounded-lg flex items-center justify-between gap-2 text-xs ${
                  item.status === 'expired' ? 'border-red-200' : 'border-amber-200'
                }`}
              >
                <div className="min-w-0">
                  <div className="font-medium text-slate-900 truncate">{item.productName}</div>
                  <div className="text-[10px] font-mono text-slate-500 truncate">
                    {item.batchNo ? `${item.batchNo} · ` : ''}
                    {item.qty} {item.unit}
                  </div>
                </div>
                <span
                  className={`px-1.5 py-0.5 text-[10px] font-mono font-semibold rounded shrink-0 ${
                    item.status === 'expired'
                      ? 'bg-red-100 text-red-700'
                      : 'bg-amber-100 text-amber-800'
                  }`}
                >
                  {item.status === 'expired'
                    ? `Exp ${Math.abs(item.daysLeft)}d ago`
                    : `${item.daysLeft}d left`}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Main Analytics Split */}
      <div className="grid grid-cols-1 xl:grid-cols-3 gap-6 items-stretch">
        <div className="xl:col-span-2 bg-white border border-slate-200 rounded-xl p-5 flex flex-col">
          <div className="flex items-center justify-between gap-4 pb-4">
            <div>
              <h3 className="text-sm font-semibold text-slate-900">{t(lang, 'dash.salesTrend')}</h3>
              <p className="text-xs text-slate-500">
                Last 7 days net revenue vs {stockMethod} cost of goods
              </p>
            </div>
            <div className="flex items-center gap-4 text-xs text-slate-600">
              <span className="flex items-center gap-1.5">
                <span className="w-2.5 h-2.5 bg-teal-700 rounded-xs inline-block" />
                Revenue
              </span>
              <span className="flex items-center gap-1.5">
                <span className="w-2.5 h-2.5 bg-slate-300 rounded-xs inline-block" />
                {stockMethod} COGS
              </span>
            </div>
          </div>
          <div className="h-[260px] w-full">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={metrics.chartData} barGap={4}>
                <CartesianGrid strokeDasharray="3 3" stroke="#E2E8F0" vertical={false} />
                <XAxis dataKey="date" tick={{ fontSize: 12, fill: '#64748B' }} axisLine={false} tickLine={false} />
                <YAxis
                  tick={{ fontSize: 11, fill: '#64748B' }}
                  axisLine={false}
                  tickLine={false}
                  tickFormatter={(v) => (v >= 1000 ? `${Math.round(v / 1000)}k` : String(v))}
                />
                <Tooltip
                  formatter={(value) => formatMoney(Number(value), store.currency)}
                  contentStyle={{
                    borderRadius: 8,
                    border: '1px solid #E2E8F0',
                    fontSize: 12,
                  }}
                />
                <Bar dataKey="revenue" name="Revenue" fill="#0F766E" radius={[4, 4, 0, 0]} />
                <Bar dataKey="cogs" name="FIFO COGS" fill="#CBD5E1" radius={[4, 4, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-5 flex flex-col justify-between">
          <div>
            <div className="flex items-center justify-between pb-4">
              <h3 className="text-sm font-semibold text-slate-900">{t(lang, 'dash.topProducts')}</h3>
              <button
                onClick={() => onNavigate('products')}
                className="text-xs font-medium text-teal-700 hover:text-teal-800 inline-flex items-center gap-1 cursor-pointer"
              >
                Catalog <ArrowRight className="w-3.5 h-3.5" />
              </button>
            </div>
            {metrics.topProducts.length === 0 ? (
              <div className="py-12 text-center space-y-2">
                <Package className="w-7 h-7 text-slate-300 mx-auto" />
                <p className="text-xs text-slate-500">Complete a POS sale to see top-performing items.</p>
              </div>
            ) : (
              <div className="divide-y divide-slate-100">
                {metrics.topProducts.map((tp, idx) => (
                  <div key={tp.name} className="py-3 flex items-center justify-between gap-3">
                    <div className="min-w-0">
                      <div className="text-sm font-medium text-slate-900 truncate">
                        {idx + 1}. {tp.name}
                      </div>
                      <div className="text-xs text-slate-500 tabular-nums">
                        {formatNumber(tp.qty)} units sold
                      </div>
                    </div>
                    <div className="text-sm font-mono tabular-nums font-medium text-slate-900 shrink-0">
                      {formatMoney(tp.revenue, store.currency)}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Recent Invoices Table */}
      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between">
          <h3 className="text-sm font-semibold text-slate-900">{t(lang, 'dash.recentSales')}</h3>
          <button
            onClick={() => onNavigate('sales')}
            className="text-xs font-medium text-teal-700 hover:text-teal-800 inline-flex items-center gap-1 cursor-pointer"
          >
            View all <ArrowRight className="w-3.5 h-3.5" />
          </button>
        </div>

        {sales.length === 0 ? (
          <div className="py-14 px-6 text-center space-y-3">
            <ReceiptText className="w-8 h-8 text-slate-300 mx-auto" />
            <div className="text-sm font-medium text-slate-900">No invoices yet</div>
            <p className="text-xs text-slate-500">
              Head to the POS Terminal to ring up your first customer sale.
            </p>
            {!readOnly && (
              <button
                onClick={() => onNavigate('pos')}
                className="px-4 py-2 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-lg transition-colors cursor-pointer"
              >
                Open POS Terminal
              </button>
            )}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-medium text-slate-500">
                  <th className="text-left px-5 py-2.5">Invoice</th>
                  <th className="text-left px-5 py-2.5">Date</th>
                  <th className="text-left px-5 py-2.5">Customer</th>
                  <th className="text-left px-5 py-2.5">Payment</th>
                  <th className="text-left px-5 py-2.5">Status</th>
                  <th className="text-right px-5 py-2.5">Total</th>
                  <th className="text-right px-5 py-2.5">FIFO Profit</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {sales.slice(0, 8).map((sale) => (
                  <tr
                    key={sale.id}
                    onClick={() => onSelectSale(sale)}
                    className="hover:bg-slate-50 transition-colors cursor-pointer"
                  >
                    <td className="px-5 py-3 font-mono text-xs font-medium text-slate-900">
                      {sale.invoiceNo}
                    </td>
                    <td className="px-5 py-3 text-xs text-slate-600 tabular-nums">{sale.saleDate}</td>
                    <td className="px-5 py-3 text-xs text-slate-700">
                      {sale.customerName || 'Walk-in Customer'}
                    </td>
                    <td className="px-5 py-3 text-xs text-slate-600">
                      {formatPaymentSummary(sale.paymentMethod, sale.splitPayments)}
                    </td>
                    <td className="px-5 py-3 text-xs font-medium">
                      <span
                        className={
                          sale.status === 'completed'
                            ? 'text-emerald-700'
                            : sale.status === 'partial_refund'
                              ? 'text-amber-700'
                              : sale.status === 'voided'
                                ? 'text-slate-500'
                                : 'text-red-700'
                        }
                      >
                        {sale.status === 'completed'
                          ? 'Completed'
                          : sale.status === 'partial_refund'
                            ? 'Partial Refund'
                            : sale.status === 'voided'
                              ? 'Voided'
                              : 'Refunded'}
                      </span>
                    </td>
                    <td className="px-5 py-3 text-right font-mono text-xs tabular-nums font-medium text-slate-900">
                      {formatMoney(sale.total, store.currency)}
                    </td>
                    <td className="px-5 py-3 text-right font-mono text-xs tabular-nums text-emerald-700">
                      {formatMoney(sale.grossProfit, store.currency)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
