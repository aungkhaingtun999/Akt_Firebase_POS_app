import { DEFAULT_PAYMENT_TIMEOUT_MS, validatePaymentConfig } from './config';
import { verifyWebhookSignature } from './webhookCrypto';
import type {
  CreatePaymentIntentInput,
  PaymentIntent,
  PaymentProvider,
  PaymentProviderConfig,
  PaymentRefundInput,
  PaymentRefundResult,
  PaymentWebhookEvent,
  WebhookProcessResult,
} from './types';

/**
 * Real HTTP payment integration adapter for `sandbox` and `production` environments.
 * Talks exclusively to a server-side proxy (`apiBaseUrl`) so merchant API keys and
 * webhook signing secrets never touch browser code.
 */
export class GatewayPaymentProvider implements PaymentProvider {
  readonly environment: 'sandbox' | 'production';
  readonly providerName: string;

  private readonly apiBaseUrl: string;
  private readonly timeoutMs: number;
  private readonly webhookSigningSecret?: string;
  private readonly getAuthToken?: () => Promise<string | null>;
  private readonly fetchImpl: typeof fetch;
  private readonly seenWebhookIds = new Set<string>();

  constructor(
    config: PaymentProviderConfig,
    options?: { fetchImpl?: typeof fetch },
  ) {
    if (config.environment !== 'sandbox' && config.environment !== 'production') {
      throw new Error('GatewayPaymentProvider requires environment "sandbox" or "production".');
    }
    const validation = validatePaymentConfig(config);
    if (!validation.valid) {
      throw new Error(validation.error);
    }
    this.environment = config.environment;
    this.providerName = config.providerName;
    this.apiBaseUrl = (config.apiBaseUrl ?? '').replace(/\/+$/, '');
    this.timeoutMs = config.timeoutMs ?? DEFAULT_PAYMENT_TIMEOUT_MS;
    this.webhookSigningSecret = config.webhookSigningSecret;
    this.getAuthToken = config.getAuthToken;
    this.fetchImpl = options?.fetchImpl ?? fetch;
  }

  private async requestJson<T>(
    path: string,
    init: {
      method: 'GET' | 'POST';
      idempotencyKey?: string;
      body?: Record<string, unknown>;
      timeoutMs?: number;
    },
  ): Promise<{ ok: true; data: T } | { ok: false; timedOut: boolean; status: number; error: string }> {
    const controller = new AbortController();
    const budgetMs = init.timeoutMs ?? this.timeoutMs;
    const timer = setTimeout(() => controller.abort(), budgetMs);

    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'X-Payment-Env': this.environment,
      };
      if (init.idempotencyKey) {
        headers['Idempotency-Key'] = init.idempotencyKey;
      }
      if (this.getAuthToken) {
        const token = await this.getAuthToken();
        if (token) {
          headers.Authorization = `Bearer ${token}`;
        }
      }

      const res = await this.fetchImpl(`${this.apiBaseUrl}${path}`, {
        method: init.method,
        headers,
        body: init.body ? JSON.stringify(init.body) : undefined,
        signal: controller.signal,
      });

      const text = await res.text();
      let parsed: unknown = null;
      try {
        parsed = text ? JSON.parse(text) : null;
      } catch {
        parsed = null;
      }

      if (!res.ok) {
        const msg =
          parsed && typeof parsed === 'object' && 'error' in parsed
            ? String((parsed as { error?: unknown }).error)
            : `Gateway HTTP ${res.status}`;
        return { ok: false, timedOut: false, status: res.status, error: msg };
      }

      return { ok: true, data: parsed as T };
    } catch (err) {
      const isAbort =
        err instanceof Error && (err.name === 'AbortError' || /abort|timeout/i.test(err.message));
      return {
        ok: false,
        timedOut: isAbort,
        status: isAbort ? 408 : 0,
        error: isAbort
          ? `Payment gateway timed out after ${budgetMs}ms.`
          : err instanceof Error
            ? err.message
            : 'Network error contacting payment gateway.',
      };
    } finally {
      clearTimeout(timer);
    }
  }

  private assertValidIntent(raw: PaymentIntent, expectedStoreId: string, expectedAmount?: number, expectedCurrency?: string): PaymentIntent {
    if (!raw || typeof raw.id !== 'string') {
      throw new Error('Gateway returned an invalid payment intent response.');
    }
    if (raw.storeId !== expectedStoreId) {
      throw new Error('Gateway storeId mismatch — refusing cross-tenant payment response.');
    }
    if (expectedAmount !== undefined && Math.round(raw.amount) !== Math.round(expectedAmount)) {
      throw new Error('Gateway amount mismatch — refusing tampered charge response.');
    }
    if (expectedCurrency !== undefined && raw.currency !== expectedCurrency) {
      throw new Error('Gateway currency mismatch — refusing tampered charge response.');
    }
    return {
      ...raw,
      environment: this.environment,
      providerName: raw.providerName || this.providerName,
      webhookEventIds: Array.isArray(raw.webhookEventIds) ? raw.webhookEventIds : [],
      duplicateWebhooksIgnored: Number(raw.duplicateWebhooksIgnored ?? 0),
      attemptCount: Number(raw.attemptCount ?? 1),
    };
  }

  async createPaymentIntent(input: CreatePaymentIntentInput): Promise<PaymentIntent> {
    const nowMs = Date.now();
    const res = await this.requestJson<PaymentIntent>('/intents', {
      method: 'POST',
      idempotencyKey: input.idempotencyKey,
      timeoutMs: input.timeoutMs,
      body: {
        storeId: input.storeId,
        invoiceRef: input.invoiceRef,
        idempotencyKey: input.idempotencyKey,
        method: input.method,
        amount: Math.round(input.amount),
        currency: input.currency,
        customerName: input.customerName,
        note: input.note,
        environment: this.environment,
      },
    });

    if (!res.ok) {
      return {
        id: `pending_${input.idempotencyKey.slice(0, 16)}`,
        storeId: input.storeId,
        invoiceRef: input.invoiceRef,
        idempotencyKey: input.idempotencyKey,
        method: input.method,
        amount: Math.round(input.amount),
        currency: input.currency,
        status: res.timedOut ? 'timed_out' : 'failed',
        environment: this.environment,
        providerName: this.providerName,
        failureReason: res.error,
        webhookEventIds: [],
        duplicateWebhooksIgnored: 0,
        attemptCount: 1,
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
        expiresAtMs: nowMs + 15 * 60_000,
      };
    }

    return this.assertValidIntent(res.data, input.storeId, input.amount, input.currency);
  }

  async getPaymentStatus(intentId: string, storeId: string): Promise<PaymentIntent> {
    const res = await this.requestJson<PaymentIntent>(
      `/intents/${encodeURIComponent(intentId)}?storeId=${encodeURIComponent(storeId)}`,
      { method: 'GET' },
    );
    if (!res.ok) {
      throw new Error(res.error);
    }
    return this.assertValidIntent(res.data, storeId);
  }

  async pollPendingIntent(intentId: string, storeId: string): Promise<PaymentIntent> {
    return this.getPaymentStatus(intentId, storeId);
  }

  async cancelPaymentIntent(
    intentId: string,
    storeId: string,
    reason?: string,
  ): Promise<PaymentIntent> {
    const res = await this.requestJson<PaymentIntent>(
      `/intents/${encodeURIComponent(intentId)}/cancel`,
      {
        method: 'POST',
        body: { storeId, reason },
      },
    );
    if (!res.ok) {
      throw new Error(res.error);
    }
    return this.assertValidIntent(res.data, storeId);
  }

  async handleWebhook(event: PaymentWebhookEvent): Promise<WebhookProcessResult> {
    if (this.webhookSigningSecret) {
      const check = await verifyWebhookSignature({
        rawBody: event.rawBody,
        timestampMs: event.timestampMs,
        signature: event.signature,
        secret: this.webhookSigningSecret,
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
    }

    if (this.seenWebhookIds.has(event.payload.eventId)) {
      return {
        accepted: true,
        duplicate: true,
        signatureValid: true,
        status: 'pending',
        reason: `Duplicate webhook event "${event.payload.eventId}" safely ignored.`,
      };
    }

    const res = await this.requestJson<WebhookProcessResult>('/webhooks', {
      method: 'POST',
      body: {
        rawBody: event.rawBody,
        signature: event.signature,
        timestampMs: event.timestampMs,
      },
    });
    if (!res.ok) {
      return {
        accepted: false,
        duplicate: false,
        signatureValid: false,
        status: 'rejected',
        reason: res.error,
      };
    }
    if (res.data.accepted) {
      this.seenWebhookIds.add(event.payload.eventId);
    }
    return res.data;
  }

  async refundPayment(input: PaymentRefundInput): Promise<PaymentRefundResult> {
    const res = await this.requestJson<PaymentRefundResult>('/refunds', {
      method: 'POST',
      idempotencyKey: input.idempotencyKey,
      body: { ...input, environment: this.environment },
    });
    if (!res.ok) {
      return {
        ok: false,
        status: res.timedOut ? 'pending' : 'failed',
        reason: res.error,
      };
    }
    return res.data;
  }
}
