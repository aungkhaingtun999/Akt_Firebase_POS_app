# NEXORA Render 2FA API (Staging only)

This isolated Render backend provides separate server-side 2FA flows for Platform Owner MFA and optional Tenant-user 2FA. Tenant enrollment is opt-in and does not enable or enroll Platform Owner MFA.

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
- Platform Owner TOTP secrets and recovery hashes remain in server-only `ownerSecurityPrivate/{uid}`.
- Tenant TOTP secrets and recovery hashes remain in server-only `tenantUserSecurityPrivate/{uid}`.
- Tenant public state and verified sessions are written by this API to `tenantUserSecurity/{uid}`; the browser never writes trusted verification state.
- Tenant routes validate the Firebase identity, selected Store license, and Owner/active-member authorization before changing Tenant 2FA.
- Tenant 2FA remains optional: absent or disabled Tenant 2FA does not require enrollment.
- No client-side secret migration or Firestore rule bypass is performed.

Run `npm test` in this directory before deployment. Do not deploy until the service is reviewed, tests pass, Staging Firebase Admin credentials are configured securely, and the frontend is built with `VITE_OWNER_2FA_API_URL` set to the Render service URL. Both Owner and Tenant clients use this Staging-only API URL. This branch is not approved for Production or Main.

## Frontend build setting
Set `VITE_OWNER_2FA_API_URL` only in the Staging build environment. Do not set it in Production. If the variable is missing, the frontend intentionally fails closed.
