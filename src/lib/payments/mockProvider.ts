import { signWebhookPayload, verifyWebhookSignature } from './webhookCrypto';
import type {
  CreatePaymentIntentInput,
  MockPaymentScenario,
  PaymentIntent,
  PaymentIntentStatus,
  PaymentProvider,
  PaymentRefundInput,
  PaymentRefundResult,
  PaymentWebhookEvent,
  PaymentWebhookEventType,
  WebhookProcessResult,
} from './types';

const DEFAULT_MOCK_WEBHOOK_SECRET = 'mock_local_hmac_secret_do_not_use_in_prod';
const INTENT_TTL_MS = 15 * 60_000;

export interface MockProviderOptions {
  providerName?: string;
  webhookSigningSecret?: string;
  /** Optional simulated gateway latency in ms (keep small/0 in unit tests). */
  latencyMs?: number;
  /** Default scenario when input.mockScenario is omitted. */
  defaultScenario?: MockPaymentScenario;
  now?: () => number;
}

function generateId(prefix: string): string {
  const rand =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().replace(/-/g, '').slice(0, 16)
      : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
  return `${prefix}_${rand}`;
}

function delay(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function mapEventTypeToStatus(type: PaymentWebhookEventType): PaymentIntentStatus {
  switch (type) {
    case 'payment.succeeded':
      return 'succeeded';
    case 'payment.failed':
      return 'failed';
    case 'payment.timed_out':
      return 'timed_out';
    default:
      return 'pending';
  }
}

function cloneIntent(intent: PaymentIntent): PaymentIntent {
  return {
    ...intent,
    webhookEventIds: [...intent.webhookEventIds],
  };
}

/**
 * In-memory tenant-isolated mock payment provider simulating:
 * - success
 * - failure
 * - pending (settles on poll or signed webhook)
 * - timeout
 * - duplicate_webhook (delivers same signed eventId twice and verifies idempotent dedupe)
 */
export class MockPaymentProvider implements PaymentProvider {
  readonly environment = 'mock' as const;
  readonly providerName: string;

  private readonly webhookSecret: string;
  private readonly latencyMs: number;
  private readonly defaultScenario: MockPaymentScenario;
  private readonly now: () => number;

  private readonly intents = new Map<string, PaymentIntent>();
  private readonly idempotencyIndex = new Map<string, string>();
  private readonly scenarioByIntent = new Map<string, MockPaymentScenario>();
  private readonly webhookLog: PaymentWebhookEvent[] = [];

  constructor(options?: MockProviderOptions) {
    this.providerName = options?.providerName ?? 'Mock POS Gateway';
    this.webhookSecret = options?.webhookSigningSecret ?? DEFAULT_MOCK_WEBHOOK_SECRET;
    this.latencyMs = options?.latencyMs ?? 0;
    this.defaultScenario = options?.defaultScenario ?? 'success';
    this.now = options?.now ?? (() => Date.now());
  }

  private assertOwner(intentId: string, storeId: string): PaymentIntent {
    const intent = this.intents.get(intentId);
    if (!intent) {
      throw new Error(`Payment intent "${intentId}" was not found.`);
    }
    if (!storeId || intent.storeId !== storeId) {
      throw new Error('Cross-tenant payment intent access blocked.');
    }
    return intent;
  }

  async buildSignedWebhookEvent(params: {
    intent: PaymentIntent;
    type: PaymentWebhookEventType;
    eventId?: string;
    providerTxId?: string;
    failureReason?: string;
    timestampMs?: number;
  }): Promise<PaymentWebhookEvent> {
    const timestampMs = params.timestampMs ?? this.now();
    const payload = {
      eventId: params.eventId ?? generateId('wh'),
      type: params.type,
      storeId: params.intent.storeId,
      intentId: params.intent.id,
      providerTxId: params.providerTxId ?? params.intent.providerTxId,
      amount: params.intent.amount,
      currency: params.intent.currency,
      failureReason: params.failureReason,
      occurredAtMs: timestampMs,
    };
    const rawBody = JSON.stringify(payload);
    const signature = await signWebhookPayload(rawBody, timestampMs, this.webhookSecret);
    return { payload, rawBody, signature, timestampMs };
  }

  getWebhookLog(storeId?: string): PaymentWebhookEvent[] {
    if (!storeId) return [...this.webhookLog];
    return this.webhookLog.filter((e) => e.payload.storeId === storeId);
  }

  async createPaymentIntent(input: CreatePaymentIntentInput): Promise<PaymentIntent> {
    if (!input.storeId.trim()) {
      throw new Error('storeId is required to create a payment intent.');
    }
    if (!input.idempotencyKey.trim()) {
      throw new Error('idempotencyKey is required for safe payment retries.');
    }
    if (!Number.isFinite(input.amount) || input.amount <= 0) {
      throw new Error('Payment amount must be greater than zero.');
    }

    const idemKey = `${input.storeId}:${input.idempotencyKey}`;
    const existingId = this.idempotencyIndex.get(idemKey);
    if (existingId) {
      const existing = this.intents.get(existingId);
      if (existing) {
        if (existing.amount !== Math.round(input.amount) || existing.currency !== input.currency) {
          throw new Error('Idempotency key conflict: amount or currency changed.');
        }
        // Retry on a timed_out intent advances attemptCount using same intent ID
        if (existing.status === 'timed_out' && input.mockScenario && input.mockScenario !== 'timeout') {
          return this.runScenarioOnIntent(existing, input.mockScenario);
        }
        return cloneIntent(existing);
      }
    }

    const nowMs = this.now();
    const scenario = input.mockScenario ?? this.defaultScenario;
    const intent: PaymentIntent = {
      id: generateId('pi_mock'),
      storeId: input.storeId,
      invoiceRef: input.invoiceRef,
      idempotencyKey: input.idempotencyKey,
      method: input.method,
      amount: Math.round(input.amount),
      currency: input.currency,
      status: 'created',
      environment: 'mock',
      providerName: this.providerName,
      qrPayload: `MOCKPAY://${input.method.toUpperCase()}/${input.invoiceRef}/${Math.round(input.amount)}/${input.currency}`,
      webhookEventIds: [],
      duplicateWebhooksIgnored: 0,
      attemptCount: 0,
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
      expiresAtMs: nowMs + INTENT_TTL_MS,
    };

    this.intents.set(intent.id, intent);
    this.idempotencyIndex.set(idemKey, intent.id);
    this.scenarioByIntent.set(intent.id, scenario);

    return this.runScenarioOnIntent(intent, scenario, input.timeoutMs);
  }

  private async runScenarioOnIntent(
    intent: PaymentIntent,
    scenario: MockPaymentScenario,
    timeoutMs?: number,
  ): Promise<PaymentIntent> {
    intent.attemptCount += 1;
    intent.updatedAtMs = this.now();
    this.scenarioByIntent.set(intent.id, scenario);

    if (scenario === 'timeout') {
      const waitMs = Math.min(this.latencyMs, timeoutMs ?? 50);
      await delay(waitMs);
      intent.status = 'timed_out';
      intent.failureReason = `Gateway did not respond within ${timeoutMs ?? 15000}ms. Safe to check status or retry with the same idempotency key.`;
      intent.updatedAtMs = this.now();
      return cloneIntent(intent);
    }

    await delay(this.latencyMs);

    if (scenario === 'failure') {
      const ev = await this.buildSignedWebhookEvent({
        intent,
        type: 'payment.failed',
        failureReason: 'Mock gateway decline: insufficient funds or customer rejected.',
      });
      await this.handleWebhook(ev);
      return cloneIntent(intent);
    }

    if (scenario === 'pending') {
      intent.status = 'pending';
      intent.failureReason = undefined;
      intent.updatedAtMs = this.now();
      return cloneIntent(intent);
    }

    if (scenario === 'duplicate_webhook') {
      const txId = generateId('tx_mock');
      const sharedEventId = generateId('wh_dup');
      const ev1 = await this.buildSignedWebhookEvent({
        intent,
        type: 'payment.succeeded',
        eventId: sharedEventId,
        providerTxId: txId,
      });
      // Simulate duplicate delivery of the exact same webhook eventId
      await this.handleWebhook(ev1);
      await this.handleWebhook(ev1);
      return cloneIntent(intent);
    }

    // Default: success
    const txId = generateId('tx_mock');
    const ev = await this.buildSignedWebhookEvent({
      intent,
      type: 'payment.succeeded',
      providerTxId: txId,
    });
    await this.handleWebhook(ev);
    return cloneIntent(intent);
  }

  async getPaymentStatus(intentId: string, storeId: string): Promise<PaymentIntent> {
    const intent = this.assertOwner(intentId, storeId);
    return cloneIntent(intent);
  }

  async pollPendingIntent(intentId: string, storeId: string): Promise<PaymentIntent> {
    const intent = this.assertOwner(intentId, storeId);
    if (intent.status === 'pending' && this.now() > intent.expiresAtMs) {
      intent.status = 'timed_out';
      intent.failureReason = 'Payment session expired before confirmation.';
      intent.updatedAtMs = this.now();
    }
    return cloneIntent(intent);
  }

  /**
   * Simulates an asynchronous provider callback settling a pending mock intent.
   */
  async simulateAsyncSettlement(
    intentId: string,
    storeId: string,
    outcome: 'succeeded' | 'failed' | 'timed_out',
    failureReason?: string,
  ): Promise<WebhookProcessResult> {
    const intent = this.assertOwner(intentId, storeId);
    const type: PaymentWebhookEventType =
      outcome === 'succeeded'
        ? 'payment.succeeded'
        : outcome === 'failed'
          ? 'payment.failed'
          : 'payment.timed_out';
    const ev = await this.buildSignedWebhookEvent({
      intent,
      type,
      providerTxId: outcome === 'succeeded' ? generateId('tx_mock') : undefined,
      failureReason:
        failureReason ??
        (outcome === 'failed' ? 'Customer cancelled payment in wallet app.' : undefined),
    });
    return this.handleWebhook(ev);
  }

  async cancelPaymentIntent(
    intentId: string,
    storeId: string,
    reason?: string,
  ): Promise<PaymentIntent> {
    const intent = this.assertOwner(intentId, storeId);
    if (intent.status === 'succeeded' || intent.status === 'refunded') {
      throw new Error('Cannot cancel an already settled payment.');
    }
    intent.status = 'cancelled';
    intent.failureReason = reason ?? 'Cancelled by cashier.';
    intent.updatedAtMs = this.now();
    return cloneIntent(intent);
  }

  async handleWebhook(event: PaymentWebhookEvent): Promise<WebhookProcessResult> {
    const check = await verifyWebhookSignature({
      rawBody: event.rawBody,
      timestampMs: event.timestampMs,
      signature: event.signature,
      secret: this.webhookSecret,
      nowMs: this.now(),
    });
    if (!check.valid) {
      return {
        accepted: false,
        duplicate: false,
        signatureValid: false,
        status: 'rejected',
        reason: check.reason,
      };
    }

    let parsed: PaymentWebhookEvent['payload'];
    try {
      parsed = JSON.parse(event.rawBody) as PaymentWebhookEvent['payload'];
    } catch {
      return {
        accepted: false,
        duplicate: false,
        signatureValid: true,
        status: 'rejected',
        reason: 'Malformed webhook JSON payload.',
      };
    }

    const intent = this.intents.get(parsed.intentId);
    if (!intent) {
      return {
        accepted: false,
        duplicate: false,
        signatureValid: true,
        status: 'rejected',
        reason: `Unknown payment intent "${parsed.intentId}".`,
      };
    }

    if (intent.storeId !== parsed.storeId) {
      return {
        accepted: false,
        duplicate: false,
        signatureValid: true,
        status: 'rejected',
        reason: 'Webhook storeId mismatch (cross-tenant callback rejected).',
      };
    }

    if (intent.amount !== parsed.amount || intent.currency !== parsed.currency) {
      return {
        accepted: false,
        duplicate: false,
        signatureValid: true,
        status: 'rejected',
        reason: 'Webhook amount or currency mismatch.',
      };
    }

    // Strict eventId idempotency deduplication
    if (intent.webhookEventIds.includes(parsed.eventId)) {
      intent.duplicateWebhooksIgnored += 1;
      intent.updatedAtMs = this.now();
      return {
        accepted: true,
        duplicate: true,
        signatureValid: true,
        status: intent.status,
        reason: `Duplicate webhook event "${parsed.eventId}" safely ignored.`,
        intent: cloneIntent(intent),
      };
    }

    // Never allow a late failure/timeout webhook to downgrade an already succeeded/refunded payment
    const nextStatus = mapEventTypeToStatus(parsed.type);
    if (
      (intent.status === 'succeeded' || intent.status === 'refunded') &&
      nextStatus !== 'succeeded'
    ) {
      intent.webhookEventIds.push(parsed.eventId);
      intent.updatedAtMs = this.now();
      this.webhookLog.push(event);
      return {
        accepted: true,
        duplicate: false,
        signatureValid: true,
        status: intent.status,
        reason: 'Ignored stale non-success webhook on already settled payment.',
        intent: cloneIntent(intent),
      };
    }

    intent.status = nextStatus;
    intent.providerTxId = parsed.providerTxId ?? intent.providerTxId;
    intent.failureReason = nextStatus === 'succeeded' ? undefined : parsed.failureReason;
    intent.webhookEventIds.push(parsed.eventId);
    intent.updatedAtMs = this.now();
    this.webhookLog.push(event);

    return {
      accepted: true,
      duplicate: false,
      signatureValid: true,
      status: intent.status,
      intent: cloneIntent(intent),
    };
  }

  async refundPayment(input: PaymentRefundInput): Promise<PaymentRefundResult> {
    const intent = this.assertOwner(input.intentId, input.storeId);
    if (intent.status !== 'succeeded') {
      return {
        ok: false,
        status: 'failed',
        reason: `Cannot refund payment in status "${intent.status}".`,
      };
    }
    if (input.amount <= 0 || input.amount > intent.amount) {
      return {
        ok: false,
        status: 'failed',
        reason: 'Refund amount exceeds captured payment amount.',
      };
    }
    intent.status = 'refunded';
    intent.updatedAtMs = this.now();
    return {
      ok: true,
      refundTxId: generateId('rf_mock'),
      status: 'refunded',
    };
  }
}
