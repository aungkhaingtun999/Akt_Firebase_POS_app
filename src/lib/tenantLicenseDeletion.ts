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

/** Only remove authorization records belonging to the exact tenant being deleted. */
export function getTenantLicenseDeletionDecision(input: TenantLicenseDeletionInput): TenantLicenseDeletionDecision {
  if (!input.licenseExists) return { deleteLicense: false, deleteEmailLock: false };
  const storeId = input.storeId.trim();
  const ownerEmail = input.ownerEmail.trim().toLowerCase();
  const licenseOwnerEmail = input.licenseOwnerEmail.trim().toLowerCase();
  if (!storeId || !ownerEmail || !licenseOwnerEmail || ownerEmail !== licenseOwnerEmail) {
    throw new Error('Owner email does not match the tenant license. Refusing deletion.');
  }
  return {
    deleteLicense: true,
    deleteEmailLock: input.emailLockStoreId === storeId
      && (input.emailLockOwnerEmail ?? '').trim().toLowerCase() === ownerEmail,
  };
}

export function shouldDeleteTenantSignupRequest(input: {
  requestExists: boolean;
  requestStatus: string;
  requestOwnerEmail: string;
  requestAssignedStoreId: string;
  ownerEmail: string;
  storeId: string;
}): boolean {
  return input.requestExists
    && input.requestStatus === 'approved'
    && Boolean(input.ownerEmail.trim())
    && input.requestOwnerEmail.trim().toLowerCase() === input.ownerEmail.trim().toLowerCase()
    && Boolean(input.storeId.trim())
    && input.requestAssignedStoreId.trim() === input.storeId.trim();
}

export function assertTenantStoreIdIsFresh(input: {
  isEdit: boolean;
  licenseExists: boolean;
  storeRootExists: boolean;
  storeIdRetired: boolean;
}): void {
  if (input.isEdit) return;
  if (input.licenseExists || input.storeRootExists || input.storeIdRetired) {
    throw new Error('This Store ID has already been used. Create the new tenant with a fresh Store ID.');
  }
}
