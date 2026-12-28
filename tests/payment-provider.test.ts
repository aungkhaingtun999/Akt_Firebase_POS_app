import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildSaleJournalEntry, computeMultiTenderSettlement } from '../src/lib/accounting';
import {
  GatewayPaymentProvider,
  MockPaymentProvider,
  createPaymentProvider,
  resolvePaymentConfig,
  signWebhookPayload,
  validatePaymentConfig,
  type PaymentIntent,
  type PaymentProvider,
} from '../src/lib/payments';

const STORE_A = 'store_alpha_pay';
const STORE_B = 'store_beta_pay';
const TEST_SECRET = 'test_webhook_hmac_secret_2026';

/**
 * Simulates the POS end-to-end checkout gate:
 * - Sale & balanced GL entry are ONLY recorded when intent.status === 'succeeded'
 * - Duplicate checkout attempts for the same idempotencyKey produce exactly ONE sale & ledger entry.
 */
async function runPosCheckoutWithProvider(params: {
  provider: PaymentProvider;
  storeId: string;
  invoiceRef: string;
  idempotencyKey: string;
  amount: number;
  method: 'kbzpay' | 'wavepay' | 'mmqr';
  mockScenario?: 'success' | 'failure' | 'pending' | 'timeout' | 'duplicate_webhook';
  recordedSales: Map<string, { saleId: string; paymentRef: string; debitTotal: number; creditTotal: number }>;
}) {
  const intent = await params.provider.createPaymentIntent({
    storeId: params.storeId,
    invoiceRef: params.invoiceRef,
    idempotencyKey: params.idempotencyKey,
    method: params.method,
    amount: params.amount,
    currency: 'MMK',
    mockScenario: params.mockScenario,
    timeoutMs: 100,
  });

  if (intent.status !== 'succeeded') {
    return { finalized: false, intent };
  }

  // Idempotent sale + double-entry ledger commit
  if (!params.recordedSales.has(params.idempotencyKey)) {
    const settlement = computeMultiTenderSettlement({
      total: params.amount,
      paymentMethod: params.method,
      cashReceived: params.amount,
      hasCustomer: false,
    });
    const journal = buildSaleJournalEntry({
      storeId: params.storeId,
      saleId: `sale_${params.idempotencyKey}`,
      invoiceNo: params.invoiceRef,
      saleDate: '2026-12-28',
      settlement,
      grossExTaxRevenue: params.amount,
      orderDiscountAmount: 0,
      taxAmount: 0,
      totalCogs: Math.round(params.amount * 0.6),
      idempotencyKey: `je_${params.idempotencyKey}`,
    });
    assert.ok(journal, 'Expected balanced journal entry to be created');
    params.recordedSales.set(params.idempotencyKey, {
      saleId: `sale_${params.idempotencyKey}`,
      paymentRef: intent.providerTxId ?? intent.id,
      debitTotal: journal.totalDebit,
      creditTotal: journal.totalCredit,
    });
  }

  return { finalized: true, intent };
}

describe('POS mock payment provider E2E scenarios', () => {
  it('1. success: settles payment, records balanced GL entry, and stays idempotent on retry', async () => {
    const provider = new MockPaymentProvider({ webhookSigningSecret: TEST_SECRET });
    const sales = new Map<string, { saleId: string; paymentRef: string; debitTotal: number; creditTotal: number }>();

    const first = await runPosCheckoutWithProvider({
      provider,
      storeId: STORE_A,
      invoiceRef: 'INV-PAY-001',
      idempotencyKey: 'idem_success_1',
      amount: 18500,
      method: 'kbzpay',
      mockScenario: 'success',
      recordedSales: sales,
    });

    assert.equal(first.finalized, true);
    assert.equal(first.intent.status, 'succeeded');
    assert.ok(first.intent.providerTxId?.startsWith('tx_mock_'));
    assert.equal(first.intent.webhookEventIds.length, 1);

    const sale = sales.get('idem_success_1');
    assert.ok(sale);
    assert.equal(sale.paymentRef, first.intent.providerTxId);
    assert.equal(sale.debitTotal, sale.creditTotal);

    // Repeating with same idempotencyKey never double-charges or duplicates sale
    const retry = await runPosCheckoutWithProvider({
      provider,
      storeId: STORE_A,
      invoiceRef: 'INV-PAY-001',
      idempotencyKey: 'idem_success_1',
      amount: 18500,
      method: 'kbzpay',
      mockScenario: 'success',
      recordedSales: sales,
    });
    assert.equal(retry.intent.id, first.intent.id);
    assert.equal(sales.size, 1);
  });

  it('2. failure: declines payment and blocks sale/GL creation', async () => {
    const provider = new MockPaymentProvider({ webhookSigningSecret: TEST_SECRET });
    const sales = new Map<string, { saleId: string; paymentRef: string; debitTotal: number; creditTotal: number }>();

    const out = await runPosCheckoutWithProvider({
      provider,
      storeId: STORE_A,
      invoiceRef: 'INV-PAY-002',
      idempotencyKey: 'idem_fail_1',
      amount: 24000,
      method: 'wavepay',
      mockScenario: 'failure',
      recordedSales: sales,
    });

    assert.equal(out.finalized, false);
    assert.equal(out.intent.status, 'failed');
    assert.ok(out.intent.failureReason?.includes('decline'));
    assert.equal(sales.size, 0, 'Failed payment must never create a sale or GL entry');
  });

  it('3. pending: blocks premature sale creation until signed webhook settles payment', async () => {
    const provider = new MockPaymentProvider({ webhookSigningSecret: TEST_SECRET });
    const sales = new Map<string, { saleId: string; paymentRef: string; debitTotal: number; creditTotal: number }>();

    const initial = await runPosCheckoutWithProvider({
      provider,
      storeId: STORE_A,
      invoiceRef: 'INV-PAY-003',
      idempotencyKey: 'idem_pending_1',
      amount: 12000,
      method: 'mmqr',
      mockScenario: 'pending',
      recordedSales: sales,
    });

    assert.equal(initial.finalized, false);
    assert.equal(initial.intent.status, 'pending');
    assert.equal(sales.size, 0);

    // Polling before webhook still pending
    const polled = await provider.pollPendingIntent(initial.intent.id, STORE_A);
    assert.equal(polled.status, 'pending');

    // Async signed settlement webhook marks succeeded
    const settled = await provider.simulateAsyncSettlement(initial.intent.id, STORE_A, 'succeeded');
    assert.equal(settled.accepted, true);
    assert.equal(settled.duplicate, false);
    assert.equal(settled.status, 'succeeded');

    // Late failure webhook must NOT downgrade already succeeded payment
    const staleFail = await provider.simulateAsyncSettlement(initial.intent.id, STORE_A, 'failed');
    assert.equal(staleFail.accepted, true);
    assert.equal(staleFail.status, 'succeeded');

    const statusAfter = await provider.getPaymentStatus(initial.intent.id, STORE_A);
    assert.equal(statusAfter.status, 'succeeded');
    assert.ok(statusAfter.providerTxId);
  });

  it('4. timeout: returns timed_out without charging, then safely retries with same idempotencyKey', async () => {
    const provider = new MockPaymentProvider({ webhookSigningSecret: TEST_SECRET });
    const sales = new Map<string, { saleId: string; paymentRef: string; debitTotal: number; creditTotal: number }>();

    const timedOut = await runPosCheckoutWithProvider({
      provider,
      storeId: STORE_A,
      invoiceRef: 'INV-PAY-004',
      idempotencyKey: 'idem_timeout_1',
      amount: 31000,
      method: 'kbzpay',
      mockScenario: 'timeout',
      recordedSales: sales,
    });

    assert.equal(timedOut.finalized, false);
    assert.equal(timedOut.intent.status, 'timed_out');
    assert.equal(sales.size, 0);

    // Retry same idempotencyKey with success resolves the SAME intent ID cleanly
    const retried = await runPosCheckoutWithProvider({
      provider,
      storeId: STORE_A,
      invoiceRef: 'INV-PAY-004',
      idempotencyKey: 'idem_timeout_1',
      amount: 31000,
      method: 'kbzpay',
      mockScenario: 'success',
      recordedSales: sales,
    });
    assert.equal(retried.intent.id, timedOut.intent.id);
    assert.equal(retried.intent.attemptCount, 2);
    assert.equal(retried.finalized, true);
    assert.equal(sales.size, 1);
  });

  it('5. duplicate webhook: deduplicates exact eventId and ignores replay without double-posting', async () => {
    const provider = new MockPaymentProvider({ webhookSigningSecret: TEST_SECRET });
    const sales = new Map<string, { saleId: string; paymentRef: string; debitTotal: number; creditTotal: number }>();

    const out = await runPosCheckoutWithProvider({
      provider,
      storeId: STORE_A,
      invoiceRef: 'INV-PAY-005',
      idempotencyKey: 'idem_dup_1',
      amount: 9500,
      method: 'wavepay',
      mockScenario: 'duplicate_webhook',
      recordedSales: sales,
    });

    assert.equal(out.finalized, true);
    assert.equal(out.intent.status, 'succeeded');
    assert.equal(out.intent.webhookEventIds.length, 1);
    assert.equal(out.intent.duplicateWebhooksIgnored, 1);
    assert.equal(sales.size, 1);

    // Manual 3rd replay of the exact same signed event
    const originalEv = provider.getWebhookLog(STORE_A)[0];
    assert.ok(originalEv);
    const replayRes = await provider.handleWebhook(originalEv);
    assert.equal(replayRes.accepted, true);
    assert.equal(replayRes.duplicate, true);
    assert.equal(replayRes.intent?.duplicateWebhooksIgnored, 2);
    assert.equal(replayRes.intent?.webhookEventIds.length, 1);
  });

  it('rejects tampered/expired webhooks and enforces strict cross-tenant isolation', async () => {
    const provider = new MockPaymentProvider({ webhookSigningSecret: TEST_SECRET });
    const intentA = await provider.createPaymentIntent({
      storeId: STORE_A,
      invoiceRef: 'INV-ISO-1',
      idempotencyKey: 'idem_iso_1',
      method: 'kbzpay',
      amount: 5000,
      currency: 'MMK',
      mockScenario: 'pending',
    });

    // Cross-tenant read/cancel/poll blocked
    await assert.rejects(() => provider.getPaymentStatus(intentA.id, STORE_B), /Cross-tenant/);
    await assert.rejects(() => provider.cancelPaymentIntent(intentA.id, STORE_B), /Cross-tenant/);

    // Tampered signature rejected
    const goodEv = await provider.buildSignedWebhookEvent({
      intent: intentA,
      type: 'payment.succeeded',
      providerTxId: 'tx_tamper',
    });
    const badSigRes = await provider.handleWebhook({ ...goodEv, signature: '0'.repeat(64) });
    assert.equal(badSigRes.accepted, false);
    assert.equal(badSigRes.signatureValid, false);

    // Expired timestamp rejected (outside 5 min replay window)
    const oldTs = Date.now() - 10 * 60_000;
    const oldRaw = JSON.stringify({ ...goodEv.payload, occurredAtMs: oldTs });
    const oldSig = await signWebhookPayload(oldRaw, oldTs, TEST_SECRET);
    const expiredRes = await provider.handleWebhook({
      payload: { ...goodEv.payload, occurredAtMs: oldTs },
      rawBody: oldRaw,
      signature: oldSig,
      timestampMs: oldTs,
    });
    assert.equal(expiredRes.accepted, false);
    assert.match(expiredRes.reason ?? '', /replay window/);

    // Cross-tenant webhook storeId mismatch rejected
    const crossPayload = { ...goodEv.payload, storeId: STORE_B };
    const crossRaw = JSON.stringify(crossPayload);
    const crossSig = await signWebhookPayload(crossRaw, goodEv.timestampMs, TEST_SECRET);
    const crossRes = await provider.handleWebhook({
      payload: crossPayload,
      rawBody: crossRaw,
      signature: crossSig,
      timestampMs: goodEv.timestampMs,
    });
    assert.equal(crossRes.accepted, false);
    assert.match(crossRes.reason ?? '', /cross-tenant/);
  });
});

describe('Config-driven switch: mock -> sandbox -> production gateway adapter', () => {
  it('defaults to mock and validates sandbox/production config fail-closed', () => {
    const mockCfg = resolvePaymentConfig({ environment: 'mock' });
    assert.equal(mockCfg.environment, 'mock');
    assert.equal(validatePaymentConfig(mockCfg).valid, true);
    assert.equal(createPaymentProvider(mockCfg).environment, 'mock');

    // Missing URL in sandbox/production must fail closed
    assert.equal(validatePaymentConfig({ environment: 'sandbox', providerName: 'PayGW' }).valid, false);
    assert.throws(() => createPaymentProvider({ environment: 'production', providerName: 'PayGW' }), /requires/);

    // Production must reject plain http://
    assert.equal(
      validatePaymentConfig({
        environment: 'production',
        providerName: 'PayGW',
        apiBaseUrl: 'http://insecure.example.com/api',
      }).valid,
      false,
    );

    // Valid relative /api/... or https:// URL passes
    assert.equal(
      validatePaymentConfig({
        environment: 'sandbox',
        providerName: 'PayGW',
        apiBaseUrl: '/api/payments',
      }).valid,
      true,
    );
    assert.equal(
      validatePaymentConfig({
        environment: 'production',
        providerName: 'PayGW',
        apiBaseUrl: 'https://payments.example.com/api',
      }).valid,
      true,
    );
  });

  it('routes sandbox/production requests through proxy with Idempotency-Key, Bearer token, timeout abort, and amount guard', async () => {
    const captured: { url: string; headers: Record<string, string>; body: string }[] = [];
    const mockFetch: typeof fetch = async (input, init) => {
      captured.push({
        url: String(input),
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: String(init?.body ?? ''),
      });
      const responseIntent: PaymentIntent = {
        id: 'pi_prod_001',
        storeId: STORE_A,
        invoiceRef: 'INV-PROD-1',
        idempotencyKey: 'idem_prod_1',
        method: 'kbzpay',
        amount: 20000,
        currency: 'MMK',
        status: 'succeeded',
        environment: 'production',
        providerName: 'LiveKBZ',
        providerTxId: 'tx_live_999',
        webhookEventIds: [],
        duplicateWebhooksIgnored: 0,
        attemptCount: 1,
        createdAtMs: Date.now(),
        updatedAtMs: Date.now(),
        expiresAtMs: Date.now() + 60_000,
      };
      return new Response(JSON.stringify(responseIntent), { status: 200 });
    };

    const prodProvider = createPaymentProvider(
      {
        environment: 'production',
        providerName: 'LiveKBZ',
        apiBaseUrl: 'https://payments.example.com/api',
        getAuthToken: async () => 'id_token_abc',
      },
      { fetchImpl: mockFetch },
    );

    assert.equal(prodProvider.environment, 'production');
    const intent = await prodProvider.createPaymentIntent({
      storeId: STORE_A,
      invoiceRef: 'INV-PROD-1',
      idempotencyKey: 'idem_prod_1',
      method: 'kbzpay',
      amount: 20000,
      currency: 'MMK',
    });
    assert.equal(intent.status, 'succeeded');
    assert.equal(intent.providerTxId, 'tx_live_999');
    assert.equal(captured[0].url, 'https://payments.example.com/api/intents');
    assert.equal(captured[0].headers['Idempotency-Key'], 'idem_prod_1');
    assert.equal(captured[0].headers['X-Payment-Env'], 'production');
    assert.equal(captured[0].headers.Authorization, 'Bearer id_token_abc');

    // Amount mismatch from compromised response must throw
    await assert.rejects(
      () =>
        prodProvider.createPaymentIntent({
          storeId: STORE_A,
          invoiceRef: 'INV-PROD-2',
          idempotencyKey: 'idem_prod_2',
          method: 'kbzpay',
          amount: 1000,
          currency: 'MMK',
        }),
      /amount mismatch/,
    );

    // Timeout abort returns timed_out cleanly without throwing
    const abortFetch: typeof fetch = async () => {
      const err = new Error('The operation was aborted');
      err.name = 'AbortError';
      throw err;
    };
    const sandboxProvider = new GatewayPaymentProvider(
      {
        environment: 'sandbox',
        providerName: 'SandboxPay',
        apiBaseUrl: 'https://sandbox.example.com/api',
        timeoutMs: 50,
      },
      { fetchImpl: abortFetch },
    );
    const timedOut = await sandboxProvider.createPaymentIntent({
      storeId: STORE_A,
      invoiceRef: 'INV-SBX-1',
      idempotencyKey: 'idem_sbx_1',
      method: 'mmqr',
      amount: 5000,
      currency: 'MMK',
    });
    assert.equal(timedOut.status, 'timed_out');
    assert.equal(timedOut.environment, 'sandbox');
  });
});
