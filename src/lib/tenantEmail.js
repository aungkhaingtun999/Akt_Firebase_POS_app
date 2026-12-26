/** Normalize tenant owner email consistently across UI and persistence checks. */
export function normalizeTenantEmail(value) {
  return String(value ?? '').trim().toLowerCase();
}

/** Stable Firestore document ID for one normalized email authorization. */
export function tenantEmailLockId(value) {
  const email = normalizeTenantEmail(value);
  if (!email || email.includes('/') || email.length > 120) return '';
  // Preserve the normalized email verbatim. Firestore IDs permit @ and dots;
  // this avoids lossy underscore-key collisions between distinct addresses.
  return email;
}

/** Count sign-up requests by normalized email, regardless of request status. */
export function countDuplicateRequestEmails(requests) {
  const counts = new Map();
  for (const request of requests ?? []) {
    const email = normalizeTenantEmail(request?.ownerEmail);
    if (email) counts.set(email, (counts.get(email) ?? 0) + 1);
  }
  return counts;
}

/** Find the first existing license matching an email, including legacy casing/spacing. */
export function findLicenseByNormalizedEmail(licenses, email) {
  const normalizedEmail = normalizeTenantEmail(email);
  if (!normalizedEmail) return undefined;
  return (licenses ?? []).find(
    (license) => normalizeTenantEmail(license?.ownerEmail) === normalizedEmail,
  );
}

/** Reject normal edits that would move an existing tenant authorization to another email. */
export function assertTenantOwnerEmailUnchanged(existingEmail, requestedEmail) {
  const existing = normalizeTenantEmail(existingEmail);
  const requested = normalizeTenantEmail(requestedEmail);
  if (!existing || existing !== requested) {
    throw new Error(
      'Owner Google Email cannot be changed in a normal license edit. Use the reviewed tenant email recovery process.',
    );
  }
}
