import type { CurrencyCode, SinglePaymentMethod } from '../../types/erp';

export type PaymentEnvironment = 'mock' | 'sandbox' | 'production';

export type PaymentIntentStatus =
  | 'created'
  | 'pending'
  | 'succeeded'
  | 'failed'
  | 'timed_out'
  | 'cancelled'
  | 'refunded';

export type MockPaymentScenario =
  | 'success'
  | 'failure'
  | 'pending'
  | 'timeout'
  | 'duplicate_webhook';

export interface PaymentProviderConfig {
  environment: PaymentEnvironment;
  providerName: string;
  /** Server-side proxy URL (required for sandbox and production). */
  apiBaseUrl?: string;
  /** Timeout budget in milliseconds before returning timed_out. */
  timeoutMs?: number;
  /** Optional webhook signing secret (used in tests/mock or server-side verification only). */
  webhookSigningSecret?: string;
  /** Optional bearer token provider for authenticated proxy calls. */
  getAuthToken?: () => Promise<string | null>;
}

export interface CreatePaymentIntentInput {
  storeId: string;
  invoiceRef: string;
  idempotencyKey: string;
  method: SinglePaymentMethod;
  amount: number;
  currency: CurrencyCode;
  customerName?: string;
  note?: string;
  /** Used only by MockPaymentProvider to simulate scenarios. */
  mockScenario?: MockPaymentScenario;
  /** Optional per-call timeout override in ms. */
  timeoutMs?: number;
}

export interface PaymentIntent {
  id: string;
  storeId: string;
  invoiceRef: string;
  idempotencyKey: string;
  method: SinglePaymentMethod;
  amount: number;
  currency: CurrencyCode;
  status: PaymentIntentStatus;
  environment: PaymentEnvironment;
  providerName: string;
  providerTxId?: string;
  failureReason?: string;
  qrPayload?: string;
  webhookEventIds: string[];
  duplicateWebhooksIgnored: number;
  attemptCount: number;
  createdAtMs: number;
  updatedAtMs: number;
  expiresAtMs: number;
}

export type PaymentWebhookEventType =
  | 'payment.succeeded'
  | 'payment.failed'
  | 'payment.pending'
  | 'payment.timed_out';

export interface PaymentWebhookPayload {
  eventId: string;
  type: PaymentWebhookEventType;
  storeId: string;
  intentId: string;
  providerTxId?: string;
  amount: number;
  currency: CurrencyCode;
  failureReason?: string;
  occurredAtMs: number;
}

export interface PaymentWebhookEvent {
  payload: PaymentWebhookPayload;
  rawBody: string;
  signature: string;
  timestampMs: number;
}

export interface WebhookProcessResult {
  accepted: boolean;
  duplicate: boolean;
  signatureValid: boolean;
  status: PaymentIntentStatus | 'rejected';
  reason?: string;
  intent?: PaymentIntent;
}

export interface PaymentRefundInput {
  storeId: string;
  intentId: string;
  idempotencyKey: string;
  amount: number;
  currency: CurrencyCode;
  reason?: string;
}

export interface PaymentRefundResult {
  ok: boolean;
  refundTxId?: string;
  status: 'refunded' | 'pending' | 'failed';
  reason?: string;
}

export interface PaymentProvider {
  readonly environment: PaymentEnvironment;
  readonly providerName: string;
  createPaymentIntent(input: CreatePaymentIntentInput): Promise<PaymentIntent>;
  getPaymentStatus(intentId: string, storeId: string): Promise<PaymentIntent>;
  pollPendingIntent(intentId: string, storeId: string): Promise<PaymentIntent>;
  cancelPaymentIntent(intentId: string, storeId: string, reason?: string): Promise<PaymentIntent>;
  handleWebhook(event: PaymentWebhookEvent): Promise<WebhookProcessResult>;
  refundPayment(input: PaymentRefundInput): Promise<PaymentRefundResult>;
}
