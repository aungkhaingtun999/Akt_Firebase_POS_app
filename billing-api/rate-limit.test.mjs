import test from "node:test";
import assert from "node:assert/strict";
import { createRateLimiter } from "./rate-limit.mjs";

test("per-user fixed window rejects requests above the configured limit", () => {
  let now = 1_000;
  const limiter = createRateLimiter({ windowMs: 10_000, maxRequests: 2, now: () => now });
  assert.equal(limiter.consume("uid-1").allowed, true);
  assert.equal(limiter.consume("uid-1").allowed, true);
  assert.equal(limiter.consume("uid-1").allowed, false);
  assert.equal(limiter.consume("uid-2").allowed, true);
  now += 10_000;
  assert.equal(limiter.consume("uid-1").allowed, true);
});

test("rate limiter bounds keys and rejects invalid keys or settings", () => {
  const limiter = createRateLimiter({ maxRequests: 1, maxKeys: 2 });
  limiter.consume("a");
  limiter.consume("b");
  limiter.consume("c");
  assert.ok(limiter.size <= 2);
  assert.throws(() => limiter.consume(""), TypeError);
  assert.throws(() => createRateLimiter({ maxRequests: 0 }), TypeError);
});
