import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Loader2,
  RefreshCw,
  ShieldCheck,
  X,
  XCircle,
} from 'lucide-react';
import { QRCodeSVG } from 'qrcode.react';
import { PAYMENT_METHOD_LABELS, formatMoney } from '../lib/format';
import {
  MockPaymentProvider,
  type MockPaymentScenario,
  type PaymentIntent,
  type PaymentProvider,
} from '../lib/payments';
import type {
  CurrencyCode,
  LanguageCode,
  SinglePaymentMethod,
} from '../types/erp';

interface PaymentGatewayModalProps {
  lang: LanguageCode;
  provider: PaymentProvider;
  storeId: string;
  currency: CurrencyCode;
  method: SinglePaymentMethod;
  amount: number;
  invoiceRef: string;
  idempotencyKey: string;
  customerName?: string;
  mockScenario: MockPaymentScenario;
  onSucceeded: (intent: PaymentIntent) => void | Promise<void>;
  onRequestFreshKey?: () => void;
  onClose: () => void;
}

const ENV_BADGE_CLASS: Record<PaymentProvider['environment'], string> = {
  mock: 'bg-amber-50 text-amber-800 border-amber-200',
  sandbox: 'bg-sky-50 text-sky-800 border-sky-200',
  production: 'bg-emerald-50 text-emerald-800 border-emerald-200',
};

const ENV_LABEL: Record<PaymentProvider['environment'], string> = {
  mock: 'Mock Mode',
  sandbox: 'Sandbox',
  production: 'Production',
};

export function PaymentGatewayModal({
  lang,
  provider,
  storeId,
  currency,
  method,
  amount,
  invoiceRef,
  idempotencyKey,
  customerName,
  mockScenario,
  onSucceeded,
  onRequestFreshKey,
  onClose,
}: PaymentGatewayModalProps) {
  const isMock = provider instanceof MockPaymentProvider;
  const [intent, setIntent] = useState<PaymentIntent | null>(null);
  const [loading, setLoading] = useState(true);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [statusNote, setStatusNote] = useState<string | null>(null);
  const [completingSale, setCompletingSale] = useState(false);
  const [activeKey, setActiveKey] = useState(idempotencyKey);
  const startedKeyRef = useRef<string | null>(null);

  const runCharge = useCallback(
    async (keyToUse: string, scenarioOverride?: MockPaymentScenario) => {
      setLoading(true);
      setError(null);
      setStatusNote(null);
      try {
        const res = await provider.createPaymentIntent({
          storeId,
          invoiceRef,
          idempotencyKey: keyToUse,
          method,
          amount,
          currency,
          customerName,
          mockScenario: isMock ? (scenarioOverride ?? mockScenario) : undefined,
        });
        setIntent(res);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Unable to reach payment gateway.');
      } finally {
        setLoading(false);
      }
    },
    [provider, storeId, invoiceRef, method, amount, currency, customerName, isMock, mockScenario],
  );

  useEffect(() => {
    if (startedKeyRef.current === activeKey) return;
    startedKeyRef.current = activeKey;
    void runCharge(activeKey);
  }, [activeKey, runCharge]);

  const handlePollStatus = async () => {
    if (!intent) return;
    setBusyAction('poll');
    setError(null);
    setStatusNote(null);
    try {
      const updated = await provider.pollPendingIntent(intent.id, storeId);
      setIntent(updated);
      setStatusNote(
        updated.status === 'pending'
          ? lang === 'my'
            ? 'ငွေပေးချေမှု အတည်ပြုချက် စောင့်ဆိုင်းနေဆဲ ဖြစ်ပါသည်။'
            : 'Still waiting for payment confirmation from the wallet/bank.'
          : null,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Status check failed.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleCancel = async () => {
    if (!intent) {
      onClose();
      return;
    }
    setBusyAction('cancel');
    setError(null);
    try {
      const cancelled = await provider.cancelPaymentIntent(
        intent.id,
        storeId,
        'Cancelled by cashier at POS.',
      );
      setIntent(cancelled);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to cancel payment.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleSimulateWebhook = async (outcome: 'succeeded' | 'failed') => {
    if (!(provider instanceof MockPaymentProvider) || !intent) return;
    setBusyAction(`sim_${outcome}`);
    setError(null);
    setStatusNote(null);
    try {
      const res = await provider.simulateAsyncSettlement(intent.id, storeId, outcome);
      if (res.intent) setIntent(res.intent);
      setStatusNote(
        outcome === 'succeeded'
          ? lang === 'my'
            ? 'Mock webhook မှ ငွေပေးချေမှု အောင်မြင်ကြောင်း အတည်ပြုပြီးပါပြီ။'
            : 'Signed mock webhook confirmed payment succeeded.'
          : lang === 'my'
            ? 'Mock webhook မှ ငွေပေးချေမှု မအောင်မြင်ကြောင်း ပြန်လည်ပို့လိုက်ပါသည်။'
            : 'Signed mock webhook reported payment failed.',
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Mock webhook simulation failed.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleReplayDuplicateWebhook = async () => {
    if (!(provider instanceof MockPaymentProvider) || !intent) return;
    const eventId = intent.webhookEventIds[0];
    if (!eventId) return;
    setBusyAction('replay_dup');
    setError(null);
    try {
      const ev = await provider.buildSignedWebhookEvent({
        intent,
        type: 'payment.succeeded',
        eventId,
      });
      const res = await provider.handleWebhook(ev);
      if (res.intent) setIntent(res.intent);
      setStatusNote(
        res.duplicate
          ? lang === 'my'
            ? 'ထပ်တူ Webhook ကို လုံခြုံစွာ ပယ်ချပြီးပါပြီ (၁ ကြိမ်သာ မှတ်တမ်းတင်ထားသည်)။'
            : `Duplicate webhook safely ignored (${res.intent?.duplicateWebhooksIgnored ?? 1} ignored). Still 1 charge.`
          : res.reason ?? 'Webhook processed.',
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Replay failed.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleRetrySameKey = () => {
    void runCharge(activeKey, isMock ? 'success' : undefined);
  };

  const handleRetryFreshAttempt = () => {
    const nextKey = `pay_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    onRequestFreshKey?.();
    startedKeyRef.current = null;
    setActiveKey(nextKey);
  };

  const handleFinalizeSale = async () => {
    if (!intent || intent.status !== 'succeeded' || completingSale) return;
    setCompletingSale(true);
    setError(null);
    try {
      await onSucceeded(intent);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to complete sale.');
      setCompletingSale(false);
    }
  };

  const canCloseDirectly = !completingSale && !loading;

  return (
    <div
      className="fixed inset-0 z-[80] flex items-center justify-center bg-slate-900/50 backdrop-blur-[1px] p-4"
      role="dialog"
      aria-modal="true"
      aria-label="Payment Gateway Checkout"
    >
      <div className="w-full max-w-md bg-white rounded-xl border border-slate-200 shadow-2xl overflow-hidden">
        <div className="flex items-center justify-between px-4 py-3 border-b border-slate-200 bg-slate-50">
          <div className="flex items-center gap-2 min-w-0">
            <ShieldCheck className="w-4 h-4 text-teal-700 shrink-0" />
            <div className="min-w-0">
              <div className="text-sm font-semibold text-slate-900 truncate">
                {PAYMENT_METHOD_LABELS[method]} · {provider.providerName}
              </div>
              <div className="text-[11px] text-slate-500 font-mono truncate">
                {invoiceRef}
              </div>
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <span
              className={`text-[10px] font-semibold px-2 py-0.5 rounded-full border ${ENV_BADGE_CLASS[provider.environment]}`}
            >
              {ENV_LABEL[provider.environment]}
            </span>
            <button
              type="button"
              disabled={!canCloseDirectly}
              onClick={onClose}
              className="p-1 text-slate-400 hover:text-slate-700 rounded-md cursor-pointer disabled:opacity-40"
              aria-label="Close"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        <div className="p-5 space-y-4">
          <div className="flex items-center justify-between p-3 bg-slate-50 border border-slate-200 rounded-lg">
            <div>
              <div className="text-[11px] text-slate-500">
                {lang === 'my' ? 'ပေးချေရမည့် ပမာဏ' : 'Amount to Charge'}
              </div>
              <div className="text-lg font-bold text-slate-900 font-mono tabular-nums">
                {formatMoney(amount, currency)}
              </div>
            </div>
            {intent && (
              <div className="text-right text-[10px] text-slate-500 font-mono space-y-0.5">
                <div>Attempt #{intent.attemptCount}</div>
                <div className="truncate max-w-[140px]" title={intent.idempotencyKey}>
                  {intent.idempotencyKey.slice(0, 18)}
                </div>
              </div>
            )}
          </div>

          {error && (
            <div className="p-3 bg-red-50 border border-red-200 rounded-lg text-xs text-red-700 flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{error}</span>
            </div>
          )}

          {loading ? (
            <div className="py-8 flex flex-col items-center justify-center text-center space-y-2">
              <Loader2 className="w-7 h-7 animate-spin text-teal-700" />
              <div className="text-sm font-semibold text-slate-900">
                {lang === 'my'
                  ? 'ငွေပေးချေမှု စနစ်သို့ ချိတ်ဆက်နေသည်...'
                  : 'Contacting payment gateway...'}
              </div>
              <div className="text-[11px] text-slate-500">
                {isMock
                  ? `Simulating scenario: ${mockScenario.replace('_', ' ')}`
                  : `Routing through ${ENV_LABEL[provider.environment]} proxy`}
              </div>
            </div>
          ) : intent?.status === 'succeeded' ? (
            <div className="space-y-3">
              <div className="p-3.5 bg-emerald-50 border border-emerald-200 rounded-lg space-y-2">
                <div className="flex items-center gap-2 text-emerald-800 font-semibold text-sm">
                  <CheckCircle2 className="w-5 h-5 shrink-0" />
                  <span>
                    {lang === 'my'
                      ? 'ငွေပေးချေမှု အောင်မြင်ပါသည်'
                      : 'Payment Verified & Succeeded'}
                  </span>
                </div>
                {intent.providerTxId && (
                  <div className="text-[11px] font-mono text-emerald-900 bg-white/80 border border-emerald-200 rounded px-2.5 py-1.5 break-all">
                    Ref: {intent.providerTxId}
                  </div>
                )}
                {intent.duplicateWebhooksIgnored > 0 && (
                  <div className="text-[11px] text-emerald-800 bg-emerald-100/70 border border-emerald-200 rounded px-2.5 py-1.5">
                    {lang === 'my'
                      ? `ထပ်တူ Webhook ${intent.duplicateWebhooksIgnored} ခုကို လုံခြုံစွာ ပယ်ချထားပါသည် (၁ ကြိမ်သာ ဖြတ်ယူသည်)`
                      : `Duplicate webhook safely ignored (${intent.duplicateWebhooksIgnored}×) — exactly 1 charge recorded.`}
                  </div>
                )}
              </div>

              {statusNote && (
                <div className="text-[11px] text-slate-600 bg-slate-50 border border-slate-200 rounded-lg px-3 py-2">
                  {statusNote}
                </div>
              )}

              <div className="flex flex-wrap items-center gap-2 pt-1">
                {isMock && intent.webhookEventIds.length > 0 && (
                  <button
                    type="button"
                    disabled={busyAction !== null || completingSale}
                    onClick={handleReplayDuplicateWebhook}
                    className="flex-1 min-w-[140px] px-3 py-2 text-xs font-semibold text-slate-700 bg-slate-100 hover:bg-slate-200 border border-slate-200 rounded-lg cursor-pointer disabled:opacity-50"
                  >
                    {busyAction === 'replay_dup'
                      ? 'Replaying...'
                      : 'Replay Duplicate Webhook'}
                  </button>
                )}
                <button
                  type="button"
                  disabled={completingSale}
                  onClick={handleFinalizeSale}
                  className="flex-1 min-w-[140px] inline-flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-teal-700 hover:bg-teal-800 rounded-lg cursor-pointer disabled:opacity-60"
                >
                  {completingSale && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                  <span>
                    {lang === 'my' ? 'အရောင်း အပြီးသတ်မည်' : 'Complete Sale'}
                  </span>
                </button>
              </div>
            </div>
          ) : intent?.status === 'pending' ? (
            <div className="space-y-3">
              <div className="p-3 bg-amber-50 border border-amber-200 rounded-lg text-xs text-amber-900 space-y-1">
                <div className="flex items-center gap-2 font-semibold">
                  <Clock className="w-4 h-4 shrink-0" />
                  <span>
                    {lang === 'my'
                      ? 'ငွေပေးချေမှု အတည်ပြုချက် စောင့်ဆိုင်းနေသည်'
                      : 'Payment Pending Confirmation'}
                  </span>
                </div>
                <p className="text-[11px] text-amber-800">
                  {lang === 'my'
                    ? 'အတည်ပြုပြီးမှသာ အရောင်း၊ စတော့နှင့် စာရင်းကို သွင်းပါမည်။'
                    : 'No sale, stock deduction, or ledger entry is recorded until payment succeeds.'}
                </p>
              </div>

              {intent.qrPayload && (
                <div className="flex flex-col items-center p-3 border border-slate-200 rounded-lg bg-white">
                  <QRCodeSVG value={intent.qrPayload} size={136} />
                  <div className="mt-2 text-[10px] font-mono text-slate-500 break-all text-center max-w-[260px]">
                    {intent.qrPayload}
                  </div>
                </div>
              )}

              {statusNote && (
                <div className="text-[11px] text-slate-600 bg-slate-50 border border-slate-200 rounded-lg px-3 py-2">
                  {statusNote}
                </div>
              )}

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={handlePollStatus}
                  className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-semibold text-white bg-teal-700 hover:bg-teal-800 rounded-lg cursor-pointer disabled:opacity-60"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${busyAction === 'poll' ? 'animate-spin' : ''}`} />
                  <span>{lang === 'my' ? 'အခြေအနေ စစ်မည်' : 'Check Status'}</span>
                </button>
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={handleCancel}
                  className="px-3 py-2 text-xs font-semibold text-slate-700 bg-white border border-slate-300 hover:bg-slate-50 rounded-lg cursor-pointer disabled:opacity-60"
                >
                  {lang === 'my' ? 'ပယ်ဖျက်မည်' : 'Cancel'}
                </button>
              </div>

              {isMock && (
                <div className="p-2.5 bg-slate-50 border border-dashed border-slate-300 rounded-lg space-y-2">
                  <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                    Mock Webhook Simulator
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <button
                      type="button"
                      disabled={busyAction !== null}
                      onClick={() => handleSimulateWebhook('succeeded')}
                      className="px-2.5 py-1.5 text-[11px] font-semibold text-emerald-800 bg-emerald-50 hover:bg-emerald-100 border border-emerald-200 rounded-lg cursor-pointer disabled:opacity-50"
                    >
                      Simulate Paid Webhook
                    </button>
                    <button
                      type="button"
                      disabled={busyAction !== null}
                      onClick={() => handleSimulateWebhook('failed')}
                      className="px-2.5 py-1.5 text-[11px] font-semibold text-red-700 bg-red-50 hover:bg-red-100 border border-red-200 rounded-lg cursor-pointer disabled:opacity-50"
                    >
                      Simulate Failed Webhook
                    </button>
                  </div>
                </div>
              )}
            </div>
          ) : intent?.status === 'timed_out' ? (
            <div className="space-y-3">
              <div className="p-3.5 bg-amber-50 border border-amber-300 rounded-lg space-y-1.5 text-amber-900">
                <div className="flex items-center gap-2 font-semibold text-sm">
                  <AlertTriangle className="w-4 h-4 shrink-0" />
                  <span>
                    {lang === 'my' ? 'အချိန်ကုန်ဆုံးသွားပါသည် (Timeout)' : 'Payment Request Timed Out'}
                  </span>
                </div>
                <p className="text-[11px] leading-relaxed">
                  {intent.failureReason ||
                    'The gateway did not respond in time. No sale, stock deduction, or ledger entry was recorded.'}
                </p>
              </div>
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={handlePollStatus}
                  className="px-3 py-2 text-xs font-semibold text-slate-700 bg-white border border-slate-300 hover:bg-slate-50 rounded-lg cursor-pointer disabled:opacity-50"
                >
                  {lang === 'my' ? 'အခြေအနေ စစ်မည်' : 'Check Status'}
                </button>
                <button
                  type="button"
                  onClick={handleRetrySameKey}
                  className="px-3 py-2 text-xs font-semibold text-white bg-teal-700 hover:bg-teal-800 rounded-lg cursor-pointer"
                >
                  {lang === 'my' ? 'ပြန်ကြိုးစားမည်' : 'Retry (Same Key)'}
                </button>
              </div>
            </div>
          ) : intent?.status === 'failed' || intent?.status === 'cancelled' ? (
            <div className="space-y-3">
              <div className="p-3.5 bg-red-50 border border-red-200 rounded-lg space-y-1.5 text-red-800">
                <div className="flex items-center gap-2 font-semibold text-sm">
                  <XCircle className="w-4 h-4 shrink-0" />
                  <span>
                    {intent.status === 'cancelled'
                      ? lang === 'my'
                        ? 'ငွေပေးချေမှု ပယ်ဖျက်လိုက်ပါသည်'
                        : 'Payment Cancelled'
                      : lang === 'my'
                        ? 'ငွေပေးချေမှု မအောင်မြင်ပါ'
                        : 'Payment Declined'}
                  </span>
                </div>
                <p className="text-[11px]">
                  {intent.failureReason || 'The payment was not completed.'}
                </p>
                <p className="text-[11px] font-medium">
                  {lang === 'my'
                    ? 'အရောင်း၊ စတော့နှင့် စာရင်းကို မသွင်းထားပါ။'
                    : 'No sale, stock deduction, or ledger entry was recorded.'}
                </p>
              </div>
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={onClose}
                  className="px-3 py-2 text-xs font-semibold text-slate-700 bg-white border border-slate-300 hover:bg-slate-50 rounded-lg cursor-pointer"
                >
                  {lang === 'my' ? 'ပိတ်မည်' : 'Close'}
                </button>
                <button
                  type="button"
                  onClick={handleRetryFreshAttempt}
                  className="px-3 py-2 text-xs font-semibold text-white bg-teal-700 hover:bg-teal-800 rounded-lg cursor-pointer"
                >
                  {lang === 'my' ? 'ထပ်ကြိုးစားမည်' : 'Retry Payment'}
                </button>
              </div>
            </div>
          ) : (
            <div className="flex justify-end">
              <button
                type="button"
                onClick={onClose}
                className="px-4 py-2 text-xs font-semibold text-slate-700 bg-white border border-slate-300 hover:bg-slate-50 rounded-lg cursor-pointer"
              >
                {lang === 'my' ? 'ပိတ်မည်' : 'Close'}
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
