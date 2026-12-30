export class ApiError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

export function requireVerifiedSession(publicSecurityData, authTime, now = Date.now()) {
  const expiry = Number(publicSecurityData?.verifiedSessions?.[String(authTime)] || 0);
  return Number.isSafeInteger(authTime) && authTime > 0 && expiry > now;
}

export async function authorizePlatformOwner({ token, db, now = Date.now() }) {
  if (token.email_verified !== true || !Number.isSafeInteger(token.auth_time) || token.auth_time <= 0) {
    throw new ApiError(403, "Verified Platform Owner session required.");
  }
  const [authzSnap, securitySnap] = await Promise.all([
    db.collection("platformAdminAuthorizations").doc(token.uid).get(),
    db.collection("ownerSecurity").doc(token.uid).get(),
  ]);
  const authz = authzSnap.data() || {};
  if (!authzSnap.exists || authz.ownerUid !== token.uid || authz.role !== "platform_owner" || authz.active !== true) {
    throw new ApiError(403, "Active Platform Owner authorization required.");
  }
  const security = securitySnap.data() || {};
  if (security.totpEnabled !== true || !requireVerifiedSession(security, token.auth_time, now)) {
    throw new ApiError(403, "Server-verified Platform Owner 2FA session required.");
  }
  return { uid: token.uid, role: "platform_owner" };
}

export function requireTenantBillingOwner(context) {
  if (context?.role !== "tenant_owner") throw new ApiError(403, "Only the Tenant Owner may access billing records.");
  return context;
}

export async function authorizeTenant({ token, storeId, db, now = Date.now() }) {
  if (token.email_verified !== true || typeof token.email !== "string" ||
      !Number.isSafeInteger(token.auth_time) || token.auth_time <= 0) {
    throw new ApiError(403, "Verified tenant session required.");
  }
  if (typeof storeId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(storeId)) {
    throw new ApiError(400, "A valid storeId is required.");
  }
  const email = token.email.trim().toLowerCase();
  const licenseSnap = await db.collection("tenantLicenses").doc(storeId).get();
  if (!licenseSnap.exists) throw new ApiError(403, "Store access is not authorized.");
  const license = licenseSnap.data() || {};
  if (!["trial", "active"].includes(String(license.status)) ||
      typeof license.expiresAtMs !== "number" || license.expiresAtMs <= now) {
    throw new ApiError(412, "The Store license is not currently active.");
  }
  const isOwner = typeof license.ownerEmail === "string" && license.ownerEmail.trim().toLowerCase() === email;
  const isLegacyOwner = token.uid === storeId;
  let role = isOwner || isLegacyOwner ? "tenant_owner" : "tenant_staff";
  if (!isOwner && !isLegacyOwner) {
    const memberKey = email.replace(/[^a-z0-9]/g, "_");
    const memberSnap = await db.collection("stores").doc(storeId).collection("members").doc(memberKey).get();
    const member = memberSnap.data() || {};
    if (!memberSnap.exists ||
        member.status !== "active" ||
        typeof member.email !== "string" ||
        member.email.trim().toLowerCase() !== email ||
        member.ownerId !== storeId) {
      throw new ApiError(403, "Active Store membership required.");
    }
  }

  // Tenant 2FA is optional. When enabled, it must be verified server-side.
  const securitySnap = await db.collection("tenantUserSecurity").doc(token.uid).get();
  const security = securitySnap.data() || {};
  if (security.totpEnabled === true && !requireVerifiedSession(security, token.auth_time, now)) {
    throw new ApiError(403, "Server-verified Tenant 2FA session required.");
  }
  return { uid: token.uid, email, storeId, role };
}
