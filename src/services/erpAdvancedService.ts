import {
  collection,
  deleteDoc,
  doc,
  runTransaction,
  serverTimestamp,
  setDoc,
  updateDoc,
  writeBatch,
} from 'firebase/firestore';
import { syncManager } from '../lib/syncManager';
import {
  OperationType,
  auth,
  commitOfflineSafe,
  db,
  handleFirestoreError,
} from '../lib/firebase';
import { sanitizeId, todayIsoDate } from '../lib/format';
import { normalizeDateInput } from '../lib/expiry';
import { assertTenantScope, toSafeDocId } from '../lib/resilience';
import { buildShiftVarianceJournalEntry } from '../lib/accounting';
import type {
  Category,
  Customer,
  CustomerTier,
  Expense,
  ExpenseCategory,
  PricingDiscountType,
  PricingRule,
  PricingRuleScope,
  PricingRuleType,
  Product,
  Shift,
  Supplier,
} from '../types/erp';

function subCol(storeId: string, name: string) {
  return collection(db, 'stores', assertTenantScope(storeId), name);
}

function makeAudit(storeId: string, action: string, entity: string, summary: string, entityRef?: string) {
  const payload: Record<string, unknown> = {
    ownerId: storeId,
    action: action.slice(0, 64),
    entity: entity.slice(0, 64),
    summary: summary.slice(0, 300),
    createdAt: serverTimestamp(),
  };
  if (entityRef) payload.entityRef = entityRef.slice(0, 80);
  if (auth.currentUser?.email) payload.actorEmail = auth.currentUser.email.slice(0, 120);
  return payload;
}

// Pricing Rules CRUD
export interface SavePricingRuleInput {
  id?: string;
  name: string;
  ruleType: PricingRuleType;
  scope: PricingRuleScope;
  targetId?: string;
  customerTier: 'all' | CustomerTier;
  minQty: number;
  discountType: PricingDiscountType;
  discountValue: number;
  startDate?: string;
  endDate?: string;
  priority: number;
  isActive: boolean;
}

export async function savePricingRule(storeId: string, input: SavePricingRuleInput) {
  const col = subCol(storeId, 'pricingRules');
  const ref = input.id ? doc(col, input.id) : doc(col);
  try {
    const payload: Record<string, unknown> = {
      name: input.name.trim().slice(0, 100),
      ruleType: input.ruleType,
      scope: input.scope,
      customerTier: input.customerTier,
      minQty: Math.max(1, Math.floor(input.minQty || 1)),
      discountType: input.discountType,
      discountValue: Math.max(0, Number(input.discountValue) || 0),
      priority: Math.max(0, Math.min(1000, Math.floor(input.priority || 0))),
      isActive: input.isActive,
      updatedAt: serverTimestamp(),
    };
    if (input.scope !== 'all' && input.targetId?.trim()) {
      payload.targetId = sanitizeId(input.targetId.trim());
    }
    if (input.startDate?.trim()) payload.startDate = input.startDate.trim().slice(0, 10);
    if (input.endDate?.trim()) payload.endDate = input.endDate.trim().slice(0, 10);

    if (input.id) {
      await commitOfflineSafe(updateDoc(ref, payload), `Update pricing rule: ${input.name}`);
    } else {
      await commitOfflineSafe(
        setDoc(ref, {
          ownerId: storeId,
          ...payload,
          createdAt: serverTimestamp(),
        }),
        `Add pricing rule: ${input.name}`,
      );
    }
    await commitOfflineSafe(
      setDoc(
        doc(subCol(storeId, 'auditLogs')),
        makeAudit(storeId, input.id ? 'UPDATE' : 'CREATE', 'pricingRule', `${input.id ? 'Updated' : 'Created'} pricing rule: ${input.name}`),
      ),
      'Audit: pricing rule',
    );
  } catch (error) {
    handleFirestoreError(error, input.id ? OperationType.UPDATE : OperationType.CREATE, `stores/${storeId}/pricingRules/${ref.id}`);
  }
}

export async function removePricingRule(storeId: string, rule: PricingRule) {
  try {
    await commitOfflineSafe(deleteDoc(doc(subCol(storeId, 'pricingRules'), rule.id)), `Delete rule: ${rule.name}`);
    await commitOfflineSafe(
      setDoc(
        doc(subCol(storeId, 'auditLogs')),
        makeAudit(storeId, 'DELETE', 'pricingRule', `Deleted pricing rule: ${rule.name}`),
      ),
      'Audit: delete rule',
    );
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, `stores/${storeId}/pricingRules/${rule.id}`);
  }
}

// Expenses CRUD
export interface SaveExpenseInput {
  id?: string;
  category: ExpenseCategory;
  title: string;
  amount: number;
  expenseDate: string;
  paymentMethod: Expense['paymentMethod'];
  note?: string;
}

export async function saveExpense(storeId: string, input: SaveExpenseInput) {
  const col = subCol(storeId, 'expenses');
  const ref = input.id ? doc(col, input.id) : doc(col);
  try {
    const payload: Record<string, unknown> = {
      category: input.category,
      title: input.title.trim().slice(0, 140),
      amount: Math.max(1, Math.round(Number(input.amount) || 0)),
      expenseDate: input.expenseDate,
      paymentMethod: input.paymentMethod,
      updatedAt: serverTimestamp(),
    };
    if (input.note?.trim()) payload.note = input.note.trim().slice(0, 240);

    if (input.id) {
      await commitOfflineSafe(updateDoc(ref, payload), `Update expense: ${input.title}`);
    } else {
      await commitOfflineSafe(
        setDoc(ref, {
          ownerId: storeId,
          ...payload,
          createdAt: serverTimestamp(),
        }),
        `Add expense: ${input.title}`,
      );
    }
    await commitOfflineSafe(
      setDoc(
        doc(subCol(storeId, 'auditLogs')),
        makeAudit(storeId, input.id ? 'UPDATE' : 'CREATE', 'expense', `${input.title} · ${payload.amount}`),
      ),
      'Audit: expense',
    );
  } catch (error) {
    handleFirestoreError(error, input.id ? OperationType.UPDATE : OperationType.CREATE, `stores/${storeId}/expenses/${ref.id}`);
  }
}

export async function removeExpense(storeId: string, exp: Expense) {
  try {
    await commitOfflineSafe(deleteDoc(doc(subCol(storeId, 'expenses'), exp.id)), `Delete expense: ${exp.title}`);
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, `stores/${storeId}/expenses/${exp.id}`);
  }
}

// Cash Register Shifts
export async function openShift(storeId: string, openingCash: number) {
  const ref = doc(subCol(storeId, 'shifts'));
  const safeOpen = Math.max(0, Math.round(openingCash));
  try {
    const batch = writeBatch(db);
    batch.set(ref, {
      ownerId: storeId,
      status: 'open',
      cashierEmail: (auth.currentUser?.email ?? '').slice(0, 120),
      openingCash: safeOpen,
      cashSalesTotal: 0,
      payInTotal: 0,
      payOutSupplierCash: 0,
      payOutExpensesCash: 0,
      payOutOtherCash: 0,
      expectedCash: safeOpen,
      openedAtMs: Date.now(),
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    batch.set(
      doc(subCol(storeId, 'auditLogs')),
      makeAudit(storeId, 'OPEN_SHIFT', 'shift', `Opened cash register shift with float ${safeOpen}`),
    );
    await commitOfflineSafe(batch.commit(), `Open shift (${safeOpen})`);
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, `stores/${storeId}/shifts/${ref.id}`);
  }
}

export async function closeShift(
  storeId: string,
  shift: Shift,
  liveCashSales: number,
  actualCash: number,
  note: string,
  drawerTotals?: {
    payInTotal: number;
    payOutSupplierCash: number;
    payOutExpensesCash: number;
    payOutOtherCash: number;
  },
) {
  const payInTotal = Math.max(0, Math.round(drawerTotals?.payInTotal ?? shift.payInTotal ?? 0));
  const payOutSupplierCash = Math.max(
    0,
    Math.round(drawerTotals?.payOutSupplierCash ?? shift.payOutSupplierCash ?? 0),
  );
  const payOutExpensesCash = Math.max(
    0,
    Math.round(drawerTotals?.payOutExpensesCash ?? shift.payOutExpensesCash ?? 0),
  );
  const payOutOtherCash = Math.max(
    0,
    Math.round(drawerTotals?.payOutOtherCash ?? shift.payOutOtherCash ?? 0),
  );
  const expected = Math.max(
    0,
    Math.round(
      shift.openingCash +
        liveCashSales +
        payInTotal -
        payOutSupplierCash -
        payOutExpensesCash -
        payOutOtherCash,
    ),
  );
  const actual = Math.max(0, Math.round(actualCash));
  const variance = actual - expected;
  const shiftRef = doc(subCol(storeId, 'shifts'), shift.id);
  try {
    if (syncManager.isEffectivelyOnline()) {
      await runTransaction(db, async (tx) => {
        const snap = await tx.get(shiftRef);
        if (!snap.exists()) {
          throw new Error('Cash register shift no longer exists.');
        }
        const live = snap.data() as Partial<Shift>;
        if (live.status !== 'open') {
          throw new Error('Cash register shift is already closed.');
        }
        const liveOpen = Math.max(0, Math.round(Number(live.openingCash) || 0));
        const livePayIn = Math.max(0, Math.round(drawerTotals?.payInTotal ?? Number(live.payInTotal) ?? 0));
        const livePayOutSup = Math.max(0, Math.round(drawerTotals?.payOutSupplierCash ?? Number(live.payOutSupplierCash) ?? 0));
        const livePayOutExp = Math.max(0, Math.round(drawerTotals?.payOutExpensesCash ?? Number(live.payOutExpensesCash) ?? 0));
        const livePayOutOther = Math.max(0, Math.round(drawerTotals?.payOutOtherCash ?? Number(live.payOutOtherCash) ?? 0));
        const liveCash = Math.max(0, Math.round(Math.max(liveCashSales, Number(live.cashSalesTotal) || 0)));
        const liveExpected = Math.max(
          0,
          Math.round(liveOpen + liveCash + livePayIn - livePayOutSup - livePayOutExp - livePayOutOther),
        );
        const liveVariance = actual - liveExpected;

        tx.update(shiftRef, {
          status: 'closed',
          cashSalesTotal: liveCash,
          payInTotal: livePayIn,
          payOutSupplierCash: livePayOutSup,
          payOutExpensesCash: livePayOutExp,
          payOutOtherCash: livePayOutOther,
          expectedCash: liveExpected,
          actualCash: actual,
          variance: liveVariance,
          closedAtMs: Date.now(),
          note: note.trim().slice(0, 240),
          updatedAt: serverTimestamp(),
        });
        tx.set(
          doc(subCol(storeId, 'auditLogs')),
          makeAudit(
            storeId,
            'CLOSE_SHIFT',
            'shift',
            `Closed shift · Expected ${liveExpected}, Counted ${actual}, Variance ${liveVariance} (SupPayOut ${livePayOutSup})`,
          ),
        );
        const varJe = buildShiftVarianceJournalEntry({
          storeId,
          shiftId: shift.id,
          variance: liveVariance,
          closeDate: todayIsoDate(),
          note: note.trim() || 'Register close variance',
          actorEmail: auth.currentUser?.email || undefined,
        });
        if (varJe) {
          tx.set(doc(subCol(storeId, 'journalEntries'), toSafeDocId(`je_shift_var_${shift.id}`, 'je')), {
            ...varJe,
            createdAt: serverTimestamp(),
          });
        }
      });
    } else {
      const batch = writeBatch(db);
      batch.update(shiftRef, {
        status: 'closed',
        cashSalesTotal: Math.max(0, Math.round(liveCashSales)),
        payInTotal,
        payOutSupplierCash,
        payOutExpensesCash,
        payOutOtherCash,
        expectedCash: expected,
        actualCash: actual,
        variance,
        closedAtMs: Date.now(),
        note: note.trim().slice(0, 240),
        updatedAt: serverTimestamp(),
      });
      batch.set(
        doc(subCol(storeId, 'auditLogs')),
        makeAudit(
          storeId,
          'CLOSE_SHIFT',
          'shift',
          `Closed shift · Expected ${expected}, Counted ${actual}, Variance ${variance} (SupPayOut ${payOutSupplierCash})`,
        ),
      );
      const varJe = buildShiftVarianceJournalEntry({
        storeId,
        shiftId: shift.id,
        variance,
        closeDate: todayIsoDate(),
        note: note.trim() || 'Register close variance',
        actorEmail: auth.currentUser?.email || undefined,
      });
      if (varJe) {
        batch.set(doc(subCol(storeId, 'journalEntries'), toSafeDocId(`je_shift_var_${shift.id}`, 'je')), {
          ...varJe,
          createdAt: serverTimestamp(),
        });
      }
      await commitOfflineSafe(batch.commit(), `Close shift (${actual})`);
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `stores/${storeId}/shifts/${shift.id}`);
  }
}

// Store Admin PIN / Security Lock
export async function updateStoreAdminPin(
  storeId: string,
  adminPinHash: string,
  adminPinSalt: string,
  lockEnabled: boolean,
) {
  try {
    await commitOfflineSafe(
      updateDoc(doc(db, 'stores', storeId), {
        adminPinHash,
        adminPinSalt,
        lockEnabled,
        updatedAt: serverTimestamp(),
      }),
      'Update store admin PIN',
    );
    await commitOfflineSafe(
      setDoc(
        doc(subCol(storeId, 'auditLogs')),
        makeAudit(storeId, 'SECURITY', 'settings', 'Updated store admin security password / PIN.'),
      ),
      'Audit: update PIN',
    );
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `stores/${storeId}`);
  }
}

export async function toggleStoreLock(storeId: string, lockEnabled: boolean) {
  try {
    await commitOfflineSafe(
      updateDoc(doc(db, 'stores', storeId), {
        lockEnabled,
        updatedAt: serverTimestamp(),
      }),
      'Toggle store auto-lock',
    );
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `stores/${storeId}`);
  }
}

// Batch Import Helpers (chunked safely under Firestore's 500 write limit)
export interface ProductImportRow {
  sku: string;
  barcode?: string;
  name: string;
  nameMm?: string;
  brand?: string;
  categoryName?: string;
  unit: string;
  cost: number;
  retailPrice: number;
  wholesalePrice: number;
  stock: number;
  minStock: number;
  batchNo?: string;
  mfgDate?: string;
  expiryDate?: string;
  location?: string;
  supplierName?: string;
  description?: string;
}

export async function batchImportProducts(params: {
  storeId: string;
  rows: ProductImportRow[];
  existingProducts: Product[];
  categories: Category[];
  warehouseId: string;
  updateExisting: boolean;
}): Promise<{ created: number; updated: number; skipped: number }> {
  const { storeId, rows, existingProducts, categories, warehouseId, updateExisting } = params;
  const bySku = new Map(existingProducts.map((p) => [p.sku.toLowerCase(), p]));
  const catByName = new Map(categories.map((c) => [c.name.toLowerCase(), c.id]));
  const fallbackCatId = categories[0]?.id ?? 'cat_general';

  let created = 0;
  let updated = 0;
  let skipped = 0;
  const ops: ((b: ReturnType<typeof writeBatch>) => void)[] = [];

  for (const row of rows) {
    const skuKey = row.sku.trim().toLowerCase();
    if (!skuKey || !row.name.trim()) {
      skipped += 1;
      continue;
    }

    let categoryId = fallbackCatId;
    if (row.categoryName?.trim()) {
      const catKey = row.categoryName.trim().toLowerCase();
      if (catByName.has(catKey)) {
        categoryId = catByName.get(catKey)!;
      } else {
        const newCatId = `cat_${sanitizeId(catKey)}`;
        catByName.set(catKey, newCatId);
        categoryId = newCatId;
        ops.push((b) =>
          b.set(doc(subCol(storeId, 'categories'), newCatId), {
            ownerId: storeId,
            name: row.categoryName!.trim().slice(0, 80),
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          }),
        );
      }
    }

    const cleanMfg = normalizeDateInput(row.mfgDate);
    const cleanExp = normalizeDateInput(row.expiryDate);

    const existing = bySku.get(skuKey);
    if (existing) {
      if (!updateExisting) {
        skipped += 1;
        continue;
      }
      updated += 1;
      ops.push((b) => {
        const upd: Record<string, unknown> = {
          sku: row.sku.trim().slice(0, 64),
          name: row.name.trim().slice(0, 140),
          categoryId,
          unit: (row.unit || 'pcs').trim().slice(0, 32),
          retailPrice: Math.max(0, row.retailPrice),
          wholesalePrice: Math.max(0, row.wholesalePrice || row.retailPrice),
          lastCost: Math.max(0, row.cost),
          minStock: Math.max(0, row.minStock),
          isActive: true,
          updatedAt: serverTimestamp(),
        };
        if (row.barcode?.trim()) upd.barcode = row.barcode.trim().slice(0, 64);
        if (row.nameMm?.trim()) upd.nameMm = row.nameMm.trim().slice(0, 180);
        if (row.brand?.trim()) upd.brand = row.brand.trim().slice(0, 80);
        if (row.batchNo?.trim()) upd.batchNo = row.batchNo.trim().slice(0, 64);
        if (cleanMfg) upd.mfgDate = cleanMfg;
        if (cleanExp) upd.expiryDate = cleanExp;
        if (row.location?.trim()) upd.location = row.location.trim().slice(0, 80);
        if (row.supplierName?.trim()) upd.supplierName = row.supplierName.trim().slice(0, 120);
        if (row.description?.trim()) upd.description = row.description.trim().slice(0, 300);
        b.update(doc(subCol(storeId, 'products'), existing.id), upd);
      });
    } else {
      created += 1;
      const prodRef = doc(subCol(storeId, 'products'));
      const qty = Math.max(0, Math.floor(row.stock));
      const cost = Math.max(0, row.cost);
      ops.push((b) => {
        const payload: Record<string, unknown> = {
          ownerId: storeId,
          sku: row.sku.trim().slice(0, 64),
          name: row.name.trim().slice(0, 140),
          categoryId,
          unit: (row.unit || 'pcs').trim().slice(0, 32),
          retailPrice: Math.max(0, row.retailPrice),
          wholesalePrice: Math.max(0, row.wholesalePrice || row.retailPrice),
          lastCost: cost,
          stock: qty,
          minStock: Math.max(0, row.minStock),
          isActive: true,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        };
        if (row.barcode?.trim()) payload.barcode = row.barcode.trim().slice(0, 64);
        if (row.nameMm?.trim()) payload.nameMm = row.nameMm.trim().slice(0, 180);
        if (row.brand?.trim()) payload.brand = row.brand.trim().slice(0, 80);
        if (row.batchNo?.trim()) payload.batchNo = row.batchNo.trim().slice(0, 64);
        if (cleanMfg) payload.mfgDate = cleanMfg;
        if (cleanExp) payload.expiryDate = cleanExp;
        if (row.location?.trim()) payload.location = row.location.trim().slice(0, 80);
        if (row.supplierName?.trim()) payload.supplierName = row.supplierName.trim().slice(0, 120);
        if (row.description?.trim()) payload.description = row.description.trim().slice(0, 300);
        b.set(prodRef, payload);

        if (qty > 0 && warehouseId) {
          const lotPayload: Record<string, unknown> = {
            ownerId: storeId,
            productId: prodRef.id,
            warehouseId,
            sourceType: 'opening',
            sourceRef: `IMP-${row.sku.trim().slice(0, 24)}`,
            unitCost: cost,
            qtyInitial: qty,
            qtyRemaining: qty,
            receivedAtMs: Date.now(),
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          };
          if (row.batchNo?.trim()) lotPayload.batchNo = row.batchNo.trim().slice(0, 64);
          if (cleanMfg) lotPayload.mfgDate = cleanMfg;
          if (cleanExp) lotPayload.expiryDate = cleanExp;
          b.set(doc(subCol(storeId, 'fifoLots')), lotPayload);
          b.set(doc(subCol(storeId, 'inventoryMovements')), {
            ownerId: storeId,
            productId: prodRef.id,
            productName: row.name.trim().slice(0, 140),
            warehouseId,
            type: 'opening',
            qtyChange: qty,
            unitCost: cost,
            refNo: 'BATCH-IMPORT',
            note: cleanExp ? `Batch CSV import (Exp: ${cleanExp})` : 'Batch CSV import opening stock',
            createdAt: serverTimestamp(),
          });
        }
      });
    }
  }

  try {
    const CHUNK = 120;
    for (let i = 0; i < ops.length; i += CHUNK) {
      const batch = writeBatch(db);
      for (const apply of ops.slice(i, i + CHUNK)) apply(batch);
      await commitOfflineSafe(batch.commit(), `Batch import products (${i + 1}–${Math.min(ops.length, i + CHUNK)})`);
    }
    await commitOfflineSafe(
      setDoc(
        doc(subCol(storeId, 'auditLogs')),
        makeAudit(storeId, 'BATCH_IMPORT', 'product', `Imported products: ${created} created, ${updated} updated, ${skipped} skipped`),
      ),
      'Audit: batch import products',
    );
    return { created, updated, skipped };
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `stores/${storeId}/products`);
  }
}

export async function batchImportCustomers(
  storeId: string,
  rows: { name: string; phone?: string; address?: string; tier?: string }[],
  existing: Customer[],
): Promise<{ created: number; skipped: number }> {
  const existingNames = new Set(existing.map((c) => c.name.toLowerCase()));
  let created = 0;
  let skipped = 0;
  const toCreate: typeof rows = [];
  for (const r of rows) {
    if (!r.name.trim() || existingNames.has(r.name.trim().toLowerCase())) {
      skipped += 1;
      continue;
    }
    existingNames.add(r.name.trim().toLowerCase());
    toCreate.push(r);
  }
  try {
    for (let i = 0; i < toCreate.length; i += 200) {
      const batch = writeBatch(db);
      for (const r of toCreate.slice(i, i + 200)) {
        const tier: CustomerTier =
          r.tier === 'wholesale' || r.tier === 'vip' ? r.tier : 'retail';
        const payload: Record<string, unknown> = {
          ownerId: storeId,
          name: r.name.trim().slice(0, 120),
          tier,
          balance: 0,
          totalSpent: 0,
          points: 0,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        };
        if (r.phone?.trim()) payload.phone = r.phone.trim().slice(0, 40);
        if (r.address?.trim()) payload.address = r.address.trim().slice(0, 240);
        batch.set(doc(subCol(storeId, 'customers')), payload);
        created += 1;
      }
      await commitOfflineSafe(batch.commit(), `Batch import customers`);
    }
    await commitOfflineSafe(
      setDoc(
        doc(subCol(storeId, 'auditLogs')),
        makeAudit(storeId, 'BATCH_IMPORT', 'customer', `Imported ${created} customers (${skipped} skipped)`),
      ),
      'Audit: batch import customers',
    );
    return { created, skipped };
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `stores/${storeId}/customers`);
  }
}

export async function batchImportSuppliers(
  storeId: string,
  rows: { name: string; contactName?: string; phone?: string; address?: string }[],
  existing: Supplier[],
): Promise<{ created: number; skipped: number }> {
  const existingNames = new Set(existing.map((s) => s.name.toLowerCase()));
  let created = 0;
  let skipped = 0;
  const toCreate: typeof rows = [];
  for (const r of rows) {
    if (!r.name.trim() || existingNames.has(r.name.trim().toLowerCase())) {
      skipped += 1;
      continue;
    }
    existingNames.add(r.name.trim().toLowerCase());
    toCreate.push(r);
  }
  try {
    for (let i = 0; i < toCreate.length; i += 200) {
      const batch = writeBatch(db);
      for (const r of toCreate.slice(i, i + 200)) {
        const payload: Record<string, unknown> = {
          ownerId: storeId,
          name: r.name.trim().slice(0, 120),
          balance: 0,
          totalPurchased: 0,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        };
        if (r.contactName?.trim()) payload.contactName = r.contactName.trim().slice(0, 100);
        if (r.phone?.trim()) payload.phone = r.phone.trim().slice(0, 40);
        if (r.address?.trim()) payload.address = r.address.trim().slice(0, 240);
        batch.set(doc(subCol(storeId, 'suppliers')), payload);
        created += 1;
      }
      await commitOfflineSafe(batch.commit(), `Batch import suppliers`);
    }
    await commitOfflineSafe(
      setDoc(
        doc(subCol(storeId, 'auditLogs')),
        makeAudit(storeId, 'BATCH_IMPORT', 'supplier', `Imported ${created} suppliers (${skipped} skipped)`),
      ),
      'Audit: batch import suppliers',
    );
    return { created, skipped };
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `stores/${storeId}/suppliers`);
  }
}

// Backup Restore (restores master records safely under current ownerId)
export interface StoreBackupPayload {
  schemaVersion: number;
  exportedAt: string;
  storeName: string;
  data: {
    categories?: Record<string, unknown>[];
    warehouses?: Record<string, unknown>[];
    products?: Record<string, unknown>[];
    customers?: Record<string, unknown>[];
    suppliers?: Record<string, unknown>[];
    pricingRules?: Record<string, unknown>[];
    expenses?: Record<string, unknown>[];
  };
}

export async function restoreMasterBackup(
  storeId: string,
  backup: StoreBackupPayload,
  selectedKeys: (keyof StoreBackupPayload['data'])[],
): Promise<number> {
  let restored = 0;
  const ops: ((b: ReturnType<typeof writeBatch>) => void)[] = [];

  for (const key of selectedKeys) {
    const records = backup.data[key];
    if (!Array.isArray(records)) continue;
    for (const raw of records) {
      const copy: Record<string, unknown> = { ...raw };
      const rawId = typeof copy.id === 'string' && copy.id.trim() ? sanitizeId(copy.id) : doc(subCol(storeId, key)).id;
      delete copy.id;
      copy.ownerId = storeId;
      copy.createdAt = serverTimestamp();
      copy.updatedAt = serverTimestamp();
      restored += 1;
      // Add monotonic sequence + timestamp suffix to prevent same-ms ID collisions
      const uniqueSuffix = `${Date.now().toString(36).slice(-4)}_${restored.toString(36)}`;
      const targetRef = doc(subCol(storeId, key), `${rawId}_r${uniqueSuffix}`);
      ops.push((b) => b.set(targetRef, copy));
    }
  }

  try {
    for (let i = 0; i < ops.length; i += 200) {
      const batch = writeBatch(db);
      for (const apply of ops.slice(i, i + 200)) apply(batch);
      await commitOfflineSafe(batch.commit(), `Restore backup batch`);
    }
    await commitOfflineSafe(
      setDoc(
        doc(subCol(storeId, 'auditLogs')),
        makeAudit(storeId, 'RESTORE_BACKUP', 'store', `Restored ${restored} records from backup snapshot (${backup.exportedAt})`),
      ),
      'Audit: restore backup',
    );
    return restored;
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `stores/${storeId}`);
  }
}
