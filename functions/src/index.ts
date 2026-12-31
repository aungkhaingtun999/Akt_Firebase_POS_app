import { HttpsError, onCall } from "firebase-functions/v2/https";

/**
 * Login-time Trial self-provisioning is intentionally disabled.
 * Tenant licenses must be created only by the App Owner approval workflow.
 * Keep this callable as a fail-closed compatibility response for older clients.
 */
export const initializeTenantTrialLicense = onCall(
  { maxInstances: 1 },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError("unauthenticated", "Sign in before requesting tenant access.");
    }
    throw new HttpsError(
      "failed-precondition",
      "Tenant access requires an App Owner-approved signup request. No Trial license was created.",
    );
  },
);

export {
  beginOwnerTotpEnrollment,
  migrateOwnerTwoFactorState,
  beginOwnerTotpRekey,
  confirmOwnerTotpEnrollment,
  verifyOwnerTotp,
  disableOwnerTotp,
  getOwnerTwoFactorSessionStatus,
  regenerateOwnerRecoveryCodes,
} from "./ownerTwoFactor.js";

export {
  getTenantTwoFactorSessionStatus,
  beginTenantTotpEnrollment,
  confirmTenantTotpEnrollment,
  verifyTenantTotp,
  disableTenantTotp,
  regenerateTenantRecoveryCodes,
} from "./tenantUserTwoFactor.js";
