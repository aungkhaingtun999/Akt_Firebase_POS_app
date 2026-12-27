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

## Additional IAM and Firebase token risk review (2026-12-27)

Official Google documentation review identified two material risks that rule out a casually provisioned service-account key:

- Firestore IAM permissions such as `datastore.entities.get/create/update/delete` authorize entity operations at the Firestore database/project IAM boundary; they are not Firestore document-path or collection-path ACLs. A custom IAM role can reduce the permission set, but it does not make a credential safe for only `ownerSecurity/{oneUid}` while the same principal has entity access to the rest of the database. Therefore a Worker-held Firestore writer credential has a potentially broad data-plane blast radius even if its code intends to update one document.
- Firebase's custom-token documentation explicitly warns that any active service-account private key belonging to the Firebase project can mint custom tokens for any UID, even if that service account has zero IAM roles. A holder of such a key can impersonate users and bypass MFA/blocking functions. Do not create/export a service-account private key merely to make Cloudflare work. Do not place a Firebase service-account JSON key in Cloudflare Secrets for this design.

Consequences:
- The service-account REST writer option is rejected as the default bridge.
- A custom role alone does not resolve document-level isolation.
- Cloudflare D1 remains unable to satisfy Firestore Rules by itself.
- The remaining safe paths require a supported trusted identity bridge that avoids distributing a project service-account private key and proves narrow authorization, or a separately funded/approved managed Firebase backend. Until such a path is demonstrated, keep current protected owner actions denied when 2FA cannot be verified; do not implement a bypass or deploy an incomplete Worker.

References:
- Google Cloud Firestore IAM permissions and custom roles: https://firebase.google.com/docs/firestore/security/iam
- Firebase custom-token security warning: https://firebase.google.com/docs/auth/admin/create-custom-tokens
- Firebase custom claims are privileged server-side operations: https://firebase.google.com/docs/auth/admin/custom-claims

## Additional authorization-boundary findings from exact source review

The current implementation has a broader Owner scope than the Platform Owner-only proposal:

- In `firestore.rules`, `isOwnerTwoFactorSatisfied()` is referenced by both `isPlatformAdmin()` and multiple Store Owner paths, including Store Owner role checks, sales/inventory authorization, FIFO/FEFO operations, tenant-license/payment reads, and owner-change logs. It is therefore a shared Owner gate, not an isolated Platform Admin-only gate.
- `requireVerifiedOwner()` in `functions/src/ownerTwoFactor.ts` checks that a caller is authenticated and has a verified email, then returns the caller UID. It does not itself restrict calls to the App Owner UID/email. This may be appropriate if 2FA is intended for all tenant Store Owners, but it must be an explicit product/security decision before changing the authorization boundary.
- The Firebase Rules identity check for the Platform Admin is hard-coded to the App Owner email, while the Store Owner identity is resolved through UID/store ID or tenant license ownerEmail. These are different identity classes and must not be conflated.

Required design decision before implementation:
1. Is mandatory 2FA required only for the App/Platform Owner, or for every tenant Store Owner as well?
2. If only Platform Owner, change the rule helper usage by explicit identity-specific functions and test every Store Owner path to prove tenant owners are not accidentally locked out.
3. If all Store Owners, the Cloudflare service must support per-owner enrollment and sessions, not just a single hard-coded App Owner identity.

Do not alter the current rules in this design-only PR. Preserve existing tenant login, POS, and refund behavior until this scope is explicitly settled and regression-tested.


## Confirmed policy decision — Platform Owner only (2026-12-27)

The user has explicitly selected this policy:

- Mandatory 2FA applies to exactly one identity: the App Owner / Platform Owner account.
- Tenant Store Owners, tenant staff, and other tenant users are not subject to mandatory 2FA under this policy.
- Do not extend the mandatory 2FA gate to tenant login, Store Owner POS, checkout, refunds, inventory, FIFO/FEFO, tenant licensing, or tenant payment workflows.
- Existing tenant authentication and authorization behavior must remain unchanged by the Platform Owner 2FA implementation.

### Identity binding requirements

- The Platform Owner must be identified by a server-controlled, immutable Firebase UID allowlist/configuration for the Staging project, with the expected verified App Owner identity checked as an additional consistency condition.
- The email string alone, client-supplied role, client-supplied UID, tenant ownerEmail, store ID, or a mutable Firestore profile field is not sufficient to designate the Platform Owner.
- The Staging Platform Owner identity must be verified from trusted Firebase Authentication/project configuration before implementation. Never infer identity from a login form or user-provided request body.
- Production identity/configuration must never be copied into Staging automatically.

### Authorization-boundary redesign requirements

- Split the current shared helper into explicit policy functions, e.g. a Platform Owner 2FA predicate and tenant Store Owner authorization predicates that do not call the Platform Owner 2FA gate.
- Apply the mandatory 2FA predicate only to Platform Owner-only administrative operations.
- Preserve tenant Store Owner authorization checks and all existing tenant business paths; do not remove unrelated role, store-membership, tenant-license, or ownership checks while separating the 2FA predicate.
- Review every existing isOwnerTwoFactorSatisfied() call site individually. Classify each as Platform Owner-only, tenant Store Owner, shared, or ambiguous. Shared/ambiguous operations must be split or explicitly resolved before changing rules.
- On the Platform Owner path, a missing security record, totpEnabled != true, missing/expired/malformed verified session, failed verification, unavailable verification service, or bridge error must deny protected Platform Owner operations. Enrollment is a restricted bootstrap-only state; it must not grant access to protected admin operations.
- A tenant Store Owner with no Platform Owner identity must not be blocked by the Platform Owner 2FA state, and must still pass the original tenant-specific authorization requirements.

### Required regression matrix

| Identity / state | Platform Owner admin actions | Tenant Store Owner business actions |
|---|---|---|
| Authorized Platform Owner, not enrolled | Deny protected admin actions; allow only the narrowly scoped enrollment/bootstrap flow | Not applicable |
| Authorized Platform Owner, valid current 2FA session | Allow subject to all existing admin authorization checks | Not applicable |
| Authorized Platform Owner, invalid/expired/replayed OTP or stale session | Deny protected admin actions | Not applicable |
| Non-Platform tenant Store Owner, no 2FA record | Not applicable; must not gain Platform Owner privileges | Preserve existing access when original tenant checks pass |
| Non-Platform tenant Store Owner, unrelated 2FA record | Deny Platform Owner privileges | Preserve existing tenant access; ignore Platform Owner 2FA state |
| Tenant staff / unauthenticated / wrong identity | Deny | Preserve existing role-based denial/allowance exactly as before |

### Implementation sequence (must remain Staging-only)

1. Inventory all isOwnerTwoFactorSatisfied() rule call sites and all client/backend 2FA call sites; produce a call-site classification before editing.
2. Verify the Staging Platform Owner UID from trusted Firebase Auth metadata; do not use email-only authorization.
3. Define separate Platform Owner and tenant authorization helpers without changing behavior yet; add Firestore Rules Emulator tests for every classified path.
4. Solve and security-review a supported trusted verification/session bridge. Cloudflare Free may host only 2FA endpoints; D1 or Worker state alone cannot authorize Firestore Rules.
5. Implement enrollment bootstrap and mandatory Platform Owner gate as one coordinated change across backend, rules, and client UI. Never enable mandatory enforcement before secure enrollment and recovery are operable, but once policy is active, no bypass/fail-open path is allowed.
6. Run all existing tenant login, POS checkout, refund, inventory, FIFO/FEFO, license, and staff regression tests plus the Platform Owner 2FA negative/positive matrix.
7. Deploy to Staging only after all gates pass and the user explicitly approves deployment. Main and Production remain untouched.

### Current status after policy confirmation

Policy scope is settled. This document remains design-only. No runtime code, Firestore Rules, client gate, Firebase configuration, secrets, or deployment has been changed by this policy update. The trusted Firestore authorization bridge remains unresolved; do not create a Worker or weaken rules until that blocker is solved.
