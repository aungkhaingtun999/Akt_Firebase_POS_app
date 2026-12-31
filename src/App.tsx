/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { onAuthStateChanged, type User } from 'firebase/auth';
import {
  collection,
  doc,
  getDoc,
  getDocFromCache,
  limit,
  onSnapshot,
  orderBy,
  query,
  where,
} from 'firebase/firestore';
import {
  AlertTriangle,
  ArrowLeftRight,
  BarChart3,
  Building2,
  Clock,
  ClipboardList,
  CreditCard,
  DatabaseBackup,
  Eye,
  Keyboard,
  Layers,
  LayoutDashboard,
  Lock,
  LogOut,
  Menu,
  Package,
  ReceiptText,
  ScanBarcode,
  Settings,
  ShieldCheck,
  ShieldOff,
  ShoppingBag,
  ShoppingCart,
  Tag,
  Truck,
  UserCog,
  Users,
  Wallet,
  X,
} from 'lucide-react';
import { AppLockModal } from './components/AppLockModal';
import { AuthGate } from './components/AuthGate';
import { CriticalActionProvider } from './components/CriticalActionModal';
import { ErrorBoundary } from './components/ErrorBoundary';
import { IdleWarningModal } from './components/IdleWarningModal';
import { OperatorSwitchModal } from './components/OperatorSwitchModal';
import { OwnerTwoFactorGate } from './components/OwnerTwoFactorGate';
import { OfflineIndicator, PWAInstallButton } from './components/PWAInstallButton';
import { ReceiptModal } from './components/ReceiptModal';
import { SessionBlockedScreen } from './components/SessionBlockedScreen';
import { ShortcutHelpModal } from './components/ShortcutHelpModal';
import { SubscriptionLockScreen } from './components/SubscriptionLockScreen';
import { SyncStatusControl } from './components/SyncStatusControl';
import { useIdleSessionGuard } from './hooks/useIdleSessionGuard';
import {
  NAV_HOTKEY_BY_ROUTE,
  useCentralHotkeyHandler,
  withShortcutTooltip,
  type HotkeyHandlerMap,
} from './lib/hotkeys';
import {
  OperationType,
  auth,
  clearTwoFactorSessionFlags,
  db,
  handleFirestoreError,
  isSigningOut,
  logOut,
  registerBeforeSignOutHook,
  testConnection,
  trackFirestoreListener,
} from './lib/firebase';
import {
  DEFAULT_SESSION_POLICY,
  resolveSessionPolicy,
  setLogoutNotice,
} from './lib/sessionPolicy';
import {
  fetchHostCatalog,
  flushHostQueuedSalesToCloud,
  flushSecondaryPendingSales,
  getDeviceSyncMode,
  getLanHostBridge,
  getSecondaryConfig,
  loadCachedHostCatalog,
  loadSecondaryPendingSales,
  openLanEventStream,
  setDeviceSyncMode,
  type DeviceSyncMode,
  type LanCatalogSnapshot,
  type LanHostStatus,
  type LanScanBarcodeEvent,
  type SecondaryLanConfig,
} from './lib/lanSync';
import type { IncomingPhoneScan } from './lib/phoneScanner';
import { offlineQueue } from './lib/offlineQueue';
import { offlineStockCache } from './lib/offlineStockCache';
import { filterSameTenantDocs, isValidEntityId, setActiveTenantScope } from './lib/resilience';
import { syncConflictsStore } from './lib/syncConflicts';
import {
  clearWorkspaceCache,
  loadWorkspaceCache,
  saveWorkspaceCache,
  syncManager,
} from './lib/syncManager';
import { buildMakerActorId } from './lib/approvalPolicy';
import { summarizeExpiryAlerts } from './lib/expiry';
import { t } from './lib/i18n';
import { ReadOnlyProvider } from './lib/readOnly';
import {
  OWNER_PERMISSIONS,
  ROLE_DEFAULT_PERMISSIONS,
  ROLE_LABELS,
  canAccessRoute,
  getDefaultRoute,
  isManagerUpRole,
  isOwnerOrAdminRole,
  roleDefaultDiscountCap,
} from './lib/rbac';
import { isCacheAuthorizedForUser } from './lib/tenantEmail';
import {
  SAAS_PLANS,
  daysUntilExpiry,
  isLicenseBlocked,
  isPlatformAdminEmail,
  isTenantSyncAuthorized,
  mergeSaasPlans,
  verifyTenantAccess,
  type SaasPlanConfig,
} from './lib/saas';
import {
  buildLocalTrialSample,
  clearLocalTrialSample,
  ensureDefaultWarehouseIfMissing,
  ensureStoreExists,
  loadLocalTrialSample,
  saveLocalTrialSample,
  seedSampleData,
} from './services/erpService';
import {
  fetchOwnerSecurity,
  hasTwoFactorEnrollmentHint,
  sortOwnerLogsDesc,
} from './services/ownerGovernanceService';
import {
  ensureTenantTrialLicense,
  fetchOwnTenantEmailLock,
  fetchSignupRequestsFromServer,
  fetchTenantLicense,
  fetchTenantLicenseFromServer,
  findPreApprovedLicenseByEmail,
} from './services/saasService';
import {
  claimUserSession,
  fetchPlatformSessionPolicy,
  releaseUserSession,
  subscribeAllActiveUserSessions,
  subscribePlatformSessionPolicy,
  subscribeUserSession,
} from './services/sessionService';
import {
  subscribeTenantCommissionSettlements,
  subscribeTenantPayments,
} from './services/saasCommissionService';
import type { CommissionSettlementRecord } from './lib/platformRevenue';
import { fetchMyMemberRecord, fetchMyStoreInvites } from './services/userControlService';
import type {
  AppRoute,
  ApprovalActor,
  ApprovalRequest,
  AuditLog,
  CashDrawerTransaction,
  JournalEntry,
  Category,
  Customer,
  EffectiveRole,
  Expense,
  FifoLot,
  InventoryMovement,
  LanguageCode,
  OwnerChangeLog,
  OwnerSecurityConfig,
  PricingRule,
  Product,
  Purchase,
  Refund,
  RolePermissions,
  Sale,
  SessionSecurityPolicy,
  Shift,
  SignupRequest,
  StockTransfer,
  StoreInvite,
  StoreMember,
  StoreSettings,
  SubscriptionPlan,
  Supplier,
  SupplierPayment,
  SyncConflict,
  TenantLicense,
  TenantPayment,
  UserSessionLock,
  Warehouse,
} from './types/erp';
import { ApprovalsView } from './views/ApprovalsView';
import { AuditView } from './views/AuditView';
import { BarcodesView } from './views/BarcodesView';
import { BillingPortalView } from './views/BillingPortalView';
import { DashboardView } from './views/DashboardView';
import { CustomersView, SuppliersView } from './views/DirectoryView';
import { ExpensesView } from './views/ExpensesView';
import { ImportExportView } from './views/ImportExportView';
import { InventoryView } from './views/InventoryView';
import { PosView } from './views/PosView';
import { PricingView } from './views/PricingView';
import { ProductsView } from './views/ProductsView';
import { PurchasesView } from './views/PurchasesView';
import { ReportsView } from './views/ReportsView';
import { SaasAdminView } from './views/SaasAdminView';
import { SalesView } from './views/SalesView';
import { SettingsView } from './views/SettingsView';
import { ShiftsView } from './views/ShiftsView';
import { StockTransfersView } from './views/StockTransfersView';
import { UsersView } from './views/UsersView';

function NexoraWorkspace() {
  const [authReady, setAuthReady] = useState(false);
  const [user, setUser] = useState<User | null>(null);
  const [ownStoreId, setOwnStoreId] = useState<string | null>(null);
  const [ownStoreReady, setOwnStoreReady] = useState(false);
  const [activeStoreId, setActiveStoreId] = useState<string | null>(null);
  const [invites, setInvites] = useState<StoreInvite[]>([]);
  const [store, setStore] = useState<StoreSettings | null>(null);
  const [accessDeniedMsg, setAccessDeniedMsg] = useState<string | null>(null);
  const [accountRole, setAccountRole] = useState<EffectiveRole>('owner');
  const [accountMember, setAccountMember] = useState<StoreMember | null>(null);
  const [activeOperator, setActiveOperator] = useState<StoreMember | null>(null);
  const [switchModalOpen, setSwitchModalOpen] = useState(false);

  const [route, setRoute] = useState<AppRoute>('dashboard');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [lang, setLang] = useState<LanguageCode>('en');
  const [receiptSale, setReceiptSale] = useState<Sale | null>(null);
  const [shortcutHelpOpen, setShortcutHelpOpen] = useState(false);
  const [isLocked, setIsLocked] = useState(false);
  const posHotkeysRef = useRef<HotkeyHandlerMap>({});
  const lastSaleRef = useRef<Sale | null>(null);
  const globalHotkeyHandlersRef = useRef<HotkeyHandlerMap>({});

  const [categories, setCategories] = useState<Category[]>([]);
  const [warehouses, setWarehouses] = useState<Warehouse[]>([]);
  const [warehousesLoaded, setWarehousesLoaded] = useState(false);
  const defaultWhAttemptedRef = useRef<Set<string>>(new Set());
  const [products, setProducts] = useState<Product[]>([]);
  const [fifoLots, setFifoLots] = useState<FifoLot[]>([]);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [suppliers, setSuppliers] = useState<Supplier[]>([]);
  const [sales, setSales] = useState<Sale[]>([]);
  const [purchases, setPurchases] = useState<Purchase[]>([]);
  const [refunds, setRefunds] = useState<Refund[]>([]);
  const [movements, setMovements] = useState<InventoryMovement[]>([]);
  const [auditLogs, setAuditLogs] = useState<AuditLog[]>([]);
  const [pricingRules, setPricingRules] = useState<PricingRule[]>([]);
  const [expenses, setExpenses] = useState<Expense[]>([]);
  const [shifts, setShifts] = useState<Shift[]>([]);
  const [supplierPayments, setSupplierPayments] = useState<SupplierPayment[]>([]);
  const [cashDrawerTransactions, setCashDrawerTransactions] = useState<CashDrawerTransaction[]>([]);
  const [journalEntries, setJournalEntries] = useState<JournalEntry[]>([]);
  const [approvalRequests, setApprovalRequests] = useState<ApprovalRequest[]>([]);
  const [stockTransfers, setStockTransfers] = useState<StockTransfer[]>([]);
  const [cloudSyncConflicts, setCloudSyncConflicts] = useState<SyncConflict[]>([]);
  const [stockCacheTick, setStockCacheTick] = useState(0);
  const [conflictStoreTick, setConflictStoreTick] = useState(0);
  const [salesInitialTab, setSalesInitialTab] = useState<'history' | 'conflicts'>('history');
  const [members, setMembers] = useState<StoreMember[]>([]);
  const [storeLicense, setStoreLicense] = useState<TenantLicense | null>(null);
  const [licenseCheckTick, setLicenseCheckTick] = useState(0);
  const [allLicenses, setAllLicenses] = useState<TenantLicense[]>([]);
  const [allPayments, setAllPayments] = useState<TenantPayment[]>([]);
  const [tenantOwnPayments, setTenantOwnPayments] = useState<TenantPayment[]>([]);
  const [tenantCommissionSettlements, setTenantCommissionSettlements] = useState<CommissionSettlementRecord[]>([]);
  const [signupRequests, setSignupRequests] = useState<SignupRequest[]>([]);
  const [ownerSecurity, setOwnerSecurity] = useState<OwnerSecurityConfig | null>(null);
  const [ownerSecurityReady, setOwnerSecurityReady] = useState(false);
  const [ownerSecurityError, setOwnerSecurityError] = useState<string | null>(null);
  const [ownerSecurityRetryTick, setOwnerSecurityRetryTick] = useState(0);
  const [twoFactorVerified, setTwoFactorVerified] = useState(false);
  const [enroll2FAOpen, setEnroll2FAOpen] = useState(false);
  const [twoFaBannerDismissed, setTwoFaBannerDismissed] = useState(false);
  const [expiryBannerDismissed, setExpiryBannerDismissed] = useState(false);
  const [ownerChangeLogs, setOwnerChangeLogs] = useState<OwnerChangeLog[]>([]);
  const [planConfigs, setPlanConfigs] = useState<Record<SubscriptionPlan, SaasPlanConfig>>(() =>
    mergeSaasPlans(),
  );
  const [localSampleMode, setLocalSampleMode] = useState(false);
  const [sessionCheckState, setSessionCheckState] = useState<
    'idle' | 'checking' | 'allowed' | 'blocked' | 'tab_blocked'
  >('idle');
  const [activeSession, setActiveSession] = useState<UserSessionLock | null>(null);
  const [blockingSession, setBlockingSession] = useState<UserSessionLock | null>(null);
  const [platformSessionPolicy, setPlatformSessionPolicy] = useState<SessionSecurityPolicy>(
    () => DEFAULT_SESSION_POLICY,
  );
  const [activeUserSessions, setActiveUserSessions] = useState<UserSessionLock[]>([]);
  const [sessionRetryTick, setSessionRetryTick] = useState(0);
  const [lanMode, setLanMode] = useState<DeviceSyncMode>(() => getDeviceSyncMode());
  const [lanHostStatus, setLanHostStatus] = useState<LanHostStatus | null>(null);
  const [incomingLanScan, setIncomingLanScan] = useState<IncomingPhoneScan | null>(null);
  const [secondaryLanConfig, setSecondaryLanConfig] = useState<SecondaryLanConfig | null>(() =>
    getSecondaryConfig(),
  );
  const [secondaryLanConnected, setSecondaryLanConnected] = useState(false);
  const [secondaryPendingCount, setSecondaryPendingCount] = useState(
    () => loadSecondaryPendingSales().length,
  );
  const [secondaryHostCatalog, setSecondaryHostCatalog] = useState<LanCatalogSnapshot | null>(
    () => loadCachedHostCatalog()?.catalog ?? null,
  );
  const hostFlushingRef = useRef(false);

  useEffect(() => {
    void testConnection();
    const unsub = onAuthStateChanged(auth, (currentUser) => {
      setUser(currentUser);
      setAuthReady(true);
      if (currentUser) {
        setOwnStoreReady(false);
        setActiveOperator(null);
        // Reset sync gate before verifying the newly signed-in user's license
        syncManager.setSyncAuthorized(true);
      } else {
        setOwnStoreId(null);
        setOwnStoreReady(false);
        setActiveStoreId(null);
        setActiveTenantScope(null);
        offlineQueue.setActiveStore(null);
        setCloudSyncConflicts([]);
        setStore(null);
        setStoreLicense(null);
        setInvites([]);
        setAccountMember(null);
        setActiveOperator(null);
        setAccessDeniedMsg(null);
        setOwnerSecurity(null);
        setOwnerSecurityReady(false);
        setTwoFactorVerified(false);
        setEnroll2FAOpen(false);
        setOwnerChangeLogs([]);
        setPlanConfigs(mergeSaasPlans());
        setLocalSampleMode(false);
        setSessionCheckState('idle');
        setActiveSession(null);
        setBlockingSession(null);
        setPlatformSessionPolicy(DEFAULT_SESSION_POLICY);
        setActiveUserSessions([]);
        registerBeforeSignOutHook(null);
        clearTwoFactorSessionFlags();
        syncManager.setSyncAuthorized(true, null, { skipNetwork: true });
        syncManager.clearCollectionMeta();
        clearWorkspaceCache();
      }
    });
    return unsub;
  }, []);

  // Discover invited stores when signed in
  const userEmail = user?.email ?? '';
  const uid = user?.uid ?? '';
  const isPlatformAdmin = isPlatformAdminEmail(userEmail);
  // Temporary Main-only recovery: bind the fallback to a verified Google identity
  // for the exact Platform Admin email. Firebase Auth supplies the UID for this session.
  const isVerifiedPlatformAdminIdentity =
    isPlatformAdmin &&
    Boolean(uid) &&
    user?.emailVerified === true &&
    user.providerData.some((provider) => provider.providerId === 'google.com');
  const isOwnerReadOnly = isPlatformAdmin;
  const isSyncAuthorized = isTenantSyncAuthorized(storeLicense, userEmail);
  const [checkingSyncAuth, setCheckingSyncAuth] = useState(false);

  // Resolve the signed-in owner's store ID (supports pre-approved auto-generated store IDs)
  useEffect(() => {
    if (!authReady || !uid) return;
    let active = true;
    const resolveOwnStore = async () => {
      try {
        if (isPlatformAdmin) {
          if (!active) return;
          setOwnStoreId(uid);
          setActiveStoreId((prev) => prev || uid);
          setOwnStoreReady(true);
          return;
        }
        const [preApproved, emailLock] = userEmail
          ? await Promise.all([
              findPreApprovedLicenseByEmail(userEmail),
              fetchOwnTenantEmailLock(userEmail),
            ])
          : [null, null];
        if (!active) return;
        const lockIndicatesDeletedOrOrphaned =
          Boolean(emailLock) &&
          (emailLock!.status === 'deleted' || !preApproved || preApproved.status === 'deleted');
        if (lockIndicatesDeletedOrOrphaned) {
          clearWorkspaceCache();
          if (emailLock?.storeId) {
            offlineStockCache.clearStore(emailLock.storeId);
            clearLocalTrialSample(emailLock.storeId);
          }
          if (preApproved?.storeId) {
            offlineStockCache.clearStore(preApproved.storeId);
            clearLocalTrialSample(preApproved.storeId);
          }
          setStoreLicense(preApproved);
          setLogoutNotice(
            'session_revoked',
            lang === 'my'
              ? 'ဤဆိုင်အကောင့်ကို ဖျက်သိမ်းပြီး ဝင်ရောက်ခွင့် ပိတ်ထားပါသည်။'
              : 'This store account has been deleted and all access has been revoked.',
          );
          registerBeforeSignOutHook(null);
          void logOut();
          return;
        }
        const cachedWs = loadWorkspaceCache(uid);
        const cacheCheck = isCacheAuthorizedForUser(cachedWs, userEmail);
        if (cacheCheck.reason === 'deleted') {
          clearWorkspaceCache();
          if (cachedWs?.storeId) {
            offlineStockCache.clearStore(cachedWs.storeId);
            clearLocalTrialSample(cachedWs.storeId);
          }
          setLogoutNotice(
            'session_revoked',
            lang === 'my'
              ? 'ဤဆိုင်အကောင့်ကို ဖျက်သိမ်းပြီး ဝင်ရောက်ခွင့် ပိတ်ထားပါသည်။'
              : 'This store account has been deleted and access has been revoked.',
          );
          registerBeforeSignOutHook(null);
          void logOut();
          return;
        }
        const cachedMatchesUser = cacheCheck.allowed && Boolean(cachedWs);
        const resolvedId =
          preApproved?.storeId ||
          (cachedMatchesUser && cachedWs ? cachedWs.storeId : uid);
        if (preApproved) {
          const access = verifyTenantAccess(preApproved, {
            userEmail,
            allowTrial: true,
          });
          if (!access.allowed && (access.reasonCode === 'deleted' || access.reasonCode === 'missing')) {
            clearWorkspaceCache();
            offlineStockCache.clearStore(preApproved.storeId);
            clearLocalTrialSample(preApproved.storeId);
            setStoreLicense(preApproved);
            setLogoutNotice(
              'session_revoked',
              lang === 'my'
                ? 'ဤဆိုင်အကောင့်ကို ဖျက်သိမ်းပြီး ဝင်ရောက်ခွင့် ပိတ်ထားပါသည်။'
                : access.message || 'This store account has been deleted and access has been revoked.',
            );
            registerBeforeSignOutHook(null);
            void logOut();
            return;
          }
          setStoreLicense(preApproved);
        } else if (cachedMatchesUser && cachedWs?.license) {
          setStoreLicense(cachedWs.license);
        }
        setOwnStoreId(resolvedId);
        const rawUrlStore = new URLSearchParams(window.location.search).get('store');
        const urlStore = rawUrlStore && isValidEntityId(rawUrlStore) ? rawUrlStore : null;
        setActiveStoreId((prev) => {
          if (urlStore && prev === urlStore) return prev;
          return resolvedId;
        });
        setOwnStoreReady(true);
      } catch {
        if (!active) return;
        const cachedWs = loadWorkspaceCache(uid);
        const cacheCheck = isCacheAuthorizedForUser(cachedWs, userEmail);
        if (cacheCheck.reason === 'deleted') {
          clearWorkspaceCache();
          if (cachedWs?.storeId) offlineStockCache.clearStore(cachedWs.storeId);
          setLogoutNotice(
            'session_revoked',
            'This store account has been deleted and access has been revoked.',
          );
          registerBeforeSignOutHook(null);
          void logOut();
          return;
        }
        const fallbackId =
          cacheCheck.allowed && cachedWs ? cachedWs.storeId : uid;
        setOwnStoreId(fallbackId);
        setActiveStoreId((prev) => prev || fallbackId);
        setOwnStoreReady(true);
      }
    };
    void resolveOwnStore();
    return () => {
      active = false;
    };
  }, [authReady, uid, userEmail, isPlatformAdmin, licenseCheckTick]);

  useEffect(() => {
    if (!authReady || !uid || !userEmail) return;
    let active = true;
    fetchMyStoreInvites(userEmail).then((list) => {
      if (!active) return;
      const verifiedInvites = list.filter(
        (inv) => isValidEntityId(inv.storeId) && inv.ownerId === inv.storeId,
      );
      setInvites(verifiedInvites);
      const rawUrlStore = new URLSearchParams(window.location.search).get('store');
      const urlStore = rawUrlStore && isValidEntityId(rawUrlStore) ? rawUrlStore : null;
      if (urlStore && verifiedInvites.some((inv) => inv.storeId === urlStore && inv.status === 'active')) {
        setActiveStoreId(urlStore);
      }
    });
    return () => {
      active = false;
    };
  }, [authReady, uid, userEmail]);

  // Load Owner-only 2FA security configuration (fail-closed, bound to UID + sign-in timestamp)
  useEffect(() => {
    if (!authReady || !uid) {
      setOwnerSecurity(null);
      setOwnerSecurityReady(false);
      setOwnerSecurityError(null);
      setTwoFactorVerified(false);
      return;
    }
    let active = true;
    setOwnerSecurityReady(false);
    setOwnerSecurityError(null);
    const signInStamp = user?.metadata?.lastSignInTime ?? '';
    const sessionKey = `akt_ass_2fa_ok_${uid}_${signInStamp}`;
    const hasSessionVerified = () => {
      try {
        return sessionStorage.getItem(sessionKey) === '1';
      } catch {
        return false;
      }
    };
    const guardTimer = setTimeout(() => {
      if (!active) return;
      if (isVerifiedPlatformAdminIdentity) {
        // Temporary recovery only when the Owner security service is unreachable.
        // Keep normal 2FA enforcement whenever a security config is successfully returned.
        setOwnerSecurity(null);
        setOwnerSecurityError(null);
        setOwnerSecurityReady(true);
        setTwoFactorVerified(true);
        return;
      }
      if (hasTwoFactorEnrollmentHint(uid) && !hasSessionVerified()) {
        setOwnerSecurityError('Timed out while verifying your Two-Factor Authentication status. Please retry.');
        setOwnerSecurityReady(true);
        setTwoFactorVerified(false);
      } else {
        setOwnerSecurityError('Could not confirm security status with the server. Please retry.');
        setOwnerSecurityReady(true);
        setTwoFactorVerified(false);
      }
    }, 6500);
    fetchOwnerSecurity(uid)
      .then((cfg) => {
        if (!active) return;
        clearTimeout(guardTimer);
        setOwnerSecurity(cfg);
        setOwnerSecurityError(null);
        setOwnerSecurityReady(true);
        if (!cfg?.totpEnabled || hasSessionVerified()) {
          setTwoFactorVerified(true);
        } else {
          setTwoFactorVerified(false);
        }
      })
      .catch(() => {
        if (!active) return;
        clearTimeout(guardTimer);
        // Temporary Main-only recovery for the verified Platform Admin Google identity.
        // Other users remain fail-closed; successful 2FA config reads still enforce normal 2FA.
        setOwnerSecurity(null);
        if (isVerifiedPlatformAdminIdentity) {
          setOwnerSecurityError(null);
          setOwnerSecurityReady(true);
          setTwoFactorVerified(true);
          return;
        }
        setOwnerSecurityError(
          hasTwoFactorEnrollmentHint(uid)
            ? 'Two-Factor Authentication is enabled for this account, but verification servers could not be reached. Please reconnect and retry.'
            : 'Could not verify your account security status right now. Please reconnect and retry.',
        );
        setOwnerSecurityReady(true);
        setTwoFactorVerified(false);
      });
    return () => {
      active = false;
      clearTimeout(guardTimer);
    };
  }, [authReady, uid, user?.metadata?.lastSignInTime, isVerifiedPlatformAdminIdentity, ownerSecurityRetryTick]);

  // Immutable Owner Change Governance Logs (client-sorted to avoid composite index)
  useEffect(() => {
    if (!authReady || !uid || !twoFactorVerified) {
      setOwnerChangeLogs([]);
      return;
    }
    const q = query(
      collection(db, 'ownerChangeLogs'),
      where('ownerUid', '==', uid),
      limit(150),
    );
    const unsub = trackFirestoreListener(
      onSnapshot(
        q,
        { includeMetadataChanges: true },
        (snap) => {
          const list = snap.docs.map(
            (d) => ({ id: d.id, ...(d.data() as Omit<OwnerChangeLog, 'id'>) }),
          );
          setOwnerChangeLogs(sortOwnerLogsDesc(list));
        },
        (err) => {
          if (isSigningOut() || !auth.currentUser) return;
          console.warn('Could not load ownerChangeLogs:', err);
        },
      ),
    );
    return unsub;
  }, [authReady, uid, twoFactorVerified]);

  // Live customizable SaaS pricing plans (readable by signed-in users, editable only by Platform Admin)
  useEffect(() => {
    if (!authReady || !uid) {
      setPlanConfigs(mergeSaasPlans());
      return;
    }
    const unsub = trackFirestoreListener(
      onSnapshot(
        query(collection(db, 'saasPlans'), limit(10)),
        (snap) => {
          const overrides: Partial<Record<SubscriptionPlan, Partial<SaasPlanConfig>>> = {};
          for (const d of snap.docs) {
            const id = d.id as SubscriptionPlan;
            if (id in SAAS_PLANS) {
              overrides[id] = d.data() as Partial<SaasPlanConfig>;
            }
          }
          setPlanConfigs(mergeSaasPlans(overrides));
        },
        (err) => {
          if (isSigningOut() || !auth.currentUser) return;
          console.warn('Could not load saasPlans:', err);
        },
      ),
    );
    return unsub;
  }, [authReady, uid]);

  // Platform Landlord Admin real-time tenant, request & payment feeds (only after 2FA passes)
  useEffect(() => {
    if (!authReady || !uid || !isPlatformAdmin || !ownerSecurityReady || !twoFactorVerified) {
      setAllLicenses([]);
      setAllPayments([]);
      setSignupRequests([]);
      return;
    }
    const uLic = trackFirestoreListener(
      onSnapshot(
        query(collection(db, 'tenantLicenses'), limit(300)),
        (snap) => {
          setAllLicenses(
            snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<TenantLicense, 'id'>) })),
          );
        },
        (err) => {
          if (isSigningOut() || !auth.currentUser) return;
          handleFirestoreError(err, OperationType.LIST, 'tenantLicenses');
        },
      ),
    );
    const uPay = trackFirestoreListener(
      onSnapshot(
        query(collection(db, 'tenantPayments'), orderBy('createdAt', 'desc'), limit(200)),
        (snap) => {
          setAllPayments(
            snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<TenantPayment, 'id'>) })),
          );
        },
        (err) => {
          if (isSigningOut() || !auth.currentUser) return;
          handleFirestoreError(err, OperationType.LIST, 'tenantPayments');
        },
      ),
    );
    const uReq = trackFirestoreListener(
      onSnapshot(
        query(collection(db, 'signupRequests'), orderBy('createdAt', 'desc'), limit(200)),
        (snap) => {
          setSignupRequests(
            snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<SignupRequest, 'id'>) })),
          );
        },
        (err) => {
          if (isSigningOut() || !auth.currentUser) return;
          console.warn('Could not load signupRequests:', err);
        },
      ),
    );
    const uSess = trackFirestoreListener(
      subscribeAllActiveUserSessions((list) => setActiveUserSessions(list)),
    );
    return () => {
      uLic();
      uPay();
      uReq();
      uSess();
    };
  }, [authReady, uid, isPlatformAdmin, ownerSecurityReady, twoFactorVerified]);

  // Reset live active session list when signing out or not platform admin
  useEffect(() => {
    if (!authReady || !uid || !isPlatformAdmin || !ownerSecurityReady || !twoFactorVerified) {
      setActiveUserSessions([]);
    }
  }, [authReady, uid, isPlatformAdmin, ownerSecurityReady, twoFactorVerified]);

  // Live App Owner-managed global session policy (/platformSettings/sessionPolicy)
  // Readable by all signed-in users so updates apply immediately; writable ONLY by Platform Admin.
  useEffect(() => {
    if (!authReady || !uid) {
      setPlatformSessionPolicy(DEFAULT_SESSION_POLICY);
      return;
    }
    const unsub = subscribePlatformSessionPolicy((raw) => {
      setPlatformSessionPolicy(resolveSessionPolicy(raw));
    });
    return unsub;
  }, [authReady, uid]);

  // Enforce Single Active Session Lock BEFORE attaching heavy store listeners
  useEffect(() => {
    if (!authReady || !uid || !ownStoreReady || !activeStoreId || !ownerSecurityReady || !twoFactorVerified) {
      setSessionCheckState('idle');
      setActiveSession(null);
      setBlockingSession(null);
      return;
    }

    let active = true;
    let tabChannel: BroadcastChannel | null = null;
    setSessionCheckState('checking');
    setBlockingSession(null);

    const runSessionClaim = async () => {
      try {
        const rawPolicy = await fetchPlatformSessionPolicy();
        if (!active) return;
        const policy = resolveSessionPolicy(rawPolicy);
        setPlatformSessionPolicy(policy);

        // Optional Strict Single-Tab Mode inside the same browser
        if (policy.blockMultipleTabs && typeof BroadcastChannel !== 'undefined') {
          const channelName = `akt_ass_tab_${uid}`;
          const myTabId = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
          let duplicateDetected = false;
          tabChannel = new BroadcastChannel(channelName);
          tabChannel.onmessage = (ev) => {
            const msg = ev.data as { type?: string; tabId?: string } | null;
            if (!msg || msg.tabId === myTabId) return;
            if (msg.type === 'ping') {
              tabChannel?.postMessage({ type: 'pong', tabId: myTabId });
            } else if (msg.type === 'pong') {
              duplicateDetected = true;
            }
          };
          tabChannel.postMessage({ type: 'ping', tabId: myTabId });
          await new Promise((r) => setTimeout(r, 180));
          if (!active) return;
          if (duplicateDetected) {
            setSessionCheckState('tab_blocked');
            return;
          }
        }

        const result = await claimUserSession({
          uid,
          email: userEmail,
          storeId: activeStoreId,
          policy,
        });
        if (!active) return;

        if (result.status === 'blocked') {
          // Do NOT clear the other device's lock if this user logs out from the blocked screen
          registerBeforeSignOutHook(null);
          setActiveSession(null);
          setBlockingSession(result.activeSession);
          setSessionCheckState('blocked');
          return;
        }

        setActiveSession(result.session);
        setBlockingSession(null);
        setSessionCheckState('allowed');
        registerBeforeSignOutHook(() => releaseUserSession(uid, result.session.sessionId));
      } catch (err) {
        console.warn('Session claim check error (allowing fallback):', err);
        if (!active) return;
        setSessionCheckState('allowed');
      }
    };

    void runSessionClaim();
    return () => {
      active = false;
      tabChannel?.close();
    };
  }, [authReady, uid, userEmail, ownStoreReady, activeStoreId, ownerSecurityReady, twoFactorVerified, sessionRetryTick]);

  // Listen for remote takeover, admin force-release, or store-delete revocation
  useEffect(() => {
    if (sessionCheckState !== 'allowed' || !uid || !activeSession?.sessionId) return;
    const mySid = activeSession.sessionId;
    let sawRemoteSession = false;
    const unsub = subscribeUserSession(uid, (remote) => {
      if (isSigningOut() || !auth.currentUser) return;
      if (remote && remote.sessionId === mySid) {
        sawRemoteSession = true;
        return;
      }
      if (remote && remote.sessionId && remote.sessionId !== mySid) {
        setLogoutNotice(
          'session_revoked',
          lang === 'my'
            ? 'သင့်အကောင့်ကို အခြားစက်မှ အတင်းဝင်ရောက်လိုက်သဖြင့် ဤစက်မှ Logout ထွက်သွားပါသည်။'
            : `Your account was signed in on another device (${remote.deviceLabel || 'unknown'}).`,
        );
        registerBeforeSignOutHook(null);
        void logOut();
        return;
      }
      if (!remote && sawRemoteSession) {
        setLogoutNotice(
          'session_revoked',
          lang === 'my'
            ? 'သင့်ဝင်ရောက်ခွင့် Session ကို Admin မှ ပယ်ဖျက်လိုက်သဖြင့် Logout ထွက်သွားပါသည်။'
            : 'Your active session was revoked by the platform administrator.',
        );
        registerBeforeSignOutHook(null);
        void logOut();
      }
    });
    return unsub;
  }, [sessionCheckState, uid, activeSession?.sessionId, lang]);

  // Real-time tenant license guard: immediately lock or sign out deleted/revoked stores
  useEffect(() => {
    if (!authReady || !uid || !activeStoreId || isPlatformAdmin) return;
    let sawLicenseDoc = false;
    const unsub = trackFirestoreListener(
      onSnapshot(
        doc(db, 'tenantLicenses', activeStoreId),
        (snap) => {
          if (isSigningOut() || !auth.currentUser) return;
          if (!snap.exists()) {
            if (sawLicenseDoc) {
              clearWorkspaceCache();
              setLogoutNotice(
                'session_revoked',
                lang === 'my'
                  ? 'ဤဆိုင်လိုင်စင်ကို ဖယ်ရှားလိုက်သဖြင့် Logout ထွက်သွားပါသည်။'
                  : 'This store account no longer exists or has been removed by the platform administrator.',
              );
              registerBeforeSignOutHook(null);
              void logOut();
            }
            return;
          }
          sawLicenseDoc = true;
          const liveLic = {
            id: snap.id,
            ...(snap.data() as Omit<TenantLicense, 'id'>),
          };
          setStoreLicense(liveLic);
          if (liveLic.status === 'deleted') {
            clearWorkspaceCache();
            setLogoutNotice(
              'session_revoked',
              lang === 'my'
                ? 'ဤဆိုင်အကောင့်ကို ဖျက်သိမ်းပြီး ဝင်ရောက်ခွင့် ပိတ်ထားပါသည်။'
                : 'This store account has been deleted and all access has been revoked.',
            );
            registerBeforeSignOutHook(null);
            void logOut();
          }
        },
        (err) => {
          if (isSigningOut() || !auth.currentUser) return;
          console.warn('Live tenant license guard warning:', err);
        },
      ),
    );
    return unsub;
  }, [authReady, uid, activeStoreId, isPlatformAdmin, lang]);

  // Load store + verify membership role before attaching collection listeners
  useEffect(() => {
    if (
      !authReady ||
      !uid ||
      !ownStoreReady ||
      !activeStoreId ||
      !ownerSecurityReady ||
      !twoFactorVerified ||
      sessionCheckState !== 'allowed'
    ) {
      setStore(null);
      return;
    }

    setActiveTenantScope(activeStoreId && isValidEntityId(activeStoreId) ? activeStoreId : null);
    offlineQueue.setActiveStore(activeStoreId && isValidEntityId(activeStoreId) ? activeStoreId : null);
    let active = true;
    let unsubscribers: (() => void)[] = [];
    setStore(null);
    setAccessDeniedMsg(null);
    setActiveOperator(null);
    setMembers([]);
    setApprovalRequests([]);
    setStockTransfers([]);
    setCloudSyncConflicts([]);
    setSupplierPayments([]);
    setCashDrawerTransactions([]);
    setJournalEntries([]);
    setExpenses([]);
    setAuditLogs([]);
    setWarehousesLoaded(false);

    const attachListeners = (storeId: string, role: EffectiveRole) => {
      const listen = <T,>(
        subName: string,
        setter: (items: T[]) => void,
        maxDocs: number,
        orderField?: string,
      ) => {
        const path = `stores/${storeId}/${subName}`;
        const baseRef = collection(db, 'stores', storeId, subName);
        const q = orderField
          ? query(baseRef, orderBy(orderField, 'desc'), limit(maxDocs))
          : query(baseRef, limit(maxDocs));
        const u = trackFirestoreListener(
          onSnapshot(
            q,
            { includeMetadataChanges: true },
            (snap) => {
              syncManager.reportCollectionMeta(
                `${storeId}/${subName}`,
                snap.metadata.hasPendingWrites,
                snap.metadata.fromCache,
              );
              const mapped = snap.docs.map((d) => ({
                id: d.id,
                ...d.data(),
              })) as Array<{ id: string; ownerId?: unknown }>;
              setter(filterSameTenantDocs(storeId, mapped) as unknown as T[]);
            },
            (error) => {
              if (isSigningOut() || !auth.currentUser) return;
              handleFirestoreError(error, OperationType.LIST, path);
            },
          ),
        );
        unsubscribers.push(u);
      };

      listen<Category>('categories', setCategories, 100);
      {
        const whPath = `stores/${storeId}/warehouses`;
        const whQuery = query(collection(db, 'stores', storeId, 'warehouses'), limit(50));
        const uWh = trackFirestoreListener(
          onSnapshot(
            whQuery,
            { includeMetadataChanges: true },
            (snap) => {
              syncManager.reportCollectionMeta(
                `${storeId}/warehouses`,
                snap.metadata.hasPendingWrites,
                snap.metadata.fromCache,
              );
              const mapped = snap.docs.map((d) => ({
                id: d.id,
                ...d.data(),
              })) as Array<{ id: string; ownerId?: unknown }>;
              const scoped = filterSameTenantDocs(storeId, mapped) as unknown as Warehouse[];
              setWarehouses(scoped);
              if (!snap.metadata.fromCache || scoped.length > 0) {
                setWarehousesLoaded(true);
              }
              if (
                !snap.metadata.fromCache &&
                scoped.length === 0 &&
                !isPlatformAdmin &&
                isOwnerOrAdminRole(role) &&
                !defaultWhAttemptedRef.current.has(storeId)
              ) {
                if (mapped.length > 0) {
                  console.warn(
                    `[warehouses] ${mapped.length} doc(s) filtered out due to missing/mismatched ownerId for ${storeId}`,
                  );
                }
                defaultWhAttemptedRef.current.add(storeId);
                void ensureDefaultWarehouseIfMissing(storeId);
              }
            },
            (error) => {
              if (isSigningOut() || !auth.currentUser) return;
              handleFirestoreError(error, OperationType.LIST, whPath);
            },
          ),
        );
        unsubscribers.push(uWh);
      }
      listen<Product>('products', setProducts, 300);
      listen<FifoLot>('fifoLots', setFifoLots, 400);
      listen<Customer>('customers', setCustomers, 200);
      listen<Supplier>('suppliers', setSuppliers, 200);
      listen<Sale>('sales', setSales, 200, 'createdAt');
      listen<Purchase>('purchases', setPurchases, 150, 'createdAt');
      listen<Refund>('refunds', setRefunds, 150, 'createdAt');
      listen<InventoryMovement>('inventoryMovements', setMovements, 200, 'createdAt');
      listen<PricingRule>('pricingRules', setPricingRules, 150);
      listen<Shift>('shifts', setShifts, 100);
      listen<SupplierPayment>('supplierPayments', setSupplierPayments, 200, 'createdAt');
      listen<CashDrawerTransaction>('cashDrawerTransactions', setCashDrawerTransactions, 250, 'createdAt');
      listen<ApprovalRequest>('approvalRequests', setApprovalRequests, 200, 'createdAt');
      listen<StockTransfer>('stockTransfers', setStockTransfers, 200, 'createdAtMs');
      listen<SyncConflict>('syncConflicts', setCloudSyncConflicts, 150, 'createdAt');

      if (isManagerUpRole(role) || isPlatformAdmin) {
        listen<Expense>('expenses', setExpenses, 200);
        listen<AuditLog>('auditLogs', setAuditLogs, 200, 'createdAt');
        listen<JournalEntry>('journalEntries', setJournalEntries, 300, 'createdAt');
      }
      if (isOwnerOrAdminRole(role) || isPlatformAdmin) {
        listen<StoreMember>('members', setMembers, 100);
      }
    };

    const bootstrap = async () => {
      try {
        const myStoreId = ownStoreId || uid;
        if (activeStoreId === myStoreId) {
          // Check license AND canonical tenantEmails lock first so deleted/unapproved accounts fail closed
          const cachedWsForBootstrap = isPlatformAdmin
            ? null
            : loadWorkspaceCache(uid, activeStoreId);
          const isBrowserOnline = typeof navigator === 'undefined' || navigator.onLine !== false;
          const ownEmailLock =
            !isPlatformAdmin && userEmail ? await fetchOwnTenantEmailLock(userEmail) : null;
          if (!active) return;

          const lic = isPlatformAdmin
            ? null
            : (await findPreApprovedLicenseByEmail(userEmail)) ??
              (await syncManager
                .runWithTemporaryNetwork(() => fetchTenantLicenseFromServer(activeStoreId))
                .catch(() => null)) ??
              (ownEmailLock
                ? null
                : await ensureTenantTrialLicense({
                    storeId: activeStoreId,
                    storeName: user?.displayName ? `${user.displayName} Store` : 'Akt_A_SS Store',
                    ownerEmail: userEmail,
                  })) ??
              (!isBrowserOnline &&
              cachedWsForBootstrap &&
              isCacheAuthorizedForUser(cachedWsForBootstrap, userEmail).allowed
                ? cachedWsForBootstrap.license
                : null);
          if (!active) return;

          const deletedByLock =
            !isPlatformAdmin &&
            Boolean(ownEmailLock) &&
            (ownEmailLock!.status === 'deleted' || !lic || lic.status === 'deleted');
          const deletedByLicense =
            !isPlatformAdmin &&
            Boolean(lic) &&
            !verifyTenantAccess(lic, { userEmail, allowTrial: true }).allowed &&
            verifyTenantAccess(lic, { userEmail, allowTrial: true }).reasonCode === 'deleted';

          if (deletedByLock || deletedByLicense) {
            clearWorkspaceCache();
            offlineStockCache.clearStore(activeStoreId);
            clearLocalTrialSample(activeStoreId);
            if (ownEmailLock?.storeId) {
              offlineStockCache.clearStore(ownEmailLock.storeId);
              clearLocalTrialSample(ownEmailLock.storeId);
            }
            setStoreLicense(lic);
            setLogoutNotice(
              'session_revoked',
              lang === 'my'
                ? 'ဤဆိုင်အကောင့်ကို ဖျက်သိမ်းပြီး ဝင်ရောက်ခွင့် ပိတ်ထားပါသည်။'
                : 'This store account has been deleted and all access has been revoked.',
            );
            registerBeforeSignOutHook(null);
            void logOut();
            return;
          }

          // FAIL CLOSED: Non-admin owners with NO active server license cannot enter Local-Only Mode POS/Reports
          if (!isPlatformAdmin && !lic) {
            clearWorkspaceCache();
            offlineStockCache.clearStore(activeStoreId);
            clearLocalTrialSample(activeStoreId);
            syncManager.setSyncAuthorized(
              false,
              'No active tenant license found. Access requires App Owner approval.',
            );
            setStoreLicense(null);
            setStore(null);
            setAccessDeniedMsg(
              lang === 'my'
                ? 'ဤအကောင့်အတွက် အသုံးပြုခွင့်ရှိသော ဆိုင်လိုင်စင် မရှိပါ (သို့မဟုတ် ဖျက်သိမ်းပြီးဖြစ်ပါသည်)။ ဆက်လက်အသုံးပြုရန် App Owner ၏ အတည်ပြုချက် လိုအပ်ပါသည်။'
                : 'No active tenant license exists for this account (it may have been deleted or has not been approved yet). Contact the App Owner for approval.',
            );
            return;
          }

          const syncAuth = isTenantSyncAuthorized(lic, userEmail);
          setStoreLicense(lic);
          syncManager.setSyncAuthorized(
            syncAuth,
            'Cloud sync is pending App Owner authorization. Working in local-only mode.',
          );
          const loadedStore = await ensureStoreExists(activeStoreId, user?.displayName, {
            syncAuthorized: syncAuth,
            preferredStoreName: lic?.storeName,
          });
          if (!active) return;
          setAccountRole('owner');
          setAccountMember(null);
          setStore(loadedStore);
          saveWorkspaceCache({
            uid,
            email: userEmail,
            storeId: activeStoreId,
            store: loadedStore,
            license: lic,
            accountRole: 'owner',
            accountMember: null,
            invites,
          });
          if (loadedStore.language) setLang(loadedStore.language);
          if (loadedStore.lockEnabled && loadedStore.adminPinHash) setIsLocked(true);
          if (!isLicenseBlocked(lic, userEmail) && (syncAuth || isPlatformAdmin)) {
            attachListeners(activeStoreId, 'owner');
          }
          return;
        }

        // Joining an invited store workspace
        const memberRec = await fetchMyMemberRecord(activeStoreId, userEmail);
        if (!active) return;
        if (!memberRec || memberRec.status !== 'active' || memberRec.ownerId !== activeStoreId) {
          setAccessDeniedMsg(
            memberRec?.status === 'suspended'
              ? 'Your access to this store has been suspended by the store administrator.'
              : 'You do not have active access to this store workspace.',
          );
          return;
        }

        const storeDocRef = doc(db, 'stores', activeStoreId);
        const [snap, lic] = await Promise.all([
          !syncManager.isEffectivelyOnline()
            ? getDocFromCache(storeDocRef)
            : getDoc(storeDocRef).catch(() => getDocFromCache(storeDocRef)),
          fetchTenantLicense(activeStoreId),
        ]);
        if (!active) return;
        const inviteAccess = verifyTenantAccess(lic, {
          userEmail,
          allowTrial: true,
        });
        if (!inviteAccess.allowed && (inviteAccess.reasonCode === 'deleted' || inviteAccess.reasonCode === 'missing')) {
          clearWorkspaceCache();
          setLogoutNotice(
            'session_revoked',
            lang === 'my'
              ? 'ဤဆိုင်အကောင့်ကို ဖျက်သိမ်းပြီး ဝင်ရောက်ခွင့် ပိတ်ထားပါသည်။'
              : inviteAccess.message || 'This store account has been deleted and access has been revoked.',
          );
          registerBeforeSignOutHook(null);
          void logOut();
          return;
        }
        if (!snap.exists()) {
          setAccessDeniedMsg('The requested store workspace could not be found.');
          return;
        }
        const loadedStore = { id: snap.id, ...(snap.data() as Omit<StoreSettings, 'id'>) };
        if (loadedStore.ownerId !== activeStoreId) {
          setAccessDeniedMsg('Store tenant ownership verification failed.');
          return;
        }
        setStoreLicense(lic);
        syncManager.setSyncAuthorized(
          isTenantSyncAuthorized(lic, userEmail),
          'Cloud sync is pending App Owner authorization. Working in local-only mode.',
        );
        setAccountRole(memberRec.role);
        setAccountMember(memberRec);
        setStore(loadedStore);
        saveWorkspaceCache({
          uid,
          email: userEmail,
          storeId: activeStoreId,
          store: loadedStore,
          license: lic,
          accountRole: memberRec.role,
          accountMember: memberRec,
          invites,
        });
        if (loadedStore.language) setLang(loadedStore.language);
        const effPerms = { ...ROLE_DEFAULT_PERMISSIONS[memberRec.role], ...memberRec.permissions };
        setRoute(getDefaultRoute(memberRec.role, effPerms));
        if (!isLicenseBlocked(lic, userEmail)) {
          attachListeners(activeStoreId, memberRec.role);
        }
      } catch (err) {
        // Offline cold-boot fallback from localStorage workspace snapshot (never restores deleted tenants)
        const cached = loadWorkspaceCache(uid, activeStoreId);
        const cacheCheck = isCacheAuthorizedForUser(cached, userEmail);
        if (cacheCheck.reason === 'deleted') {
          clearWorkspaceCache();
          offlineStockCache.clearStore(activeStoreId);
          setLogoutNotice(
            'session_revoked',
            'This store account has been deleted and access has been revoked.',
          );
          registerBeforeSignOutHook(null);
          void logOut();
          return;
        }
        if (active && cached && cacheCheck.allowed) {
          setStoreLicense(cached.license);
          syncManager.setSyncAuthorized(
            isTenantSyncAuthorized(cached.license, userEmail),
            'Cloud sync is pending App Owner authorization. Working in local-only mode.',
          );
          setAccountRole(cached.accountRole);
          setAccountMember(cached.accountMember);
          setStore(cached.store);
          if (cached.invites?.length) setInvites(cached.invites);
          if (cached.store.language) setLang(cached.store.language);
          if (cached.store.lockEnabled && cached.store.adminPinHash) setIsLocked(true);
          if (!isLicenseBlocked(cached.license, userEmail)) {
            attachListeners(activeStoreId, cached.accountRole);
          }
          return;
        }
        console.error('Failed to bootstrap store workspace:', err);
        if (active) setAccessDeniedMsg('Unable to access this store workspace. Check permissions or connect once to cache data offline.');
      }
    };

    void bootstrap();

    return () => {
      active = false;
      for (const u of unsubscribers) u();
    };
  }, [authReady, uid, userEmail, ownStoreId, ownStoreReady, activeStoreId, user?.displayName, isPlatformAdmin, licenseCheckTick, ownerSecurityReady, twoFactorVerified, sessionCheckState]);

  // Compute effective operator role & permissions (supports local POS PIN switch)
  const effectiveRole: EffectiveRole = activeOperator
    ? activeOperator.role
    : accountRole;

  // Tenant-scoped Billing Portal feeds (commission settlement invoices + subscription payments)
  const canViewBillingPortal = isOwnerOrAdminRole(effectiveRole);
  const storeLicenseOwnerEmail = storeLicense?.ownerEmail || '';
  const storeLicenseLastCommPeriod = storeLicense?.lastCommissionPeriod || '';
  useEffect(() => {
    if (
      !authReady ||
      !uid ||
      !activeStoreId ||
      !storeLicense ||
      !canViewBillingPortal ||
      !ownerSecurityReady ||
      !twoFactorVerified
    ) {
      setTenantOwnPayments([]);
      setTenantCommissionSettlements([]);
      return;
    }

    const uComm = trackFirestoreListener(
      subscribeTenantCommissionSettlements(
        {
          storeId: activeStoreId,
          authUid: uid,
          ownerEmail: storeLicenseOwnerEmail,
          authEmail: user?.email ?? null,
          lastCommissionPeriod: storeLicenseLastCommPeriod,
        },
        (rows) => setTenantCommissionSettlements(rows),
        (err) => {
          if (isSigningOut() || !auth.currentUser) return;
          console.warn('Could not load tenant commission settlements:', err);
        },
      ),
    );

    const uPay = isPlatformAdmin
      ? () => {}
      : trackFirestoreListener(
          subscribeTenantPayments(
            {
              storeId: activeStoreId,
              authUid: uid,
              ownerEmail: storeLicenseOwnerEmail,
              authEmail: user?.email ?? null,
            },
            (rows) => setTenantOwnPayments(rows),
            (err) => {
              if (isSigningOut() || !auth.currentUser) return;
              console.warn('Could not load tenant payments:', err);
            },
          ),
        );

    return () => {
      uComm();
      uPay();
    };
  }, [
    authReady,
    uid,
    activeStoreId,
    storeLicense?.storeId,
    storeLicenseOwnerEmail,
    storeLicenseLastCommPeriod,
    canViewBillingPortal,
    isPlatformAdmin,
    ownerSecurityReady,
    twoFactorVerified,
    user?.email,
  ]);

  const effectivePermissions: RolePermissions = useMemo(() => {
    if (activeOperator) {
      return { ...ROLE_DEFAULT_PERMISSIONS[activeOperator.role], ...activeOperator.permissions };
    }
    if (accountRole === 'owner') return OWNER_PERMISSIONS;
    if (accountMember) {
      return { ...ROLE_DEFAULT_PERMISSIONS[accountMember.role], ...accountMember.permissions };
    }
    return ROLE_DEFAULT_PERMISSIONS[accountRole];
  }, [activeOperator, accountRole, accountMember]);

  const effectiveMaxDiscountPct = activeOperator
    ? activeOperator.maxDiscountPct
    : accountMember
      ? accountMember.maxDiscountPct
      : roleDefaultDiscountCap(accountRole);

  const effectiveWarehouseId = activeOperator?.assignedWarehouseId || accountMember?.assignedWarehouseId;

  // Keep syncManager authorization in lockstep with live license state
  useEffect(() => {
    if (!store) return;
    syncManager.setSyncAuthorized(
      isSyncAuthorized,
      'Cloud sync is pending App Owner authorization. Working in local-only mode.',
    );
    if (isSyncAuthorized && syncManager.isEffectivelyOnline() && activeStoreId) {
      void offlineQueue.flush({ storeId: activeStoreId });
    }
  }, [store, isSyncAuthorized, activeStoreId]);

  // Hydrate locally saved Trial Sample Store Data when Cloud Sync is locked
  useEffect(() => {
    if (!store || isPlatformAdmin) {
      setLocalSampleMode(false);
      return;
    }
    if (isSyncAuthorized) {
      setLocalSampleMode(false);
      return;
    }
    const localSample = loadLocalTrialSample(store.id);
    if (!localSample) {
      setLocalSampleMode(false);
      return;
    }
    setWarehouses([localSample.warehouse]);
    setCategories(localSample.categories);
    setProducts(localSample.products);
    setFifoLots(localSample.fifoLots);
    setCustomers(localSample.customers);
    setSuppliers(localSample.suppliers);
    setMovements(localSample.movements as InventoryMovement[]);
    setLocalSampleMode(true);
  }, [store, isPlatformAdmin, isSyncAuthorized]);

  // Revalidate live server license whenever offline sync reconnects
  useEffect(() => {
    if (!authReady || !uid || !activeStoreId || isPlatformAdmin) {
      syncManager.registerAuthorizationValidator(null);
      return;
    }
    syncManager.registerAuthorizationValidator(async () => {
      try {
        const liveLic = await fetchTenantLicenseFromServer(activeStoreId);
        const access = verifyTenantAccess(liveLic, {
          userEmail,
          requireSyncEnabled: true,
          allowTrial: true,
        });
        if (!access.allowed) {
          if (access.reasonCode === 'deleted' || access.reasonCode === 'missing') {
            clearWorkspaceCache();
            offlineStockCache.clearStore(activeStoreId);
            syncManager.setSyncAuthorized(false, access.message || 'This store account has been deleted.');
            setLogoutNotice(
              'session_revoked',
              lang === 'my'
                ? 'ဤဆိုင်အကောင့်ကို ဖျက်သိမ်းပြီး ဝင်ရောက်ခွင့် ပိတ်ထားပါသည်။'
                : access.message || 'This store account has been deleted and access has been revoked.',
            );
            registerBeforeSignOutHook(null);
            void logOut();
          } else {
            syncManager.setSyncAuthorized(false, access.message || 'Cloud sync is locked for this store.');
          }
          return false;
        }
        return true;
      } catch {
        // Keep queued data safely offline if server is temporarily unreachable
        return false;
      }
    });
    return () => {
      syncManager.registerAuthorizationValidator(null);
    };
  }, [authReady, uid, activeStoreId, userEmail, isPlatformAdmin, lang]);

  const handleCheckSyncAuthorization = async (): Promise<boolean> => {
    if (!activeStoreId) return false;
    setCheckingSyncAuth(true);
    try {
      const lic = await syncManager.runWithTemporaryNetwork(() =>
        fetchTenantLicenseFromServer(activeStoreId),
      );
      if (!isPlatformAdmin) {
        const access = verifyTenantAccess(lic, {
          userEmail,
          allowTrial: true,
        });
        if (!access.allowed && (access.reasonCode === 'deleted' || access.reasonCode === 'missing')) {
          clearWorkspaceCache();
          offlineStockCache.clearStore(activeStoreId);
          syncManager.setSyncAuthorized(false, access.message || 'This store account has been deleted.');
          setLogoutNotice(
            'session_revoked',
            lang === 'my'
              ? 'ဤဆိုင်အကောင့်ကို ဖျက်သိမ်းပြီး ဝင်ရောက်ခွင့် ပိတ်ထားပါသည်။'
              : access.message || 'This store account has been deleted and access has been revoked.',
          );
          registerBeforeSignOutHook(null);
          void logOut();
          return false;
        }
      }
      if (lic) setStoreLicense(lic);
      const authorized = isTenantSyncAuthorized(lic, userEmail);
      syncManager.setSyncAuthorized(
        authorized,
        'Cloud sync is pending App Owner authorization. Working in local-only mode.',
      );
      if (authorized) {
        setLicenseCheckTick((c) => c + 1);
        void syncManager.triggerManualSync({ silent: true });
      }
      return authorized;
    } finally {
      setCheckingSyncAuth(false);
    }
  };

  const expiryAlerts = useMemo(
    () => summarizeExpiryAlerts(fifoLots, products, store?.expiryAlertDays ?? 30),
    [fifoLots, products, store?.expiryAlertDays],
  );
  const totalExpiryAlertCount = expiryAlerts.expiredCount + expiryAlerts.expiringSoonCount;
  const pendingApprovalCount = useMemo(
    () => approvalRequests.filter((r) => r.status === 'PENDING' || r.status === 'MODIFIED').length,
    [approvalRequests],
  );

  const currentMakerActor: ApprovalActor = useMemo(() => {
    const userId = buildMakerActorId({
      firebaseUid: uid,
      activeOperator,
      accountMember,
    });
    const name = activeOperator
      ? activeOperator.displayName
      : accountMember
        ? accountMember.displayName
        : user?.displayName || userEmail || 'Store Owner';
    const email = activeOperator
      ? activeOperator.email
      : accountMember
        ? accountMember.email
        : userEmail;
    return { userId, email, name, role: effectiveRole };
  }, [uid, activeOperator, accountMember, user?.displayName, userEmail, effectiveRole]);

  const activeSessionPolicy = platformSessionPolicy;

  const lanCatalogSnapshot: LanCatalogSnapshot = useMemo(
    () => ({ products, categories, customers, warehouses, fifoLots }),
    [products, categories, customers, warehouses, fifoLots],
  );

  const handleLanModeChange = (next: DeviceSyncMode) => {
    setDeviceSyncMode(next);
    setLanMode(next);
    if (next !== 'secondary') {
      setSecondaryLanConnected(false);
    }
  };

  // Main POS Host (Electron .exe): track status, live events, and push catalog updates
  useEffect(() => {
    const bridge = getLanHostBridge();
    if (!bridge) return;
    let active = true;
    bridge
      .getStatus()
      .then((st) => {
        if (active) setLanHostStatus(st);
      })
      .catch(() => {});
    const unsub = bridge.onHostEvent((ev) => {
      if (!active) return;
      if (ev?.status) setLanHostStatus(ev.status);
      if (ev?.type === 'scan:barcode' && ev.payload && typeof ev.payload === 'object') {
        const p = ev.payload as Partial<LanScanBarcodeEvent>;
        if (p.barcode) {
          setIncomingLanScan({
            id: String(p.scanId || `lscan_${Date.now()}`),
            barcode: String(p.barcode),
            scannerName: String(p.scannerName || 'Phone Scanner'),
            scannedAtMs: Number(p.scannedAtMs) || Date.now(),
            transport: 'lan',
          });
        }
      }
    });
    return () => {
      active = false;
      unsub();
    };
  }, []);

  useEffect(() => {
    const bridge = getLanHostBridge();
    if (!bridge || !store || lanMode !== 'host' || !lanHostStatus?.running) return;
    const timer = setTimeout(() => {
      void bridge
        .pushCatalog(lanCatalogSnapshot, { storeId: store.id, storeName: store.name })
        .catch(() => {});
    }, 450);
    return () => clearTimeout(timer);
  }, [store, lanMode, lanHostStatus?.running, lanCatalogSnapshot]);

  const handleHostFlushToCloud = async () => {
    if (!store || hostFlushingRef.current) {
      return { synced: 0, failed: 0, remaining: lanHostStatus?.queuedSalesCount ?? 0, lastError: null };
    }
    hostFlushingRef.current = true;
    try {
      const res = await flushHostQueuedSalesToCloud({
        storeId: store.id,
        products,
        customers,
        warehouses,
        fifoLots,
        stockMethod: store.stockMethod ?? 'FIFO',
      });
      const bridge = getLanHostBridge();
      if (bridge) {
        setLanHostStatus(await bridge.getStatus());
      }
      return res;
    } finally {
      hostFlushingRef.current = false;
    }
  };

  // Auto-flush LAN Host queued sales back to Cloud Firestore whenever online & authorized
  useEffect(() => {
    if (
      lanMode !== 'host' ||
      !lanHostStatus?.running ||
      lanHostStatus.queuedSalesCount === 0 ||
      !store ||
      !isSyncAuthorized ||
      !syncManager.isEffectivelyOnline() ||
      hostFlushingRef.current
    ) {
      return;
    }
    const timer = setTimeout(() => {
      void handleHostFlushToCloud();
    }, 1200);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lanMode, lanHostStatus?.running, lanHostStatus?.queuedSalesCount, store?.id, isSyncAuthorized]);

  // Secondary Terminal: real-time SSE stream + catalog refresh + offline buffer auto-flush
  const refreshSecondaryCatalogAndQueue = async () => {
    setSecondaryPendingCount(loadSecondaryPendingSales().length);
    if (!secondaryLanConfig) return;
    try {
      const res = await fetchHostCatalog(secondaryLanConfig);
      if (res.catalog) setSecondaryHostCatalog(res.catalog);
      await flushSecondaryPendingSales(secondaryLanConfig);
      setSecondaryPendingCount(loadSecondaryPendingSales().length);
    } catch {
      // keep cached catalog when Wi-Fi blips
    }
  };

  useEffect(() => {
    if (lanMode !== 'secondary' || !secondaryLanConfig) {
      setSecondaryLanConnected(false);
      return;
    }
    const close = openLanEventStream(secondaryLanConfig, {
      onOpen: () => {
        setSecondaryLanConnected(true);
        void refreshSecondaryCatalogAndQueue();
      },
      onError: () => {
        setSecondaryLanConnected(false);
      },
      onCatalogUpdated: () => {
        void fetchHostCatalog(secondaryLanConfig)
          .then((res) => {
            if (res.catalog) setSecondaryHostCatalog(res.catalog);
          })
          .catch(() => {});
      },
      onSalesSynced: () => {
        setSecondaryPendingCount(loadSecondaryPendingSales().length);
      },
      onScanBarcode: (ev) => {
        if (ev.barcode) {
          setIncomingLanScan({
            id: ev.scanId,
            barcode: ev.barcode,
            scannerName: ev.scannerName || 'Phone Scanner',
            scannedAtMs: ev.scannedAtMs || Date.now(),
            transport: 'lan',
          });
        }
      },
    });
    return close;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lanMode, secondaryLanConfig?.hostUrl, secondaryLanConfig?.pairingToken, secondaryLanConfig?.terminalId]);

  useEffect(() => {
    const unsubStock = offlineStockCache.subscribe(() => setStockCacheTick((n) => n + 1));
    const unsubConflicts = syncConflictsStore.subscribe(() => setConflictStoreTick((n) => n + 1));
    return () => {
      unsubStock();
      unsubConflicts();
    };
  }, []);

  useEffect(() => {
    if (!activeStoreId) return;
    if (products.length > 0) {
      offlineStockCache.saveServerSnapshot(activeStoreId, products, fifoLots);
    }
  }, [activeStoreId, products, fifoLots]);

  useEffect(() => {
    if (!activeStoreId) return;
    if (warehouses.length > 0) {
      offlineStockCache.saveWarehousesSnapshot(activeStoreId, warehouses);
    }
  }, [activeStoreId, warehouses]);

  const overlaidStock = useMemo(
    () => offlineStockCache.applyOverlay(activeStoreId || '', products, fifoLots),
    [activeStoreId, products, fifoLots, stockCacheTick],
  );

  const fallbackCachedWarehouses = useMemo(() => {
    if (warehouses.length > 0 || !activeStoreId) return warehouses;
    if (
      !warehousesLoaded ||
      overlaidStock.fromLocalSnapshot ||
      !isSyncAuthorized ||
      !syncManager.isEffectivelyOnline()
    ) {
      const cached = offlineStockCache.getCachedWarehouses(activeStoreId);
      if (cached.length > 0) return cached;
    }
    return warehouses;
  }, [activeStoreId, warehouses, warehousesLoaded, overlaidStock.fromLocalSnapshot, isSyncAuthorized, stockCacheTick]);

  const mergedSyncConflicts = useMemo(
    () => syncConflictsStore.mergeCloudAndLocalConflicts(activeStoreId || '', cloudSyncConflicts),
    [activeStoreId, cloudSyncConflicts, conflictStoreTick],
  );

  const openSyncConflictCount = useMemo(
    () => mergedSyncConflicts.filter((c) => c.status === 'open').length,
    [mergedSyncConflicts],
  );

  const effectivePosCategories =
    lanMode === 'secondary' && secondaryHostCatalog?.categories?.length
      ? secondaryHostCatalog.categories
      : categories;
  const effectivePosWarehouses = (
    lanMode === 'secondary' && secondaryHostCatalog?.warehouses?.length
      ? secondaryHostCatalog.warehouses
      : fallbackCachedWarehouses
  ).filter((w) => w.isActive !== false);
  const effectivePosProducts =
    lanMode === 'secondary' && secondaryHostCatalog?.products?.length
      ? secondaryHostCatalog.products
      : overlaidStock.products;
  const effectivePosCustomers =
    lanMode === 'secondary' && secondaryHostCatalog?.customers?.length
      ? secondaryHostCatalog.customers
      : customers;
  const effectivePosFifoLots =
    lanMode === 'secondary' && secondaryHostCatalog?.fifoLots?.length
      ? secondaryHostCatalog.fifoLots
      : overlaidStock.fifoLots;

  const idleGuard = useIdleSessionGuard({
    enabled: Boolean(user && store && sessionCheckState === 'allowed'),
    uid,
    sessionId: activeSession?.sessionId ?? null,
    storeId: activeStoreId,
    policy: activeSessionPolicy,
    isOwnerOrAdmin: isOwnerOrAdminRole(effectiveRole),
    onTimeout: () => {
      const mins = activeSessionPolicy.idleTimeoutMinutes;
      setLogoutNotice(
        'idle_timeout',
        lang === 'my'
          ? `${mins} မိနစ်အတွင်း လုပ်ဆောင်ချက်တစ်ခုမှ မရှိသဖြင့် အလိုအလျောက် Logout ထွက်သွားပါသည်။`
          : `No operation was detected for ${mins} minutes, so your account was signed out automatically.`,
      );
      void logOut();
    },
    onLockOnWarning: () => {
      if (store?.adminPinHash) setIsLocked(true);
    },
    onSessionRevoked: () => {
      setLogoutNotice(
        'session_revoked',
        lang === 'my'
          ? 'သင့်အကောင့် session ကို အခြားနေရာမှ ပိတ်သိမ်းလိုက်ပါသည်။'
          : 'Your active session was ended from another device.',
      );
      registerBeforeSignOutHook(null);
      void logOut();
    },
  });

  // Single central keyboard shortcut handler for navigation, receipt printing, help modal, and POS actions
  const safeNavigateRef = useRef<(target: AppRoute) => void>(() => {});
  safeNavigateRef.current = (target: AppRoute) => {
    if (target === 'saas_admin' && !isPlatformAdmin) return;
    if (target !== 'saas_admin' && !canAccessRoute(target, effectiveRole, effectivePermissions)) return;
    setRoute(target);
    setMobileMenuOpen(false);
  };

  globalHotkeyHandlersRef.current = {
    'general.help': () => setShortcutHelpOpen((open) => !open),
    'general.escape': () => {
      if (shortcutHelpOpen) {
        setShortcutHelpOpen(false);
        return;
      }
      if (receiptSale) {
        setReceiptSale(null);
        return;
      }
      if (switchModalOpen) {
        setSwitchModalOpen(false);
        return;
      }
      posHotkeysRef.current['general.escape']?.(new KeyboardEvent('keydown'));
    },
    'receipt.print': (e) => {
      if (receiptSale) {
        window.print();
        return;
      }
      const targetSale = lastSaleRef.current ?? sales[0] ?? null;
      if (targetSale) {
        setReceiptSale(targetSale);
        setTimeout(() => {
          window.print();
        }, 200);
        return;
      }
      posHotkeysRef.current['receipt.print']?.(e);
    },
    'nav.dashboard': () => safeNavigateRef.current('dashboard'),
    'nav.pos': () => safeNavigateRef.current('pos'),
    'nav.sales': () => safeNavigateRef.current('sales'),
    'nav.products': () => safeNavigateRef.current('products'),
    'nav.inventory': () => safeNavigateRef.current('inventory'),
    'nav.purchases': () => safeNavigateRef.current('purchases'),
    'nav.shifts': () => safeNavigateRef.current('shifts'),
    'nav.customers': () => safeNavigateRef.current('customers'),
    'nav.suppliers': () => safeNavigateRef.current('suppliers'),
    'nav.reports': () => safeNavigateRef.current('reports'),
    'nav.approvals': () => safeNavigateRef.current('approvals'),
    'nav.settings': () => safeNavigateRef.current('settings'),
    'pos.search': (e) => {
      if (route === 'pos') posHotkeysRef.current['pos.search']?.(e);
    },
    'pos.qtyFocus': (e) => {
      if (route === 'pos') posHotkeysRef.current['pos.qtyFocus']?.(e);
    },
    'pos.paymentFocus': (e) => {
      if (route === 'pos') posHotkeysRef.current['pos.paymentFocus']?.(e);
    },
    'pos.cashFocus': (e) => {
      if (route === 'pos') posHotkeysRef.current['pos.cashFocus']?.(e);
    },
    'pos.checkout': (e) => {
      if (route === 'pos') posHotkeysRef.current['pos.checkout']?.(e);
    },
    'pos.holdOrder': (e) => {
      if (route === 'pos') posHotkeysRef.current['pos.holdOrder']?.(e);
    },
    'pos.resumeOrder': (e) => {
      if (route === 'pos') posHotkeysRef.current['pos.resumeOrder']?.(e);
    },
    'pos.newSale': (e) => {
      if (route === 'pos') posHotkeysRef.current['pos.newSale']?.(e);
    },
    'pos.void': (e) => {
      if (route === 'pos') {
        posHotkeysRef.current['pos.void']?.(e);
      } else {
        safeNavigateRef.current('sales');
      }
    },
  };

  useCentralHotkeyHandler({
    enabled: Boolean(user && store && sessionCheckState === 'allowed' && !isLocked && !idleGuard.warningOpen),
    hasBlockingModal: Boolean(shortcutHelpOpen || receiptSale || switchModalOpen),
    handlersRef: globalHotkeyHandlersRef,
  });

  // Keep user on a permitted route when operator/role switches
  useEffect(() => {
    if (!store) return;
    if (route === 'saas_admin' && isPlatformAdmin) return;
    if (!canAccessRoute(route, effectiveRole, effectivePermissions)) {
      setRoute(getDefaultRoute(effectiveRole, effectivePermissions));
    }
  }, [store, route, effectiveRole, effectivePermissions, isPlatformAdmin]);

  if (!authReady) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-[#F7F8FA]">
        <div className="text-sm text-slate-500">Loading Akt_A_SS...</div>
      </div>
    );
  }

  if (!user) {
    return <AuthGate />;
  }

  if (!ownerSecurityReady) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-[#F7F8FA]">
        <div className="text-sm text-slate-500">Checking security verification...</div>
      </div>
    );
  }

  if (ownerSecurityError && !twoFactorVerified) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-[#F7F8FA] p-4">
        <div className="w-full max-w-md bg-white border border-slate-200 rounded-xl p-6 space-y-4 text-center text-xs">
          <div className="w-11 h-11 rounded-full bg-amber-50 text-amber-700 flex items-center justify-center mx-auto">
            <ShieldCheck className="w-5 h-5" />
          </div>
          <h1 className="text-base font-semibold text-slate-900">
            Security Verification Unavailable
          </h1>
          <p className="text-slate-600 leading-relaxed">{ownerSecurityError}</p>
          <div className="flex items-center justify-center gap-2 pt-1">
            <button
              type="button"
              onClick={() => setOwnerSecurityRetryTick((n) => n + 1)}
              className="px-4 py-2 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-lg cursor-pointer"
            >
              Retry Check
            </button>
            <button
              type="button"
              onClick={() => void logOut()}
              className="px-4 py-2 text-xs font-medium text-slate-600 border border-slate-200 hover:bg-slate-50 rounded-lg cursor-pointer"
            >
              Sign Out
            </button>
          </div>
        </div>
      </div>
    );
  }

  // Strict Owner 2FA Challenge Gate before rendering workspace
  const twoFaSessionKey = `akt_ass_2fa_ok_${uid}_${user?.metadata?.lastSignInTime ?? ''}`;
  if (ownerSecurity?.totpEnabled && !twoFactorVerified) {
    return (
      <OwnerTwoFactorGate
        mode="verify"
        ownerUid={uid}
        ownerEmail={userEmail}
        securityConfig={ownerSecurity}
        lang={lang}
        onVerified={(updated) => {
          if (updated) setOwnerSecurity(updated);
          try {
            sessionStorage.setItem(twoFaSessionKey, '1');
          } catch {
            // ignore
          }
          setTwoFactorVerified(true);
        }}
        onSignOut={() => void logOut()}
      />
    );
  }

  if (enroll2FAOpen) {
    return (
      <OwnerTwoFactorGate
        mode="enroll"
        ownerUid={uid}
        ownerEmail={userEmail}
        securityConfig={ownerSecurity}
        lang={lang}
        onVerified={(updated) => {
          if (updated) setOwnerSecurity(updated);
          try {
            sessionStorage.setItem(twoFaSessionKey, '1');
          } catch {
            // ignore
          }
          setTwoFactorVerified(true);
          setEnroll2FAOpen(false);
        }}
        onCancelEnroll={() => setEnroll2FAOpen(false)}
        onSignOut={() => void logOut()}
      />
    );
  }

  if (sessionCheckState === 'idle' || sessionCheckState === 'checking') {
    return (
      <div className="min-h-screen flex items-center justify-center bg-[#F7F8FA]">
        <div className="text-sm text-slate-500">
          {lang === 'my' ? 'လက်ရှိ Login Session စစ်ဆေးနေပါသည်...' : 'Verifying active session...'}
        </div>
      </div>
    );
  }

  if (sessionCheckState === 'blocked' || sessionCheckState === 'tab_blocked') {
    return (
      <SessionBlockedScreen
        mode={sessionCheckState === 'tab_blocked' ? 'duplicate_tab' : 'concurrent_device'}
        activeSession={blockingSession}
        policy={platformSessionPolicy}
        userEmail={userEmail}
        lang={lang}
        onRetry={async () => {
          setSessionRetryTick((t) => t + 1);
        }}
        onForceTakeover={
          platformSessionPolicy.allowForceTakeover
            ? async () => {
                const res = await claimUserSession({
                  uid,
                  email: userEmail,
                  storeId: activeStoreId,
                  policy: platformSessionPolicy,
                  forceTakeover: true,
                });
                if (res.status === 'claimed' || res.status === 'offline_allowed') {
                  setActiveSession(res.session);
                  setBlockingSession(null);
                  setSessionCheckState('allowed');
                  registerBeforeSignOutHook(() => releaseUserSession(uid, res.session.sessionId));
                }
              }
            : undefined
        }
        onSignOut={async () => {
          registerBeforeSignOutHook(null);
          await logOut();
        }}
      />
    );
  }

  if (accessDeniedMsg) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-[#F7F8FA] p-4">
        <div className="max-w-md w-full bg-white border border-slate-200 rounded-xl p-6 text-center space-y-4">
          <div className="w-10 h-10 rounded-full bg-red-50 text-red-600 flex items-center justify-center mx-auto">
            <ShieldOff className="w-5 h-5" />
          </div>
          <h2 className="text-base font-semibold text-slate-900">Access Restricted</h2>
          <p className="text-xs text-slate-500">{accessDeniedMsg}</p>
          <p className="text-[11px] font-mono text-slate-400">{user.email}</p>
          <div className="flex items-center justify-center gap-2 pt-2">
            {activeStoreId !== (ownStoreId || user.uid) && (
              <button
                onClick={() => setActiveStoreId(ownStoreId || user.uid)}
                className="px-4 py-2 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-lg cursor-pointer"
              >
                Open My Store
              </button>
            )}
            <button
              onClick={() => {
                setAccessDeniedMsg('');
                setLicenseCheckTick((c) => c + 1);
              }}
              className="px-4 py-2 text-xs font-medium text-slate-700 border border-slate-200 hover:bg-slate-50 rounded-lg cursor-pointer"
            >
              Recheck Access
            </button>
            <button
              onClick={() => {
                clearWorkspaceCache();
                registerBeforeSignOutHook(null);
                void logOut();
              }}
              className="px-4 py-2 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 rounded-lg cursor-pointer"
            >
              Sign Out
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (!store) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-[#F7F8FA]">
        <div className="text-sm text-slate-500">Preparing your store workspace...</div>
      </div>
    );
  }

  if (!isPlatformAdmin && isLicenseBlocked(storeLicense, user.email)) {
    if (!storeLicense) {
      return (
        <div className="min-h-screen flex items-center justify-center bg-[#F7F8FA] p-4">
          <div className="max-w-md w-full bg-white border border-slate-200 rounded-xl p-6 text-center space-y-4">
            <div className="w-10 h-10 rounded-full bg-red-50 text-red-600 flex items-center justify-center mx-auto">
              <ShieldOff className="w-5 h-5" />
            </div>
            <h2 className="text-base font-semibold text-slate-900">
              Store Account Deleted or Unauthorized
            </h2>
            <p className="text-xs text-slate-500">
              No active tenant license is assigned to <span className="font-mono">{user.email}</span>. Access requires App Owner approval.
            </p>
            <div className="flex items-center justify-center gap-2 pt-2">
              <button
                onClick={() => setLicenseCheckTick((c) => c + 1)}
                className="px-4 py-2 text-xs font-medium text-slate-700 border border-slate-200 hover:bg-slate-50 rounded-lg cursor-pointer"
              >
                Recheck Access
              </button>
              <button
                onClick={() => {
                  clearWorkspaceCache();
                  registerBeforeSignOutHook(null);
                  void logOut();
                }}
                className="px-4 py-2 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 rounded-lg cursor-pointer"
              >
                Sign Out
              </button>
            </div>
          </div>
        </div>
      );
    }
    return (
      <SubscriptionLockScreen
        license={storeLicense}
        planConfigs={planConfigs}
        onRetry={() => setLicenseCheckTick((c) => c + 1)}
        onSignOut={() => void logOut()}
      />
    );
  }

  const rawNavGroups: {
    label: string;
    items: { id: AppRoute; label: string; icon: typeof LayoutDashboard }[];
  }[] = [
    {
      label: t(lang, 'group.insights'),
      items: [
        { id: 'dashboard', label: t(lang, 'nav.overview'), icon: LayoutDashboard },
        { id: 'reports', label: t(lang, 'nav.reports'), icon: BarChart3 },
        { id: 'audit', label: t(lang, 'nav.audit'), icon: ClipboardList },
      ],
    },
    {
      label: t(lang, 'group.sales'),
      items: [
        { id: 'pos', label: t(lang, 'nav.pos'), icon: ShoppingCart },
        { id: 'sales', label: t(lang, 'nav.sales'), icon: ReceiptText },
        { id: 'approvals', label: t(lang, 'nav.approvals'), icon: ShieldCheck },
      ],
    },
    {
      label: t(lang, 'group.catalog'),
      items: [
        { id: 'products', label: t(lang, 'nav.products'), icon: Package },
        { id: 'inventory', label: t(lang, 'nav.inventory'), icon: Layers },
        { id: 'stock_transfers', label: t(lang, 'nav.stockTransfers'), icon: ArrowLeftRight },
        { id: 'barcodes', label: t(lang, 'nav.barcodes'), icon: ScanBarcode },
        { id: 'pricing', label: t(lang, 'nav.pricing'), icon: Tag },
        { id: 'purchases', label: t(lang, 'nav.purchases'), icon: ShoppingBag },
      ],
    },
    {
      label: t(lang, 'group.finance'),
      items: [
        { id: 'expenses', label: t(lang, 'nav.expenses'), icon: Wallet },
        { id: 'shifts', label: t(lang, 'nav.shifts'), icon: Clock },
      ],
    },
    {
      label: t(lang, 'group.directory'),
      items: [
        { id: 'customers', label: t(lang, 'nav.customers'), icon: Users },
        { id: 'suppliers', label: t(lang, 'nav.suppliers'), icon: Truck },
      ],
    },
    {
      label: t(lang, 'group.system'),
      items: [
        ...(isPlatformAdmin
          ? [{ id: 'saas_admin' as AppRoute, label: t(lang, 'nav.saasAdmin'), icon: Building2 }]
          : []),
        { id: 'users', label: t(lang, 'nav.users'), icon: UserCog },
        { id: 'import_backup', label: t(lang, 'nav.importBackup'), icon: DatabaseBackup },
        { id: 'billing_portal', label: lang === 'my' ? 'လစဉ်ကြေးနှင့် စာရင်း' : 'Billing & Subscription', icon: CreditCard },
        { id: 'settings', label: t(lang, 'nav.settings'), icon: Settings },
      ],
    },
  ];

  const navGroups = rawNavGroups
    .map((g) => ({
      ...g,
      items: g.items.filter(
        (item) =>
          (item.id === 'saas_admin' && isPlatformAdmin) ||
          canAccessRoute(item.id, effectiveRole, effectivePermissions),
      ),
    }))
    .filter((g) => g.items.length > 0);

  const routeTitle: Record<AppRoute, string> = {
    dashboard: t(lang, 'nav.overview'),
    pos: t(lang, 'nav.pos'),
    sales: t(lang, 'nav.sales'),
    products: t(lang, 'nav.products'),
    inventory: t(lang, 'nav.inventory'),
    stock_transfers: t(lang, 'nav.stockTransfers'),
    barcodes: t(lang, 'nav.barcodes'),
    pricing: t(lang, 'nav.pricing'),
    purchases: t(lang, 'nav.purchases'),
    expenses: t(lang, 'nav.expenses'),
    shifts: t(lang, 'nav.shifts'),
    customers: t(lang, 'nav.customers'),
    suppliers: t(lang, 'nav.suppliers'),
    reports: t(lang, 'nav.reports'),
    approvals: t(lang, 'nav.approvals'),
    import_backup: t(lang, 'nav.importBackup'),
    users: t(lang, 'nav.users'),
    saas_admin: t(lang, 'nav.saasAdmin'),
    audit: t(lang, 'nav.audit'),
    billing_portal: lang === 'my' ? 'လစဉ်ကြေးနှင့် စာရင်း' : 'Billing & Subscription',
    settings: t(lang, 'nav.settings'),
  };

  const navigate = (target: AppRoute) => {
    if (target === 'saas_admin' && !isPlatformAdmin) return;
    if (target !== 'saas_admin' && !canAccessRoute(target, effectiveRole, effectivePermissions)) return;
    setRoute(target);
    setMobileMenuOpen(false);
  };

  const applyLocalTrialSample = () => {
    const bundle = buildLocalTrialSample(store.id, store);
    saveLocalTrialSample(store.id, bundle);
    setWarehouses([bundle.warehouse]);
    setCategories(bundle.categories);
    setProducts(bundle.products);
    setFifoLots(bundle.fifoLots);
    setCustomers(bundle.customers);
    setSuppliers(bundle.suppliers);
    setMovements(bundle.movements as InventoryMovement[]);
    setLocalSampleMode(true);
  };

  const handleSeedSample = async () => {
    if (isOwnerReadOnly) return;
    if (isSyncAuthorized) {
      try {
        await seedSampleData(store.id, store);
        clearLocalTrialSample(store.id);
        setLocalSampleMode(false);
        setStore({ ...store, sampleSeeded: true });
        return;
      } catch (err) {
        const msg = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
        const isPermErr = msg.includes('permission') || msg.includes('insufficient');
        const isTrial = !storeLicense || storeLicense.plan === 'trial' || storeLicense.status === 'trial';
        if (isPermErr && isTrial) {
          applyLocalTrialSample();
          void handleCheckSyncAuthorization();
          return;
        }
        throw err;
      }
    }
    // Trial / local-only mode: populate sample store cleanly on this device with zero cloud permission errors
    applyLocalTrialSample();
  };

  const handleClearLocalSample = () => {
    clearLocalTrialSample(store.id);
    setWarehouses([]);
    setCategories([]);
    setProducts([]);
    setFifoLots([]);
    setStockTransfers([]);
    setCustomers([]);
    setSuppliers([]);
    setMovements([]);
    setLocalSampleMode(false);
  };

  const activeOperatorLabel = activeOperator
    ? `${activeOperator.displayName} (${ROLE_LABELS[activeOperator.role]})`
    : `${ROLE_LABELS[accountRole]}`;

  const sidebarContent = (
    <div className="h-full flex flex-col bg-white border-r border-slate-200 w-[240px]">
      <div className="h-14 px-5 flex items-center justify-between border-b border-slate-200 shrink-0">
        <span className="text-lg font-bold tracking-tight text-slate-900 font-[var(--font-display)] whitespace-nowrap">
          Akt_A_SS
        </span>
        <button
          onClick={() => setMobileMenuOpen(false)}
          className="lg:hidden p-1 text-slate-500 cursor-pointer"
          aria-label="Close navigation"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      {invites.length > 0 && (
        <div className="px-3 pt-3 pb-1 shrink-0">
          <label className="block text-[10px] font-medium text-slate-400 px-1 mb-1">
            Store Workspace
          </label>
          <select
            value={activeStoreId ?? ownStoreId ?? uid}
            onChange={(e) => setActiveStoreId(e.target.value)}
            className="w-full px-2.5 py-1.5 text-xs bg-slate-50 border border-slate-200 rounded-lg text-slate-800"
          >
            <option value={ownStoreId ?? uid}>My Store (Owner)</option>
            {invites.map((inv) => (
              <option key={inv.id} value={inv.storeId}>
                {inv.storeName} ({ROLE_LABELS[inv.role]}
                {inv.status === 'suspended' ? ' · Suspended' : ''})
              </option>
            ))}
          </select>
        </div>
      )}

      <nav className="flex-1 overflow-y-auto px-3 py-4 space-y-5">
        {navGroups.map((group) => (
          <div key={group.label} className="space-y-1">
            <div className="px-2.5 pb-1 text-[11px] font-medium text-slate-400">
              {group.label}
            </div>
            {group.items.map((item) => {
              const Icon = item.icon;
              const active = route === item.id;
              const navHotkey = NAV_HOTKEY_BY_ROUTE[item.id];
              return (
                <button
                  key={item.id}
                  onClick={() => navigate(item.id)}
                  title={navHotkey ? `${item.label} (${navHotkey.displayKey})` : item.label}
                  className={`w-full flex items-center gap-2.5 px-2.5 py-2 text-[13px] font-medium rounded-lg transition-colors whitespace-nowrap cursor-pointer ${
                    active
                      ? 'bg-teal-50 text-teal-800'
                      : 'text-slate-600 hover:bg-slate-50 hover:text-slate-900'
                  }`}
                >
                  <Icon className="w-4 h-4 shrink-0" />
                  <span className="truncate flex-1 text-left">{item.label}</span>
                  {item.id === 'inventory' && totalExpiryAlertCount > 0 && (
                    <span
                      className={`px-1.5 py-0.5 text-[10px] font-mono font-semibold rounded shrink-0 ${
                        expiryAlerts.expiredCount > 0
                          ? 'bg-red-100 text-red-700'
                          : 'bg-amber-100 text-amber-800'
                      }`}
                    >
                      {totalExpiryAlertCount}
                    </span>
                  )}
                  {item.id === 'approvals' && pendingApprovalCount > 0 && (
                    <span className="px-1.5 py-0.5 text-[10px] font-mono font-semibold rounded shrink-0 bg-amber-100 text-amber-800">
                      {pendingApprovalCount}
                    </span>
                  )}
                  {item.id === 'saas_admin' &&
                    signupRequests.filter((r) => r.status === 'pending').length > 0 && (
                      <span className="px-1.5 py-0.5 text-[10px] font-mono font-semibold rounded shrink-0 bg-amber-100 text-amber-800">
                        {signupRequests.filter((r) => r.status === 'pending').length}
                      </span>
                    )}
                </button>
              );
            })}
          </div>
        ))}
      </nav>

      <div className="p-3 border-t border-slate-200 space-y-2 shrink-0">
        {storeLicense && (
          <div className="px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded-lg text-[10px] text-slate-600 flex items-center justify-between">
            <span>{planConfigs[storeLicense.plan]?.label}</span>
            <span className="font-mono text-teal-700">
              {daysUntilExpiry(storeLicense.expiresAtMs)}d left
            </span>
          </div>
        )}
        <div className="px-2.5">
          <div className="text-xs font-medium text-slate-900 truncate">{store.name}</div>
          <div className="text-[11px] text-teal-700 font-medium truncate">
            {activeOperatorLabel}
          </div>
          <div className="text-[11px] text-slate-500 truncate">{user.email}</div>
        </div>
        <button
          onClick={() => void logOut()}
          className="w-full flex items-center gap-2 px-2.5 py-2 text-xs font-medium text-slate-600 hover:text-red-700 hover:bg-slate-50 rounded-lg transition-colors cursor-pointer"
        >
          <LogOut className="w-3.5 h-3.5" />
          <span>{t(lang, 'common.signOut')}</span>
        </button>
      </div>
    </div>
  );

  return (
    <ReadOnlyProvider value={isOwnerReadOnly}>
    <CriticalActionProvider lang={lang}>
    <div className="min-h-screen bg-[#F7F8FA] flex">
      {/* Desktop Sidebar */}
      <aside className="hidden lg:block fixed inset-y-0 left-0 z-30">{sidebarContent}</aside>

      {/* Mobile Drawer */}
      {mobileMenuOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex">
          <div
            className="fixed inset-0 bg-slate-900/40"
            onClick={() => setMobileMenuOpen(false)}
          />
          <div className="relative z-10 h-full">{sidebarContent}</div>
        </div>
      )}

      {/* Main Content */}
      <div className="flex-1 lg:pl-[240px] min-w-0 flex flex-col">
        <header className="sticky top-0 z-20 h-14 bg-white border-b border-slate-200 px-4 lg:px-6 flex items-center justify-between gap-4">
          <div className="flex items-center gap-3 min-w-0">
            <button
              onClick={() => setMobileMenuOpen(true)}
              aria-label="Open navigation"
              className="lg:hidden p-1.5 text-slate-600 hover:text-slate-900 cursor-pointer"
            >
              <Menu className="w-5 h-5" />
            </button>
            <h1 className="text-base font-semibold text-slate-900 truncate whitespace-nowrap">
              {routeTitle[route]}
            </h1>
            <OfflineIndicator variant="header" />
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <SyncStatusControl
              lang={lang}
              storeId={activeStoreId}
              onCheckAuthorization={handleCheckSyncAuthorization}
              onSyncComplete={() => {
                if (activeStoreId) {
                  void fetchTenantLicense(activeStoreId).then((lic) => {
                    if (lic) setStoreLicense(lic);
                  });
                }
              }}
            />
            <PWAInstallButton />
            {isOwnerOrAdminRole(accountRole) && members.some((m) => Boolean(m.pinHash) && m.status === 'active') && (
              <button
                onClick={() => setSwitchModalOpen(true)}
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200/70 rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                <UserCog className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">
                  {activeOperator ? activeOperator.displayName : 'Switch User'}
                </span>
              </button>
            )}
            {store.adminPinHash && (
              <button
                onClick={() => setIsLocked(true)}
                aria-label="Lock workspace"
                className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-slate-600 hover:text-slate-900 bg-slate-100 hover:bg-slate-200/70 rounded-md transition-colors cursor-pointer"
              >
                <Lock className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">Lock</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => setShortcutHelpOpen(true)}
              aria-label="Keyboard shortcuts"
              title={withShortcutTooltip(
                lang === 'my' ? 'Keyboard ဖြတ်လမ်းခလုတ်များ' : 'Keyboard Shortcuts',
                'general.help',
              )}
              className="inline-flex items-center gap-1 px-2 py-1.5 text-xs font-medium text-slate-600 hover:text-slate-900 bg-slate-100 hover:bg-slate-200/70 rounded-md transition-colors cursor-pointer"
            >
              <Keyboard className="w-3.5 h-3.5" />
              <kbd className="hidden md:inline text-[10px] font-mono text-slate-500">?</kbd>
            </button>
            <button
              onClick={() => setLang((prev) => (prev === 'en' ? 'my' : 'en'))}
              className="px-2.5 py-1.5 text-xs font-medium text-slate-600 hover:text-slate-900 bg-slate-100 hover:bg-slate-200/70 rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              {lang === 'en' ? 'မြန်မာ' : 'EN'}
            </button>
            {!isOwnerReadOnly && route !== 'pos' && canAccessRoute('pos', effectiveRole, effectivePermissions) && (
              <button
                onClick={() => navigate('pos')}
                title={withShortcutTooltip(t(lang, 'nav.pos'), 'nav.pos')}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                <ShoppingCart className="w-3.5 h-3.5" />
                <span>{t(lang, 'nav.pos')}</span>
              </button>
            )}
          </div>
        </header>

        <main className="flex-1 p-4 lg:p-6 max-w-[1600px] w-full mx-auto">
          <ErrorBoundary scope="route" resetKey={route}>
          <OfflineIndicator variant="mobile-banner" />
          {!isPlatformAdmin && !isSyncAuthorized && (
            <div className="mb-4 px-4 py-3 bg-slate-100 border border-slate-300 text-slate-800 rounded-xl flex flex-wrap items-center justify-between gap-3 text-xs">
              <div className="flex items-center gap-2.5">
                <Lock className="w-4 h-4 text-slate-600 shrink-0" />
                <span>
                  <span className="font-semibold">
                    {lang === 'my' ? 'Local-Only Mode (Cloud Sync ပိတ်ထားသည်):' : 'Local-Only Mode (Cloud Sync Locked):'}
                  </span>{' '}
                  {lang === 'my'
                    ? 'App Owner ခွင့်ပြုချက်ပေးထားသော Tenant များသာ Cloud Sync လုပ်ခွင့်ရှိပါသည်။ ဒေတာများကို စက်တွင်းတွင်သာ သိမ်းဆည်းနေပါသည်။'
                    : 'Only App Owner-authorized tenants can sync to the cloud. Changes remain saved locally on this device.'}
                </span>
              </div>
              <button
                type="button"
                disabled={checkingSyncAuth}
                onClick={() => void handleCheckSyncAuthorization()}
                className="px-3 py-1.5 text-xs font-medium bg-slate-900 hover:bg-slate-800 disabled:opacity-60 text-white rounded-lg whitespace-nowrap shrink-0 cursor-pointer"
              >
                {checkingSyncAuth
                  ? lang === 'my'
                    ? 'စစ်ဆေးနေ...'
                    : 'Checking...'
                  : lang === 'my'
                    ? 'ခွင့်ပြုချက် ပြန်စစ်မည်'
                    : 'Check Approval'}
              </button>
            </div>
          )}
          {isOwnerReadOnly && route !== 'saas_admin' && (
            <div className="mb-4 px-4 py-3 bg-slate-900 text-white rounded-xl flex flex-wrap items-center justify-between gap-3 text-xs">
              <div className="flex items-center gap-2.5">
                <Eye className="w-4 h-4 text-teal-300 shrink-0" />
                <span>
                  <span className="font-semibold">
                    {lang === 'my' ? 'App Owner (Read-Only Mode):' : 'App Owner (Read-Only Mode):'}
                  </span>{' '}
                  {lang === 'my'
                    ? 'User App ထဲတွင် ကြည့်ရှုစစ်ဆေးခြင်း (Read) နှင့် Local ပစ္စည်းပုံ / Barcode ထုတ်ယူခြင်းသာ ပြုလုပ်နိုင်ပါသည်။ ဆိုင်ဒေတာ ပြုပြင်ပြောင်းလဲမှုကို ကန့်သတ်ထားပါသည်။'
                    : 'Inspecting store data in read-only mode. Operational writes are blocked. Local-only product images & barcode labels remain available.'}
                </span>
              </div>
              <button
                type="button"
                onClick={() => navigate('saas_admin')}
                className="px-3 py-1.5 text-xs font-medium bg-teal-700 hover:bg-teal-600 text-white rounded-lg whitespace-nowrap shrink-0 cursor-pointer"
              >
                {lang === 'my' ? 'Rental Tenants သို့' : 'Rental Admin Console'}
              </button>
            </div>
          )}
          {(isPlatformAdmin || accountRole === 'owner') && !ownerSecurity?.totpEnabled && !twoFaBannerDismissed && (
            <div className="mb-4 px-4 py-3 bg-amber-50 border border-amber-200 rounded-xl flex flex-wrap items-center justify-between gap-3 text-xs">
              <div className="text-amber-900">
                <span className="font-semibold">
                  {lang === 'my' ? 'လုံခြုံရေး အကြံပြုချက်:' : 'Security Recommendation:'}
                </span>{' '}
                {lang === 'my'
                  ? 'ဆိုင်ပိုင်ရှင် အကောင့်အတွက် 2FA (Authenticator App) ကို မဖွင့်ရသေးပါ။ ဝင်ရောက်မှုတိုင်းကို ကာကွယ်ရန် ယခုဖွင့်ပါ။'
                  : 'Protect your owner account with a unique Two-Factor Authentication (TOTP) secret and single-use recovery codes.'}
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => setEnroll2FAOpen(true)}
                  className="px-3 py-1.5 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-lg cursor-pointer"
                >
                  {lang === 'my' ? '2FA ဖွင့်မည်' : 'Enable 2FA Now'}
                </button>
                <button
                  type="button"
                  onClick={() => setTwoFaBannerDismissed(true)}
                  className="px-2 py-1.5 text-xs text-amber-800 hover:underline cursor-pointer"
                >
                  {lang === 'my' ? 'နောက်မှ' : 'Dismiss'}
                </button>
              </div>
            </div>
          )}
          {totalExpiryAlertCount > 0 && !expiryBannerDismissed && route !== 'saas_admin' && (
            <div
              className={`mb-4 px-4 py-3 border rounded-xl flex flex-wrap items-center justify-between gap-3 text-xs ${
                expiryAlerts.expiredCount > 0
                  ? 'bg-red-50 border-red-200 text-red-900'
                  : 'bg-amber-50 border-amber-200 text-amber-900'
              }`}
            >
              <div className="flex items-center gap-2.5">
                <AlertTriangle
                  className={`w-4 h-4 shrink-0 ${
                    expiryAlerts.expiredCount > 0 ? 'text-red-600' : 'text-amber-600'
                  }`}
                />
                <span>
                  <span className="font-semibold">
                    {lang === 'my'
                      ? expiryAlerts.expiredCount > 0
                        ? 'သက်တမ်းကုန် သတိပေးချက် (Expiry Alarm):'
                        : 'သက်တမ်းကုန်ခါနီး သတိပေးချက်:'
                      : expiryAlerts.expiredCount > 0
                        ? 'Expiry Alarm:'
                        : 'Expiry Warning:'}
                  </span>{' '}
                  {lang === 'my'
                    ? `သက်တမ်းကုန်ပြီး ${expiryAlerts.expiredCount} ခု (${expiryAlerts.expiredUnits} units) · ရက်ပိုင်းအတွင်းကုန်မည် ${expiryAlerts.expiringSoonCount} ခု (${expiryAlerts.expiringSoonUnits} units)`
                    : `${expiryAlerts.expiredCount} expired (${expiryAlerts.expiredUnits} units) · ${expiryAlerts.expiringSoonCount} expiring soon (${expiryAlerts.expiringSoonUnits} units)`}
                </span>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => navigate('inventory')}
                  className={`px-3 py-1.5 text-xs font-medium text-white rounded-lg cursor-pointer ${
                    expiryAlerts.expiredCount > 0
                      ? 'bg-red-700 hover:bg-red-800'
                      : 'bg-amber-600 hover:bg-amber-700'
                  }`}
                >
                  {lang === 'my' ? 'စစ်ဆေးမည်' : 'View Inventory'}
                </button>
                <button
                  type="button"
                  onClick={() => setExpiryBannerDismissed(true)}
                  className="px-2 py-1.5 text-xs hover:underline cursor-pointer"
                >
                  {lang === 'my' ? 'ပိတ်မည်' : 'Dismiss'}
                </button>
              </div>
            </div>
          )}
          {route === 'dashboard' && (
            <DashboardView
              store={store}
              products={products}
              sales={sales}
              fifoLots={fifoLots}
              lang={lang}
              localSampleMode={localSampleMode}
              isSyncAuthorized={isSyncAuthorized}
              onNavigate={navigate}
              onSelectSale={(sale) => setReceiptSale(sale)}
              onSeedSample={handleSeedSample}
              onClearLocalSample={handleClearLocalSample}
            />
          )}
          {route === 'pos' && effectivePermissions.pos && (
            <PosView
              store={store}
              categories={effectivePosCategories}
              warehouses={effectivePosWarehouses}
              products={effectivePosProducts}
              customers={effectivePosCustomers}
              fifoLots={effectivePosFifoLots}
              pricingRules={pricingRules}
              lang={lang}
              maxDiscountPct={effectiveMaxDiscountPct}
              defaultWarehouseId={effectiveWarehouseId}
              approvalRequests={approvalRequests}
              members={members}
              maker={currentMakerActor}
              isSyncAuthorized={isSyncAuthorized}
              warehousesLoaded={warehousesLoaded}
              onCheckSyncAuthorization={handleCheckSyncAuthorization}
              onOpenSettings={
                effectivePermissions.settings ? () => navigate('settings') : undefined
              }
              lanMode={lanMode}
              lanHostStatus={lanHostStatus}
              incomingLanScan={incomingLanScan}
              secondaryConfig={secondaryLanConfig}
              secondaryConnected={secondaryLanConnected}
              onSecondaryQueueChanged={() =>
                setSecondaryPendingCount(loadSecondaryPendingSales().length)
              }
              onOpenApprovals={() => navigate('approvals')}
              hotkeyHandlersRef={posHotkeysRef}
              onOpenShortcutsHelp={() => setShortcutHelpOpen(true)}
              onNavigateSales={() => {
                setSalesInitialTab('history');
                navigate('sales');
              }}
              openConflictCount={openSyncConflictCount}
              onOpenSyncConflicts={() => {
                setSalesInitialTab('conflicts');
                navigate('sales');
              }}
              onSaleCompleted={(sale) => {
                lastSaleRef.current = sale;
                setReceiptSale(sale);
              }}
            />
          )}
          {route === 'sales' && effectivePermissions.sales && (
            <SalesView
              store={store}
              sales={sales}
              refunds={refunds}
              products={overlaidStock.products}
              fifoLots={overlaidStock.fifoLots}
              warehouses={warehouses}
              syncConflicts={mergedSyncConflicts}
              canResolveConflicts={isManagerUpRole(effectiveRole) && !isOwnerReadOnly}
              actorEmail={user?.email || undefined}
              initialTab={salesInitialTab}
              approvalRequests={approvalRequests}
              members={members}
              maker={currentMakerActor}
              onOpenApprovals={() => navigate('approvals')}
              onViewReceipt={(sale) => setReceiptSale(sale)}
            />
          )}
          {route === 'approvals' && (
            <ApprovalsView
              store={store}
              warehouses={warehouses}
              sales={sales}
              products={products}
              categories={categories}
              customers={customers}
              suppliers={suppliers}
              fifoLots={fifoLots}
              requests={approvalRequests}
              currentActor={currentMakerActor}
              currentRole={effectiveRole}
              isOwnerOrAdmin={isOwnerOrAdminRole(effectiveRole)}
              onOpenPosWithCart={() => navigate('pos')}
              onPolicySaved={(approvalPolicy) => setStore({ ...store, approvalPolicy })}
            />
          )}
          {route === 'products' && effectivePermissions.products && (
            <ProductsView
              store={store}
              products={overlaidStock.products}
              categories={categories}
              warehouses={warehouses}
              lang={lang}
              onOpenBatchImport={
                !isOwnerReadOnly && effectivePermissions.importBackup
                  ? () => navigate('import_backup')
                  : undefined
              }
              onOpenBarcodes={() => navigate('barcodes')}
              onSeedSample={handleSeedSample}
            />
          )}
          {route === 'inventory' && effectivePermissions.inventory && (
            <InventoryView
              store={store}
              products={overlaidStock.products}
              warehouses={warehouses}
              fifoLots={overlaidStock.fifoLots}
              movements={movements}
              auditLogs={auditLogs}
              approvalRequests={approvalRequests}
              members={members}
              maker={currentMakerActor}
              onOpenApprovals={() => navigate('approvals')}
              onOpenBarcodes={() => navigate('barcodes')}
            />
          )}
          {route === 'stock_transfers' && effectivePermissions.inventory && (
            <StockTransfersView
              store={store}
              warehouses={warehouses}
              products={overlaidStock.products}
              fifoLots={overlaidStock.fifoLots}
              movements={movements}
              stockTransfers={stockTransfers}
              actor={currentMakerActor}
              effectiveRole={effectiveRole}
              onOpenApprovals={() => navigate('approvals')}
            />
          )}
          {route === 'barcodes' && (effectivePermissions.products || effectivePermissions.inventory) && (
            <BarcodesView
              store={store}
              products={products}
              categories={categories}
              lang={lang}
            />
          )}
          {route === 'pricing' && effectivePermissions.pricing && (
            <PricingView
              store={store}
              rules={pricingRules}
              categories={categories}
              products={products}
              members={members}
              approvalRequests={approvalRequests}
              maker={currentMakerActor}
              ownerEmail={accountRole === 'owner' ? user.email : null}
              onOpenApprovals={() => navigate('approvals')}
            />
          )}
          {route === 'purchases' && effectivePermissions.purchases && (
            <PurchasesView
              store={store}
              purchases={purchases}
              suppliers={suppliers}
              warehouses={warehouses}
              products={products}
              shifts={shifts}
              approvalRequests={approvalRequests}
              members={members}
              maker={currentMakerActor}
              ownerEmail={accountRole === 'owner' ? user.email : null}
              onOpenApprovals={() => navigate('approvals')}
            />
          )}
          {route === 'expenses' && effectivePermissions.expenses && (
            <ExpensesView store={store} expenses={expenses} />
          )}
          {route === 'shifts' && effectivePermissions.shifts && (
            <ShiftsView
              store={store}
              shifts={shifts}
              sales={sales}
              cashDrawerTransactions={cashDrawerTransactions}
              supplierPayments={supplierPayments}
            />
          )}
          {route === 'customers' && effectivePermissions.customers && (
            <CustomersView store={store} customers={customers} />
          )}
          {route === 'suppliers' && effectivePermissions.suppliers && (
            <SuppliersView
              store={store}
              suppliers={suppliers}
              purchases={purchases}
              supplierPayments={supplierPayments}
              shifts={shifts}
              members={members}
              maker={currentMakerActor}
              currentRole={effectiveRole}
              onOpenApprovals={() => navigate('approvals')}
            />
          )}
          {route === 'reports' && effectivePermissions.reports && (
            <ReportsView
              store={store}
              sales={sales}
              purchases={purchases}
              expenses={expenses}
              products={products}
              fifoLots={fifoLots}
              categories={categories}
              customers={customers}
              suppliers={suppliers}
              supplierPayments={supplierPayments}
              shifts={shifts}
              refunds={refunds}
              journalEntries={journalEntries}
              movements={movements}
              cashDrawerTransactions={cashDrawerTransactions}
              warehouses={warehouses}
              canReverseEntries={isManagerUpRole(effectiveRole) || isPlatformAdmin}
            />
          )}
          {route === 'import_backup' && effectivePermissions.importBackup && (
            <ImportExportView
              store={store}
              categories={categories}
              warehouses={warehouses}
              products={products}
              fifoLots={fifoLots}
              customers={customers}
              suppliers={suppliers}
              sales={sales}
              purchases={purchases}
              refunds={refunds}
              movements={movements}
              auditLogs={auditLogs}
              pricingRules={pricingRules}
              expenses={expenses}
              shifts={shifts}
              members={members}
              license={storeLicense}
              maker={currentMakerActor}
              ownerEmail={accountRole === 'owner' ? user.email : null}
              onOpenApprovals={() => navigate('approvals')}
            />
          )}
          {route === 'saas_admin' && isPlatformAdmin && (
            <SaasAdminView
              licenses={allLicenses}
              payments={allPayments}
              signupRequests={signupRequests}
              planConfigs={planConfigs}
              platformSessionPolicy={platformSessionPolicy}
              activeUserSessions={activeUserSessions}
              currentSession={activeSession}
              idleRemainingSeconds={idleGuard.remainingSeconds}
              lastHeartbeatAtMs={idleGuard.lastHeartbeatAtMs}
              onPlatformSessionPolicySaved={setPlatformSessionPolicy}
              onRefreshRequests={async () => {
                const list = await fetchSignupRequestsFromServer();
                setSignupRequests(list);
              }}
              adminEmail={user.email}
            />
          )}
          {route === 'users' && isOwnerOrAdminRole(effectiveRole) && (
            <UsersView
              store={store}
              ownerEmail={accountRole === 'owner' ? user.email : null}
              currentRole={effectiveRole}
              members={members}
              warehouses={warehouses}
              auditLogs={auditLogs}
            />
          )}
          {route === 'audit' && isManagerUpRole(effectiveRole) && (
            <AuditView logs={auditLogs} ownerChangeLogs={ownerChangeLogs} />
          )}
          {route === 'billing_portal' && isOwnerOrAdminRole(effectiveRole) && storeLicense && (
            <BillingPortalView
              store={store}
              license={storeLicense}
              payments={isPlatformAdmin ? allPayments : tenantOwnPayments}
              commissionSettlements={tenantCommissionSettlements}
              products={products}
              members={members}
              sales={sales}
              planConfigs={planConfigs}
              userEmail={user.email}
            />
          )}
          {route === 'settings' && isOwnerOrAdminRole(effectiveRole) && (
            <SettingsView
              store={store}
              warehouses={warehouses}
              isStoreOwner={accountRole === 'owner'}
              canManageWarehouses={isOwnerOrAdminRole(effectiveRole) && !isOwnerReadOnly}
              actorEmail={userEmail}
              ownerUid={uid}
              ownerSecurity={ownerSecurity}
              platformSessionPolicy={platformSessionPolicy}
              currentSession={activeSession}
              idleRemainingSeconds={idleGuard.remainingSeconds}
              lanMode={lanMode}
              onLanModeChange={handleLanModeChange}
              lanHostStatus={lanHostStatus}
              onLanHostStatusChange={setLanHostStatus}
              lanCatalogSnapshot={lanCatalogSnapshot}
              secondaryLanConfig={secondaryLanConfig}
              secondaryLanConnected={secondaryLanConnected}
              secondaryPendingCount={secondaryPendingCount}
              onSecondaryLanConfigChange={setSecondaryLanConfig}
              onSecondaryLanRefresh={refreshSecondaryCatalogAndQueue}
              onHostFlushToCloud={handleHostFlushToCloud}
              onRequestEnroll2FA={() => setEnroll2FAOpen(true)}
              onOwnerSecurityChanged={(next) => {
                setOwnerSecurity(next);
                if (next && !next.totpEnabled) {
                  setTwoFactorVerified(true);
                }
              }}
              onCheckSyncAuthorization={handleCheckSyncAuthorization}
              onSaved={(updates) => {
                setStore({ ...store, ...updates });
                if (updates.language) setLang(updates.language);
              }}
            />
          )}
          </ErrorBoundary>
        </main>
      </div>

      {receiptSale && (
        <ReceiptModal
          sale={receiptSale}
          store={store}
          onClose={() => setReceiptSale(null)}
        />
      )}
      {shortcutHelpOpen && (
        <ShortcutHelpModal
          lang={lang}
          onClose={() => setShortcutHelpOpen(false)}
        />
      )}
      {switchModalOpen && (
        <OperatorSwitchModal
          store={store}
          members={members}
          activeOperator={activeOperator}
          onSelectOperator={(op) => setActiveOperator(op)}
          onClose={() => setSwitchModalOpen(false)}
        />
      )}
      {isLocked && (
        <AppLockModal
          store={store}
          onUnlock={() => setIsLocked(false)}
          onSignOut={() => {
            setIsLocked(false);
            void logOut();
          }}
        />
      )}
      {idleGuard.warningOpen && (
        <IdleWarningModal
          remainingSeconds={idleGuard.remainingSeconds}
          idleTimeoutMinutes={activeSessionPolicy.idleTimeoutMinutes}
          lang={lang}
          onStaySignedIn={() => idleGuard.resetActivity()}
          onLogOutNow={() => void logOut()}
        />
      )}
    </div>
    </CriticalActionProvider>
    </ReadOnlyProvider>
  );
}

export default function App() {
  return (
    <ErrorBoundary>
      <NexoraWorkspace />
    </ErrorBoundary>
  );
}
