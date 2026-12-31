export function createRateLimiter({ windowMs = 60_000, maxRequests = 60, now = Date.now, maxKeys = 10_000 } = {}) {
  if (!Number.isSafeInteger(windowMs) || windowMs < 1 ||
      !Number.isSafeInteger(maxRequests) || maxRequests < 1 ||
      !Number.isSafeInteger(maxKeys) || maxKeys < 1) {
    throw new TypeError("Rate limiter settings must be positive safe integers.");
  }
  const buckets = new Map();

  function prune(timestamp) {
    for (const [key, bucket] of buckets) {
      if (bucket.resetAt <= timestamp) buckets.delete(key);
    }
    while (buckets.size > maxKeys) {
      const oldest = buckets.keys().next().value;
      if (oldest === undefined) break;
      buckets.delete(oldest);
    }
  }

  return {
    consume(key) {
      if (typeof key !== "string" || key.length === 0 || key.length > 256) {
        throw new TypeError("A bounded rate-limit key is required.");
      }
      const timestamp = now();
      prune(timestamp);
      let bucket = buckets.get(key);
      if (!bucket || bucket.resetAt <= timestamp) {
        while (buckets.size >= maxKeys) {
          const oldest = buckets.keys().next().value;
          if (oldest === undefined) break;
          buckets.delete(oldest);
        }
        bucket = { count: 0, resetAt: timestamp + windowMs };
        buckets.set(key, bucket);
      }
      bucket.count += 1;
      return {
        allowed: bucket.count <= maxRequests,
        remaining: Math.max(0, maxRequests - bucket.count),
        retryAfterMs: Math.max(0, bucket.resetAt - timestamp),
      };
    },
    get size() { return buckets.size; },
  };
}
