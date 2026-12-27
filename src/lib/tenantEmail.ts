export function normalizeTenantEmail(email: string): string {
  return email.trim().toLowerCase().slice(0, 120);
}

export function tenantEmailLockId(email: string): string {
  const normalized = normalizeTenantEmail(email);
  if (!normalized || !/[a-z0-9]/.test(normalized)) return '';
  return normalized.replace(/[^a-z0-9]/g, '_').slice(0, 120);
}

export function assertTenantOwnerEmailUnchanged(
  previousOwnerEmail: string,
  nextOwnerEmail: string,
): void {
  const previous = normalizeTenantEmail(previousOwnerEmail);
  const next = normalizeTenantEmail(nextOwnerEmail);
  if (!previous || previous !== next) {
    throw new Error(
      `Tenant owner email (${previous}) cannot be changed in a normal license edit. Use the reviewed recovery workflow instead.`,
    );
  }
}
