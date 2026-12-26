export function normalizeTenantEmail(email: string): string {
  return email.trim().toLowerCase().slice(0, 120);
}

export function tenantEmailLockId(email: string): string {
  const normalized = normalizeTenantEmail(email);
  // Use the normalized email itself as the document ID. Firestore document
  // IDs permit dots and @; preserving the full value avoids underscore-key
  // collisions such as a.b@example.com vs a_b@example.com.
  if (!normalized || normalized.includes('/') || normalized.length > 120) return '';
  return normalized;
}

export function assertTenantOwnerEmailUnchanged(
  previousOwnerEmail: string,
  nextOwnerEmail: string,
): void {
  const previous = normalizeTenantEmail(previousOwnerEmail);
  const next = normalizeTenantEmail(nextOwnerEmail);
  if (previous && previous !== next) {
    throw new Error(
      `Tenant owner email (${previous}) cannot be changed in a normal license edit. Use the reviewed recovery workflow instead.`,
    );
  }
}
