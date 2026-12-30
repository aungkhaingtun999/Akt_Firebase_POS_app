export type CurrencyCode = 'MMK' | 'USD' | 'THB';
export type LanguageCode = 'en' | 'my';
export type CustomerTier = 'retail' | 'wholesale' | 'vip';
export type PricingTier = 'retail' | 'wholesale';
export type PaymentMethod =
  | 'cash'
  | 'kbzpay'
  | 'wavepay'
  | 'ayapay'
  | 'cbpay'
  | 'mmqr'
  | 'bank'
  | 'credit'
  | 'split';
export type SinglePaymentMethod = Exclude<PaymentMethod, 'split'>;
export interface SplitPaymentPart {
  method: SinglePaymentMethod;
  amount: number;
  ref?: string;
}
export type SaleStatus = 'completed' | 'partial_refund' | 'refunded' | 'voided';
export type PurchasePaymentStatus = 'paid' | 'partial' | 'credit';
export type PurchaseStatus = 'received' | 'cancelled';
export type LotSourceType = 'opening' | 'purchase' | 'adjustment' | 'refund' | 'transfer';
export type StockMethod = 'FIFO' | 'FEFO';
export type MovementType =
  | 'sale'
  | 'purchase'
  | 'adjustment_in'
  | 'adjustment_out'
  | 'refund'
  | 'void_restock'
  | 'opening'
  | 'transfer_out'
  | 'transfer_in';

export interface PaymentAccountConfig {
  accountName: string;
  accountNo: string;
}

export interface StoreSettings {
  id: string;
  ownerId: string;
  name: string;
  nameMm?: string;
  phone?: string;
  address?: string;
  currency: CurrencyCode;
  taxRate: number;
  taxMode?: 'exclusive' | 'inclusive';
  taxLabel?: string;
  taxRegistrationNo?: string;
  lowStockThreshold: number;
  stockMethod?: StockMethod;
  expiryAlertDays?: number;
  receiptFooter?: string;
  language?: LanguageCode;
  paymentAccounts?: Partial<Record<PaymentMethod, PaymentAccountConfig>>;
  adminPinHash?: string;
  adminPinSalt?: string;
  lockEnabled?: boolean;
  approvalPolicy?: ApprovalPolicy;
  sampleSeeded: boolean;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface Category {
  id: string;
  ownerId: string;
  name: string;
  nameMm?: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface Warehouse {
  id: string;
  ownerId: string;
  code: string;
  name: string;
  location?: string;
  isDefault: boolean;
  isActive?: boolean;
  archivedAtMs?: number;
  archivedBy?: string;
  archiveReason?: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface Product {
  id: string;
  ownerId: string;
  sku: string;
  barcode?: string;
  name: string;
  nameMm?: string;
  categoryId: string;
  unit: string;
  retailPrice: number;
  wholesalePrice: number;
  lastCost: number;
  stock: number;
  minStock: number;
  imageUrl?: string;
  brand?: string;
  batchNo?: string;
  mfgDate?: string;
  expiryDate?: string;
  location?: string;
  supplierName?: string;
  description?: string;
  isActive: boolean;
  version?: number;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface FifoLot {
  id: string;
  ownerId: string;
  productId: string;
  warehouseId: string;
  sourceType: LotSourceType;
  sourceRef?: string;
  batchNo?: string;
  mfgDate?: string;
  expiryDate?: string;
  unitCost: number;
  qtyInitial: number;
  qtyRemaining: number;
  receivedAtMs: number;
  version?: number;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface Customer {
  id: string;
  ownerId: string;
  name: string;
  phone?: string;
  address?: string;
  tier: CustomerTier;
  balance: number;
  totalSpent: number;
  points: number;
  version?: number;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export type SupplierPaymentMethod =
  | 'cash'
  | 'bank'
  | 'kbzpay'
  | 'wavepay'
  | 'ayapay'
  | 'cbpay'
  | 'credit_note';

export type CashFundingSource = 'DRAWER' | 'SAFE' | 'BANK';

export type SupplierPaymentStatus = 'posted' | 'voided';

export interface SupplierPaymentPart {
  method: SupplierPaymentMethod;
  amount: number;
  fundingSource: CashFundingSource;
  ref?: string;
}

export interface SupplierPaymentAllocation {
  purchaseId: string;
  poNumber: string;
  amount: number;
}

export interface SupplierPayment {
  id: string;
  ownerId: string;
  paymentNo: string;
  supplierId: string;
  supplierName: string;
  paymentDate: string;
  totalAmount: number;
  cashFromDrawer: number;
  creditNoteUsed?: number;
  creditAdded?: number;
  parts: SupplierPaymentPart[];
  allocations: SupplierPaymentAllocation[];
  shiftId?: string;
  status: SupplierPaymentStatus;
  voidReason?: string;
  voidedAtMs?: number;
  voidedBy?: string;
  approvalRequestId?: string;
  idempotencyKey: string;
  note?: string;
  createdByEmail?: string;
  createdByName?: string;
  createdAtMs: number;
  createdAt?: { seconds: number; nanoseconds: number } | unknown;
  updatedAt?: unknown;
}

export type CashDrawerTxType =
  | 'PAY_IN'
  | 'PAY_OUT_SUPPLIER'
  | 'PAY_OUT_EXPENSE'
  | 'PAY_OUT_OTHER'
  | 'REVERSAL_IN';

export interface CashDrawerTransaction {
  id: string;
  ownerId: string;
  shiftId: string;
  type: CashDrawerTxType;
  direction: 'in' | 'out';
  amount: number;
  refNo?: string;
  supplierPaymentId?: string;
  note: string;
  actorEmail?: string;
  createdAtMs: number;
  createdAt?: { seconds: number; nanoseconds: number } | unknown;
}

export interface Supplier {
  id: string;
  ownerId: string;
  name: string;
  contactName?: string;
  phone?: string;
  address?: string;
  balance: number;
  creditBalance?: number;
  totalPurchased: number;
  paymentTermsDays?: number;
  preferredPaymentMethod?: SupplierPaymentMethod;
  isActive?: boolean;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface SaleItem {
  productId: string;
  sku: string;
  name: string;
  qty: number;
  unitPrice: number;
  discount: number;
  lineTotal: number;
  unitCogs: number;
  lineCogs: number;
}

export interface Sale {
  id: string;
  ownerId: string;
  invoiceNo: string;
  warehouseId: string;
  customerId?: string;
  customerName?: string;
  cashierName?: string;
  cashierEmail?: string;
  pricingTier: PricingTier;
  saleType?: PricingTier;
  manualModeOverride?: boolean;
  items: SaleItem[];
  subtotal: number;
  lineDiscountTotal?: number;
  discountAmount: number;
  discountType?: 'amount' | 'percent';
  discountValue?: number;
  discountReason?: string;
  taxRate?: number;
  taxMode?: 'exclusive' | 'inclusive';
  taxLabel?: string;
  taxableAmount?: number;
  taxExempt?: boolean;
  taxExemptReason?: string;
  taxAmount: number;
  total: number;
  totalCogs: number;
  grossProfit: number;
  refundedAmount: number;
  refundedQtyByProduct?: Record<string, number>;
  paymentMethod: PaymentMethod;
  splitPayments?: SplitPaymentPart[];
  paymentRef?: string;
  cashReceived?: number;
  changeGiven?: number;
  status: SaleStatus;
  note?: string;
  voidReason?: string;
  voidedAtMs?: number;
  approvalRequestId?: string;
  idempotencyKey?: string;
  version?: number;
  saleDate: string;
  createdAt?: { seconds: number; nanoseconds: number } | unknown;
  updatedAt?: unknown;
}

export interface PurchaseItem {
  productId: string;
  sku: string;
  name: string;
  qty: number;
  unitCost: number;
  lineTotal: number;
}

export interface Purchase {
  id: string;
  ownerId: string;
  poNumber: string;
  grnNumber?: string;
  supplierInvoiceNo?: string;
  dueDate?: string;
  supplierId: string;
  supplierName?: string;
  warehouseId: string;
  items: PurchaseItem[];
  total: number;
  paidAmount: number;
  paidMethod?: SupplierPaymentMethod;
  fundingSource?: CashFundingSource;
  paymentStatus: PurchasePaymentStatus;
  status: PurchaseStatus;
  note?: string;
  purchaseDate: string;
  createdAt?: { seconds: number; nanoseconds: number } | unknown;
  updatedAt?: unknown;
}

export interface RefundItem {
  productId: string;
  name: string;
  qty: number;
  unitPrice: number;
  amount: number;
}

export interface Refund {
  id: string;
  ownerId: string;
  saleId: string;
  invoiceNo: string;
  items: RefundItem[];
  refundAmount: number;
  restock: boolean;
  reason: string;
  createdAt?: { seconds: number; nanoseconds: number } | unknown;
}

export interface InventoryMovement {
  id: string;
  ownerId: string;
  productId: string;
  productName: string;
  warehouseId: string;
  type: MovementType;
  qtyChange: number;
  unitCost: number;
  refNo?: string;
  note?: string;
  actorEmail?: string;
  actorName?: string;
  balanceAfter?: number;
  idempotencyKey?: string;
  createdAt?: { seconds: number; nanoseconds: number } | unknown;
}

export interface AuditLog {
  id: string;
  ownerId: string;
  action: string;
  entity: string;
  entityRef?: string;
  summary: string;
  actorEmail?: string;
  createdAt?: { seconds: number; nanoseconds: number } | unknown;
}

export type JournalAccountCode =
  | '1010'
  | '1020'
  | '1030'
  | '1200'
  | '1300'
  | '2010'
  | '2100'
  | '2200'
  | '3010'
  | '4010'
  | '4020'
  | '4030'
  | '4090'
  | '5010'
  | '5020'
  | '5030'
  | '5040';

export type JournalEntryType =
  | 'sale'
  | 'refund'
  | 'void_reversal'
  | 'grn'
  | 'supplier_payment'
  | 'supplier_payment_void'
  | 'stock_adjust_in'
  | 'stock_adjust_out'
  | 'expense'
  | 'shift_variance'
  | 'manual_reversal';

export interface JournalEntryLine {
  accountCode: JournalAccountCode;
  accountName: string;
  debit: number;
  credit: number;
  memo?: string;
}

export interface JournalEntry {
  id: string;
  ownerId: string;
  entryNo: string;
  entryType: JournalEntryType;
  refType: string;
  refId: string;
  refNo: string;
  entryDate: string;
  shiftId?: string;
  reversesEntryId?: string;
  memo: string;
  lines: JournalEntryLine[];
  totalDebit: number;
  totalCredit: number;
  status: 'posted' | 'reversal';
  idempotencyKey: string;
  actorEmail?: string;
  createdAt?: { seconds: number; nanoseconds: number } | unknown;
}

export type SyncConflictStatus = 'open' | 'resolved';
export type SyncConflictResolution = 'void' | 'fulfill_from_stock' | 'partial_refund';

export interface SyncConflictItem {
  productId: string;
  sku: string;
  name: string;
  qty: number;
  unitPrice: number;
  discount: number;
}

export interface SyncConflict {
  id: string;
  ownerId: string;
  idempotencyKey: string;
  invoiceNo: string;
  warehouseId: string;
  customerId?: string;
  customerName?: string;
  pricingTier: PricingTier;
  paymentMethod: PaymentMethod;
  total: number;
  items: SyncConflictItem[];
  reasonCode: string;
  errorMessage: string;
  status: SyncConflictStatus;
  resolution?: SyncConflictResolution;
  refundAmount?: number;
  resolutionNote?: string;
  resolvedByEmail?: string;
  resolvedSaleId?: string;
  salePayloadJson: string;
  createdAtMs: number;
  resolvedAtMs?: number;
  localOnly?: boolean;
  createdAt?: { seconds: number; nanoseconds: number } | unknown;
  updatedAt?: unknown;
}

export type PricingRuleType = 'volume' | 'promo' | 'tier';
export type PricingRuleScope = 'all' | 'category' | 'product';
export type PricingDiscountType = 'percent' | 'fixed';

export interface PricingRule {
  id: string;
  ownerId: string;
  name: string;
  ruleType: PricingRuleType;
  scope: PricingRuleScope;
  targetId?: string;
  customerTier: 'all' | CustomerTier;
  minQty: number;
  discountType: PricingDiscountType;
  discountValue: number;
  startDate?: string;
  endDate?: string;
  priority: number;
  isActive: boolean;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export type ExpenseCategory =
  | 'rent'
  | 'salary'
  | 'utility'
  | 'delivery'
  | 'marketing'
  | 'packaging'
  | 'other';

export interface Expense {
  id: string;
  ownerId: string;
  category: ExpenseCategory;
  title: string;
  amount: number;
  expenseDate: string;
  paymentMethod: 'cash' | 'kbzpay' | 'wavepay' | 'ayapay' | 'cbpay' | 'bank';
  note?: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface Shift {
  id: string;
  ownerId: string;
  status: 'open' | 'closed';
  cashierEmail?: string;
  openingCash: number;
  cashSalesTotal: number;
  payInTotal?: number;
  payOutSupplierCash?: number;
  payOutExpensesCash?: number;
  payOutOtherCash?: number;
  expectedCash: number;
  actualCash?: number;
  variance?: number;
  openedAtMs: number;
  closedAtMs?: number;
  note?: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export type UserRole = 'admin' | 'manager' | 'cashier' | 'warehouse' | 'viewer';
export type EffectiveRole = 'owner' | UserRole;
export type MemberStatus = 'active' | 'suspended';

export interface RolePermissions {
  pos: boolean;
  sales: boolean;
  refund: boolean;
  products: boolean;
  inventory: boolean;
  pricing: boolean;
  purchases: boolean;
  expenses: boolean;
  shifts: boolean;
  customers: boolean;
  suppliers: boolean;
  reports: boolean;
  importBackup: boolean;
  audit: boolean;
  settings: boolean;
  users: boolean;
}

export interface StoreMember {
  id: string;
  ownerId: string;
  email: string;
  displayName: string;
  phone?: string;
  role: UserRole;
  status: MemberStatus;
  permissions: RolePermissions;
  maxDiscountPct: number;
  assignedWarehouseId?: string;
  pinHash?: string;
  pinSalt?: string;
  note?: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface StoreInvite {
  id: string;
  ownerId: string;
  storeId: string;
  storeName: string;
  email: string;
  memberId: string;
  role: UserRole;
  status: MemberStatus;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export type SubscriptionPlan = 'trial' | 'starter' | 'business' | 'enterprise';
export type SubscriptionStatus = 'trial' | 'active' | 'suspended' | 'expired' | 'deleted';

export interface TenantLicense {
  id: string;
  storeId: string;
  ownerEmail: string;
  storeName: string;
  plan: SubscriptionPlan;
  status: SubscriptionStatus;
  monthlyFee: number;
  maxProducts: number;
  maxUsers: number;
  expiresAtMs: number;
  syncEnabled?: boolean;
  contactPhone?: string;
  note?: string;
  monthlySalesVolumeMmk?: number;
  monthlyTxCount?: number;
  commissionAccruedMmk?: number;
  commissionPaidMmk?: number;
  commissionOutstandingMmk?: number;
  lastCommissionPeriod?: string;
  unpaidBalanceDueAtMs?: number;
  deletedAtMs?: number;
  deletedByEmail?: string;
  deleteReason?: string;
  revokedAtMs?: number;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface TenantPayment {
  id: string;
  storeId: string;
  storeName: string;
  ownerEmail: string;
  plan: SubscriptionPlan;
  monthsAdded: number;
  amount: number;
  paymentMethod: 'cash' | 'kbzpay' | 'wavepay' | 'ayapay' | 'cbpay' | 'bank';
  paymentRef?: string;
  newExpiresAtMs: number;
  note?: string;
  createdAt?: unknown;
}

export type SignupRequestStatus = 'pending' | 'approved' | 'rejected';

export interface SignupRequest {
  id: string;
  storeName: string;
  ownerEmail: string;
  contactPhone?: string;
  status: SignupRequestStatus;
  assignedPlan?: SubscriptionPlan;
  assignedStoreId?: string;
  note?: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface OwnerSecurityConfig {
  id: string;
  ownerUid: string;
  email: string;
  totpEnabled: boolean;
  totpSecret?: string;
  recoveryCodeHashes?: { salt: string; hash: string; used: boolean; usedAtMs?: number }[];
  recoverySetId?: string;
  usedRecoveryCount?: number;
  lastUsedTotpStep?: number;
  lastVerifiedAtMs?: number;
  lastAttemptAtMs?: number;
  failedAttempts: number;
  lockUntilMs: number;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface OwnerChangeLog {
  id: string;
  ownerUid: string;
  storeId?: string;
  action: string;
  severity: 'warning' | 'critical';
  entity: string;
  target: string;
  comment: string;
  beforeAfter?: string;
  actorEmail?: string;
  createdAt?: { seconds: number; nanoseconds: number } | unknown;
}

export type ApprovalActionType =
  | 'VOID'
  | 'DISCOUNT'
  | 'STOCK_ADJUSTMENT'
  | 'PRICE_OVERRIDE'
  | 'SUPPLIER_PAYMENT'
  | 'BATCH_IMPORT'
  | 'PURCHASE_RECEIVE'
  | 'STOCK_TRANSFER';

export type ApprovalStatus =
  | 'PENDING'
  | 'MODIFIED'
  | 'APPROVED'
  | 'REJECTED'
  | 'EXPIRED'
  | 'CANCELLED';

export type ApprovalMode = 'queue' | 'pin';

export type ApprovalEntityType =
  | 'sale'
  | 'cart'
  | 'inventory'
  | 'product'
  | 'supplier_payment'
  | 'batch_import'
  | 'purchase'
  | 'stock_transfer';

export type StockAdjustmentCategory =
  | 'damage'
  | 'write_off'
  | 'shrinkage'
  | 'recount'
  | 'bonus'
  | 'correction';

export interface ApprovalThresholdConfig {
  enabled: boolean;
  discountAutoApprovePct: number;
  stockAdjustQtyThreshold: number;
  stockAdjustValueThreshold: number;
  supplierPaymentApprovalThreshold?: number;
  voidAlwaysRequiresApproval: boolean;
  belowCostAlwaysRequiresApproval: boolean;
  wholesaleOverrideRequiresApproval: boolean;
  batchImportRequiresApproval?: boolean;
  purchaseReceiveRequiresApproval?: boolean;
  wholesaleMoqMinQty: number;
  requestTtlHours: number;
}

export interface ApprovalPolicy extends ApprovalThresholdConfig {
  branchOverrides?: Record<string, Partial<ApprovalThresholdConfig>>;
}

export interface ApprovalActor {
  userId: string;
  email: string;
  name: string;
  role: EffectiveRole;
}

export interface ApprovalRequest {
  id: string;
  ownerId: string;
  tenantId: string;
  branchId: string;
  actionType: ApprovalActionType;
  entityType: ApprovalEntityType;
  entityId: string;
  entityRef?: string;
  summary: string;
  payloadJson: string;
  reason: string;
  status: ApprovalStatus;
  approvalMode: ApprovalMode;
  makerUserId: string;
  makerEmail?: string;
  makerName: string;
  makerRole: EffectiveRole;
  checkerUserId?: string;
  checkerEmail?: string;
  checkerName?: string;
  checkerRole?: EffectiveRole;
  checkerNote?: string;
  idempotencyKey: string;
  createdAtMs: number;
  decidedAtMs?: number;
  executedAtMs?: number;
  expiresAtMs: number;
  executionError?: string;
  revision?: number;
  lastModifiedAtMs?: number;
  lastModifiedBy?: string;
  modificationNote?: string;
  revisionHistoryJson?: string;
  createdAt?: { seconds: number; nanoseconds: number } | unknown;
  updatedAt?: unknown;
}

export type AppRoute =
  | 'dashboard'
  | 'pos'
  | 'sales'
  | 'products'
  | 'inventory'
  | 'stock_transfers'
  | 'barcodes'
  | 'pricing'
  | 'purchases'
  | 'expenses'
  | 'shifts'
  | 'customers'
  | 'suppliers'
  | 'reports'
  | 'approvals'
  | 'import_backup'
  | 'users'
  | 'saas_admin'
  | 'audit'
  | 'billing_portal'
  | 'settings';

export type CustomerDisplayState = 'idle' | 'active' | 'completed';

export interface CustomerDisplayItem {
  productId: string;
  name: string;
  qty: number;
  unitPrice: number;
  discount: number;
  lineTotal: number;
}

export interface CustomerDisplaySnapshot {
  ownerId: string;
  terminalId: string;
  state: CustomerDisplayState;
  storeName: string;
  storeNameMm?: string;
  currency: CurrencyCode;
  pricingTier: PricingTier;
  items: CustomerDisplayItem[];
  subtotal: number;
  discountAmount: number;
  taxRate: number;
  taxAmount: number;
  grandTotal: number;
  paymentMethod?: PaymentMethod;
  cashReceived: number;
  changeDue: number;
  invoiceNo?: string;
  qrPayload?: string;
  footerText?: string;
  updatedAtMs: number;
}

export interface SessionSecurityPolicy {
  singleSessionEnabled: boolean;
  blockMultipleTabs: boolean;
  allowForceTakeover: boolean;
  idleTimeoutMinutes: number;
  warningBeforeLogoutMinutes: number;
  staleReleaseMinutes: number;
  heartbeatIntervalMinutes: number;
  lockOnWarning: boolean;
  showActiveDeviceDetails: boolean;
  enforceForOwners: boolean;
}

export interface UserSessionLock {
  userId: string;
  email?: string;
  sessionId: string;
  deviceLabel: string;
  browser?: string;
  os?: string;
  deviceType: 'desktop' | 'tablet' | 'mobile';
  loginAtMs: number;
  lastActivityAtMs: number;
  leaseExpiresAtMs: number;
  idleTimeoutMinutes: number;
  storeId?: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export type SessionLogoutReason =
  | 'manual'
  | 'idle_timeout'
  | 'session_revoked'
  | 'concurrent_blocked'
  | 'tab_duplicate';

export type StockTransferStatus =
  | 'draft'
  | 'pending_approval'
  | 'in_transit'
  | 'partially_received'
  | 'received'
  | 'cancelled';

export type StockTransferSyncState = 'synced' | 'pending' | 'conflict';

export interface TransferLotAllocation {
  lotId: string;
  batchNo?: string;
  mfgDate?: string;
  expiryDate?: string;
  unitCost: number;
  qty: number;
  receivedAtMs: number;
}

export interface StockTransferItem {
  id: string;
  ownerId: string;
  transferId: string;
  productId: string;
  sku: string;
  productName: string;
  unit: string;
  sourceLotId?: string;
  batchNo?: string;
  mfgDate?: string;
  expiryDate?: string;
  requestedQty: number;
  dispatchedQty: number;
  receivedQty: number;
  damagedQty: number;
  shortageQty: number;
  unitCostSnapshot: number;
  lineValueSnapshot: number;
  discrepancyNote?: string;
  lotAllocationsJson?: string;
  createdAtMs: number;
  updatedAtMs?: number;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface StockTransfer {
  id: string;
  ownerId: string;
  transferNo: string;
  sourceWarehouseId: string;
  sourceWarehouseName: string;
  destinationWarehouseId: string;
  destinationWarehouseName: string;
  status: StockTransferStatus;
  itemCount: number;
  totalRequestedQty: number;
  totalDispatchedQty: number;
  totalReceivedQty: number;
  totalDamagedQty: number;
  totalValueSnapshot: number;
  note?: string;
  discrepancySummary?: string;
  approvalRequestId?: string;
  makerUserId: string;
  makerEmail?: string;
  makerName: string;
  makerRole?: EffectiveRole;
  checkerUserId?: string;
  checkerEmail?: string;
  checkerName?: string;
  checkerRole?: EffectiveRole;
  adminOverride?: boolean;
  overrideReason?: string;
  dispatchedByEmail?: string;
  dispatchedAtMs?: number;
  receivedByEmail?: string;
  receivedByName?: string;
  receivedAtMs?: number;
  cancelledByEmail?: string;
  cancelReason?: string;
  cancelledAtMs?: number;
  version: number;
  idempotencyKey: string;
  syncState?: StockTransferSyncState;
  lastSyncedAtMs?: number;
  createdAtMs: number;
  updatedAtMs: number;
  createdAt?: { seconds: number; nanoseconds: number } | unknown;
  updatedAt?: unknown;
}

export interface TransferReceiveLine {
  itemId: string;
  productId: string;
  receivedQty: number;
  damagedQty: number;
  discrepancyNote?: string;
}

