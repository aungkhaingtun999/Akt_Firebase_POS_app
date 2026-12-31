# Staging Billing API (isolated service)

This is a separate Node.js service. It does not modify the existing Render Owner/Tenant 2FA service and has no deployment configuration yet.

## Required environment (Staging only)
- `FIREBASE_PROJECT_ID=akt-firebase-pos-staging`
- `FIREBASE_SERVICE_ACCOUNT_JSON`: Staging-only Firebase Admin service-account JSON in protected Render secrets.
- `BILLING_DATABASE_URL`: connection string for the isolated Neon branch `akt-billing-dynamic-pricing-staging-20261230`, stored only as a protected Render secret.
- `ALLOWED_ORIGIN=https://akt-firebase-pos-staging.web.app`
- `PORT`: supplied by Render.

Never commit or print credentials. Do not use the backup-only Neon project or Production Firebase credentials.

## Authorization
- Every protected route verifies and revocation-checks a Firebase ID token server-side.
- Platform Owner overview requires the active trusted Platform Owner authorization and a live server-verified Owner 2FA session.
- Tenant portal verifies active Store license and Owner/active Staff membership.
- Tenant 2FA remains opt-in; when enabled, the server requires the matching server-verified session. Disabled Tenant 2FA does not block access.
- Tenant queries are scoped by the authorized Store ID using parameterized SQL.
- No browser DB credentials, direct Firestore billing writes, payment processing, or mutation endpoints are included.

## Read-only endpoints
- `GET /healthz`
- `GET /v1/billing/tenant/summary?storeId=...`
- `GET /v1/billing/platform/overview`

## Deployment gate
Do not create/deploy a Render service or configure secrets until the migration is reviewed and separately approved for execution on the isolated Neon branch. No service is deployed by this change.


## Rate limiting
The API applies a bounded per-Firebase-UID in-memory limit of 60 requests per minute. This is a local per-process safety guard only; it is not a distributed limit across multiple Render instances and resets on restart. Before public deployment, add a shared gateway/Redis-backed limiter (and appropriate abuse monitoring). Do not treat this in-memory guard as a substitute for edge protection.
