# Legacy Tenant Email Audit (Read-only)

This tool is a pre-rollout audit for the permanent one-verified-owner-email / one-tenant rule.

## Safety guarantees

- Reads only the named Firestore database configured in the app.
- Uses document-ID pagination with a bounded page size (default 200, maximum 400).
- Reads canonical email-lock documents (normalized email is the document ID), historical hex/underscore lock IDs, and legacy `tenantEmails` records in bounded batches.
- Writes a JSON report to the local machine only.
- Does **not** create, update, delete, backfill, merge, or repair any Firestore document.
- Does not run during customer login or onboarding.

The report contains owner email addresses and tenant IDs. Store it securely and share it only with authorized Platform Admin reviewers.

## Prerequisites

1. Use a trusted administrative workstation.
2. Authenticate Application Default Credentials with a service account that has read access to the named database, or use an approved ADC configuration.
3. Install the Functions dependencies from the `functions/` directory.

## Run

From the repository root:

```bash
cd functions
npm install
node scripts/audit-legacy-tenant-emails.js --page-size 200 --output ./legacy-tenant-email-audit.json
```

The audit script is intentionally restricted to the Staging Firebase project and its default Firestore database:
- Project: `akt-firebase-pos-staging`
- Database: `(default)`

It cannot be pointed at Production by a command-line argument. Production audit or migration requires a separate, explicitly approved procedure.

## Review gates

Review the report for:

- Multiple tenant license documents sharing the same normalized email.
- Missing or malformed owner email.
- Legacy owner email casing or surrounding whitespace.
- Missing or mismatched `ownerEmailNormalized`.
- Missing canonical email lock.
- Historical hex/underscore lock records that require manual review.
- Lock owner email or store ID mismatch.

A duplicate normalized email group is a **manual-review blocker**. Do not select a winning tenant automatically. Do not merge tenant data or change owner emails as part of this audit.

## After the audit

No backfill is included. A separate migration must be designed only after the report is reviewed and conflicts are resolved by an authorized human. Any proposed backfill must be idempotent, must never overwrite an existing lock, and must be separately tested against a non-production copy first.
