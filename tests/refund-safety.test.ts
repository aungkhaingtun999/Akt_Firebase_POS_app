import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import {
  buildRefundPlanFromQuantities,
  computeRemainingRestockLines,
  computeSaleRefundState,
  resolveRefundDocId,
  validateRefundSubmission,
} from '../src/lib/refund';
import type { Refund, Sale } from '../src/types/erp';

function makeSale(overrides: Partial<Sale> = {}): Sale {
  return {
    id: 'sale_1',
    ownerId: 'store_a',
    invoiceNo: 'INV-0001',
    warehouseId: 'wh_main',
    pricingTier: 'retail',
    items: [
      {
        productId: 'p1',
        sku: 'SKU-1',
        name: 'Jasmine Rice',
        qty: 2,
        unitPrice: 5000,
        discount: 0,
        lineTotal: 10000,
        unitCogs: 3500,
        lineCogs: 7000,
      },
      {
        productId: 'p2',
        sku: 'SKU-2',
        name: 'Shan Tea',
        qty: 1,
        unitPrice: 4000,
        discount: 0,
        lineTotal: 4000,
        unitCogs: 2500,
        lineCogs: 2500,
      },
    ],
    subtotal: 14000,
    discountAmount: 0,
    taxAmount: 0,
    total: 14000,
    totalCogs: 9500,
    grossProfit: 4500,
    refundedAmount: 0,
    paymentMethod: 'cash',
    status: 'completed',
    saleDate: '2026-12-25',
    ...overrides,
  };
}

function makeRefund(overrides: Partial<Refund> = {}): Refund {
  return {
    id: 'ref_1',
    ownerId: 'store_a',
    saleId: 'sale_1',
    invoiceNo: 'INV-0001',
    items: [
      {
        productId: 'p1',
        name: 'Jasmine Rice',
        qty: 1,
        unitPrice: 5000,
        amount: 5000,
      },
    ],
    refundAmount: 5000,
    restock: true,
    reason: 'Returned 1 bag',
    ...overrides,
  };
}

test('full refund transitions sale to refunded and blocks second refund', () => {
  const sale = makeSale();
  const state1 = computeSaleRefundState(sale, []);
  assert.equal(state1.canRefund, true);
  assert.equal(state1.remainingAmount, 14000);

  const plan = buildRefundPlanFromQuantities(state1, { p1: 2, p2: 1 });
  assert.ok(plan);
  assert.equal(plan.totalRefund, 14000);
  assert.equal(plan.newRefundedAmount, 14000);
  assert.equal(plan.newStatus, 'refunded');

  const validated = validateRefundSubmission(state1, plan.items);
  assert.equal(validated.newStatus, 'refunded');

  // Attempt second refund after sale is marked refunded
  const refundedSale = makeSale({ status: 'refunded', refundedAmount: 14000 });
  const priorRefund = makeRefund({ items: plan.items, refundAmount: 14000 });
  const state2 = computeSaleRefundState(refundedSale, [priorRefund]);
  assert.equal(state2.canRefund, false);
  assert.equal(state2.remainingAmount, 0);
  assert.throws(() => validateRefundSubmission(state2, plan.items), /already been refunded/i);
});

test('partial refund subtracts already-refunded item qty and blocks double refunding same item', () => {
  const sale = makeSale({ status: 'partial_refund', refundedAmount: 5000 });
  const prior = makeRefund({
    items: [{ productId: 'p1', name: 'Jasmine Rice', qty: 1, unitPrice: 5000, amount: 5000 }],
    refundAmount: 5000,
  });

  const state = computeSaleRefundState(sale, [prior]);
  assert.equal(state.canRefund, true);
  assert.equal(state.remainingAmount, 9000);
  assert.equal(state.lineMap.get('p1')?.alreadyRefundedQty, 1);
  assert.equal(state.lineMap.get('p1')?.remainingQty, 1);
  assert.equal(state.lineMap.get('p2')?.remainingQty, 1);

  // Trying to refund 2 of p1 again must throw!
  assert.throws(
    () =>
      validateRefundSubmission(state, [
        { productId: 'p1', name: 'Jasmine Rice', qty: 2, unitPrice: 5000, amount: 10000 },
      ]),
    /Only 1 remaining refundable/i,
  );

  // Refunding the remaining 1 of p1 and 1 of p2 completes the refund cleanly
  const finalPlan = buildRefundPlanFromQuantities(state, { p1: 1, p2: 1 });
  assert.ok(finalPlan);
  assert.equal(finalPlan.totalRefund, 9000);
  assert.equal(finalPlan.newRefundedAmount, 14000);
  assert.equal(finalPlan.newStatus, 'refunded');
  assert.doesNotThrow(() => validateRefundSubmission(state, finalPlan.items));
});

test('tax and order-level discount reconcile to exact remainingAmount so sale never gets stuck in partial_refund', () => {
  // Tax case: subtotal 10000 + tax 500 = total 10500
  const taxedSale = makeSale({
    items: [
      {
        productId: 'p1',
        sku: 'SKU-1',
        name: 'Jasmine Rice',
        qty: 2,
        unitPrice: 5000,
        discount: 0,
        lineTotal: 10000,
        unitCogs: 3500,
        lineCogs: 7000,
      },
    ],
    subtotal: 10000,
    taxAmount: 500,
    total: 10500,
  });
  const taxState = computeSaleRefundState(taxedSale, []);
  const fullTaxPlan = buildRefundPlanFromQuantities(taxState, { p1: 2 });
  assert.ok(fullTaxPlan);
  assert.equal(fullTaxPlan.totalRefund, 10500);
  assert.equal(fullTaxPlan.newStatus, 'refunded');

  // Partial then remaining on taxed sale
  const partialTaxPlan = buildRefundPlanFromQuantities(taxState, { p1: 1 });
  assert.ok(partialTaxPlan);
  assert.equal(partialTaxPlan.totalRefund, 5000);
  assert.equal(partialTaxPlan.newStatus, 'partial_refund');

  const afterPartialState = computeSaleRefundState(
    { ...taxedSale, status: 'partial_refund', refundedAmount: 5000 },
    [makeRefund({ items: partialTaxPlan.items, refundAmount: 5000 })],
  );
  const restTaxPlan = buildRefundPlanFromQuantities(afterPartialState, { p1: 1 });
  assert.ok(restTaxPlan);
  assert.equal(restTaxPlan.totalRefund, 5500);
  assert.equal(restTaxPlan.newRefundedAmount, 10500);
  assert.equal(restTaxPlan.newStatus, 'refunded');

  // Order discount case: subtotal 10000 - discount 2000 = total 8000
  const discSale = makeSale({
    items: [
      {
        productId: 'p1',
        sku: 'SKU-1',
        name: 'Jasmine Rice',
        qty: 2,
        unitPrice: 5000,
        discount: 0,
        lineTotal: 10000,
        unitCogs: 3500,
        lineCogs: 7000,
      },
    ],
    subtotal: 10000,
    discountAmount: 2000,
    total: 8000,
  });
  const discState = computeSaleRefundState(discSale, []);
  const discPlan = buildRefundPlanFromQuantities(discState, { p1: 1 });
  assert.ok(discPlan);
  assert.equal(discPlan.totalRefund, 4000);
  assert.equal(discPlan.newStatus, 'partial_refund');
});

test('voided sale and stale refundedAmount cannot be refunded again', () => {
  const voided = makeSale({ status: 'voided', refundedAmount: 14000 });
  const voidState = computeSaleRefundState(voided, []);
  assert.equal(voidState.canRefund, false);
  assert.throws(
    () =>
      validateRefundSubmission(voidState, [
        { productId: 'p1', name: 'Jasmine Rice', qty: 1, unitPrice: 5000, amount: 5000 },
      ]),
    /already been voided/i,
  );

  // Even if legacy sale.refundedAmount is stale (0), prior refund docs summing to total block refund
  const staleSale = makeSale({ status: 'completed', refundedAmount: 0, total: 10000 });
  const staleState = computeSaleRefundState(staleSale, [
    makeRefund({ refundAmount: 10000, items: [{ productId: 'p1', name: 'Jasmine Rice', qty: 2, unitPrice: 5000, amount: 10000 }] }),
  ]);
  assert.equal(staleState.canRefund, false);
  assert.equal(staleState.remainingAmount, 0);
  assert.throws(
    () =>
      validateRefundSubmission(staleState, [
        { productId: 'p2', name: 'Shan Tea', qty: 1, unitPrice: 4000, amount: 4000 },
      ]),
    /already been fully refunded/i,
  );
});

test('duplicate productId lines aggregate accurately and void restock skips already-restocked qty', () => {
  const dupSale = makeSale({
    items: [
      {
        productId: 'p1',
        sku: 'SKU-1',
        name: 'Jasmine Rice',
        qty: 2,
        unitPrice: 5000,
        discount: 0,
        lineTotal: 10000,
        unitCogs: 3000,
        lineCogs: 6000,
      },
      {
        productId: 'p1',
        sku: 'SKU-1',
        name: 'Jasmine Rice',
        qty: 3,
        unitPrice: 5000,
        discount: 0,
        lineTotal: 15000,
        unitCogs: 4000,
        lineCogs: 12000,
      },
    ],
    subtotal: 25000,
    total: 25000,
    totalCogs: 18000,
    grossProfit: 7000,
  });

  const priorRestocked = makeRefund({
    restock: true,
    refundAmount: 10000,
    items: [{ productId: 'p1', name: 'Jasmine Rice', qty: 2, unitPrice: 5000, amount: 10000 }],
  });

  const state = computeSaleRefundState(dupSale, [priorRestocked]);
  assert.equal(state.lines.length, 1);
  assert.equal(state.lines[0].soldQty, 5);
  assert.equal(state.lines[0].alreadyRefundedQty, 2);
  assert.equal(state.lines[0].remainingQty, 3);

  const restockAfterPartial = computeRemainingRestockLines(dupSale, [priorRestocked]);
  assert.equal(restockAfterPartial.length, 1);
  assert.equal(restockAfterPartial[0].qty, 3);
  assert.equal(restockAfterPartial[0].unitCost, 3600);

  // Prior refund with restock=false must still allow restocking all 5 on void
  const priorNoRestock = makeRefund({
    restock: false,
    refundAmount: 10000,
    items: [{ productId: 'p1', name: 'Jasmine Rice', qty: 2, unitPrice: 5000, amount: 10000 }],
  });
  const restockIfNotRestocked = computeRemainingRestockLines(dupSale, [priorNoRestock]);
  assert.equal(restockIfNotRestocked[0].qty, 5);
});

test('resolveRefundDocId produces deterministic safe IDs for idempotency retries', () => {
  const first = resolveRefundDocId('ref_abc-123');
  const second = resolveRefundDocId('ref_abc-123');
  assert.equal(first.refundDocId, second.refundDocId);
  assert.match(first.refundDocId, /^[a-zA-Z0-9_-]+$/);

  const auto1 = resolveRefundDocId();
  const auto2 = resolveRefundDocId();
  assert.notEqual(auto1.refundDocId, auto2.refundDocId);
});

test('firestore.rules enforces monotonic refundedAmount, exact status transitions, and balanced braces', () => {
  const rules = readFileSync(resolve(process.cwd(), 'firestore.rules'), 'utf8');
  assert.match(rules, /incoming\(\)\.refundedAmount > existing\(\)\.refundedAmount/);
  assert.match(rules, /incoming\(\)\.refundedAmount <= existing\(\)\.total/);
  assert.match(rules, /incoming\(\)\.refundedAmount >= existing\(\)\.total[\s\S]*?'refunded'[\s\S]*?'partial_refund'/);
  assert.match(rules, /data\.refundAmount is number && data\.refundAmount > 0/);
  assert.match(rules, /!\(existing\(\)\.status in \['refunded', 'voided'\]\)/);

  let depth = 0;
  for (const ch of rules) {
    if (ch === '{') depth += 1;
    if (ch === '}') depth -= 1;
    assert.ok(depth >= 0, 'Unbalanced closing brace in firestore.rules');
  }
  assert.equal(depth, 0, 'Unbalanced opening brace in firestore.rules');
});

// ---------------------------------------------------------------------------
// Mandatory P0 Regression Suite — Transactional Refund & Rules Simulator
// ---------------------------------------------------------------------------

type SimDoc = Record<string, unknown>;

interface SimAuth {
  uid: string;
  email: string;
  emailVerified: boolean;
}

interface SimLicense {
  storeId: string;
  ownerEmail: string;
  status: 'trial' | 'active' | 'expired' | 'suspended';
  syncEnabled: boolean;
  expiresAtMs: number;
}

interface SimMember {
  role: 'admin' | 'manager' | 'cashier' | 'warehouse' | 'viewer';
  status: 'active' | 'suspended';
}

const PLATFORM_ADMIN_EMAIL = 'aungkhaingtun.999@gmail.com';
const STORE_ID = 'store_aayz2e_t2gi0z';
const OWNER_EMAIL = 'aungkhaingtun.agdb@gmail.com';

function evalRefundRulesAuth(params: {
  storeId: string;
  auth: SimAuth | null;
  license: SimLicense | null;
  member: SimMember | null;
  roles: string[];
  nowMs: number;
}): boolean {
  const { storeId, auth, license, member, roles, nowMs } = params;
  if (!auth || !auth.emailVerified || !auth.email || auth.email.length < 3) return false;
  const emailLower = auth.email.toLowerCase();
  if (emailLower === PLATFORM_ADMIN_EMAIL) return false; // platform admin never mutates store ops
  if (!license) return false;
  const licenseActive =
    license.syncEnabled === true &&
    (license.status === 'trial' || license.status === 'active') &&
    license.expiresAtMs > nowMs;
  if (!licenseActive) return false;
  const isOwner =
    auth.uid === storeId || (license.ownerEmail && license.ownerEmail.toLowerCase() === emailLower);
  if (isOwner) return true;
  if (member && member.status === 'active' && roles.includes(member.role)) return true;
  return false;
}

class InMemoryRefundStore {
  docs = new Map<string, { data: SimDoc; version: number }>();
  failNextCommitTimes = 0;
  readonly nowMs = Date.now();
  license: SimLicense | null;
  members = new Map<string, SimMember>();

  constructor(storeId = STORE_ID) {
    this.license = {
      storeId,
      ownerEmail: OWNER_EMAIL,
      status: 'active',
      syncEnabled: true,
      expiresAtMs: this.nowMs + 24 * 86400 * 1000,
    };
  }

  seed(path: string, data: SimDoc): void {
    this.docs.set(path, { data: structuredClone(data), version: 1 });
  }

  getDoc(path: string): SimDoc | null {
    const entry = this.docs.get(path);
    return entry ? structuredClone(entry.data) : null;
  }

  listPrefix(prefix: string): Array<{ id: string; data: SimDoc }> {
    const out: Array<{ id: string; data: SimDoc }> = [];
    for (const [k, v] of this.docs.entries()) {
      if (k.startsWith(prefix)) {
        out.push({ id: k.slice(prefix.length), data: structuredClone(v.data) });
      }
    }
    return out;
  }

  async runRefundTx(params: {
    storeId: string;
    saleId: string;
    refundItems: Array<{ productId: string; name: string; qty: number; unitPrice: number; amount: number }>;
    restock: boolean;
    reason: string;
    idempotencyKey?: string;
    auth: SimAuth | null;
    beforeCommitHook?: () => Promise<void>;
  }): Promise<{
    refundId: string;
    alreadyProcessed: boolean;
    refundAmount: number;
    newRefundedAmount: number;
    newStatus: 'partial_refund' | 'refunded';
    attempts: number;
  }> {
    const { storeId, saleId, refundItems, restock, reason, auth, beforeCommitHook } = params;
    const { idempotencyKey, refundDocId } = resolveRefundDocId(params.idempotencyKey);
    const salePath = `stores/${storeId}/sales/${saleId}`;
    const refundPath = `stores/${storeId}/refunds/${refundDocId}`;

    const memberKey = auth?.email ? auth.email.toLowerCase().replace(/[^a-z0-9]/g, '_') : '';
    const member = this.members.get(`${storeId}:${memberKey}`) ?? null;
    const canRefund = evalRefundRulesAuth({
      storeId,
      auth,
      license: this.license?.storeId === storeId ? this.license : null,
      member,
      roles: ['admin', 'manager', 'cashier'],
      nowMs: this.nowMs,
    });
    if (!canRefund) {
      const err = new Error(`Missing or insufficient permissions. (${salePath})`);
      (err as Error & { code?: string }).code = 'permission-denied';
      throw err;
    }

    for (let attempt = 1; attempt <= 5; attempt += 1) {
      // Snapshot versions read by this transaction (optimistic concurrency)
      const readVersions = new Map<string, number>();
      const read = (path: string): SimDoc | null => {
        const entry = this.docs.get(path);
        readVersions.set(path, entry?.version ?? 0);
        return entry ? structuredClone(entry.data) : null;
      };

      const priorRefunds = this.listPrefix(`stores/${storeId}/refunds/`)
        .map((r) => ({ id: r.id, ...(r.data as Omit<Refund, 'id'>) }))
        .filter((r) => r.ownerId === storeId && r.saleId === saleId);

      const existingRefund = read(refundPath);
      const saleRaw = read(salePath);

      if (existingRefund) {
        const liveTotal = Number(saleRaw?.total ?? 0);
        const liveRefunded = Number(saleRaw?.refundedAmount ?? existingRefund.refundAmount ?? 0);
        return {
          refundId: refundDocId,
          alreadyProcessed: true,
          refundAmount: Number(existingRefund.refundAmount ?? 0),
          newRefundedAmount: liveRefunded,
          newStatus: liveRefunded >= liveTotal ? 'refunded' : 'partial_refund',
          attempts: attempt,
        };
      }

      if (!saleRaw) throw new Error(`Sale ${saleId} not found.`);
      if (saleRaw.ownerId !== storeId) throw new Error('Cross-tenant refund blocked.');

      const liveSale = { ...(saleRaw as Omit<Sale, 'id'>), id: saleId };
      const state = computeSaleRefundState(liveSale, priorRefunds);
      const plan = validateRefundSubmission(state, refundItems);

      // Enforce sales:update rule invariants before commit
      if (saleRaw.status === 'refunded' || saleRaw.status === 'voided') {
        throw new Error('Missing or insufficient permissions. (terminal sale state)');
      }
      if (plan.newRefundedAmount <= Number(saleRaw.refundedAmount || 0) || plan.newRefundedAmount > liveSale.total) {
        throw new Error('Missing or insufficient permissions. (invalid refundedAmount transition)');
      }

      const writes = new Map<string, SimDoc>();
      writes.set(salePath, {
        ...saleRaw,
        refundedAmount: plan.newRefundedAmount,
        status: plan.newStatus,
      });

      if (restock) {
        for (const [pid, addQty] of plan.qtyByProduct.entries()) {
          const prodPath = `stores/${storeId}/products/${pid}`;
          const pData = read(prodPath);
          if (!pData || pData.ownerId !== storeId) continue;
          writes.set(prodPath, {
            ...pData,
            stock: Number(pData.stock || 0) + addQty,
          });
        }
      }

      writes.set(refundPath, {
        ownerId: storeId,
        saleId,
        invoiceNo: liveSale.invoiceNo,
        items: plan.items,
        refundAmount: plan.totalRefund,
        restock,
        reason: reason.trim() || 'Customer return',
      });

      if (restock) {
        for (const ri of plan.items) {
          const lineMeta = state.lineMap.get(ri.productId);
          const unitCost = Math.max(0, Number(lineMeta?.unitCogs ?? 0));
          writes.set(`stores/${storeId}/fifoLots/lot_${idempotencyKey}_${ri.productId}`, {
            ownerId: storeId,
            productId: ri.productId,
            warehouseId: liveSale.warehouseId,
            sourceType: 'refund',
            sourceRef: liveSale.invoiceNo,
            unitCost,
            qtyInitial: ri.qty,
            qtyRemaining: ri.qty,
          });
          writes.set(`stores/${storeId}/inventoryMovements/mov_${idempotencyKey}_${ri.productId}`, {
            ownerId: storeId,
            productId: ri.productId,
            type: 'refund',
            qtyChange: ri.qty,
            unitCost,
          });
        }
      }

      writes.set(`stores/${storeId}/auditLogs/aud_${idempotencyKey}`, {
        ownerId: storeId,
        action: 'REFUND',
        entity: 'sale',
        entityRef: liveSale.invoiceNo,
      });

      if (beforeCommitHook && attempt === 1) {
        await beforeCommitHook();
      }

      // Yield microtask so concurrent callers truly interleave
      await Promise.resolve();

      // Optimistic conflict detection
      let conflicted = false;
      for (const [p, v] of readVersions.entries()) {
        const curVersion = this.docs.get(p)?.version ?? 0;
        if (curVersion !== v) {
          conflicted = true;
          break;
        }
      }
      if (conflicted) continue;

      if (this.failNextCommitTimes > 0) {
        this.failNextCommitTimes -= 1;
        const err = new Error('Simulated transient Firestore commit failure');
        (err as Error & { code?: string }).code = 'unavailable';
        throw err;
      }

      // Atomic commit
      for (const [p, d] of writes.entries()) {
        const cur = this.docs.get(p)?.version ?? 0;
        this.docs.set(p, { data: structuredClone(d), version: cur + 1 });
      }

      return {
        refundId: refundDocId,
        alreadyProcessed: false,
        refundAmount: plan.totalRefund,
        newRefundedAmount: plan.newRefundedAmount,
        newStatus: plan.newStatus,
        attempts: attempt,
      };
    }

    throw new Error('Transaction aborted after max retries');
  }
}

function seedInv5687(store: InMemoryRefundStore) {
  const saleId = 'possale_06d7b80f4c75402aa93c3805e9d771ec';
  store.seed(`stores/${STORE_ID}/products/prod_oil`, {
    ownerId: STORE_ID,
    name: 'Cold-Pressed Sesame Oil 500ml',
    stock: 10,
  });
  store.seed(`stores/${STORE_ID}/products/prod_tea`, {
    ownerId: STORE_ID,
    name: 'Shan Green Tea 50g',
    stock: 20,
  });
  store.seed(`stores/${STORE_ID}/sales/${saleId}`, {
    ownerId: STORE_ID,
    invoiceNo: 'INV-261225-5687',
    warehouseId: 'wh_main',
    pricingTier: 'retail',
    items: [
      {
        productId: 'prod_oil',
        sku: 'OIL-500',
        name: 'Cold-Pressed Sesame Oil 500ml',
        qty: 1,
        unitPrice: 15225,
        discount: 0,
        lineTotal: 15225,
        unitCogs: 9500,
        lineCogs: 9500,
      },
      {
        productId: 'prod_tea',
        sku: 'TEA-50',
        name: 'Shan Green Tea 50g',
        qty: 1,
        unitPrice: 4725,
        discount: 0,
        lineTotal: 4725,
        unitCogs: 2600,
        lineCogs: 2600,
      },
    ],
    subtotal: 19950,
    discountAmount: 0,
    taxAmount: 0,
    total: 19950,
    totalCogs: 12100,
    grossProfit: 7850,
    refundedAmount: 0,
    paymentMethod: 'cash',
    status: 'completed',
    saleDate: '2026-12-25',
  });
  return saleId;
}

const ownerAuth: SimAuth = {
  uid: 'uid_owner_agdb',
  email: OWNER_EMAIL,
  emailVerified: true,
};

test('P0-1 & P0-5: valid full refund (INV-261225-5687, 2 items) restores FIFO stock exactly once', async () => {
  const store = new InMemoryRefundStore();
  const saleId = seedInv5687(store);

  const res = await store.runRefundTx({
    storeId: STORE_ID,
    saleId,
    refundItems: [
      { productId: 'prod_oil', name: 'Cold-Pressed Sesame Oil 500ml', qty: 1, unitPrice: 15225, amount: 15225 },
      { productId: 'prod_tea', name: 'Shan Green Tea 50g', qty: 1, unitPrice: 4725, amount: 4725 },
    ],
    restock: true,
    reason: 'Full return',
    idempotencyKey: 'ref_inv5687_full',
    auth: ownerAuth,
  });

  assert.equal(res.alreadyProcessed, false);
  assert.equal(res.refundAmount, 19950);
  assert.equal(res.newRefundedAmount, 19950);
  assert.equal(res.newStatus, 'refunded');

  const saleAfter = store.getDoc(`stores/${STORE_ID}/sales/${saleId}`);
  assert.equal(saleAfter?.status, 'refunded');
  assert.equal(saleAfter?.refundedAmount, 19950);
  assert.equal(store.getDoc(`stores/${STORE_ID}/products/prod_oil`)?.stock, 11);
  assert.equal(store.getDoc(`stores/${STORE_ID}/products/prod_tea`)?.stock, 21);
  assert.equal(store.listPrefix(`stores/${STORE_ID}/refunds/`).length, 1);
  assert.equal(store.listPrefix(`stores/${STORE_ID}/fifoLots/`).length, 2);
  assert.equal(store.listPrefix(`stores/${STORE_ID}/inventoryMovements/`).length, 2);
  assert.equal(store.listPrefix(`stores/${STORE_ID}/auditLogs/`).length, 1);
});

test('P0-2: valid partial refund then final refund updates status and stock accurately', async () => {
  const store = new InMemoryRefundStore();
  const saleId = seedInv5687(store);

  const r1 = await store.runRefundTx({
    storeId: STORE_ID,
    saleId,
    refundItems: [
      { productId: 'prod_tea', name: 'Shan Green Tea 50g', qty: 1, unitPrice: 4725, amount: 4725 },
    ],
    restock: true,
    reason: 'Returned tea only',
    idempotencyKey: 'ref_inv5687_part1',
    auth: ownerAuth,
  });
  assert.equal(r1.newStatus, 'partial_refund');
  assert.equal(r1.newRefundedAmount, 4725);
  assert.equal(store.getDoc(`stores/${STORE_ID}/products/prod_oil`)?.stock, 10);
  assert.equal(store.getDoc(`stores/${STORE_ID}/products/prod_tea`)?.stock, 21);

  const r2 = await store.runRefundTx({
    storeId: STORE_ID,
    saleId,
    refundItems: [
      { productId: 'prod_oil', name: 'Cold-Pressed Sesame Oil 500ml', qty: 1, unitPrice: 15225, amount: 15225 },
    ],
    restock: true,
    reason: 'Returned oil later',
    idempotencyKey: 'ref_inv5687_part2',
    auth: ownerAuth,
  });
  assert.equal(r2.newStatus, 'refunded');
  assert.equal(r2.newRefundedAmount, 19950);
  assert.equal(store.getDoc(`stores/${STORE_ID}/products/prod_oil`)?.stock, 11);
  assert.equal(store.getDoc(`stores/${STORE_ID}/products/prod_tea`)?.stock, 21);
  assert.equal(store.listPrefix(`stores/${STORE_ID}/refunds/`).length, 2);
});

test('P0-3: duplicate refund attempt is safely rejected', async () => {
  const store = new InMemoryRefundStore();
  const saleId = seedInv5687(store);

  await store.runRefundTx({
    storeId: STORE_ID,
    saleId,
    refundItems: [
      { productId: 'prod_tea', name: 'Shan Green Tea 50g', qty: 1, unitPrice: 4725, amount: 4725 },
    ],
    restock: true,
    reason: 'First tea return',
    idempotencyKey: 'ref_dup_1',
    auth: ownerAuth,
  });

  // Attempting to refund the same tea item again with a NEW idempotency key must fail
  await assert.rejects(
    () =>
      store.runRefundTx({
        storeId: STORE_ID,
        saleId,
        refundItems: [
          { productId: 'prod_tea', name: 'Shan Green Tea 50g', qty: 1, unitPrice: 4725, amount: 4725 },
        ],
        restock: true,
        reason: 'Duplicate tea return',
        idempotencyKey: 'ref_dup_2',
        auth: ownerAuth,
      }),
    /already been fully refunded/i,
  );
  assert.equal(store.getDoc(`stores/${STORE_ID}/products/prod_tea`)?.stock, 21);
  assert.equal(store.listPrefix(`stores/${STORE_ID}/refunds/`).length, 1);
});

test('P0-4: concurrent refund attempts never double-refund or double-restock', async () => {
  // Case A: Same idempotency key racing -> 1 commits, 1 returns alreadyProcessed=true
  const storeA = new InMemoryRefundStore();
  const saleA = seedInv5687(storeA);
  const [resA1, resA2] = await Promise.all([
    storeA.runRefundTx({
      storeId: STORE_ID,
      saleId: saleA,
      refundItems: [
        { productId: 'prod_oil', name: 'Cold-Pressed Sesame Oil 500ml', qty: 1, unitPrice: 15225, amount: 15225 },
        { productId: 'prod_tea', name: 'Shan Green Tea 50g', qty: 1, unitPrice: 4725, amount: 4725 },
      ],
      restock: true,
      reason: 'Double click same key',
      idempotencyKey: 'ref_race_same',
      auth: ownerAuth,
    }),
    storeA.runRefundTx({
      storeId: STORE_ID,
      saleId: saleA,
      refundItems: [
        { productId: 'prod_oil', name: 'Cold-Pressed Sesame Oil 500ml', qty: 1, unitPrice: 15225, amount: 15225 },
        { productId: 'prod_tea', name: 'Shan Green Tea 50g', qty: 1, unitPrice: 4725, amount: 4725 },
      ],
      restock: true,
      reason: 'Double click same key',
      idempotencyKey: 'ref_race_same',
      auth: ownerAuth,
    }),
  ]);
  const processedFlags = [resA1.alreadyProcessed, resA2.alreadyProcessed].sort();
  assert.deepEqual(processedFlags, [false, true]);
  assert.equal(storeA.getDoc(`stores/${STORE_ID}/products/prod_oil`)?.stock, 11);
  assert.equal(storeA.getDoc(`stores/${STORE_ID}/products/prod_tea`)?.stock, 21);
  assert.equal(storeA.listPrefix(`stores/${STORE_ID}/refunds/`).length, 1);

  // Case B: Distinct idempotency keys racing -> 1 succeeds, 1 rejects cleanly
  const storeB = new InMemoryRefundStore();
  const saleB = seedInv5687(storeB);
  const settled = await Promise.allSettled([
    storeB.runRefundTx({
      storeId: STORE_ID,
      saleId: saleB,
      refundItems: [
        { productId: 'prod_oil', name: 'Cold-Pressed Sesame Oil 500ml', qty: 1, unitPrice: 15225, amount: 15225 },
        { productId: 'prod_tea', name: 'Shan Green Tea 50g', qty: 1, unitPrice: 4725, amount: 4725 },
      ],
      restock: true,
      reason: 'Tab 1',
      idempotencyKey: 'ref_race_tab1',
      auth: ownerAuth,
    }),
    storeB.runRefundTx({
      storeId: STORE_ID,
      saleId: saleB,
      refundItems: [
        { productId: 'prod_oil', name: 'Cold-Pressed Sesame Oil 500ml', qty: 1, unitPrice: 15225, amount: 15225 },
        { productId: 'prod_tea', name: 'Shan Green Tea 50g', qty: 1, unitPrice: 4725, amount: 4725 },
      ],
      restock: true,
      reason: 'Tab 2',
      idempotencyKey: 'ref_race_tab2',
      auth: ownerAuth,
    }),
  ]);
  assert.equal(settled.filter((s) => s.status === 'fulfilled').length, 1);
  assert.equal(settled.filter((s) => s.status === 'rejected').length, 1);
  assert.equal(storeB.getDoc(`stores/${STORE_ID}/products/prod_oil`)?.stock, 11);
  assert.equal(storeB.getDoc(`stores/${STORE_ID}/products/prod_tea`)?.stock, 21);
  assert.equal(storeB.listPrefix(`stores/${STORE_ID}/refunds/`).length, 1);
});

test('P0-6: refund without inventory restoration leaves stock, FIFO lots, and movements untouched', async () => {
  const store = new InMemoryRefundStore();
  const saleId = seedInv5687(store);

  const res = await store.runRefundTx({
    storeId: STORE_ID,
    saleId,
    refundItems: [
      { productId: 'prod_oil', name: 'Cold-Pressed Sesame Oil 500ml', qty: 1, unitPrice: 15225, amount: 15225 },
    ],
    restock: false,
    reason: 'Damaged bottle — do not restock',
    idempotencyKey: 'ref_no_restock',
    auth: ownerAuth,
  });

  assert.equal(res.newStatus, 'partial_refund');
  assert.equal(res.refundAmount, 15225);
  assert.equal(store.getDoc(`stores/${STORE_ID}/products/prod_oil`)?.stock, 10);
  assert.equal(store.getDoc(`stores/${STORE_ID}/products/prod_tea`)?.stock, 20);
  assert.equal(store.listPrefix(`stores/${STORE_ID}/fifoLots/`).length, 0);
  assert.equal(store.listPrefix(`stores/${STORE_ID}/inventoryMovements/`).length, 0);
  assert.equal(store.listPrefix(`stores/${STORE_ID}/refunds/`).length, 1);
  assert.equal(store.listPrefix(`stores/${STORE_ID}/auditLogs/`).length, 1);
});

test('P0-7: unauthorized users, cross-tenant actors, platform admin, and invalid licenses are rejected', async () => {
  const store = new InMemoryRefundStore();
  const saleId = seedInv5687(store);
  store.members.set(`${STORE_ID}:viewer_test_com`, { role: 'viewer', status: 'active' });
  store.members.set(`${STORE_ID}:wh_test_com`, { role: 'warehouse', status: 'active' });
  store.members.set(`${STORE_ID}:susp_test_com`, { role: 'cashier', status: 'suspended' });
  store.members.set(`${STORE_ID}:cashier_test_com`, { role: 'cashier', status: 'active' });

  const deniedUsers: SimAuth[] = [
    { uid: 'u1', email: 'viewer@test.com', emailVerified: true },
    { uid: 'u2', email: 'wh@test.com', emailVerified: true },
    { uid: 'u3', email: 'susp@test.com', emailVerified: true },
    { uid: 'u4', email: 'cashier@test.com', emailVerified: false },
    { uid: 'u5', email: 'attacker@otherstore.com', emailVerified: true },
    { uid: 'u6', email: PLATFORM_ADMIN_EMAIL, emailVerified: true },
  ];

  for (const auth of deniedUsers) {
    await assert.rejects(
      () =>
        store.runRefundTx({
          storeId: STORE_ID,
          saleId,
          refundItems: [
            { productId: 'prod_tea', name: 'Shan Green Tea 50g', qty: 1, unitPrice: 4725, amount: 4725 },
          ],
          restock: true,
          reason: 'Unauthorized attempt',
          idempotencyKey: `ref_denied_${auth.uid}`,
          auth,
        }),
      /permission/i,
    );
  }

  // Disabled sync license blocks even the store owner
  store.license = { ...store.license!, syncEnabled: false };
  await assert.rejects(
    () =>
      store.runRefundTx({
        storeId: STORE_ID,
        saleId,
        refundItems: [
          { productId: 'prod_tea', name: 'Shan Green Tea 50g', qty: 1, unitPrice: 4725, amount: 4725 },
        ],
        restock: true,
        reason: 'Sync off',
        idempotencyKey: 'ref_sync_off',
        auth: ownerAuth,
      }),
    /permission/i,
  );

  // Restore active license: active cashier succeeds
  store.license = { ...store.license!, syncEnabled: true };
  const cashierRes = await store.runRefundTx({
    storeId: STORE_ID,
    saleId,
    refundItems: [
      { productId: 'prod_tea', name: 'Shan Green Tea 50g', qty: 1, unitPrice: 4725, amount: 4725 },
    ],
    restock: true,
    reason: 'Authorized cashier return',
    idempotencyKey: 'ref_cashier_ok',
    auth: { uid: 'u4', email: 'cashier@test.com', emailVerified: true },
  });
  assert.equal(cashierRes.newStatus, 'partial_refund');
});

test('P0-8: retry after simulated transient failure rolls back cleanly and never duplicates', async () => {
  const store = new InMemoryRefundStore();
  const saleId = seedInv5687(store);
  store.failNextCommitTimes = 1;

  // First attempt fails at commit -> 100% rolled back
  await assert.rejects(
    () =>
      store.runRefundTx({
        storeId: STORE_ID,
        saleId,
        refundItems: [
          { productId: 'prod_oil', name: 'Cold-Pressed Sesame Oil 500ml', qty: 1, unitPrice: 15225, amount: 15225 },
          { productId: 'prod_tea', name: 'Shan Green Tea 50g', qty: 1, unitPrice: 4725, amount: 4725 },
        ],
        restock: true,
        reason: 'Transient failure test',
        idempotencyKey: 'ref_retry_1',
        auth: ownerAuth,
      }),
    /Simulated transient/i,
  );
  assert.equal(store.getDoc(`stores/${STORE_ID}/sales/${saleId}`)?.status, 'completed');
  assert.equal(store.getDoc(`stores/${STORE_ID}/sales/${saleId}`)?.refundedAmount, 0);
  assert.equal(store.getDoc(`stores/${STORE_ID}/products/prod_oil`)?.stock, 10);
  assert.equal(store.getDoc(`stores/${STORE_ID}/products/prod_tea`)?.stock, 20);
  assert.equal(store.listPrefix(`stores/${STORE_ID}/refunds/`).length, 0);
  assert.equal(store.listPrefix(`stores/${STORE_ID}/fifoLots/`).length, 0);

  // Retry with the same idempotencyKey commits once cleanly
  const retryOk = await store.runRefundTx({
    storeId: STORE_ID,
    saleId,
    refundItems: [
      { productId: 'prod_oil', name: 'Cold-Pressed Sesame Oil 500ml', qty: 1, unitPrice: 15225, amount: 15225 },
      { productId: 'prod_tea', name: 'Shan Green Tea 50g', qty: 1, unitPrice: 4725, amount: 4725 },
    ],
    restock: true,
    reason: 'Transient failure test',
    idempotencyKey: 'ref_retry_1',
    auth: ownerAuth,
  });
  assert.equal(retryOk.alreadyProcessed, false);
  assert.equal(retryOk.newStatus, 'refunded');

  // Re-sending after commit (e.g. lost ACK) is an idempotent no-op
  const replay = await store.runRefundTx({
    storeId: STORE_ID,
    saleId,
    refundItems: [
      { productId: 'prod_oil', name: 'Cold-Pressed Sesame Oil 500ml', qty: 1, unitPrice: 15225, amount: 15225 },
      { productId: 'prod_tea', name: 'Shan Green Tea 50g', qty: 1, unitPrice: 4725, amount: 4725 },
    ],
    restock: true,
    reason: 'Transient failure test',
    idempotencyKey: 'ref_retry_1',
    auth: ownerAuth,
  });
  assert.equal(replay.alreadyProcessed, true);
  assert.equal(store.getDoc(`stores/${STORE_ID}/products/prod_oil`)?.stock, 11);
  assert.equal(store.getDoc(`stores/${STORE_ID}/products/prod_tea`)?.stock, 21);
  assert.equal(store.listPrefix(`stores/${STORE_ID}/refunds/`).length, 1);
  assert.equal(store.listPrefix(`stores/${STORE_ID}/fifoLots/`).length, 2);
});

test('P0-9: firestore.rules refund write paths use single-fetch license lookups without weakening security', () => {
  const rules = readFileSync(resolve(process.cwd(), 'firestore.rules'), 'utf8');

  const extractRule = (header: string, nextHeader: string): string => {
    const start = rules.indexOf(header);
    assert.ok(start !== -1, `Missing rules section: ${header}`);
    const end = rules.indexOf(nextHeader, start + header.length);
    assert.ok(end !== -1, `Missing end marker: ${nextHeader}`);
    return rules.slice(start, end);
  };

  const extractClause = (block: string, clause: string, nextClause: string): string => {
    const start = block.indexOf(clause);
    assert.ok(start !== -1, `Missing clause: ${clause}`);
    const end = block.indexOf(nextClause, start + clause.length);
    assert.ok(end !== -1, `Missing next clause: ${nextClause}`);
    return block.slice(start, end);
  };

  const fifoBlock = extractRule('match /fifoLots/{lotId}', 'match /customers/{customerId}');
  const fifoCreate = extractClause(fifoBlock, 'allow create:', 'allow update:');
  assert.equal((fifoCreate.match(/exists\(licensePath\(storeId\)\)/g) ?? []).length, 1);
  assert.match(fifoCreate, /isSyncAndOwnerOrRole\(storeId, get\(licensePath\(storeId\)\)\.data, \['admin', 'manager', 'warehouse', 'cashier'\]\)/);
  assert.doesNotMatch(fifoCreate, /isTenantSyncAuthorized|canManageStock|canSell|isManagerUp/);

  const salesBlock = extractRule('match /sales/{saleId}', 'match /purchases/{purchaseId}');
  const salesUpdate = extractClause(salesBlock, 'allow update:', 'allow delete:');
  assert.equal((salesUpdate.match(/exists\(licensePath\(storeId\)\)/g) ?? []).length, 1);
  assert.match(salesUpdate, /isDocInTenant\(storeId\)/);
  assert.match(salesUpdate, /isSyncAndOwnerOrRole\(storeId, get\(licensePath\(storeId\)\)\.data, \['admin', 'manager', 'cashier'\]\)/);
  assert.match(salesUpdate, /isSyncAndOwnerOrRole\(storeId, get\(licensePath\(storeId\)\)\.data, \['admin', 'manager'\]\)/);
  assert.doesNotMatch(salesUpdate, /isTenantSyncAuthorized|canManageStock|canSell|isManagerUp/);

  const refundsBlock = extractRule('match /refunds/{refundId}', 'match /inventoryMovements/{movementId}');
  const refundsCreate = extractClause(refundsBlock, 'allow create:', 'allow update:');
  assert.equal((refundsCreate.match(/exists\(licensePath\(storeId\)\)/g) ?? []).length, 1);
  assert.match(refundsCreate, /isSyncAndOwnerOrRole\(storeId, get\(licensePath\(storeId\)\)\.data, \['admin', 'manager', 'cashier'\]\)/);
  assert.match(refundsBlock, /allow update:\s*if false;/);
  assert.doesNotMatch(refundsCreate, /isTenantSyncAuthorized|canManageStock|canSell|isManagerUp/);
});

test('P0-10: EVERY operational create/update rule under /stores/{storeId} stays single-fetch (no lookup bombs)', () => {
  const rules = readFileSync(resolve(process.cwd(), 'firestore.rules'), 'utf8');
  const storesStart = rules.indexOf('match /stores/{storeId}');
  assert.ok(storesStart !== -1, 'Missing match /stores/{storeId}');
  const storesBody = rules.slice(storesStart);

  // Extract every allow create / allow update clause in /stores/{storeId}
  const clauseRegex = /allow (create|update):[\s\S]*?;/g;
  const matches = storesBody.match(clauseRegex) ?? [];
  assert.ok(matches.length >= 25, `Expected >=25 store create/update clauses, found ${matches.length}`);

  for (const clause of matches) {
    // Skip pure immutable denies (allow update: if false;) and initial store doc create (no license yet)
    if (/allow update:\s*if false;/.test(clause)) continue;
    if (/isValidStore\(incoming\(\), storeId\)/.test(clause) && /allow create:/.test(clause)) continue;
    // Skip remote scan capability-token events (use licenseIsSyncActive directly)
    if (/isValidRemoteScanEvent/.test(clause)) continue;

    assert.doesNotMatch(
      clause,
      /\bisTenantSyncAuthorized\b|\bisTenantOperational\b|\bcanSell\b|\bcanManageStock\b|\bisManagerUp\b|\bisStoreOwnerOrAdmin\b|\bisStoreWriter\b/,
      `Stacked license/role helper found in store write rule:\n${clause}`,
    );
    const existsCount = (clause.match(/exists\(licensePath\(storeId\)\)/g) ?? []).length;
    assert.equal(existsCount, 1, `Expected exactly 1 exists(licensePath(storeId)) in:\n${clause}`);
  }
});

test('P0-11: INV-261224-9662 partial refund (qty 2, refund 1 then 1) reconciles cleanly and rules avoid ternary', () => {
  const rules = readFileSync(resolve(process.cwd(), 'firestore.rules'), 'utf8');
  const salesStart = rules.indexOf('match /sales/{saleId}');
  const salesEnd = rules.indexOf('// Purchase orders', salesStart);
  const salesRules = rules.slice(salesStart, salesEnd);
  assert.doesNotMatch(salesRules, /\?/, 'sales rules should use explicit boolean logic instead of ternary');
  assert.match(salesRules, /incoming\(\)\.refundedAmount >= existing\(\)\.total && incoming\(\)\.status == 'refunded'/);
  assert.match(salesRules, /incoming\(\)\.refundedAmount < existing\(\)\.total && incoming\(\)\.status == 'partial_refund'/);

  const sale = makeSale({
    id: 'sale_bf9df543012e400dbbf59913db6623ee',
    invoiceNo: 'INV-261224-9662',
    subtotal: 48000,
    discountAmount: 0,
    taxAmount: 2400,
    total: 50400,
    totalCogs: 34000,
    grossProfit: 14000,
    refundedAmount: 0,
    status: 'completed',
    items: [
      {
        productId: 'prod_jasmine_rice',
        sku: 'NX-RICE-03',
        name: 'Premium Jasmine Rice 5kg',
        qty: 2,
        unitPrice: 24000,
        discount: 0,
        lineTotal: 48000,
        unitCogs: 17000,
        lineCogs: 34000,
      },
    ],
  });

  // Step 1: refund 1 of 2 units
  const state1 = computeSaleRefundState(sale, []);
  const plan1 = buildRefundPlanFromQuantities(state1, { prod_jasmine_rice: 1 });
  assert.ok(plan1);
  assert.equal(plan1.newStatus, 'partial_refund');
  assert.ok(plan1.newRefundedAmount > 0 && plan1.newRefundedAmount < sale.total);
  const validated1 = validateRefundSubmission(state1, plan1.items);
  assert.equal(validated1.newStatus, 'partial_refund');
  assert.equal(validated1.newRefundedAmount, plan1.newRefundedAmount);

  // Step 2: refund the remaining 1 unit -> full refunded matching exact total
  const saleAfter1: Sale = {
    ...sale,
    status: validated1.newStatus,
    refundedAmount: validated1.newRefundedAmount,
  };
  const ref1: Refund = {
    id: 'ref_step_1',
    ownerId: sale.ownerId,
    saleId: sale.id,
    invoiceNo: sale.invoiceNo,
    items: validated1.items,
    refundAmount: validated1.totalRefund,
    restock: true,
    reason: 'Partial return',
  };
  const state2 = computeSaleRefundState(saleAfter1, [ref1]);
  assert.equal(state2.lines[0].remainingQty, 1);
  const plan2 = buildRefundPlanFromQuantities(state2, { prod_jasmine_rice: 1 });
  assert.ok(plan2);
  assert.equal(plan2.newStatus, 'refunded');
  assert.equal(plan2.newRefundedAmount, 50400);
  const validated2 = validateRefundSubmission(state2, plan2.items);
  assert.equal(validated2.newStatus, 'refunded');
  assert.equal(validated2.newRefundedAmount, 50400);

  // Step 3: any further refund attempt is rejected
  const state3 = computeSaleRefundState(
    { ...saleAfter1, status: validated2.newStatus, refundedAmount: validated2.newRefundedAmount },
    [ref1, { ...ref1, id: 'ref_step_2', items: validated2.items, refundAmount: validated2.totalRefund }],
  );
  assert.equal(state3.canRefund, false);
});

test('P0-12: INV-261227-8418 (sold 4, refund 2, then attempt 4) blocks over-refund even when priorRefunds is missing', () => {
  const baseSale = makeSale({
    id: 'sale_inv_8418',
    invoiceNo: 'INV-261227-8418',
    subtotal: 74000,
    discountAmount: 0,
    taxAmount: 3700,
    total: 77700,
    totalCogs: 44800,
    grossProfit: 29200,
    refundedAmount: 0,
    status: 'completed',
    items: [
      {
        productId: 'prod_coffee_blend',
        sku: 'NX-COF-02',
        name: 'Eclipse Coffee Beans 250g',
        qty: 4,
        unitPrice: 18500,
        discount: 0,
        lineTotal: 74000,
        unitCogs: 11200,
        lineCogs: 44800,
      },
    ],
  });

  // Start stock 134 -> sell 4 -> stock is 130
  let stock = 134 - 4;
  assert.equal(stock, 130);

  // First partial refund: 2 units (37,000 Ks) -> stock becomes 132
  const state1 = computeSaleRefundState(baseSale, []);
  const plan1 = buildRefundPlanFromQuantities(state1, { prod_coffee_blend: 2 });
  assert.ok(plan1);
  assert.equal(plan1.totalRefund, 37000);
  assert.equal(plan1.newStatus, 'partial_refund');
  assert.deepEqual(plan1.nextRefundedQtyByProduct, { prod_coffee_blend: 2 });
  stock += 2;
  assert.equal(stock, 132);

  // Case A: Legacy sale doc without refundedQtyByProduct AND missing priorRefunds ([]) MUST be hard-blocked!
  const legacyPartialSale: Sale = {
    ...baseSale,
    status: 'partial_refund',
    refundedAmount: 37000,
  };
  const mismatchState = computeSaleRefundState(legacyPartialSale, []);
  assert.equal(mismatchState.hasRefundHistoryMismatch, true);
  assert.equal(mismatchState.canRefund, false);
  assert.throws(
    () =>
      validateRefundSubmission(mismatchState, [
        { productId: 'prod_coffee_blend', name: 'Eclipse Coffee Beans 250g', qty: 4, unitPrice: 18500, amount: 40700 },
      ]),
    /Cannot verify previously refunded item quantities/i,
  );

  // Case B: Modern sale doc WITH refundedQtyByProduct={prod_coffee_blend: 2}, even if priorRefunds is empty ([]),
  // STILL strictly caps remainingQty at 2 and blocks qty=4!
  const modernPartialSale: Sale = {
    ...baseSale,
    status: 'partial_refund',
    refundedAmount: 37000,
    refundedQtyByProduct: { prod_coffee_blend: 2 },
  };
  const cappedState = computeSaleRefundState(modernPartialSale, []);
  assert.equal(cappedState.lineMap.get('prod_coffee_blend')?.alreadyRefundedQty, 2);
  assert.equal(cappedState.lineMap.get('prod_coffee_blend')?.remainingQty, 2);
  assert.equal(cappedState.remainingAmount, 40700);
  assert.throws(
    () =>
      validateRefundSubmission(cappedState, [
        { productId: 'prod_coffee_blend', name: 'Eclipse Coffee Beans 250g', qty: 4, unitPrice: 10175, amount: 40700 },
      ]),
    /Only 2 remaining refundable/i,
  );

  // Refunding the exact remaining 2 units completes the invoice and restores stock to 134 (NEVER 136!)
  const finalPlan = buildRefundPlanFromQuantities(cappedState, { prod_coffee_blend: 4 });
  assert.ok(finalPlan);
  assert.deepEqual(finalPlan.items.map((i) => i.qty), [2]);
  assert.equal(finalPlan.totalRefund, 40700);
  assert.equal(finalPlan.newRefundedAmount, 77700);
  assert.equal(finalPlan.newStatus, 'refunded');
  assert.deepEqual(finalPlan.nextRefundedQtyByProduct, { prod_coffee_blend: 4 });
  stock += finalPlan.items[0].qty;
  assert.equal(stock, 134);
});



