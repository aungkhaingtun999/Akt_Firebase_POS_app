import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Minus,
  Package,
  PauseCircle,
  PlayCircle,
  Plus,
  QrCode,
  Search,
  ShoppingCart,
  Trash2,
} from 'lucide-react';
import { QRCodeSVG } from 'qrcode.react';
import { useCriticalAction } from '../components/CriticalActionModal';
import { ProductImage } from '../components/ProductImage';
import { summarizeExpiryAlerts } from '../lib/expiry';
import {
  PAYMENT_METHOD_LABELS,
  buildPaymentQrPayload,
  formatMoney,
  isQrPaymentMethod,
  todayIsoDate,
} from '../lib/format';
import { t } from '../lib/i18n';
import { useLocalProductImages } from '../lib/localMediaStore';
import { evaluateProductPrice } from '../lib/pricingEngine';
import { useReadOnly } from '../lib/readOnly';
import { completeSale, type CheckoutCartLine } from '../services/erpService';
import type {
  Category,
  Customer,
  FifoLot,
  LanguageCode,
  PaymentMethod,
  PricingRule,
  PricingTier,
  Product,
  Sale,
  StoreSettings,
  Warehouse,
} from '../types/erp';

interface PosViewProps {
  store: StoreSettings;
  categories: Category[];
  warehouses: Warehouse[];
  products: Product[];
  customers: Customer[];
  fifoLots: FifoLot[];
  pricingRules: PricingRule[];
  lang: LanguageCode;
  maxDiscountPct?: number;
  defaultWarehouseId?: string;
  onSaleCompleted: (sale: Sale) => void;
}

interface HeldOrder {
  id: string;
  label: string;
  pricingTier: PricingTier;
  customerId: string;
  lines: { productId: string; qty: number; manualDiscount: number }[];
  orderDiscount: number;
  heldAt: string;
}

const PAYMENT_OPTIONS: PaymentMethod[] = [
  'cash',
  'kbzpay',
  'wavepay',
  'ayapay',
  'cbpay',
  'mmqr',
  'bank',
  'credit',
];

const HELD_KEY = 'nexora_held_orders_v1';

export function PosView({
  store,
  categories,
  warehouses,
  products,
  customers,
  fifoLots,
  pricingRules,
  lang,
  maxDiscountPct = 100,
  defaultWarehouseId,
  onSaleCompleted,
}: PosViewProps) {
  const confirmAction = useCriticalAction();
  const readOnly = useReadOnly();
  const { images: localImages } = useLocalProductImages(store.id);
  const searchRef = useRef<HTMLInputElement>(null);
  const [search, setSearch] = useState('');
  const [categoryId, setCategoryId] = useState<string>('all');
  const [pricingTier, setPricingTier] = useState<PricingTier>('retail');
  const [selectedCustomerId, setSelectedCustomerId] = useState<string>('');
  const [selectedWarehouseId, setSelectedWarehouseId] = useState<string>(
    defaultWarehouseId || warehouses.find((w) => w.isDefault)?.id || warehouses[0]?.id || 'wh_main',
  );
  const [cart, setCart] = useState<{ product: Product; qty: number; manualDiscount: number }[]>([]);
  const [orderDiscount, setOrderDiscount] = useState<number>(0);
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethod>('cash');
  const [cashReceivedInput, setCashReceivedInput] = useState<string>('');
  const [paymentRef, setPaymentRef] = useState<string>('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showQrPreview, setShowQrPreview] = useState(false);
  const [heldOrders, setHeldOrders] = useState<HeldOrder[]>(() => {
    try {
      const raw = localStorage.getItem(HELD_KEY);
      return raw ? (JSON.parse(raw) as HeldOrder[]) : [];
    } catch {
      return [];
    }
  });

  useEffect(() => {
    try {
      localStorage.setItem(HELD_KEY, JSON.stringify(heldOrders));
    } catch {
      // ignore storage errors
    }
  }, [heldOrders]);

  const activeCustomer = customers.find((c) => c.id === selectedCustomerId) ?? null;
  const activeWarehouse =
    warehouses.find((w) => w.id === selectedWarehouseId) ?? warehouses[0];
  const today = todayIsoDate();
  const stockMethod = store.stockMethod ?? 'FIFO';
  const alertDays = store.expiryAlertDays ?? 30;
  const expirySummary = useMemo(
    () => summarizeExpiryAlerts(fifoLots, products, alertDays),
    [fifoLots, products, alertDays],
  );
  const cartExpiryIssues = useMemo(() => {
    const expired: string[] = [];
    const soon: string[] = [];
    for (const line of cart) {
      const info = expirySummary.productWorstStatus.get(line.product.id);
      if (!info) continue;
      if (info.status === 'expired') expired.push(line.product.name);
      else soon.push(`${line.product.name} (${info.daysLeft}d)`);
    }
    return { expired, soon };
  }, [cart, expirySummary]);

  // Apply Pricing Engine dynamically to every cart line
  const evaluatedCart = useMemo(() => {
    return cart.map((line) => {
      const evalPrice = evaluateProductPrice({
        product: line.product,
        qty: line.qty,
        pricingTier,
        customerTier: activeCustomer?.tier,
        rules: pricingRules,
        dateIso: today,
      });
      const totalLineDiscount = evalPrice.totalAutoDiscount + Math.max(0, line.manualDiscount);
      const netLineTotal = Math.max(0, evalPrice.baseUnitPrice * line.qty - totalLineDiscount);
      return {
        ...line,
        evalPrice,
        totalLineDiscount,
        netLineTotal,
      };
    });
  }, [cart, pricingTier, activeCustomer?.tier, pricingRules, today]);

  const filteredProducts = useMemo(() => {
    const q = search.trim().toLowerCase();
    return products.filter((p) => {
      if (!p.isActive) return false;
      if (categoryId !== 'all' && p.categoryId !== categoryId) return false;
      if (!q) return true;
      return (
        p.name.toLowerCase().includes(q) ||
        (p.nameMm?.toLowerCase().includes(q) ?? false) ||
        p.sku.toLowerCase().includes(q) ||
        (p.barcode?.toLowerCase().includes(q) ?? false)
      );
    });
  }, [products, categoryId, search]);

  const autoRuleSavings = useMemo(
    () => evaluatedCart.reduce((acc, l) => acc + l.evalPrice.totalAutoDiscount, 0),
    [evaluatedCart],
  );
  const subtotal = useMemo(
    () => evaluatedCart.reduce((acc, l) => acc + l.netLineTotal, 0),
    [evaluatedCart],
  );
  const safeDiscount = Math.min(subtotal, Math.max(0, orderDiscount));
  const taxable = Math.max(0, subtotal - safeDiscount);
  const taxAmount = Math.round((taxable * Math.max(0, store.taxRate)) / 100);
  const grandTotal = Math.round(taxable + taxAmount);

  const parsedCash =
    cashReceivedInput.trim() === '' ? grandTotal : Math.max(0, Number(cashReceivedInput) || 0);
  const changeDue = paymentMethod === 'cash' ? Math.max(0, parsedCash - grandTotal) : 0;

  const addToCart = (product: Product) => {
    setError(null);
    if (product.stock <= 0) {
      setError(`${product.name} is out of stock.`);
      return;
    }
    setCart((prev) => {
      const existing = prev.find((l) => l.product.id === product.id);
      if (existing) {
        if (existing.qty >= product.stock) {
          setError(`Only ${product.stock} ${product.unit} available for ${product.name}.`);
          return prev;
        }
        return prev.map((l) =>
          l.product.id === product.id ? { ...l, qty: l.qty + 1 } : l,
        );
      }
      return [...prev, { product, qty: 1, manualDiscount: 0 }];
    });
  };

  const updateQty = (productId: string, delta: number) => {
    setError(null);
    setCart((prev) =>
      prev
        .map((line) => {
          if (line.product.id !== productId) return line;
          const nextQty = line.qty + delta;
          if (nextQty > line.product.stock) {
            setError(`Maximum stock reached (${line.product.stock}).`);
            return line;
          }
          return { ...line, qty: nextQty };
        })
        .filter((line) => line.qty > 0),
    );
  };

  const holdCurrentOrder = () => {
    if (cart.length === 0) return;
    const label = activeCustomer?.name ?? `Order #${heldOrders.length + 1}`;
    const held: HeldOrder = {
      id: `hold_${Date.now()}`,
      label,
      pricingTier,
      customerId: selectedCustomerId,
      lines: cart.map((l) => ({
        productId: l.product.id,
        qty: l.qty,
        manualDiscount: l.manualDiscount,
      })),
      orderDiscount,
      heldAt: new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }),
    };
    setHeldOrders((prev) => [held, ...prev]);
    setCart([]);
    setOrderDiscount(0);
    setSelectedCustomerId('');
  };

  const resumeOrder = (held: HeldOrder) => {
    const restored: { product: Product; qty: number; manualDiscount: number }[] = [];
    for (const l of held.lines) {
      const p = products.find((item) => item.id === l.productId);
      if (p) restored.push({ product: p, qty: l.qty, manualDiscount: l.manualDiscount });
    }
    setCart(restored);
    setPricingTier(held.pricingTier);
    setSelectedCustomerId(held.customerId);
    setOrderDiscount(held.orderDiscount);
    setHeldOrders((prev) => prev.filter((h) => h.id !== held.id));
  };

  const handleCheckout = async () => {
    if (readOnly) {
      setError('Read-Only Mode: App Owner cannot process sales in the user app.');
      return;
    }
    setError(null);
    if (evaluatedCart.length === 0) return;
    if (!activeWarehouse) {
      setError('Please configure at least one warehouse in Settings.');
      return;
    }
    if (paymentMethod === 'credit' && !activeCustomer) {
      setError('Please select a customer for credit sales.');
      return;
    }
    const maxAllowedDiscount = Math.round((subtotal * Math.max(0, Math.min(100, maxDiscountPct))) / 100);
    if (safeDiscount > maxAllowedDiscount) {
      setError(
        `Your account discount limit is ${maxDiscountPct}% (${formatMoney(maxAllowedDiscount, store.currency)} max).`,
      );
      return;
    }
    if (paymentMethod === 'cash' && parsedCash < grandTotal) {
      setError('Cash received is less than the grand total.');
      return;
    }

    const totalManualLineDiscount = evaluatedCart.reduce(
      (acc, l) => acc + Math.max(0, l.manualDiscount),
      0,
    );
    const hasManualDiscount = safeDiscount > 0 || totalManualLineDiscount > 0;
    const isCreditSale = paymentMethod === 'credit';
    if (hasManualDiscount || isCreditSale) {
      const reasons: string[] = [];
      if (hasManualDiscount) {
        reasons.push(
          `manual discount=${formatMoney(safeDiscount + totalManualLineDiscount, store.currency)}`,
        );
      }
      if (isCreditSale) {
        reasons.push(`credit receivable=${formatMoney(grandTotal, store.currency)}`);
      }
      const check = await confirmAction({
        severity: 'warning',
        title: isCreditSale && hasManualDiscount
          ? 'Confirm Credit Sale & Manual Discount'
          : isCreditSale
            ? `Confirm Credit Sale: ${activeCustomer?.name ?? 'Customer'}`
            : 'Confirm Manual Discount at POS',
        description: isCreditSale
          ? 'This sale adds an unpaid receivable balance to the customer account. Confirm carefully with a short reason.'
          : 'You applied a manual price discount beyond automatic pricing rules. Enter a brief reason for audit review.',
        target: activeCustomer?.name ?? 'Walk-in Customer',
        action: isCreditSale ? 'POS_CREDIT_SALE' : 'POS_MANUAL_DISCOUNT',
        entity: 'sale',
        storeId: store.id,
        beforeAfter: `${reasons.join(', ')}, total=${formatMoney(grandTotal, store.currency)}`,
        minCommentLength: 5,
        confirmLabel: 'Confirm & Complete Sale',
      });
      if (!check.confirmed) return;
    }

    setSubmitting(true);
    try {
      const checkoutLines: CheckoutCartLine[] = evaluatedCart.map((l) => ({
        product: l.product,
        qty: l.qty,
        unitPrice: l.evalPrice.baseUnitPrice,
        discount: l.totalLineDiscount,
      }));
      const sale = await completeSale({
        storeId: store.id,
        warehouse: activeWarehouse,
        customer: activeCustomer,
        pricingTier,
        cart: checkoutLines,
        fifoLots,
        stockMethod,
        orderDiscount: safeDiscount,
        taxRate: store.taxRate,
        paymentMethod,
        paymentRef: paymentRef.trim() || undefined,
        cashReceived: paymentMethod === 'cash' ? parsedCash : grandTotal,
      });
      setCart([]);
      setOrderDiscount(0);
      setCashReceivedInput('');
      setPaymentRef('');
      setShowQrPreview(false);
      onSaleCompleted(sale);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Checkout failed.');
    } finally {
      setSubmitting(false);
    }
  };

  // Keyboard shortcuts: / focus search, F2 clear, F8 complete sale
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName;
      if (e.key === '/' && tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT') {
        e.preventDefault();
        searchRef.current?.focus();
      } else if (e.key === 'F2') {
        e.preventDefault();
        setCart([]);
        setOrderDiscount(0);
      } else if (e.key === 'F8' && cart.length > 0 && !submitting) {
        e.preventDefault();
        void handleCheckout();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  const qrAccount = store.paymentAccounts?.[paymentMethod];
  const liveQrPayload = buildPaymentQrPayload(
    paymentMethod,
    grandTotal,
    'PREVIEW',
    store.name,
    qrAccount?.accountName,
    qrAccount?.accountNo,
  );

  return (
    <div className="grid grid-cols-1 xl:grid-cols-12 gap-5 items-start">
      {/* Left Catalog Pane */}
      <div className="xl:col-span-8 space-y-4">
        {heldOrders.length > 0 && (
          <div className="bg-amber-50 border border-amber-200 rounded-xl p-3 flex items-center gap-2 overflow-x-auto">
            <span className="text-[11px] font-semibold text-amber-900 whitespace-nowrap shrink-0">
              Held ({heldOrders.length}):
            </span>
            {heldOrders.map((h) => (
              <button
                key={h.id}
                onClick={() => resumeOrder(h)}
                className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium bg-white border border-amber-300 text-amber-900 rounded-md hover:bg-amber-100 whitespace-nowrap shrink-0 cursor-pointer"
              >
                <PlayCircle className="w-3.5 h-3.5" />
                <span>
                  {h.label} · {h.heldAt}
                </span>
              </button>
            ))}
          </div>
        )}

        <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-3">
          <div className="flex flex-col sm:flex-row gap-3">
            <div className="relative flex-1">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                ref={searchRef}
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && search.trim()) {
                    const exact = products.find(
                      (p) =>
                        p.barcode?.toLowerCase() === search.trim().toLowerCase() ||
                        p.sku.toLowerCase() === search.trim().toLowerCase(),
                    );
                    if (exact) {
                      addToCart(exact);
                      setSearch('');
                    }
                  }
                }}
                placeholder="Search name, SKU, or barcode (press /)..."
                className="w-full pl-9 pr-3 py-2 text-sm bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-teal-700/20 focus:border-teal-700"
              />
            </div>

            <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-lg shrink-0">
              <button
                onClick={() => setPricingTier('retail')}
                className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap cursor-pointer ${
                  pricingTier === 'retail'
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {t(lang, 'pos.retail')}
              </button>
              <button
                onClick={() => setPricingTier('wholesale')}
                className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap cursor-pointer ${
                  pricingTier === 'wholesale'
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {t(lang, 'pos.wholesale')}
              </button>
              <span
                title={`Stock dispatch policy: ${stockMethod}`}
                className="px-2 py-1 text-[10px] font-mono font-semibold text-teal-800 bg-teal-50 border border-teal-200 rounded"
              >
                {stockMethod}
              </span>
            </div>
          </div>

          <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5">
            <button
              onClick={() => setCategoryId('all')}
              className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                categoryId === 'all'
                  ? 'bg-teal-700 text-white'
                  : 'bg-slate-100 text-slate-600 hover:text-slate-900'
              }`}
            >
              {t(lang, 'common.all')}
            </button>
            {categories.map((cat) => (
              <button
                key={cat.id}
                onClick={() => setCategoryId(cat.id)}
                className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  categoryId === cat.id
                    ? 'bg-teal-700 text-white'
                    : 'bg-slate-100 text-slate-600 hover:text-slate-900'
                }`}
              >
                {lang === 'my' && cat.nameMm ? cat.nameMm : cat.name}
              </button>
            ))}
          </div>
        </div>

        {filteredProducts.length === 0 ? (
          <div className="bg-white border border-slate-200 rounded-xl py-16 text-center space-y-2">
            <Package className="w-8 h-8 text-slate-300 mx-auto" />
            <div className="text-sm font-medium text-slate-900">No matching products</div>
            <p className="text-xs text-slate-500">
              Try clearing your filter or import products via Import & Backup.
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-2 md:grid-cols-3 gap-3.5">
            {filteredProducts.map((product) => {
              const evalUnit = evaluateProductPrice({
                product,
                qty: 1,
                pricingTier,
                customerTier: activeCustomer?.tier,
                rules: pricingRules,
                dateIso: today,
              });
              const isOut = product.stock <= 0;
              const isLow = !isOut && product.stock <= product.minStock;
              const expInfo = expirySummary.productWorstStatus.get(product.id);
              return (
                <button
                  key={product.id}
                  onClick={() => addToCart(product)}
                  disabled={isOut}
                  className={`group text-left bg-white border rounded-xl overflow-hidden flex flex-col transition-colors ${
                    isOut
                      ? 'border-slate-200 opacity-55 cursor-not-allowed'
                      : expInfo?.status === 'expired'
                        ? 'border-red-300 hover:border-red-500 cursor-pointer'
                        : expInfo?.status === 'expiring_soon'
                          ? 'border-amber-300 hover:border-amber-500 cursor-pointer'
                          : 'border-slate-200 hover:border-teal-700 cursor-pointer'
                  }`}
                >
                  <div className="aspect-[4/3] w-full bg-slate-100 overflow-hidden relative flex items-center justify-center">
                    <ProductImage
                      product={product}
                      localSrc={localImages[product.id]}
                      className="w-full h-full object-cover group-hover:scale-[1.02] transition-transform duration-200"
                      iconClassName="w-8 h-8 text-slate-300"
                    />
                    {expInfo && (
                      <span
                        className={`absolute top-2 left-2 px-1.5 py-0.5 text-[10px] font-mono font-semibold rounded border shadow-xs ${
                          expInfo.status === 'expired'
                            ? 'bg-red-600 text-white border-red-700'
                            : 'bg-amber-500 text-white border-amber-600'
                        }`}
                      >
                        {expInfo.status === 'expired' ? 'EXPIRED' : `Exp ${expInfo.daysLeft}d`}
                      </span>
                    )}
                  </div>
                  <div className="p-3.5 flex-1 flex flex-col justify-between gap-2">
                    <div>
                      <div className="text-xs text-slate-500 font-mono truncate">{product.sku}</div>
                      <div className="text-sm font-medium text-slate-900 line-clamp-2 leading-snug mt-0.5">
                        {lang === 'my' && product.nameMm ? product.nameMm : product.name}
                      </div>
                    </div>
                    <div className="flex items-end justify-between gap-2 pt-1">
                      <div>
                        <span className="text-sm font-semibold font-mono tabular-nums text-slate-900">
                          {formatMoney(evalUnit.finalUnitPrice, store.currency)}
                        </span>
                        {evalUnit.discountPerUnit > 0 && (
                          <span className="block text-[10px] font-mono line-through text-slate-400">
                            {formatMoney(evalUnit.baseUnitPrice, store.currency)}
                          </span>
                        )}
                      </div>
                      <span
                        className={`text-[11px] font-medium tabular-nums shrink-0 ${
                          isOut
                            ? 'text-red-700'
                            : isLow
                              ? 'text-amber-700'
                              : 'text-slate-500'
                        }`}
                      >
                        {isOut ? 'Out' : `${product.stock} ${product.unit}`}
                      </span>
                    </div>
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* Right Order & Checkout Pane */}
      <div className="xl:col-span-4 bg-white border border-slate-200 rounded-xl flex flex-col xl:sticky xl:top-20 max-h-[calc(100vh-6rem)]">
        <div className="px-4 py-3.5 border-b border-slate-200 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <ShoppingCart className="w-4 h-4 text-teal-700" />
            <h3 className="text-sm font-semibold text-slate-900">{t(lang, 'pos.cart')}</h3>
            <span className="text-xs text-slate-500 tabular-nums">({cart.length})</span>
          </div>
          {cart.length > 0 && (
            <div className="flex items-center gap-2">
              <button
                onClick={holdCurrentOrder}
                title="Hold order for later"
                className="inline-flex items-center gap-1 text-xs text-amber-700 hover:text-amber-800 cursor-pointer"
              >
                <PauseCircle className="w-3.5 h-3.5" />
                <span>Hold</span>
              </button>
              <button
                onClick={() => setCart([])}
                className="text-xs text-slate-500 hover:text-red-700 transition-colors cursor-pointer"
              >
                {t(lang, 'pos.clearCart')}
              </button>
            </div>
          )}
        </div>

        <div className="px-4 py-3 border-b border-slate-100 grid grid-cols-2 gap-2">
          <div>
            <label className="block text-[11px] text-slate-500 mb-1">Customer</label>
            <select
              value={selectedCustomerId}
              onChange={(e) => {
                const cid = e.target.value;
                setSelectedCustomerId(cid);
                const c = customers.find((item) => item.id === cid);
                if (c?.tier === 'wholesale') setPricingTier('wholesale');
              }}
              className="w-full px-2.5 py-1.5 text-xs bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:border-teal-700"
            >
              <option value="">{t(lang, 'pos.walkIn')}</option>
              {customers.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name} ({c.tier})
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="block text-[11px] text-slate-500 mb-1">Warehouse</label>
            <select
              value={selectedWarehouseId}
              onChange={(e) => setSelectedWarehouseId(e.target.value)}
              className="w-full px-2.5 py-1.5 text-xs bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:border-teal-700"
            >
              {warehouses.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.name}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto px-4 py-2 divide-y divide-slate-100 min-h-[140px]">
          {evaluatedCart.length === 0 ? (
            <div className="py-12 text-center text-xs text-slate-400 space-y-1">
              <div>{t(lang, 'pos.emptyCart')}</div>
              <div className="text-[11px]">Shortcuts: / search · F2 clear · F8 checkout</div>
            </div>
          ) : (
            evaluatedCart.map((line) => (
              <div key={line.product.id} className="py-3 space-y-1.5">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="text-xs font-medium text-slate-900 truncate">
                      {line.product.name}
                    </div>
                    <div className="text-[11px] font-mono tabular-nums text-slate-500">
                      {formatMoney(line.evalPrice.baseUnitPrice, store.currency)} each
                      {line.evalPrice.appliedRule && (
                        <span className="ml-1.5 font-sans text-emerald-700">
                          · {line.evalPrice.appliedRule.name} (-{formatMoney(line.evalPrice.totalAutoDiscount, store.currency)})
                        </span>
                      )}
                    </div>
                  </div>
                  <button
                    onClick={() =>
                      setCart((prev) => prev.filter((l) => l.product.id !== line.product.id))
                    }
                    aria-label="Remove item"
                    className="p-1 text-slate-400 hover:text-red-600 cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>

                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1">
                    <button
                      onClick={() => updateQty(line.product.id, -1)}
                      className="w-7 h-7 flex items-center justify-center rounded-md border border-slate-200 hover:bg-slate-100 cursor-pointer"
                    >
                      <Minus className="w-3 h-3" />
                    </button>
                    <span className="w-8 text-center text-xs font-mono tabular-nums font-medium">
                      {line.qty}
                    </span>
                    <button
                      onClick={() => updateQty(line.product.id, 1)}
                      className="w-7 h-7 flex items-center justify-center rounded-md border border-slate-200 hover:bg-slate-100 cursor-pointer"
                    >
                      <Plus className="w-3 h-3" />
                    </button>
                  </div>

                  <div className="flex items-center gap-2">
                    <input
                      type="number"
                      min={0}
                      value={line.manualDiscount || ''}
                      onChange={(e) =>
                        setCart((prev) =>
                          prev.map((c) =>
                            c.product.id === line.product.id
                              ? { ...c, manualDiscount: Math.max(0, Number(e.target.value) || 0) }
                              : c,
                          ),
                        )
                      }
                      placeholder="Disc"
                      className="w-16 px-1.5 py-1 text-[11px] font-mono text-right bg-slate-50 border border-slate-200 rounded"
                    />
                    <span className="text-xs font-mono tabular-nums font-semibold text-slate-900 min-w-[72px] text-right">
                      {formatMoney(line.netLineTotal, store.currency)}
                    </span>
                  </div>
                </div>
              </div>
            ))
          )}
        </div>

        <div className="p-4 border-t border-slate-200 bg-slate-50/70 space-y-3 rounded-b-xl">
          <div className="space-y-1.5 text-xs tabular-nums">
            {autoRuleSavings > 0 && (
              <div className="flex justify-between text-emerald-700 font-medium">
                <span>Pricing Rule Savings</span>
                <span className="font-mono">-{formatMoney(autoRuleSavings, store.currency)}</span>
              </div>
            )}
            <div className="flex justify-between text-slate-600">
              <span>{t(lang, 'pos.subtotal')}</span>
              <span className="font-mono">{formatMoney(subtotal, store.currency)}</span>
            </div>
            <div className="flex items-center justify-between text-slate-600">
              <span>{t(lang, 'pos.discount')}</span>
              <input
                type="number"
                min={0}
                value={orderDiscount || ''}
                onChange={(e) => setOrderDiscount(Math.max(0, Number(e.target.value) || 0))}
                placeholder="0"
                className="w-24 px-2 py-1 text-right font-mono text-xs bg-white border border-slate-200 rounded"
              />
            </div>
            <div className="flex justify-between text-slate-600">
              <span>
                {t(lang, 'pos.tax')} ({store.taxRate}%)
              </span>
              <span className="font-mono">{formatMoney(taxAmount, store.currency)}</span>
            </div>
            <div className="flex justify-between text-base font-semibold text-slate-900 pt-2 border-t border-slate-200">
              <span>{t(lang, 'pos.total')}</span>
              <span className="font-mono">{formatMoney(grandTotal, store.currency)}</span>
            </div>
          </div>

          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <label className="text-[11px] font-medium text-slate-600">
                {t(lang, 'pos.paymentMethod')}
              </label>
              {isQrPaymentMethod(paymentMethod) && grandTotal > 0 && (
                <button
                  onClick={() => setShowQrPreview((v) => !v)}
                  className="inline-flex items-center gap-1 text-[11px] font-medium text-teal-700 hover:text-teal-800 cursor-pointer"
                >
                  <QrCode className="w-3.5 h-3.5" />
                  <span>{showQrPreview ? 'Hide QR' : 'Show Pay QR'}</span>
                </button>
              )}
            </div>
            <select
              value={paymentMethod}
              onChange={(e) => {
                const m = e.target.value as PaymentMethod;
                setPaymentMethod(m);
                setShowQrPreview(isQrPaymentMethod(m));
              }}
              className="w-full px-2.5 py-2 text-xs bg-white border border-slate-200 rounded-lg focus:outline-none focus:border-teal-700"
            >
              {PAYMENT_OPTIONS.map((m) => (
                <option key={m} value={m}>
                  {PAYMENT_METHOD_LABELS[m]}
                </option>
              ))}
            </select>

            {showQrPreview && isQrPaymentMethod(paymentMethod) && grandTotal > 0 && (
              <div className="bg-white border border-slate-200 rounded-lg p-3 flex flex-col items-center gap-1.5">
                <QRCodeSVG value={liveQrPayload} size={112} level="M" />
                <div className="text-[11px] font-medium text-slate-900">
                  {PAYMENT_METHOD_LABELS[paymentMethod]} · {formatMoney(grandTotal, store.currency)}
                </div>
                {qrAccount?.accountNo && (
                  <div className="text-[10px] text-slate-500 font-mono">
                    {qrAccount.accountName} · {qrAccount.accountNo}
                  </div>
                )}
              </div>
            )}

            {paymentMethod === 'cash' && (
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="block text-[11px] text-slate-500 mb-1">
                    {t(lang, 'pos.cashReceived')}
                  </label>
                  <input
                    type="number"
                    min={0}
                    value={cashReceivedInput}
                    onChange={(e) => setCashReceivedInput(e.target.value)}
                    placeholder={String(grandTotal)}
                    className="w-full px-2.5 py-1.5 text-xs font-mono bg-white border border-slate-200 rounded-lg"
                  />
                </div>
                <div>
                  <label className="block text-[11px] text-slate-500 mb-1">
                    {t(lang, 'pos.change')}
                  </label>
                  <div className="px-2.5 py-1.5 text-xs font-mono tabular-nums font-semibold bg-slate-100 border border-slate-200 rounded-lg text-slate-900">
                    {formatMoney(changeDue, store.currency)}
                  </div>
                </div>
              </div>
            )}

            {paymentMethod !== 'cash' && paymentMethod !== 'credit' && (
              <div>
                <label className="block text-[11px] text-slate-500 mb-1">
                  {t(lang, 'pos.paymentRef')}
                </label>
                <input
                  type="text"
                  value={paymentRef}
                  onChange={(e) => setPaymentRef(e.target.value)}
                  placeholder="Optional reference number"
                  className="w-full px-2.5 py-1.5 text-xs font-mono bg-white border border-slate-200 rounded-lg"
                />
              </div>
            )}
          </div>

          {(cartExpiryIssues.expired.length > 0 || cartExpiryIssues.soon.length > 0) && (
            <div
              className={`p-2.5 text-[11px] rounded-lg border flex items-start gap-2 ${
                cartExpiryIssues.expired.length > 0
                  ? 'bg-red-50 border-red-200 text-red-800'
                  : 'bg-amber-50 border-amber-200 text-amber-900'
              }`}
            >
              <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
              <div>
                {cartExpiryIssues.expired.length > 0 && (
                  <div className="font-semibold">
                    {lang === 'my'
                      ? `သက်တမ်းကုန်နေသော ပစ္စည်းပါနေသည်: ${cartExpiryIssues.expired.join(', ')}`
                      : `Expired stock in cart: ${cartExpiryIssues.expired.join(', ')}`}
                  </div>
                )}
                {cartExpiryIssues.soon.length > 0 && (
                  <div>
                    {lang === 'my'
                      ? `သက်တမ်းကုန်ခါနီး (${stockMethod} အရင်ထွက်မည်): ${cartExpiryIssues.soon.join(', ')}`
                      : `Expiring soon (${stockMethod} dispatches earliest first): ${cartExpiryIssues.soon.join(', ')}`}
                  </div>
                )}
              </div>
            </div>
          )}

          {error && (
            <div className="p-2.5 text-xs text-red-700 bg-red-50 border border-red-200 rounded-lg">
              {error}
            </div>
          )}

          <button
            onClick={() => void handleCheckout()}
            disabled={readOnly || cart.length === 0 || submitting}
            className="w-full py-2.5 text-sm font-medium text-white bg-teal-700 hover:bg-teal-800 disabled:opacity-50 rounded-lg transition-colors cursor-pointer"
          >
            {readOnly
              ? 'Read-Only Mode (View Only)'
              : submitting
                ? 'Processing...'
                : `${t(lang, 'pos.checkout')} · ${formatMoney(grandTotal, store.currency)}`}
          </button>
        </div>
      </div>
    </div>
  );
}
