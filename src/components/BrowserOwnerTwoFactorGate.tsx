import { useEffect, useMemo, useState } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import {
  buildOtpAuthUri,
  formatTotpSecretForDisplay,
  generateTotpSecret,
  verifyTotpCode,
} from '../lib/totp';

interface BrowserOwnerTwoFactorGateProps {
  ownerUid: string;
  ownerEmail: string;
  lang?: 'en' | 'my';
  onVerified: (expiresAtMs: number) => void;
  onSignOut: () => void;
}

const SESSION_DURATION_MS = 12 * 60 * 60 * 1000;
function storageKey(uid: string) {
  return `nexora.platform-owner.browser-totp.v1:${uid}`;
}

/**
 * TEMPORARY STAGING-ONLY fallback.
 * The TOTP secret is stored in browser localStorage and verified client-side.
 * This is a UI friction gate, NOT a security boundary; a user controlling the
 * browser can inspect/replace the secret or bypass this component.
 */
export function BrowserOwnerTwoFactorGate({
  ownerUid,
  ownerEmail,
  lang = 'en',
  onVerified,
  onSignOut,
}: BrowserOwnerTwoFactorGateProps) {
  const isMy = lang === 'my';
  const key = useMemo(() => storageKey(ownerUid), [ownerUid]);
  const [secret, setSecret] = useState('');
  const [setupSecret, setSetupSecret] = useState('');
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    try {
      const saved = window.localStorage.getItem(key);
      if (saved && /^[A-Z2-7]{20,64}$/.test(saved)) {
        setSecret(saved);
        return;
      }
    } catch {
      setError(isMy
        ? 'ဒီ Browser တွင် လုံခြုံရေးအချက်အလက် သိမ်းဆည်း၍မရပါ။'
        : 'This browser cannot access local storage. Browser-only 2FA is unavailable.');
      return;
    }
    setSetupSecret(generateTotpSecret(20));
  }, [key, isMy]);

  const activeSecret = secret || setupSecret;
  const otpUri = activeSecret
    ? buildOtpAuthUri({ secret: activeSecret, accountEmail: ownerEmail, issuer: 'NEXORA Platform Owner' })
    : '';

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!activeSecret || !/^\d{6}$/.test(code)) return;
    setBusy(true);
    setError('');
    try {
      const valid = await verifyTotpCode(activeSecret, code, 30, 1);
      if (!valid) {
        setError(isMy ? 'Authenticator Code မမှန်ပါ။ လက်ရှိ Code ကို ပြန်စစ်ပါ။' : 'Invalid authenticator code. Check the current code and try again.');
        return;
      }
      if (!secret) {
        try {
          window.localStorage.setItem(key, setupSecret);
        } catch {
          setError(isMy ? 'Browser ထဲတွင် Secret သိမ်းဆည်း၍မရပါ။' : 'Could not save the authenticator secret in this browser.');
          return;
        }
        setSecret(setupSecret);
        setSetupSecret('');
      }
      onVerified(Date.now() + SESSION_DURATION_MS);
    } catch {
      setError(isMy ? '2FA စစ်ဆေးမှု မအောင်မြင်ပါ။' : 'Could not verify the authenticator code.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="min-h-screen flex items-center justify-center bg-[#F7F8FA] p-4">
      <div className="w-full max-w-md bg-white border border-amber-300 rounded-xl p-6 space-y-5 text-xs shadow-sm">
        <div className="text-center space-y-2">
          <div className="mx-auto w-11 h-11 rounded-full bg-amber-50 text-amber-700 flex items-center justify-center text-xl">🔐</div>
          <h1 className="text-base font-semibold text-slate-900">
            {isMy ? 'Platform Owner Browser 2FA' : 'Platform Owner Browser 2FA'}
          </h1>
          <p className="text-slate-500">{ownerEmail}</p>
        </div>

        {!secret && setupSecret && (
          <div className="space-y-3">
            <div className="rounded-lg border border-slate-200 p-3 flex justify-center">
              <QRCodeSVG value={otpUri} size={176} />
            </div>
            <p className="text-slate-600">
              {isMy
                ? 'Authenticator App ဖြင့် QR ကို Scan ဖတ်ပြီး အောက်ပါ လက်ရှိ Code ကို ထည့်ပါ။'
                : 'Scan this QR code with Google Authenticator or another TOTP app, then enter its current code to finish browser setup.'}
            </p>
            <div className="font-mono text-center tracking-widest bg-slate-50 p-3 rounded-lg break-all">
              {formatTotpSecretForDisplay(setupSecret)}
            </div>
          </div>
        )}

        {secret && (
          <p className="text-slate-600 text-center">
            {isMy ? 'Authenticator App မှ လက်ရှိ 6-digit Code ကို ထည့်ပါ။' : 'Enter the current 6-digit code from your authenticator app.'}
          </p>
        )}

        <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-amber-900 leading-relaxed">
          {isMy
            ? 'ယာယီ Browser-only ကာကွယ်မှုဖြစ်သည်။ ဒီစနစ်သည် Server-side MFA မဟုတ်ပါ။'
            : 'Temporary browser-only protection. This is not server-side MFA and can be bypassed by someone controlling this browser.'}
        </div>

        {error && <div role="alert" className="rounded-lg bg-red-50 border border-red-200 p-3 text-red-700">{error}</div>}

        <form onSubmit={(event) => void handleSubmit(event)} className="space-y-3">
          <input
            autoFocus
            inputMode="numeric"
            autoComplete="one-time-code"
            maxLength={6}
            value={code}
            onChange={(event) => setCode(event.target.value.replace(/\D/g, '').slice(0, 6))}
            placeholder="000000"
            className="w-full rounded-lg border border-slate-300 bg-slate-50 px-4 py-3 text-center font-mono text-xl tracking-[0.4em]"
          />
          <button
            type="submit"
            disabled={busy || code.length !== 6 || !activeSecret}
            className="w-full rounded-lg bg-slate-900 px-4 py-3 font-semibold text-white disabled:opacity-50"
          >
            {busy ? 'Verifying…' : isMy ? 'အတည်ပြု၍ ဆက်ဝင်မည်' : 'Verify and Continue'}
          </button>
        </form>

        <button type="button" onClick={onSignOut} className="w-full rounded-lg border border-slate-300 px-4 py-2 text-slate-600">
          Sign out
        </button>
      </div>
    </div>
  );
}
