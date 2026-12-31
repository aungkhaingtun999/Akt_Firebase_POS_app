import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it } from 'node:test';
import {
  LEGACY_TENANT_EMAIL_LOCK_COLLECTION,
  STORE_ID_REGISTRY_COLLECTION,
  TENANT_EMAIL_LOCKS_COLLECTION,
  assertIndependentStoreId,
  evaluateTenantEmailLock,
  generatePermanentStoreId,
  isCacheAuthorizedForUser,
  selectAuthoritativeLicenseForEmail,
  tenantEmailLockId,
  type TenantEmailLockRecord,
} from '../src/lib/tenantEmail';
import {
  PLATFORM_ADMIN_EMAIL,
  isLicenseBlocked,
  isTenantSyncAuthorized,
  verifyTenantAccess,
} from '../src/lib/saas';
import type { SubscriptionStatus, TenantLicense } from '../src/types/erp';

// ---------------------------------------------------------------------------
// Minimal MVCC Firestore simulator for concurrent registration & lock tests
// ---------------------------------------------------------------------------

interface SimDoc {
  data: Record<string, unknown>;
  rev: number;
}

class SimDb {
  private docs = new Map<string, SimDoc>();

  getRaw(path: string): Record<string, unknown> | undefined {
    const entry = this.docs.get(path);
    return entry ? structuredClone(entry.data) : undefined;
  }

  setRaw(path: string, data: Record<string, unknown>): void {
    const prev = this.docs.get(path);
    this.docs.set(path, { data: structuredClone(data), rev: (prev?.rev ?? 0) + 1 });
  }

  async runTransaction<T>(
    fn: (tx: {
      get: (path: string) => Promise<{ exists: () => boolean; data: () => Record<string, unknown> | undefined }>;
      set: (path: string, data: Record<string, unknown>) => void;
      update: (path: string, patch: Record<string, unknown>) => void;
    }) => Promise<T>,
    maxAttempts = 6,
  ): Promise<T> {
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const reads = new Map<string, number>();
      const writes = new Map<string, Record<string, unknown>>();
      const tx = {
        get: async (path: string) => {
          await Promise.resolve();
          const entry = this.docs.get(path);
          reads.set(path, entry?.rev ?? 0);
          return {
            exists: () => Boolean(entry),
            data: () => (entry ? structuredClone(entry.data) : undefined),
          };
        },
        set: (path: string, data: Record<string, unknown>) => {
          writes.set(path, structuredClone(data));
        },
        update: (path: string, patch: Record<string, unknown>) => {
          const base = writes.get(path) ?? this.docs.get(path)?.data;
          if (!base) throw new Error(`Missing document: ${path}`);
          writes.set(path, { ...structuredClone(base), ...structuredClone(patch) });
        },
      };

      const res = await fn(tx);
      let conflict = false;
      for (const [path, rev] of reads.entries()) {
        if ((this.docs.get(path)?.rev ?? 0) !== rev) {
          conflict = true;
          break;
        }
      }
      if (conflict) {
        if (attempt === maxAttempts) throw new Error('Transaction aborted due to contention');
        continue;
      }
      for (const [path, data] of writes.entries()) {
        this.setRaw(path, data);
      }
      return res;
    }
    throw new Error('Exhausted transaction retries');
  }
}

async function provisionTenantTx(
  db: SimDb,
  params: {
    storeId: string;
    ownerEmail: string;
    status: SubscriptionStatus;
    allowReRegistration?: boolean;
    firebaseUid?: string;
  },
) {
  const cleanId = assertIndependentStoreId(params.storeId, [params.firebaseUid]);
  const normalizedEmail = params.ownerEmail.trim().toLowerCase();
  const lockKey = tenantEmailLockId(normalizedEmail);
  const licPath = `tenantLicenses/${cleanId}`;
  const regPath = `${STORE_ID_REGISTRY_COLLECTION}/${cleanId}`;
  const lockPath = `${TENANT_EMAIL_LOCKS_COLLECTION}/${lockKey}`;

  return db.runTransaction(async (tx) => {
    const [licSnap, regSnap, lockSnap] = await Promise.all([
      tx.get(licPath),
      tx.get(regPath),
      tx.get(lockPath),
    ]);
    if (licSnap.exists() || regSnap.exists()) {
      throw new Error(`STORE_ID_REUSED:${cleanId}`);
    }
    let linkedLic: Pick<TenantLicense, 'storeId' | 'status'> | null = null;
    const lockData = lockSnap.exists() ? (lockSnap.data() as unknown as TenantEmailLockRecord) : null;
    if (lockData?.storeId) {
      const oldSnap = await tx.get(`tenantLicenses/${lockData.storeId}`);
      if (oldSnap.exists()) {
        linkedLic = {
          storeId: lockData.storeId,
          status: (oldSnap.data()?.status || 'active') as SubscriptionStatus,
        };
      }
    }
    const decision = evaluateTenantEmailLock({
      email: normalizedEmail,
      newStoreId: cleanId,
      existingLock: lockData,
      existingLicense: linkedLic,
      allowReRegistrationForDeletedTenant: params.allowReRegistration,
    });
    if (!decision.allowed) {
      throw new Error(`LOCK_REJECTED:${decision.reason}`);
    }
    tx.set(licPath, {
      storeId: cleanId,
      ownerEmail: normalizedEmail,
      status: params.status,
      syncEnabled: false,
      expiresAtMs: Date.now() + 30 * 86_400_000,
    });
    tx.set(regPath, {
      storeId: cleanId,
      ownerEmail: normalizedEmail,
      generation: decision.nextGeneration,
      source: decision.mode === 'reregister_after_delete' ? 'owner_reregister' : 'owner_approved',
    });
    if (decision.mode === 'create_fresh') {
      tx.set(lockPath, {
        storeId: cleanId,
        ownerEmail: normalizedEmail,
        status: params.status,
        generation: 1,
        previousStoreIds: [],
      });
    } else {
      tx.update(lockPath, {
        storeId: cleanId,
        status: params.status,
        generation: decision.nextGeneration,
        previousStoreIds: decision.previousStoreIds,
      });
    }
    return { storeId: cleanId, mode: decision.mode, generation: decision.nextGeneration };
  });
}

function makeLicense(overrides: Partial<TenantLicense> = {}): TenantLicense {
  return {
    id: 'store_gen1',
    storeId: 'store_gen1',
    ownerEmail: 'merchant@synthetic.test',
    storeName: 'Synthetic Shop',
    plan: 'starter',
    status: 'active',
    monthlyFee: 25000,
    maxProducts: 1000,
    maxUsers: 5,
    expiresAtMs: Date.now() + 30 * 86_400_000,
    syncEnabled: true,
    ...overrides,
  };
}

describe('P0 Tenant Security Hardening & Isolation', () => {
  it('generates unique UID-independent Store IDs and blocks reuse', () => {
    const uid = 'firebase_uid_synthetic_123';
    const generated = new Set<string>();
    for (let i = 0; i < 100; i += 1) {
      const id = generatePermanentStoreId(Date.now() + i);
      assert.notEqual(id, uid);
      assert.match(id, /^store_[a-z0-9]+_[a-z0-9]{6}_[a-z0-9]{6}$/);
      assert.equal(generated.has(id), false);
      generated.add(id);
    }
    assert.throws(() => assertIndependentStoreId(uid, [uid]), /cannot be reused/);
    assert.throws(() => assertIndependentStoreId('store_old_1', ['store_old_1']), /cannot be reused/);
    assert.throws(() => assertIndependentStoreId('../escape', []), /Invalid Store ID/);
  });

  it('prevents duplicate ownership under concurrent signup with the same email', async () => {
    const db = new SimDb();
    const email = 'race@synthetic.test';
    const results = await Promise.allSettled([
      provisionTenantTx(db, {
        storeId: generatePermanentStoreId(1000),
        ownerEmail: email,
        status: 'active',
        firebaseUid: 'uid_race_1',
      }),
      provisionTenantTx(db, {
        storeId: generatePermanentStoreId(1001),
        ownerEmail: email,
        status: 'active',
        firebaseUid: 'uid_race_2',
      }),
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    assert.equal(fulfilled.length, 1, 'Exactly one concurrent signup must win');
    assert.equal(rejected.length, 1, 'Second concurrent signup must be rejected');
    assert.match(String((rejected[0] as PromiseRejectedResult).reason), /LOCK_REJECTED:duplicate_active_lock/);
  });

  it('blocks duplicate email locks and requires explicit approval for deleted-email re-registration', async () => {
    const db = new SimDb();
    const email = 'lifecycle@synthetic.test';
    const oldStoreId = 'store_old_0001';
    const newStoreId = 'store_new_0002';

    await provisionTenantTx(db, {
      storeId: oldStoreId,
      ownerEmail: email,
      status: 'active',
    });

    // Active email cannot be registered again even with allowReRegistration
    await assert.rejects(
      () =>
        provisionTenantTx(db, {
          storeId: newStoreId,
          ownerEmail: email,
          status: 'active',
          allowReRegistration: true,
        }),
      /LOCK_REJECTED:duplicate_active_lock/,
    );

    // Soft-delete old store and sync email lock
    db.setRaw(`tenantLicenses/${oldStoreId}`, {
      ...db.getRaw(`tenantLicenses/${oldStoreId}`),
      status: 'deleted',
      syncEnabled: false,
      deletedAtMs: Date.now(),
    });
    db.setRaw(`${TENANT_EMAIL_LOCKS_COLLECTION}/${tenantEmailLockId(email)}`, {
      ...db.getRaw(`${TENANT_EMAIL_LOCKS_COLLECTION}/${tenantEmailLockId(email)}`),
      status: 'deleted',
      deletedAtMs: Date.now(),
    });

    // Re-registration without explicit App Owner approval is blocked
    await assert.rejects(
      () =>
        provisionTenantTx(db, {
          storeId: newStoreId,
          ownerEmail: email,
          status: 'trial',
          allowReRegistration: false,
        }),
      /LOCK_REJECTED:deleted_requires_approval/,
    );

    // Reusing the deleted Store ID is permanently blocked even with approval
    await assert.rejects(
      () =>
        provisionTenantTx(db, {
          storeId: oldStoreId,
          ownerEmail: email,
          status: 'trial',
          allowReRegistration: true,
        }),
      /STORE_ID_REUSED/,
    );

    // Approved re-registration creates a completely independent Store ID & preserves old store history
    const reReg = await provisionTenantTx(db, {
      storeId: newStoreId,
      ownerEmail: email,
      status: 'active',
      allowReRegistration: true,
    });
    assert.equal(reReg.mode, 'reregister_after_delete');
    assert.equal(reReg.generation, 2);
    assert.equal(db.getRaw(`tenantLicenses/${oldStoreId}`)?.status, 'deleted');
    assert.equal(db.getRaw(`tenantLicenses/${newStoreId}`)?.status, 'active');
    assert.deepEqual(
      db.getRaw(`${TENANT_EMAIL_LOCKS_COLLECTION}/${tenantEmailLockId(email)}`)?.previousStoreIds,
      [oldStoreId],
    );
    assert.ok(db.getRaw(`${STORE_ID_REGISTRY_COLLECTION}/${oldStoreId}`));
    assert.ok(db.getRaw(`${STORE_ID_REGISTRY_COLLECTION}/${newStoreId}`));
  });

  it('selects newly approved store over historical deleted license, and blocks deleted-only accounts', () => {
    const deletedOld = makeLicense({
      id: 'store_old',
      storeId: 'store_old',
      status: 'deleted',
      syncEnabled: false,
      deletedAtMs: 2000,
    });
    const newActive = makeLicense({
      id: 'store_new',
      storeId: 'store_new',
      status: 'active',
      syncEnabled: true,
    });

    // Deleted-only email MUST return deleted so login guard blocks access immediately
    const onlyDeleted = selectAuthoritativeLicenseForEmail([deletedOld]);
    assert.equal(onlyDeleted?.status, 'deleted');
    assert.equal(verifyTenantAccess(onlyDeleted, { userEmail: 'merchant@synthetic.test' }).reasonCode, 'deleted');
    assert.equal(isLicenseBlocked(onlyDeleted, 'merchant@synthetic.test'), true);
    assert.equal(isTenantSyncAuthorized(onlyDeleted, 'merchant@synthetic.test'), false);

    // Re-registered email resolves strictly to the new independent store
    const both = selectAuthoritativeLicenseForEmail([deletedOld, newActive]);
    assert.equal(both?.storeId, 'store_new');
    assert.equal(verifyTenantAccess(both, { userEmail: 'merchant@synthetic.test', requireSyncEnabled: true }).allowed, true);
  });

  it('rejects stale/mismatched/deleted cached workspaces during offline cold boot', () => {
    assert.equal(isCacheAuthorizedForUser(null, 'a@test.com').reason, 'missing_cache');
    assert.equal(
      isCacheAuthorizedForUser({ email: 'other@test.com', storeId: 'store_1' }, 'a@test.com').reason,
      'email_mismatch',
    );
    assert.equal(
      isCacheAuthorizedForUser({ email: 'a@test.com', storeId: 'bad/id' }, 'a@test.com').reason,
      'invalid_store_id',
    );
    assert.equal(
      isCacheAuthorizedForUser(
        { email: 'a@test.com', storeId: 'store_1', license: { status: 'deleted', expiresAtMs: Date.now() + 10000, syncEnabled: false } },
        'a@test.com',
      ).reason,
      'deleted',
    );
    assert.equal(
      isCacheAuthorizedForUser(
        { email: 'a@test.com', storeId: 'store_1', license: { status: 'active', expiresAtMs: Date.now() + 10000, syncEnabled: true } },
        'a@test.com',
      ).allowed,
      true,
    );
  });

  it('enforces firestore.rules lockdown against client-side trial creation, Store ID reuse, legacy lock path, and deleted store recreation', () => {
    const rules = fs.readFileSync('firestore.rules', 'utf8');

    // Legacy conflicting path is explicitly denied
    assert.match(rules, new RegExp(`match /${LEGACY_TENANT_EMAIL_LOCK_COLLECTION}/\\{lockId\\}\\s*\\{\\s*allow read, write: if false;`));

    // Permanent Store ID non-reuse registry exists and is immutable
    assert.match(rules, new RegExp(`match /${STORE_ID_REGISTRY_COLLECTION}/\\{storeId\\}`));
    assert.match(rules, /function storeIdRegistryPath\(storeId\)/);
    assert.match(rules, /function isValidStoreIdRegistry\(data, storeId\)/);
    assert.match(rules, /!exists\(storeIdRegistryPath\(storeId\)\)/);

    // Client-side trial-license creation is completely removed from tenantLicenses allow create
    const licBlock = rules.slice(rules.indexOf('match /tenantLicenses/{storeId}'), rules.indexOf('match /storeIdRegistry/{storeId}'));
    assert.doesNotMatch(licBlock, /isWithinTrialLimits/);
    assert.doesNotMatch(licBlock, /incoming\(\)\.plan == 'trial'/);
    assert.match(licBlock, /allow delete: if false;/);
    assert.match(licBlock, /existing\(\)\.status != 'deleted' \|\| incoming\(\)\.status == 'deleted'/);

    // tenantEmails is Platform Admin only with unified lifecycle update rules & no hard delete
    const emailBlock = rules.slice(rules.indexOf('match /tenantEmails/{emailKey}'), rules.indexOf('match /tenantPayments/{paymentId}'));
    assert.doesNotMatch(emailBlock, /incoming\(\)\.storeId == request\.auth\.uid/);
    assert.match(emailBlock, /allow delete: if false;/);
    assert.match(emailBlock, /get\(licensePath\(existing\(\)\.storeId\)\)\.data\.status == 'deleted'/);
    assert.match(emailBlock, /!exists\(storeIdRegistryPath\(incoming\(\)\.storeId\)\)/);

    // Deleted tenants cannot recreate /stores/{storeId}
    const storeCreateIdx = rules.indexOf('match /stores/{storeId}');
    const storeCreateBlock = rules.slice(storeCreateIdx, storeCreateIdx + 500);
    assert.match(storeCreateBlock, /exists\(licensePath\(storeId\)\)/);
    assert.match(storeCreateBlock, /get\(licensePath\(storeId\)\)\.data\.status in \['trial', 'active'\]/);

    // Platform admin bypass remains intact for governance
    assert.equal(verifyTenantAccess(null, { userEmail: PLATFORM_ADMIN_EMAIL }).allowed, true);
  });

  it('wires server-side access-check endpoint and client reconnect authorization validator', () => {
    const router = fs.readFileSync('src/server/billingApiRouter.ts', 'utf8');
    assert.match(router, /\/tenants\/:id\/access-check/);
    assert.match(router, /inconsistent_store_id/);

    const syncMgr = fs.readFileSync('src/lib/syncManager.ts', 'utf8');
    assert.match(syncMgr, /registerAuthorizationValidator/);
    assert.match(syncMgr, /await this\.authorizationValidator\(\)/);

    const app = fs.readFileSync('src/App.tsx', 'utf8');
    assert.match(app, /syncManager\.registerAuthorizationValidator/);
    assert.match(app, /isCacheAuthorizedForUser/);
    assert.match(app, /offlineStockCache\.clearStore/);
  });

  it('fails closed when license is null/missing and blocks legacy hard-deleted tenants from entering Local-Only Mode', () => {
    // Non-platform-admin with no license doc MUST be blocked (fail-closed)
    assert.equal(isLicenseBlocked(null, 'aungkhaingtun.agdb@gmail.com'), true);
    assert.equal(isLicenseBlocked(null, 'merchant@synthetic.test'), true);
    // Platform admin keeps governance access
    assert.equal(isLicenseBlocked(null, PLATFORM_ADMIN_EMAIL), false);

    // App.tsx enforces email-lock check, online-only-server license resolution, and fail-closed render gate
    const app = fs.readFileSync('src/App.tsx', 'utf8');
    assert.match(app, /fetchOwnTenantEmailLock/);
    assert.match(app, /if \(!isPlatformAdmin && !lic\)/);
    assert.match(app, /!isBrowserOnline/);
    assert.match(app, /if \(!isPlatformAdmin && isLicenseBlocked\(storeLicense, user\.email\)\)/);

    // saasService backfills deleted license tombstone, tenantEmails lock, and permanent storeIdRegistry
    const saasSvc = fs.readFileSync('src/services/saasService.ts', 'utf8');
    assert.match(saasSvc, /export async function fetchOwnTenantEmailLock/);
    assert.match(saasSvc, /export async function fetchAllTenantEmailLocksFromServer/);
    assert.match(saasSvc, /export async function enforceDeletedTenantCompliance/);
    assert.match(saasSvc, /SAAS_ENFORCE_DELETED_TENANT_RULE/);
    assert.match(saasSvc, /storeName: 'Deleted Tenant Store'/);
    assert.match(saasSvc, /checkTenantEmailDocCompatibility/);
    assert.match(saasSvc, /lockWarnings/);

    // SaasAdminView exposes 1-click Deleted-Tenant Rule Compliance scanner & enforcer
    const adminView = fs.readFileSync('src/views/SaasAdminView.tsx', 'utf8');
    assert.match(adminView, /Deleted-Tenant Rule Compliance/);
    assert.match(adminView, /fetchAllTenantEmailLocksFromServer/);
    assert.match(adminView, /enforceDeletedTenantCompliance/);
    assert.match(adminView, /complianceNotice/);
    assert.match(adminView, /lockDocId/);
  });
});
