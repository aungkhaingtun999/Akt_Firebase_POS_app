#!/usr/bin/env node
/**
 * Standalone HTTP Concurrency Load Tester for Akt_A_SS ERP & POS
 * Zero external dependencies — uses built-in Node.js fetch (Node 18+).
 *
 * Usage:
 *   node scripts/load-test.mjs http://127.0.0.1:47820/api/lan/ping -c 50 -n 500
 *   node scripts/load-test.mjs http://127.0.0.1:3000 -c 100 -n 1000
 */

const args = process.argv.slice(2);
const targetUrl = args.find((a) => !a.startsWith('-')) || 'http://127.0.0.1:47820/api/lan/ping';

function readFlag(flag, fallback) {
  const idx = args.indexOf(flag);
  if (idx >= 0 && args[idx + 1]) {
    const n = Number(args[idx + 1]);
    if (Number.isFinite(n) && n > 0) return Math.floor(n);
  }
  return fallback;
}

const concurrency = Math.min(500, readFlag('-c', 50));
const totalRequests = Math.min(50000, readFlag('-n', 500));

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[idx] * 10) / 10;
}

async function main() {
  let parsed;
  try {
    parsed = new URL(targetUrl);
  } catch {
    console.error(`Invalid URL: ${targetUrl}`);
    process.exit(1);
  }

  console.log(`\nLoad testing ${parsed.toString()}`);
  console.log(`Concurrency: ${concurrency} | Total requests: ${totalRequests}\n`);

  let nextIdx = 0;
  let ok2xx = 0;
  let rateLimited429 = 0;
  let errors5xxOrNet = 0;
  let other = 0;
  const latencies = [];
  const started = performance.now();

  const workers = Array.from({ length: Math.min(concurrency, totalRequests) }, async () => {
    while (nextIdx < totalRequests) {
      nextIdx += 1;
      const t0 = performance.now();
      try {
        const res = await fetch(parsed, {
          method: 'GET',
          signal: AbortSignal.timeout(10000),
        });
        if (res.status >= 200 && res.status < 300) ok2xx += 1;
        else if (res.status === 429) rateLimited429 += 1;
        else if (res.status >= 500) errors5xxOrNet += 1;
        else other += 1;
        await res.arrayBuffer();
      } catch {
        errors5xxOrNet += 1;
      } finally {
        latencies.push(performance.now() - t0);
      }
    }
  });

  await Promise.all(workers);
  const elapsedMs = Math.max(1, Math.round(performance.now() - started));
  latencies.sort((a, b) => a - b);

  console.log('--- Results ---');
  console.log(`Duration:        ${elapsedMs} ms`);
  console.log(`Throughput:      ${Math.round((totalRequests / elapsedMs) * 1000)} req/s`);
  console.log(`2xx OK:          ${ok2xx}`);
  console.log(`429 RateLimit:   ${rateLimited429}`);
  console.log(`Other status:    ${other}`);
  console.log(`5xx / Network:   ${errors5xxOrNet}`);
  console.log(`Latency P50:     ${percentile(latencies, 50)} ms`);
  console.log(`Latency P95:     ${percentile(latencies, 95)} ms`);
  console.log(`Latency P99:     ${percentile(latencies, 99)} ms\n`);

  if (errors5xxOrNet > 0) {
    process.exitCode = 1;
  }
}

void main();
