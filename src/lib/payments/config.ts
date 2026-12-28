import type { PaymentEnvironment, PaymentProviderConfig } from './types';

export const DEFAULT_PAYMENT_TIMEOUT_MS = 15_000;

function normalizeEnv(raw: unknown): PaymentEnvironment {
  const v = String(raw ?? 'mock').trim().toLowerCase();
  if (v === 'production' || v === 'prod') return 'production';
  if (v === 'sandbox' || v === 'staging' || v === 'test') return 'sandbox';
  return 'mock';
}

function readViteEnv(key: string): string {
  try {
    const metaEnv = (import.meta as unknown as { env?: Record<string, unknown> }).env;
    const fromVite = metaEnv?.[key];
    if (typeof fromVite === 'string') return fromVite.trim();
  } catch {
    // ignore in Node test runner
  }
  if (typeof process !== 'undefined' && process.env && typeof process.env[key] === 'string') {
    return (process.env[key] ?? '').trim();
  }
  return '';
}

/**
 * Resolves payment provider config from environment variables (or explicit override).
 * Secrets/API keys are NEVER read in browser code; only non-secret environment mode
 * and server-side proxy base URL are configured client-side.
 */
export function resolvePaymentConfig(
  override?: Partial<PaymentProviderConfig>,
): PaymentProviderConfig {
  const environment = override?.environment ?? normalizeEnv(readViteEnv('VITE_PAYMENT_ENV') || 'mock');
  const providerName =
    override?.providerName?.trim() ||
    readViteEnv('VITE_PAYMENT_PROVIDER_NAME') ||
    (environment === 'mock' ? 'Mock POS Gateway' : 'External Payment Gateway');
  const apiBaseUrl =
    override?.apiBaseUrl?.trim() ||
    readViteEnv('VITE_PAYMENT_API_BASE_URL') ||
    undefined;
  const timeoutMs =
    typeof override?.timeoutMs === 'number' && override.timeoutMs > 0
      ? override.timeoutMs
      : DEFAULT_PAYMENT_TIMEOUT_MS;

  return {
    environment,
    providerName,
    apiBaseUrl,
    timeoutMs,
    webhookSigningSecret: override?.webhookSigningSecret,
    getAuthToken: override?.getAuthToken,
  };
}

/**
 * Fails closed if sandbox/production mode is selected without a valid server-side proxy URL.
 */
export function validatePaymentConfig(config: PaymentProviderConfig): {
  valid: boolean;
  error?: string;
} {
  if (config.environment === 'mock') {
    return { valid: true };
  }
  if (!config.apiBaseUrl) {
    return {
      valid: false,
      error: `Payment mode "${config.environment}" requires VITE_PAYMENT_API_BASE_URL pointing to your server-side payment proxy endpoint.`,
    };
  }
  const trimmed = config.apiBaseUrl.trim();
  const isRelativeApi = trimmed.startsWith('/api/');
  let isHttp = false;
  let isHttps = false;
  try {
    const parsed = new URL(trimmed);
    isHttp = parsed.protocol === 'http:';
    isHttps = parsed.protocol === 'https:';
  } catch {
    if (!isRelativeApi) {
      return {
        valid: false,
        error: `Invalid payment API base URL: "${trimmed}". Use https://... or a relative /api/... proxy path.`,
      };
    }
  }
  if (config.environment === 'production' && !isRelativeApi && !isHttps) {
    return {
      valid: false,
      error: 'Production payment gateway URL must use HTTPS (or a same-origin /api/... proxy).',
    };
  }
  if (config.environment === 'sandbox' && !isRelativeApi && !isHttps && !isHttp) {
    return {
      valid: false,
      error: 'Sandbox payment gateway URL must use http://, https://, or /api/...',
    };
  }
  return { valid: true };
}
