import { useState } from 'react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { formatMoney } from '../lib/format';
import type {
  CashierSalesRow,
  CategorySalesRow,
  DailyDetailSalesRow,
  HourlySalesRow,
  MonthlySalesRow,
  SalesSummaryMetrics,
} from '../lib/sales-analytics';
import type { PaymentMethod, StoreSettings } from '../types/erp';

interface ProductRow {
  productId: string;
  sku: string;
  name: string;
  category: string;
  qty: number;
  revenue: number;
  cogs: number;
  profit: number;
  marginPct: number;
}

interface PaymentRow {
  method: PaymentMethod;
  label: string;
  count: number;
  total: number;
}

interface SalesAnalyticsPanelProps {
  store: StoreSettings;
  summary: SalesSummaryMetrics;
  hourlyRows: HourlySalesRow[];
  hourlyUnknownCount: number;
  dailyRows: DailyDetailSalesRow[];
  monthlyRows: MonthlySalesRow[];
  productRows: ProductRow[];
  categoryRows: CategorySalesRow[];
  paymentRows: PaymentRow[];
  cashierRows: CashierSalesRow[];
}

export function SalesAnalyticsPanel({
  store,
  summary,
  hourlyRows,
  hourlyUnknownCount,
  dailyRows,
  monthlyRows,
  productRows,
  categoryRows,
  paymentRows,
  cashierRows,
}: SalesAnalyticsPanelProps) {
  const [granularity, setGranularity] = useState<'hourly' | 'daily' | 'monthly'>('daily');
  const [dimension, setDimension] = useState<'item' | 'category' | 'payment' | 'cashier'>('category');

  const chartData =
    granularity === 'hourly'
      ? hourlyRows.map((r) => ({ label: r.label, netSales: r.netSales, discounts: r.discounts, tax: r.tax }))
      : granularity === 'monthly'
        ? monthlyRows.map((r) => ({ label: r.month, netSales: r.netSales, discounts: r.discounts, tax: r.tax }))
        : dailyRows.map((r) => ({ label: r.date.slice(5), netSales: r.netSales, discounts: r.discounts, tax: r.tax }));

  return (
    <div className="space-y-5">
      {/* Summary KPI Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-6 gap-3.5">
        <div className="bg-white border border-slate-200 rounded-xl p-4">
          <div className="text-[11px] text-slate-500">Grand Total</div>
          <div className="text-base font-semibold font-mono tabular-nums text-slate-900 mt-1">
            {formatMoney(summary.grandTotal, store.currency)}
          </div>
        </div>
        <div className="bg-white border border-slate-200 rounded-xl p-4">
          <div className="text-[11px] text-slate-500">Net Sales</div>
          <div className="text-base font-semibold font-mono tabular-nums text-teal-700 mt-1">
            {formatMoney(summary.netSales, store.currency)}
          </div>
        </div>
        <div className="bg-white border border-slate-200 rounded-xl p-4">
          <div className="text-[11px] text-slate-500">Transactions</div>
          <div className="text-base font-semibold font-mono tabular-nums text-slate-900 mt-1">
            {summary.transactionCount.toLocaleString('en-US')}
          </div>
        </div>
        <div className="bg-white border border-slate-200 rounded-xl p-4">
          <div className="text-[11px] text-slate-500">Avg Transaction</div>
          <div className="text-base font-semibold font-mono tabular-nums text-slate-900 mt-1">
            {formatMoney(summary.averageTransactionValue, store.currency)}
          </div>
        </div>
        <div className="bg-white border border-slate-200 rounded-xl p-4">
          <div className="text-[11px] text-slate-500">Refunds</div>
          <div className="text-base font-semibold font-mono tabular-nums text-red-600 mt-1">
            {formatMoney(summary.refundTotal, store.currency)}
            <span className="text-[10px] font-normal text-slate-400 ml-1">({summary.refundCount})</span>
          </div>
        </div>
        <div className="bg-white border border-slate-200 rounded-xl p-4">
          <div className="text-[11px] text-slate-500">Voids</div>
          <div className="text-base font-semibold font-mono tabular-nums text-slate-700 mt-1">
            {formatMoney(summary.voidTotal, store.currency)}
            <span className="text-[10px] font-normal text-slate-400 ml-1">({summary.voidCount})</span>
          </div>
        </div>
      </div>

      {/* Time Breakdown: Hourly / Daily / Monthly */}
      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        <div className="px-5 py-3.5 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="text-sm font-semibold text-slate-900">
              Time Breakdown ({granularity === 'hourly' ? 'Hourly' : granularity === 'monthly' ? 'Monthly' : 'Daily'})
            </h3>
            <p className="text-[11px] text-slate-500">
              Gross sales, discounts, tax, refunds, net sales, and average ticket over time
              {granularity === 'hourly' && hourlyUnknownCount > 0
                ? ` · ${hourlyUnknownCount} legacy sale(s) missing timestamp`
                : ''}
            </p>
          </div>
          <div className="inline-flex items-center bg-slate-100 rounded-lg p-0.5 text-xs">
            {(['hourly', 'daily', 'monthly'] as const).map((g) => (
              <button
                key={g}
                type="button"
                onClick={() => setGranularity(g)}
                className={`px-3 py-1 rounded-md font-medium capitalize cursor-pointer transition-colors ${
                  granularity === g ? 'bg-white text-teal-800 shadow-sm' : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {g}
              </button>
            ))}
          </div>
        </div>

        <div className="p-5 border-b border-slate-100">
          <div className="h-56">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={chartData}>
                <CartesianGrid strokeDasharray="3 3" stroke="#E2E8F0" />
                <XAxis dataKey="label" tick={{ fontSize: 10 }} stroke="#94A3B8" />
                <YAxis tick={{ fontSize: 10 }} stroke="#94A3B8" />
                <Tooltip formatter={(val) => formatMoney(Number(val), store.currency)} />
                <Bar dataKey="netSales" name="Net Sales" fill="#0F766E" radius={[4, 4, 0, 0]} />
                <Bar dataKey="tax" name="Tax" fill="#0284C7" radius={[4, 4, 0, 0]} />
                <Bar dataKey="discounts" name="Discounts" fill="#D97706" radius={[4, 4, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </div>

        <div className="overflow-x-auto max-h-80">
          <table className="w-full text-xs">
            <thead className="bg-slate-50 border-b border-slate-200 text-slate-500 sticky top-0">
              <tr>
                <th className="text-left px-4 py-2 font-medium">
                  {granularity === 'hourly' ? 'Hour' : granularity === 'monthly' ? 'Month' : 'Date'}
                </th>
                <th className="text-right px-3 py-2 font-medium">Txns</th>
                <th className="text-right px-3 py-2 font-medium">Gross Sales</th>
                <th className="text-right px-3 py-2 font-medium">Discounts</th>
                <th className="text-right px-3 py-2 font-medium">Tax</th>
                <th className="text-right px-3 py-2 font-medium">Refunds</th>
                <th className="text-right px-3 py-2 font-medium">Net Sales</th>
                {granularity !== 'hourly' && (
                  <>
                    <th className="text-right px-3 py-2 font-medium">Taxable</th>
                    <th className="text-right px-3 py-2 font-medium">Non-Taxable</th>
                    <th className="text-right px-3 py-2 font-medium">Voids</th>
                  </>
                )}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {granularity === 'hourly' &&
                hourlyRows
                  .filter((r) => r.transactions > 0)
                  .map((r) => (
                    <tr key={r.hour} className="hover:bg-slate-50/70">
                      <td className="px-4 py-2 font-mono font-medium text-slate-900">{r.label}</td>
                      <td className="px-3 py-2 text-right font-mono tabular-nums">{r.transactions}</td>
                      <td className="px-3 py-2 text-right font-mono tabular-nums">
                        {formatMoney(r.grossSales, store.currency)}
                      </td>
                      <td className="px-3 py-2 text-right font-mono tabular-nums text-amber-700">
                        {formatMoney(r.discounts, store.currency)}
                      </td>
                      <td className="px-3 py-2 text-right font-mono tabular-nums text-teal-700">
                        {formatMoney(r.tax, store.currency)}
                      </td>
                      <td className="px-3 py-2 text-right font-mono tabular-nums text-red-600">
                        {formatMoney(r.refunds, store.currency)}
                      </td>
                      <td className="px-3 py-2 text-right font-mono tabular-nums font-semibold">
                        {formatMoney(r.netSales, store.currency)}
                      </td>
                    </tr>
                  ))}
              {granularity === 'hourly' && hourlyRows.every((r) => r.transactions === 0) && (
                <tr>
                  <td colSpan={7} className="px-4 py-8 text-center text-slate-500">
                    No timestamped sales in this range.
                  </td>
                </tr>
              )}
              {granularity === 'daily' &&
                (dailyRows.length === 0 ? (
                  <tr>
                    <td colSpan={10} className="px-4 py-8 text-center text-slate-500">
                      No daily sales recorded in this range.
                    </td>
                  </tr>
                ) : (
                  dailyRows.map((r) => (
                    <tr key={r.date} className="hover:bg-slate-50/70">
                      <td className="px-4 py-2 font-mono font-medium text-slate-900">{r.date}</td>
                      <td className="px-3 py-2 text-right font-mono tabular-nums">{r.transactions}</td>
                      <td className="px-3 py-2 text-right font-mono tabular-nums">
                        {formatMoney(r.grossSales, store.currency)}
                      </td>
                      <td className="px-3 py-2 text-right font-mono tabular-nums text-amber-700">
                        {formatMoney(r.discounts, store.currency)}
                      </td>
                      <td className="px-3 py-2 text-right font-mono tabular-nums text-teal-700">
                        {formatMoney(r.tax, store.currency)}
                      </td>
                      <td className="px-3 py-2 text-right font-mono tabular-nums text-red-600">
                        {formatMoney(r.refunds, store.currency)}
                      </td>
                      <td className="px-3 py-2 text-right font-mono tabular-nums font-semibold">
                        {formatMoney(r.netSales, store.currency)}
                      </td>
                      <td className="px-3 py-2 text-right font-mono tabular-nums text-slate-600">
                        {formatMoney(r.taxableSales, store.currency)}
                      </td>
                      <td className="px-3 py-2 text-right font-mono tabular-nums text-slate-500">
                        {formatMoney(r.nonTaxableSales, store.currency)}
                      </td>
                      <td className="px-3 py-2 text-right font-mono tabular-nums text-slate-500">
                        {r.voidCount}
                      </td>
                    </tr>
                  ))
                ))}
              {granularity === 'monthly' &&
                (monthlyRows.length === 0 ? (
                  <tr>
                    <td colSpan={10} className="px-4 py-8 text-center text-slate-500">
                      No monthly sales recorded in this range.
                    </td>
                  </tr>
                ) : (
                  monthlyRows.map((r) => (
                    <tr key={r.month} className="hover:bg-slate-50/70">
                      <td className="px-4 py-2 font-mono font-medium text-slate-900">{r.month}</td>
                      <td className="px-3 py-2 text-right font-mono tabular-nums">{r.transactions}</td>
                      <td className="px-3 py-2 text-right font-mono tabular-nums">
                        {formatMoney(r.grossSales, store.currency)}
                      </td>
                      <td className="px-3 py-2 text-right font-mono tabular-nums text-amber-700">
                        {formatMoney(r.discounts, store.currency)}
                      </td>
                      <td className="px-3 py-2 text-right font-mono tabular-nums text-teal-700">
                        {formatMoney(r.tax, store.currency)}
                      </td>
                      <td className="px-3 py-2 text-right font-mono tabular-nums text-red-600">
                        {formatMoney(r.refunds, store.currency)}
                      </td>
                      <td className="px-3 py-2 text-right font-mono tabular-nums font-semibold">
                        {formatMoney(r.netSales, store.currency)}
                      </td>
                      <td className="px-3 py-2 text-right font-mono tabular-nums text-slate-600">
                        {formatMoney(r.taxableSales, store.currency)}
                      </td>
                      <td className="px-3 py-2 text-right font-mono tabular-nums text-slate-500">
                        {formatMoney(r.nonTaxableSales, store.currency)}
                      </td>
                      <td className="px-3 py-2 text-right font-mono tabular-nums text-slate-500">
                        {r.voidCount}
                      </td>
                    </tr>
                  ))
                ))}
            </tbody>
          </table>
        </div>
      </div>

      {/* Multi-Dimension Sales Breakdown */}
      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        <div className="px-5 py-3.5 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="text-sm font-semibold text-slate-900">Sales Breakdown</h3>
            <p className="text-[11px] text-slate-500">
              Analyze revenue, discounts, refunds, and margin by item, category, payment method, or cashier
            </p>
          </div>
          <div className="inline-flex items-center bg-slate-100 rounded-lg p-0.5 text-xs flex-wrap">
            {([
              ['item', 'By Item'],
              ['category', 'By Category'],
              ['payment', 'By Payment'],
              ['cashier', 'By Cashier'],
            ] as const).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => setDimension(key)}
                className={`px-3 py-1 rounded-md font-medium cursor-pointer transition-colors ${
                  dimension === key ? 'bg-white text-teal-800 shadow-sm' : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <div className="overflow-x-auto max-h-96">
          {dimension === 'item' && (
            <table className="w-full text-xs">
              <thead className="bg-slate-50 border-b border-slate-200 text-slate-500 sticky top-0">
                <tr>
                  <th className="text-left px-4 py-2 font-medium">SKU / Item</th>
                  <th className="text-left px-3 py-2 font-medium">Category</th>
                  <th className="text-right px-3 py-2 font-medium">Qty</th>
                  <th className="text-right px-3 py-2 font-medium">Revenue</th>
                  <th className="text-right px-3 py-2 font-medium">COGS</th>
                  <th className="text-right px-3 py-2 font-medium">Gross Profit</th>
                  <th className="text-right px-4 py-2 font-medium">Margin</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {productRows.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="px-4 py-8 text-center text-slate-500">
                      No item sales in this range.
                    </td>
                  </tr>
                ) : (
                  productRows.map((p) => (
                    <tr key={p.productId} className="hover:bg-slate-50/70">
                      <td className="px-4 py-2">
                        <div className="font-medium text-slate-900">{p.name}</div>
                        <div className="text-[10px] font-mono text-slate-400">{p.sku}</div>
                      </td>
                      <td className="px-3 py-2 text-slate-600">{p.category}</td>
                      <td className="px-3 py-2 text-right font-mono tabular-nums">{p.qty}</td>
                      <td className="px-3 py-2 text-right font-mono tabular-nums font-medium">
                        {formatMoney(p.revenue, store.currency)}
                      </td>
                      <td className="px-3 py-2 text-right font-mono tabular-nums text-slate-500">
                        {formatMoney(p.cogs, store.currency)}
                      </td>
                      <td className="px-3 py-2 text-right font-mono tabular-nums text-teal-700">
                        {formatMoney(p.profit, store.currency)}
                      </td>
                      <td className="px-4 py-2 text-right font-mono tabular-nums">{p.marginPct.toFixed(1)}%</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          )}

          {dimension === 'category' && (
            <table className="w-full text-xs">
              <thead className="bg-slate-50 border-b border-slate-200 text-slate-500 sticky top-0">
                <tr>
                  <th className="text-left px-4 py-2 font-medium">Category</th>
                  <th className="text-right px-3 py-2 font-medium">Qty</th>
                  <th className="text-right px-3 py-2 font-medium">Gross Sales</th>
                  <th className="text-right px-3 py-2 font-medium">Item Disc.</th>
                  <th className="text-right px-3 py-2 font-medium">Net Sales</th>
                  <th className="text-right px-3 py-2 font-medium">Profit</th>
                  <th className="text-right px-3 py-2 font-medium">Margin</th>
                  <th className="text-right px-4 py-2 font-medium">Share</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {categoryRows.length === 0 ? (
                  <tr>
                    <td colSpan={8} className="px-4 py-8 text-center text-slate-500">
                      No category sales in this range.
                    </td>
                  </tr>
                ) : (
                  categoryRows.map((c) => (
                    <tr key={c.categoryId} className="hover:bg-slate-50/70">
                      <td className="px-4 py-2 font-medium text-slate-900">{c.category}</td>
                      <td className="px-3 py-2 text-right font-mono tabular-nums">{c.qty}</td>
                      <td className="px-3 py-2 text-right font-mono tabular-nums">
                        {formatMoney(c.grossSales, store.currency)}
                      </td>
                      <td className="px-3 py-2 text-right font-mono tabular-nums text-amber-700">
                        {formatMoney(c.discounts, store.currency)}
                      </td>
                      <td className="px-3 py-2 text-right font-mono tabular-nums font-semibold">
                        {formatMoney(c.netSales, store.currency)}
                      </td>
                      <td className="px-3 py-2 text-right font-mono tabular-nums text-teal-700">
                        {formatMoney(c.profit, store.currency)}
                      </td>
                      <td className="px-3 py-2 text-right font-mono tabular-nums">{c.marginPct.toFixed(1)}%</td>
                      <td className="px-4 py-2 text-right font-mono tabular-nums text-slate-600">
                        {c.sharePct.toFixed(1)}%
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          )}

          {dimension === 'payment' && (
            <table className="w-full text-xs">
              <thead className="bg-slate-50 border-b border-slate-200 text-slate-500 sticky top-0">
                <tr>
                  <th className="text-left px-4 py-2 font-medium">Payment Method</th>
                  <th className="text-right px-3 py-2 font-medium">Transactions</th>
                  <th className="text-right px-4 py-2 font-medium">Total Collected</th>
                  <th className="text-right px-4 py-2 font-medium">Share</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {(() => {
                  const totalAll = paymentRows.reduce((a, b) => a + b.total, 0);
                  if (paymentRows.length === 0) {
                    return (
                      <tr>
                        <td colSpan={4} className="px-4 py-8 text-center text-slate-500">
                          No payment records in this range.
                        </td>
                      </tr>
                    );
                  }
                  return paymentRows.map((p) => (
                    <tr key={p.method} className="hover:bg-slate-50/70">
                      <td className="px-4 py-2.5 font-medium text-slate-900">{p.label}</td>
                      <td className="px-3 py-2.5 text-right font-mono tabular-nums">{p.count}</td>
                      <td className="px-4 py-2.5 text-right font-mono tabular-nums font-semibold">
                        {formatMoney(p.total, store.currency)}
                      </td>
                      <td className="px-4 py-2.5 text-right font-mono tabular-nums text-slate-600">
                        {totalAll > 0 ? ((p.total / totalAll) * 100).toFixed(1) : '0.0'}%
                      </td>
                    </tr>
                  ));
                })()}
              </tbody>
            </table>
          )}

          {dimension === 'cashier' && (
            <table className="w-full text-xs">
              <thead className="bg-slate-50 border-b border-slate-200 text-slate-500 sticky top-0">
                <tr>
                  <th className="text-left px-4 py-2 font-medium">Cashier</th>
                  <th className="text-right px-3 py-2 font-medium">Txns</th>
                  <th className="text-right px-3 py-2 font-medium">Gross Sales</th>
                  <th className="text-right px-3 py-2 font-medium">Discounts (%)</th>
                  <th className="text-right px-3 py-2 font-medium">Tax</th>
                  <th className="text-right px-3 py-2 font-medium">Refunds</th>
                  <th className="text-right px-3 py-2 font-medium">Voids</th>
                  <th className="text-right px-3 py-2 font-medium">Net Sales</th>
                  <th className="text-right px-4 py-2 font-medium">Avg Ticket</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {cashierRows.length === 0 ? (
                  <tr>
                    <td colSpan={9} className="px-4 py-8 text-center text-slate-500">
                      No cashier activity in this range.
                    </td>
                  </tr>
                ) : (
                  cashierRows.map((c) => (
                    <tr key={c.key} className="hover:bg-slate-50/70">
                      <td className="px-4 py-2">
                        <div className="font-medium text-slate-900">{c.cashierName}</div>
                        {c.cashierEmail && (
                          <div className="text-[10px] text-slate-400">{c.cashierEmail}</div>
                        )}
                      </td>
                      <td className="px-3 py-2 text-right font-mono tabular-nums">{c.transactions}</td>
                      <td className="px-3 py-2 text-right font-mono tabular-nums">
                        {formatMoney(c.grossSales, store.currency)}
                      </td>
                      <td className="px-3 py-2 text-right font-mono tabular-nums text-amber-700">
                        {formatMoney(c.discounts, store.currency)}{' '}
                        <span className="text-[10px] text-slate-400">({c.discountRatePct.toFixed(1)}%)</span>
                      </td>
                      <td className="px-3 py-2 text-right font-mono tabular-nums text-teal-700">
                        {formatMoney(c.tax, store.currency)}
                      </td>
                      <td className="px-3 py-2 text-right font-mono tabular-nums text-red-600">
                        {formatMoney(c.refunds, store.currency)}
                      </td>
                      <td className="px-3 py-2 text-right font-mono tabular-nums text-slate-600">
                        {c.voidCount} ({formatMoney(c.voidTotal, store.currency)})
                      </td>
                      <td className="px-3 py-2 text-right font-mono tabular-nums font-semibold">
                        {formatMoney(c.netSales, store.currency)}
                      </td>
                      <td className="px-4 py-2 text-right font-mono tabular-nums text-slate-600">
                        {formatMoney(c.avgTicket, store.currency)}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </div>
  );
}
