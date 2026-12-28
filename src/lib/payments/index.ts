import { resolvePaymentConfig, validatePaymentConfig } from './config';
import { GatewayPaymentProvider } from './gatewayProvider';
import { MockPaymentProvider } from './mockProvider';
import type { PaymentProvider, PaymentProviderConfig } from './types';

export * from './types';
export { DEFAULT_PAYMENT_TIMEOUT_MS, resolvePaymentConfig, validatePaymentConfig } from './config';
export { MockPaymentProvider } from './mockProvider';
export { GatewayPaymentProvider } from './gatewayProvider';
export { signWebhookPayload, verifyWebhookSignature } from './webhookCrypto';

/**
 * Factory switching cleanly between `mock`, `sandbox`, and `production` purely via config.
 */
export function createPaymentProvider(
  override?: Partial<PaymentProviderConfig>,
  options?: { fetchImpl?: typeof fetch },
): PaymentProvider {
  const config = resolvePaymentConfig(override);
  if (config.environment === 'mock') {
    return new MockPaymentProvider({
      providerName: config.providerName,
      webhookSigningSecret: config.webhookSigningSecret,
    });
  }
  const validation = validatePaymentConfig(config);
  if (!validation.valid) {
    throw new Error(validation.error);
  }
  return new GatewayPaymentProvider(
    {
      ...config,
      getAuthToken:
        config.getAuthToken ??
        (async () => {
          try {
            const { auth } = await import('../firebase');
            return auth.currentUser ? await auth.currentUser.getIdToken() : null;
          } catch {
            return null;
          }
        }),
    },
    options,
  );
}

let cachedProvider: PaymentProvider | null = null;
let cachedEnvKey = '';

export function getPaymentProvider(): PaymentProvider {
  const config = resolvePaymentConfig();
  const key = `${config.environment}|${config.providerName}|${config.apiBaseUrl ?? ''}`;
  if (!cachedProvider || cachedEnvKey !== key) {
    cachedProvider = createPaymentProvider(config);
    cachedEnvKey = key;
  }
  return cachedProvider;
}

export function resetPaymentProviderCache(): void {
  cachedProvider = null;
  cachedEnvKey = '';
}
