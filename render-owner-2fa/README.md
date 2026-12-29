# NEXORA Render Owner 2FA API (Staging only)

This service is an isolated backend for Platform Owner MFA. It is not the Tenant Optional 2FA service.

## Runtime
- Node.js 24
- Render Free Web Service
- Start command: `npm start`
- Health check: `/healthz`
- Root directory: `render-owner-2fa`

## Required Render environment
- `FIREBASE_PROJECT_ID=akt-firebase-pos-staging`
- `FIREBASE_SERVICE_ACCOUNT_JSON`: the Staging-only Firebase service-account JSON, stored as a protected Render environment secret. The service validates its project ID against `FIREBASE_PROJECT_ID`. Never commit this value, print it, or put it in GitHub Actions logs.
- `ALLOWED_ORIGIN=https://akt-firebase-pos-staging.web.app`

## Security model
- Every protected request requires a Firebase ID token in the Bearer header.
- The API verifies token signature/revocation and requires verified email.
- Platform Owner identity is checked against the trusted `platformAdminAuthorizations/{uid}` record.
- TOTP secrets and recovery hashes remain in server-only `ownerSecurityPrivate/{uid}`.
- Public state is limited to enabled status, recovery count, lockout counters, and verified session timestamps.
- No client-side secret migration or Firestore rule bypass is performed.

Run `npm test` in this directory before deployment. Do not deploy until the service is reviewed, tests pass, Staging Firebase Admin credentials are configured securely, and the frontend is built with `VITE_OWNER_2FA_API_URL` set to the Render service URL. This branch is not approved for Production or Main.

## Frontend build setting
Set `VITE_OWNER_2FA_API_URL` only in the Staging build environment. Do not set it in Production. If the variable is missing, the frontend intentionally fails closed.
