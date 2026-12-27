# Staging Owner 2FA — Cloudflare Free Architecture Review

Status: design review only; no runtime code, Firestore Rules, Firebase configuration, or deployment changed.

## Scope and non-negotiable requirements

- Staging project only: `akt-firebase-pos-staging`.
- Main and Production remain read-only/frozen.
- Cloudflare Free is reserved for Owner 2FA endpoints only; it is not a general POS backend.
- Existing Firebase Authentication remains the primary identity/login provider.
- When 2FA is enabled, every protected Owner action must fail closed unless a trusted server-side verification is valid.
- No client-side trust for TOTP secrets, recovery-code hashes, lockout state, replay state, or verified sessions.
- Do not deploy or weaken Firestore Rules until the complete bridge and emulator tests pass.

## Confirmed Staging implementation

- `functions/src/ownerTwoFactor.ts` exports enrollment, rekey, confirmation, verification, session-status, disable, recovery-code rotation, and legacy migration callables.
- The Functions implementation uses Firebase Admin SDK and Firestore transactions.
- Private TOTP/recovery state is stored in `ownerSecurityPrivate/{uid}`; public status/session state is in `ownerSecurity/{uid}`.
- Firestore Rules deny client writes to both collections; the private collection denies all client reads/writes.
- Protected Owner/Platform Admin rules currently call `isOwnerTwoFactorSatisfied()`.
- Current helper returns true if the public security document does not exist OR `totpEnabled != true`. This is a policy gap relative to mandatory 2FA for the Platform Owner identity.
- Current client call sites in `src/services/ownerGovernanceService.ts` use Firebase callable Functions. The App gate also treats an account without `totpEnabled` as verified. These must be changed together with backend/rules, not independently.
- Staging Functions are not deployed; the user has declined a billing upgrade for now.

## Architecture constraint — unresolved security bridge

A Cloudflare Worker can validate Firebase ID tokens and perform TOTP checks, but Firestore Rules cannot inspect a Worker-only D1 record or verify an arbitrary Worker-signed JWT.

The current Rules require a trusted Firestore `ownerSecurity/{uid}.verifiedSessions` record keyed by Firebase `auth_time`. Since client writes are denied, a Worker would need a trusted way to write that Firestore session.

Possible bridge options:
1. Use a Google service-account OAuth token from a Cloudflare secret to write Firestore via REST. This bypasses Firestore Security Rules and is governed by IAM. Do not implement until the exact IAM role, database/project scope, exposed API surface, secret lifecycle, and blast radius are reviewed. A broad Firebase Admin credential in a Worker is not an acceptable default.
2. Redesign the protected authorization boundary so a trusted component can verify a signed session without a broad Firestore writer. This requires a separately proven Firebase-compatible trust mechanism; Firestore Rules do not validate arbitrary external JWTs. Do not assume a custom claim can be set without a trusted Firebase Admin capability.
3. Retain Firebase Functions as the trusted Firestore bridge. This conflicts with the current no-billing constraint and should not be silently enabled.

No option is approved or proven yet. Do not claim the Worker architecture is complete until this bridge is solved and tested.

## Worker-only 2FA service requirements

- Routes limited to Owner 2FA (enrollment start/confirm, verify, session status, rekey, disable, recovery rotation).
- Verify Firebase ID token signature, issuer, audience, expiry, subject, and verified email server-side. Bind UID to the exact authorized Platform Owner identity; never trust a client-supplied email/UID.
- Use server-side cryptographic TOTP validation and constant-time comparisons.
- Enforce single-use recovery codes transactionally.
- Prevent TOTP replay by recording accepted time-step/counter state atomically.
- Rate-limit by UID and network signals; lock out after bounded failures; avoid revealing whether an account/secret exists.
- Short-lived verification sessions bound to UID and Firebase auth_time; invalidate on reauthentication/credential change as appropriate.
- Fail closed on Worker errors, D1 quota exhaustion, Firestore bridge errors, malformed tokens, and unavailable state.
- Secrets must be Cloudflare encrypted Secret bindings, never source code, plaintext vars, GitHub files, or chat messages.
- No Worker route may serve as a proxy for normal POS, checkout, refund, tenant, or general Firestore operations.

## Cryptographic compatibility warning

The existing recovery-code implementation uses Node crypto scrypt and legacy hash compatibility. Cloudflare Workers Web Crypto does not provide Node's synchronous scrypt API by default. Do not replace it with a weaker fast hash. Any new KDF, versioned record migration, memory/time cost, and backward compatibility must be designed and tested before migration. Existing TOTP secrets/recovery codes shared in screenshots are considered compromised and must not be reused.

## Required test gates before Staging deployment

1. Valid/invalid/expired Firebase ID tokens and wrong UID/email.
2. Correct/incorrect TOTP, time-window boundaries, clock skew, replay of same step.
3. Recovery code success once only; concurrent duplicate submissions permit exactly one success.
4. Brute-force limits, lockout expiry, enumeration resistance.
5. Session expiry, auth_time changes, sign-out/re-authentication.
6. Worker unavailable, D1 quota exceeded, Firestore bridge denied/timeout: protected Owner actions remain denied.
7. Firestore Rules Emulator tests prove missing security document, disabled 2FA, stale session, malformed session, and absent bridge all deny the protected Platform Owner.
8. Existing tenant/staff access, POS checkout, and refund regressions remain unchanged.
9. No Production project IDs/secrets/URLs are introduced into Staging artifacts.

## Current decision

Proceed with isolated design and tests only. Do not change the active Staging branch, Firestore Rules, client gates, secrets, Firebase configuration, or deploy until the trusted Firestore session bridge is proven with least privilege. Production and Main remain untouched.
