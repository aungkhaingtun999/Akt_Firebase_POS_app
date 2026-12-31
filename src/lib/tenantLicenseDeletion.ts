export interface TenantLicenseDeletionInput {
  storeId: string;
  ownerEmail: string;
  licenseOwnerEmail: string;
  emailLockStoreId: string | null;
  emailLockOwnerEmail: string | null;
  licenseExists: boolean;
}

export interface TenantLicenseDeletionDecision {
  deleteLicense: boolean;
  deleteEmailLock: boolean;
}

/**
 * Decide which tenant authorization records may be removed.
 * Business data is deliberately outside this operation.
 */
export function getTenantLicenseDeletionDecision(
  input: TenantLicenseDeletionInput,
): TenantLicenseDeletionDecision {
  if (!input.licenseExists) {
    return { deleteLicense: false, deleteEmailLock: false };
  }

  const storeId = input.storeId.trim();
  const ownerEmail = input.ownerEmail.trim().toLowerCase();
  const licenseOwnerEmail = input.licenseOwnerEmail.trim().toLowerCase();

  if (!storeId || !ownerEmail || !licenseOwnerEmail || ownerEmail !== licenseOwnerEmail) {
    throw new Error('Owner email does not match the tenant license. Refusing deletion.');
  }

  return {
    deleteLicense: true,
    deleteEmailLock:
      input.emailLockStoreId?.trim() === storeId &&
      input.emailLockOwnerEmail?.trim().toLowerCase() === ownerEmail,
  };
}

export interface TenantSignupRequestCleanupInput {
  requestExists: boolean;
  requestStatus: string;
  requestOwnerEmail: string;
  requestAssignedStoreId: string;
  ownerEmail: string;
  storeId: string;
}

/** Remove only the completed signup request that belongs to this exact tenant. */
export function shouldDeleteTenantSignupRequest(
  input: TenantSignupRequestCleanupInput,
): boolean {
  if (!input.requestExists || input.requestStatus !== 'approved') return false;
  return (
    input.requestOwnerEmail.trim().toLowerCase() === input.ownerEmail.trim().toLowerCase() &&
    Boolean(input.ownerEmail.trim()) &&
    input.requestAssignedStoreId.trim() === input.storeId.trim() &&
    Boolean(input.storeId.trim())
  );
}


export interface TenantStoreIdFreshnessInput {
  isEdit: boolean;
  licenseExists: boolean;
  storeRootExists: boolean;
  storeIdRetired: boolean;
}

/**
 * A new tenant must never reuse a Store ID that already has a license or
 * store root. The old root may contain retained business data; reusing its ID
 * would reconnect the new tenant to the previous tenant's data namespace.
 */
export function assertTenantStoreIdIsFresh(
  input: TenantStoreIdFreshnessInput,
): void {
  if (input.isEdit) return;
  if (input.licenseExists || input.storeRootExists || input.storeIdRetired) {
    throw new Error(
      'This Store ID has already been used. Create the new tenant with a fresh Store ID.',
    );
  }
}
