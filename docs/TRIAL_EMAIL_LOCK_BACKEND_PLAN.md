# Trial License Email Lock Backend — Implementation Plan

## Scope

Prevent one normalized Google/Firebase owner email from receiving more than one tenant/shop license. Trial and App Owner-issued paid licenses must share the same immutable email lock.

This work is isolated on `feature/trial-email-lock-backend-20261219`, branched from PR #2 head `7697a4f4e47b5c64ea052cad3e587da3275d7335`.

## Current verified behavior

- The app is a Vite/React client deployed through Firebase Hosting. `firebase.json` currently rewrites all routes to `/index.html`; it has no Functions configuration or API rewrite.
- `ensureTenantTrialLicense()` currently creates a trial directly from the browser using `setDoc()` wrapped by `commitOfflineSafe()`. That path does not create/read `tenantLicenseEmailLocks/{emailLockId}`.
- `saveTenantLicense()` creates paid/admin licenses with a Firestore transaction that reads the deterministic email lock and target license, then writes both atomically.
- Firestore Rules currently permit a narrowly constrained store-owner Trial create, which is the bypass around the App Owner-only lock creation path.
- Firestore persistence is enabled. A new-license authorization must therefore be online-only; it must never be queued as an offline write.
- No existing Cloud Functions source directory or Functions deployment config was found in the repository at the reviewed commit.

## Required target behavior

1. A callable trusted backend verifies Firebase Auth context and rejects unauthenticated callers.
2. Require `auth.token.email_verified === true`, a non-empty email claim, and a valid UID. Never accept owner email or store ID as authoritative client-supplied identity.
3. Normalize the verified email with trim + lowercase and derive the same deterministic SHA-256 lock ID format used by `tenantEmailLockId()`.
4. The backend owns the Trial creation operation. It must not accept a client-supplied plan, status, fee, limits, expiry, lock ID, or owner email.
5. In one Firestore transaction, read the email lock and target tenant license. If the lock exists for another store, reject with an actionable duplicate-owner error. If the same UID/store already has a license, return the existing license idempotently.
6. If no lock exists, check legacy licenses before creating anything. Legacy mixed-case/whitespace ownerEmail values must be normalized during the check. A legacy conflict must fail closed and require App Owner review; it must not create a second license.
7. Atomically create `tenantLicenseEmailLocks/{emailKey}` and `tenantLicenses/{uid}` for a new Trial. Lock and license must agree on normalized owner email and store ID.
8. Trial creation must require an online backend response. Do not call `commitOfflineSafe()` for this operation. Existing local POS and already-issued cached licenses remain available under existing offline behavior.
9. Customer bootstrap must not silently proceed as if a trial was issued when backend authorization fails. Show a clear pending/blocked state while preserving the local store and its existing data.
10. App Owner paid-license creation continues using the same lock namespace and transaction. A later refactor may share backend code, but must not weaken the current Admin lock path.

## Legacy data and rollout safety

- Do not automatically rewrite existing tenant documents, store documents, sales, transactions, audit logs, user IDs, or password hashes.
- Before enabling the new rule, perform a read-only audit of existing tenant licenses for normalized duplicate owner emails and licenses missing `ownerEmailLockId`.
- Backfill locks only through a separately reviewed, idempotent administrative migration after the audit report is approved. Never overwrite an existing lock.
- If legacy duplicates exist, stop rollout and require App Owner resolution; do not choose a tenant automatically.
- Do not remove the current Trial Rules exception until backend integration, emulator tests, and onboarding regression tests all pass.

## Security and test requirements

- Emulator tests: unauthenticated call, unverified email, missing email, normalized casing/whitespace collision, concurrent same-email requests, same-owner idempotent retry, different-owner duplicate attempt, pre-existing lock, target license collision, legacy normalized collision, and transaction rollback.
- Rules tests: browser clients cannot create Trial licenses or email-lock documents; App Owner can still create a license only with a matching lock in the same atomic operation; owner email remains immutable.
- Client tests: backend failure never queues a Trial write offline; existing licensed tenant can still start offline; new customer receives a pending/blocked onboarding state without data loss.
- CI: lint/typecheck, Functions unit tests against emulator, Firestore Rules emulator tests, and Hosting build.
- Do not use production Firestore or deploy functions during development.

## Billing and deployment boundary

Cloud Functions deployment may require upgrading the Firebase project to Blaze and can incur usage charges. Local Emulator Suite development does not authorize or require enabling billing for this task. Do not change the Firebase billing plan, add a billing account, deploy functions, deploy Hosting, or alter production Firestore Rules without separate explicit approval after cost and rollout details are presented.

## Completion gate

The feature is not complete until the trusted backend is implemented, emulator and client regression tests pass, legacy-data audit strategy is validated, and the Rules bypass is removed without breaking new-customer onboarding. PR #2 remains separate and unmerged.
