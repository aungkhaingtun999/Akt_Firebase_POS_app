# Trial email-lock rollout gates

## Current implementation

- Customer Trial issuance is performed by the trusted callable using the verified Firebase Auth UID and verified Google email.
- The callable writes the Trial license and deterministic email-lock document in one Firestore transaction.
- New App Owner-approved licenses also create the same deterministic lock and write `ownerEmailNormalized`.
- Customer login and App Owner license creation use bounded exact-match lookups (limit 2); they do not download the full `tenantLicenses` collection.
- Ordinary license edits cannot change the owner email or the normalized email index.
- Store bootstrap verifies the license before creating the customer Store, default Warehouse, or Category documents.

## Legacy data limitation — deployment blocker

Legacy documents may have no lock/index and may contain mixed-case or whitespace-padded owner emails. Bounded exact-match queries cannot guarantee discovery of those records.

Before enabling the callable in Production:

1. Run the separate, explicitly initiated, paginated read-only legacy audit.
2. Export/review all duplicate, missing-email, missing-lock, and normalized-index mismatch findings.
3. Human-review each ownership conflict; never auto-merge tenants or rewrite owner identity.
4. Backfill `ownerEmailNormalized` and the deterministic lock only for individually approved records, using an audited server-side migration.
5. Verify the audit is complete and there are no unresolved duplicate owner emails.
6. Run Emulator security/concurrency tests and review Firestore Rules before deployment.

Do not reintroduce a full collection scan into customer login or App Owner approval. Do not deploy, migrate Production data, or change billing as part of this source-only patch.

## Required tests

- Two concurrent signups with the same verified email: exactly one lock/license pair.
- Same email on a second UID: rejected; no Store/Warehouse/Category created.
- Same UID with its existing matching license: idempotent.
- Same UID with a mismatched existing license: rejected.
- Existing lock owned by another store: rejected.
- Legacy duplicate/mixed-case email: flagged by audit and blocked from automatic recovery.
- Offline cold boot with a previously cached license/store: existing offline workflow remains available.
- Offline first signup with no license: no cloud workspace writes are queued.
- App Owner creates two licenses concurrently for the same email: one succeeds.
- Ordinary license edit: owner email and lock remain unchanged.
