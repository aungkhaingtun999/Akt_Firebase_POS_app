import { useState } from 'react';
import {
  Check,
  Clock,
  Cloud,
  CloudOff,
  Copy,
  CreditCard,
  ExternalLink,
  HardDrive,
  Laptop,
  Lock,
  Plus,
  RefreshCw,
  Save,
  ShieldCheck,
  Smartphone,
  Trash2,
} from 'lucide-react';
import { useCriticalAction } from '../components/CriticalActionModal';
import { MultiDeviceSyncCard } from '../components/MultiDeviceSyncCard';
import { useSyncState } from '../components/SyncStatusControl';
import {
  buildTenantPinScope,
  generateSaltHex,
  hashScopedSecret,
  verifyScopedSecret,
} from '../lib/crypto';
import {
  buildPinRateLimitScope,
  clearScopedFailures,
  getRateLimitStatus,
  recordScopedFailure,
} from '../lib/securityRateLimit';
import { PAYMENT_METHOD_LABELS } from '../lib/format';
import type {
  DeviceSyncMode,
  LanCatalogSnapshot,
  LanHostStatus,
  SecondaryLanConfig,
} from '../lib/lanSync';
import { resolvePaymentConfig, validatePaymentConfig } from '../lib/payments';
import { useReadOnly } from '../lib/readOnly';
import {
  DEFAULT_SESSION_POLICY,
  formatCountdownMmSs,
  getCurrentDeviceInfo,
} from '../lib/sessionPolicy';
import { formatRelativeSyncTime, syncManager } from '../lib/syncManager';
import { generateRecoveryCodes } from '../lib/totp';
import { toggleStoreLock, updateStoreAdminPin } from '../services/erpAdvancedService';
import { saveWarehouse, updateStoreSettings } from '../services/erpService';
import { disableOwnerTotp, updateRecoveryCodes } from '../services/ownerGovernanceService';
import type {
  CurrencyCode,
  LanguageCode,
  OwnerSecurityConfig,
  PaymentMethod,
  SessionSecurityPolicy,
  StockMethod,
  StoreSettings,
  UserSessionLock,
  Warehouse,
} from '../types/erp';

interface SettingsViewProps {
  store: StoreSettings;
  warehouses: Warehouse[];
  isStoreOwner?: boolean;
  ownerUid?: string;
  ownerSecurity?: OwnerSecurityConfig | null;
  platformSessionPolicy?: SessionSecurityPolicy;
  currentSession?: UserSessionLock | null;
  idleRemainingSeconds?: number;
  lanMode?: DeviceSyncMode;
  onLanModeChange?: (mode: DeviceSyncMode) => void;
  lanHostStatus?: LanHostStatus | null;
  onLanHostStatusChange?: (status: LanHostStatus | null) => void;
  lanCatalogSnapshot?: LanCatalogSnapshot;
  secondaryLanConfig?: SecondaryLanConfig | null;
  secondaryLanConnected?: boolean;
  secondaryPendingCount?: number;
  onSecondaryLanConfigChange?: (cfg: SecondaryLanConfig | null) => void;
  onSecondaryLanRefresh?: () => Promise<void>;
  onHostFlushToCloud?: () => Promise<{ synced: number; failed: number; remaining: number; lastError: string | null }>;
  onRequestEnroll2FA?: () => void;
  onOwnerSecurityChanged?: (next: OwnerSecurityConfig | null) => void;
  onCheckSyncAuthorization?: () => Promise<boolean>;
  onSaved: (updates: Partial<StoreSettings>) => void;
}

const QR_METHODS: PaymentMethod[] = ['kbzpay', 'wavepay', 'ayapay', 'cbpay', 'mmqr'];

export function SettingsView({
  store,
  warehouses,
  isStoreOwner = false,
  ownerUid,
  ownerSecurity,
  platformSessionPolicy = DEFAULT_SESSION_POLICY,
  currentSession,
  idleRemainingSeconds = 0,
  lanMode = 'standalone',
  onLanModeChange,
  lanHostStatus = null,
  onLanHostStatusChange,
  lanCatalogSnapshot,
  secondaryLanConfig = null,
  secondaryLanConnected = false,
  secondaryPendingCount = 0,
  onSecondaryLanConfigChange,
  onSecondaryLanRefresh,
  onHostFlushToCloud,
  onRequestEnroll2FA,
  onOwnerSecurityChanged,
  onCheckSyncAuthorization,
  onSaved,
}: SettingsViewProps) {
  const confirmAction = useCriticalAction();
  const readOnly = useReadOnly();
  const syncState = useSyncState();
  const [newRecoveryCodes, setNewRecoveryCodes] = useState<string[] | null>(null);
  const [copiedRecovery, setCopiedRecovery] = useState(false);
  const [twoFaMsg, setTwoFaMsg] = useState('');
  const [checkingSyncAuth, setCheckingSyncAuth] = useState(false);
  const [syncAuthFeedback, setSyncAuthFeedback] = useState('');
  const [name, setName] = useState(store.name);
  const [nameMm, setNameMm] = useState(store.nameMm ?? '');
  const [phone, setPhone] = useState(store.phone ?? '');
  const [address, setAddress] = useState(store.address ?? '');
  const [currency, setCurrency] = useState<CurrencyCode>(store.currency);
  const [taxRate, setTaxRate] = useState(store.taxRate);
  const [taxMode, setTaxMode] = useState<'exclusive' | 'inclusive'>(store.taxMode ?? 'exclusive');
  const [taxLabel, setTaxLabel] = useState(store.taxLabel ?? 'Commercial Tax');
  const [taxRegistrationNo, setTaxRegistrationNo] = useState(store.taxRegistrationNo ?? '');
  const [lowStockThreshold, setLowStockThreshold] = useState(store.lowStockThreshold);
  const [stockMethod, setStockMethod] = useState<StockMethod>(store.stockMethod ?? 'FIFO');
  const [expiryAlertDays, setExpiryAlertDays] = useState<number>(store.expiryAlertDays ?? 30);
  const [receiptFooter, setReceiptFooter] = useState(store.receiptFooter ?? '');
  const [language, setLanguage] = useState<LanguageCode>(store.language ?? 'en');
  const [paymentAccounts, setPaymentAccounts] = useState(store.paymentAccounts ?? {});
  const [saving, setSaving] = useState(false);
  const [savedMsg, setSavedMsg] = useState('');

  const [whCode, setWhCode] = useState('');
  const [whName, setWhName] = useState('');
  const [whLoc, setWhLoc] = useState('');

  // Store Admin Password / Lock PIN
  const [currentPin, setCurrentPin] = useState('');
  const [newPin, setNewPin] = useState('');
  const [confirmPin, setConfirmPin] = useState('');
  const [lockEnabled, setLockEnabled] = useState(Boolean(store.lockEnabled));
  const [secSaving, setSecSaving] = useState(false);
  const [secMsg, setSecMsg] = useState('');
  const [secErr, setSecErr] = useState('');

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (readOnly) return;
    const safeTax = Math.max(0, Math.min(50, Number(taxRate) || 0));
    const cleanTaxLabel = taxLabel.trim().slice(0, 40) || 'Commercial Tax';
    const cleanTaxReg = taxRegistrationNo.trim().slice(0, 64);
    const prevTaxMode = store.taxMode ?? 'exclusive';
    const prevTaxLabel = store.taxLabel ?? 'Commercial Tax';
    const prevTaxReg = store.taxRegistrationNo ?? '';
    const financialChanged =
      currency !== store.currency ||
      safeTax !== store.taxRate ||
      taxMode !== prevTaxMode ||
      cleanTaxLabel !== prevTaxLabel ||
      cleanTaxReg !== prevTaxReg ||
      JSON.stringify(paymentAccounts) !== JSON.stringify(store.paymentAccounts ?? {});

    if (financialChanged) {
      const diffs: string[] = [];
      if (currency !== store.currency) diffs.push(`currency=${store.currency}→${currency}`);
      if (safeTax !== store.taxRate) diffs.push(`tax=${store.taxRate}%→${safeTax}%`);
      if (taxMode !== prevTaxMode) diffs.push(`taxMode=${prevTaxMode}→${taxMode}`);
      if (cleanTaxLabel !== prevTaxLabel) diffs.push(`taxLabel=${prevTaxLabel}→${cleanTaxLabel}`);
      if (cleanTaxReg !== prevTaxReg) diffs.push(`taxId=${prevTaxReg || 'none'}→${cleanTaxReg || 'none'}`);
      if (JSON.stringify(paymentAccounts) !== JSON.stringify(store.paymentAccounts ?? {})) {
        diffs.push('paymentQR=updated');
      }
      const check = await confirmAction({
        severity: 'critical',
        title: 'Confirm Financial / Payment Settings Change',
        description: 'Currency, tax rate, and QR payment accounts directly affect live POS receipts and checkout totals.',
        target: store.name,
        action: 'UPDATE_FINANCIAL_SETTINGS',
        entity: 'settings',
        storeId: store.id,
        beforeAfter: diffs.join(', '),
        confirmLabel: 'Save Financial Changes',
      });
      if (!check.confirmed) return;
    }

    setSaving(true);
    setSavedMsg('');
    try {
      const updates = {
        name: name.trim() || 'Akt_A_SS Store',
        nameMm: nameMm.trim(),
        phone: phone.trim(),
        address: address.trim(),
        currency,
        taxRate: safeTax,
        taxMode,
        taxLabel: cleanTaxLabel,
        taxRegistrationNo: cleanTaxReg,
        lowStockThreshold: Math.max(0, Number(lowStockThreshold) || 0),
        stockMethod,
        expiryAlertDays: Math.max(1, Math.min(365, Math.round(Number(expiryAlertDays) || 30))),
        receiptFooter: receiptFooter.trim(),
        language,
        paymentAccounts,
      };
      await updateStoreSettings(store.id, updates);
      onSaved(updates);
      setSavedMsg('Settings saved.');
    } finally {
      setSaving(false);
    }
  };

  const handleAddWarehouse = async (e: React.FormEvent) => {
    e.preventDefault();
    if (readOnly || !whCode.trim() || !whName.trim()) return;
    await saveWarehouse(store.id, {
      code: whCode,
      name: whName,
      location: whLoc,
      isDefault: false,
    });
    setWhCode('');
    setWhName('');
    setWhLoc('');
  };

  const handleSavePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (readOnly) return;
    setSecMsg('');
    setSecErr('');
    if (newPin.trim().length < 4) {
      setSecErr('New password / PIN must be at least 4 characters.');
      return;
    }
    if (newPin !== confirmPin) {
      setSecErr('New password and confirmation do not match.');
      return;
    }
    const check = await confirmAction({
      severity: 'critical',
      title: store.adminPinHash ? 'Change Store Admin Password / PIN' : 'Set Store Admin Password / PIN',
      description: 'Updating the register lock password changes who can unlock this terminal after reload.',
      target: store.name,
      action: 'UPDATE_STORE_PIN',
      entity: 'security',
      storeId: store.id,
      beforeAfter: `lockEnabled=${lockEnabled}`,
      confirmLabel: 'Confirm Password Change',
    });
    if (!check.confirmed) return;

    setSecSaving(true);
    try {
      const pinScope = buildTenantPinScope(store.id, 'owner');
      const rlScope = buildPinRateLimitScope(store.id, 'owner_settings');
      const rl = getRateLimitStatus(rlScope);
      if (rl.locked) {
        setSecErr(`Too many incorrect PIN attempts. Retry in ${rl.remainingSeconds}s.`);
        return;
      }
      if (store.adminPinHash && store.adminPinSalt) {
        const valid = await verifyScopedSecret(
          currentPin,
          store.adminPinSalt,
          store.adminPinHash,
          pinScope,
        );
        if (!valid) {
          const nextRl = recordScopedFailure(rlScope);
          setSecErr(
            nextRl.lockUntilMs > Date.now()
              ? `Current store password / PIN is incorrect. Locked for ${Math.ceil((nextRl.lockUntilMs - Date.now()) / 1000)}s.`
              : 'Current store password / PIN is incorrect.',
          );
          return;
        }
        clearScopedFailures(rlScope);
      }
      const salt = generateSaltHex();
      const hash = await hashScopedSecret(newPin, salt, pinScope);
      await updateStoreAdminPin(store.id, hash, salt, lockEnabled);
      onSaved({ adminPinHash: hash, adminPinSalt: salt, lockEnabled });
      setCurrentPin('');
      setNewPin('');
      setConfirmPin('');
      setSecMsg('Store admin password / PIN updated successfully.');
    } finally {
      setSecSaving(false);
    }
  };

  const handleRegenerateCodes = async () => {
    if (!ownerUid || !ownerSecurity) return;
    const check = await confirmAction({
      severity: 'critical',
      title: 'Regenerate 2FA Recovery Codes',
      description: 'Your previous recovery codes will immediately stop working. Save the new set in a secure offline location.',
      target: ownerSecurity.email,
      action: 'REGENERATE_2FA_CODES',
      entity: 'ownerSecurity',
      storeId: store.id,
      requireKeyword: 'RESET',
      confirmLabel: 'Regenerate Codes',
    });
    if (!check.confirmed) return;
    const { plainCodes, hashedEntries, recoverySetId } = await generateRecoveryCodes(8, ownerUid);
    await updateRecoveryCodes({ ownerUid, recoveryCodeHashes: hashedEntries, recoverySetId });
    setNewRecoveryCodes(plainCodes);
    setTwoFaMsg('New unique recovery codes generated. Copy and store them safely.');
    onOwnerSecurityChanged?.({
      ...ownerSecurity,
      recoveryCodeHashes: hashedEntries,
      recoverySetId,
      usedRecoveryCount: 0,
    });
  };

  const handleDisable2FA = async () => {
    if (!ownerUid || !ownerSecurity) return;
    const check = await confirmAction({
      severity: 'critical',
      title: 'Disable Owner Two-Factor Authentication (2FA)',
      description: 'Disabling 2FA removes the authenticator code requirement when logging in as the owner.',
      target: ownerSecurity.email,
      action: 'DISABLE_OWNER_2FA',
      entity: 'ownerSecurity',
      storeId: store.id,
      beforeAfter: 'totpEnabled=true → false',
      requireKeyword: 'DISABLE',
      confirmLabel: 'Disable 2FA',
    });
    if (!check.confirmed) return;
    await disableOwnerTotp(ownerUid);
    setNewRecoveryCodes(null);
    setTwoFaMsg('Owner 2FA has been disabled.');
    onOwnerSecurityChanged?.({
      ...ownerSecurity,
      totpEnabled: false,
      totpSecret: '',
      recoveryCodeHashes: [],
      recoverySetId: '',
      usedRecoveryCount: 0,
      lastUsedTotpStep: 0,
    });
  };

  const handleToggleLock = async (next: boolean) => {
    if (readOnly) return;
    setLockEnabled(next);
    if (!store.adminPinHash) return;
    await toggleStoreLock(store.id, next);
    onSaved({ lockEnabled: next });
  };

  return (
    <div className="space-y-6 max-w-4xl">
      <form onSubmit={handleSave} className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between">
          <div>
            <h2 className="text-sm font-semibold text-slate-900">Store Profile & ERP Configuration</h2>
            <p className="text-xs text-slate-500">Printed on receipts and applied across POS checkout.</p>
          </div>
          {readOnly ? (
            <span className="px-2.5 py-1 text-[11px] font-medium text-slate-600 bg-slate-100 border border-slate-200 rounded-md">
              Read-Only Mode
            </span>
          ) : (
            <button
              type="submit"
              disabled={saving}
              className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-lg cursor-pointer"
            >
              <Save className="w-3.5 h-3.5" />
              <span>{saving ? 'Saving...' : 'Save Changes'}</span>
            </button>
          )}
        </div>

        <fieldset disabled={readOnly} className="p-6 space-y-6 text-xs disabled:opacity-75">
          {savedMsg && (
            <div className="p-2.5 bg-emerald-50 border border-emerald-200 text-emerald-800 rounded-lg">
              {savedMsg}
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-slate-600 mb-1">Store Name (English) *</label>
              <input required value={name} onChange={(e) => setName(e.target.value)} className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg" />
            </div>
            <div>
              <label className="block text-slate-600 mb-1">Store Name (Myanmar)</label>
              <input value={nameMm} onChange={(e) => setNameMm(e.target.value)} className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg" />
            </div>
            <div>
              <label className="block text-slate-600 mb-1">Phone</label>
              <input value={phone} onChange={(e) => setPhone(e.target.value)} className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg font-mono" />
            </div>
            <div>
              <label className="block text-slate-600 mb-1">Address</label>
              <input value={address} onChange={(e) => setAddress(e.target.value)} className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg" />
            </div>
            <div>
              <label className="block text-slate-600 mb-1">Currency</label>
              <select value={currency} onChange={(e) => setCurrency(e.target.value as CurrencyCode)} className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg">
                <option value="MMK">MMK (Kyat)</option>
                <option value="USD">USD ($)</option>
                <option value="THB">THB (฿)</option>
              </select>
            </div>
            <div>
              <label className="block text-slate-600 mb-1">Interface Language</label>
              <select value={language} onChange={(e) => setLanguage(e.target.value as LanguageCode)} className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg">
                <option value="en">English</option>
                <option value="my">မြန်မာ (Myanmar)</option>
              </select>
            </div>
            <div>
              <label className="block text-slate-600 mb-1">Default Commercial Tax (%)</label>
              <input type="number" min={0} max={50} step="0.5" value={taxRate} onChange={(e) => setTaxRate(Number(e.target.value) || 0)} className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg font-mono" />
            </div>
            <div>
              <label className="block text-slate-600 mb-1">Tax Calculation Mode</label>
              <select value={taxMode} onChange={(e) => setTaxMode(e.target.value as 'exclusive' | 'inclusive')} className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg">
                <option value="exclusive">Exclusive (Added on top of subtotal)</option>
                <option value="inclusive">Inclusive (Extracted from shelf price)</option>
              </select>
            </div>
            <div>
              <label className="block text-slate-600 mb-1">Tax Label (Receipt & Reports)</label>
              <input maxLength={40} value={taxLabel} onChange={(e) => setTaxLabel(e.target.value)} placeholder="Commercial Tax" className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg" />
            </div>
            <div>
              <label className="block text-slate-600 mb-1">Tax Registration No / TIN</label>
              <input maxLength={64} value={taxRegistrationNo} onChange={(e) => setTaxRegistrationNo(e.target.value)} placeholder="Optional Tax ID for compliance receipts" className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg font-mono" />
            </div>
            <div>
              <label className="block text-slate-600 mb-1">Default Low Stock Alert Threshold</label>
              <input type="number" min={0} value={lowStockThreshold} onChange={(e) => setLowStockThreshold(Number(e.target.value) || 0)} className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg font-mono" />
            </div>
            <div>
              <label className="block text-slate-600 mb-1">
                {language === 'my'
                  ? 'ကုန်ပစ္စည်း ရောင်းချမှု စနစ် (FIFO / FEFO)'
                  : 'Stock Dispatch Policy (FIFO / FEFO)'}
              </label>
              <select
                value={stockMethod}
                onChange={(e) => setStockMethod(e.target.value as StockMethod)}
                className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg"
              >
                <option value="FIFO">
                  FIFO — First In, First Out (အရင်ဝင် အရင်ထွက်)
                </option>
                <option value="FEFO">
                  FEFO — First Expired, First Out (သက်တမ်းကုန်ခါနီး အရင်ထွက်)
                </option>
              </select>
            </div>
            <div>
              <label className="block text-slate-600 mb-1">
                {language === 'my'
                  ? 'သက်တမ်းကုန် ကြိုတင်သတိပေးရက် (Alarm Days)'
                  : 'Expiry Alarm Lead Time (Days)'}
              </label>
              <input
                type="number"
                min={1}
                max={365}
                value={expiryAlertDays}
                onChange={(e) => setExpiryAlertDays(Number(e.target.value) || 30)}
                className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg font-mono"
              />
            </div>
            <div className="sm:col-span-2">
              <label className="block text-slate-600 mb-1">Receipt Footer Message</label>
              <input value={receiptFooter} onChange={(e) => setReceiptFooter(e.target.value)} className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg" />
            </div>
          </div>

          <div className="pt-4 border-t border-slate-200 space-y-3">
            <h3 className="text-sm font-semibold text-slate-900">Myanmar Payment QR Accounts</h3>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {QR_METHODS.map((m) => (
                <div key={m} className="p-3 bg-slate-50 border border-slate-200 rounded-lg space-y-2">
                  <div className="font-medium text-slate-900">{PAYMENT_METHOD_LABELS[m]}</div>
                  <input
                    placeholder="Account name"
                    value={paymentAccounts[m]?.accountName ?? ''}
                    onChange={(e) =>
                      setPaymentAccounts({
                        ...paymentAccounts,
                        [m]: {
                          accountName: e.target.value,
                          accountNo: paymentAccounts[m]?.accountNo ?? '',
                        },
                      })
                    }
                    className="w-full px-2.5 py-1.5 bg-white border border-slate-200 rounded"
                  />
                  <input
                    placeholder="Phone / Merchant ID"
                    value={paymentAccounts[m]?.accountNo ?? ''}
                    onChange={(e) =>
                      setPaymentAccounts({
                        ...paymentAccounts,
                        [m]: {
                          accountName: paymentAccounts[m]?.accountName ?? '',
                          accountNo: e.target.value,
                        },
                      })
                    }
                    className="w-full px-2.5 py-1.5 bg-white border border-slate-200 rounded font-mono"
                  />
                </div>
              ))}
            </div>
          </div>
        </fieldset>
      </form>

      <div className="bg-white border border-slate-200 rounded-xl p-6 space-y-4 text-xs">
        <div>
          <h3 className="text-sm font-semibold text-slate-900">Warehouses & Branches</h3>
          <p className="text-xs text-slate-500">Storage locations linked to POS sales and purchase receipts.</p>
        </div>
        <div className="divide-y divide-slate-100 border border-slate-200 rounded-lg">
          {warehouses.map((w) => (
            <div key={w.id} className="px-4 py-2.5 flex items-center justify-between">
              <div>
                <span className="font-mono font-medium text-slate-900">{w.code}</span>
                <span className="mx-2 text-slate-300">·</span>
                <span className="text-slate-700">{w.name}</span>
              </div>
              <span className="text-slate-500">{w.location || (w.isDefault ? 'Default' : '')}</span>
            </div>
          ))}
        </div>
        {!readOnly && (
          <form onSubmit={handleAddWarehouse} className="grid grid-cols-1 sm:grid-cols-4 gap-2">
            <input required value={whCode} onChange={(e) => setWhCode(e.target.value)} placeholder="Code (e.g. MDY)" className="px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg font-mono" />
            <input required value={whName} onChange={(e) => setWhName(e.target.value)} placeholder="Warehouse Name" className="px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg" />
            <input value={whLoc} onChange={(e) => setWhLoc(e.target.value)} placeholder="City / Address" className="px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg" />
            <button type="submit" className="inline-flex items-center justify-center gap-1 px-3 py-2 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-lg cursor-pointer">
              <Plus className="w-3.5 h-3.5" />
              <span>Add Branch</span>
            </button>
          </form>
        )}
      </div>

      {/* Security & Password Change */}
      <div className="bg-white border border-slate-200 rounded-xl p-6 space-y-4 text-xs">
        <div className="flex items-start justify-between gap-4">
          <div className="flex items-center gap-2.5">
            <ShieldCheck className="w-4 h-4 text-teal-700 shrink-0" />
            <div>
              <h3 className="text-sm font-semibold text-slate-900">Security & Store Password Change</h3>
              <p className="text-xs text-slate-500">
                Set or update the salted SHA-256 Store Admin Password / Lock PIN to protect register operations.
              </p>
            </div>
          </div>
          {store.adminPinHash && !readOnly && (
            <label className="inline-flex items-center gap-2 text-slate-700 cursor-pointer shrink-0">
              <input
                type="checkbox"
                checked={lockEnabled}
                onChange={(e) => void handleToggleLock(e.target.checked)}
                className="accent-teal-700"
              />
              <span>Auto-lock on reload</span>
            </label>
          )}
        </div>

        {readOnly ? (
          <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg text-slate-500">
            Store PIN editing is disabled in App Owner Read-Only mode. Manage your Owner 2FA security below.
          </div>
        ) : (
          <>
            {secErr && (
              <div className="p-2.5 bg-red-50 border border-red-200 text-red-700 rounded-lg">
                {secErr}
              </div>
            )}
            {secMsg && (
              <div className="p-2.5 bg-emerald-50 border border-emerald-200 text-emerald-800 rounded-lg">
                {secMsg}
              </div>
            )}

            <form onSubmit={handleSavePassword} className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              {store.adminPinHash ? (
                <div>
                  <label className="block text-slate-600 mb-1">Current Password / PIN *</label>
                  <input
                    required
                    type="password"
                    value={currentPin}
                    onChange={(e) => setCurrentPin(e.target.value)}
                    placeholder="Enter current PIN"
                    className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg font-mono"
                  />
                </div>
              ) : (
                <div className="flex items-end pb-2 text-slate-500">
                  No store lock password set yet.
                </div>
              )}
              <div>
                <label className="block text-slate-600 mb-1">New Password / PIN *</label>
                <input
                  required
                  type="password"
                  minLength={4}
                  value={newPin}
                  onChange={(e) => setNewPin(e.target.value)}
                  placeholder="Min 4 characters"
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg font-mono"
                />
              </div>
              <div>
                <label className="block text-slate-600 mb-1">Confirm New Password *</label>
                <input
                  required
                  type="password"
                  minLength={4}
                  value={confirmPin}
                  onChange={(e) => setConfirmPin(e.target.value)}
                  placeholder="Re-enter password"
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg font-mono"
                />
              </div>
              <div className="sm:col-span-3 flex flex-wrap items-center justify-between gap-3 pt-1">
                <a
                  href="https://myaccount.google.com/security"
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 text-slate-500 hover:text-teal-700"
                >
                  <span>Manage Google Sign-In account password</span>
                  <ExternalLink className="w-3 h-3" />
                </a>
                <button
                  type="submit"
                  disabled={secSaving}
                  className="px-4 py-2 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 rounded-lg cursor-pointer"
                >
                  {secSaving
                    ? 'Updating...'
                    : store.adminPinHash
                      ? 'Change Store Password'
                      : 'Set Store Password'}
                </button>
              </div>
            </form>
          </>
        )}
      </div>

      {/* Read-Only Summary of Enforced POS App Owner Session Rules */}
      <div className="bg-white border border-slate-200 rounded-xl p-6 space-y-4 text-xs">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex items-start gap-2.5">
            <ShieldCheck className="w-4 h-4 text-teal-700 shrink-0 mt-0.5" />
            <div>
              <h3 className="text-sm font-semibold text-slate-900">
                Session Security Policy · Managed by App Owner
              </h3>
              <p className="text-xs text-slate-500 mt-0.5">
                These login and auto-logout rules are set globally by the POS App Owner for security and cannot be changed, disabled, or bypassed by tenant stores.
              </p>
            </div>
          </div>
          <span className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium bg-slate-100 text-slate-700 border border-slate-200 rounded-md">
            <Lock className="w-3 h-3" />
            <span>Read-Only · Enforced</span>
          </span>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
          <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg">
            <div className="text-[10px] text-slate-500">Single-Session Lock</div>
            <div
              className={`font-semibold mt-0.5 ${
                platformSessionPolicy.singleSessionEnabled ? 'text-emerald-700' : 'text-amber-700'
              }`}
            >
              {platformSessionPolicy.singleSessionEnabled ? 'ON (Blocked)' : 'OFF'}
            </div>
          </div>
          <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg">
            <div className="text-[10px] text-slate-500 flex items-center gap-1">
              <Clock className="w-3 h-3" />
              <span>Auto-Logout</span>
            </div>
            <div className="font-mono font-semibold text-teal-700 mt-0.5 tabular-nums">
              {platformSessionPolicy.idleTimeoutMinutes > 0
                ? idleRemainingSeconds > 0
                  ? `${platformSessionPolicy.idleTimeoutMinutes}m (${formatCountdownMmSs(idleRemainingSeconds)})`
                  : `${platformSessionPolicy.idleTimeoutMinutes}m`
                : 'Disabled'}
            </div>
          </div>
          <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg">
            <div className="text-[10px] text-slate-500">Force Takeover</div>
            <div className="font-semibold text-slate-800 mt-0.5">
              {platformSessionPolicy.allowForceTakeover ? 'Allowed' : 'Blocked'}
            </div>
          </div>
          <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg">
            <div className="text-[10px] text-slate-500">Single-Tab Mode</div>
            <div className="font-semibold text-slate-800 mt-0.5">
              {platformSessionPolicy.blockMultipleTabs ? 'ON' : 'OFF'}
            </div>
          </div>
          <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg">
            <div className="text-[10px] text-slate-500">Warning Countdown</div>
            <div className="font-mono font-semibold text-slate-800 mt-0.5">
              {platformSessionPolicy.idleTimeoutMinutes > 0
                ? `${platformSessionPolicy.warningBeforeLogoutMinutes}m`
                : '—'}
            </div>
          </div>
          <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg">
            <div className="text-[10px] text-slate-500 flex items-center gap-1">
              <Laptop className="w-3 h-3" />
              <span>Current Device</span>
            </div>
            <div className="font-semibold text-slate-900 mt-0.5 truncate">
              {currentSession?.deviceLabel || getCurrentDeviceInfo().deviceLabel}
            </div>
          </div>
        </div>
      </div>

      {/* Owner Two-Factor Authentication (2FA) */}
      {isStoreOwner && ownerUid && (
        <div className="bg-white border border-slate-200 rounded-xl p-6 space-y-4 text-xs">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <Smartphone className="w-4 h-4 text-teal-700 shrink-0" />
              <div>
                <h3 className="text-sm font-semibold text-slate-900">
                  Owner Login Two-Factor Authentication (2FA · TOTP)
                </h3>
                <p className="text-xs text-slate-500">
                  Protects owner sign-in with a live 6-digit code from Google Authenticator, Microsoft Authenticator, or Authy plus 8 single-use recovery codes.
                </p>
              </div>
            </div>
            <span
              className={`px-2.5 py-1 text-[11px] font-medium rounded-md border ${
                ownerSecurity?.totpEnabled
                  ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                  : 'bg-amber-50 text-amber-800 border-amber-200'
              }`}
            >
              {ownerSecurity?.totpEnabled ? '2FA Active' : 'Not Enabled'}
            </span>
          </div>

          {twoFaMsg && (
            <div className="p-2.5 bg-emerald-50 border border-emerald-200 text-emerald-800 rounded-lg">
              {twoFaMsg}
            </div>
          )}

          {newRecoveryCodes && (
            <div className="p-4 bg-amber-50 border border-amber-200 rounded-lg space-y-2.5">
              <div className="flex items-center justify-between">
                <span className="font-semibold text-slate-900">
                  New One-Time Recovery Codes (Shown Once)
                </span>
                <button
                  type="button"
                  onClick={async () => {
                    await navigator.clipboard.writeText(newRecoveryCodes.join('\n')).catch(() => {});
                    setCopiedRecovery(true);
                    setTimeout(() => setCopiedRecovery(false), 1800);
                  }}
                  className="inline-flex items-center gap-1 text-[11px] font-medium text-teal-700 hover:underline cursor-pointer"
                >
                  {copiedRecovery ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                  <span>{copiedRecovery ? 'Copied' : 'Copy All'}</span>
                </button>
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 font-mono text-[11px]">
                {newRecoveryCodes.map((c) => (
                  <div key={c} className="px-2 py-1.5 bg-white border border-amber-200 rounded text-center text-slate-800">
                    {c}
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <div className="text-[11px] text-slate-500">
              {ownerSecurity?.totpEnabled
                ? `Unused recovery codes remaining: ${(ownerSecurity.recoveryCodeHashes ?? []).filter((r) => !r.used).length}`
                : 'Enable 2FA to require a 6-digit code every time the owner logs in.'}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {ownerSecurity?.totpEnabled ? (
                <>
                  <button
                    type="button"
                    onClick={() => void handleRegenerateCodes()}
                    className="px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg cursor-pointer"
                  >
                    Regenerate Codes
                  </button>
                  <button
                    type="button"
                    onClick={onRequestEnroll2FA}
                    className="px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg cursor-pointer"
                  >
                    Re-Key Authenticator
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleDisable2FA()}
                    className="px-3 py-1.5 text-xs font-medium text-red-700 bg-red-50 border border-red-200 hover:bg-red-100 rounded-lg cursor-pointer"
                  >
                    Disable 2FA
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  onClick={onRequestEnroll2FA}
                  className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-lg cursor-pointer"
                >
                  <ShieldCheck className="w-3.5 h-3.5" />
                  <span>Enable Owner 2FA</span>
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Multi-Device Offline Realtime Sync (Standalone / Main POS Host / Secondary Terminal) */}
      {onLanModeChange && onLanHostStatusChange && onSecondaryLanConfigChange && lanCatalogSnapshot && (
        <MultiDeviceSyncCard
          store={store}
          mode={lanMode}
          onModeChange={onLanModeChange}
          hostStatus={lanHostStatus}
          onHostStatusChange={onLanHostStatusChange}
          catalogSnapshot={lanCatalogSnapshot}
          secondaryConfig={secondaryLanConfig}
          secondaryConnected={secondaryLanConnected}
          secondaryPendingCount={secondaryPendingCount}
          onSecondaryConfigChange={onSecondaryLanConfigChange}
          onSecondaryRefresh={onSecondaryLanRefresh}
          onHostFlushToCloud={onHostFlushToCloud}
          isOnlineForCloud={syncState.isEffectivelyOnline && syncState.syncAuthorized}
          currency={store.currency}
        />
      )}

      {/* Offline-First & Cloud Synchronization */}
      <div className="bg-white border border-slate-200 rounded-xl p-6 space-y-4 text-xs">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex items-center gap-2.5">
            {!syncState.syncAuthorized ? (
              <Lock className="w-4 h-4 text-slate-600 shrink-0" />
            ) : syncState.isEffectivelyOnline ? (
              <Cloud className="w-4 h-4 text-teal-700 shrink-0" />
            ) : (
              <CloudOff className="w-4 h-4 text-amber-600 shrink-0" />
            )}
            <div>
              <h3 className="text-sm font-semibold text-slate-900">Offline-First & Cloud Synchronization</h3>
              <p className="text-xs text-slate-500">
                {syncState.syncAuthorized
                  ? 'All sales, inventory, and edits persist in local IndexedDB first and sync automatically to Firebase when online.'
                  : 'This tenant is currently in Local-Only mode. Only App Owner-authorized tenants can synchronize with Firebase Cloud.'}
              </p>
            </div>
          </div>
          {!syncState.syncAuthorized ? (
            <button
              type="button"
              disabled={checkingSyncAuth || !onCheckSyncAuthorization}
              onClick={async () => {
                if (!onCheckSyncAuthorization) return;
                setCheckingSyncAuth(true);
                setSyncAuthFeedback('');
                try {
                  const ok = await onCheckSyncAuthorization();
                  setSyncAuthFeedback(
                    ok
                      ? 'Cloud sync authorized! Syncing is now enabled.'
                      : 'Still awaiting App Owner sync authorization.',
                  );
                } catch {
                  setSyncAuthFeedback('Could not reach server to check approval.');
                } finally {
                  setCheckingSyncAuth(false);
                }
              }}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 disabled:opacity-60 rounded-lg cursor-pointer"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${checkingSyncAuth ? 'animate-spin' : ''}`} />
              <span>{checkingSyncAuth ? 'Checking...' : 'Check Approval'}</span>
            </button>
          ) : (
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={syncState.isManualSyncing}
                onClick={() => void syncManager.triggerManualSync()}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 disabled:opacity-60 rounded-lg cursor-pointer"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${syncState.isManualSyncing ? 'animate-spin' : ''}`} />
                <span>{syncState.isManualSyncing ? 'Syncing...' : 'Sync Now'}</span>
              </button>
              <button
                type="button"
                onClick={() => void syncManager.setManualOffline(!syncState.manualOffline)}
                className={`px-3 py-2 text-xs font-medium border rounded-lg cursor-pointer ${
                  syncState.manualOffline
                    ? 'bg-amber-50 border-amber-300 text-amber-800 hover:bg-amber-100'
                    : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50'
                }`}
              >
                {syncState.manualOffline ? 'Go Online' : 'Work Offline'}
              </button>
            </div>
          )}
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
          <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg">
            <div className="text-[10px] text-slate-500">Cloud Sync Permission</div>
            <div className={`font-semibold mt-0.5 ${syncState.syncAuthorized ? 'text-emerald-700' : 'text-slate-700'}`}>
              {!syncState.syncAuthorized
                ? 'Locked (Local-Only)'
                : !syncState.browserOnline
                  ? 'No Internet'
                  : syncState.manualOffline
                    ? 'Manual Offline'
                    : 'Authorized · Online'}
            </div>
          </div>
          <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg">
            <div className="text-[10px] text-slate-500 flex items-center gap-1">
              <HardDrive className="w-3 h-3" />
              <span>Local Storage</span>
            </div>
            <div className="font-semibold text-slate-900 mt-0.5">
              {syncState.persistenceReady ? 'IndexedDB Active' : 'Memory Fallback'}
            </div>
          </div>
          <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg">
            <div className="text-[10px] text-slate-500">Pending Uploads</div>
            <div className="font-mono font-semibold text-slate-900 mt-0.5 tabular-nums">
              {syncState.pendingCount}
            </div>
          </div>
          <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg">
            <div className="text-[10px] text-slate-500">Last Synced</div>
            <div className="font-mono font-medium text-slate-900 mt-0.5">
              {formatRelativeSyncTime(syncState.lastSyncedAt)}
            </div>
          </div>
        </div>

        {syncAuthFeedback && !syncState.syncAuthorized && (
          <div className="p-2.5 bg-slate-50 border border-slate-200 text-slate-700 rounded-lg">
            {syncAuthFeedback}
          </div>
        )}

        {syncState.lastError && syncState.syncAuthorized && (
          <div className="p-2.5 bg-red-50 border border-red-200 text-red-700 rounded-lg">
            {syncState.lastError}
          </div>
        )}

        <div className="flex items-center justify-between pt-1 text-[11px] text-slate-500">
          <span>
            Cached collections active: {syncState.fromCacheCollections.length} · Pending queue logs: {syncState.recentOps.length}
          </span>
          {syncState.recentOps.length > 0 && (
            <button
              type="button"
              onClick={() => syncManager.clearSyncLog()}
              className="inline-flex items-center gap-1 text-slate-500 hover:text-slate-800 cursor-pointer"
            >
              <Trash2 className="w-3 h-3" />
              <span>Clear Sync History</span>
            </button>
          )}
        </div>
      </div>

      {(() => {
        const payConfig = resolvePaymentConfig();
        const payValidation = validatePaymentConfig(payConfig);
        const envBadge =
          payConfig.environment === 'mock'
            ? 'bg-amber-50 text-amber-800 border-amber-200'
            : payConfig.environment === 'sandbox'
              ? 'bg-sky-50 text-sky-800 border-sky-200'
              : 'bg-emerald-50 text-emerald-800 border-emerald-200';
        const envName =
          payConfig.environment === 'mock'
            ? 'Mock Mode'
            : payConfig.environment === 'sandbox'
              ? 'Sandbox'
              : 'Production';
        return (
          <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-3 text-xs">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h2 className="text-sm font-semibold text-slate-900 flex items-center gap-2">
                  <CreditCard className="w-4 h-4 text-teal-700" />
                  <span>Payment Gateway Integration</span>
                </h2>
                <p className="text-[11px] text-slate-500 mt-0.5">
                  Config-driven adapter that switches between Mock, Sandbox, and Production without changing POS checkout code.
                </p>
              </div>
              <span className={`px-2.5 py-1 text-[11px] font-semibold rounded-full border shrink-0 ${envBadge}`}>
                {envName}
              </span>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
              <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg">
                <div className="text-[10px] text-slate-500">Provider Name</div>
                <div className="font-semibold text-slate-900 mt-0.5 truncate">
                  {payConfig.providerName}
                </div>
              </div>
              <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg">
                <div className="text-[10px] text-slate-500">Proxy Endpoint</div>
                <div className="font-mono font-semibold text-slate-900 mt-0.5 truncate">
                  {payConfig.environment === 'mock'
                    ? 'In-Memory Simulator'
                    : payConfig.apiBaseUrl
                      ? 'Configured'
                      : 'Not Set'}
                </div>
              </div>
              <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg">
                <div className="text-[10px] text-slate-500">Config Validation</div>
                <div
                  className={`font-semibold mt-0.5 ${
                    payValidation.valid ? 'text-emerald-700' : 'text-red-700'
                  }`}
                >
                  {payValidation.valid ? 'Valid & Ready' : 'Action Required'}
                </div>
              </div>
            </div>

            {!payValidation.valid && (
              <div className="p-2.5 bg-red-50 border border-red-200 text-red-700 rounded-lg text-[11px]">
                {payValidation.error || 'Payment gateway configuration is incomplete.'}
              </div>
            )}

            <div className="p-2.5 bg-slate-50 border border-slate-200 text-slate-600 rounded-lg text-[11px] leading-relaxed">
              Switch environments using <span className="font-mono font-medium text-slate-800">VITE_PAYMENT_ENV</span> (<span className="font-mono">mock</span> / <span className="font-mono">sandbox</span> / <span className="font-mono">production</span>) and <span className="font-mono font-medium text-slate-800">VITE_PAYMENT_API_BASE_URL</span>. Secret API keys and webhook signing secrets are kept strictly on the server and are never stored or entered in the browser.
            </div>
          </div>
        );
      })()}
    </div>
  );
}
