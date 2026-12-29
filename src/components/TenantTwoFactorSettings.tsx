import { useEffect, useState } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import {
  beginTenantTotpEnrollment,
  confirmTenantTotpEnrollment,
  disableTenantTotp,
  getTenantTwoFactorStatus,
  regenerateTenantRecoveryCodes,
  type TenantTotpEnrollment,
} from '../services/tenantTwoFactorService';

interface TenantTwoFactorSettingsProps {
  storeId: string;
  uid: string;
}

export function TenantTwoFactorSettings({ storeId, uid }: TenantTwoFactorSettingsProps) {
  const [enabled, setEnabled] = useState(false);
  const [loading, setLoading] = useState(true);
  const [statusLoadFailed, setStatusLoadFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [enrollment, setEnrollment] = useState<TenantTotpEnrollment | null>(null);
  const [code, setCode] = useState('');
  const [recoveryCodes, setRecoveryCodes] = useState<string[] | null>(null);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    let active = true;
    setLoading(true);
    setStatusLoadFailed(false);
    setEnabled(false);
    setError('');
    setMessage('');
    setEnrollment(null);
    setCode('');
    setRecoveryCodes(null);

    getTenantTwoFactorStatus(storeId, uid)
      .then((status) => {
        if (active) setEnabled(status.enabled);
      })
      .catch((err: unknown) => {
        if (active) {
          setStatusLoadFailed(true);
          setError(err instanceof Error ? err.message : 'Could not load Tenant 2FA status.');
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => { active = false; };
  }, [storeId, uid]);

  const startEnrollment = async () => {
    setBusy(true); setError(''); setMessage('');
    try {
      setEnrollment(await beginTenantTotpEnrollment(storeId, uid));
      setCode('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not start enrollment.');
    } finally { setBusy(false); }
  };

  const confirmEnrollment = async () => {
    setBusy(true); setError('');
    try {
      const result = await confirmTenantTotpEnrollment(storeId, uid, code);
      setEnabled(true);
      setEnrollment(null);
      setCode('');
      setRecoveryCodes(result.recoveryCodes);
      setMessage('2FA enabled. Save these recovery codes now; they are shown only once.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Enrollment confirmation failed.');
    } finally { setBusy(false); }
  };

  const runCodeAction = async (action: 'disable' | 'regenerate') => {
    setBusy(true); setError(''); setMessage('');
    try {
      if (action === 'disable') {
        await disableTenantTotp(storeId, uid, code);
        setEnabled(false);
        setRecoveryCodes(null);
        setMessage('Tenant 2FA has been disabled for this account.');
      } else {
        const result = await regenerateTenantRecoveryCodes(storeId, uid, code);
        setRecoveryCodes(result.recoveryCodes);
        setMessage('New recovery codes created. Previous codes are no longer valid.');
      }
      setCode('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The security action failed.');
    } finally { setBusy(false); }
  };

  return (
    <section className="rounded-xl border border-teal-200 bg-white p-5 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-sm font-semibold text-slate-900">My Login Two-Factor Authentication (Tenant 2FA)</h3>
          <p className="mt-1 text-xs text-slate-500">
            Browser-local protection for this individual Store Owner or Staff login. Platform Owner MFA is separate.
          </p>
          <p className="mt-1 text-[11px] text-amber-700">This 2FA setup is stored in this browser only. It does not sync to other devices and is not enforced by Firestore/server authorization.</p>
        </div>
        <span className={`rounded-md border px-2.5 py-1 text-[11px] font-medium ${enabled ? 'border-emerald-200 bg-emerald-50 text-emerald-800' : 'border-slate-200 bg-slate-50 text-slate-600'}`}>
          {loading ? 'Checking...' : statusLoadFailed ? 'Status unavailable' : enabled ? '2FA Active' : 'Not Enabled'}
        </span>
      </div>

      {message && <p role="status" className="rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-xs text-emerald-800">{message}</p>}
      {error && <p role="alert" className="rounded-lg border border-rose-200 bg-rose-50 p-3 text-xs text-rose-700">{error}</p>}

      {enrollment && (
        <div className="space-y-3 rounded-lg border border-slate-200 bg-slate-50 p-4">
          <p className="text-xs font-medium text-slate-800">Add this account to an authenticator app, then enter the current 6-digit code.</p>
          <div className="flex flex-col items-center gap-2 rounded-lg border border-slate-200 bg-white p-4">
            <QRCodeSVG value={enrollment.otpauthUrl} size={184} level="M" includeMargin />
            <span className="text-[11px] text-slate-500">Scan with your authenticator app</span>
          </div>
          <div>
            <div className="text-[11px] text-slate-500">Manual setup key</div>
            <code className="mt-1 block break-all rounded bg-white p-2 text-sm">{enrollment.secret}</code>
          </div>
          <div>
            <div className="text-[11px] text-slate-500">Authenticator setup URI</div>
            <code className="mt-1 block break-all rounded bg-white p-2 text-[11px]">{enrollment.otpauthUrl}</code>
          </div>
          <p className="text-[11px] text-amber-700">Enrollment expires in 10 minutes. Do not share the setup key.</p>
        </div>
      )}

      {(enrollment || enabled) && (
        <div className="space-y-2">
          <label htmlFor="tenant-settings-2fa-code" className="block text-xs font-medium text-slate-700">
            {enrollment ? 'Authenticator code to confirm' : 'Authenticator or recovery code'}
          </label>
          <input
            id="tenant-settings-2fa-code"
            value={code}
            onChange={(event) => setCode(event.target.value)}
            maxLength={64}
            autoComplete="one-time-code"
            className="w-full max-w-sm rounded-lg border border-slate-300 px-3 py-2 font-mono text-sm"
            placeholder="Enter code"
          />
        </div>
      )}

      {recoveryCodes && (
        <div className="rounded-lg border border-amber-200 bg-amber-50 p-4">
          <p className="mb-2 text-xs font-semibold text-amber-900">Save these one-time recovery codes securely. They will not be shown again.</p>
          <div className="grid grid-cols-2 gap-2 font-mono text-xs">
            {recoveryCodes.map((item) => <code key={item} className="rounded bg-white p-2 text-center">{item}</code>)}
          </div>
        </div>
      )}

      <div className="flex flex-wrap gap-2">
        {!enabled && !enrollment && (
          <button type="button" disabled={busy || loading || statusLoadFailed} onClick={() => void startEnrollment()} className="rounded-lg bg-teal-700 px-4 py-2 text-xs font-semibold text-white disabled:opacity-50">
            {busy ? 'Please wait...' : 'Enable Tenant 2FA'}
          </button>
        )}
        {enrollment && (
          <>
            <button type="button" disabled={busy || !code.trim()} onClick={() => void confirmEnrollment()} className="rounded-lg bg-teal-700 px-4 py-2 text-xs font-semibold text-white disabled:opacity-50">Confirm and Enable</button>
            <button type="button" disabled={busy} onClick={() => { setEnrollment(null); setCode(''); }} className="rounded-lg border border-slate-300 px-4 py-2 text-xs">Cancel</button>
          </>
        )}
        {enabled && (
          <>
            <button type="button" disabled={busy || !code.trim()} onClick={() => void runCodeAction('regenerate')} className="rounded-lg border border-slate-300 px-4 py-2 text-xs disabled:opacity-50">Regenerate Recovery Codes</button>
            <button type="button" disabled={busy || !code.trim()} onClick={() => void runCodeAction('disable')} className="rounded-lg border border-rose-300 px-4 py-2 text-xs text-rose-700 disabled:opacity-50">Disable 2FA</button>
          </>
        )}
      </div>
    </section>
  );
}
