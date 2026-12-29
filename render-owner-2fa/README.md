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
- Firebase Admin credentials supplied through Render's supported secret environment configuration. Never commit service-account JSON or private keys.

## Security model
- Every protected request requires a Firebase ID token in the Bearer header.
- The API verifies token signature/revocation and requires verified email.
- Platform Owner identity is checked against the trusted `platformAdminAuthorizations/{uid}` record.
- TOTP secrets and recovery hashes remain in server-only `ownerSecurityPrivate/{uid}`.
- Public state is limited to enabled status, recovery count, lockout counters, and verified session timestamps.
- No client-side secret migration or Firestore rule bypass is performed.

Do not deploy until the service is reviewed, automated tests pass, Firebase Admin credentials are configured securely, and the frontend is updated to use this API. This branch is not approved for Production or Main.
