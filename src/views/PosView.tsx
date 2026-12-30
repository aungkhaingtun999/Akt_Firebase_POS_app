import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Camera,
  Check,
  CheckCircle2,
  Clock,
  CloudOff,
  Copy,
  CreditCard,
  Keyboard,
  Loader2,
  Minus,
  Monitor,
  Package,
  PauseCircle,
  PlayCircle,
  Plus,
  QrCode,
  RefreshCw,
  Search,
  ShieldAlert,
  ShoppingCart,
  Smartphone,
  Store,
  Trash2,
  X,
} from 'lucide-react';
import { QRCodeSVG } from 'qrcode.react';
import { ApprovalPinModal } from '../components/ApprovalPinModal';
import { CameraBarcodeScannerModal } from '../components/CameraBarcodeScannerModal';
import { useCriticalAction } from '../components/CriticalActionModal';
import { CustomerDisplayPairModal } from '../components/CustomerDisplayPairModal';
import { PaymentGatewayModal } from '../components/PaymentGatewayModal';
import {
  PhoneScannerPairModal,
  type RecentRemoteScan,
} from '../components/PhoneScannerPairModal';
import { ProductImage } from '../components/ProductImage';
import {
  getPaymentProvider,
  resolvePaymentConfig,
  validatePaymentConfig,
  type MockPaymentScenario,
  type PaymentIntent,
  type PaymentProvider,
} from '../lib/payments';
import {
  buildApprovalDiffRows,
  evaluateCartApproval,
  parseApprovalPayload,
  resolveApprovalPolicy,
  type DiscountPayloadSnapshot,
  type PriceOverrideLineEval,
  type PriceOverridePayloadSnapshot,
} from '../lib/approvalPolicy';
import {
  getSavedTerminalId,
  publishCustomerDisplay,
  saveTerminalId,
} from '../lib/cfdChannel';
import { summarizeExpiryAlerts } from '../lib/expiry';
import {
  calculateDiscountAndTax,
  formatTaxDisplayLabel,
  validateDiscountAndTaxInput,
  type DiscountType,
} from '../lib/discount-tax';
import {
  PAYMENT_METHOD_LABELS,
  buildPaymentQrPayload,
  formatMoney,
  generateDocCode,
  isQrPaymentMethod,
  todayIsoDate,
} from '../lib/format';
import {
  withShortcutTooltip,
  type HotkeyHandlerMap,
} from '../lib/hotkeys';
import { t } from '../lib/i18n';
import {
  makeClientSaleId,
  sendSaleToLanHost,
  type DeviceSyncMode,
  type LanHostStatus,
  type LanQueuedSale,
  type SecondaryLanConfig,
} from '../lib/lanSync';
import {
  closeCloudScannerSession,
  createCloudScannerSession,
  loadSavedScannerSession,
  playScannerBeep,
  subscribeCloudScannerScans,
  type IncomingPhoneScan,
  type PhoneScannerSession,
} from '../lib/phoneScanner';
import { useLocalProductImages } from '../lib/localMediaStore';
import { offlineQueue, type OfflineQueueStats } from '../lib/offlineQueue';
import { createDoubleTapGuard, generateIdempotencyKey } from '../lib/resilience';
import { evaluateProductPrice } from '../lib/pricingEngine';
import { useReadOnly } from '../lib/readOnly';
import { recordInlinePinApproval } from '../services/approvalService';
import { completeSale, logPosModeSwitchAudit, type CheckoutCartLine } from '../services/erpService';
import type {
  ApprovalActionType,
  ApprovalActor,
  ApprovalRequest,
  Category,
  Customer,
  CustomerDisplayItem,
  FifoLot,
  LanguageCode,
  PaymentMethod,
  PricingRule,
  PricingTier,
  Product,
  Sale,
  SinglePaymentMethod,
  SplitPaymentPart,
  StoreMember,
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
  approvalRequests?: ApprovalRequest[];
  members?: StoreMember[];
  maker?: ApprovalActor;
  isSyncAuthorized?: boolean;
  warehousesLoaded?: boolean;
  onCheckSyncAuthorization?: () => Promise<boolean>;
  onOpenSettings?: () => void;
  lanMode?: DeviceSyncMode;
  lanHostStatus?: LanHostStatus | null;
  incomingLanScan?: IncomingPhoneScan | null;
  secondaryConfig?: SecondaryLanConfig | null;
  secondaryConnected?: boolean;
  onSecondaryQueueChanged?: () => void;
  onOpenApprovals?: () => void;
  hotkeyHandlersRef?: React.MutableRefObject<HotkeyHandlerMap>;
  onOpenShortcutsHelp?: () => void;
  onNavigateSales?: () => void;
  openConflictCount?: number;
  onOpenSyncConflicts?: () => void;
  onSaleCompleted: (sale: Sale) => void;
}

interface HeldOrder {
  id: string;
  label: string;
  pricingTier: PricingTier;
  customerId: string;
  lines: { productId: string; qty: number; manualDiscount: number; overridePrice?: number }[];
  orderDiscount: number;
  orderDiscountType?: DiscountType;
  discountReason?: string;
  taxExempt?: boolean;
  taxExemptReason?: string;
  heldAt: string;
  pendingApprovalId?: string;
}

const SINGLE_PAYMENT_OPTIONS: SinglePaymentMethod[] = [
  'cash',
  'kbzpay',
  'wavepay',
  'ayapay',
  'cbpay',
  'mmqr',
  'bank',
  'credit',
];

const PAYMENT_OPTIONS: PaymentMethod[] = [...SINGLE_PAYMENT_OPTIONS, 'split'];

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
  approvalRequests = [],
  members = [],
  maker,
  isSyncAuthorized = true,
  warehousesLoaded = true,
  onCheckSyncAuthorization,
  onOpenSettings,
  lanMode = 'standalone',
  lanHostStatus = null,
  incomingLanScan = null,
  secondaryConfig = null,
  onSecondaryQueueChanged,
  onOpenApprovals,
  hotkeyHandlersRef,
  onOpenShortcutsHelp,
  onNavigateSales,
  openConflictCount = 0,
  onOpenSyncConflicts,
  onSaleCompleted,
}: PosViewProps) {
  const confirmAction = useCriticalAction();
  const readOnly = useReadOnly();
  const { images: localImages } = useLocalProductImages(store.id);
  const searchRef = useRef<HTMLInputElement>(null);
  const paymentSelectRef = useRef<HTMLSelectElement>(null);
  const cashReceivedRef = useRef<HTMLInputElement>(null);
  const qtyInputRefs = useRef<Record<string, HTMLInputElement | null>>({});
  const [search, setSearch] = useState('');
  const [categoryId, setCategoryId] = useState<string>('all');
  const [pricingTier, setPricingTier] = useState<PricingTier>('retail');
  const [selectedCustomerId, setSelectedCustomerId] = useState<string>('');
  const [selectedWarehouseId, setSelectedWarehouseId] = useState<string>(
    defaultWarehouseId || warehouses.find((w) => w.isDefault)?.id || warehouses[0]?.id || 'wh_main',
  );
  const [cart, setCart] = useState<
    { product: Product; qty: number; manualDiscount: number; overridePrice?: number }[]
  >([]);
  const [orderDiscount, setOrderDiscount] = useState<number>(0);
  const [orderDiscountType, setOrderDiscountType] = useState<DiscountType>('amount');
  const [discountReason, setDiscountReason] = useState<string>('');
  const [taxExempt, setTaxExempt] = useState<boolean>(false);
  const [taxExemptReason, setTaxExemptReason] = useState<string>('');
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethod>('cash');
  const [cashReceivedInput, setCashReceivedInput] = useState<string>('');
  const [paymentRef, setPaymentRef] = useState<string>('');
  const [gatewayOpen, setGatewayOpen] = useState(false);
  const [mockScenario, setMockScenario] = useState<MockPaymentScenario>('success');
  const [gatewayInvoiceRef, setGatewayInvoiceRef] = useState<string>('');
  const [gatewayIdempotencyKey, setGatewayIdempotencyKey] = useState<string>('');
  const gatewayAttemptSigRef = useRef<string | null>(null);
  const [pendingGatewayApprovalId, setPendingGatewayApprovalId] = useState<string | undefined>(undefined);
  const paymentRuntime = useMemo<{
    config: ReturnType<typeof resolvePaymentConfig>;
    provider: PaymentProvider | null;
    configError: string | null;
  }>(() => {
    const config = resolvePaymentConfig();
    const validation = validatePaymentConfig(config);
    if (!validation.valid) {
      return {
        config,
        provider: null,
        configError: validation.error || 'Payment gateway configuration is incomplete.',
      };
    }
    try {
      return { config, provider: getPaymentProvider(), configError: null };
    } catch (err) {
      return {
        config,
        provider: null,
        configError: err instanceof Error ? err.message : 'Unable to initialize payment gateway.',
      };
    }
  }, []);
  const [splitRows, setSplitRows] = useState<
    { id: string; method: SinglePaymentMethod; amount: string; ref: string }[]
  >([
    { id: 'sp_1', method: 'cash', amount: '', ref: '' },
    { id: 'sp_2', method: 'kbzpay', amount: '', ref: '' },
  ]);
  const [splitQrRowId, setSplitQrRowId] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [checkoutPhase, setCheckoutPhase] = useState<'idle' | 'processing' | 'retrying' | 'queued' | 'synced' | 'error'>('idle');
  const [retryLabel, setRetryLabel] = useState<string | null>(null);
  const [queueStats, setQueueStats] = useState<OfflineQueueStats>(() => offlineQueue.getStoreStats(store.id));
  const [error, setError] = useState<string | null>(null);
  const [copiedError, setCopiedError] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [showQrPreview, setShowQrPreview] = useState(false);
  const [terminalId, setTerminalId] = useState<string>(() => getSavedTerminalId());
  const [cfdPairOpen, setCfdPairOpen] = useState(false);
  const [cameraOpen, setCameraOpen] = useState(false);
  const [phoneScannerOpen, setPhoneScannerOpen] = useState(false);
  const [phoneScannerSession, setPhoneScannerSession] = useState<PhoneScannerSession | null>(() =>
    loadSavedScannerSession(store.id),
  );
  const [phoneScannerCreating, setPhoneScannerCreating] = useState(false);
  const [phoneScannerError, setPhoneScannerError] = useState<string | null>(null);
  const [recentPhoneScans, setRecentPhoneScans] = useState<RecentRemoteScan[]>([]);
  const [phoneScanToast, setPhoneScanToast] = useState<{
    message: string;
    status: 'ok' | 'warn';
  } | null>(null);
  const lastHandledLanScanIdRef = useRef<string>('');
  const checkoutInFlightRef = useRef(false);
  const checkoutActionLockedRef = useRef(false);
  const doubleTapGuardRef = useRef(createDoubleTapGuard(400));
  const checkoutPhaseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const checkoutIdempotencyRef = useRef<{ signature: string; key: string } | null>(null);
  const handleRemoteScanRef = useRef<(scan: IncomingPhoneScan) => void>(() => {});
  const completedHoldUntilRef = useRef<number>(0);
  const idleResetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    setQueueStats(offlineQueue.getStoreStats(store.id));
    return offlineQueue.subscribe(() => {
      setQueueStats(offlineQueue.getStoreStats(store.id));
    });
  }, [store.id]);

  useEffect(() => {
    return () => {
      if (checkoutPhaseTimerRef.current) clearTimeout(checkoutPhaseTimerRef.current);
    };
  }, []);
  const [manualModeOverride, setManualModeOverride] = useState(false);
  const [modeOverrideReason, setModeOverrideReason] = useState('');
  const [modeSwitchModal, setModeSwitchModal] = useState<{
    fromMode: PricingTier;
    toMode: PricingTier;
    nextCustomerId?: string;
    oldTotal: number;
    newTotal: number;
    reason: string;
  } | null>(null);
  const [cartApprovalModal, setCartApprovalModal] = useState<{
    actionType: ApprovalActionType;
    payloadJson: string;
    reasons: string[];
    severity: 'warning' | 'critical';
    summary: string;
    cartId: string;
  } | null>(null);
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
  const getMissingWarehouseMessage = () => {
    if (!isSyncAuthorized) {
      return lang === 'my'
        ? 'Cloud Sync ပိတ်ထားသဖြင့် Warehouse စာရင်း မဝင်လာသေးပါ။ အပေါ်က "Check Approval" ကို နှိပ်ပြီး ပြန်စစ်ပါ။'
        : 'Cloud Sync is locked, so warehouses could not load from the server. Click "Check Approval" to reconnect.';
    }
    if (!warehousesLoaded) {
      return lang === 'my'
        ? 'Warehouse စာရင်းကို Server မှ ခေါ်ယူနေပါသည်။ ခဏစောင့်ပြီး ပြန်စမ်းပါ။'
        : 'Warehouses are still loading from the server. Please wait a moment and try again.';
    }
    return 'Please configure at least one warehouse in Settings.';
  };
  const today = todayIsoDate();
  const stockMethod = store.stockMethod ?? 'FIFO';
  const alertDays = store.expiryAlertDays ?? 30;
  const expirySummary = useMemo(
    () => summarizeExpiryAlerts(fifoLots, products, alertDays, activeWarehouse?.id),
    [fifoLots, products, alertDays, activeWarehouse?.id],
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

  // Apply Pricing Engine dynamically to every cart line (supports manual unit price override)
  const evaluatedCart = useMemo(() => {
    const activePolicy = resolveApprovalPolicy(store.approvalPolicy, activeWarehouse?.id);
    return cart.map((line) => {
      const evalPrice = evaluateProductPrice({
        product: line.product,
        qty: line.qty,
        pricingTier,
        customerTier: activeCustomer?.tier,
        rules: pricingRules,
        dateIso: today,
      });
      const hasManualOverride =
        typeof line.overridePrice === 'number' &&
        Number.isFinite(line.overridePrice) &&
        line.overridePrice >= 0 &&
        line.overridePrice !== evalPrice.baseUnitPrice;
      const effectiveUnitPrice = hasManualOverride
        ? Math.round(line.overridePrice!)
        : evalPrice.baseUnitPrice;
      const isBelowCost =
        line.product.lastCost > 0 && effectiveUnitPrice < line.product.lastCost;
      const isWholesaleOverride =
        pricingTier === 'wholesale' &&
        activeCustomer?.tier !== 'wholesale' &&
        line.qty < activePolicy.wholesaleMoqMinQty;
      const autoDisc = hasManualOverride ? 0 : evalPrice.totalAutoDiscount;
      const totalLineDiscount = autoDisc + Math.max(0, line.manualDiscount);
      const netLineTotal = Math.max(0, effectiveUnitPrice * line.qty - totalLineDiscount);
      return {
        ...line,
        evalPrice,
        effectiveUnitPrice,
        hasManualOverride,
        isBelowCost,
        isWholesaleOverride,
        totalLineDiscount,
        netLineTotal,
      };
    });
  }, [cart, pricingTier, activeCustomer?.tier, pricingRules, today, store.approvalPolicy, activeWarehouse?.id]);

  const cartSignature = useMemo(() => {
    const parts = evaluatedCart
      .map(
        (l) =>
          `${l.product.id}:${l.qty}:${l.effectiveUnitPrice}:${Math.max(0, l.manualDiscount)}`,
      )
      .sort()
      .join('|');
    return `${pricingTier}|${selectedCustomerId || 'walkin'}|${orderDiscountType}:${Math.max(0, orderDiscount)}|${taxExempt ? 'txex' : 'tx'}|${parts}`;
  }, [evaluatedCart, pricingTier, selectedCustomerId, orderDiscount, orderDiscountType, taxExempt]);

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
  const dtCalc = useMemo(
    () =>
      calculateDiscountAndTax({
        subtotal,
        items: evaluatedCart.map((l) => ({
          unitPrice: l.effectiveUnitPrice,
          qty: l.qty,
          discount: l.totalLineDiscount,
        })),
        orderDiscountValue: orderDiscount,
        orderDiscountType,
        discountReason,
        taxRate: store.taxRate,
        taxMode: store.taxMode,
        taxLabel: store.taxLabel,
        taxExempt,
        taxExemptReason,
      }),
    [
      subtotal,
      evaluatedCart,
      orderDiscount,
      orderDiscountType,
      discountReason,
      store.taxRate,
      store.taxMode,
      store.taxLabel,
      taxExempt,
      taxExemptReason,
    ],
  );
  const dtValidation = useMemo(
    () =>
      validateDiscountAndTaxInput({
        subtotal,
        items: evaluatedCart.map((l) => ({
          unitPrice: l.effectiveUnitPrice,
          qty: l.qty,
          discount: l.totalLineDiscount,
        })),
        orderDiscountValue: orderDiscount,
        orderDiscountType,
        discountReason,
        taxRate: store.taxRate,
        taxMode: store.taxMode,
        taxLabel: store.taxLabel,
        taxExempt,
        taxExemptReason,
      }),
    [
      subtotal,
      evaluatedCart,
      orderDiscount,
      orderDiscountType,
      discountReason,
      store.taxRate,
      store.taxMode,
      store.taxLabel,
      taxExempt,
      taxExemptReason,
    ],
  );
  const safeDiscount = dtCalc.orderDiscountAmount;
  const taxAmount = dtCalc.taxAmount;
  const grandTotal = dtCalc.total;
  const taxDisplayLabel = formatTaxDisplayLabel({
    taxLabel: dtCalc.taxLabel,
    taxRate: dtCalc.effectiveTaxRate,
    taxMode: dtCalc.taxMode,
    taxExempt: dtCalc.taxExempt,
  });

  const parsedSplitParts: SplitPaymentPart[] = useMemo(
    () =>
      splitRows
        .map((r) => ({
          method: r.method,
          amount: Math.round(Math.max(0, Number(r.amount) || 0)),
          ...(r.ref.trim() ? { ref: r.ref.trim().slice(0, 80) } : {}),
        }))
        .filter((r) => r.amount > 0),
    [splitRows],
  );
  const splitPaidTotal = useMemo(
    () => parsedSplitParts.reduce((acc, p) => acc + p.amount, 0),
    [parsedSplitParts],
  );
  const splitNonCashTotal = useMemo(
    () => parsedSplitParts.filter((p) => p.method !== 'cash').reduce((acc, p) => acc + p.amount, 0),
    [parsedSplitParts],
  );
  const splitCreditTotal = useMemo(
    () => parsedSplitParts.filter((p) => p.method === 'credit').reduce((acc, p) => acc + p.amount, 0),
    [parsedSplitParts],
  );
  const splitRemaining = Math.max(0, grandTotal - splitPaidTotal);
  const splitChange = paymentMethod === 'split' ? Math.max(0, splitPaidTotal - grandTotal) : 0;

  const parsedCash =
    paymentMethod === 'split'
      ? splitPaidTotal
      : cashReceivedInput.trim() === ''
        ? grandTotal
        : Math.max(0, Number(cashReceivedInput) || 0);
  const changeDue =
    paymentMethod === 'cash'
      ? Math.max(0, parsedCash - grandTotal)
      : paymentMethod === 'split'
        ? splitChange
        : 0;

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

  handleRemoteScanRef.current = (scan: IncomingPhoneScan) => {
    const normalized = scan.barcode.trim().toLowerCase();
    if (!normalized) return;
    const match = products.find(
      (p) =>
        p.isActive &&
        (p.barcode?.toLowerCase() === normalized || p.sku.toLowerCase() === normalized),
    );
    const timeLabel = new Date(scan.scannedAtMs || Date.now()).toLocaleTimeString('en-GB', {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    let message = '';
    let status: 'ok' | 'warn' = 'ok';
    if (!match) {
      message = lang === 'my' ? `မတွေ့ပါ: ${scan.barcode}` : `Product not found: ${scan.barcode}`;
      status = 'warn';
    } else if (match.stock <= 0) {
      message = `${match.name} (${lang === 'my' ? 'လက်ကျန်ကုန်' : 'Out of stock'})`;
      status = 'warn';
    } else {
      const inCart = cart.find((l) => l.product.id === match.id);
      if (inCart && inCart.qty >= match.stock) {
        message = `${match.name} (Max ${match.stock})`;
        status = 'warn';
      } else {
        addToCart(match);
        message = `${lang === 'my' ? 'ထည့်ပြီး' : 'Added'}: ${match.name}`;
        status = 'ok';
      }
    }
    playScannerBeep(true, status === 'ok');
    setRecentPhoneScans((prev) =>
      [
        {
          id: scan.id,
          barcode: scan.barcode,
          message,
          status,
          scannerName: scan.scannerName,
          at: timeLabel,
        },
        ...prev,
      ].slice(0, 12),
    );
    setPhoneScanToast({ message, status });
  };

  // Clear phone scan toast after a few seconds
  useEffect(() => {
    if (!phoneScanToast) return;
    const timer = setTimeout(() => setPhoneScanToast(null), 2600);
    return () => clearTimeout(timer);
  }, [phoneScanToast]);

  // Reset saved scanner session when switching stores
  useEffect(() => {
    setPhoneScannerSession(loadSavedScannerSession(store.id));
    setRecentPhoneScans([]);
    setPhoneScannerError(null);
  }, [store.id]);

  // Subscribe to real-time Cloud Phone Scanner scans
  useEffect(() => {
    if (!phoneScannerSession || !isSyncAuthorized || readOnly) return;
    return subscribeCloudScannerScans(phoneScannerSession, {
      onScan: (scan) => handleRemoteScanRef.current(scan),
      onError: (err) => setPhoneScannerError(err.message),
    });
  }, [phoneScannerSession, isSyncAuthorized, readOnly]);

  // Handle incoming offline Shop Wi-Fi LAN phone scans
  useEffect(() => {
    if (!incomingLanScan || incomingLanScan.id === lastHandledLanScanIdRef.current) return;
    lastHandledLanScanIdRef.current = incomingLanScan.id;
    handleRemoteScanRef.current(incomingLanScan);
  }, [incomingLanScan]);

  const handleCreatePhoneScannerSession = async () => {
    setPhoneScannerCreating(true);
    setPhoneScannerError(null);
    try {
      const created = await createCloudScannerSession({
        storeId: store.id,
        terminalId,
      });
      setPhoneScannerSession(created);
    } catch (err) {
      setPhoneScannerError(
        err instanceof Error ? err.message : 'Could not create phone scanner session.',
      );
    } finally {
      setPhoneScannerCreating(false);
    }
  };

  const handleStopPhoneScannerSession = async () => {
    if (!phoneScannerSession) return;
    await closeCloudScannerSession(phoneScannerSession);
    setPhoneScannerSession(null);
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

  const activePolicy = useMemo(
    () => resolveApprovalPolicy(store.approvalPolicy, activeWarehouse?.id),
    [store.approvalPolicy, activeWarehouse?.id],
  );

  const wholesaleRuleWarnings = useMemo(() => {
    if (pricingTier !== 'wholesale') return { walkIn: false, belowMoqItems: [] as string[] };
    const walkIn = !activeCustomer || activeCustomer.tier !== 'wholesale';
    const belowMoqItems = evaluatedCart
      .filter((l) => l.qty < activePolicy.wholesaleMoqMinQty)
      .map((l) => `${l.product.name} (${l.qty}/${activePolicy.wholesaleMoqMinQty})`);
    return { walkIn, belowMoqItems };
  }, [pricingTier, activeCustomer, evaluatedCart, activePolicy.wholesaleMoqMinQty]);

  const computeTotalForMode = (targetMode: PricingTier, targetCustomerId: string) => {
    const custTier = customers.find((c) => c.id === targetCustomerId)?.tier;
    let sub = 0;
    for (const line of cart) {
      const ep = evaluateProductPrice({
        product: line.product,
        qty: line.qty,
        pricingTier: targetMode,
        customerTier: custTier,
        rules: pricingRules,
        dateIso: today,
      });
      const hasOverride =
        typeof line.overridePrice === 'number' &&
        Number.isFinite(line.overridePrice) &&
        line.overridePrice >= 0 &&
        line.overridePrice !== ep.baseUnitPrice;
      const unitP = hasOverride ? Math.round(line.overridePrice!) : ep.baseUnitPrice;
      const autoDisc = hasOverride ? 0 : ep.totalAutoDiscount;
      const net = Math.max(0, unitP * line.qty - (autoDisc + Math.max(0, line.manualDiscount)));
      sub += net;
    }
    const previewCalc = calculateDiscountAndTax({
      subtotal: sub,
      orderDiscountValue: orderDiscount,
      orderDiscountType,
      taxRate: store.taxRate,
      taxMode: store.taxMode,
      taxLabel: store.taxLabel,
      taxExempt,
      taxExemptReason,
    });
    return previewCalc.total;
  };

  const requestModeChange = (toMode: PricingTier, nextCustomerId?: string) => {
    if (toMode === pricingTier && nextCustomerId === undefined) return;
    const effCustomerId = nextCustomerId !== undefined ? nextCustomerId : selectedCustomerId;
    if (toMode === pricingTier) {
      setSelectedCustomerId(effCustomerId);
      return;
    }
    if (cart.length === 0) {
      setPricingTier(toMode);
      if (nextCustomerId !== undefined) setSelectedCustomerId(nextCustomerId);
      const cust = customers.find((c) => c.id === effCustomerId);
      const isOverride =
        (toMode === 'wholesale' && cust?.tier !== 'wholesale') ||
        (toMode === 'retail' && cust?.tier === 'wholesale');
      setManualModeOverride(isOverride);
      setModeOverrideReason('');
      return;
    }
    const newTotal = computeTotalForMode(toMode, effCustomerId);
    setModeSwitchModal({
      fromMode: pricingTier,
      toMode,
      nextCustomerId,
      oldTotal: grandTotal,
      newTotal,
      reason: '',
    });
  };

  const confirmModeSwitch = async () => {
    if (!modeSwitchModal) return;
    const effCustomerId =
      modeSwitchModal.nextCustomerId !== undefined
        ? modeSwitchModal.nextCustomerId
        : selectedCustomerId;
    const cust = customers.find((c) => c.id === effCustomerId);
    setPricingTier(modeSwitchModal.toMode);
    if (modeSwitchModal.nextCustomerId !== undefined) {
      setSelectedCustomerId(modeSwitchModal.nextCustomerId);
    }
    const isOverride =
      (modeSwitchModal.toMode === 'wholesale' && cust?.tier !== 'wholesale') ||
      (modeSwitchModal.toMode === 'retail' && cust?.tier === 'wholesale');
    setManualModeOverride(isOverride);
    setModeOverrideReason(modeSwitchModal.reason.trim());
    if (!readOnly) {
      void logPosModeSwitchAudit({
        storeId: store.id,
        fromMode: modeSwitchModal.fromMode,
        toMode: modeSwitchModal.toMode,
        oldTotal: modeSwitchModal.oldTotal,
        newTotal: modeSwitchModal.newTotal,
        itemCount: cart.length,
        customerName: cust?.name || 'Walk-in',
        actorName: maker?.name,
        actorEmail: maker?.email,
        reason: modeSwitchModal.reason,
      });
    }
    setModeSwitchModal(null);
  };

  const resetToRetailMode = () => {
    setPricingTier('retail');
    setSelectedCustomerId('');
    setManualModeOverride(false);
    setModeOverrideReason('');
  };

  const holdCurrentOrder = (pendingApprovalId?: string) => {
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
        ...(typeof l.overridePrice === 'number' ? { overridePrice: l.overridePrice } : {}),
      })),
      orderDiscount,
      orderDiscountType,
      discountReason,
      taxExempt,
      taxExemptReason,
      heldAt: new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }),
      ...(pendingApprovalId ? { pendingApprovalId } : {}),
    };
    setHeldOrders((prev) => [held, ...prev]);
    setCart([]);
    setOrderDiscount(0);
    setOrderDiscountType('amount');
    setDiscountReason('');
    setTaxExempt(false);
    setTaxExemptReason('');
    resetToRetailMode();
  };

  const resumeOrder = (held: HeldOrder) => {
    const restored: {
      product: Product;
      qty: number;
      manualDiscount: number;
      overridePrice?: number;
    }[] = [];
    for (const l of held.lines) {
      const p = products.find((item) => item.id === l.productId);
      if (p) {
        restored.push({
          product: p,
          qty: l.qty,
          manualDiscount: l.manualDiscount,
          ...(typeof l.overridePrice === 'number' ? { overridePrice: l.overridePrice } : {}),
        });
      }
    }
    setCart(restored);
    setPricingTier(held.pricingTier);
    setSelectedCustomerId(held.customerId);
    setOrderDiscount(held.orderDiscount);
    setOrderDiscountType(held.orderDiscountType || 'amount');
    setDiscountReason(held.discountReason || '');
    setTaxExempt(Boolean(held.taxExempt));
    setTaxExemptReason(held.taxExemptReason || '');
    const cust = customers.find((c) => c.id === held.customerId);
    setManualModeOverride(
      (held.pricingTier === 'wholesale' && cust?.tier !== 'wholesale') ||
        (held.pricingTier === 'retail' && cust?.tier === 'wholesale'),
    );
    setHeldOrders((prev) => prev.filter((h) => h.id !== held.id));
  };

  const executeCheckout = async (approvalRequestId?: string, paymentRefOverride?: string) => {
    if (!activeWarehouse || checkoutInFlightRef.current) return;
    checkoutInFlightRef.current = true;
    setSubmitting(true);
    setCheckoutPhase('processing');
    setRetryLabel(null);
    const effectivePaymentRef = (paymentRefOverride ?? paymentRef).trim();
    const queuedOfflineBox: {
      info: { idempotencyKey: string; invoiceNo: string; total: number; reason: 'offline' | 'transient' } | null;
    } = { info: null };
    try {
      const checkoutLines: CheckoutCartLine[] = evaluatedCart.map((l) => ({
        product: l.product,
        qty: l.qty,
        unitPrice: l.effectiveUnitPrice,
        discount: l.totalLineDiscount,
      }));
      const checkoutSignature = JSON.stringify({
        storeId: store.id,
        warehouseId: activeWarehouse.id,
        customerId: activeCustomer?.id ?? null,
        pricingTier,
        lines: checkoutLines.map((line) => ({
          productId: line.product.id,
          qty: line.qty,
          unitPrice: line.unitPrice,
          discount: line.discount,
        })),
        orderDiscount: safeDiscount,
        orderDiscountType,
        orderDiscountValue: dtCalc.discountValue,
        discountReason: dtCalc.discountReason,
        taxRate: dtCalc.effectiveTaxRate,
        taxMode: dtCalc.taxMode,
        taxExempt: dtCalc.taxExempt,
        taxExemptReason: dtCalc.taxExemptReason,
        paymentMethod,
        splitPayments: paymentMethod === 'split' ? parsedSplitParts : null,
        paymentRef: paymentMethod === 'split' ? null : effectivePaymentRef,
        cashReceived:
          paymentMethod === 'cash'
            ? parsedCash
            : paymentMethod === 'split'
              ? splitPaidTotal
              : grandTotal,
        approvalRequestId: approvalRequestId ?? null,
      });
      if (checkoutIdempotencyRef.current?.signature !== checkoutSignature) {
        checkoutIdempotencyRef.current = {
          signature: checkoutSignature,
          key: generateIdempotencyKey('pos_sale'),
        };
      }
      const checkoutIdempotencyKey = checkoutIdempotencyRef.current.key;
      const isOverride =
        manualModeOverride ||
        (pricingTier === 'wholesale' && activeCustomer?.tier !== 'wholesale') ||
        (pricingTier === 'retail' && activeCustomer?.tier === 'wholesale');
      let sale: Sale;
      if (lanMode === 'secondary' && secondaryConfig) {
        const clientSaleId = makeClientSaleId();
        const invoiceNo = generateDocCode('INV');
        const nowMs = Date.now();
        const lanPaid =
          paymentMethod === 'cash'
            ? parsedCash
            : paymentMethod === 'split'
              ? splitPaidTotal
              : grandTotal;
        const lanChange =
          paymentMethod === 'cash' || paymentMethod === 'split'
            ? Math.max(0, lanPaid - grandTotal)
            : 0;
        const subtotalLan = checkoutLines.reduce(
          (acc, l) => acc + Math.max(0, l.unitPrice * Math.max(1, Math.floor(l.qty)) - Math.max(0, l.discount)),
          0,
        );
        const queuedRecord: LanQueuedSale = {
          clientSaleId,
          terminalId: secondaryConfig.terminalId,
          terminalName: secondaryConfig.terminalName,
          storeId: store.id,
          receivedAtMs: nowMs,
          sale: {
            invoiceNo,
            warehouseId: activeWarehouse.id,
            customerId: activeCustomer?.id,
            pricingTier,
            items: checkoutLines.map((l) => ({
              productId: l.product.id,
              sku: l.product.sku,
              name: l.product.name,
              qty: Math.max(1, Math.floor(l.qty)),
              unitPrice: l.unitPrice,
              discount: Math.max(0, l.discount),
            })),
            orderDiscount: safeDiscount,
            taxRate: store.taxRate,
            paymentMethod,
            splitPayments: paymentMethod === 'split' ? parsedSplitParts : undefined,
            paymentRef: paymentMethod === 'split' ? undefined : effectivePaymentRef || undefined,
            cashReceived: lanPaid,
            note: modeOverrideReason || undefined,
            total: grandTotal,
            createdAtMs: nowMs,
          },
        };
        const delivery = await sendSaleToLanHost(secondaryConfig, queuedRecord);
        onSecondaryQueueChanged?.();
        sale = {
          id: clientSaleId,
          ownerId: store.id,
          invoiceNo,
          warehouseId: activeWarehouse.id,
          customerId: activeCustomer?.id,
          customerName: activeCustomer?.name,
          pricingTier,
          saleType: pricingTier,
          manualModeOverride: isOverride || undefined,
          items: checkoutLines.map((l) => {
            const q = Math.max(1, Math.floor(l.qty));
            const lineTotal = Math.max(0, l.unitPrice * q - Math.max(0, l.discount));
            return {
              productId: l.product.id,
              sku: l.product.sku,
              name: l.product.name,
              qty: q,
              unitPrice: l.unitPrice,
              discount: Math.max(0, l.discount),
              lineTotal,
              unitCogs: l.product.lastCost || 0,
              lineCogs: (l.product.lastCost || 0) * q,
            };
          }),
          subtotal: subtotalLan,
          lineDiscountTotal: dtCalc.lineDiscountTotal,
          discountAmount: safeDiscount,
          discountType: dtCalc.discountType,
          discountValue: dtCalc.discountValue,
          ...(dtCalc.discountReason ? { discountReason: dtCalc.discountReason } : {}),
          taxRate: dtCalc.effectiveTaxRate,
          taxMode: dtCalc.taxMode,
          taxLabel: dtCalc.taxLabel,
          taxableAmount: dtCalc.taxableAmount,
          taxExempt: dtCalc.taxExempt,
          ...(dtCalc.taxExempt && dtCalc.taxExemptReason ? { taxExemptReason: dtCalc.taxExemptReason } : {}),
          taxAmount: dtCalc.taxAmount,
          total: grandTotal,
          totalCogs: checkoutLines.reduce(
            (acc, l) => acc + (l.product.lastCost || 0) * Math.max(1, Math.floor(l.qty)),
            0,
          ),
          grossProfit: 0,
          refundedAmount: 0,
          paymentMethod,
          splitPayments: paymentMethod === 'split' ? parsedSplitParts : undefined,
          paymentRef: paymentMethod === 'split' ? undefined : effectivePaymentRef || undefined,
          cashReceived: lanPaid,
          changeGiven: lanChange,
          status: 'completed',
          note:
            delivery.status === 'buffered'
              ? `[Buffered offline for ${secondaryConfig.terminalName}]`
              : `[LAN Host synced · ${secondaryConfig.terminalName}]`,
          ...(maker?.name ? { cashierName: maker.name.slice(0, 120) } : {}),
          ...(maker?.email ? { cashierEmail: maker.email.toLowerCase().slice(0, 120) } : {}),
          saleDate: todayIsoDate(),
          createdAt: { seconds: Math.floor(nowMs / 1000), nanoseconds: 0 },
        };
      } else {
        sale = await completeSale({
          idempotencyKey: checkoutIdempotencyKey,
          storeId: store.id,
          warehouse: activeWarehouse,
          customer: activeCustomer,
          cashierName: maker?.name,
          cashierEmail: maker?.email,
          pricingTier,
          cart: checkoutLines,
          fifoLots,
          stockMethod,
          orderDiscount: safeDiscount,
          orderDiscountType,
          orderDiscountValue: orderDiscount,
          discountReason: discountReason.trim() || undefined,
          taxRate: store.taxRate,
          taxMode: store.taxMode,
          taxLabel: store.taxLabel,
          taxExempt,
          taxExemptReason: taxExempt ? taxExemptReason.trim() : undefined,
          paymentMethod,
          splitPayments: paymentMethod === 'split' ? parsedSplitParts : undefined,
          paymentRef: paymentMethod === 'split' ? undefined : effectivePaymentRef || undefined,
          cashReceived:
            paymentMethod === 'cash'
              ? parsedCash
              : paymentMethod === 'split'
                ? splitPaidTotal
                : grandTotal,
          approvalRequestId,
          manualModeOverride: isOverride || undefined,
          modeOverrideReason: modeOverrideReason || undefined,
          onRetry: ({ attempt, maxAttempts }) => {
            setCheckoutPhase('retrying');
            setRetryLabel(
              lang === 'my'
                ? `ပြန်ကြိုးစားနေသည် (${attempt + 1}/${maxAttempts})...`
                : `Retrying (${attempt + 1}/${maxAttempts})...`,
            );
          },
          onQueued: (info) => {
            queuedOfflineBox.info = info;
            setCheckoutPhase('queued');
          },
        });
      }
      const cfdItems: CustomerDisplayItem[] = evaluatedCart.map((l) => ({
        productId: l.product.id,
        name: l.product.name,
        qty: l.qty,
        unitPrice: l.effectiveUnitPrice,
        discount: l.totalLineDiscount,
        lineTotal: l.netLineTotal,
      }));
      const paidAmount =
        paymentMethod === 'cash'
          ? parsedCash
          : paymentMethod === 'split'
            ? splitPaidTotal
            : sale.total;
      const changeAmount =
        paymentMethod === 'cash' || paymentMethod === 'split'
          ? Math.max(0, paidAmount - sale.total)
          : 0;
      const completedQr = isQrPaymentMethod(paymentMethod)
        ? buildPaymentQrPayload(
            paymentMethod,
            sale.total,
            sale.invoiceNo,
            store.name,
            store.paymentAccounts?.[paymentMethod]?.accountName,
            store.paymentAccounts?.[paymentMethod]?.accountNo,
          )
        : undefined;
      completedHoldUntilRef.current = Date.now() + 9000;
      if (idleResetTimerRef.current) clearTimeout(idleResetTimerRef.current);
      publishCustomerDisplay(
        {
          ownerId: store.id,
          terminalId,
          state: 'completed',
          storeName: store.name,
          storeNameMm: store.nameMm,
          currency: store.currency,
          pricingTier,
          items: cfdItems,
          subtotal: sale.subtotal,
          discountAmount: sale.discountAmount,
          taxRate: store.taxRate,
          taxAmount: sale.taxAmount,
          grandTotal: sale.total,
          paymentMethod,
          cashReceived: sale.cashReceived ?? paidAmount,
          changeDue: sale.changeGiven ?? changeAmount,
          invoiceNo: sale.invoiceNo,
          qrPayload: completedQr,
          footerText: store.receiptFooter,
          updatedAtMs: Date.now(),
        },
        { syncCloud: isSyncAuthorized && !readOnly, immediate: true },
      );
      idleResetTimerRef.current = setTimeout(() => {
        if (Date.now() >= completedHoldUntilRef.current) {
          publishCustomerDisplay(
            {
              ownerId: store.id,
              terminalId,
              state: 'idle',
              storeName: store.name,
              storeNameMm: store.nameMm,
              currency: store.currency,
              pricingTier: 'retail',
              items: [],
              subtotal: 0,
              discountAmount: 0,
              taxRate: store.taxRate,
              taxAmount: 0,
              grandTotal: 0,
              cashReceived: 0,
              changeDue: 0,
              footerText: store.receiptFooter,
              updatedAtMs: Date.now(),
            },
            { syncCloud: isSyncAuthorized && !readOnly, immediate: true },
          );
        }
      }, 9100);
      checkoutIdempotencyRef.current = null;
      setCart([]);
      setOrderDiscount(0);
      setOrderDiscountType('amount');
      setDiscountReason('');
      setTaxExempt(false);
      setTaxExemptReason('');
      setCashReceivedInput('');
      setPaymentRef('');
      setGatewayOpen(false);
      setGatewayIdempotencyKey('');
      setGatewayInvoiceRef('');
      gatewayAttemptSigRef.current = null;
      setPendingGatewayApprovalId(undefined);
      setShowQrPreview(false);
      setSplitQrRowId(null);
      setSplitRows([
        { id: `sp_${Date.now()}_1`, method: 'cash', amount: '', ref: '' },
        { id: `sp_${Date.now()}_2`, method: 'kbzpay', amount: '', ref: '' },
      ]);
      setPaymentMethod('cash');
      // ALWAYS reset to Retail mode after every completed checkout
      resetToRetailMode();
      if (checkoutPhaseTimerRef.current) clearTimeout(checkoutPhaseTimerRef.current);
      const queuedOfflineInfo = queuedOfflineBox.info;
      if (queuedOfflineInfo) {
        const shortKey = queuedOfflineInfo.idempotencyKey.slice(-8);
        setCheckoutPhase('queued');
        setNotice(
          lang === 'my'
            ? `Offline စာရင်းထဲသို့ သိမ်းပြီးပါပြီ (Ref: ${shortKey}) — အင်တာနက်ပြန်ရချိန် အလိုအလျောက် Sync လုပ်ပါမည်။`
            : `Sale queued offline (Ref: ${shortKey}) — will auto-sync when online. POS reset to RETAIL mode.`,
        );
      } else {
        setCheckoutPhase('synced');
        setNotice('Sale completed. POS automatically reset to RETAIL mode.');
      }
      checkoutPhaseTimerRef.current = setTimeout(() => {
        setCheckoutPhase('idle');
      }, 2800);
      onSaleCompleted(sale);
    } catch (err) {
      setCheckoutPhase('error');
      const rawMsg = err instanceof Error ? err.message : 'Checkout failed.';
      let friendly = rawMsg;
      if (rawMsg.startsWith('{') && rawMsg.includes('"operationType"')) {
        try {
          const parsed = JSON.parse(rawMsg) as { error?: string; operationType?: string; path?: string };
          const headline = parsed.error || 'Checkout permission error.';
          const parts = [headline];
          if (parsed.path) {
            const [targetPath, diagPart] = parsed.path.split(' | diag: ');
            if (diagPart) {
              parts.push(`diag: ${diagPart}`);
            }
            parts.push(`${parsed.operationType || 'write'} → ${targetPath}`);
          }
          friendly = parts.join('\n');
        } catch {
          friendly = rawMsg;
        }
      }
      setError(friendly);
    } finally {
      checkoutInFlightRef.current = false;
      setSubmitting(false);
      setRetryLabel(null);
    }
  };

  const handleCheckout = async () => {
    if (readOnly) {
      setError('Read-Only Mode: App Owner cannot process sales in the user app.');
      return;
    }
    // 400ms double-tap / F8 key-repeat throttle + synchronous lock across async confirmation modals
    if (checkoutInFlightRef.current || checkoutActionLockedRef.current) return;
    if (!doubleTapGuardRef.current.tryAcquire()) return;
    checkoutActionLockedRef.current = true;
    try {
    setError(null);
    setNotice(null);
    if (evaluatedCart.length === 0) return;
    if (!dtValidation.valid) {
      setError(dtValidation.errors[0]);
      return;
    }
    if (!activeWarehouse) {
      setError(getMissingWarehouseMessage());
      return;
    }
    if (paymentMethod === 'credit' && !activeCustomer) {
      setError('Please select a customer for credit sales.');
      return;
    }
    if (paymentMethod === 'cash' && parsedCash < grandTotal) {
      setError('Cash received is less than the grand total.');
      return;
    }
    if (paymentMethod === 'split') {
      if (parsedSplitParts.length < 2) {
        setError('Split payment requires at least 2 payment methods with amounts greater than 0.');
        return;
      }
      if (splitPaidTotal < grandTotal) {
        setError(
          `Split payment is short by ${formatMoney(grandTotal - splitPaidTotal, store.currency)}.`,
        );
        return;
      }
      if (splitNonCashTotal > grandTotal) {
        setError('Non-cash split amounts cannot exceed the grand total.');
        return;
      }
      if (splitCreditTotal > 0 && !activeCustomer) {
        setError('Please select a customer when including Credit in a split payment.');
        return;
      }
    }

    const totalManualLineDiscount = evaluatedCart.reduce(
      (acc, l) => acc + Math.max(0, l.manualDiscount),
      0,
    );
    const totalManualDiscount = safeDiscount + totalManualLineDiscount;
    const grossBeforeManual = evaluatedCart.reduce(
      (acc, l) => acc + l.effectiveUnitPrice * l.qty,
      0,
    );
    const priceOverrideLines: PriceOverrideLineEval[] = evaluatedCart
      .filter((l) => l.isBelowCost || l.isWholesaleOverride || l.hasManualOverride)
      .map((l) => ({
        productId: l.product.id,
        sku: l.product.sku,
        name: l.product.name,
        qty: l.qty,
        standardPrice: l.evalPrice.baseUnitPrice,
        requestedPrice: l.effectiveUnitPrice,
        unitCost: l.product.lastCost,
        isBelowCost: l.isBelowCost,
        isWholesaleOverride: l.isWholesaleOverride,
        isManualOverride: l.hasManualOverride,
      }));

    const policy = resolveApprovalPolicy(store.approvalPolicy, activeWarehouse.id);
    const evalRes = evaluateCartApproval(policy, {
      grossBeforeDiscount: grossBeforeManual,
      totalDiscountAmount: totalManualDiscount,
      pricingTier,
      customerTier: activeCustomer?.tier,
      priceOverrides: priceOverrideLines,
      makerMaxDiscountPct: maxDiscountPct,
    });

    // Check if there is an already-APPROVED request matching this exact cart snapshot
    const matchedApproved = evalRes.requiresApproval
      ? approvalRequests.find((r) => {
          if (r.status !== 'APPROVED') return false;
          if (r.actionType !== 'DISCOUNT' && r.actionType !== 'PRICE_OVERRIDE') return false;
          const p = parseApprovalPayload(r.payloadJson);
          return p && (p.kind === 'DISCOUNT' || p.kind === 'PRICE_OVERRIDE') && p.cartSignature === cartSignature;
        })
      : undefined;

    if (evalRes.requiresApproval && !matchedApproved && maker) {
      const cartId = `cart_${Date.now()}`;
      const effectiveDiscountPct =
        grossBeforeManual > 0
          ? Math.round((totalManualDiscount / grossBeforeManual) * 10000) / 100
          : 0;
      let payloadJson: string;
      let summary: string;

      if (evalRes.actionType === 'PRICE_OVERRIDE') {
        const origSub = evaluatedCart.reduce(
          (acc, l) => acc + l.evalPrice.baseUnitPrice * l.qty,
          0,
        );
        const origTotal = Math.round(
          origSub * (1 + Math.max(0, store.taxRate) / 100),
        );
        const snap: PriceOverridePayloadSnapshot = {
          kind: 'PRICE_OVERRIDE',
          cartId,
          customerName: activeCustomer?.name || 'Walk-in',
          pricingTier,
          original: {
            subtotal: origSub,
            total: origTotal,
            overrides: priceOverrideLines.map((o) => ({
              productId: o.productId,
              sku: o.sku,
              name: o.name,
              qty: o.qty,
              standardPrice: o.standardPrice,
              unitCost: o.unitCost,
            })),
          },
          requested: {
            subtotal,
            total: grandTotal,
            discountAmount: totalManualDiscount,
            overrides: priceOverrideLines.map((o) => ({
              productId: o.productId,
              sku: o.sku,
              name: o.name,
              qty: o.qty,
              requestedPrice: o.requestedPrice,
              isBelowCost: o.isBelowCost,
              isWholesaleOverride: o.isWholesaleOverride,
            })),
          },
          cartSignature,
        };
        payloadJson = JSON.stringify(snap);
        summary = `Price override on ${priceOverrideLines.length} item(s) · ${formatMoney(grandTotal, store.currency)}`;
      } else {
        const origTotal = Math.round(
          grossBeforeManual * (1 + Math.max(0, store.taxRate) / 100),
        );
        const snap: DiscountPayloadSnapshot = {
          kind: 'DISCOUNT',
          cartId,
          customerName: activeCustomer?.name || 'Walk-in',
          pricingTier,
          grossSubtotal: grossBeforeManual,
          original: {
            discountAmount: 0,
            discountPct: 0,
            total: origTotal,
          },
          requested: {
            discountAmount: totalManualDiscount,
            discountPct: effectiveDiscountPct,
            total: grandTotal,
          },
          lines: evaluatedCart.map((l) => ({
            productId: l.product.id,
            sku: l.product.sku,
            name: l.product.name,
            qty: l.qty,
            unitPrice: l.effectiveUnitPrice,
            discount: l.totalLineDiscount,
          })),
          cartSignature,
        };
        payloadJson = JSON.stringify(snap);
        summary = `${effectiveDiscountPct.toFixed(1)}% discount (${formatMoney(totalManualDiscount, store.currency)}) · ${activeCustomer?.name || 'Walk-in'}`;
      }

      setCartApprovalModal({
        actionType: evalRes.actionType,
        payloadJson,
        reasons: evalRes.reasons,
        severity: evalRes.severity,
        summary,
        cartId,
      });
      return;
    }

    const hasManualDiscount = safeDiscount > 0 || totalManualLineDiscount > 0;
    const creditAmount =
      paymentMethod === 'credit'
        ? grandTotal
        : paymentMethod === 'split'
          ? splitCreditTotal
          : 0;
    const isCreditSale = creditAmount > 0;
    if (!matchedApproved && (hasManualDiscount || isCreditSale)) {
      const reasons: string[] = [];
      if (hasManualDiscount) {
        reasons.push(
          `manual discount=${formatMoney(totalManualDiscount, store.currency)}`,
        );
      }
      if (isCreditSale) {
        reasons.push(`credit receivable=${formatMoney(creditAmount, store.currency)}`);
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

    await executeCheckout(matchedApproved?.id);
    } finally {
      checkoutActionLockedRef.current = false;
    }
  };

  // Register POS actions into the single central hotkey handler (no duplicate window keydown listener)
  useEffect(() => {
    if (!hotkeyHandlersRef) return;
    hotkeyHandlersRef.current = {
      'pos.search': () => {
        searchRef.current?.focus();
        searchRef.current?.select();
      },
      'pos.qtyFocus': () => {
        if (cart.length === 0) {
          searchRef.current?.focus();
          return;
        }
        const lastItem = cart[cart.length - 1];
        const el = qtyInputRefs.current[lastItem.product.id];
        if (el) {
          el.focus();
          el.select();
        }
      },
      'pos.paymentFocus': () => {
        paymentSelectRef.current?.focus();
      },
      'pos.cashFocus': () => {
        if (paymentMethod !== 'cash') {
          setPaymentMethod('cash');
          setShowQrPreview(false);
        }
        setTimeout(() => {
          cashReceivedRef.current?.focus();
          cashReceivedRef.current?.select();
        }, 0);
      },
      'pos.checkout': () => {
        if (cart.length > 0 && !submitting && !readOnly) {
          void handleCheckout();
        }
      },
      'pos.newSale': () => {
        setCart([]);
        setOrderDiscount(0);
        setCashReceivedInput('');
        setPaymentRef('');
        resetToRetailMode();
        setTimeout(() => searchRef.current?.focus(), 0);
      },
      'pos.holdOrder': () => {
        if (cart.length > 0) holdCurrentOrder();
      },
      'pos.resumeOrder': () => {
        if (heldOrders.length > 0) resumeOrder(heldOrders[0]);
      },
      'pos.void': () => {
        if (cart.length > 0) {
          void confirmAction({
            severity: 'warning',
            title: lang === 'my' ? 'လက်ရှိအော်ဒါကို ပယ်ဖျက်မည်လား?' : 'Void Current Order?',
            description:
              lang === 'my'
                ? 'လက်ရှိ Cart ထဲရှိ ပစ္စည်းအားလုံးကို ရှင်းလင်းပယ်ဖျက်ပါမည်။'
                : 'This clears all items in the active cart. To void a completed invoice, clear cart first and press F9 again.',
            target: `Active Cart (${cart.length} items)`,
            action: 'pos_void_cart',
            entity: 'cart',
            storeId: store.id,
            confirmLabel: lang === 'my' ? 'ပယ်ဖျက်မည်' : 'Void Order',
            minCommentLength: 0,
          }).then((res) => {
            if (res.confirmed) {
              setCart([]);
              setOrderDiscount(0);
              setCashReceivedInput('');
              setPaymentRef('');
              resetToRetailMode();
            }
          });
        } else if (onNavigateSales) {
          onNavigateSales();
        }
      },
      'general.escape': () => {
        if (cameraOpen) setCameraOpen(false);
        else if (phoneScannerOpen) setPhoneScannerOpen(false);
        else if (cfdPairOpen) setCfdPairOpen(false);
        else if (modeSwitchModal) setModeSwitchModal(null);
      },
    };
  });

  useEffect(() => {
    return () => {
      if (hotkeyHandlersRef) hotkeyHandlersRef.current = {};
    };
  }, [hotkeyHandlersRef]);

  const qrAccount = store.paymentAccounts?.[paymentMethod];
  const liveQrPayload = buildPaymentQrPayload(
    paymentMethod,
    grandTotal,
    'PREVIEW',
    store.name,
    qrAccount?.accountName,
    qrAccount?.accountNo,
  );

  useEffect(() => {
    return () => {
      if (idleResetTimerRef.current) clearTimeout(idleResetTimerRef.current);
    };
  }, []);

  // Broadcast live cart changes to paired Customer-Facing Display (CFD)
  useEffect(() => {
    const syncCloud = isSyncAuthorized && !readOnly;
    if (evaluatedCart.length === 0) {
      if (Date.now() < completedHoldUntilRef.current) return;
      publishCustomerDisplay(
        {
          ownerId: store.id,
          terminalId,
          state: 'idle',
          storeName: store.name,
          storeNameMm: store.nameMm,
          currency: store.currency,
          pricingTier,
          items: [],
          subtotal: 0,
          discountAmount: 0,
          taxRate: store.taxRate,
          taxAmount: 0,
          grandTotal: 0,
          cashReceived: 0,
          changeDue: 0,
          footerText: store.receiptFooter,
          updatedAtMs: Date.now(),
        },
        { syncCloud },
      );
      return;
    }

    // New customer started scanning before Thank You timer ended
    completedHoldUntilRef.current = 0;
    if (idleResetTimerRef.current) {
      clearTimeout(idleResetTimerRef.current);
      idleResetTimerRef.current = null;
    }

    const items: CustomerDisplayItem[] = evaluatedCart.map((l) => ({
      productId: l.product.id,
      name: l.product.name,
      qty: l.qty,
      unitPrice: l.effectiveUnitPrice,
      discount: l.totalLineDiscount,
      lineTotal: l.netLineTotal,
    }));

    publishCustomerDisplay(
      {
        ownerId: store.id,
        terminalId,
        state: 'active',
        storeName: store.name,
        storeNameMm: store.nameMm,
        currency: store.currency,
        pricingTier,
        items,
        subtotal,
        discountAmount: safeDiscount,
        taxRate: dtCalc.effectiveTaxRate,
        taxAmount,
        grandTotal,
        paymentMethod,
        cashReceived: paymentMethod === 'cash' ? parsedCash : grandTotal,
        changeDue,
        qrPayload: isQrPaymentMethod(paymentMethod) ? liveQrPayload : undefined,
        footerText: store.receiptFooter,
        updatedAtMs: Date.now(),
      },
      { syncCloud },
    );
  }, [
    store.id,
    store.name,
    store.nameMm,
    store.currency,
    store.taxRate,
    store.receiptFooter,
    terminalId,
    pricingTier,
    evaluatedCart,
    subtotal,
    safeDiscount,
    taxAmount,
    grandTotal,
    paymentMethod,
    parsedCash,
    changeDue,
    liveQrPayload,
    isSyncAuthorized,
    readOnly,
  ]);

  return (
    <div className="space-y-4">
      {/* Unmistakable Active Mode Banner */}
      <div
        className={`rounded-xl px-4 py-2.5 border flex flex-wrap items-center justify-between gap-3 transition-colors ${
          pricingTier === 'wholesale'
            ? 'bg-amber-500 border-amber-600 text-slate-950 shadow-sm'
            : 'bg-teal-800 border-teal-900 text-white'
        }`}
      >
        <div className="flex items-center gap-2.5">
          {pricingTier === 'wholesale' ? (
            <ShieldAlert className="w-5 h-5 shrink-0" />
          ) : (
            <Store className="w-4 h-4 shrink-0" />
          )}
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs sm:text-sm font-bold tracking-wider uppercase">
              {pricingTier === 'wholesale' ? 'WHOLESALE MODE ACTIVE' : 'RETAIL MODE'}
            </span>
            {manualModeOverride && (
              <span className="px-1.5 py-0.5 text-[10px] font-mono font-bold uppercase bg-black/20 rounded">
                Manual Override
              </span>
            )}
            <span className="text-[11px] opacity-90">
              {pricingTier === 'wholesale'
                ? `Applying wholesale rates (MOQ ${activePolicy.wholesaleMoqMinQty}+ units · auto-resets to Retail after checkout)`
                : 'Default standard retail pricing · resets automatically after every sale'}
            </span>
          </div>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => setCfdPairOpen(true)}
            title="Pair Customer-Facing Display"
            className={`inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium rounded-lg border whitespace-nowrap cursor-pointer transition-colors ${
              pricingTier === 'wholesale'
                ? 'bg-amber-400/60 border-amber-700/30 text-slate-950 hover:bg-amber-400'
                : 'bg-white/10 border-white/20 text-white hover:bg-white/20'
            }`}
          >
            <Monitor className="w-3.5 h-3.5" />
            <span>Display #{terminalId}</span>
          </button>
          {pricingTier === 'wholesale' && (
            <button
              type="button"
              onClick={() => requestModeChange('retail')}
              className="px-3 py-1 text-xs font-semibold bg-slate-950 text-white hover:bg-slate-800 rounded-lg whitespace-nowrap cursor-pointer"
            >
              Switch Back to Retail
            </button>
          )}
        </div>
      </div>

      <div className="grid grid-cols-1 xl:grid-cols-12 gap-5 items-start">
      {/* Left Catalog Pane */}
      <div className="xl:col-span-8 space-y-4">
        {heldOrders.length > 0 && (
          <div className="bg-amber-50 border border-amber-200 rounded-xl p-3 flex items-center gap-2 overflow-x-auto">
            <span className="text-[11px] font-semibold text-amber-900 whitespace-nowrap shrink-0">
              Held ({heldOrders.length}):
            </span>
            {heldOrders.map((h) => {
              const linkedReq = h.pendingApprovalId
                ? approvalRequests.find((r) => r.id === h.pendingApprovalId)
                : undefined;
              const isApproved = linkedReq?.status === 'APPROVED';
              const isPending = linkedReq?.status === 'PENDING' || linkedReq?.status === 'MODIFIED';
              return (
                <button
                  key={h.id}
                  onClick={() => resumeOrder(h)}
                  title={
                    h.id === heldOrders[0]?.id
                      ? withShortcutTooltip('Resume held order', 'pos.resumeOrder')
                      : 'Resume held order'
                  }
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium bg-white border rounded-md whitespace-nowrap shrink-0 cursor-pointer ${
                    isApproved
                      ? 'border-emerald-400 text-emerald-800 hover:bg-emerald-50'
                      : isPending
                        ? 'border-amber-400 text-amber-900 hover:bg-amber-100'
                        : 'border-amber-300 text-amber-900 hover:bg-amber-100'
                  }`}
                >
                  {isPending ? <Clock className="w-3.5 h-3.5" /> : <PlayCircle className="w-3.5 h-3.5" />}
                  <span>
                    {h.label} · {h.heldAt}
                    {isApproved ? ' (Approved!)' : isPending ? ' (Pending)' : ''}
                  </span>
                </button>
              );
            })}
          </div>
        )}

        <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-3">
          <div className="flex flex-col sm:flex-row gap-3">
            <div className="flex items-center gap-2 flex-1">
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
                  placeholder="Search name, SKU, or barcode (F3 or /)..."
                  title={withShortcutTooltip('Product search', 'pos.search')}
                  className="w-full pl-9 pr-3 py-2 text-sm bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-teal-700/20 focus:border-teal-700"
                />
              </div>
              <button
                type="button"
                onClick={() => setCameraOpen(true)}
                title={lang === 'my' ? 'Camera ဖြင့် Barcode ဖတ်မည်' : 'Scan barcode with camera'}
                className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-teal-800 bg-teal-50 border border-teal-200 hover:bg-teal-100 rounded-lg whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Camera className="w-4 h-4" />
                <span className="hidden sm:inline">{lang === 'my' ? 'Camera' : 'Scan'}</span>
              </button>
              <button
                type="button"
                onClick={() => setPhoneScannerOpen(true)}
                title={
                  lang === 'my'
                    ? 'ဖုန်း Camera ကို ကြိုးမဲ့ Scanner အဖြစ်ချိတ်မည်'
                    : 'Pair phone camera as wireless barcode scanner'
                }
                className={`inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg border whitespace-nowrap shrink-0 cursor-pointer ${
                  phoneScannerSession || lanHostStatus?.running
                    ? 'text-emerald-800 bg-emerald-50 border-emerald-300 hover:bg-emerald-100'
                    : 'text-slate-700 bg-white border-slate-200 hover:bg-slate-50'
                }`}
              >
                <Smartphone className="w-4 h-4" />
                <span className="hidden md:inline">
                  {lang === 'my' ? 'Phone' : 'Phone'}
                </span>
                {(phoneScannerSession || lanHostStatus?.running) && (
                  <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse" />
                )}
              </button>
            </div>

            <div
              className={`flex items-center gap-1 p-1 rounded-lg shrink-0 border ${
                pricingTier === 'wholesale'
                  ? 'bg-amber-100 border-amber-300'
                  : 'bg-slate-100 border-slate-200'
              }`}
            >
              <button
                type="button"
                onClick={() => requestModeChange('retail')}
                className={`px-3 py-1.5 text-xs font-semibold rounded-md transition-colors whitespace-nowrap cursor-pointer ${
                  pricingTier === 'retail'
                    ? 'bg-teal-700 text-white shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {t(lang, 'pos.retail')}
              </button>
              <button
                type="button"
                onClick={() => requestModeChange('wholesale')}
                className={`px-3 py-1.5 text-xs font-semibold rounded-md transition-colors whitespace-nowrap cursor-pointer ${
                  pricingTier === 'wholesale'
                    ? 'bg-amber-500 text-slate-950 shadow-xs'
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
      <div
        className={`xl:col-span-4 bg-white border-2 rounded-xl flex flex-col xl:sticky xl:top-20 max-h-[calc(100vh-6rem)] ${
          pricingTier === 'wholesale' ? 'border-amber-400' : 'border-slate-200'
        }`}
      >
        <div
          className={`px-4 py-3 border-b flex items-center justify-between gap-2 rounded-t-[10px] ${
            pricingTier === 'wholesale'
              ? 'bg-amber-50 border-amber-300'
              : 'bg-white border-slate-200'
          }`}
        >
          <div className="flex items-center gap-2">
            <ShoppingCart
              className={`w-4 h-4 ${
                pricingTier === 'wholesale' ? 'text-amber-700' : 'text-teal-700'
              }`}
            />
            <h3 className="text-sm font-semibold text-slate-900">{t(lang, 'pos.cart')}</h3>
            <span
              className={`px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wider rounded ${
                pricingTier === 'wholesale'
                  ? 'bg-amber-500 text-slate-950'
                  : 'bg-teal-100 text-teal-900'
              }`}
            >
              {pricingTier}
            </span>
            <span className="text-xs text-slate-500 tabular-nums">({cart.length})</span>
          </div>
          {cart.length > 0 && (
            <div className="flex items-center gap-2">
              <button
                onClick={() => holdCurrentOrder()}
                title={withShortcutTooltip('Hold order for later', 'pos.holdOrder')}
                className="inline-flex items-center gap-1 text-xs text-amber-700 hover:text-amber-800 cursor-pointer"
              >
                <PauseCircle className="w-3.5 h-3.5" />
                <span>Hold</span>
              </button>
              <button
                onClick={() => {
                  setCart([]);
                  setOrderDiscount(0);
                  setCashReceivedInput('');
                  setPaymentRef('');
                  resetToRetailMode();
                }}
                title={withShortcutTooltip('New sale / Clear cart', 'pos.newSale')}
                className="text-xs text-slate-500 hover:text-red-700 transition-colors cursor-pointer"
              >
                {t(lang, 'pos.clearCart')}
              </button>
            </div>
          )}
        </div>

        {(wholesaleRuleWarnings.walkIn || wholesaleRuleWarnings.belowMoqItems.length > 0) && (
          <div className="px-4 py-2 bg-amber-100 border-b border-amber-300 text-[11px] text-amber-950 space-y-0.5">
            {wholesaleRuleWarnings.walkIn && (
              <div className="font-semibold">
                ⚠ Walk-in / non-wholesale customer in WHOLESALE mode
                {activePolicy.wholesaleOverrideRequiresApproval ? ' — approval required on checkout.' : '.'}
              </div>
            )}
            {wholesaleRuleWarnings.belowMoqItems.length > 0 && (
              <div>
                Below MOQ ({activePolicy.wholesaleMoqMinQty}+):{' '}
                {wholesaleRuleWarnings.belowMoqItems.join(', ')}
              </div>
            )}
          </div>
        )}

        <div className="px-4 py-3 border-b border-slate-100 grid grid-cols-2 gap-2">
          <div>
            <label className="block text-[11px] text-slate-500 mb-1">Customer</label>
            <select
              value={selectedCustomerId}
              onChange={(e) => {
                const cid = e.target.value;
                const c = customers.find((item) => item.id === cid);
                if (c?.tier === 'wholesale' && pricingTier !== 'wholesale') {
                  requestModeChange('wholesale', cid);
                } else {
                  setSelectedCustomerId(cid);
                }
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
              value={activeWarehouse?.id ?? ''}
              onChange={(e) => setSelectedWarehouseId(e.target.value)}
              className="w-full px-2.5 py-1.5 text-xs bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:border-teal-700"
            >
              {warehouses.length === 0 && (
                <option value="">
                  {!isSyncAuthorized
                    ? 'Sync locked'
                    : !warehousesLoaded
                      ? 'Loading...'
                      : 'No warehouse'}
                </option>
              )}
              {warehouses.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.name}
                </option>
              ))}
            </select>
            {warehouses.length === 0 && (
              <div className="mt-1 flex items-center justify-between gap-2 text-[10px]">
                <span className={!isSyncAuthorized ? 'text-amber-700' : 'text-slate-500'}>
                  {!isSyncAuthorized
                    ? lang === 'my'
                      ? 'Sync ပိတ်ထားသည်'
                      : 'Sync locked'
                    : !warehousesLoaded
                      ? lang === 'my'
                        ? 'ခေါ်ယူနေ...'
                        : 'Loading...'
                      : lang === 'my'
                        ? 'Settings တွင် ထည့်ပါ'
                        : 'Add in Settings'}
                </span>
                {!isSyncAuthorized && onCheckSyncAuthorization ? (
                  <button
                    type="button"
                    onClick={() => void onCheckSyncAuthorization()}
                    className="font-medium text-teal-700 hover:underline cursor-pointer"
                  >
                    {lang === 'my' ? 'ပြန်စစ်' : 'Check Approval'}
                  </button>
                ) : warehousesLoaded && onOpenSettings ? (
                  <button
                    type="button"
                    onClick={onOpenSettings}
                    className="font-medium text-teal-700 hover:underline cursor-pointer"
                  >
                    {lang === 'my' ? 'Settings ဖွင့်' : 'Open Settings'}
                  </button>
                ) : null}
              </div>
            )}
          </div>
        </div>

        <div className="flex-1 overflow-y-auto px-4 py-2 divide-y divide-slate-100 min-h-[140px]">
          {evaluatedCart.length === 0 ? (
            <div className="py-12 text-center text-xs text-slate-400 space-y-2">
              <div>{t(lang, 'pos.emptyCart')}</div>
              <div className="text-[11px] flex flex-wrap items-center justify-center gap-1.5">
                <span>F3 search</span>·<span>F4 qty</span>·<span>F7 pay</span>·<span>F8 checkout</span>
              </div>
              {onOpenShortcutsHelp && (
                <button
                  type="button"
                  onClick={onOpenShortcutsHelp}
                  title={withShortcutTooltip('View all keyboard shortcuts', 'general.help')}
                  className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium text-teal-700 bg-teal-50 border border-teal-200 hover:bg-teal-100 rounded-md cursor-pointer"
                >
                  <Keyboard className="w-3 h-3" />
                  <span>All Shortcuts (?)</span>
                </button>
              )}
            </div>
          ) : (
            evaluatedCart.map((line) => (
              <div key={line.product.id} className="py-3 space-y-1.5">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="text-xs font-medium text-slate-900 truncate">
                      {line.product.name}
                    </div>
                    <div className="text-[11px] font-mono tabular-nums text-slate-500 flex flex-wrap items-center gap-1">
                      {line.hasManualOverride ? (
                        <>
                          <span className="line-through text-slate-400">
                            {formatMoney(line.evalPrice.baseUnitPrice, store.currency)}
                          </span>
                          <span className="font-semibold text-purple-700">
                            {formatMoney(line.effectiveUnitPrice, store.currency)}
                          </span>
                        </>
                      ) : (
                        <span>{formatMoney(line.effectiveUnitPrice, store.currency)} each</span>
                      )}
                      {line.isBelowCost && (
                        <span className="px-1 py-0.5 text-[9px] font-sans font-semibold bg-red-100 text-red-700 rounded">
                          Below Cost
                        </span>
                      )}
                      {line.isWholesaleOverride && (
                        <span className="px-1 py-0.5 text-[9px] font-sans font-semibold bg-amber-100 text-amber-800 rounded">
                          WS Override
                        </span>
                      )}
                      {!line.hasManualOverride && line.evalPrice.appliedRule && (
                        <span className="font-sans text-emerald-700">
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
                      aria-label="Decrease quantity"
                      title="Decrease quantity"
                      className="w-7 h-7 flex items-center justify-center rounded-md border border-slate-200 hover:bg-slate-100 cursor-pointer"
                    >
                      <Minus className="w-3 h-3" />
                    </button>
                    <input
                      ref={(el) => {
                        qtyInputRefs.current[line.product.id] = el;
                      }}
                      type="number"
                      min={1}
                      max={line.product.stock}
                      value={line.qty}
                      onChange={(e) => {
                        const raw = Math.floor(Number(e.target.value));
                        if (!Number.isFinite(raw) || raw <= 0) return;
                        const clamped = Math.min(raw, line.product.stock);
                        if (raw > line.product.stock) {
                          setError(`Maximum stock reached (${line.product.stock}).`);
                        } else {
                          setError(null);
                        }
                        setCart((prev) =>
                          prev.map((l) =>
                            l.product.id === line.product.id ? { ...l, qty: clamped } : l,
                          ),
                        );
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          searchRef.current?.focus();
                          searchRef.current?.select();
                        }
                      }}
                      title={withShortcutTooltip('Quantity (press Enter to return to search)', 'pos.qtyFocus')}
                      className="w-11 h-7 px-1 text-center text-xs font-mono tabular-nums font-medium bg-white border border-slate-200 rounded-md focus:outline-none focus:border-teal-700"
                    />
                    <button
                      onClick={() => updateQty(line.product.id, 1)}
                      aria-label="Increase quantity"
                      title="Increase quantity"
                      className="w-7 h-7 flex items-center justify-center rounded-md border border-slate-200 hover:bg-slate-100 cursor-pointer"
                    >
                      <Plus className="w-3 h-3" />
                    </button>
                  </div>

                  <div className="flex items-center gap-1.5">
                    <input
                      type="number"
                      min={0}
                      value={typeof line.overridePrice === 'number' ? line.overridePrice : ''}
                      onChange={(e) => {
                        const raw = e.target.value;
                        setCart((prev) =>
                          prev.map((c) =>
                            c.product.id === line.product.id
                              ? {
                                  ...c,
                                  overridePrice: raw === '' ? undefined : Math.max(0, Number(raw) || 0),
                                }
                              : c,
                          ),
                        );
                      }}
                      title="Override unit price (requires approval)"
                      placeholder="Price"
                      className="w-16 px-1.5 py-1 text-[11px] font-mono text-right bg-purple-50/50 border border-purple-200 rounded"
                    />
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
                      className="w-14 px-1.5 py-1 text-[11px] font-mono text-right bg-slate-50 border border-slate-200 rounded"
                    />
                    <span className="text-xs font-mono tabular-nums font-semibold text-slate-900 min-w-[68px] text-right">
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
            {dtCalc.lineDiscountTotal > 0 && (
              <div className="flex justify-between text-emerald-700 font-medium">
                <span>
                  {autoRuleSavings > 0 ? 'Item / Rule Discounts' : 'Item Discounts'}
                </span>
                <span className="font-mono">-{formatMoney(dtCalc.lineDiscountTotal, store.currency)}</span>
              </div>
            )}
            <div className="flex justify-between text-slate-600">
              <span>{t(lang, 'pos.subtotal')}</span>
              <span className="font-mono">{formatMoney(subtotal, store.currency)}</span>
            </div>
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2 text-slate-600">
                <span>{t(lang, 'pos.discount')}</span>
                <div className="flex items-center gap-1">
                  <div className="inline-flex rounded border border-slate-200 bg-white overflow-hidden">
                    <button
                      type="button"
                      onClick={() => setOrderDiscountType('amount')}
                      className={`px-1.5 py-1 text-[10px] font-medium cursor-pointer ${
                        orderDiscountType === 'amount'
                          ? 'bg-teal-700 text-white'
                          : 'text-slate-600 hover:bg-slate-50'
                      }`}
                    >
                      {store.currency}
                    </button>
                    <button
                      type="button"
                      onClick={() => setOrderDiscountType('percent')}
                      className={`px-1.5 py-1 text-[10px] font-medium cursor-pointer ${
                        orderDiscountType === 'percent'
                          ? 'bg-teal-700 text-white'
                          : 'text-slate-600 hover:bg-slate-50'
                      }`}
                    >
                      %
                    </button>
                  </div>
                  <input
                    type="number"
                    min={0}
                    max={orderDiscountType === 'percent' ? 100 : undefined}
                    step={orderDiscountType === 'percent' ? '0.5' : '1'}
                    value={orderDiscount || ''}
                    onChange={(e) => {
                      const v = Math.max(0, Number(e.target.value) || 0);
                      setOrderDiscount(orderDiscountType === 'percent' ? Math.min(100, v) : v);
                    }}
                    placeholder="0"
                    className="w-20 px-2 py-1 text-right font-mono text-xs bg-white border border-slate-200 rounded"
                  />
                </div>
              </div>
              {safeDiscount > 0 && (
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    maxLength={160}
                    value={discountReason}
                    onChange={(e) => setDiscountReason(e.target.value)}
                    placeholder="Discount reason (audit trail)"
                    className="flex-1 px-2 py-1 text-[11px] bg-white border border-slate-200 rounded"
                  />
                  <span className="font-mono text-[11px] text-emerald-700 shrink-0">
                    -{formatMoney(safeDiscount, store.currency)}
                  </span>
                </div>
              )}
            </div>
            <div className="space-y-1.5">
              {(dtCalc.taxAmount > 0 || dtCalc.taxExempt) && (
                <div className="flex justify-between text-[11px] text-slate-500">
                  <span>Taxable Amount</span>
                  <span className="font-mono">{formatMoney(dtCalc.taxableAmount, store.currency)}</span>
                </div>
              )}
              <div className="flex items-center justify-between text-slate-600">
                <span className="flex items-center gap-1.5">
                  <span>{taxDisplayLabel}</span>
                  <label className="inline-flex items-center gap-1 text-[10px] text-slate-500 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={taxExempt}
                      onChange={(e) => setTaxExempt(e.target.checked)}
                      className="rounded border-slate-300 text-teal-700"
                    />
                    Exempt
                  </label>
                </span>
                <span className="font-mono">{formatMoney(taxAmount, store.currency)}</span>
              </div>
              {taxExempt && (
                <input
                  type="text"
                  maxLength={160}
                  value={taxExemptReason}
                  onChange={(e) => setTaxExemptReason(e.target.value)}
                  placeholder="Required: tax-exemption reason (compliance)"
                  className={`w-full px-2 py-1 text-[11px] bg-amber-50/70 border rounded ${
                    taxExemptReason.trim() ? 'border-amber-300' : 'border-red-300'
                  }`}
                />
              )}
              {!dtValidation.valid && evaluatedCart.length > 0 && (
                <div className="text-[11px] text-red-700 bg-red-50 border border-red-200 rounded px-2 py-1">
                  {dtValidation.errors[0]}
                </div>
              )}
              {dtCalc.effectiveDiscountPct > maxDiscountPct && evaluatedCart.length > 0 && (
                <div className="text-[11px] text-amber-800 bg-amber-50 border border-amber-200 rounded px-2 py-1">
                  Total discount ({dtCalc.effectiveDiscountPct.toFixed(1)}%) exceeds your cap ({maxDiscountPct}%) — manager approval will be requested.
                </div>
              )}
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
              ref={paymentSelectRef}
              value={paymentMethod}
              title={withShortcutTooltip('Payment method', 'pos.paymentFocus')}
              onChange={(e) => {
                const m = e.target.value as PaymentMethod;
                setPaymentMethod(m);
                setShowQrPreview(isQrPaymentMethod(m));
                setSplitQrRowId(null);
                if (m === 'split') {
                  const currentSum = splitRows.reduce(
                    (acc, r) => acc + Math.max(0, Number(r.amount) || 0),
                    0,
                  );
                  if (currentSum === 0 && grandTotal > 0) {
                    const half = Math.round(grandTotal / 2);
                    setSplitRows([
                      { id: 'sp_1', method: 'cash', amount: String(half), ref: '' },
                      { id: 'sp_2', method: 'kbzpay', amount: String(grandTotal - half), ref: '' },
                    ]);
                  }
                }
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
                    ref={cashReceivedRef}
                    type="number"
                    min={0}
                    value={cashReceivedInput}
                    title={withShortcutTooltip('Cash received amount', 'pos.cashFocus')}
                    onChange={(e) => setCashReceivedInput(e.target.value)}
                    placeholder={String(grandTotal)}
                    className="w-full px-2.5 py-1.5 text-xs font-mono bg-white border border-slate-200 rounded-lg focus:outline-none focus:border-teal-700"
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

            {paymentMethod === 'split' && (
              <div className="bg-slate-50 border border-slate-200 rounded-lg p-2.5 space-y-2">
                <div className="flex items-center justify-between text-[11px]">
                  <span className="font-semibold text-slate-700">
                    Split Breakdown ({splitRows.length}/6)
                  </span>
                  {splitRows.length < 6 && (
                    <button
                      type="button"
                      onClick={() => {
                        const used = new Set(splitRows.map((r) => r.method));
                        const nextMethod =
                          SINGLE_PAYMENT_OPTIONS.find((m) => !used.has(m)) || 'wavepay';
                        setSplitRows((prev) => [
                          ...prev,
                          {
                            id: `sp_${Date.now()}`,
                            method: nextMethod,
                            amount: splitRemaining > 0 ? String(splitRemaining) : '',
                            ref: '',
                          },
                        ]);
                      }}
                      className="inline-flex items-center gap-1 text-[11px] font-medium text-teal-700 hover:text-teal-800 cursor-pointer"
                    >
                      <Plus className="w-3 h-3" />
                      Add
                    </button>
                  )}
                </div>

                <div className="space-y-1.5">
                  {splitRows.map((row) => {
                    const rowAmt = Math.round(Math.max(0, Number(row.amount) || 0));
                    const otherSum = splitPaidTotal - rowAmt;
                    const rowRemaining = Math.max(0, grandTotal - otherSum);
                    const rowAccount = store.paymentAccounts?.[row.method];
                    const showRowQr =
                      splitQrRowId === row.id && isQrPaymentMethod(row.method) && rowAmt > 0;
                    return (
                      <div key={row.id} className="space-y-1">
                        <div className="flex items-center gap-1.5">
                          <select
                            value={row.method}
                            onChange={(e) => {
                              const nextM = e.target.value as SinglePaymentMethod;
                              setSplitRows((prev) =>
                                prev.map((r) => (r.id === row.id ? { ...r, method: nextM } : r)),
                              );
                            }}
                            className="w-[104px] shrink-0 px-2 py-1.5 text-[11px] bg-white border border-slate-200 rounded-md"
                          >
                            {SINGLE_PAYMENT_OPTIONS.map((m) => (
                              <option key={m} value={m}>
                                {PAYMENT_METHOD_LABELS[m]}
                              </option>
                            ))}
                          </select>
                          <input
                            type="number"
                            min={0}
                            value={row.amount}
                            onChange={(e) =>
                              setSplitRows((prev) =>
                                prev.map((r) =>
                                  r.id === row.id ? { ...r, amount: e.target.value } : r,
                                ),
                              )
                            }
                            placeholder={String(rowRemaining)}
                            className="flex-1 min-w-0 px-2 py-1.5 text-right text-[11px] font-mono bg-white border border-slate-200 rounded-md"
                          />
                          {rowRemaining !== rowAmt && rowRemaining >= 0 && (
                            <button
                              type="button"
                              title={`Fill remaining (${formatMoney(rowRemaining, store.currency)})`}
                              onClick={() =>
                                setSplitRows((prev) =>
                                  prev.map((r) =>
                                    r.id === row.id
                                      ? { ...r, amount: String(rowRemaining) }
                                      : r,
                                  ),
                                )
                              }
                              className="px-1.5 py-1.5 text-[10px] font-medium text-teal-700 bg-white border border-teal-200 hover:bg-teal-50 rounded-md shrink-0 cursor-pointer"
                            >
                              Rest
                            </button>
                          )}
                          {isQrPaymentMethod(row.method) && rowAmt > 0 && (
                            <button
                              type="button"
                              title="Show QR for this split amount"
                              onClick={() =>
                                setSplitQrRowId((cur) => (cur === row.id ? null : row.id))
                              }
                              className="p-1.5 text-teal-700 bg-white border border-slate-200 hover:bg-teal-50 rounded-md shrink-0 cursor-pointer"
                            >
                              <QrCode className="w-3.5 h-3.5" />
                            </button>
                          )}
                          {splitRows.length > 2 && (
                            <button
                              type="button"
                              title="Remove split row"
                              onClick={() =>
                                setSplitRows((prev) => prev.filter((r) => r.id !== row.id))
                              }
                              className="p-1.5 text-slate-400 hover:text-red-600 rounded-md shrink-0 cursor-pointer"
                            >
                              <X className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </div>
                        {row.method !== 'cash' && row.method !== 'credit' && (
                          <input
                            type="text"
                            value={row.ref}
                            onChange={(e) =>
                              setSplitRows((prev) =>
                                prev.map((r) =>
                                  r.id === row.id ? { ...r, ref: e.target.value } : r,
                                ),
                              )
                            }
                            placeholder={`${PAYMENT_METHOD_LABELS[row.method]} ref (optional)`}
                            className="w-full px-2 py-1 text-[10px] font-mono bg-white border border-slate-200 rounded"
                          />
                        )}
                        {showRowQr && (
                          <div className="bg-white border border-slate-200 rounded-md p-2.5 flex flex-col items-center gap-1">
                            <QRCodeSVG
                              value={buildPaymentQrPayload(
                                row.method,
                                rowAmt,
                                'SPLIT',
                                store.name,
                                rowAccount?.accountName,
                                rowAccount?.accountNo,
                              )}
                              size={96}
                              level="M"
                            />
                            <div className="text-[10px] font-medium text-slate-800">
                              {PAYMENT_METHOD_LABELS[row.method]} ·{' '}
                              {formatMoney(rowAmt, store.currency)}
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>

                <div className="pt-1.5 border-t border-slate-200 space-y-0.5 text-[11px] font-mono tabular-nums">
                  <div className="flex justify-between text-slate-600">
                    <span className="font-sans">Total Split Paid</span>
                    <span className="font-semibold text-slate-900">
                      {formatMoney(splitPaidTotal, store.currency)}
                    </span>
                  </div>
                  {splitRemaining > 0 && (
                    <div className="flex justify-between text-red-600 font-semibold">
                      <span className="font-sans">Remaining Due</span>
                      <span>{formatMoney(splitRemaining, store.currency)}</span>
                    </div>
                  )}
                  {splitNonCashTotal > grandTotal && (
                    <div className="text-[10px] font-sans text-red-600">
                      Non-cash total exceeds grand total.
                    </div>
                  )}
                  {splitChange > 0 && splitNonCashTotal <= grandTotal && (
                    <div className="flex justify-between text-emerald-700 font-semibold">
                      <span className="font-sans">Cash Change Due</span>
                      <span>{formatMoney(splitChange, store.currency)}</span>
                    </div>
                  )}
                </div>
              </div>
            )}

            {paymentMethod !== 'cash' &&
              paymentMethod !== 'credit' &&
              paymentMethod !== 'split' && (
                <div className="space-y-2">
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

                  <div className="p-2.5 bg-slate-50 border border-slate-200 rounded-lg space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-slate-700">
                        <CreditCard className="w-3.5 h-3.5 text-teal-700" />
                        <span>{paymentRuntime.config.providerName}</span>
                      </span>
                      <span
                        className={`text-[10px] font-semibold px-2 py-0.5 rounded-full border ${
                          paymentRuntime.config.environment === 'mock'
                            ? 'bg-amber-50 text-amber-800 border-amber-200'
                            : paymentRuntime.config.environment === 'sandbox'
                              ? 'bg-sky-50 text-sky-800 border-sky-200'
                              : 'bg-emerald-50 text-emerald-800 border-emerald-200'
                        }`}
                      >
                        {paymentRuntime.config.environment === 'mock'
                          ? 'Mock'
                          : paymentRuntime.config.environment === 'sandbox'
                            ? 'Sandbox'
                            : 'Production'}
                      </span>
                    </div>

                    {paymentRuntime.configError && (
                      <div className="text-[10px] text-red-700 bg-red-50 border border-red-200 rounded px-2 py-1">
                        {paymentRuntime.configError}
                      </div>
                    )}

                    {paymentRuntime.config.environment === 'mock' && (
                      <div className="flex items-center gap-2">
                        <label
                          htmlFor="mock-payment-scenario"
                          className="text-[10px] text-slate-500 shrink-0"
                        >
                          Scenario
                        </label>
                        <select
                          id="mock-payment-scenario"
                          value={mockScenario}
                          onChange={(e) => setMockScenario(e.target.value as MockPaymentScenario)}
                          className="flex-1 px-2 py-1 text-[11px] bg-white border border-slate-200 rounded-md text-slate-700"
                        >
                          <option value="success">Success</option>
                          <option value="failure">Failure (Declined)</option>
                          <option value="pending">Pending (Webhook)</option>
                          <option value="timeout">Timeout</option>
                          <option value="duplicate_webhook">Duplicate Webhook</option>
                        </select>
                      </div>
                    )}

                    <button
                      type="button"
                      disabled={
                        readOnly ||
                        submitting ||
                        evaluatedCart.length === 0 ||
                        grandTotal <= 0 ||
                        !paymentRuntime.provider
                      }
                      onClick={() => {
                        setError(null);
                        setNotice(null);
                        if (!dtValidation.valid) {
                          setError(dtValidation.errors[0]);
                          return;
                        }
                        if (!activeWarehouse) {
                          setError(getMissingWarehouseMessage());
                          return;
                        }
                        if (!paymentRuntime.provider) {
                          setError(paymentRuntime.configError || 'Payment gateway is not configured.');
                          return;
                        }
                        setPendingGatewayApprovalId(undefined);
                        const sig = `${store.id}|${activeWarehouse.id}|${paymentMethod}|${grandTotal}|${store.currency}|${cartSignature}`;
                        if (gatewayAttemptSigRef.current !== sig || !gatewayIdempotencyKey) {
                          gatewayAttemptSigRef.current = sig;
                          setGatewayInvoiceRef(generateDocCode('INV'));
                          setGatewayIdempotencyKey(generateIdempotencyKey('gw_pay'));
                        }
                        setGatewayOpen(true);
                      }}
                      className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-teal-800 bg-teal-50 hover:bg-teal-100 border border-teal-200 rounded-lg cursor-pointer disabled:opacity-50"
                    >
                      <CreditCard className="w-3.5 h-3.5" />
                      <span>
                        {lang === 'my'
                          ? `Gateway ဖြင့် ငွေဖြတ်မည် (${formatMoney(grandTotal, store.currency)})`
                          : `Charge via Gateway (${formatMoney(grandTotal, store.currency)})`}
                      </span>
                    </button>
                  </div>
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

          {openConflictCount > 0 && (
            <div className="p-2 text-[11px] rounded-lg border border-amber-300 bg-amber-50 text-amber-900 flex items-center justify-between gap-2">
              <span className="flex items-center gap-1.5 min-w-0 font-medium">
                <AlertTriangle className="w-3.5 h-3.5 shrink-0 text-amber-600" />
                <span className="truncate">
                  {openConflictCount} offline sale conflict{openConflictCount === 1 ? '' : 's'} need review
                </span>
              </span>
              {onOpenSyncConflicts && (
                <button
                  type="button"
                  onClick={onOpenSyncConflicts}
                  className="px-2 py-0.5 text-[10px] font-semibold bg-amber-600 text-white rounded-md hover:bg-amber-700 shrink-0 cursor-pointer"
                >
                  Review
                </button>
              )}
            </div>
          )}

          {queueStats.total > 0 && (
            <div
              className={`p-2 text-[11px] rounded-lg border flex items-center justify-between gap-2 ${
                queueStats.deadLetter > 0
                  ? 'bg-red-50 border-red-200 text-red-800'
                  : 'bg-sky-50 border-sky-200 text-sky-900'
              }`}
            >
              <div className="flex items-center gap-1.5 min-w-0">
                {queueStats.replaying > 0 ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                ) : (
                  <CloudOff className="w-3.5 h-3.5 shrink-0" />
                )}
                <span className="truncate font-medium">
                  {queueStats.replaying > 0
                    ? lang === 'my'
                      ? `Offline အရောင်းများ Sync လုပ်နေသည် (${queueStats.replaying})...`
                      : `Syncing queued offline ops (${queueStats.replaying})...`
                    : queueStats.deadLetter > 0
                      ? lang === 'my'
                        ? `Sync မအောင်မြင် ${queueStats.deadLetter} ခု · စောင့်ဆိုင်းဆဲ ${queueStats.pending} ခု`
                        : `${queueStats.deadLetter} failed · ${queueStats.pending} queued offline`
                      : lang === 'my'
                        ? `Offline စောင့်ဆိုင်းဆဲ ${queueStats.pending} ခု (အလိုအလျောက် Sync လုပ်မည်)`
                        : `${queueStats.pending} queued offline · auto-sync ready`}
                </span>
              </div>
              <button
                type="button"
                disabled={queueStats.replaying > 0}
                onClick={() => {
                  if (queueStats.deadLetter > 0) {
                    offlineQueue.retryDeadLetters(store.id);
                  } else {
                    void offlineQueue.flush({ force: true });
                  }
                }}
                className="px-2 py-0.5 text-[10px] font-semibold bg-white border border-current/20 rounded-md hover:bg-slate-50 disabled:opacity-50 inline-flex items-center gap-1 shrink-0 cursor-pointer"
              >
                <RefreshCw className={`w-3 h-3 ${queueStats.replaying > 0 ? 'animate-spin' : ''}`} />
                {queueStats.deadLetter > 0 ? 'Retry' : 'Sync'}
              </button>
            </div>
          )}

          {notice && (
            <div
              className={`p-2.5 text-xs rounded-lg border flex items-center justify-between gap-2 ${
                checkoutPhase === 'queued'
                  ? 'text-sky-900 bg-sky-50 border-sky-200'
                  : 'text-amber-900 bg-amber-50 border-amber-200'
              }`}
            >
              <span className="flex items-center gap-1.5 min-w-0">
                {checkoutPhase === 'queued' ? (
                  <CloudOff className="w-3.5 h-3.5 shrink-0" />
                ) : checkoutPhase === 'synced' ? (
                  <CheckCircle2 className="w-3.5 h-3.5 shrink-0 text-emerald-700" />
                ) : null}
                <span className="break-words">{notice}</span>
              </span>
              {onOpenApprovals && (
                <button
                  type="button"
                  onClick={onOpenApprovals}
                  className="text-[11px] font-semibold underline whitespace-nowrap cursor-pointer"
                >
                  Approvals
                </button>
              )}
            </div>
          )}

          {error && (
            <div className="p-2.5 text-xs text-red-700 bg-red-50 border border-red-200 rounded-lg space-y-1.5">
              <div className="flex items-start justify-between gap-2">
                <span className="font-medium leading-tight">Error</span>
                <button
                  type="button"
                  onClick={() => {
                    void navigator.clipboard?.writeText(error).then(() => {
                      setCopiedError(true);
                      setTimeout(() => setCopiedError(false), 1800);
                    }).catch(() => {});
                  }}
                  className="inline-flex items-center gap-1 px-1.5 py-0.5 text-[10px] font-medium text-red-700 bg-white border border-red-200 rounded hover:bg-red-100 shrink-0 cursor-pointer"
                >
                  {copiedError ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                  {copiedError ? 'Copied' : 'Copy'}
                </button>
              </div>
              <div className="break-words whitespace-pre-line max-h-44 overflow-y-auto text-[11px] font-mono leading-snug">
                {error}
              </div>
            </div>
          )}

          <button
            onClick={() => void handleCheckout()}
            disabled={readOnly || cart.length === 0 || submitting}
            title={withShortcutTooltip(t(lang, 'pos.checkout'), 'pos.checkout')}
            aria-busy={submitting}
            className={`w-full py-2.5 text-sm font-semibold rounded-lg transition-colors disabled:opacity-60 cursor-pointer flex items-center justify-center gap-2 ${
              checkoutPhase === 'retrying'
                ? 'text-white bg-amber-600'
                : pricingTier === 'wholesale'
                  ? 'text-slate-950 bg-amber-500 hover:bg-amber-600'
                  : 'text-white bg-teal-700 hover:bg-teal-800'
            }`}
          >
            {submitting && <Loader2 className="w-4 h-4 animate-spin shrink-0" />}
            <span>
              {readOnly
                ? 'Read-Only Mode (View Only)'
                : submitting
                  ? retryLabel || (lang === 'my' ? 'အတည်ပြုနေသည်...' : 'Processing sale...')
                  : `${pricingTier.toUpperCase()} · ${t(lang, 'pos.checkout')} · ${formatMoney(grandTotal, store.currency)}`}
            </span>
            {!readOnly && !submitting && (
              <kbd className="hidden sm:inline px-1.5 py-0.5 text-[10px] font-mono bg-black/15 border border-black/15 rounded">
                F8
              </kbd>
            )}
          </button>
        </div>
      </div>
      </div>

      {modeSwitchModal && (
        <div className="fixed inset-0 z-[70] flex items-center justify-center bg-slate-900/60 p-4">
          <div className="bg-white border border-slate-200 rounded-xl w-full max-w-md overflow-hidden shadow-xl">
            <div
              className={`px-5 py-4 border-b flex items-center justify-between ${
                modeSwitchModal.toMode === 'wholesale'
                  ? 'bg-amber-50 border-amber-200'
                  : 'bg-teal-50 border-teal-200'
              }`}
            >
              <div className="flex items-center gap-2">
                <ShieldAlert
                  className={`w-4 h-4 ${
                    modeSwitchModal.toMode === 'wholesale' ? 'text-amber-700' : 'text-teal-700'
                  }`}
                />
                <h3 className="text-sm font-semibold text-slate-900">
                  Switch Sale Mode? ({modeSwitchModal.fromMode.toUpperCase()} →{' '}
                  {modeSwitchModal.toMode.toUpperCase()})
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setModeSwitchModal(null)}
                className="p-1 text-slate-500 hover:text-slate-900 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-5 space-y-4 text-xs">
              <p className="text-slate-600">
                Your cart already has <strong>{cart.length} item(s)</strong>. Switching mode will
                recalculate every item using{' '}
                <strong className="uppercase">{modeSwitchModal.toMode}</strong> pricing and log this
                change in the Audit Log.
              </p>
              <div className="grid grid-cols-2 gap-3">
                <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg">
                  <div className="text-[10px] uppercase tracking-wide text-slate-500">
                    Old Total ({modeSwitchModal.fromMode})
                  </div>
                  <div className="text-base font-mono font-semibold text-slate-700 mt-0.5 tabular-nums">
                    {formatMoney(modeSwitchModal.oldTotal, store.currency)}
                  </div>
                </div>
                <div
                  className={`p-3 border rounded-lg ${
                    modeSwitchModal.toMode === 'wholesale'
                      ? 'bg-amber-50 border-amber-300'
                      : 'bg-teal-50 border-teal-300'
                  }`}
                >
                  <div className="text-[10px] uppercase tracking-wide text-slate-600">
                    New Total ({modeSwitchModal.toMode})
                  </div>
                  <div className="text-base font-mono font-bold text-slate-900 mt-0.5 tabular-nums">
                    {formatMoney(modeSwitchModal.newTotal, store.currency)}
                  </div>
                </div>
              </div>
              <div className="flex items-center justify-between px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg font-mono text-[11px]">
                <span className="font-sans text-slate-600">Total Difference</span>
                <span
                  className={`font-semibold ${
                    modeSwitchModal.newTotal < modeSwitchModal.oldTotal
                      ? 'text-amber-700'
                      : 'text-emerald-700'
                  }`}
                >
                  {modeSwitchModal.newTotal >= modeSwitchModal.oldTotal ? '+' : ''}
                  {formatMoney(modeSwitchModal.newTotal - modeSwitchModal.oldTotal, store.currency)}
                </span>
              </div>
              <div>
                <label className="block text-[11px] font-medium text-slate-700 mb-1">
                  Reason for mode switch (optional, recorded in Audit Log)
                </label>
                <input
                  type="text"
                  value={modeSwitchModal.reason}
                  onChange={(e) =>
                    setModeSwitchModal({ ...modeSwitchModal, reason: e.target.value })
                  }
                  placeholder="Regular reseller, manager approved bulk quote..."
                  className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-lg"
                />
              </div>
            </div>
            <div className="px-5 py-3.5 border-t border-slate-200 bg-slate-50/70 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setModeSwitchModal(null)}
                className="px-3.5 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg cursor-pointer"
              >
                Keep {modeSwitchModal.fromMode.toUpperCase()}
              </button>
              <button
                type="button"
                onClick={() => void confirmModeSwitch()}
                className={`px-4 py-2 text-xs font-semibold rounded-lg cursor-pointer ${
                  modeSwitchModal.toMode === 'wholesale'
                    ? 'bg-amber-500 hover:bg-amber-600 text-slate-950'
                    : 'bg-teal-700 hover:bg-teal-800 text-white'
                }`}
              >
                Switch to {modeSwitchModal.toMode.toUpperCase()}
              </button>
            </div>
          </div>
        </div>
      )}

      {cartApprovalModal && maker && activeWarehouse && (
        <ApprovalPinModal
          store={store}
          members={members}
          maker={maker}
          branchId={activeWarehouse.id}
          actionType={cartApprovalModal.actionType}
          entityType="cart"
          entityId={cartApprovalModal.cartId}
          entityRef={activeCustomer?.name || 'Walk-in'}
          summary={cartApprovalModal.summary}
          payloadJson={cartApprovalModal.payloadJson}
          reasons={cartApprovalModal.reasons}
          severity={cartApprovalModal.severity}
          diffRows={buildApprovalDiffRows(
            {
              id: 'preview',
              ownerId: store.id,
              tenantId: store.id,
              branchId: activeWarehouse.id,
              actionType: cartApprovalModal.actionType,
              entityType: 'cart',
              entityId: cartApprovalModal.cartId,
              summary: cartApprovalModal.summary,
              payloadJson: cartApprovalModal.payloadJson,
              reason: '',
              status: 'PENDING',
              approvalMode: 'queue',
              makerUserId: maker.userId,
              makerName: maker.name,
              makerRole: maker.role,
              idempotencyKey: 'preview',
              createdAtMs: Date.now(),
              expiresAtMs: Date.now() + 86400000,
            },
            store.currency,
          )}
          onApprovedByPin={async (checker, finalReason, checkerNote) => {
            const approvalId = await recordInlinePinApproval({
              store,
              branchId: activeWarehouse.id,
              actionType: cartApprovalModal.actionType,
              entityType: 'cart',
              entityId: cartApprovalModal.cartId,
              entityRef: activeCustomer?.name || 'Walk-in',
              summary: cartApprovalModal.summary,
              payloadJson: cartApprovalModal.payloadJson,
              reason: finalReason,
              maker,
              checker,
              checkerNote,
              markExecuted: true,
            });
            setCartApprovalModal(null);
            await executeCheckout(approvalId);
          }}
          onSubmittedToQueue={(req) => {
            holdCurrentOrder(req.id);
            setNotice(`Pending Approval submitted (${cartApprovalModal.actionType}). Order held for resume.`);
          }}
          onClose={() => setCartApprovalModal(null)}
        />
      )}
      {cfdPairOpen && (
        <CustomerDisplayPairModal
          storeId={store.id}
          terminalId={terminalId}
          syncAuthorized={isSyncAuthorized && !readOnly}
          onChangeTerminal={(id) => {
            const clean = saveTerminalId(id);
            setTerminalId(clean);
          }}
          onClose={() => setCfdPairOpen(false)}
        />
      )}
      {cameraOpen && (
        <CameraBarcodeScannerModal
          mode="continuous"
          lang={lang}
          title={lang === 'my' ? 'POS Camera Barcode Scanner' : 'POS Camera Scanner'}
          onScan={(code) => {
            const normalized = code.trim().toLowerCase();
            const match = products.find(
              (p) =>
                p.isActive &&
                (p.barcode?.toLowerCase() === normalized || p.sku.toLowerCase() === normalized),
            );
            if (!match) {
              return {
                code,
                message: lang === 'my' ? 'ပစ္စည်း မတွေ့ပါ' : 'Product not found',
                status: 'warn',
              };
            }
            if (match.stock <= 0) {
              return {
                code,
                message: `${match.name} (${lang === 'my' ? 'လက်ကျန်ကုန်' : 'Out of stock'})`,
                status: 'warn',
              };
            }
            const inCart = cart.find((l) => l.product.id === match.id);
            if (inCart && inCart.qty >= match.stock) {
              return {
                code,
                message: `${match.name} (Max ${match.stock})`,
                status: 'warn',
              };
            }
            addToCart(match);
            return {
              code,
              message: `${lang === 'my' ? 'ထည့်ပြီး' : 'Added'}: ${match.name}`,
              status: 'ok',
            };
          }}
          onClose={() => setCameraOpen(false)}
        />
      )}
      {phoneScannerOpen && (
        <PhoneScannerPairModal
          lang={lang}
          storeId={store.id}
          terminalId={terminalId}
          syncAuthorized={isSyncAuthorized && !readOnly}
          session={phoneScannerSession}
          creating={phoneScannerCreating}
          error={phoneScannerError}
          lanHostStatus={lanHostStatus}
          recentScans={recentPhoneScans}
          onCreateCloudSession={handleCreatePhoneScannerSession}
          onStopCloudSession={handleStopPhoneScannerSession}
          onClose={() => setPhoneScannerOpen(false)}
        />
      )}
      {phoneScanToast && (
        <div
          className={`fixed bottom-5 left-1/2 -translate-x-1/2 z-[90] px-4 py-2 rounded-xl shadow-lg border text-xs font-semibold flex items-center gap-2 pointer-events-none ${
            phoneScanToast.status === 'ok'
              ? 'bg-emerald-700 text-white border-emerald-600'
              : 'bg-amber-600 text-white border-amber-500'
          }`}
        >
          <Smartphone className="w-4 h-4 shrink-0" />
          <span>{phoneScanToast.message}</span>
        </div>
      )}
      {gatewayOpen &&
        paymentRuntime.provider &&
        paymentMethod !== 'cash' &&
        paymentMethod !== 'credit' &&
        paymentMethod !== 'split' && (
          <PaymentGatewayModal
            lang={lang}
            provider={paymentRuntime.provider}
            storeId={store.id}
            currency={store.currency}
            method={paymentMethod}
            amount={grandTotal}
            invoiceRef={gatewayInvoiceRef || generateDocCode('INV')}
            idempotencyKey={gatewayIdempotencyKey || generateIdempotencyKey('gw_pay')}
            customerName={activeCustomer?.name}
            mockScenario={mockScenario}
            onRequestFreshKey={() => setGatewayIdempotencyKey(generateIdempotencyKey('gw_pay'))}
            onSucceeded={async (intent: PaymentIntent) => {
              const verifiedRef = intent.providerTxId ?? intent.id;
              setPaymentRef(verifiedRef);
              setGatewayOpen(false);
              await executeCheckout(pendingGatewayApprovalId, verifiedRef);
            }}
            onClose={() => setGatewayOpen(false)}
          />
        )}
    </div>
  );
}
