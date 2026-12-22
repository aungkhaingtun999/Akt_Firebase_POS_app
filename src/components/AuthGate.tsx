import { useState } from 'react';
import {
  AlertTriangle,
  BarChart3,
  CheckCircle2,
  Layers,
  QrCode,
  ShoppingCart,
  UserPlus,
} from 'lucide-react';
import { signInWithGoogle } from '../lib/firebase';
import { clearLogoutNotice, getLogoutNotice, type SessionLogoutNotice } from '../lib/sessionPolicy';
import { DuplicateSignupRequestError, submitSignupRequest } from '../services/saasService';

export function AuthGate({ redirectError }: { redirectError?: string | null }) {
  const [mode, setMode] = useState<'login' | 'signup'>('login');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [warning, setWarning] = useState<string | null>(null);
  const [logoutNotice, setLogoutNoticeState] = useState<SessionLogoutNotice | null>(() =>
    getLogoutNotice(),
  );

  // Sign-up request form state
  const [storeName, setStoreName] = useState('');
  const [ownerEmail, setOwnerEmail] = useState('');
  const [contactPhone, setContactPhone] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [submittedInfo, setSubmittedInfo] = useState<{
    storeName: string;
    ownerEmail: string;
  } | null>(null);

  const handleLogin = async () => {
    setError(null);
    setWarning(null);
    clearLogoutNotice();
    setLogoutNoticeState(null);
    setLoading(true);
    try {
      await signInWithGoogle();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to sign in. Please try again.');
    } finally {
      setLoading(false);
    }
  };

  const handleSignup = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setWarning(null);
    const trimmedStore = storeName.trim();
    const trimmedEmail = ownerEmail.trim().toLowerCase();
    const trimmedPhone = contactPhone.trim();

    if (trimmedStore.length < 2) {
      setError('Store Name must be at least 2 characters.');
      return;
    }
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(trimmedEmail)) {
      setError('Please enter a valid Owner Google Email address.');
      return;
    }

    setSubmitting(true);
    try {
      await submitSignupRequest({
        storeName: trimmedStore,
        ownerEmail: trimmedEmail,
        contactPhone: trimmedPhone,
      });
      setSubmittedInfo({ storeName: trimmedStore, ownerEmail: trimmedEmail });
      setStoreName('');
      setOwnerEmail('');
      setContactPhone('');
    } catch (err) {
      if (err instanceof DuplicateSignupRequestError) {
        setWarning(err.message);
      } else {
        setError(
          err instanceof Error
            ? err.message
            : 'Could not submit sign-up request. Please try again.',
        );
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen bg-[#F7F8FA] flex flex-col lg:flex-row">
      <div className="flex-1 bg-[#0F172A] text-white p-8 lg:p-16 flex flex-col justify-between">
        <div>
          <span className="text-xl font-bold tracking-tight font-[var(--font-display)]">
            Akt_A_SS
          </span>
        </div>

        <div className="max-w-lg py-12 space-y-8">
          <div className="space-y-4">
            <h1 className="text-3xl lg:text-4xl font-semibold leading-tight tracking-tight [text-wrap:balance]">
              Enterprise retail POS and inventory ledger built for Myanmar businesses.
            </h1>
            <p className="text-slate-300 text-base leading-relaxed">
              Manage point-of-sale checkout, FIFO/FEFO cost layers, expiry alerts, supplier purchasing, payment QR receipts, and bilingual English / Myanmar reporting from any device.
            </p>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-8 gap-y-6 pt-4 border-t border-slate-800">
            <div className="space-y-1">
              <ShoppingCart className="w-4 h-4 text-teal-400" />
              <div className="text-sm font-medium text-white">Fast POS & Tier Pricing</div>
              <p className="text-xs text-slate-400">Retail and wholesale pricing with discounts, tax, and cash change.</p>
            </div>
            <div className="space-y-1">
              <Layers className="w-4 h-4 text-teal-400" />
              <div className="text-sm font-medium text-white">FIFO / FEFO & Expiry</div>
              <p className="text-xs text-slate-400">Track batches, expiry alarms, and accurate lot-level COGS.</p>
            </div>
            <div className="space-y-1">
              <QrCode className="w-4 h-4 text-teal-400" />
              <div className="text-sm font-medium text-white">Myanmar Payment QR</div>
              <p className="text-xs text-slate-400">KBZPay, WavePay, AYA Pay, CB Pay, and MMQR receipt support.</p>
            </div>
            <div className="space-y-1">
              <BarChart3 className="w-4 h-4 text-teal-400" />
              <div className="text-sm font-medium text-white">Multi-Device Sync</div>
              <p className="text-xs text-slate-400">Securely persisted per store account with authorized cloud sync.</p>
            </div>
          </div>
        </div>

        <div className="text-xs text-slate-400">
          Akt_A_SS Retail Operations Suite
        </div>
      </div>

      <div className="w-full lg:w-[480px] flex items-center justify-center p-8 lg:p-12 bg-white border-l border-slate-200">
        <div className="w-full max-w-sm space-y-6">
          {/* Mode Tabs */}
          <div className="grid grid-cols-2 p-1 bg-slate-100 rounded-lg text-xs font-medium">
            <button
              type="button"
              onClick={() => {
                setMode('login');
                setError(null);
                setWarning(null);
              }}
              className={`py-2 rounded-md transition-colors cursor-pointer ${
                mode === 'login'
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Log In
            </button>
            <button
              type="button"
              onClick={() => {
                setMode('signup');
                setError(null);
                setWarning(null);
                setSubmittedInfo(null);
              }}
              className={`py-2 rounded-md transition-colors cursor-pointer ${
                mode === 'signup'
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Sign Up
            </button>
          </div>

          {mode === 'login' ? (
            <>
              <div className="space-y-2">
                <h2 className="text-2xl font-semibold tracking-tight text-slate-900">
                  Sign in to your store
                </h2>
                <p className="text-sm text-slate-600">
                  Use your Google account to open your Akt_A_SS workspace across desktop, tablet, and phone.
                </p>
              </div>

              {logoutNotice && logoutNotice.reason !== 'manual' && (
                <div className="p-3 text-xs text-amber-900 bg-amber-50 border border-amber-300 rounded-lg flex items-start gap-2">
                  <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                  <div className="space-y-0.5 leading-relaxed">
                    <div className="font-semibold">
                      {logoutNotice.reason === 'idle_timeout'
                        ? 'Auto-Logged Out (Inactivity)'
                        : logoutNotice.reason === 'session_revoked'
                          ? 'Session Ended Remotely'
                          : 'Previous Session Notice'}
                    </div>
                    <div>
                      {logoutNotice.detail ||
                        (logoutNotice.reason === 'idle_timeout'
                          ? 'No operation was detected within the idle timeout window, so your account was signed out automatically.'
                          : 'Your active session was closed from another device or cleared.')}
                    </div>
                  </div>
                </div>
              )}

              {(error || redirectError) && (
                <div className="p-3 text-xs text-red-700 bg-red-50 border border-red-200 rounded-lg">
                  {error || `Google sign-in callback: ${redirectError}`}
                </div>
              )}

              <button
                onClick={handleLogin}
                disabled={loading}
                className="w-full flex items-center justify-center gap-3 px-4 py-3 text-sm font-medium text-white bg-teal-700 hover:bg-teal-800 disabled:opacity-60 rounded-lg transition-colors cursor-pointer"
              >
                <svg className="w-4 h-4 shrink-0" viewBox="0 0 24 24" aria-hidden="true">
                  <path
                    fill="currentColor"
                    d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"
                  />
                  <path
                    fill="currentColor"
                    d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"
                  />
                  <path
                    fill="currentColor"
                    d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z"
                  />
                  <path
                    fill="currentColor"
                    d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z"
                  />
                </svg>
                <span>{loading ? 'Signing in...' : 'Continue with Google'}</span>
              </button>

              <p className="text-xs text-slate-500 leading-relaxed">
                New store owner?{' '}
                <button
                  type="button"
                  onClick={() => {
                    setMode('signup');
                    setError(null);
                  }}
                  className="text-teal-700 font-medium hover:underline cursor-pointer"
                >
                  Request an account (Sign Up)
                </button>
                .
              </p>
            </>
          ) : submittedInfo ? (
            <div className="space-y-4">
              <div className="p-4 bg-emerald-50 border border-emerald-200 rounded-xl space-y-2">
                <div className="flex items-center gap-2 text-emerald-800 font-semibold text-sm">
                  <CheckCircle2 className="w-4 h-4 shrink-0" />
                  <span>Sign-Up Request Submitted</span>
                </div>
                <p className="text-xs text-emerald-900 leading-relaxed">
                  Your request for <strong>{submittedInfo.storeName}</strong> (
                  <span className="font-mono">{submittedInfo.ownerEmail}</span>) has been sent to the App Owner.
                </p>
                <p className="text-xs text-emerald-800 leading-relaxed">
                  စာရင်းသွင်းလျှောက်လွှာ ပေးပို့ပြီးပါပြီ။ App Owner မှ Trial / Starter / Business Plan သတ်မှတ်ပေးပြီးပါက Google Account ဖြင့် ဝင်ရောက်အသုံးပြုနိုင်ပါမည်။
                </p>
              </div>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => setSubmittedInfo(null)}
                  className="flex-1 px-3 py-2.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg cursor-pointer"
                >
                  New Request
                </button>
                <button
                  type="button"
                  onClick={() => setMode('login')}
                  className="flex-1 px-3 py-2.5 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-lg cursor-pointer"
                >
                  Back to Log In
                </button>
              </div>
            </div>
          ) : (
            <form onSubmit={handleSignup} className="space-y-4">
              <div className="space-y-1.5">
                <h2 className="text-2xl font-semibold tracking-tight text-slate-900">
                  Request a new store
                </h2>
                <p className="text-xs text-slate-600 leading-relaxed">
                  Submit your store details below. The App Owner will review your request and assign a Trial, Starter, or paid plan.
                </p>
              </div>

              {warning && (
                <div className="p-3 text-xs text-amber-900 bg-amber-50 border border-amber-300 rounded-lg flex items-start gap-2">
                  <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                  <div className="space-y-0.5 leading-relaxed">
                    <div className="font-semibold">Warning: Duplicate Sign-Up Request</div>
                    <div>{warning}</div>
                  </div>
                </div>
              )}

              {error && (
                <div className="p-3 text-xs text-red-700 bg-red-50 border border-red-200 rounded-lg">
                  {error}
                </div>
              )}

              <div className="space-y-3 text-xs">
                <div>
                  <label className="block font-medium text-slate-700 mb-1">
                    Store Name *
                  </label>
                  <input
                    type="text"
                    required
                    minLength={2}
                    maxLength={120}
                    value={storeName}
                    onChange={(e) => setStoreName(e.target.value)}
                    placeholder="e.g. Golden Star Minimart"
                    className="w-full px-3 py-2.5 bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:border-teal-700"
                  />
                </div>
                <div>
                  <label className="block font-medium text-slate-700 mb-1">
                    Owner Google Email *
                  </label>
                  <input
                    type="email"
                    required
                    maxLength={120}
                    value={ownerEmail}
                    onChange={(e) => setOwnerEmail(e.target.value)}
                    placeholder="owner@gmail.com"
                    className="w-full px-3 py-2.5 font-mono bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:border-teal-700"
                  />
                </div>
                <div>
                  <label className="block font-medium text-slate-700 mb-1">
                    Contact Phone
                  </label>
                  <input
                    type="tel"
                    maxLength={40}
                    value={contactPhone}
                    onChange={(e) => setContactPhone(e.target.value)}
                    placeholder="09xxxxxxxxx"
                    className="w-full px-3 py-2.5 font-mono bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:border-teal-700"
                  />
                </div>
              </div>

              <button
                type="submit"
                disabled={submitting}
                className="w-full flex items-center justify-center gap-2 px-4 py-3 text-sm font-medium text-white bg-teal-700 hover:bg-teal-800 disabled:opacity-60 rounded-lg transition-colors cursor-pointer"
              >
                <UserPlus className="w-4 h-4 shrink-0" />
                <span>{submitting ? 'Submitting...' : 'Submit Sign-Up Request'}</span>
              </button>

              <p className="text-[11px] text-slate-500 leading-relaxed">
                Your contact information is private and only visible to the App Owner for approving your workspace.
              </p>
            </form>
          )}
        </div>
      </div>
    </div>
  );
}
