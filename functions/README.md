# NEXORA trusted license backend — isolated scaffold

This folder is isolated from the Hosting-only root build. It is not configured in firebase.json, has not been deployed, and is not called by the customer application.

## Security and rollout gates

- No Production deployment, billing change, Firestore migration, or data scan is performed by adding this source.
- Callable functions require Firebase App Check.
- The audit endpoint requires server-issued custom claims platformAdmin=true and owner2faVerified=true. A client-side 2FA flag, email supplied in request data, or hard-coded admin email is never an authorization source.
- Those custom claims do not exist in the current app yet. Until a separately reviewed server-side claim-issuance and revocation flow exists, the audit endpoint is intentionally inaccessible.
- readTenantLicenseAuditPage reads at most 100 license documents per call. Every page is an independent read-cost event. The caller must preserve the cursor and explicitly show progress; a partial page sequence is not a complete audit. No writes or automatic scan occur.
- resolveVerifiedStarterLicense only queries ownerEmailNormalized. Existing legacy documents are not guaranteed to have this field, so they are not silently scanned or rewritten during login.
- Resolver returns only a store ID and status, never store data. It fails closed for multiple matches or inactive, unpaid, expired, or inconsistent licenses.
- Before customer integration, license creation must atomically maintain ownerEmailNormalized alongside ownerEmail and the existing deterministic email lock. A separate audited backfill/recovery plan is required for legacy documents. Do not change owner email through ordinary edits.

## Required work before Production use

1. Design and test server-side custom-claim issuance, step-up 2FA verification, expiry/revocation, and App Owner recovery. Current browser-only 2FA is not sufficient to authorize Admin SDK operations.
2. Add Emulator tests for unauthenticated, unverified, App Check missing, missing/forged custom claims, exact/legacy/duplicate email, expired and unpaid licenses, pagination boundaries, deleted cursors, and cross-tenant access.
3. Add a transactional normalized-email index/field to new license creation.
4. Define a cost-capped, explicitly initiated legacy audit and a human-reviewed duplicate resolution process. Never automatically merge tenants or rewrite ownership.
5. Configure a non-production Firebase project and Functions emulator before any deployment. Confirm billing and expected costs before enabling/deploying Functions.
6. Only after approval, add Functions configuration and wire the client to the resolver. Production Rules and data remain unchanged until separately approved.
