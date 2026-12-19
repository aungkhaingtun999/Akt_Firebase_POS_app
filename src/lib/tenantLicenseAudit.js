import { normalizeTenantEmail } from './tenantEmail.js';

/** The lock ID format used by saveTenantLicense: lowercase UTF-8 bytes as hex. */
export function tenantEmailLockId(email) {
  const normalized = normalizeTenantEmail(email);
  if (!normalized) return '';
  return Array.from(new TextEncoder().encode(normalized), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
}

/**
 * Pure, read-only classification of a complete tenant-license snapshot.
 * The caller must only pass records obtained from an explicitly authorized,
 * fully paginated App Owner audit. This function performs no I/O or writes.
 */
export function auditTenantLicenses(licenses) {
  const records = (licenses ?? []).map((license) => {
    const email = normalizeTenantEmail(license?.ownerEmail);
    const actualLockId = typeof license?.ownerEmailLockId === 'string'
      ? license.ownerEmailLockId
      : '';
    const expectedLockId = tenantEmailLockId(email);
    const flags = [];

    if (!email) flags.push('missing_or_invalid_email');
    if (!actualLockId) {
      flags.push('legacy_missing_email_lock');
    } else if (!/^[a-f0-9]{6,240}$/.test(actualLockId) || actualLockId !== expectedLockId) {
      flags.push('email_lock_mismatch');
    }

    return {
      storeId: String(license?.storeId ?? license?.id ?? ''),
      ownerEmail: email,
      actualLockId,
      expectedLockId,
      flags,
    };
  });

  const byEmail = new Map();
  for (const record of records) {
    if (!record.ownerEmail) continue;
    const group = byEmail.get(record.ownerEmail) ?? [];
    group.push(record);
    byEmail.set(record.ownerEmail, group);
  }

  const duplicateGroups = [];
  for (const [email, group] of byEmail) {
    if (group.length < 2) continue;
    duplicateGroups.push({
      ownerEmail: email,
      storeIds: group.map((record) => record.storeId),
      count: group.length,
    });
    for (const record of group) record.flags.push('duplicate_normalized_email');
  }

  const counts = {
    total: records.length,
    missingOrInvalidEmail: records.filter((r) => r.flags.includes('missing_or_invalid_email')).length,
    duplicateEmailGroups: duplicateGroups.length,
    duplicateLicenseRecords: duplicateGroups.reduce((sum, group) => sum + group.count, 0),
    legacyMissingLock: records.filter((r) => r.flags.includes('legacy_missing_email_lock')).length,
    lockMismatch: records.filter((r) => r.flags.includes('email_lock_mismatch')).length,
    clean: records.filter((r) => r.flags.length === 0).length,
  };

  return { counts, duplicateGroups, records };
}
