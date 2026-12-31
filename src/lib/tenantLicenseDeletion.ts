export interface TenantLicenseDeletionInput {
  storeId: string;
  ownerEmail: string;
  licenseOwnerEmail: string;
  emailLockStoreId: string | null;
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
    deleteEmailLock: input.emailLockStoreId === storeId,
  };
}
