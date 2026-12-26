import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import {
  computeSaleLineDiscountTotal,
  roundCurrencyAmount,
  formatTaxDisplayLabel,
  inferSaleTaxRate,
  type TaxDiscountComplianceReport,
} from '../lib/discount-tax';
import { formatMoney } from '../lib/format';
import {
  resolveSaleCashier,
  type ComparisonDelta,
  type SalesSummaryMetrics,
} from '../lib/sales-analytics';
import type { Sale, Shift, StoreSettings } from '../types/erp';

interface TaxDiscountReportPanelProps {
  store: StoreSettings;
  allRangeSales: Sale[];
  shifts: Shift[];
  summary: SalesSummaryMetrics;
  taxDiscountReport: TaxDiscountComplianceReport;
  previousPeriodLabel: string | null;
  comparisonRows: ComparisonDelta[];
}

export function TaxDiscountReportPanel({
  store,
  allRangeSales,
  shifts,
  summary,
  taxDiscountReport,
  previousPeriodLabel,
  comparisonRows,
}: TaxDiscountReportPanelProps) {
  const nonVoided = allRangeSales.filter((s) => s.status !== 'voided');

  const discountedInvoices = nonVoided
    .filter((s) => computeSaleLineDiscountTotal(s, store.currency) + (s.discountAmount || 0) > 0)
    .sort((a, b) => (b.saleDate || '').localeCompare(a.saleDate || ''));

  const taxExemptInvoices = nonVoided
    .filter((s) => Boolean(s.taxExempt))
    .sort((a, b) => (b.saleDate || '').localeCompare(a.saleDate || ''));

  const taxableSplitChart = [
    { name: 'Taxable Sales', amount: summary.taxableSales, color: '#0F766E' },
    { name: 'Tax-Exempt', amount: summary.taxExemptSales, color: '#D97706' },
    {
      name: 'Zero-Rate (0%)',
      amount: Math.max(0, summary.nonTaxableSales - summary.taxExemptSales),
      color: '#64748B',
    },
  ];

  const discSplitChart = [
    { name: 'Item / Rule Disc.', amount: summary.lineDiscountTotal, color: '#334155' },
    { name: 'Order Disc.', amount: summary.orderDiscountTotal, color: '#0284C7' },
  ];

  const renderDeltaBadge = (row: ComparisonDelta) => {
    if (row.delta === 0) {
      return <span className="font-mono text-slate-400">0 (0%)</span>;
    }
    const isGood = row.positiveIsGood ? row.delta > 0 : row.delta < 0;
    const tone = isGood ? 'text-teal-700' : 'text-red-600';
    const sign = row.delta > 0 ? '+' : '';
    const valStr = row.isCurrency
      ? `${sign}${formatMoney(row.delta, store.currency)}`
      : `${sign}${row.delta.toLocaleString('en-US')}`;
    const pctStr = row.deltaPct !== null ? ` (${sign}${row.deltaPct.toFixed(1)}%)` : '';
    return (
      <span className={`font-mono tabular-nums font-medium ${tone}`}>
        {valStr}
        {pctStr}
      </span>
    );
  };

  return (
    <div className="space-y-5">
      {/* Executive KPI Strip */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-6 gap-3.5">
        <div className="bg-white border border-slate-200 rounded-xl p-4">
          <div className="text-[11px] font-medium text-slate-500">Gross Sales (Pre-Disc.)</div>
          <div className="text-lg font-semibold text-slate-900 font-mono tabular-nums mt-1">
            {formatMoney(summary.grossBeforeDiscounts, store.currency)}
          </div>
          <div className="text-[10px] text-slate-400 mt-1">
            {summary.transactionCount} active invoices
          </div>
        </div>
        <div className="bg-white border border-slate-200 rounded-xl p-4">
          <div className="text-[11px] font-medium text-slate-500">Total Discounts</div>
          <div className="text-lg font-semibold text-amber-700 font-mono tabular-nums mt-1">
            {formatMoney(summary.totalDiscount, store.currency)}
          </div>
          <div className="text-[10px] text-slate-400 mt-1">
            {summary.effectiveDiscountPct.toFixed(2)}% of gross · {summary.discountedCount} inv
          </div>
        </div>
        <div className="bg-white border border-slate-200 rounded-xl p-4">
          <div className="text-[11px] font-medium text-slate-500">Total Tax Collected</div>
          <div className="text-lg font-semibold text-teal-700 font-mono tabular-nums mt-1">
            {formatMoney(summary.totalTax, store.currency)}
          </div>
          <div className="text-[10px] text-slate-400 mt-1">
            Eff. rate {summary.effectiveTaxRatePct.toFixed(2)}%
          </div>
        </div>
        <div className="bg-white border border-slate-200 rounded-xl p-4">
          <div className="text-[11px] font-medium text-slate-500">Grand Total (Invoiced)</div>
          <div className="text-lg font-semibold text-slate-900 font-mono tabular-nums mt-1">
            {formatMoney(summary.grandTotal, store.currency)}
          </div>
          <div className="text-[10px] text-slate-400 mt-1">
            Avg {formatMoney(summary.averageTransactionValue, store.currency)} / txn
          </div>
        </div>
        <div className="bg-white border border-slate-200 rounded-xl p-4">
          <div className="text-[11px] font-medium text-slate-500">Refunds & Voids</div>
          <div className="text-lg font-semibold text-red-600 font-mono tabular-nums mt-1">
            {formatMoney(summary.refundTotal, store.currency)}
          </div>
          <div className="text-[10px] text-slate-400 mt-1">
            {summary.refundCount} ref · {summary.voidCount} void ({formatMoney(summary.voidTotal, store.currency)})
          </div>
        </div>
        <div className="bg-white border border-slate-200 rounded-xl p-4">
          <div className="text-[11px] font-medium text-slate-500">Net Sales (Post-Refund)</div>
          <div className="text-lg font-semibold text-slate-900 font-mono tabular-nums mt-1">
            {formatMoney(summary.netSales, store.currency)}
          </div>
          <div className="text-[10px] text-slate-400 mt-1">
            Taxable {formatMoney(summary.taxableSales, store.currency)}
          </div>
        </div>
      </div>

      {/* Visual Breakdown Row */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
        <div className="bg-white border border-slate-200 rounded-xl p-5">
          <div className="flex items-start justify-between gap-2 mb-3">
            <div>
              <h3 className="text-sm font-semibold text-slate-900">
                Taxable vs Non-Taxable Sales
              </h3>
              <p className="text-[11px] text-slate-500">
                Net base before tax · Excludes voided invoices
              </p>
            </div>
            <div className="text-right text-[11px] font-mono tabular-nums text-slate-600">
              <div>Taxable: {formatMoney(summary.taxableSales, store.currency)}</div>
              <div>Non-Taxable: {formatMoney(summary.nonTaxableSales, store.currency)}</div>
            </div>
          </div>
          <div className="h-52">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={taxableSplitChart} layout="vertical" margin={{ left: 16, right: 16 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#E2E8F0" />
                <XAxis type="number" tick={{ fontSize: 10 }} stroke="#94A3B8" />
                <YAxis type="category" dataKey="name" width={104} tick={{ fontSize: 11 }} stroke="#475569" />
                <Tooltip formatter={(val) => formatMoney(Number(val), store.currency)} />
                <Bar dataKey="amount" radius={[0, 6, 6, 0]}>
                  {taxableSplitChart.map((entry) => (
                    <Cell key={entry.name} fill={entry.color} />
                  ))}
                </Bar>
              </BarChart>
            </ResponsiveContainer>
          </div>
          <div className="mt-3 pt-3 border-t border-slate-100 grid grid-cols-3 gap-2 text-[11px]">
            <div>
              <div className="text-slate-500">Tax-Exclusive Sales</div>
              <div className="font-mono font-medium text-slate-900">
                {formatMoney(taxDiscountReport.taxExclusiveSales, store.currency)}
              </div>
            </div>
            <div>
              <div className="text-slate-500">Tax-Inclusive Sales</div>
              <div className="font-mono font-medium text-slate-900">
                {formatMoney(taxDiscountReport.taxInclusiveSales, store.currency)}
              </div>
            </div>
            <div>
              <div className="text-slate-500">Tax-Exempt Invoices</div>
              <div className="font-mono font-medium text-amber-700">
                {taxDiscountReport.taxExemptInvoiceCount}
              </div>
            </div>
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-5">
          <div className="flex items-start justify-between gap-2 mb-3">
            <div>
              <h3 className="text-sm font-semibold text-slate-900">Discount Composition</h3>
              <p className="text-[11px] text-slate-500">
                Item / pricing-rule discounts vs order-level discounts
              </p>
            </div>
            <div className="text-right text-[11px] font-mono tabular-nums text-slate-600">
              <div>Total: {formatMoney(summary.totalDiscount, store.currency)}</div>
              <div>Reason logged: {taxDiscountReport.reasonRecordedDiscountCount}</div>
            </div>
          </div>
          <div className="h-52">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={discSplitChart} layout="vertical" margin={{ left: 16, right: 16 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#E2E8F0" />
                <XAxis type="number" tick={{ fontSize: 10 }} stroke="#94A3B8" />
                <YAxis type="category" dataKey="name" width={116} tick={{ fontSize: 11 }} stroke="#475569" />
                <Tooltip formatter={(val) => formatMoney(Number(val), store.currency)} />
                <Bar dataKey="amount" radius={[0, 6, 6, 0]}>
                  {discSplitChart.map((entry) => (
                    <Cell key={entry.name} fill={entry.color} />
                  ))}
                </Bar>
              </BarChart>
            </ResponsiveContainer>
          </div>
          <div className="mt-3 pt-3 border-t border-slate-100 grid grid-cols-3 gap-2 text-[11px]">
            <div>
              <div className="text-slate-500">Item / Rule Disc.</div>
              <div className="font-mono font-medium text-slate-900">
                {formatMoney(summary.lineDiscountTotal, store.currency)}
              </div>
            </div>
            <div>
              <div className="text-slate-500">Order Discounts</div>
              <div className="font-mono font-medium text-slate-900">
                {formatMoney(summary.orderDiscountTotal, store.currency)}
              </div>
            </div>
            <div>
              <div className="text-slate-500">Percent Disc. Inv.</div>
              <div className="font-mono font-medium text-slate-900">
                {taxDiscountReport.percentDiscountInvoiceCount}
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Period Comparison */}
      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        <div className="px-5 py-3.5 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-semibold text-slate-900">Period Comparison</h3>
            <p className="text-[11px] text-slate-500">
              {previousPeriodLabel
                ? `Current selection vs preceding equal window (${previousPeriodLabel})`
                : 'Select a bounded date range (Today, 7d, 30d, This Month, or Custom) to compare against the previous period.'}
            </p>
          </div>
        </div>
        {previousPeriodLabel && (
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="bg-slate-50 border-b border-slate-200 text-slate-500">
                <tr>
                  <th className="text-left px-4 py-2.5 font-medium">Metric</th>
                  <th className="text-right px-4 py-2.5 font-medium">Current Period</th>
                  <th className="text-right px-4 py-2.5 font-medium">Previous Period</th>
                  <th className="text-right px-4 py-2.5 font-medium">Change (Delta)</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {comparisonRows.map((row) => (
                  <tr key={row.key} className="hover:bg-slate-50/70">
                    <td className="px-4 py-2.5 text-slate-800 font-medium">{row.label}</td>
                    <td className="px-4 py-2.5 text-right font-mono tabular-nums font-semibold text-slate-900">
                      {row.isCurrency
                        ? formatMoney(row.current, store.currency)
                        : row.current.toLocaleString('en-US')}
                    </td>
                    <td className="px-4 py-2.5 text-right font-mono tabular-nums text-slate-500">
                      {row.isCurrency
                        ? formatMoney(row.previous, store.currency)
                        : row.previous.toLocaleString('en-US')}
                    </td>
                    <td className="px-4 py-2.5 text-right">{renderDeltaBadge(row)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Tax Compliance Breakdown by Rate & Mode */}
      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        <div className="px-5 py-3.5 border-b border-slate-200">
          <h3 className="text-sm font-semibold text-slate-900">
            Tax Compliance Breakdown by Rate & Mode
          </h3>
          <p className="text-[11px] text-slate-500">
            Reconciled from immutable invoice snapshots
            {store.taxRegistrationNo ? ` · TIN: ${store.taxRegistrationNo}` : ''}
          </p>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead className="bg-slate-50 border-b border-slate-200 text-slate-500">
              <tr>
                <th className="text-left px-4 py-2.5 font-medium">Tax Rate / Label</th>
                <th className="text-left px-4 py-2.5 font-medium">Mode</th>
                <th className="text-right px-4 py-2.5 font-medium">Invoices</th>
                <th className="text-right px-4 py-2.5 font-medium">Taxable Base</th>
                <th className="text-right px-4 py-2.5 font-medium">Tax Collected</th>
                <th className="text-right px-4 py-2.5 font-medium">Gross Invoiced</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {taxDiscountReport.byTaxRate.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-4 py-8 text-center text-slate-500">
                    No sales recorded in this date range.
                  </td>
                </tr>
              ) : (
                taxDiscountReport.byTaxRate.map((b) => (
                  <tr key={b.key} className="hover:bg-slate-50/70">
                    <td className="px-4 py-2.5 font-medium text-slate-900">
                      {formatTaxDisplayLabel({
                        taxLabel: b.taxLabel,
                        taxRate: b.taxRate,
                        taxMode: b.taxMode,
                        taxExempt: b.taxExempt,
                      })}
                    </td>
                    <td className="px-4 py-2.5 text-slate-600 capitalize">
                      {b.taxExempt ? 'Exempt' : b.taxMode}
                    </td>
                    <td className="px-4 py-2.5 text-right font-mono tabular-nums">{b.invoices}</td>
                    <td className="px-4 py-2.5 text-right font-mono tabular-nums">
                      {formatMoney(b.taxableSales, store.currency)}
                    </td>
                    <td className="px-4 py-2.5 text-right font-mono tabular-nums font-semibold text-teal-700">
                      {formatMoney(b.taxCollected, store.currency)}
                    </td>
                    <td className="px-4 py-2.5 text-right font-mono tabular-nums font-medium">
                      {formatMoney(b.totalSales, store.currency)}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Discount & Tax-Exemption Compliance Registers */}
      <div className="grid grid-cols-1 xl:grid-cols-2 gap-5">
        <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
          <div className="px-5 py-3.5 border-b border-slate-200">
            <h3 className="text-sm font-semibold text-slate-900">
              Discounted Invoices Audit ({discountedInvoices.length})
            </h3>
            <p className="text-[11px] text-slate-500">
              Shows item + order discounts, % vs fixed type, cashier, and reason
            </p>
          </div>
          <div className="overflow-x-auto max-h-96">
            <table className="w-full text-xs">
              <thead className="bg-slate-50 border-b border-slate-200 text-slate-500 sticky top-0">
                <tr>
                  <th className="text-left px-3 py-2 font-medium">Invoice / Date</th>
                  <th className="text-left px-3 py-2 font-medium">Cashier</th>
                  <th className="text-right px-3 py-2 font-medium">Item</th>
                  <th className="text-right px-3 py-2 font-medium">Order</th>
                  <th className="text-left px-3 py-2 font-medium">Reason</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {discountedInvoices.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="px-4 py-8 text-center text-slate-500">
                      No discounted invoices in this period.
                    </td>
                  </tr>
                ) : (
                  discountedInvoices.map((s) => {
                    const cashier = resolveSaleCashier(s, shifts);
                    const lineDisc = computeSaleLineDiscountTotal(s, store.currency);
                    const orderDisc = roundCurrencyAmount(s.discountAmount || 0, store.currency);
                    return (
                      <tr key={s.id} className="hover:bg-slate-50/70">
                        <td className="px-3 py-2">
                          <div className="font-mono font-medium text-slate-900">{s.invoiceNo}</div>
                          <div className="text-[10px] text-slate-400">{s.saleDate}</div>
                        </td>
                        <td className="px-3 py-2 text-slate-600">{cashier.name}</td>
                        <td className="px-3 py-2 text-right font-mono tabular-nums text-slate-700">
                          {formatMoney(lineDisc, store.currency)}
                        </td>
                        <td className="px-3 py-2 text-right font-mono tabular-nums text-amber-700">
                          {formatMoney(orderDisc, store.currency)}
                          {s.discountType === 'percent' && (s.discountValue ?? 0) > 0 && (
                            <div className="text-[10px] text-slate-400">({s.discountValue}%)</div>
                          )}
                        </td>
                        <td className="px-3 py-2 text-slate-600 max-w-[160px] truncate" title={s.discountReason || ''}>
                          {s.discountReason || '—'}
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
          <div className="px-5 py-3.5 border-b border-slate-200">
            <h3 className="text-sm font-semibold text-slate-900">
              Tax-Exempt Invoices Audit ({taxExemptInvoices.length})
            </h3>
            <p className="text-[11px] text-slate-500">
              Mandatory exemption reason tracking for tax compliance reviews
            </p>
          </div>
          <div className="overflow-x-auto max-h-96">
            <table className="w-full text-xs">
              <thead className="bg-slate-50 border-b border-slate-200 text-slate-500 sticky top-0">
                <tr>
                  <th className="text-left px-3 py-2 font-medium">Invoice / Date</th>
                  <th className="text-left px-3 py-2 font-medium">Cashier</th>
                  <th className="text-right px-3 py-2 font-medium">Net Base</th>
                  <th className="text-left px-3 py-2 font-medium">Exemption Reason</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {taxExemptInvoices.length === 0 ? (
                  <tr>
                    <td colSpan={4} className="px-4 py-8 text-center text-slate-500">
                      No tax-exempt invoices in this period.
                    </td>
                  </tr>
                ) : (
                  taxExemptInvoices.map((s) => {
                    const cashier = resolveSaleCashier(s, shifts);
                    const netBase = Math.max(0, roundCurrencyAmount(s.subtotal - (s.discountAmount || 0), store.currency));
                    return (
                      <tr key={s.id} className="hover:bg-slate-50/70">
                        <td className="px-3 py-2">
                          <div className="font-mono font-medium text-slate-900">{s.invoiceNo}</div>
                          <div className="text-[10px] text-slate-400">
                            {s.saleDate} · {inferSaleTaxRate(s)}% waived
                          </div>
                        </td>
                        <td className="px-3 py-2 text-slate-600">{cashier.name}</td>
                        <td className="px-3 py-2 text-right font-mono tabular-nums font-medium text-slate-900">
                          {formatMoney(netBase, store.currency)}
                        </td>
                        <td className="px-3 py-2 text-amber-800 max-w-[200px] truncate" title={s.taxExemptReason || ''}>
                          {s.taxExemptReason || 'Unspecified'}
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
    </div>
  );
}
