import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  aggregateSaleItemsByProduct,
  assertValidSaleTotals,
  buildSaleArtifactsFromLotMap,
} from '../src/lib/stock-allocation.ts';
import { retryWithBackoff, toSafeDocId, extractErrorCode } from '../src/lib/resilience.ts';
import type { FifoLot, Product } from '../src/types/erp.ts';

// ---------------------------------------------------------------------------
// 1. Minimal MVCC in-memory Firestore transaction simulator (rollback + retry)
// ---------------------------------------------------------------------------

interface DocEntry {
  data: Record<string, unknown>;
  rev: number;
}

class InMemoryFirestore {
  private docs = new Map<string, DocEntry>();
  failNextCommitWith: Error | null = null;

  setRaw(docPath: string, data: Record<string, unknown>) {
    const prev = this.docs.get(docPath);
    this.docs.set(docPath, { data: structuredClone(data), rev: (prev?.rev ?? 0) + 1 });
  }

  getRaw(docPath: string): Record<string, unknown> | undefined {
    const entry = this.docs.get(docPath);
    return entry ? structuredClone(entry.data) : undefined;
  }

  has(docPath: string): boolean {
    return this.docs.has(docPath);
  }

  listPrefix(prefix: string): Array<{ id: string; path: string; data: Record<string, unknown> }> {
    const out: Array<{ id: string; path: string; data: Record<string, unknown> }> = [];
    for (const [k, v] of this.docs.entries()) {
      if (k.startsWith(prefix)) {
        out.push({ id: k.slice(prefix.length), path: k, data: structuredClone(v.data) });
      }
    }
    return out;
  }

  async runTransaction<T>(fn: (tx: SimTx) => Promise<T>, maxAttempts = 5): Promise<T> {
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const reads = new Map<string, number>();
      const writes = new Map<string, { op: 'set' | 'update'; data: Record<string, unknown> }>();

      const tx: SimTx = {
        get: async (docPath: string) => {
          // Simulate async interleaving window so concurrent callers actually contend
          await Promise.resolve();
          const entry = this.docs.get(docPath);
          reads.set(docPath, entry?.rev ?? 0);
          return {
            exists: () => Boolean(entry),
            data: () => (entry ? structuredClone(entry.data) : undefined),
          };
        },
        set: (docPath: string, data: Record<string, unknown>) => {
          writes.set(docPath, { op: 'set', data: structuredClone(data) });
        },
        update: (docPath: string, patch: Record<string, unknown>) => {
          const base = this.docs.get(docPath)?.data;
          if (!base) throw new Error(`Cannot update missing document ${docPath}`);
          const prevStaged = writes.get(docPath)?.data ?? base;
          writes.set(docPath, { op: 'update', data: { ...structuredClone(prevStaged), ...structuredClone(patch) } });
        },
      };

      const result = await fn(tx);

      // Injected commit failure (e.g., permission-denied / network drop) must roll back 100%
      if (this.failNextCommitWith) {
        const err = this.failNextCommitWith;
        this.failNextCommitWith = null;
        throw err;
      }

      // Optimistic MVCC conflict detection: abort & retry if any read doc changed concurrently
      let conflicted = false;
      for (const [docPath, expectedRev] of reads.entries()) {
        const liveRev = this.docs.get(docPath)?.rev ?? 0;
        if (liveRev !== expectedRev) {
          conflicted = true;
          break;
        }
      }
      if (conflicted) {
        if (attempt === maxAttempts) {
          const abortErr = new Error('Transaction aborted due to concurrent contention.') as Error & { code: string };
          abortErr.code = 'aborted';
          throw abortErr;
        }
        continue;
      }

      // Atomic commit of all staged writes
      for (const [docPath, w] of writes.entries()) {
        this.setRaw(docPath, w.data);
      }
      return result;
    }
    throw new Error('Transaction exhausted retries.');
  }
}

interface SimTx {
  get(docPath: string): Promise<{ exists: () => boolean; data: () => Record<string, unknown> | undefined }>;
  set(docPath: string, data: Record<string, unknown>): void;
  update(docPath: string, patch: Record<string, unknown>): void;
}

interface SimCheckoutParams {
  storeId: string;
  warehouseId: string;
  idempotencyKey: string;
  cart: Array<{ product: Product; qty: number; unitPrice: number; discount: number }>;
  stockMethod: 'FIFO' | 'FEFO';
  orderDiscount?: number;
  taxRate?: number;
  todayIso?: string;
}

async function runSimCheckout(simDb: InMemoryFirestore, params: SimCheckoutParams) {
  const { storeId, warehouseId, idempotencyKey, cart, stockMethod, orderDiscount = 0, taxRate = 5, todayIso = '2026-12-25' } = params;
  const saleDocId = toSafeDocId(idempotencyKey, 'sale');
  const salePath = `stores/${storeId}/sales/${saleDocId}`;

  return simDb.runTransaction(async (tx) => {
    const existingSale = await tx.get(salePath);
    if (existingSale.exists()) {
      const data = existingSale.data()!;
      if (data.idempotencyKey !== idempotencyKey) {
        throw new Error('Idempotency key conflict: the sale document belongs to a different checkout request.');
      }
      return { id: saleDocId, idempotentReplay: true, sale: data };
    }

    const productIds = Array.from(new Set(cart.map((l) => l.product.id)));
    const productMap = new Map<string, Record<string, unknown>>();
    for (const pid of productIds) {
      const snap = await tx.get(`stores/${storeId}/products/${pid}`);
      if (!snap.exists()) throw new Error(`Product ${pid} missing`);
      productMap.set(pid, snap.data()!);
    }

    const allLotDocs = simDb.listPrefix(`stores/${storeId}/fifoLots/`);
    const lotTracker = new Map<string, { lot: FifoLot; remaining: number }>();
    const driftWarnings: string[] = [];

    for (const pid of productIds) {
      let aggregateLotStock = 0;
      for (const lotDoc of allLotDocs) {
        if (lotDoc.data.productId !== pid) continue;
        const snap = await tx.get(lotDoc.path);
        if (!snap.exists()) continue;
        const d = snap.data()!;
        const rem = Number(d.qtyRemaining);
        aggregateLotStock += rem;
        if (rem > 0) {
          lotTracker.set(lotDoc.id, { lot: { ...(d as unknown as FifoLot), id: lotDoc.id }, remaining: rem });
        }
      }
      const pStock = Number(productMap.get(pid)!.stock);
      if (Math.abs(aggregateLotStock - pStock) > 0.000001) {
        driftWarnings.push(`${pid}: product ${pStock} vs lots ${aggregateLotStock}`);
      }
    }

    const alloc = buildSaleArtifactsFromLotMap({
      cart,
      lotTracker,
      stockMethod,
      warehouseId,
      allowEstimatedCogs: false,
      todayIso,
    });

    const discountAmount = Math.min(alloc.subtotal, Math.max(0, Math.round(orderDiscount)));
    const taxAmount = Math.round((alloc.subtotal - discountAmount) * (taxRate / 100));
    const total = alloc.subtotal - discountAmount + taxAmount;
    const totalCogs = Math.round(alloc.totalCogs);
    assertValidSaleTotals({ subtotal: alloc.subtotal, discountAmount, taxAmount, total, totalCogs });

    const qtyByProduct = aggregateSaleItemsByProduct(alloc.saleItems);
    for (const [pid, info] of qtyByProduct.entries()) {
      const liveStock = Number(productMap.get(pid)!.stock);
      if (liveStock < info.qty) {
        throw new Error(`Insufficient product stock for ${pid}. Available ${liveStock}, required ${info.qty}.`);
      }
    }

    const saleData = {
      ownerId: storeId,
      invoiceNo: 'INV-TEST-0001',
      idempotencyKey,
      warehouseId,
      pricingTier: 'retail',
      saleType: 'retail',
      items: alloc.saleItems,
      subtotal: alloc.subtotal,
      discountAmount,
      taxAmount,
      total,
      totalCogs,
      grossProfit: alloc.subtotal - discountAmount - totalCogs,
      refundedAmount: 0,
      paymentMethod: 'cash',
      cashReceived: total,
      changeGiven: 0,
      status: 'completed',
      saleDate: todayIso,
    };

    tx.set(salePath, saleData);
    for (const [pid, info] of qtyByProduct.entries()) {
      const pData = productMap.get(pid)!;
      const nextStock = Number(pData.stock) - info.qty;
      const nextVer = typeof pData.version === 'number' ? pData.version + 1 : 1;
      tx.update(`stores/${storeId}/products/${pid}`, { stock: nextStock, version: nextVer });
      const movId = toSafeDocId(`${idempotencyKey}_${pid}`, 'mov');
      tx.set(`stores/${storeId}/inventoryMovements/${movId}`, {
        ownerId: storeId,
        productId: pid,
        productName: info.name,
        warehouseId,
        type: 'sale',
        qtyChange: -info.qty,
        unitCost: info.unitCogs,
        balanceAfter: nextStock,
        idempotencyKey: `${idempotencyKey}:${pid}`,
      });
    }
    for (const lotId of alloc.changedLots) {
      const entry = lotTracker.get(lotId)!;
      const lotPath = `stores/${storeId}/fifoLots/${lotId}`;
      const origLot = simDb.getRaw(lotPath)!;
      const nextVer = typeof origLot.version === 'number' ? origLot.version + 1 : 1;
      tx.update(lotPath, { qtyRemaining: entry.remaining, version: nextVer });
    }
    tx.set(`stores/${storeId}/auditLogs/${toSafeDocId(`sale_aud_${idempotencyKey}`, 'aud')}`, {
      ownerId: storeId,
      action: 'SALE',
      entity: 'sale',
      summary: `Completed sale ${total}`,
    });
    if (driftWarnings.length > 0) {
      tx.set(`stores/${storeId}/auditLogs/${toSafeDocId(`sale_drift_${idempotencyKey}`, 'aud')}`, {
        ownerId: storeId,
        action: 'STOCK_DRIFT_WARN',
        entity: 'inventory',
        summary: driftWarnings.join('; '),
      });
    }

    return { id: saleDocId, idempotentReplay: false, sale: saleData, driftWarnings };
  });
}

function seedRiceStore(simDb: InMemoryFirestore, opts?: { productStock?: number; lotRemaining?: number; lotInitial?: number }) {
  const storeId = 'store_aayz2e_t2gi0z';
  const productStock = opts?.productStock ?? 11;
  const lotRemaining = opts?.lotRemaining ?? 11;
  const lotInitial = opts?.lotInitial ?? 32;
  simDb.setRaw(`stores/${storeId}/products/prod_jasmine_rice`, {
    ownerId: storeId,
    name: 'Premium Jasmine Rice 5kg',
    sku: 'NX-RICE-03',
    stock: productStock,
    lastCost: 17000,
    isActive: true,
  });
  simDb.setRaw(`stores/${storeId}/fifoLots/lot_open_prod_jasmine_rice`, {
    ownerId: storeId,
    productId: 'prod_jasmine_rice',
    warehouseId: 'wh_main',
    sourceType: 'opening',
    unitCost: 17000,
    qtyInitial: lotInitial,
    qtyRemaining: lotRemaining,
    receivedAtMs: 1000,
  });
  return {
    storeId,
    product: {
      id: 'prod_jasmine_rice',
      name: 'Premium Jasmine Rice 5kg',
      sku: 'NX-RICE-03',
      lastCost: 17000,
      stock: productStock,
    } as Product,
  };
}

// ---------------------------------------------------------------------------
// 2. Transactional checkout tests (success, rollback, COGS, drift, concurrency)
// ---------------------------------------------------------------------------

test('successful atomic checkout updates sale, product, FIFO lot, movement, and audit together', async () => {
  const simDb = new InMemoryFirestore();
  const { storeId, product } = seedRiceStore(simDb);

  const res = await runSimCheckout(simDb, {
    storeId,
    warehouseId: 'wh_main',
    idempotencyKey: 'sale_atomic_0001',
    stockMethod: 'FIFO',
    cart: [{ product, qty: 1, unitPrice: 24000, discount: 0 }],
  });

  assert.equal(res.idempotentReplay, false);
  assert.equal(res.sale.total, 25200);
  assert.equal(res.sale.totalCogs, 17000);
  assert.equal(res.sale.grossProfit, 7000);
  assert.equal(simDb.getRaw(`stores/${storeId}/products/prod_jasmine_rice`)?.stock, 10);
  assert.equal(simDb.getRaw(`stores/${storeId}/products/prod_jasmine_rice`)?.version, 1);
  assert.equal(simDb.getRaw(`stores/${storeId}/fifoLots/lot_open_prod_jasmine_rice`)?.qtyRemaining, 10);
  assert.equal(simDb.getRaw(`stores/${storeId}/fifoLots/lot_open_prod_jasmine_rice`)?.version, 1);
  assert.equal(simDb.listPrefix(`stores/${storeId}/inventoryMovements/`).length, 1);
  assert.equal(simDb.listPrefix(`stores/${storeId}/auditLogs/`).length, 1);
});

test('duplicate SKU lines in one cart aggregate qty and preserve true weighted-average unit COGS', () => {
  const aggregated = aggregateSaleItemsByProduct([
    { productId: 'p1', sku: 'S1', name: 'Tea', qty: 2, unitPrice: 100, discount: 0, lineTotal: 200, unitCogs: 10, lineCogs: 20 },
    { productId: 'p1', sku: 'S1', name: 'Tea', qty: 3, unitPrice: 90, discount: 0, lineTotal: 270, unitCogs: 20, lineCogs: 60 },
  ]);
  const entry = aggregated.get('p1')!;
  assert.equal(entry.qty, 5);
  assert.equal(entry.totalLineCogs, 80);
  assert.equal(entry.unitCogs, 16);
});

test('historical product vs lot drift logs STOCK_DRIFT_WARN without silently overwriting stock', async () => {
  const simDb = new InMemoryFirestore();
  const { storeId, product } = seedRiceStore(simDb, { productStock: 31, lotRemaining: 43, lotInitial: 50 });

  const res = await runSimCheckout(simDb, {
    storeId,
    warehouseId: 'wh_main',
    idempotencyKey: 'sale_drift_0001',
    stockMethod: 'FIFO',
    cart: [{ product, qty: 2, unitPrice: 24000, discount: 0 }],
  });

  assert.equal(res.driftWarnings?.length, 1);
  assert.equal(simDb.getRaw(`stores/${storeId}/products/prod_jasmine_rice`)?.stock, 29);
  assert.equal(simDb.getRaw(`stores/${storeId}/fifoLots/lot_open_prod_jasmine_rice`)?.qtyRemaining, 41);
  assert.equal(simDb.listPrefix(`stores/${storeId}/auditLogs/`).length, 2);
});

test('failed checkout commit (permission-denied) rolls back 100% with zero partial writes', async () => {
  const simDb = new InMemoryFirestore();
  const { storeId, product } = seedRiceStore(simDb);
  const permErr = new Error('Missing or insufficient permissions.') as Error & { code: string };
  permErr.code = 'permission-denied';
  simDb.failNextCommitWith = permErr;

  await assert.rejects(
    () => runSimCheckout(simDb, {
      storeId,
      warehouseId: 'wh_main',
      idempotencyKey: 'sale_fail_perm_0001',
      stockMethod: 'FIFO',
      cart: [{ product, qty: 3, unitPrice: 24000, discount: 0 }],
    }),
    /Missing or insufficient permissions/,
  );

  assert.equal(simDb.listPrefix(`stores/${storeId}/sales/`).length, 0);
  assert.equal(simDb.listPrefix(`stores/${storeId}/inventoryMovements/`).length, 0);
  assert.equal(simDb.listPrefix(`stores/${storeId}/auditLogs/`).length, 0);
  assert.equal(simDb.getRaw(`stores/${storeId}/products/prod_jasmine_rice`)?.stock, 11);
  assert.equal(simDb.getRaw(`stores/${storeId}/fifoLots/lot_open_prod_jasmine_rice`)?.qtyRemaining, 11);
});

test('insufficient stock on second item in multi-item cart rolls back entire sale', async () => {
  const simDb = new InMemoryFirestore();
  const { storeId, product: rice } = seedRiceStore(simDb, { productStock: 10, lotRemaining: 10, lotInitial: 10 });
  simDb.setRaw(`stores/${storeId}/products/prod_oil`, {
    ownerId: storeId, name: 'Sesame Oil', sku: 'NX-OIL-04', stock: 1, lastCost: 9500, isActive: true,
  });
  simDb.setRaw(`stores/${storeId}/fifoLots/lot_oil`, {
    ownerId: storeId, productId: 'prod_oil', warehouseId: 'wh_main', sourceType: 'opening',
    unitCost: 9500, qtyInitial: 5, qtyRemaining: 1, receivedAtMs: 1000,
  });
  const oil = { id: 'prod_oil', name: 'Sesame Oil', sku: 'NX-OIL-04', lastCost: 9500, stock: 1 } as Product;

  await assert.rejects(
    () => runSimCheckout(simDb, {
      storeId,
      warehouseId: 'wh_main',
      idempotencyKey: 'sale_multi_fail_0001',
      stockMethod: 'FIFO',
      cart: [
        { product: rice, qty: 2, unitPrice: 24000, discount: 0 },
        { product: oil, qty: 3, unitPrice: 14500, discount: 0 },
      ],
    }),
    /Insufficient unexpired stock/,
  );

  assert.equal(simDb.listPrefix(`stores/${storeId}/sales/`).length, 0);
  assert.equal(simDb.getRaw(`stores/${storeId}/products/prod_jasmine_rice`)?.stock, 10);
  assert.equal(simDb.getRaw(`stores/${storeId}/products/prod_oil`)?.stock, 1);
});

test('idempotent retry with same key returns existing sale and never double-deducts stock', async () => {
  const simDb = new InMemoryFirestore();
  const { storeId, product } = seedRiceStore(simDb);

  const first = await runSimCheckout(simDb, {
    storeId,
    warehouseId: 'wh_main',
    idempotencyKey: 'sale_idem_key_0001',
    stockMethod: 'FIFO',
    cart: [{ product, qty: 2, unitPrice: 24000, discount: 0 }],
  });
  const replay = await runSimCheckout(simDb, {
    storeId,
    warehouseId: 'wh_main',
    idempotencyKey: 'sale_idem_key_0001',
    stockMethod: 'FIFO',
    cart: [{ product, qty: 2, unitPrice: 24000, discount: 0 }],
  });

  assert.equal(first.idempotentReplay, false);
  assert.equal(replay.idempotentReplay, true);
  assert.equal(replay.id, first.id);
  assert.equal(simDb.getRaw(`stores/${storeId}/products/prod_jasmine_rice`)?.stock, 9);
  assert.equal(simDb.listPrefix(`stores/${storeId}/inventoryMovements/`).length, 1);
});

test('concurrent checkouts racing for last 2 units allow exactly one sale and prevent overselling', async () => {
  const simDb = new InMemoryFirestore();
  const { storeId, product } = seedRiceStore(simDb, { productStock: 2, lotRemaining: 2, lotInitial: 10 });

  const results = await Promise.allSettled([
    runSimCheckout(simDb, {
      storeId,
      warehouseId: 'wh_main',
      idempotencyKey: 'sale_race_a_0001',
      stockMethod: 'FIFO',
      cart: [{ product, qty: 2, unitPrice: 24000, discount: 0 }],
    }),
    runSimCheckout(simDb, {
      storeId,
      warehouseId: 'wh_main',
      idempotencyKey: 'sale_race_b_0001',
      stockMethod: 'FIFO',
      cart: [{ product, qty: 2, unitPrice: 24000, discount: 0 }],
    }),
  ]);

  const fulfilled = results.filter((r) => r.status === 'fulfilled');
  const rejected = results.filter((r) => r.status === 'rejected');
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);
  assert.equal(simDb.getRaw(`stores/${storeId}/products/prod_jasmine_rice`)?.stock, 0);
  assert.equal(simDb.getRaw(`stores/${storeId}/fifoLots/lot_open_prod_jasmine_rice`)?.qtyRemaining, 0);
  assert.equal(simDb.listPrefix(`stores/${storeId}/sales/`).length, 1);
});

test('concurrent checkouts sharing the same idempotencyKey deduct stock exactly once', async () => {
  const simDb = new InMemoryFirestore();
  const { storeId, product } = seedRiceStore(simDb, { productStock: 5, lotRemaining: 5, lotInitial: 10 });

  const [a, b] = await Promise.all([
    runSimCheckout(simDb, {
      storeId,
      warehouseId: 'wh_main',
      idempotencyKey: 'sale_same_key_race_01',
      stockMethod: 'FIFO',
      cart: [{ product, qty: 2, unitPrice: 24000, discount: 0 }],
    }),
    runSimCheckout(simDb, {
      storeId,
      warehouseId: 'wh_main',
      idempotencyKey: 'sale_same_key_race_01',
      stockMethod: 'FIFO',
      cart: [{ product, qty: 2, unitPrice: 24000, discount: 0 }],
    }),
  ]);

  assert.equal(a.id, b.id);
  assert.equal([a.idempotentReplay, b.idempotentReplay].filter(Boolean).length, 1);
  assert.equal(simDb.getRaw(`stores/${storeId}/products/prod_jasmine_rice`)?.stock, 3);
  assert.equal(simDb.listPrefix(`stores/${storeId}/sales/`).length, 1);
  assert.equal(simDb.listPrefix(`stores/${storeId}/inventoryMovements/`).length, 1);
});

test('transient aborted/unavailable errors retry with backoff and succeed', async () => {
  let count = 0;
  const { value, attempts } = await retryWithBackoff(
    async () => {
      count += 1;
      if (count === 1) {
        const err = new Error('Transaction aborted') as Error & { code: string };
        err.code = 'aborted';
        throw err;
      }
      return 'committed';
    },
    { maxAttempts: 3, baseDelayMs: 20, maxDelayMs: 50, jitter: false },
  );
  assert.equal(value, 'committed');
  assert.equal(attempts, 2);
});

test('non-transient permission-denied error does NOT retry inside retryWithBackoff', async () => {
  let count = 0;
  await assert.rejects(() =>
    retryWithBackoff(
      async () => {
        count += 1;
        const err = new Error('Missing or insufficient permissions.') as Error & { code: string };
        err.code = 'permission-denied';
        throw err;
      },
      { maxAttempts: 4, baseDelayMs: 20, maxDelayMs: 50, jitter: false },
    ),
  );
  assert.equal(count, 1);
  assert.equal(extractErrorCode({ code: 'permission-denied' }), 'permission-denied');
});

test('assertValidSaleTotals rejects negative or excessive discount values', () => {
  assert.throws(
    () => assertValidSaleTotals({ subtotal: 1000, discountAmount: 1500, taxAmount: 0, total: 0, totalCogs: 500 }),
    /discount cannot exceed subtotal/,
  );
  assert.throws(
    () => assertValidSaleTotals({ subtotal: Number.NaN, discountAmount: 0, taxAmount: 0, total: 0, totalCogs: 0 }),
    /Invalid sale subtotal/,
  );
});

// ---------------------------------------------------------------------------
// 3. Firestore Rules static + simulated authorization matrix verification
// ---------------------------------------------------------------------------

const RULES_PATH = path.resolve(process.cwd(), 'firestore.rules');
const RULES_TEXT = fs.readFileSync(RULES_PATH, 'utf8');

function extractRuleKeys(fnName: string, kind: 'hasAll' | 'hasOnly'): string[] {
  const fnMatch = RULES_TEXT.match(new RegExp(`function ${fnName}\\([^)]*\\)\\s*\\{[\\s\\S]*?\\n\\s*\\}`));
  assert.ok(fnMatch, `Function ${fnName} must exist in firestore.rules`);
  const m = fnMatch[0].match(new RegExp(`${kind}\\(\\[([^\\]]+)\\]\\)`));
  assert.ok(m, `${fnName} must declare ${kind}(...)`);
  return m[1].split(',').map((s) => s.trim().replace(/^'|'$/g, ''));
}

test('firestore.rules has no duplicate functions, no allow-all rules, and matches runtime keys', () => {
  const seen = new Set<string>();
  for (const line of RULES_TEXT.split('\n')) {
    const fn = line.match(/^\s*function\s+([a-zA-Z0-9_]+)\s*\(/);
    if (fn) {
      assert.equal(seen.has(fn[1]), false, `Duplicate rules function: ${fn[1]}`);
      seen.add(fn[1]);
    }
    assert.equal(/allow\s+(read|write|create|update|delete)[^;]*if\s+true\s*;/.test(line), false, `Unsafe allow-true rule found: ${line}`);
  }

  // Exact key parity for runtime checkout writes
  assert.ok(extractRuleKeys('isValidSale', 'hasOnly').includes('idempotencyKey'));
  assert.ok(extractRuleKeys('isValidSale', 'hasOnly').includes('saleType'));
  assert.deepEqual(
    extractRuleKeys('isValidMovement', 'hasOnly'),
    ['ownerId', 'productId', 'productName', 'warehouseId', 'type', 'qtyChange', 'unitCost', 'refNo', 'note', 'actorEmail', 'actorName', 'balanceAfter', 'idempotencyKey', 'createdAt'],
  );
  assert.deepEqual(
    extractRuleKeys('isValidAuditLog', 'hasOnly'),
    ['ownerId', 'action', 'entity', 'entityRef', 'summary', 'actorEmail', 'createdAt'],
  );

  // Balanced braces check
  let depth = 0;
  for (const ch of RULES_TEXT) {
    if (ch === '{') depth += 1;
    else if (ch === '}') depth -= 1;
    assert.ok(depth >= 0, 'Unmatched closing brace in firestore.rules');
  }
  assert.equal(depth, 0, 'Unclosed brace in firestore.rules');

  // Checkout write rules must use single-fetch license helpers (stay well under 20-lookup transaction limit)
  for (const helper of ['licenseIsSyncActive', 'isStoreOwnerForLicense', 'isSyncAndOwnerOrRole', 'isSyncAndStoreMember']) {
    assert.ok(seen.has(helper), `Missing optimized rules helper: ${helper}`);
  }
  const salesBlock = RULES_TEXT.match(/match \/sales\/\{saleId\}\s*\{[\s\S]*?allow update:/);
  assert.ok(salesBlock, 'sales match block must exist');
  assert.equal(salesBlock[0].includes('isTenantOperational'), false, 'sales:create must not stack redundant isTenantOperational');
  assert.ok(salesBlock[0].includes('isSyncAndOwnerOrRole'), 'sales:create must use single-fetch license helper');
  assert.equal((salesBlock[0].match(/exists\(licensePath\(storeId\)\)/g) || []).length, 1);
  assert.equal((salesBlock[0].match(/get\(licensePath\(storeId\)\)/g) || []).length, 1);
});

interface SimAuth {
  uid: string;
  email: string;
  emailVerified: boolean;
}

interface SimLicense {
  ownerEmail: string;
  status: 'trial' | 'active' | 'suspended' | 'expired';
  syncEnabled: boolean;
  expiresAtMs: number;
}

function evalCanSell(params: {
  auth: SimAuth | null;
  storeId: string;
  license: SimLicense | null;
  member?: { role: string; status: string } | null;
  nowMs?: number;
}): boolean {
  const { auth, storeId, license, member, nowMs = 1000 } = params;
  if (!auth || !auth.emailVerified || !auth.email || auth.email.length < 3) return false;
  const emailLower = auth.email.toLowerCase();
  const isPlatformAdmin = emailLower === 'aungkhaingtun.999@gmail.com';
  const isSyncAuthorized =
    isPlatformAdmin ||
    Boolean(
      license &&
        license.syncEnabled === true &&
        (license.status === 'trial' || license.status === 'active') &&
        license.expiresAtMs > nowMs,
    );
  if (!isSyncAuthorized) return false;
  const isOwner = auth.uid === storeId || Boolean(license && license.ownerEmail === emailLower);
  const isStoreWriter = isOwner && !isPlatformAdmin;
  const canSell =
    isStoreWriter ||
    (!isPlatformAdmin &&
      Boolean(member && member.status === 'active' && ['admin', 'manager', 'cashier'].includes(member.role)));
  return canSell;
}

test('auth, tenant license, and RBAC permission matrix enforces strict isolation', () => {
  const storeId = 'store_aayz2e_t2gi0z';
  const activeLic: SimLicense = {
    ownerEmail: 'aungkhaingtun.agdb@gmail.com',
    status: 'active',
    syncEnabled: true,
    expiresAtMs: 999999,
  };

  // Store Owner (exact user from diag) -> ALLOW
  assert.equal(evalCanSell({
    auth: { uid: 'P8QcCjsK4WRXbg9hE8e5BtkkwJ93', email: 'aungkhaingtun.agdb@gmail.com', emailVerified: true },
    storeId, license: activeLic,
  }), true);

  // Active cashier/manager/admin -> ALLOW
  for (const role of ['admin', 'manager', 'cashier']) {
    assert.equal(evalCanSell({
      auth: { uid: 'staff_1', email: 'staff@example.com', emailVerified: true },
      storeId, license: activeLic, member: { role, status: 'active' },
    }), true);
  }

  // Viewer, warehouse, or suspended member -> DENY
  for (const m of [
    { role: 'viewer', status: 'active' },
    { role: 'warehouse', status: 'active' },
    { role: 'cashier', status: 'suspended' },
  ]) {
    assert.equal(evalCanSell({
      auth: { uid: 'staff_2', email: 'staff2@example.com', emailVerified: true },
      storeId, license: activeLic, member: m,
    }), false);
  }

  // Unverified email, cross-tenant attacker, platform admin -> DENY
  assert.equal(evalCanSell({
    auth: { uid: 'P8QcCjsK4WRXbg9hE8e5BtkkwJ93', email: 'aungkhaingtun.agdb@gmail.com', emailVerified: false },
    storeId, license: activeLic,
  }), false);
  assert.equal(evalCanSell({
    auth: { uid: 'attacker', email: 'evil@other.com', emailVerified: true },
    storeId, license: activeLic,
  }), false);
  assert.equal(evalCanSell({
    auth: { uid: 'plat', email: 'aungkhaingtun.999@gmail.com', emailVerified: true },
    storeId, license: activeLic,
  }), false);

  // Expired, suspended, or syncEnabled=false license -> DENY
  assert.equal(evalCanSell({
    auth: { uid: 'P8QcCjsK4WRXbg9hE8e5BtkkwJ93', email: 'aungkhaingtun.agdb@gmail.com', emailVerified: true },
    storeId, license: { ...activeLic, expiresAtMs: 500 },
  }), false);
  assert.equal(evalCanSell({
    auth: { uid: 'P8QcCjsK4WRXbg9hE8e5BtkkwJ93', email: 'aungkhaingtun.agdb@gmail.com', emailVerified: true },
    storeId, license: { ...activeLic, syncEnabled: false },
  }), false);
  assert.equal(evalCanSell({
    auth: { uid: 'P8QcCjsK4WRXbg9hE8e5BtkkwJ93', email: 'aungkhaingtun.agdb@gmail.com', emailVerified: true },
    storeId, license: { ...activeLic, status: 'suspended' },
  }), false);
});
