import { useState } from 'react';
import { verifyTenantTotp } from '../services/tenantTwoFactorService';

interface TenantTwoFactorGateProps {
  storeId: string;
  uid: string;
  lang?: string;
  onVerified: (expiresAtMs: number) => void;
  onSignOut: () => void;
}

export function TenantTwoFactorGate({ storeId, uid, lang = 'en', onVerified, onSignOut }: TenantTwoFactorGateProps) {
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy || !code.trim()) return;
    setBusy(true);
    setError('');
    try {
      const session = await verifyTenantTotp(storeId, uid, code);
      onVerified(session.expiresAtMs);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Verification failed. Try again.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="min-h-screen flex items-center justify-center bg-[#F7F8FA] px-4">
      <form onSubmit={(event) => void submit(event)} className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-8 shadow-sm space-y-5">
        <div>
          <div className="text-xs font-semibold uppercase tracking-wide text-teal-700">NEXORA · Tenant Security</div>
          <h1 className="mt-2 text-xl font-semibold text-slate-900">
            {lang === 'my' ? 'အကောင့် 2FA အတည်ပြုပါ' : 'Verify your sign-in'}
          </h1>
          <p className="mt-2 text-sm text-slate-600">
            {lang === 'my'
              ? 'Authenticator မှ ၆ လုံးကုဒ် သို့မဟုတ် အသုံးမပြုရသေးသော Recovery Code ကို ထည့်ပါ။'
              : 'Enter a 6-digit authenticator code or an unused recovery code.'}
          </p>
        </div>
        <label className="block text-sm font-medium text-slate-700" htmlFor="tenant-2fa-code">
          {lang === 'my' ? 'အတည်ပြုကုဒ်' : 'Authentication code'}
        </label>
        <input
          id="tenant-2fa-code"
          autoComplete="one-time-code"
          inputMode="text"
          value={code}
          onChange={(event) => setCode(event.target.value)}
          maxLength={64}
          required
          className="w-full rounded-lg border border-slate-300 px-4 py-3 font-mono text-lg tracking-widest outline-none focus:border-teal-600 focus:ring-2 focus:ring-teal-100"
          placeholder="000000"
        />
        {error && <p role="alert" className="rounded-lg border border-rose-200 bg-rose-50 p-3 text-sm text-rose-700">{error}</p>}
        <button disabled={busy || !code.trim()} type="submit" className="w-full rounded-lg bg-teal-700 px-4 py-3 font-semibold text-white hover:bg-teal-800 disabled:cursor-not-allowed disabled:opacity-50">
          {busy ? (lang === 'my' ? 'စစ်ဆေးနေသည်...' : 'Verifying...') : (lang === 'my' ? 'အတည်ပြုမည်' : 'Verify')}
        </button>
        <button type="button" onClick={onSignOut} className="w-full rounded-lg border border-slate-300 px-4 py-3 font-medium text-slate-700 hover:bg-slate-50">
          {lang === 'my' ? 'ထွက်မည်' : 'Sign out'}
        </button>
      </form>
    </div>
  );
}
