import test from "node:test";
import assert from "node:assert/strict";
import { ApiError, authorizePlatformOwner, authorizeTenant, requireTenantBillingOwner, requireVerifiedSession } from "./security.mjs";

function snapshot(data, exists = true) {
  return { exists, data: () => data };
}
function fakeDb(records) {
  return {
    collection(name) {
      return {
        doc(id) {
          return {
            async get() {
              const value = records[name + "/" + id];
              return value === undefined ? snapshot({}, false) : snapshot(value, true);
            },
            collection(sub) {
              return {
                doc(memberId) {
                  return {
                    async get() {
                      const value = records[name + "/" + id + "/" + sub + "/" + memberId];
                      return value === undefined ? snapshot({}, false) : snapshot(value, true);
                    }
                  };
                }
              };
            }
          };
        }
      };
    }
  };
}

test("verified session is bound to the exact Firebase auth_time and expiry", () => {
  const now = 1_000_000;
  assert.equal(requireVerifiedSession({ verifiedSessions: { "123": now + 1 } }, 123, now), true);
  assert.equal(requireVerifiedSession({ verifiedSessions: { "124": now + 1 } }, 123, now), false);
  assert.equal(requireVerifiedSession({ verifiedSessions: { "123": now } }, 123, now), false);
  assert.equal(requireVerifiedSession({}, 123, now), false);
});

test("Platform Owner access fails closed unless active role and server 2FA are present", async () => {
  const token = { uid: "owner-1", email_verified: true, auth_time: 123 };
  const now = 1_000_000;
  const authz = { ownerUid: "owner-1", role: "platform_owner", active: true };
  const dbNoMfa = fakeDb({ "platformAdminAuthorizations/owner-1": authz });
  await assert.rejects(() => authorizePlatformOwner({ token, db: dbNoMfa, now }), (e) => e instanceof ApiError && e.status === 403);
  const db = fakeDb({
    "platformAdminAuthorizations/owner-1": authz,
    "ownerSecurity/owner-1": { totpEnabled: true, verifiedSessions: { "123": now + 10 } }
  });
  assert.deepEqual(await authorizePlatformOwner({ token, db, now }), { uid: "owner-1", role: "platform_owner" });
  const inactive = fakeDb({
    "platformAdminAuthorizations/owner-1": { ...authz, active: false },
    "ownerSecurity/owner-1": { totpEnabled: true, verifiedSessions: { "123": now + 10 } }
  });
  await assert.rejects(() => authorizePlatformOwner({ token, db: inactive, now }), (e) => e instanceof ApiError && e.status === 403);
});

test("Tenant 2FA is optional, but enabled Tenant 2FA must be server-verified", async () => {
  const token = { uid: "tenant-user-1", email: "owner@example.com", email_verified: true, auth_time: 456 };
  const now = 2_000_000;
  const base = { "tenantLicenses/store-1": { status: "active", expiresAtMs: now + 1000, ownerEmail: "owner@example.com" } };
  const optionalDb = fakeDb(base);
  const context = await authorizeTenant({ token, storeId: "store-1", db: optionalDb, now });
  assert.equal(context.role, "tenant_owner");
  assert.equal(requireTenantBillingOwner(context).role, "tenant_owner");
  assert.throws(() => requireTenantBillingOwner({ role: "tenant_staff" }), (e) => e instanceof ApiError && e.status === 403);

  const enabledButUnverified = fakeDb({
    ...base,
    "tenantUserSecurity/tenant-user-1": { totpEnabled: true, verifiedSessions: {} }
  });
  await assert.rejects(
    () => authorizeTenant({ token, storeId: "store-1", db: enabledButUnverified, now }),
    (e) => e instanceof ApiError && e.status === 403
  );

  const verified = fakeDb({
    ...base,
    "tenantUserSecurity/tenant-user-1": { totpEnabled: true, verifiedSessions: { "456": now + 10 } }
  });
  assert.equal((await authorizeTenant({ token, storeId: "store-1", db: verified, now })).storeId, "store-1");
});

test("Tenant membership is bound to exact email and Store ownerId", async () => {
  const token = { uid: "staff-1", email: "staff@example.com", email_verified: true, auth_time: 456 };
  const base = {
    "tenantLicenses/store-1": { status: "active", expiresAtMs: 9_000_000, ownerEmail: "owner@example.com" }
  };
  const valid = fakeDb({
    ...base,
    "stores/store-1/members/staff_example_com": {
      email: "staff@example.com", ownerId: "store-1", status: "active", role: "cashier"
    }
  });
  assert.equal((await authorizeTenant({ token, storeId: "store-1", db: valid, now: 1_000_000 })).role, "tenant_staff");

  for (const member of [
    { email: "other@example.com", ownerId: "store-1", status: "active" },
    { email: "staff@example.com", ownerId: "other-store", status: "active" },
    { email: "staff@example.com", ownerId: "store-1", status: "suspended" }
  ]) {
    const db = fakeDb({ ...base, "stores/store-1/members/staff_example_com": member });
    await assert.rejects(
      () => authorizeTenant({ token, storeId: "store-1", db, now: 1_000_000 }),
      (e) => e instanceof ApiError && e.status === 403
    );
  }
});
