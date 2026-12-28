import { useEffect, useState } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import {
  Check,
  Copy,
  KeyRound,
  LogOut,
  ShieldCheck,
  Smartphone,
} from 'lucide-react';
import {
  buildOtpAuthUri,
  formatTotpSecretForDisplay,
} from '../lib/totp';
import {
  beginOwnerTotpEnrollment,
  beginOwnerTotpRekey,
  confirmOwnerTotpEnrollment,
  verifyOwnerTotp,
} from '../services/ownerGovernanceService';
import type { LanguageCode, OwnerSecurityConfig } from '../types/erp';

interface OwnerTwoFactorGateProps {
  mode: 'verify' | 'enroll';
  ownerUid: string;
  ownerEmail: string;
  securityConfig: OwnerSecurityConfig | null;
  lang?: LanguageCode;
  onVerified: (updated?: OwnerSecurityConfig, expiresAtMs?: number) => void;
  onCancelEnroll?: () => void;
  onSignOut: () => void;
}

export function OwnerTwoFactorGate({
  mode,
  ownerUid,
  ownerEmail,
  securityConfig,
  lang = 'en',
  onVerified,
  onCancelEnroll,
  onSignOut,
}: OwnerTwoFactorGateProps) {
  const isMy = lang === 'my';

  // Verification mode state
  const [codeInput, setCodeInput] = useState('');
  const [useRecovery, setUseRecovery] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [failedAttempts, setFailedAttempts] = useState(securityConfig?.failedAttempts ?? 0);
  const [lockUntilMs, setLockUntilMs] = useState(securityConfig?.lockUntilMs ?? 0);
  const [nowMs, setNowMs] = useState(Date.now());

  // Enrollment mode state
  const [setupSecret, setSetupSecret] = useState('');
  const [rekeyCodeInput, setRekeyCodeInput] = useState('');
  const [plainCodes, setPlainCodes] = useState<string[]>([]);
  const [savedConfirmed, setSavedConfirmed] = useState(false);
  const [copiedSecret, setCopiedSecret] = useState(false);
  const [copiedCodes, setCopiedCodes] = useState(false);

  useEffect(() => {
    if (mode !== 'enroll' || securityConfig?.totpEnabled) return;
    let active = true;
    setBusy(true);
    setError('');
    void beginOwnerTotpEnrollment()
      .then((setup) => {
        if (!active) return;
        setSetupSecret(setup.totpSecret);
        setPlainCodes(setup.recoveryCodes);
      })
      .catch((err: unknown) => {
        if (!active) return;
        setError(err instanceof Error ? err.message : 'Could not start secure 2FA enrollment.');
      })
      .finally(() => {
        if (active) setBusy(false);
      });
    return () => {
      active = false;
    };
  }, [mode, securityConfig?.totpEnabled]);

  useEffect(() => {
    if (lockUntilMs <= Date.now()) return;
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [lockUntilMs]);

  const lockRemainingSec = Math.max(0, Math.ceil((lockUntilMs - nowMs) / 1000));

  // Keep enrollment material in component memory only and clear it before
  // leaving the enrollment screen. Never persist secrets in browser storage.
  const clearEnrollmentSecrets = () => {
    setSetupSecret('');
    setPlainCodes([]);
    setCodeInput('');
    setRekeyCodeInput('');
    setSavedConfirmed(false);
    setCopiedSecret(false);
    setCopiedCodes(false);
  };

  const handleSecureSignOut = () => {
    clearEnrollmentSecrets();
    onSignOut();
  };

  const handleCancelEnrollment = () => {
    clearEnrollmentSecrets();
    onCancelEnroll?.();
  };

  const handleVerify = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!securityConfig) return;
    if (lockRemainingSec > 0) {
      setError(`Too many attempts. Please wait ${lockRemainingSec}s before retrying.`);
      return;
    }

    setBusy(true);
    setError('');
    try {
      const result = await verifyOwnerTotp(codeInput, useRecovery ? 'recovery' : 'totp');
      setFailedAttempts(result.failedAttempts);
      setLockUntilMs(result.lockUntilMs);
      if (!result.verified || !result.expiresAtMs) {
        setError(
          result.lockUntilMs > Date.now()
            ? isMy
              ? 'အကြိမ်ကြိမ် မှားယွင်းသောကြောင့် ယာယီပိတ်ထားပါသည်။'
              : `Too many attempts. Try again in ${Math.ceil((result.lockUntilMs - Date.now()) / 1000)} seconds.`
            : useRecovery
              ? isMy
                ? 'Recovery Code မှားယွင်းနေပါသည် (သို့မဟုတ် အသုံးပြုပြီးသား ဖြစ်နေပါသည်)။'
                : 'Invalid or already used recovery code.'
              : isMy
                ? '6-digit Authenticator code မှားယွင်းနေပါသည်။ ထပ်မံကြိုးစားပါ။'
                : 'Invalid or previously used authenticator code. Try the current code.',
        );
        return;
      }
      onVerified({ ...securityConfig, failedAttempts: 0, lockUntilMs: 0 }, result.expiresAtMs);
    } catch (err) {
      setError(
        err instanceof Error
          ? `Verification failed: ${err.message}`
          : 'Could not verify code right now. Please try again or use a recovery code.',
      );
    } finally {
      setBusy(false);
    }
  };

  const handleBeginRekey = async () => {
    if (!rekeyCodeInput.trim()) {
      setError(isMy ? 'လက်ရှိ Authenticator Code ထည့်ပါ။' : 'Enter your current authenticator code first.');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const result = await beginOwnerTotpRekey(rekeyCodeInput.trim());
      setFailedAttempts(result.failedAttempts);
      setLockUntilMs(result.lockUntilMs);
      if (!result.started || !result.totpSecret || !result.recoveryCodes || result.recoveryCodes.length !== 8) {
        setError(
          result.lockUntilMs > Date.now()
            ? 'Too many attempts. Wait for the temporary lock to expire.'
            : 'Current authenticator code was invalid or already used. Existing 2FA remains active.',
        );
        return;
      }
      setSetupSecret(result.totpSecret);
      setPlainCodes(result.recoveryCodes);
      setSavedConfirmed(false);
      setCodeInput('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not authorize authenticator re-key.');
    } finally {
      setBusy(false);
    }
  };

  const handleActivateEnroll = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!savedConfirmed) {
      setError(
        isMy
          ? 'အရေးပေါ် Recovery Codes များကို လုံခြုံစွာ သိမ်းဆည်းပြီးကြောင်း အမှန်ခြစ်ပေးပါ။'
          : 'Please confirm that you have safely saved your 8 recovery codes.',
      );
      return;
    }
    if (!setupSecret || plainCodes.length !== 8) {
      setError('Secure enrollment setup is incomplete. Please restart enrollment.');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const result = await confirmOwnerTotpEnrollment(codeInput);
      setFailedAttempts(result.failedAttempts);
      setLockUntilMs(result.lockUntilMs);
      if (!result.verified || !result.expiresAtMs) {
        setError(
          result.lockUntilMs > Date.now()
            ? `Too many attempts. Try again in ${Math.ceil((result.lockUntilMs - Date.now()) / 1000)} seconds.`
            : isMy
              ? 'Authenticator code မှားယွင်းနေပါသည်။ ထပ်မံစစ်ဆေးပါ။'
              : 'That 6-digit code did not match. Scan the QR code again and verify the current code.',
        );
        return;
      }
      clearEnrollmentSecrets();
      onVerified({
        id: ownerUid,
        ownerUid,
        email: ownerEmail,
        totpEnabled: true,
        failedAttempts: 0,
        lockUntilMs: 0,
      }, result.expiresAtMs);
    } catch (err: unknown) {
      // Firebase callable errors are not always preserved as native Error
      // instances by every browser/runtime. Surface only the safe error code
      // and message so backend failures can be diagnosed without exposing
      // enrollment secrets, OTPs, or recovery codes.
      const details = typeof err === 'object' && err !== null
        ? err as { code?: unknown; message?: unknown }
        : {};
      const code = typeof details.code === 'string' ? details.code : '';
      const message = typeof details.message === 'string' ? details.message : '';
      // Log only the callable error code. Never write server-provided messages,
      // OTPs, TOTP secrets, or recovery material to the browser console.
      console.error('Owner 2FA activation failed', { code });
      setError(code ? `Activation failed (${code}). Please retry after checking the connection.` : 'Could not activate 2FA. Please retry after checking the connection.');
    } finally {
      setBusy(false);
    }
  };

  const copyText = async (text: string, type: 'secret' | 'codes') => {
    try {
      await navigator.clipboard.writeText(text);
      if (type === 'secret') {
        setCopiedSecret(true);
        setTimeout(() => setCopiedSecret(false), 1800);
      } else {
        setCopiedCodes(true);
        setTimeout(() => setCopiedCodes(false), 1800);
      }
    } catch {
      // ignore
    }
  };

  if (mode === 'enroll') {
    const uri = setupSecret
      ? buildOtpAuthUri({ secret: setupSecret, accountEmail: ownerEmail })
      : '';
    return (
      <div className="min-h-screen flex items-center justify-center bg-[#F7F8FA] p-4">
        <div className="w-full max-w-xl bg-white border border-slate-200 rounded-xl overflow-hidden text-xs">
          <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <div className="w-9 h-9 rounded-lg bg-teal-50 text-teal-700 flex items-center justify-center shrink-0">
                <ShieldCheck className="w-5 h-5" />
              </div>
              <div>
                <h1 className="text-sm font-semibold text-slate-900">
                  {isMy ? 'App Owner 2FA (TOTP) ဖွင့်ရန်' : 'Set Up Owner Two-Factor Authentication'}
                </h1>
                <p className="text-[11px] text-slate-500">{ownerEmail}</p>
              </div>
            </div>
            <button
              type="button"
              onClick={handleSecureSignOut}
              className="text-xs text-slate-500 hover:text-red-700 cursor-pointer"
            >
              Sign Out
            </button>
          </div>

          <form onSubmit={(e) => void handleActivateEnroll(e)} className="p-6 space-y-5">
            {securityConfig?.totpEnabled && !setupSecret && (
              <div className="p-4 bg-slate-50 border border-slate-200 rounded-lg space-y-3">
                <div className="font-semibold text-slate-900">
                  {isMy ? 'Authenticator အသစ်ပြောင်းရန် လက်ရှိ Code ဖြင့် အတည်ပြုပါ' : 'Verify your current authenticator before re-keying'}
                </div>
                <input
                  type="text"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  maxLength={6}
                  value={rekeyCodeInput}
                  onChange={(event) => setRekeyCodeInput(event.target.value.replace(/\D/g, '').slice(0, 6))}
                  className="w-full rounded-lg border border-slate-300 px-3 py-2 font-mono tracking-widest"
                  placeholder="000000"
                />
                <button
                  type="button"
                  disabled={busy || rekeyCodeInput.length !== 6}
                  onClick={() => void handleBeginRekey()}
                  className="rounded-lg bg-slate-900 px-4 py-2 font-medium text-white disabled:opacity-50"
                >
                  {busy ? 'Verifying...' : 'Verify and create new setup'}
                </button>
              </div>
            )}
            <div className="grid grid-cols-1 sm:grid-cols-[164px_1fr] gap-5 items-start">
              <div className="p-3 bg-white border border-slate-200 rounded-lg flex flex-col items-center">
                {uri ? (
                  <QRCodeSVG value={uri} size={136} />
                ) : (
                  <div className="w-[136px] h-[136px] bg-slate-100 rounded" />
                )}
                <span className="text-[10px] text-slate-400 mt-2 text-center">
                  Google / Microsoft Authenticator / Authy
                </span>
              </div>

              <div className="space-y-3">
                <div>
                  <div className="font-semibold text-slate-900">
                    1. {isMy ? 'QR Code ကို Scan ဖတ်ပါ' : 'Scan QR Code or Enter Key Manually'}
                  </div>
                  <p className="text-slate-500 mt-0.5 leading-relaxed">
                    {isMy
                      ? 'ဖုန်းရှိ Google Authenticator သို့မဟုတ် Authy app ဖြင့် QR code ကို scan ဖတ်ပါ။'
                      : 'Add Akt_A_SS ERP in your authenticator app. All keys remain encrypted/private to your owner UID.'}
                  </p>
                </div>

                <div className="p-2.5 bg-slate-50 border border-slate-200 rounded-lg flex items-center justify-between gap-2">
                  <span className="font-mono text-[11px] font-semibold text-slate-900 break-all">
                    {formatTotpSecretForDisplay(setupSecret)}
                  </span>
                  <button
                    type="button"
                    onClick={() => void copyText(setupSecret, 'secret')}
                    className="p-1.5 text-slate-500 hover:text-teal-700 shrink-0 cursor-pointer"
                    aria-label="Copy secret key"
                  >
                    {copiedSecret ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
                  </button>
                </div>
              </div>
            </div>

            <div className="p-4 bg-amber-50/60 border border-amber-200 rounded-lg space-y-2.5">
              <div className="flex items-center justify-between">
                <span className="font-semibold text-slate-900">
                  2. {isMy ? 'အရေးပေါ် Recovery Codes ၈ ခု သိမ်းဆည်းပါ' : 'Save Your 8 One-Time Recovery Codes'}
                </span>
                <button
                  type="button"
                  onClick={() => void copyText(plainCodes.join('\n'), 'codes')}
                  className="inline-flex items-center gap-1 text-[11px] font-medium text-teal-700 hover:underline cursor-pointer"
                >
                  {copiedCodes ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                  <span>{copiedCodes ? 'Copied' : 'Copy All'}</span>
                </button>
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 font-mono text-[11px]">
                {plainCodes.map((c) => (
                  <div
                    key={c}
                    className="px-2 py-1.5 bg-white border border-amber-200 rounded text-center text-slate-800"
                  >
                    {c}
                  </div>
                ))}
              </div>
              <label className="flex items-center gap-2 pt-1 cursor-pointer text-[11px] text-slate-700">
                <input
                  type="checkbox"
                  checked={savedConfirmed}
                  onChange={(e) => setSavedConfirmed(e.target.checked)}
                  className="accent-teal-700"
                />
                <span>
                  {isMy
                    ? 'ဖုန်းပျောက်ဆုံးပါက ပြန်ဝင်နိုင်ရန် Recovery Codes များကို လုံခြုံစွာ သိမ်းဆည်းပြီးပါပြီ။'
                    : 'I have saved these recovery codes in a safe place (shown only once).'}
                </span>
              </label>
            </div>

            {error && (
              <div className="p-2.5 bg-red-50 border border-red-200 text-red-700 rounded-lg">
                {error}
              </div>
            )}

            <div>
              <label className="block font-semibold text-slate-900 mb-1">
                3. {isMy ? 'Authenticator App မှ 6-Digit Code ရိုက်ထည့်ပါ *' : 'Enter Live 6-Digit Code to Activate *'}
              </label>
              <input
                required
                inputMode="numeric"
                maxLength={6}
                value={codeInput}
                onChange={(e) => setCodeInput(e.target.value.replace(/\D/g, '').slice(0, 6))}
                placeholder="000000"
                className="w-full px-4 py-2.5 text-center text-lg font-mono tracking-[0.35em] bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:border-teal-700"
              />
            </div>

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100">
              {onCancelEnroll && (
                <button
                  type="button"
                  onClick={handleCancelEnrollment}
                  className="px-4 py-2 text-xs font-medium text-slate-600 border border-slate-200 hover:bg-slate-50 rounded-lg cursor-pointer"
                >
                  {isMy ? 'နောက်မှလုပ်မည်' : 'Later'}
                </button>
              )}
              <button
                type="submit"
                disabled={busy || !setupSecret || plainCodes.length !== 8 || codeInput.length !== 6}
                className="px-5 py-2 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 disabled:opacity-50 rounded-lg cursor-pointer"
              >
                {busy ? 'Activating...' : isMy ? '2FA အသက်သွင်းမည်' : 'Verify & Activate 2FA'}
              </button>
            </div>
          </form>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen flex items-center justify-center bg-[#F7F8FA] p-4">
      <div className="w-full max-w-md bg-white border border-slate-200 rounded-xl p-6 space-y-5 text-xs">
        <div className="text-center space-y-2">
          <div className="w-11 h-11 rounded-full bg-teal-50 text-teal-700 flex items-center justify-center mx-auto">
            {useRecovery ? <KeyRound className="w-5 h-5" /> : <Smartphone className="w-5 h-5" />}
          </div>
          <h1 className="text-base font-semibold text-slate-900">
            {isMy ? 'App Owner 2FA အတည်ပြုပါ' : 'Two-Factor Verification'}
          </h1>
          <p className="text-slate-500">
            {useRecovery
              ? isMy
                ? 'အရေးပေါ် Recovery Code တစ်ခု ရိုက်ထည့်ပါ'
                : 'Enter one of your unused 8-character recovery codes'
              : isMy
                ? `${ownerEmail} အတွက် Authenticator app မှ 6-digit code ကို ရိုက်ထည့်ပါ`
                : `Enter the 6-digit code from your authenticator app for ${ownerEmail}`}
          </p>
        </div>

        {error && (
          <div className="p-2.5 bg-red-50 border border-red-200 text-red-700 rounded-lg text-center">
            {error}
          </div>
        )}

        <form onSubmit={(e) => void handleVerify(e)} className="space-y-4">
          <input
            required
            autoFocus
            value={codeInput}
            inputMode={useRecovery ? 'text' : 'numeric'}
            maxLength={useRecovery ? 12 : 6}
            disabled={lockRemainingSec > 0 || busy}
            onChange={(e) =>
              setCodeInput(
                useRecovery
                  ? e.target.value.toUpperCase()
                  : e.target.value.replace(/\D/g, '').slice(0, 6),
              )
            }
            placeholder={useRecovery ? 'XXXX-XXXX' : '000000'}
            className="w-full px-4 py-3 text-center text-lg font-mono tracking-[0.28em] bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:border-teal-700"
          />

          <button
            type="submit"
            disabled={
              busy ||
              lockRemainingSec > 0 ||
              (!useRecovery && codeInput.length !== 6) ||
              (useRecovery && codeInput.trim().length < 6)
            }
            className="w-full py-2.5 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 disabled:opacity-50 rounded-lg cursor-pointer"
          >
            {lockRemainingSec > 0
              ? `Locked (${lockRemainingSec}s)`
              : busy
                ? 'Verifying...'
                : isMy
                  ? 'အတည်ပြုပြီး ဝင်ရောက်မည်'
                  : 'Verify & Enter Workspace'}
          </button>
        </form>

        <div className="flex items-center justify-between pt-2 border-t border-slate-100">
          <button
            type="button"
            onClick={() => {
              setUseRecovery((v) => !v);
              setCodeInput('');
              setError('');
            }}
            className="text-teal-700 hover:underline font-medium cursor-pointer"
          >
            {useRecovery
              ? isMy
                ? '6-digit code ဖြင့် ပြန်ဝင်မည်'
                : 'Use authenticator code'
              : isMy
                ? 'Recovery code အသုံးပြုမည်'
                : 'Use a recovery code'}
          </button>
          <button
            type="button"
            onClick={onSignOut}
            className="inline-flex items-center gap-1 text-slate-500 hover:text-red-700 cursor-pointer"
          >
            <LogOut className="w-3.5 h-3.5" />
            <span>Sign Out</span>
          </button>
        </div>
      </div>
    </div>
  );
}
