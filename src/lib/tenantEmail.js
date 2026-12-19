/** Normalize tenant owner email consistently across UI and persistence checks. */
export function normalizeTenantEmail(value) {
  return String(value ?? '').trim().toLowerCase();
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
