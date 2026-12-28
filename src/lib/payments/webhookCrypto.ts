const MAX_WEBHOOK_AGE_MS = 5 * 60_000; // 5 minutes replay protection window

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function constantTimeEquals(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export async function signWebhookPayload(
  rawBody: string,
  timestampMs: number,
  secret: string,
): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const message = `${timestampMs}.${rawBody}`;
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(message));
  return bytesToHex(new Uint8Array(sig));
}

export async function verifyWebhookSignature(params: {
  rawBody: string;
  timestampMs: number;
  signature: string;
  secret: string;
  nowMs?: number;
  maxAgeMs?: number;
}): Promise<{ valid: boolean; reason?: string }> {
  const {
    rawBody,
    timestampMs,
    signature,
    secret,
    nowMs = Date.now(),
    maxAgeMs = MAX_WEBHOOK_AGE_MS,
  } = params;

  if (!secret || !signature || !Number.isFinite(timestampMs)) {
    return { valid: false, reason: 'Missing webhook signature metadata.' };
  }
  if (Math.abs(nowMs - timestampMs) > maxAgeMs) {
    return { valid: false, reason: 'Webhook timestamp outside allowed replay window.' };
  }
  const expected = await signWebhookPayload(rawBody, timestampMs, secret);
  if (!constantTimeEquals(expected, signature.trim().toLowerCase())) {
    return { valid: false, reason: 'Invalid webhook HMAC-SHA256 signature.' };
  }
  return { valid: true };
}
