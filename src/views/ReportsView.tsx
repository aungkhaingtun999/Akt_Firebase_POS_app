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
import {
  Download,
  FileSpreadsheet,
  Printer,
  Search,
  SlidersHorizontal,
} from 'lucide-react';
import { ReportExportModal } from '../components/ReportExportModal';
import { SalesAnalyticsPanel } from '../components/SalesAnalyticsPanel';
import { TaxDiscountReportPanel } from '../components/TaxDiscountReportPanel';
import { AccountingReconciliationPanel } from '../components/AccountingReconciliationPanel';
import { summarizeExpiryAlerts } from '../lib/expiry';
import {
  buildWarehouseBalancesCsv,
  computeWarehouseStockBalances,
} from '../lib/stockTransfer';
import {
  aggregateTaxDiscountReport,
  computeSaleLineDiscountTotal,
  formatTaxDisplayLabel,
  inferSaleTaxRate,
  inferSaleTaxableAmount,
} from '../lib/discount-tax';
import {
  aggregateDailyDetailBreakdown,
  aggregateHourlyBreakdown,
  aggregateMonthlyBreakdown,
  aggregateSalesByCashier,
  aggregateSalesByCategory,
  computePeriodComparison,
  computeSalesSummaryMetrics,
  getPreviousPeriodBounds,
  resolveSaleCashier,
} from '../lib/sales-analytics';
import {
  PAYMENT_METHOD_LABELS,
  exportToCsv,
  formatMoney,
  formatNumber,
  formatPaymentSummary,
  todayIsoDate,
} from '../lib/format';
import {
  exportSectionsToExcel,
  triggerA4ReportPrint,
  type ExportSectionData,
  type PaperOrientation,
  type ReportSectionKey,
} from '../lib/reportExport';
import type {
  CashDrawerTransaction,
  Category,
  Customer,
  Expense,
  FifoLot,
  InventoryMovement,
  JournalEntry,
  PaymentMethod,
  Product,
  Purchase,
  Refund,
  Sale,
  Shift,
  StoreSettings,
  Supplier,
  SupplierPayment,
  Warehouse,
} from '../types/erp';
import {
  SUPPLIER_PAYMENT_METHOD_LABELS,
  daysOverdue,
} from '../services/supplierApService';

interface ReportsViewProps {
  store: StoreSettings;
  sales: Sale[];
  purchases: Purchase[];
  expenses: Expense[];
  products: Product[];
  fifoLots: FifoLot[];
  categories?: Category[];
  customers?: Customer[];
  suppliers?: Supplier[];
  supplierPayments?: SupplierPayment[];
  shifts?: Shift[];
  refunds?: Refund[];
  journalEntries?: JournalEntry[];
  movements?: InventoryMovement[];
  cashDrawerTransactions?: CashDrawerTransaction[];
  warehouses?: Warehouse[];
  canReverseEntries?: boolean;
}

type ReportTab =
  | 'pnl'
  | 'accounting'
  | 'tax_discount'
  | 'analytics'
  | 'daily'
  | 'products'
  | 'invoices'
  | 'payments'
  | 'expenses'
  | 'purchases'
  | 'parties'
  | 'inventory'
  | 'shifts';
type RangePreset = 'today' | '7d' | '30d' | 'month' | 'all' | 'custom';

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

function firstDayOfMonth(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-01`;
}

function fmtMsDateTime(ms?: number): string {
  if (!ms) return '—';
  return new Date(ms).toLocaleString('en-GB', {
    year: 'numeric',
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function getSaleMs(sale: Sale): number {
  const ts = sale.createdAt;
  if (ts && typeof ts === 'object' && 'seconds' in ts) {
    return (ts as { seconds: number }).seconds * 1000;
  }
  return 0;
}

export function ReportsView({
  store,
  sales,
  purchases,
  expenses,
  products,
  fifoLots,
  categories = [],
  customers = [],
  suppliers = [],
  supplierPayments = [],
  shifts = [],
  refunds = [],
  journalEntries = [],
  movements = [],
  cashDrawerTransactions = [],
  warehouses = [],
  canReverseEntries = false,
}: ReportsViewProps) {
  const [tab, setTab] = useState<ReportTab>('pnl');
  const [preset, setPreset] = useState<RangePreset>('30d');
  const [customFrom, setCustomFrom] = useState(subtractDays(30));
  const [customTo, setCustomTo] = useState(todayIsoDate());

  // Tab-level filters
  const [productSearch, setProductSearch] = useState('');
  const [productCatFilter, setProductCatFilter] = useState('all');
  const [invoiceSearch, setInvoiceSearch] = useState('');
  const [invoiceModeFilter, setInvoiceModeFilter] = useState<'all' | 'retail' | 'wholesale'>('all');
  const [invoiceStatusFilter, setInvoiceStatusFilter] = useState<string>('all');
  const [expenseCatFilter, setExpenseCatFilter] = useState('all');
  const [inventoryWarehouseFilter, setInventoryWarehouseFilter] = useState('all');

  // Export builder & print payload
  const [exportModalOpen, setExportModalOpen] = useState(false);
  const [printJob, setPrintJob] = useState<{
    title: string;
    note: string;
    preparedBy: string;
    orientation: PaperOrientation;
    keys: ReportSectionKey[];
  } | null>(null);

  const dateBounds = useMemo(() => {
    const today = todayIsoDate();
    if (preset === 'today') return { from: today, to: today, label: `Today (${today})` };
    if (preset === '7d') {
      const from = subtractDays(6);
      return { from, to: today, label: `${from} to ${today}` };
    }
    if (preset === '30d') {
      const from = subtractDays(29);
      return { from, to: today, label: `${from} to ${today}` };
    }
    if (preset === 'month') {
      const from = firstDayOfMonth();
      return { from, to: today, label: `This Month (${from} to ${today})` };
    }
    if (preset === 'custom') {
      const from = customFrom || '0000-01-01';
      const to = customTo || '9999-12-31';
      return { from, to, label: `${customFrom || 'Start'} to ${customTo || 'Today'}` };
    }
    return { from: '0000-01-01', to: '9999-12-31', label: 'All Time' };
  }, [preset, customFrom, customTo]);

  const categoryMap = useMemo(
    () => new Map(categories.map((c) => [c.id, c.name])),
    [categories],
  );
  const productMap = useMemo(
    () => new Map(products.map((p) => [p.id, p])),
    [products],
  );

  const filteredSales = useMemo(
    () =>
      sales.filter(
        (s) =>
          s.status !== 'voided' &&
          s.saleDate >= dateBounds.from &&
          s.saleDate <= dateBounds.to,
      ),
    [sales, dateBounds],
  );

  const allRangeSales = useMemo(
    () =>
      sales.filter(
        (s) => s.saleDate >= dateBounds.from && s.saleDate <= dateBounds.to,
      ),
    [sales, dateBounds],
  );

  const filteredInvoices = useMemo(() => {
    const q = invoiceSearch.trim().toLowerCase();
    return allRangeSales.filter((s) => {
      const mode = s.saleType || s.pricingTier;
      if (invoiceModeFilter !== 'all' && mode !== invoiceModeFilter) return false;
      if (invoiceStatusFilter !== 'all' && s.status !== invoiceStatusFilter) return false;
      if (!q) return true;
      return (
        s.invoiceNo.toLowerCase().includes(q) ||
        (s.customerName?.toLowerCase().includes(q) ?? false) ||
        formatPaymentSummary(s.paymentMethod, s.splitPayments).toLowerCase().includes(q)
      );
    });
  }, [allRangeSales, invoiceSearch, invoiceModeFilter, invoiceStatusFilter]);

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

  const visibleExpenses = useMemo(
    () =>
      expenseCatFilter === 'all'
        ? filteredExpenses
        : filteredExpenses.filter((e) => e.category === expenseCatFilter),
    [filteredExpenses, expenseCatFilter],
  );

  const filteredShifts = useMemo(() => {
    const fromMs =
      dateBounds.from === '0000-01-01' ? 0 : new Date(`${dateBounds.from}T00:00:00`).getTime();
    const toMs =
      dateBounds.to === '9999-12-31'
        ? Number.MAX_SAFE_INTEGER
        : new Date(`${dateBounds.to}T23:59:59`).getTime();
    return [...shifts]
      .filter((sh) => sh.openedAtMs >= fromMs && sh.openedAtMs <= toMs)
      .sort((a, b) => b.openedAtMs - a.openedAtMs);
  }, [shifts, dateBounds]);

  const rangeRefundCount = useMemo(() => {
    const fromMs =
      dateBounds.from === '0000-01-01' ? 0 : new Date(`${dateBounds.from}T00:00:00`).getTime();
    const toMs =
      dateBounds.to === '9999-12-31'
        ? Number.MAX_SAFE_INTEGER
        : new Date(`${dateBounds.to}T23:59:59`).getTime();
    return refunds.filter((r) => {
      const ts = r.createdAt;
      if (ts && typeof ts === 'object' && 'seconds' in ts) {
        const ms = (ts as { seconds: number }).seconds * 1000;
        return ms >= fromMs && ms <= toMs;
      }
      return true;
    }).length;
  }, [refunds, dateBounds]);

  const taxDiscountReport = useMemo(
    () => aggregateTaxDiscountReport(filteredSales),
    [filteredSales],
  );

  const salesSummary = useMemo(
    () => computeSalesSummaryMetrics(allRangeSales),
    [allRangeSales],
  );

  const previousPeriod = useMemo(
    () => getPreviousPeriodBounds(dateBounds.from, dateBounds.to),
    [dateBounds],
  );

  const previousRangeSales = useMemo(() => {
    if (!previousPeriod) return [];
    return sales.filter(
      (s) => s.saleDate >= previousPeriod.from && s.saleDate <= previousPeriod.to,
    );
  }, [sales, previousPeriod]);

  const previousSummary = useMemo(
    () => computeSalesSummaryMetrics(previousRangeSales),
    [previousRangeSales],
  );

  const comparisonRows = useMemo(
    () => computePeriodComparison(salesSummary, previousSummary),
    [salesSummary, previousSummary],
  );

  const categoryBreakdown = useMemo(
    () => aggregateSalesByCategory(filteredSales, products, categories),
    [filteredSales, products, categories],
  );

  const cashierBreakdown = useMemo(
    () => aggregateSalesByCashier(allRangeSales, shifts),
    [allRangeSales, shifts],
  );

  const hourlyBreakdown = useMemo(
    () => aggregateHourlyBreakdown(filteredSales),
    [filteredSales],
  );

  const monthlyBreakdown = useMemo(
    () => aggregateMonthlyBreakdown(allRangeSales),
    [allRangeSales],
  );

  const dailyDetailBreakdown = useMemo(
    () => aggregateDailyDetailBreakdown(allRangeSales),
    [allRangeSales],
  );

  const pnl = useMemo(() => {
    const grossSales = filteredSales.reduce((acc, s) => acc + s.total, 0);
    const totalDiscounts = taxDiscountReport.totalDiscountsGranted;
    const totalTax = taxDiscountReport.taxCollected;
    const totalRefunds = filteredSales.reduce((acc, s) => acc + (s.refundedAmount || 0), 0);
    const netRevenue = grossSales - totalRefunds;
    const fifoCogs = filteredSales.reduce((acc, s) => acc + s.totalCogs, 0);
    const grossProfit = netRevenue - fifoCogs;
    const operatingExpenses = filteredExpenses.reduce((acc, e) => acc + e.amount, 0);
    const netProfit = grossProfit - operatingExpenses;
    const totalPurchases = filteredPurchases.reduce((acc, p) => acc + p.total, 0);
    const purchasesPaid = filteredPurchases.reduce((acc, p) => acc + p.paidAmount, 0);
    const grossMarginPct = netRevenue > 0 ? (grossProfit / netRevenue) * 100 : 0;
    const netMarginPct = netRevenue > 0 ? (netProfit / netRevenue) * 100 : 0;
    const avgTicket = filteredSales.length > 0 ? grossSales / filteredSales.length : 0;
    const voidedCount = allRangeSales.filter((s) => s.status === 'voided').length;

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
      purchasesPaid,
      grossMarginPct,
      netMarginPct,
      avgTicket,
      voidedCount,
    };
  }, [filteredSales, allRangeSales, filteredExpenses, filteredPurchases, taxDiscountReport]);

  const retailWholesaleBreakdown = useMemo(() => {
    const calc = (mode: 'retail' | 'wholesale') => {
      const list = filteredSales.filter((s) => (s.saleType || s.pricingTier) === mode);
      const revenue = list.reduce((acc, s) => acc + (s.total - (s.refundedAmount || 0)), 0);
      const cogs = list.reduce((acc, s) => acc + s.totalCogs, 0);
      const discounts = list.reduce((acc, s) => acc + (s.discountAmount || 0), 0);
      const overrides = list.filter((s) => s.manualModeOverride).length;
      return {
        mode,
        label: mode === 'wholesale' ? 'Wholesale' : 'Retail',
        invoices: list.length,
        revenue,
        cogs,
        profit: revenue - cogs,
        discounts,
        overrides,
      };
    };
    return [calc('retail'), calc('wholesale')];
  }, [filteredSales]);

  const expenseByCategory = useMemo(() => {
    const map = new Map<string, { category: string; count: number; amount: number }>();
    for (const e of filteredExpenses) {
      const cur = map.get(e.category) ?? { category: e.category, count: 0, amount: 0 };
      cur.count += 1;
      cur.amount += e.amount;
      map.set(e.category, cur);
    }
    return Array.from(map.values()).sort((a, b) => b.amount - a.amount);
  }, [filteredExpenses]);

  const dailySeries = useMemo(() => {
    const map = new Map<
      string,
      {
        date: string;
        revenue: number;
        cogs: number;
        expenses: number;
        netProfit: number;
        invoices: number;
      }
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
      {
        productId: string;
        sku: string;
        name: string;
        category: string;
        categoryId: string;
        qty: number;
        revenue: number;
        cogs: number;
        profit: number;
      }
    >();
    for (const s of filteredSales) {
      for (const item of s.items) {
        const prod = productMap.get(item.productId);
        const catId = prod?.categoryId || '';
        const catName = catId ? categoryMap.get(catId) || 'Uncategorized' : 'Uncategorized';
        const cur = map.get(item.productId) ?? {
          productId: item.productId,
          sku: item.sku,
          name: item.name,
          category: catName,
          categoryId: catId,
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
  }, [filteredSales, productMap, categoryMap]);

  const visibleProducts = useMemo(() => {
    const q = productSearch.trim().toLowerCase();
    return productPerf.filter((row) => {
      if (productCatFilter !== 'all' && row.categoryId !== productCatFilter) return false;
      if (!q) return true;
      return (
        row.sku.toLowerCase().includes(q) ||
        row.name.toLowerCase().includes(q) ||
        row.category.toLowerCase().includes(q)
      );
    });
  }, [productPerf, productSearch, productCatFilter]);

  const paymentBreakdown = useMemo(() => {
    const map = new Map<PaymentMethod, { method: PaymentMethod; label: string; count: number; total: number }>();
    const addEntry = (method: PaymentMethod, amount: number) => {
      const cur = map.get(method) ?? {
        method,
        label: PAYMENT_METHOD_LABELS[method] || method,
        count: 0,
        total: 0,
      };
      cur.count += 1;
      cur.total += amount;
      map.set(method, cur);
    };
    for (const s of filteredSales) {
      if (s.paymentMethod === 'split' && s.splitPayments && s.splitPayments.length > 0) {
        let changeLeft = Math.max(0, s.changeGiven || 0);
        for (const part of s.splitPayments) {
          let netPart = Math.max(0, part.amount);
          if (part.method === 'cash' && changeLeft > 0) {
            const take = Math.min(netPart, changeLeft);
            netPart -= take;
            changeLeft -= take;
          }
          if (netPart > 0) addEntry(part.method, netPart);
        }
      } else {
        addEntry(s.paymentMethod, s.total);
      }
    }
    return Array.from(map.values()).sort((a, b) => b.total - a.total);
  }, [filteredSales]);

  const partyMetrics = useMemo(() => {
    const sortedCustomers = [...customers].sort((a, b) => b.balance - a.balance || b.totalSpent - a.totalSpent);
    const sortedSuppliers = [...suppliers].sort((a, b) => b.balance - a.balance || b.totalPurchased - a.totalPurchased);
    return {
      sortedCustomers,
      sortedSuppliers,
      totalReceivable: customers.reduce((acc, c) => acc + Math.max(0, c.balance), 0),
      debtorCount: customers.filter((c) => c.balance > 0).length,
      totalPayable: suppliers.reduce((acc, s) => acc + Math.max(0, s.balance), 0),
      creditorCount: suppliers.filter((s) => s.balance > 0).length,
    };
  }, [customers, suppliers]);

  const apAging = useMemo(() => {
    const map = new Map<
      string,
      {
        supplierId: string;
        supplierName: string;
        current: number;
        d1_30: number;
        d31_60: number;
        d61_90: number;
        d90p: number;
        total: number;
      }
    >();
    let totalOpen = 0;
    for (const po of purchases) {
      if (po.status === 'cancelled') continue;
      const unpaid = Math.max(0, Math.round(po.total - po.paidAmount));
      if (unpaid <= 0) continue;
      totalOpen += unpaid;
      const key = po.supplierId || 'unknown';
      const entry = map.get(key) ?? {
        supplierId: key,
        supplierName: po.supplierName || 'Unknown Supplier',
        current: 0,
        d1_30: 0,
        d31_60: 0,
        d61_90: 0,
        d90p: 0,
        total: 0,
      };
      const overdue = daysOverdue(po.dueDate);
      if (overdue <= 0) entry.current += unpaid;
      else if (overdue <= 30) entry.d1_30 += unpaid;
      else if (overdue <= 60) entry.d31_60 += unpaid;
      else if (overdue <= 90) entry.d61_90 += unpaid;
      else entry.d90p += unpaid;
      entry.total += unpaid;
      map.set(key, entry);
    }
    return {
      rows: Array.from(map.values()).sort((a, b) => b.total - a.total),
      totalOpen,
    };
  }, [purchases]);

  const supplierOutflows = useMemo(() => {
    const rows = supplierPayments
      .filter((p) => p.paymentDate >= dateBounds.from && p.paymentDate <= dateBounds.to)
      .sort((a, b) => b.paymentDate.localeCompare(a.paymentDate) || b.createdAtMs - a.createdAtMs);
    let drawerTotal = 0;
    let safeTotal = 0;
    let bankTotal = 0;
    for (const p of rows) {
      if (p.status !== 'posted') continue;
      for (const pt of p.parts) {
        if (pt.method === 'credit_note') continue;
        if (pt.method === 'cash' && pt.fundingSource === 'DRAWER') drawerTotal += pt.amount;
        else if (pt.method === 'cash') safeTotal += pt.amount;
        else bankTotal += pt.amount;
      }
    }
    return { rows, drawerTotal, safeTotal, bankTotal };
  }, [supplierPayments, dateBounds]);

  const expirySummary = useMemo(
    () =>
      summarizeExpiryAlerts(
        fifoLots,
        products,
        store.expiryAlertDays ?? 30,
        inventoryWarehouseFilter,
      ),
    [fifoLots, products, store.expiryAlertDays, inventoryWarehouseFilter],
  );

  const inventoryMetrics = useMemo(() => {
    const activeLots = fifoLots.filter(
      (l) =>
        l.qtyRemaining > 0 &&
        (inventoryWarehouseFilter === 'all' || l.warehouseId === inventoryWarehouseFilter),
    );
    const totalValuation = activeLots.reduce((acc, l) => acc + l.qtyRemaining * l.unitCost, 0);
    const totalUnits =
      inventoryWarehouseFilter === 'all'
        ? products.reduce((acc, p) => acc + p.stock, 0)
        : activeLots.reduce((acc, l) => acc + l.qtyRemaining, 0);
    const potentialRetail =
      inventoryWarehouseFilter === 'all'
        ? products.reduce((acc, p) => acc + p.stock * p.retailPrice, 0)
        : activeLots.reduce((acc, l) => {
            const p = productMap.get(l.productId);
            return acc + l.qtyRemaining * (p?.retailPrice ?? 0);
          }, 0);
    const reorderList = products
      .filter((p) => p.isActive && p.stock <= (p.minStock || store.lowStockThreshold))
      .sort((a, b) => a.stock - b.stock);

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
  }, [fifoLots, products, store.lowStockThreshold, productMap, inventoryWarehouseFilter]);

  const shiftRows = useMemo(() => {
    return filteredShifts.map((sh) => {
      let digitalSales = 0;
      if (sh.status === 'closed' && sh.closedAtMs) {
        digitalSales = sales
          .filter(
            (s) =>
              s.status !== 'voided' &&
              getSaleMs(s) >= sh.openedAtMs &&
              getSaleMs(s) <= sh.closedAtMs!,
          )
          .reduce((acc, s) => {
            if (s.paymentMethod === 'cash') return acc;
            const netTotal = Math.max(0, s.total - (s.refundedAmount || 0));
            if (s.paymentMethod === 'split' && s.splitPayments?.length) {
              const ratio = s.total > 0 ? netTotal / s.total : 0;
              const grossCash = s.splitPayments
                .filter((p) => p.method === 'cash')
                .reduce((a, p) => a + Math.max(0, p.amount), 0);
              const cappedCash = Math.min(s.total, Math.max(0, grossCash - (s.changeGiven || 0)));
              return acc + Math.round(Math.max(0, s.total - cappedCash) * ratio);
            }
            return acc + netTotal;
          }, 0);
      }
      return {
        ...sh,
        digitalSales,
      };
    });
  }, [filteredShifts, sales]);

  // Unified structured datasets for Excel (.xlsx), CSV, and A4 PDF / Print
  const exportSections: ExportSectionData[] = useMemo(() => {
    const expiryCombined = [...expirySummary.expiredItems, ...expirySummary.expiringSoonItems];
    return [
      {
        key: 'pnl',
        label: 'Profit & Loss Summary',
        sheetName: 'PnL Summary',
        headers: ['Metric', 'Amount'],
        rows: [
          ['Gross Sales Revenue', pnl.grossSales],
          ['Less: Customer Refunds', pnl.totalRefunds],
          ['Net Sales Revenue', pnl.netRevenue],
          ['Less: FIFO Cost of Goods Sold', pnl.fifoCogs],
          ['Gross Profit', pnl.grossProfit],
          ['Gross Margin %', Number(pnl.grossMarginPct.toFixed(1))],
          ['Less: Operating Expenses', pnl.operatingExpenses],
          ['Net Profit (Loss)', pnl.netProfit],
          ['Net Margin %', Number(pnl.netMarginPct.toFixed(1))],
          ['Item / Rule Discounts', taxDiscountReport.lineDiscountTotal],
          ['Order Discounts', taxDiscountReport.orderDiscountTotal],
          ['Total Discounts Granted', pnl.totalDiscounts],
          ['Taxable Net Sales', taxDiscountReport.taxableSales],
          ['Tax-Exempt Sales', taxDiscountReport.taxExemptSales],
          ['Tax Collected', pnl.totalTax],
          ['Effective Tax Rate %', Number(taxDiscountReport.effectiveTaxRatePct.toFixed(2))],
          ['Inventory Purchases Total', pnl.totalPurchases],
          ['Completed Invoices', filteredSales.length],
          ['Voided Invoices', pnl.voidedCount],
          ['Refund Records', rangeRefundCount],
        ],
        alignRightCols: [1],
      },
      {
        key: 'tax_discount',
        label: 'Tax & Discount Compliance Summary',
        sheetName: 'Tax & Discounts',
        headers: ['Tax Label', 'Rate %', 'Mode', 'Invoices', 'Taxable Base', 'Tax Collected', 'Gross Invoiced'],
        rows: taxDiscountReport.byTaxRate.map((b) => [
          b.taxExempt ? `${b.taxLabel} (Exempt)` : b.taxLabel,
          b.taxRate,
          b.taxExempt ? 'exempt' : b.taxMode,
          b.invoices,
          b.taxableSales,
          b.taxCollected,
          b.totalSales,
        ]),
        alignRightCols: [1, 3, 4, 5, 6],
      },
      {
        key: 'period_comparison',
        label: 'Period Comparison',
        sheetName: 'Period Compare',
        headers: ['Metric', 'Current Period', 'Previous Period', 'Delta', 'Delta %'],
        rows: comparisonRows.map((c) => [
          c.label,
          c.current,
          c.previous,
          c.delta,
          c.deltaPct ?? 0,
        ]),
        alignRightCols: [1, 2, 3, 4],
      },
      {
        key: 'discount_audit',
        label: 'Discounted Invoices Audit',
        sheetName: 'Discount Audit',
        headers: ['Invoice', 'Date', 'Cashier', 'Item Disc', 'Order Disc', 'Type', 'Value', 'Reason', 'Total'],
        rows: filteredSales
          .filter((s) => computeSaleLineDiscountTotal(s) + (s.discountAmount || 0) > 0)
          .map((s) => {
            const cashier = resolveSaleCashier(s, shifts);
            return [
              s.invoiceNo,
              s.saleDate,
              cashier.name,
              computeSaleLineDiscountTotal(s),
              s.discountAmount || 0,
              s.discountType || 'amount',
              s.discountValue ?? s.discountAmount ?? 0,
              s.discountReason || '',
              s.total,
            ];
          }),
        alignRightCols: [3, 4, 6, 8],
      },
      {
        key: 'tax_exempt_audit',
        label: 'Tax-Exempt Invoices Audit',
        sheetName: 'Tax Exempt Log',
        headers: ['Invoice', 'Date', 'Cashier', 'Waived Rate %', 'Net Base', 'Exemption Reason', 'Total'],
        rows: filteredSales
          .filter((s) => Boolean(s.taxExempt))
          .map((s) => {
            const cashier = resolveSaleCashier(s, shifts);
            return [
              s.invoiceNo,
              s.saleDate,
              cashier.name,
              inferSaleTaxRate(s),
              Math.max(0, Math.round(s.subtotal - (s.discountAmount || 0))),
              s.taxExemptReason || 'Unspecified',
              s.total,
            ];
          }),
        alignRightCols: [3, 4, 6],
      },
      {
        key: 'sales_by_category',
        label: 'Sales by Category',
        sheetName: 'By Category',
        headers: ['Category', 'Qty', 'Gross Sales', 'Item Discounts', 'Net Sales', 'COGS', 'Profit', 'Margin %', 'Share %'],
        rows: categoryBreakdown.map((c) => [
          c.category,
          c.qty,
          c.grossSales,
          c.discounts,
          c.netSales,
          c.cogs,
          c.profit,
          c.marginPct,
          c.sharePct,
        ]),
        alignRightCols: [1, 2, 3, 4, 5, 6, 7, 8],
      },
      {
        key: 'sales_by_cashier',
        label: 'Sales by Cashier',
        sheetName: 'By Cashier',
        headers: ['Cashier', 'Email', 'Txns', 'Gross Sales', 'Discounts', 'Discount %', 'Tax', 'Refunds', 'Voids', 'Void Total', 'Net Sales', 'Avg Ticket'],
        rows: cashierBreakdown.map((c) => [
          c.cashierName,
          c.cashierEmail,
          c.transactions,
          c.grossSales,
          c.discounts,
          c.discountRatePct,
          c.tax,
          c.refunds,
          c.voidCount,
          c.voidTotal,
          c.netSales,
          c.avgTicket,
        ]),
        alignRightCols: [2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
      },
      {
        key: 'sales_hourly',
        label: 'Hourly Sales Breakdown',
        sheetName: 'Hourly Sales',
        headers: ['Hour', 'Txns', 'Gross Sales', 'Discounts', 'Tax', 'Refunds', 'Net Sales'],
        rows: hourlyBreakdown.rows.map((h) => [
          h.label,
          h.transactions,
          h.grossSales,
          h.discounts,
          h.tax,
          h.refunds,
          h.netSales,
        ]),
        alignRightCols: [1, 2, 3, 4, 5, 6],
      },
      {
        key: 'sales_monthly',
        label: 'Monthly Sales Breakdown',
        sheetName: 'Monthly Sales',
        headers: ['Month', 'Txns', 'Gross Sales', 'Discounts', 'Tax', 'Refunds', 'Voids', 'Net Sales', 'Avg Ticket', 'Taxable Sales', 'Non-Taxable Sales'],
        rows: monthlyBreakdown.map((m) => [
          m.month,
          m.transactions,
          m.grossSales,
          m.discounts,
          m.tax,
          m.refunds,
          m.voidCount,
          m.netSales,
          m.avgTicket,
          m.taxableSales,
          m.nonTaxableSales,
        ]),
        alignRightCols: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
      },
      {
        key: 'retail_wholesale',
        label: 'Retail vs Wholesale Breakdown',
        sheetName: 'Retail vs Wholesale',
        headers: ['Mode', 'Invoices', 'Net Revenue', 'FIFO COGS', 'Gross Profit', 'Discounts', 'Manual Overrides'],
        rows: retailWholesaleBreakdown.map((r) => [
          r.label,
          r.invoices,
          r.revenue,
          r.cogs,
          r.profit,
          r.discounts,
          r.overrides,
        ]),
        alignRightCols: [1, 2, 3, 4, 5, 6],
      },
      {
        key: 'daily',
        label: 'Daily Sales Trend',
        sheetName: 'Daily Trend',
        headers: ['Date', 'Invoices', 'Net Revenue', 'FIFO COGS', 'Expenses', 'Net Profit'],
        rows: dailySeries.map((d) => [d.date, d.invoices, d.revenue, d.cogs, d.expenses, d.netProfit]),
        alignRightCols: [1, 2, 3, 4, 5],
      },
      {
        key: 'products',
        label: 'Product Sales & Margin',
        sheetName: 'Product Margin',
        headers: ['SKU', 'Product', 'Category', 'Qty Sold', 'Revenue', 'FIFO COGS', 'Gross Profit', 'Margin %'],
        rows: productPerf.map((p) => [
          p.sku,
          p.name,
          p.category,
          p.qty,
          p.revenue,
          p.cogs,
          p.profit,
          Number(p.marginPct.toFixed(1)),
        ]),
        alignRightCols: [3, 4, 5, 6, 7],
      },
      {
        key: 'invoices',
        label: 'Detailed Sales Invoices',
        sheetName: 'Invoices',
        headers: ['Invoice No', 'Date', 'Mode', 'Customer', 'Payment', 'Subtotal', 'Item Disc', 'Order Disc', 'Disc Reason', 'Taxable Amt', 'Tax Rate %', 'Tax Mode', 'Tax Exempt', 'Tax', 'Total', 'Refunded', 'Profit', 'Status'],
        rows: filteredInvoices.map((s) => [
          s.invoiceNo,
          s.saleDate,
          (s.saleType || s.pricingTier).toUpperCase(),
          s.customerName || 'Walk-in',
          formatPaymentSummary(s.paymentMethod, s.splitPayments),
          s.subtotal,
          computeSaleLineDiscountTotal(s),
          s.discountAmount,
          s.discountReason || '',
          inferSaleTaxableAmount(s),
          inferSaleTaxRate(s),
          s.taxMode || 'exclusive',
          s.taxExempt ? `YES (${s.taxExemptReason || ''})` : 'NO',
          s.taxAmount,
          s.total,
          s.refundedAmount || 0,
          s.grossProfit,
          s.status,
        ]),
        alignRightCols: [5, 6, 7, 9, 10, 13, 14, 15, 16],
      },
      {
        key: 'payments',
        label: 'Payment Channels Breakdown',
        sheetName: 'Payments',
        headers: ['Payment Method', 'Entries', 'Total Amount'],
        rows: paymentBreakdown.map((p) => [p.label, p.count, p.total]),
        alignRightCols: [1, 2],
      },
      {
        key: 'expenses',
        label: 'Operating Expenses Detail',
        sheetName: 'Expenses',
        headers: ['Date', 'Category', 'Title', 'Payment Method', 'Amount', 'Note'],
        rows: filteredExpenses.map((e) => [
          e.expenseDate,
          e.category,
          e.title,
          PAYMENT_METHOD_LABELS[e.paymentMethod] || e.paymentMethod,
          e.amount,
          e.note || '',
        ]),
        alignRightCols: [4],
      },
      {
        key: 'purchases',
        label: 'Supplier Purchases (PO)',
        sheetName: 'Purchases',
        headers: ['PO Number', 'Date', 'Supplier', 'Items', 'Total', 'Paid', 'Balance Due', 'Payment Status', 'Status'],
        rows: filteredPurchases.map((p) => [
          p.poNumber,
          p.purchaseDate,
          p.supplierName || '—',
          p.items.reduce((a, i) => a + i.qty, 0),
          p.total,
          p.paidAmount,
          Math.max(0, p.total - p.paidAmount),
          p.paymentStatus,
          p.status,
        ]),
        alignRightCols: [3, 4, 5, 6],
      },
      {
        key: 'customers',
        label: 'Customers & Receivables (AR)',
        sheetName: 'Customers AR',
        headers: ['Customer', 'Phone', 'Tier', 'Receivable Balance', 'Total Spent', 'Points'],
        rows: partyMetrics.sortedCustomers.map((c) => [
          c.name,
          c.phone || '—',
          c.tier,
          c.balance,
          c.totalSpent,
          c.points,
        ]),
        alignRightCols: [3, 4, 5],
      },
      {
        key: 'suppliers',
        label: 'Suppliers & Payables (AP)',
        sheetName: 'Suppliers AP',
        headers: ['Supplier', 'Contact', 'Phone', 'Payable Balance', 'Total Purchased'],
        rows: partyMetrics.sortedSuppliers.map((s) => [
          s.name,
          s.contactName || '—',
          s.phone || '—',
          s.balance,
          s.totalPurchased,
        ]),
        alignRightCols: [3, 4],
      },
      {
        key: 'ap_aging',
        label: 'AP Aging (Current / 30 / 60 / 90+)',
        sheetName: 'AP Aging',
        headers: ['Supplier', 'Current (Not Due)', '1–30 Days', '31–60 Days', '61–90 Days', '90+ Days', 'Total Open POs'],
        rows: apAging.rows.map((r) => [
          r.supplierName,
          r.current,
          r.d1_30,
          r.d31_60,
          r.d61_90,
          r.d90p,
          r.total,
        ]),
        alignRightCols: [1, 2, 3, 4, 5, 6],
      },
      {
        key: 'supplier_outflows',
        label: 'Supplier Payment Outflows',
        sheetName: 'Supplier Outflows',
        headers: ['Date', 'Payment #', 'Supplier', 'Methods & Source', 'Drawer Out', 'Total', 'Status', 'By'],
        rows: supplierOutflows.rows.map((p) => [
          p.paymentDate,
          p.paymentNo,
          p.supplierName,
          p.parts
            .map((pt) => `${SUPPLIER_PAYMENT_METHOD_LABELS[pt.method]}${pt.method === 'cash' ? `/${pt.fundingSource}` : ''}: ${pt.amount}`)
            .join(' + '),
          p.cashFromDrawer,
          p.totalAmount,
          p.status.toUpperCase(),
          p.createdByName || p.createdByEmail || '—',
        ]),
        alignRightCols: [4, 5],
      },
      {
        key: 'inventory',
        label: 'FIFO Inventory Valuation',
        sheetName: 'Inventory Value',
        headers: ['SKU', 'Product', 'FIFO Units', 'Avg Unit Cost', 'Total Value'],
        rows: inventoryMetrics.valuationRows.map((r) => [
          r.sku,
          r.name,
          r.units,
          Math.round(r.avgCost),
          Math.round(r.value),
        ]),
        alignRightCols: [2, 3, 4],
      },
      {
        key: 'reorder',
        label: 'Low Stock Reorder List',
        sheetName: 'Reorder List',
        headers: ['SKU', 'Product', 'Current Stock', 'Min Level', 'Unit', 'Last Cost'],
        rows: inventoryMetrics.reorderList.map((p) => [
          p.sku,
          p.name,
          p.stock,
          p.minStock || store.lowStockThreshold,
          p.unit,
          p.lastCost,
        ]),
        alignRightCols: [2, 3, 5],
      },
      {
        key: 'expiry',
        label: 'Expired & Expiring Soon',
        sheetName: 'Expiry Alerts',
        headers: ['SKU', 'Product', 'Batch', 'Expiry Date', 'Days Left', 'Qty', 'Status'],
        rows: expiryCombined.map((item) => [
          item.sku,
          item.productName,
          item.batchNo || '—',
          item.expiryDate,
          item.daysLeft,
          item.qty,
          item.status === 'expired' ? 'EXPIRED' : 'Expiring Soon',
        ]),
        alignRightCols: [4, 5],
      },
      {
        key: 'shifts',
        label: 'Cash Shifts / Z-Reports',
        sheetName: 'Shifts Z-Report',
        headers: ['Opened', 'Closed', 'Cashier', 'Opening Cash', 'Cash Sales', 'Digital Sales', 'Expected Cash', 'Actual Cash', 'Variance', 'Status'],
        rows: shiftRows.map((sh) => [
          fmtMsDateTime(sh.openedAtMs),
          fmtMsDateTime(sh.closedAtMs),
          sh.cashierEmail || '—',
          sh.openingCash,
          sh.cashSalesTotal,
          sh.digitalSales,
          sh.expectedCash,
          sh.actualCash ?? 0,
          sh.variance ?? 0,
          sh.status,
        ]),
        alignRightCols: [3, 4, 5, 6, 7, 8],
      },
    ];
  }, [
    pnl,
    filteredSales.length,
    rangeRefundCount,
    retailWholesaleBreakdown,
    dailySeries,
    productPerf,
    filteredInvoices,
    paymentBreakdown,
    filteredExpenses,
    filteredPurchases,
    partyMetrics,
    inventoryMetrics,
    expirySummary,
    shiftRows,
    store.lowStockThreshold,
    apAging,
    supplierOutflows,
    taxDiscountReport,
    comparisonRows,
    categoryBreakdown,
    cashierBreakdown,
    hourlyBreakdown,
    monthlyBreakdown,
    filteredSales,
    shifts,
  ]);

  const currentTabKeys = useMemo((): ReportSectionKey[] => {
    if (tab === 'pnl') return ['pnl', 'retail_wholesale'];
    if (tab === 'tax_discount') return ['tax_discount', 'period_comparison', 'discount_audit', 'tax_exempt_audit'];
    if (tab === 'analytics') return ['sales_by_category', 'sales_by_cashier', 'sales_hourly', 'sales_monthly', 'products', 'payments'];
    if (tab === 'daily') return ['daily'];
    if (tab === 'products') return ['products'];
    if (tab === 'invoices') return ['invoices'];
    if (tab === 'payments') return ['payments', 'tax_discount', 'retail_wholesale'];
    if (tab === 'expenses') return ['expenses'];
    if (tab === 'purchases') return ['purchases'];
    if (tab === 'parties') return ['customers', 'suppliers', 'ap_aging', 'supplier_outflows'];
    if (tab === 'inventory') return ['inventory', 'reorder', 'expiry'];
    return ['shifts'];
  }, [tab]);

  const rangeFileTag = `${dateBounds.from === '0000-01-01' ? 'all' : dateBounds.from}_${dateBounds.to === '9999-12-31' ? 'today' : dateBounds.to}`;

  const handleQuickCsv = () => {
    const first = exportSections.find((s) => s.key === currentTabKeys[0]);
    if (!first) return;
    exportToCsv(`akt_a_ss_${first.key}_${rangeFileTag}.csv`, first.headers, first.rows);
  };

  const handleQuickExcel = () => {
    const selected = exportSections.filter((s) => currentTabKeys.includes(s.key));
    exportSectionsToExcel({
      filename: `akt_a_ss_${tab}_${rangeFileTag}.xlsx`,
      title: `${store.name} — ${tabs.find((t) => t.id === tab)?.label || 'Report'}`,
      store,
      dateRangeLabel: dateBounds.label,
      sections: selected,
    });
  };

  const handleQuickPrint = () => {
    const orientation: PaperOrientation =
      tab === 'invoices' || tab === 'products' || tab === 'shifts' || tab === 'purchases'
        ? 'landscape'
        : 'portrait';
    const title = `${store.name} — ${tabs.find((t) => t.id === tab)?.label || 'Report'}`;
    setPrintJob({
      title,
      note: '',
      preparedBy: '',
      orientation,
      keys: currentTabKeys,
    });
    triggerA4ReportPrint(orientation, title);
  };

  const tabs: { id: ReportTab; label: string }[] = [
    { id: 'pnl', label: 'Profit & Loss' },
    { id: 'accounting', label: 'GL & Reconciliation' },
    { id: 'tax_discount', label: 'Tax & Discounts' },
    { id: 'analytics', label: 'Sales Analytics' },
    { id: 'daily', label: 'Daily Trend' },
    { id: 'products', label: 'Product Margin' },
    { id: 'invoices', label: 'Invoices' },
    { id: 'payments', label: 'Payments & Tax' },
    { id: 'expenses', label: 'Expenses' },
    { id: 'purchases', label: 'Purchases' },
    { id: 'parties', label: 'Receivables & Payables' },
    { id: 'inventory', label: 'Inventory & Expiry' },
    { id: 'shifts', label: 'Shifts (Z-Reports)' },
  ];

  const printableSections = useMemo(() => {
    const keys = printJob?.keys ?? currentTabKeys;
    return exportSections.filter((s) => keys.includes(s.key));
  }, [exportSections, printJob, currentTabKeys]);

  const formatCellForPrint = (val: string | number, isRight: boolean) => {
    if (typeof val === 'number') {
      return isRight ? val.toLocaleString('en-US') : String(val);
    }
    return val;
  };

  const purchaseTotals = useMemo(() => {
    const total = filteredPurchases.reduce((a, p) => a + p.total, 0);
    const paid = filteredPurchases.reduce((a, p) => a + p.paidAmount, 0);
    return { total, paid, due: Math.max(0, total - paid) };
  }, [filteredPurchases]);

  return (
    <div className="space-y-5">
      {/* Toolbar */}
      <div className="bg-white border border-slate-200 rounded-xl p-4 flex flex-col xl:flex-row xl:items-center xl:justify-between gap-3 print:hidden">
        <div className="flex flex-wrap items-center gap-1.5">
          {(['today', '7d', '30d', 'month', 'all', 'custom'] as RangePreset[]).map((p) => (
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
                    : p === 'month'
                      ? 'This Month'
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

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={handleQuickCsv}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg cursor-pointer"
          >
            <Download className="w-3.5 h-3.5" />
            <span>CSV</span>
          </button>
          <button
            type="button"
            onClick={handleQuickExcel}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-emerald-800 bg-emerald-50 border border-emerald-200 hover:bg-emerald-100 rounded-lg cursor-pointer"
          >
            <FileSpreadsheet className="w-3.5 h-3.5" />
            <span>Excel (.xlsx)</span>
          </button>
          <button
            type="button"
            onClick={handleQuickPrint}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg cursor-pointer"
          >
            <Printer className="w-3.5 h-3.5" />
            <span>PDF / Print A4</span>
          </button>
          <button
            type="button"
            onClick={() => setExportModalOpen(true)}
            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold text-white bg-teal-700 hover:bg-teal-800 rounded-lg cursor-pointer"
          >
            <SlidersHorizontal className="w-3.5 h-3.5" />
            <span>Custom Export</span>
          </button>
        </div>
      </div>

      {/* Tabs */}
      <div className="flex items-center gap-1 border-b border-slate-200 overflow-x-auto print:hidden">
        {tabs.map((item) => (
          <button
            key={item.id}
            onClick={() => setTab(item.id)}
            className={`px-3.5 py-2.5 text-xs font-medium border-b-2 transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
              tab === item.id
                ? 'border-teal-700 text-teal-800'
                : 'border-transparent text-slate-500 hover:text-slate-900'
            }`}
          >
            {item.label}
          </button>
        ))}
      </div>

      {/* Tab Content (Hidden during print; #nexora-print-report takes over for crisp A4 output) */}
      <div className="print:hidden space-y-5">
        {tab === 'accounting' && (
          <AccountingReconciliationPanel
            store={store}
            journalEntries={journalEntries}
            sales={sales}
            refunds={refunds}
            purchases={purchases}
            products={products}
            fifoLots={fifoLots}
            movements={movements}
            shifts={shifts}
            cashDrawerTransactions={cashDrawerTransactions}
            canReverse={canReverseEntries}
          />
        )}

        {tab === 'tax_discount' && (
          <TaxDiscountReportPanel
            store={store}
            allRangeSales={allRangeSales}
            shifts={shifts}
            summary={salesSummary}
            taxDiscountReport={taxDiscountReport}
            previousPeriodLabel={previousPeriod ? previousPeriod.label : null}
            comparisonRows={comparisonRows}
          />
        )}

        {tab === 'analytics' && (
          <SalesAnalyticsPanel
            store={store}
            summary={salesSummary}
            hourlyRows={hourlyBreakdown.rows}
            hourlyUnknownCount={hourlyBreakdown.unknownTimestampCount}
            dailyRows={dailyDetailBreakdown}
            monthlyRows={monthlyBreakdown}
            productRows={productPerf}
            categoryRows={categoryBreakdown}
            paymentRows={paymentBreakdown}
            cashierRows={cashierBreakdown}
          />
        )}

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
                    <span>Item / Rule Discounts</span>
                    <span className="font-mono tabular-nums">
                      {formatMoney(taxDiscountReport.lineDiscountTotal, store.currency)}
                    </span>
                  </div>
                  <div className="px-5 py-2.5 flex items-center justify-between text-slate-500">
                    <span>Order Discounts ({taxDiscountReport.percentDiscountInvoiceCount} % / {taxDiscountReport.discountedInvoiceCount} inv)</span>
                    <span className="font-mono tabular-nums">
                      {formatMoney(taxDiscountReport.orderDiscountTotal, store.currency)}
                    </span>
                  </div>
                  <div className="px-5 py-2.5 flex items-center justify-between text-slate-700 font-medium">
                    <span>Total Discounts Granted</span>
                    <span className="font-mono tabular-nums">
                      {formatMoney(pnl.totalDiscounts, store.currency)}
                    </span>
                  </div>
                  <div className="px-5 py-2.5 flex items-center justify-between text-slate-500">
                    <span>Taxable Net Sales / Exempt Sales</span>
                    <span className="font-mono tabular-nums">
                      {formatMoney(taxDiscountReport.taxableSales, store.currency)} / {formatMoney(taxDiscountReport.taxExemptSales, store.currency)}
                    </span>
                  </div>
                  <div className="px-5 py-2.5 flex items-center justify-between text-slate-700 font-medium">
                    <span>Tax Collected (eff. {taxDiscountReport.effectiveTaxRatePct.toFixed(2)}%)</span>
                    <span className="font-mono tabular-nums">
                      {formatMoney(pnl.totalTax, store.currency)}
                    </span>
                  </div>
                  <div className="px-5 py-2.5 flex items-center justify-between text-slate-500">
                    <span>Tax-Exempt Invoices / Reason-Logged Discounts</span>
                    <span className="font-mono tabular-nums">
                      {taxDiscountReport.taxExemptInvoiceCount} / {taxDiscountReport.reasonRecordedDiscountCount}
                    </span>
                  </div>
                  <div className="px-5 py-2.5 flex items-center justify-between text-slate-500">
                    <span>Inventory Purchases</span>
                    <span className="font-mono tabular-nums">
                      {formatMoney(pnl.totalPurchases, store.currency)}
                    </span>
                  </div>
                  <div className="px-5 py-2.5 flex items-center justify-between text-slate-500">
                    <span>Voided Invoices (Excluded from Revenue)</span>
                    <span className="font-mono tabular-nums">{pnl.voidedCount}</span>
                  </div>
                </div>
                {taxDiscountReport.byTaxRate.length > 0 && (
                  <div className="border-t border-slate-200 px-5 py-3.5 bg-slate-50/60 space-y-2">
                    <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                      Tax Compliance Breakdown by Rate & Mode
                    </div>
                    <div className="space-y-1.5 text-xs">
                      {taxDiscountReport.byTaxRate.map((b) => (
                        <div key={b.key} className="flex items-center justify-between gap-3">
                          <span className="text-slate-700">
                            {formatTaxDisplayLabel({
                              taxLabel: b.taxLabel,
                              taxRate: b.taxRate,
                              taxMode: b.taxMode,
                              taxExempt: b.taxExempt,
                            })}{' '}
                            <span className="text-slate-400">({b.invoices} inv)</span>
                          </span>
                          <span className="font-mono tabular-nums text-slate-700">
                            Base {formatMoney(b.taxableSales, store.currency)} · Tax {formatMoney(b.taxCollected, store.currency)}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>

              <div className="space-y-5">
                <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
                  <div className="px-5 py-3.5 border-b border-slate-200">
                    <h3 className="text-sm font-semibold text-slate-900">Retail vs Wholesale Sales</h3>
                  </div>
                  <table className="w-full text-xs">
                    <thead className="bg-slate-50 border-b border-slate-200 text-slate-500">
                      <tr>
                        <th className="text-left px-4 py-2.5 font-medium">Mode</th>
                        <th className="text-right px-4 py-2.5 font-medium">Invoices</th>
                        <th className="text-right px-4 py-2.5 font-medium">Revenue</th>
                        <th className="text-right px-4 py-2.5 font-medium">Profit</th>
                        <th className="text-right px-4 py-2.5 font-medium">Overrides</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {retailWholesaleBreakdown.map((rw) => (
                        <tr key={rw.mode}>
                          <td className="px-4 py-2.5">
                            <span
                              className={`px-2 py-0.5 text-[10px] font-bold uppercase rounded border ${
                                rw.mode === 'wholesale'
                                  ? 'bg-amber-50 text-amber-800 border-amber-300'
                                  : 'bg-teal-50 text-teal-800 border-teal-200'
                              }`}
                            >
                              {rw.label}
                            </span>
                          </td>
                          <td className="px-4 py-2.5 text-right font-mono tabular-nums">{rw.invoices}</td>
                          <td className="px-4 py-2.5 text-right font-mono tabular-nums">
                            {formatMoney(rw.revenue, store.currency)}
                          </td>
                          <td className="px-4 py-2.5 text-right font-mono tabular-nums text-teal-700">
                            {formatMoney(rw.profit, store.currency)}
                          </td>
                          <td className="px-4 py-2.5 text-right font-mono tabular-nums text-amber-700">
                            {rw.overrides}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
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
                              <span className="capitalize font-medium text-slate-800">
                                {e.category} ({e.count})
                              </span>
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
                {dailySeries.length > 0 && (
                  <tfoot className="bg-slate-50 border-t border-slate-200 font-semibold">
                    <tr>
                      <td className="px-4 py-2.5">TOTAL</td>
                      <td className="px-4 py-2.5 text-right font-mono tabular-nums">
                        {dailySeries.reduce((a, d) => a + d.invoices, 0)}
                      </td>
                      <td className="px-4 py-2.5 text-right font-mono tabular-nums">
                        {formatMoney(pnl.netRevenue, store.currency)}
                      </td>
                      <td className="px-4 py-2.5 text-right font-mono tabular-nums">
                        {formatMoney(pnl.fifoCogs, store.currency)}
                      </td>
                      <td className="px-4 py-2.5 text-right font-mono tabular-nums text-amber-700">
                        {formatMoney(pnl.operatingExpenses, store.currency)}
                      </td>
                      <td
                        className={`px-4 py-2.5 text-right font-mono tabular-nums ${
                          pnl.netProfit >= 0 ? 'text-teal-700' : 'text-red-600'
                        }`}
                      >
                        {formatMoney(pnl.netProfit, store.currency)}
                      </td>
                    </tr>
                  </tfoot>
                )}
              </table>
            </div>
          </div>
        )}

        {tab === 'products' && (
          <div className="space-y-4">
            <div className="bg-white border border-slate-200 rounded-xl p-3 flex flex-col sm:flex-row gap-2.5">
              <div className="relative flex-1">
                <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={productSearch}
                  onChange={(e) => setProductSearch(e.target.value)}
                  placeholder="Filter by SKU, product name, or category..."
                  className="w-full pl-8 pr-3 py-1.5 text-xs bg-slate-50 border border-slate-200 rounded-lg"
                />
              </div>
              <select
                value={productCatFilter}
                onChange={(e) => setProductCatFilter(e.target.value)}
                className="px-3 py-1.5 text-xs bg-slate-50 border border-slate-200 rounded-lg"
              >
                <option value="all">All Categories</option>
                {categories.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </div>

            <div className="bg-white border border-slate-200 rounded-xl overflow-x-auto">
              <table className="w-full text-xs">
                <thead className="bg-slate-50 border-b border-slate-200 text-slate-500">
                  <tr>
                    <th className="text-left px-4 py-3 font-medium">SKU</th>
                    <th className="text-left px-4 py-3 font-medium">Product</th>
                    <th className="text-left px-4 py-3 font-medium">Category</th>
                    <th className="text-right px-4 py-3 font-medium">Qty Sold</th>
                    <th className="text-right px-4 py-3 font-medium">Revenue</th>
                    <th className="text-right px-4 py-3 font-medium">FIFO Cost</th>
                    <th className="text-right px-4 py-3 font-medium">Gross Profit</th>
                    <th className="text-right px-4 py-3 font-medium">Margin</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {visibleProducts.length === 0 ? (
                    <tr>
                      <td colSpan={8} className="px-4 py-10 text-center text-slate-400">
                        No product sales match this filter.
                      </td>
                    </tr>
                  ) : (
                    visibleProducts.map((row) => (
                      <tr key={row.productId} className="hover:bg-slate-50">
                        <td className="px-4 py-2.5 font-mono text-slate-500">{row.sku}</td>
                        <td className="px-4 py-2.5 font-medium text-slate-900">{row.name}</td>
                        <td className="px-4 py-2.5 text-slate-500">{row.category}</td>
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
          </div>
        )}

        {tab === 'invoices' && (
          <div className="space-y-4">
            <div className="bg-white border border-slate-200 rounded-xl p-3 flex flex-col sm:flex-row gap-2.5">
              <div className="relative flex-1">
                <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={invoiceSearch}
                  onChange={(e) => setInvoiceSearch(e.target.value)}
                  placeholder="Search invoice no, customer, or payment method..."
                  className="w-full pl-8 pr-3 py-1.5 text-xs bg-slate-50 border border-slate-200 rounded-lg"
                />
              </div>
              <select
                value={invoiceModeFilter}
                onChange={(e) => setInvoiceModeFilter(e.target.value as 'all' | 'retail' | 'wholesale')}
                className="px-3 py-1.5 text-xs bg-slate-50 border border-slate-200 rounded-lg"
              >
                <option value="all">All Modes</option>
                <option value="retail">Retail Only</option>
                <option value="wholesale">Wholesale Only</option>
              </select>
              <select
                value={invoiceStatusFilter}
                onChange={(e) => setInvoiceStatusFilter(e.target.value)}
                className="px-3 py-1.5 text-xs bg-slate-50 border border-slate-200 rounded-lg"
              >
                <option value="all">All Status</option>
                <option value="completed">Completed</option>
                <option value="partial_refund">Partial Refund</option>
                <option value="refunded">Refunded</option>
                <option value="voided">Voided</option>
              </select>
            </div>

            <div className="bg-white border border-slate-200 rounded-xl overflow-x-auto">
              <table className="w-full text-xs">
                <thead className="bg-slate-50 border-b border-slate-200 text-slate-500">
                  <tr>
                    <th className="text-left px-4 py-3 font-medium">Invoice</th>
                    <th className="text-left px-4 py-3 font-medium">Date</th>
                    <th className="text-left px-4 py-3 font-medium">Mode</th>
                    <th className="text-left px-4 py-3 font-medium">Customer</th>
                    <th className="text-left px-4 py-3 font-medium">Payment</th>
                    <th className="text-right px-4 py-3 font-medium">Discount</th>
                    <th className="text-right px-4 py-3 font-medium">Total</th>
                    <th className="text-right px-4 py-3 font-medium">Profit</th>
                    <th className="text-left px-4 py-3 font-medium">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {filteredInvoices.length === 0 ? (
                    <tr>
                      <td colSpan={9} className="px-4 py-10 text-center text-slate-400">
                        No invoices match this filter.
                      </td>
                    </tr>
                  ) : (
                    filteredInvoices.map((s) => {
                      const mode = s.saleType || s.pricingTier;
                      return (
                        <tr key={s.id} className="hover:bg-slate-50">
                          <td className="px-4 py-2.5 font-mono font-medium text-slate-900">
                            {s.invoiceNo}
                          </td>
                          <td className="px-4 py-2.5 font-mono text-slate-600">{s.saleDate}</td>
                          <td className="px-4 py-2.5">
                            <span
                              className={`px-1.5 py-0.5 text-[10px] font-bold uppercase rounded border ${
                                mode === 'wholesale'
                                  ? 'bg-amber-50 text-amber-800 border-amber-300'
                                  : 'bg-teal-50 text-teal-800 border-teal-200'
                              }`}
                            >
                              {mode}
                            </span>
                          </td>
                          <td className="px-4 py-2.5 text-slate-700">
                            {s.customerName || 'Walk-in'}
                          </td>
                          <td className="px-4 py-2.5 text-slate-600">
                            {formatPaymentSummary(s.paymentMethod, s.splitPayments)}
                          </td>
                          <td className="px-4 py-2.5 text-right font-mono tabular-nums text-slate-500">
                            {formatMoney(s.discountAmount, store.currency)}
                          </td>
                          <td className="px-4 py-2.5 text-right font-mono tabular-nums font-semibold">
                            {formatMoney(s.total, store.currency)}
                          </td>
                          <td className="px-4 py-2.5 text-right font-mono tabular-nums text-teal-700">
                            {formatMoney(s.grossProfit, store.currency)}
                          </td>
                          <td className="px-4 py-2.5 capitalize text-slate-600">{s.status}</td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {tab === 'payments' && (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
            <div className="bg-white border border-slate-200 rounded-xl p-5">
              <h3 className="text-sm font-semibold text-slate-900 mb-4">
                Payment Channel Distribution (incl. Split Breakdown)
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
                    <th className="text-right px-4 py-2.5 font-medium">Entries</th>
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

        {tab === 'expenses' && (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3 bg-white border border-slate-200 rounded-xl p-3">
              <div className="text-xs text-slate-600">
                Total Expenses:{' '}
                <span className="font-mono font-bold text-slate-900">
                  {formatMoney(
                    visibleExpenses.reduce((a, e) => a + e.amount, 0),
                    store.currency,
                  )}
                </span>{' '}
                ({visibleExpenses.length} entries)
              </div>
              <select
                value={expenseCatFilter}
                onChange={(e) => setExpenseCatFilter(e.target.value)}
                className="px-3 py-1.5 text-xs bg-slate-50 border border-slate-200 rounded-lg"
              >
                <option value="all">All Categories</option>
                {expenseByCategory.map((c) => (
                  <option key={c.category} value={c.category}>
                    {c.category} ({c.count})
                  </option>
                ))}
              </select>
            </div>
            <div className="bg-white border border-slate-200 rounded-xl overflow-x-auto">
              <table className="w-full text-xs">
                <thead className="bg-slate-50 border-b border-slate-200 text-slate-500">
                  <tr>
                    <th className="text-left px-4 py-3 font-medium">Date</th>
                    <th className="text-left px-4 py-3 font-medium">Category</th>
                    <th className="text-left px-4 py-3 font-medium">Title</th>
                    <th className="text-left px-4 py-3 font-medium">Payment</th>
                    <th className="text-right px-4 py-3 font-medium">Amount</th>
                    <th className="text-left px-4 py-3 font-medium">Note</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {visibleExpenses.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="px-4 py-10 text-center text-slate-400">
                        No expenses recorded in this period.
                      </td>
                    </tr>
                  ) : (
                    visibleExpenses.map((e) => (
                      <tr key={e.id} className="hover:bg-slate-50">
                        <td className="px-4 py-2.5 font-mono text-slate-600">{e.expenseDate}</td>
                        <td className="px-4 py-2.5 capitalize text-slate-700">{e.category}</td>
                        <td className="px-4 py-2.5 font-medium text-slate-900">{e.title}</td>
                        <td className="px-4 py-2.5 text-slate-600">
                          {PAYMENT_METHOD_LABELS[e.paymentMethod] || e.paymentMethod}
                        </td>
                        <td className="px-4 py-2.5 text-right font-mono tabular-nums font-medium text-amber-800">
                          {formatMoney(e.amount, store.currency)}
                        </td>
                        <td className="px-4 py-2.5 text-slate-500">{e.note || '—'}</td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {tab === 'purchases' && (
          <div className="space-y-4">
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
              <div className="bg-white border border-slate-200 rounded-xl p-5">
                <div className="text-xs text-slate-500">Total Purchases</div>
                <div className="text-xl font-semibold font-mono tabular-nums mt-1 text-slate-900">
                  {formatMoney(purchaseTotals.total, store.currency)}
                </div>
              </div>
              <div className="bg-white border border-slate-200 rounded-xl p-5">
                <div className="text-xs text-slate-500">Total Paid</div>
                <div className="text-xl font-semibold font-mono tabular-nums mt-1 text-teal-700">
                  {formatMoney(purchaseTotals.paid, store.currency)}
                </div>
              </div>
              <div className="bg-white border border-slate-200 rounded-xl p-5">
                <div className="text-xs text-slate-500">Balance Due</div>
                <div className="text-xl font-semibold font-mono tabular-nums mt-1 text-amber-700">
                  {formatMoney(purchaseTotals.due, store.currency)}
                </div>
              </div>
            </div>
            <div className="bg-white border border-slate-200 rounded-xl overflow-x-auto">
              <table className="w-full text-xs">
                <thead className="bg-slate-50 border-b border-slate-200 text-slate-500">
                  <tr>
                    <th className="text-left px-4 py-3 font-medium">PO Number</th>
                    <th className="text-left px-4 py-3 font-medium">Date</th>
                    <th className="text-left px-4 py-3 font-medium">Supplier</th>
                    <th className="text-right px-4 py-3 font-medium">Units</th>
                    <th className="text-right px-4 py-3 font-medium">Total</th>
                    <th className="text-right px-4 py-3 font-medium">Paid</th>
                    <th className="text-right px-4 py-3 font-medium">Due</th>
                    <th className="text-left px-4 py-3 font-medium">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {filteredPurchases.length === 0 ? (
                    <tr>
                      <td colSpan={8} className="px-4 py-10 text-center text-slate-400">
                        No purchase orders in this period.
                      </td>
                    </tr>
                  ) : (
                    filteredPurchases.map((p) => (
                      <tr key={p.id} className="hover:bg-slate-50">
                        <td className="px-4 py-2.5 font-mono font-medium text-slate-900">
                          {p.poNumber}
                        </td>
                        <td className="px-4 py-2.5 font-mono text-slate-600">{p.purchaseDate}</td>
                        <td className="px-4 py-2.5 text-slate-800">{p.supplierName || '—'}</td>
                        <td className="px-4 py-2.5 text-right font-mono tabular-nums">
                          {p.items.reduce((a, i) => a + i.qty, 0)}
                        </td>
                        <td className="px-4 py-2.5 text-right font-mono tabular-nums">
                          {formatMoney(p.total, store.currency)}
                        </td>
                        <td className="px-4 py-2.5 text-right font-mono tabular-nums text-teal-700">
                          {formatMoney(p.paidAmount, store.currency)}
                        </td>
                        <td className="px-4 py-2.5 text-right font-mono tabular-nums text-amber-700">
                          {formatMoney(Math.max(0, p.total - p.paidAmount), store.currency)}
                        </td>
                        <td className="px-4 py-2.5 capitalize text-slate-600">
                          {p.paymentStatus} · {p.status}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {tab === 'parties' && (
          <div className="space-y-5">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="bg-white border border-slate-200 rounded-xl p-5">
                <div className="text-xs text-slate-500">Customer Receivables (AR)</div>
                <div className="text-xl font-semibold font-mono tabular-nums mt-1 text-amber-700">
                  {formatMoney(partyMetrics.totalReceivable, store.currency)}
                </div>
                <div className="text-[11px] text-slate-400 mt-1">
                  {partyMetrics.debtorCount} customer(s) with open balance
                </div>
              </div>
              <div className="bg-white border border-slate-200 rounded-xl p-5">
                <div className="text-xs text-slate-500">Supplier Payables (AP)</div>
                <div className="text-xl font-semibold font-mono tabular-nums mt-1 text-red-600">
                  {formatMoney(partyMetrics.totalPayable, store.currency)}
                </div>
                <div className="text-[11px] text-slate-400 mt-1">
                  {partyMetrics.creditorCount} supplier(s) with balance due
                </div>
              </div>
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
              <div className="bg-white border border-slate-200 rounded-xl overflow-x-auto">
                <div className="px-5 py-3.5 border-b border-slate-200">
                  <h3 className="text-sm font-semibold text-slate-900">Customers (Receivables)</h3>
                </div>
                <table className="w-full text-xs">
                  <thead className="bg-slate-50 border-b border-slate-200 text-slate-500">
                    <tr>
                      <th className="text-left px-4 py-2.5 font-medium">Customer</th>
                      <th className="text-left px-4 py-2.5 font-medium">Tier</th>
                      <th className="text-right px-4 py-2.5 font-medium">Balance</th>
                      <th className="text-right px-4 py-2.5 font-medium">Total Spent</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {partyMetrics.sortedCustomers.map((c) => (
                      <tr key={c.id}>
                        <td className="px-4 py-2.5 font-medium text-slate-900">
                          {c.name}
                          {c.phone && <div className="text-[10px] text-slate-400 font-mono">{c.phone}</div>}
                        </td>
                        <td className="px-4 py-2.5 capitalize text-slate-500">{c.tier}</td>
                        <td
                          className={`px-4 py-2.5 text-right font-mono tabular-nums font-medium ${
                            c.balance > 0 ? 'text-amber-700' : 'text-slate-400'
                          }`}
                        >
                          {formatMoney(c.balance, store.currency)}
                        </td>
                        <td className="px-4 py-2.5 text-right font-mono tabular-nums">
                          {formatMoney(c.totalSpent, store.currency)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <div className="bg-white border border-slate-200 rounded-xl overflow-x-auto">
                <div className="px-5 py-3.5 border-b border-slate-200">
                  <h3 className="text-sm font-semibold text-slate-900">Suppliers (Payables)</h3>
                </div>
                <table className="w-full text-xs">
                  <thead className="bg-slate-50 border-b border-slate-200 text-slate-500">
                    <tr>
                      <th className="text-left px-4 py-2.5 font-medium">Supplier</th>
                      <th className="text-left px-4 py-2.5 font-medium">Phone</th>
                      <th className="text-right px-4 py-2.5 font-medium">Balance</th>
                      <th className="text-right px-4 py-2.5 font-medium">Purchased</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {partyMetrics.sortedSuppliers.map((s) => (
                      <tr key={s.id}>
                        <td className="px-4 py-2.5 font-medium text-slate-900">{s.name}</td>
                        <td className="px-4 py-2.5 font-mono text-slate-500">{s.phone || '—'}</td>
                        <td
                          className={`px-4 py-2.5 text-right font-mono tabular-nums font-medium ${
                            s.balance > 0 ? 'text-red-600' : 'text-slate-400'
                          }`}
                        >
                          {formatMoney(s.balance, store.currency)}
                        </td>
                        <td className="px-4 py-2.5 text-right font-mono tabular-nums">
                          {formatMoney(s.totalPurchased, store.currency)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            {/* AP Aging Table */}
            <div className="bg-white border border-slate-200 rounded-xl overflow-x-auto">
              <div className="px-5 py-3.5 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="text-sm font-semibold text-slate-900">Accounts Payable Aging</h3>
                  <p className="text-[11px] text-slate-500">
                    Open purchase invoices grouped by days past due date.
                  </p>
                </div>
                <div className="text-xs font-mono text-slate-700">
                  Total Open POs:{' '}
                  <strong className="text-red-700">
                    {formatMoney(apAging.totalOpen, store.currency)}
                  </strong>
                </div>
              </div>
              <table className="w-full text-xs">
                <thead className="bg-slate-50 border-b border-slate-200 text-slate-500">
                  <tr>
                    <th className="text-left px-4 py-2.5 font-medium">Supplier</th>
                    <th className="text-right px-4 py-2.5 font-medium">Current</th>
                    <th className="text-right px-4 py-2.5 font-medium">1–30 Days</th>
                    <th className="text-right px-4 py-2.5 font-medium">31–60 Days</th>
                    <th className="text-right px-4 py-2.5 font-medium">61–90 Days</th>
                    <th className="text-right px-4 py-2.5 font-medium">90+ Days</th>
                    <th className="text-right px-4 py-2.5 font-medium">Total</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {apAging.rows.length === 0 ? (
                    <tr>
                      <td colSpan={7} className="py-8 text-center text-slate-400">
                        No unpaid supplier invoices.
                      </td>
                    </tr>
                  ) : (
                    apAging.rows.map((r) => (
                      <tr key={r.supplierId}>
                        <td className="px-4 py-2.5 font-medium text-slate-900">{r.supplierName}</td>
                        <td className="px-4 py-2.5 text-right font-mono tabular-nums text-slate-700">
                          {formatMoney(r.current, store.currency)}
                        </td>
                        <td className="px-4 py-2.5 text-right font-mono tabular-nums text-amber-700">
                          {formatMoney(r.d1_30, store.currency)}
                        </td>
                        <td className="px-4 py-2.5 text-right font-mono tabular-nums text-orange-700">
                          {formatMoney(r.d31_60, store.currency)}
                        </td>
                        <td className="px-4 py-2.5 text-right font-mono tabular-nums text-red-600">
                          {formatMoney(r.d61_90, store.currency)}
                        </td>
                        <td className="px-4 py-2.5 text-right font-mono tabular-nums font-semibold text-red-700">
                          {formatMoney(r.d90p, store.currency)}
                        </td>
                        <td className="px-4 py-2.5 text-right font-mono tabular-nums font-semibold text-slate-900">
                          {formatMoney(r.total, store.currency)}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>

            {/* Supplier Payment Outflows */}
            <div className="bg-white border border-slate-200 rounded-xl overflow-x-auto">
              <div className="px-5 py-3.5 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="text-sm font-semibold text-slate-900">
                    Supplier Payment Outflows ({dateBounds.label})
                  </h3>
                  <p className="text-[11px] text-slate-500">
                    Posted outflows separated by POS Cash Drawer vs Safe vs Bank / Wallet.
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-3 text-[11px] font-mono">
                  <span className="text-amber-800">
                    Drawer: <strong>{formatMoney(supplierOutflows.drawerTotal, store.currency)}</strong>
                  </span>
                  <span className="text-slate-700">
                    Safe: <strong>{formatMoney(supplierOutflows.safeTotal, store.currency)}</strong>
                  </span>
                  <span className="text-teal-800">
                    Bank/Wallet: <strong>{formatMoney(supplierOutflows.bankTotal, store.currency)}</strong>
                  </span>
                </div>
              </div>
              <table className="w-full text-xs">
                <thead className="bg-slate-50 border-b border-slate-200 text-slate-500">
                  <tr>
                    <th className="text-left px-4 py-2.5 font-medium">Date</th>
                    <th className="text-left px-4 py-2.5 font-medium">Payment #</th>
                    <th className="text-left px-4 py-2.5 font-medium">Supplier</th>
                    <th className="text-left px-4 py-2.5 font-medium">Tenders & Source</th>
                    <th className="text-right px-4 py-2.5 font-medium">Drawer Out</th>
                    <th className="text-right px-4 py-2.5 font-medium">Total</th>
                    <th className="text-left px-4 py-2.5 font-medium">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {supplierOutflows.rows.length === 0 ? (
                    <tr>
                      <td colSpan={7} className="py-8 text-center text-slate-400">
                        No supplier payments recorded in this date range.
                      </td>
                    </tr>
                  ) : (
                    supplierOutflows.rows.map((p) => (
                      <tr key={p.id} className={p.status === 'voided' ? 'text-slate-400 line-through' : ''}>
                        <td className="px-4 py-2.5 tabular-nums whitespace-nowrap">{p.paymentDate}</td>
                        <td className="px-4 py-2.5 font-mono">{p.paymentNo}</td>
                        <td className="px-4 py-2.5 font-medium text-slate-900">{p.supplierName}</td>
                        <td className="px-4 py-2.5 text-[11px]">
                          {p.parts
                            .map((pt) => `${SUPPLIER_PAYMENT_METHOD_LABELS[pt.method]}${pt.method === 'cash' ? ` (${pt.fundingSource})` : ''} ${formatMoney(pt.amount, store.currency)}`)
                            .join(' + ')}
                        </td>
                        <td className="px-4 py-2.5 text-right font-mono tabular-nums text-amber-800">
                          {p.cashFromDrawer > 0 ? formatMoney(p.cashFromDrawer, store.currency) : '—'}
                        </td>
                        <td className="px-4 py-2.5 text-right font-mono tabular-nums font-semibold">
                          {formatMoney(p.totalAmount, store.currency)}
                        </td>
                        <td className="px-4 py-2.5 uppercase text-[10px] font-semibold">
                          {p.status}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {tab === 'inventory' && (
          <div className="space-y-5">
            {warehouses.length > 0 && (
              <div className="bg-white border border-slate-200 rounded-xl px-4 py-3 flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span className="text-xs font-medium text-slate-600">Warehouse View:</span>
                  <select
                    value={inventoryWarehouseFilter}
                    onChange={(e) => setInventoryWarehouseFilter(e.target.value)}
                    className="px-2.5 py-1.5 text-xs bg-slate-50 border border-slate-200 rounded-lg text-slate-800"
                  >
                    <option value="all">All Warehouses</option>
                    {warehouses.map((w) => (
                      <option key={w.id} value={w.id}>
                        {w.code} · {w.name}
                      </option>
                    ))}
                  </select>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    const rows = computeWarehouseStockBalances(
                      fifoLots,
                      products,
                      warehouses,
                      inventoryWarehouseFilter,
                    );
                    const csv = buildWarehouseBalancesCsv(rows);
                    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
                    const url = URL.createObjectURL(blob);
                    const a = document.createElement('a');
                    a.href = url;
                    a.download = `warehouse-balances-${todayIsoDate()}.csv`;
                    document.body.appendChild(a);
                    a.click();
                    document.body.removeChild(a);
                    URL.revokeObjectURL(url);
                  }}
                  className="px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 inline-flex items-center gap-1.5"
                >
                  <Download className="w-3.5 h-3.5" />
                  Export Warehouse Balances CSV
                </button>
              </div>
            )}
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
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
              <div className="bg-white border border-slate-200 rounded-xl p-5">
                <div className="text-xs text-slate-500">Expired / Expiring Soon</div>
                <div className="text-xl font-semibold text-red-600 font-mono tabular-nums mt-1">
                  {expirySummary.expiredCount} / {expirySummary.expiringSoonCount}
                </div>
              </div>
            </div>

            {(expirySummary.expiredItems.length > 0 || expirySummary.expiringSoonItems.length > 0) && (
              <div className="bg-white border border-slate-200 rounded-xl overflow-x-auto">
                <div className="px-5 py-3.5 border-b border-slate-200">
                  <h3 className="text-sm font-semibold text-slate-900">Expiry Alerts</h3>
                </div>
                <table className="w-full text-xs">
                  <thead className="bg-slate-50 border-b border-slate-200 text-slate-500">
                    <tr>
                      <th className="text-left px-4 py-2.5 font-medium">SKU</th>
                      <th className="text-left px-4 py-2.5 font-medium">Product</th>
                      <th className="text-left px-4 py-2.5 font-medium">Batch</th>
                      <th className="text-left px-4 py-2.5 font-medium">Expiry Date</th>
                      <th className="text-right px-4 py-2.5 font-medium">Days Left</th>
                      <th className="text-right px-4 py-2.5 font-medium">Qty</th>
                      <th className="text-left px-4 py-2.5 font-medium">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {[...expirySummary.expiredItems, ...expirySummary.expiringSoonItems].map((it) => (
                      <tr key={it.key}>
                        <td className="px-4 py-2.5 font-mono text-slate-500">{it.sku}</td>
                        <td className="px-4 py-2.5 font-medium text-slate-900">{it.productName}</td>
                        <td className="px-4 py-2.5 font-mono text-slate-500">{it.batchNo || '—'}</td>
                        <td className="px-4 py-2.5 font-mono">{it.expiryDate}</td>
                        <td
                          className={`px-4 py-2.5 text-right font-mono tabular-nums font-semibold ${
                            it.status === 'expired' ? 'text-red-600' : 'text-amber-700'
                          }`}
                        >
                          {it.daysLeft}d
                        </td>
                        <td className="px-4 py-2.5 text-right font-mono tabular-nums">{it.qty}</td>
                        <td className="px-4 py-2.5 font-medium">
                          {it.status === 'expired' ? (
                            <span className="text-red-600">Expired</span>
                          ) : (
                            <span className="text-amber-700">Expiring Soon</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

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

        {tab === 'shifts' && (
          <div className="bg-white border border-slate-200 rounded-xl overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="bg-slate-50 border-b border-slate-200 text-slate-500">
                <tr>
                  <th className="text-left px-4 py-3 font-medium">Opened</th>
                  <th className="text-left px-4 py-3 font-medium">Closed</th>
                  <th className="text-left px-4 py-3 font-medium">Cashier</th>
                  <th className="text-right px-4 py-3 font-medium">Opening</th>
                  <th className="text-right px-4 py-3 font-medium">Cash Sales</th>
                  <th className="text-right px-4 py-3 font-medium">Digital</th>
                  <th className="text-right px-4 py-3 font-medium">Expected</th>
                  <th className="text-right px-4 py-3 font-medium">Actual</th>
                  <th className="text-right px-4 py-3 font-medium">Variance</th>
                  <th className="text-left px-4 py-3 font-medium">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {shiftRows.length === 0 ? (
                  <tr>
                    <td colSpan={10} className="px-4 py-10 text-center text-slate-400">
                      No cash shifts recorded in this period.
                    </td>
                  </tr>
                ) : (
                  shiftRows.map((sh) => (
                    <tr key={sh.id} className="hover:bg-slate-50">
                      <td className="px-4 py-2.5 font-mono text-slate-700 whitespace-nowrap">
                        {fmtMsDateTime(sh.openedAtMs)}
                      </td>
                      <td className="px-4 py-2.5 font-mono text-slate-500 whitespace-nowrap">
                        {fmtMsDateTime(sh.closedAtMs)}
                      </td>
                      <td className="px-4 py-2.5 text-slate-600">{sh.cashierEmail || '—'}</td>
                      <td className="px-4 py-2.5 text-right font-mono tabular-nums">
                        {formatMoney(sh.openingCash, store.currency)}
                      </td>
                      <td className="px-4 py-2.5 text-right font-mono tabular-nums">
                        {formatMoney(sh.cashSalesTotal, store.currency)}
                      </td>
                      <td className="px-4 py-2.5 text-right font-mono tabular-nums text-slate-600">
                        {formatMoney(sh.digitalSales, store.currency)}
                      </td>
                      <td className="px-4 py-2.5 text-right font-mono tabular-nums font-medium">
                        {formatMoney(sh.expectedCash, store.currency)}
                      </td>
                      <td className="px-4 py-2.5 text-right font-mono tabular-nums">
                        {typeof sh.actualCash === 'number'
                          ? formatMoney(sh.actualCash, store.currency)
                          : '—'}
                      </td>
                      <td
                        className={`px-4 py-2.5 text-right font-mono tabular-nums font-semibold ${
                          (sh.variance ?? 0) === 0
                            ? 'text-emerald-700'
                            : 'text-red-600'
                        }`}
                      >
                        {typeof sh.variance === 'number'
                          ? formatMoney(sh.variance, store.currency)
                          : '—'}
                      </td>
                      <td className="px-4 py-2.5 capitalize text-slate-600">{sh.status}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Custom Export Builder Modal */}
      {exportModalOpen && (
        <ReportExportModal
          sections={exportSections}
          defaultSelectedKeys={currentTabKeys}
          dateRangeLabel={dateBounds.label}
          initialTitle={`${store.name} — Business Report`}
          onExportExcel={({ selectedKeys, title, note }) => {
            const chosen = exportSections.filter((s) => selectedKeys.includes(s.key));
            exportSectionsToExcel({
              filename: `akt_a_ss_report_${rangeFileTag}.xlsx`,
              title,
              store,
              dateRangeLabel: dateBounds.label,
              note,
              sections: chosen,
            });
            setExportModalOpen(false);
          }}
          onPrintOrPdf={({ selectedKeys, title, note, orientation, preparedBy }) => {
            setExportModalOpen(false);
            setPrintJob({ title, note, preparedBy, orientation, keys: selectedKeys });
            triggerA4ReportPrint(orientation, title);
          }}
          onClose={() => setExportModalOpen(false)}
        />
      )}

      {/* Hidden A4 Print / Vector PDF Layout (Myanmar-Unicode-safe for any regular printer) */}
      <div id="nexora-print-report">
        <div className="border-b-2 border-slate-900 pb-3 mb-4 flex items-start justify-between gap-4">
          <div>
            <div className="text-lg font-bold tracking-tight text-slate-900">
              {store.name}
              {store.nameMm ? <span className="ml-2 text-sm font-medium">({store.nameMm})</span> : null}
            </div>
            {(store.address || store.phone) && (
              <div className="text-[10px] text-slate-600 mt-0.5">
                {store.address}
                {store.address && store.phone ? ' · ' : ''}
                {store.phone ? `Tel: ${store.phone}` : ''}
              </div>
            )}
            <div className="text-sm font-bold text-teal-800 mt-1.5">
              {printJob?.title || `${store.name} — ${tabs.find((t) => t.id === tab)?.label || 'Report'}`}
            </div>
          </div>
          <div className="text-right text-[10px] text-slate-600 space-y-0.5 shrink-0">
            <div>
              <strong>Period:</strong> {dateBounds.label}
            </div>
            <div>
              <strong>Currency:</strong> {store.currency}
            </div>
            <div>
              <strong>Printed:</strong>{' '}
              {new Date().toLocaleString('en-GB', {
                year: 'numeric',
                month: 'short',
                day: '2-digit',
                hour: '2-digit',
                minute: '2-digit',
              })}
            </div>
          </div>
        </div>

        {/* Summary KPI Strip */}
        <div className="grid grid-cols-4 gap-2 mb-4">
          <div className="border border-slate-300 p-2 rounded">
            <div className="text-[9px] uppercase text-slate-500">Net Revenue</div>
            <div className="text-xs font-bold font-mono">{formatMoney(pnl.netRevenue, store.currency)}</div>
          </div>
          <div className="border border-slate-300 p-2 rounded">
            <div className="text-[9px] uppercase text-slate-500">Gross Profit</div>
            <div className="text-xs font-bold font-mono">{formatMoney(pnl.grossProfit, store.currency)}</div>
          </div>
          <div className="border border-slate-300 p-2 rounded">
            <div className="text-[9px] uppercase text-slate-500">Operating Expenses</div>
            <div className="text-xs font-bold font-mono">{formatMoney(pnl.operatingExpenses, store.currency)}</div>
          </div>
          <div className="border border-slate-300 p-2 rounded">
            <div className="text-[9px] uppercase text-slate-500">Net Profit</div>
            <div className="text-xs font-bold font-mono">{formatMoney(pnl.netProfit, store.currency)}</div>
          </div>
        </div>

        {printJob?.note && (
          <div className="text-[10px] text-slate-700 border border-slate-200 bg-slate-50 px-3 py-1.5 mb-3 rounded">
            <strong>Note:</strong> {printJob.note}
          </div>
        )}

        {/* Selected Printable Sections */}
        {printableSections.map((sec) => (
          <div key={sec.key} className="report-print-section">
            <div className="report-print-section-title text-xs font-bold text-slate-900 mb-1.5 flex items-center justify-between border-b border-slate-300 pb-0.5">
              <span>{sec.label}</span>
              <span className="text-[9px] font-normal text-slate-500">{sec.rows.length} rows</span>
            </div>
            <table>
              <thead>
                <tr>
                  {sec.headers.map((h, i) => (
                    <th
                      key={h}
                      className={sec.alignRightCols?.includes(i) ? 'text-right' : 'text-left'}
                    >
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {sec.rows.length === 0 ? (
                  <tr>
                    <td colSpan={sec.headers.length} className="text-center text-slate-400">
                      No records in selected period.
                    </td>
                  </tr>
                ) : (
                  sec.rows.map((row, rIdx) => (
                    <tr key={rIdx}>
                      {row.map((cell, cIdx) => {
                        const isRight = sec.alignRightCols?.includes(cIdx) ?? false;
                        return (
                          <td
                            key={cIdx}
                            className={isRight ? 'text-right font-mono tabular-nums' : 'text-left'}
                          >
                            {formatCellForPrint(cell, isRight)}
                          </td>
                        );
                      })}
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        ))}

        {/* Signature Block */}
        <div className="mt-8 pt-4 border-t border-slate-300 grid grid-cols-2 gap-12 text-[10px] text-slate-600">
          <div>
            <div>Prepared By: {printJob?.preparedBy || '___________________________'}</div>
            <div className="mt-5">Signature & Date: ________________________</div>
          </div>
          <div className="text-right">
            <div>Reviewed / Approved By: _____________________</div>
            <div className="mt-5">Signature & Date: ________________________</div>
          </div>
        </div>
      </div>
    </div>
  );
}
