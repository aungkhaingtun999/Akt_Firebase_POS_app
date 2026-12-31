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


## First-pass Firestore Rules call-site inventory (Staging baseline)

Source reviewed: firestore.rules on staging/firebase-isolation-20261225 (blob SHA 620f243c06d16884fef9b5b4d88d7f180e518d56). This is a classification of the observed helper dependencies, not authorization approval to edit them.

| Rule helper / call-site family | Observed use | Policy classification / required treatment |
|---|---|---|
| isPlatformAdmin() / isPlatformAdminIdentity() | Platform admin identity and privileged SaaS administration | Platform Owner-only. Platform admin identity must be strongly bound to the trusted Staging UID; privileged actions require mandatory 2FA. |
| isStoreOwner(storeId) | Store-owner identity currently ANDs the shared 2FA helper | Tenant Store Owner path. Remove dependency on Platform Owner 2FA while preserving verified identity and store ownership checks. |
| isStoreMember(), isStoreOwnerOrAdmin(), isManagerUp(), canSell(), canCreateInventoryMovement(), canManageStock(), canUpdateRetailPriceRole(), canManageOrConsumeFifoLot() | Tenant role/owner authorization and business operations | Tenant paths. Must not call Platform Owner 2FA for a non-Platform tenant identity. Preserve existing role and membership checks. |
| isSyncAndOwnerOrRole(), canCreatePosSale(), canApplyPosStockUpdate() | Tenant sync, atomic POS sale, and stock updates | Critical tenant business paths. Remove only the accidental shared 2FA dependency from tenant-owner branches; retain license, owner, membership, stock and role validations unchanged. |
| storeInvites owner read/list branches | Tenant owner invite access; one list branch directly calls the shared helper | Tenant owner branch must not require Platform Owner 2FA. Platform admin branch remains protected through isPlatformAdmin(). |
| tenantLicenses get/list | Platform admin management plus tenant owner/member reads | Platform admin management remains 2FA-protected. Tenant owner get/list must not be gated by Platform Owner 2FA; retain ownerEmail, active-member, and verified identity checks. |
| tenantPayments get/list | Platform admin access plus tenant owner reads currently calling the shared helper | Platform admin branch remains protected. Tenant owner read branch must retain isVerified() and exact storeId/ownerEmail ownership but must not require Platform Owner 2FA. |
| ownerChangeLogs get/list | Platform admin access plus ownerUid self-read currently calling the shared helper | Platform admin branch remains protected. Tenant owner self-read must not require Platform Owner 2FA; retain verified identity and exact ownerUid binding. |
| saasPlans, tenantEmails, signupRequests, platformSettings, and other Platform Admin writes | Privileged platform administration uses isPlatformAdmin() | Platform Owner-only; mandatory 2FA remains required through the hardened Platform Owner predicate. |

### First-pass findings requiring careful refactor

1. The current helper is embedded in generic Store Owner and tenant-owner paths. Simply changing isOwnerTwoFactorSatisfied() to require 2FA would lock out tenant owners; simply making it always true would bypass Platform Owner 2FA. Neither is acceptable.
2. The most sensitive regression target is canCreatePosSale(): its tenant owner branch currently calls the shared helper. A careless refactor could break or weaken Complete Sale. Preserve every existing sale payload, license, store ownership, and member-role condition.
3. canApplyPosStockUpdate() and the inventory/FIFO/FEFO helpers also use the shared helper for tenant-owner paths. Keep all stock-integrity and role constraints intact.
4. Tenant payment/license/owner audit reads contain explicit shared-helper calls and need distinct tenant-self authorization branches.
5. Every call site must be rechecked after refactoring with Firestore Rules Emulator tests; this first-pass table does not replace a complete line-by-line audit of all nested helper dependencies.

## First-pass client/backend boundary inventory

- src/App.tsx currently derives Platform Admin UI identity using isPlatformAdminEmail(userEmail), loads owner security/session state for that UI identity, and has a UI path that treats a missing totpEnabled state as verified. That missing-enrollment behavior must be removed for the designated Platform Owner only, but only in the same release that secure enrollment/bootstrap and the trusted session bridge are ready.
- src/services/ownerGovernanceService.ts currently invokes Firebase callable Functions for enrollment, rekey, verification, session status, disable, and recovery rotation. These are Platform Owner security operations under the confirmed policy; they must not be invoked for tenant login or normal tenant workflows.
- functions/src/ownerTwoFactor.ts currently accepts any authenticated, email-verified caller through requireVerifiedOwner(); it does not enforce the single authorized Platform Owner UID. All 2FA callable endpoints must enforce the Staging Platform Owner UID server-side before processing requests.
- The existing Functions implementation is not deployed to Staging. No alternate Worker bridge is approved until it can safely establish the Firestore authorization state without a broadly privileged project credential.

This inventory is preliminary and based on the exact Staging baseline files fetched above. It must be completed and tested before any runtime/rules change.


## Clarification — tenant 2FA is optional and user-controlled (2026-12-27)

The user has clarified the policy as follows:

- App Owner / Platform Owner: mandatory 2FA. Protected Platform Owner administrative actions must fail closed unless the Owner has completed enrollment and has a valid trusted verification session.
- Tenant Store Owners: 2FA is optional. A tenant may choose to enable it, or choose not to use it. No tenant is forced into enrollment by the Platform Owner policy.
- Tenant staff: no mandatory 2FA requirement is introduced by this policy. Existing authentication and role-based authorization remain unchanged.
- If a tenant does not opt in, their existing login and business workflows must continue without being blocked by the Platform Owner 2FA gate.
- Optional tenant 2FA, if implemented, must be a separate, explicit opt-in policy and authorization path. It must not reuse the Platform Owner identity predicate or accidentally make tenant 2FA state a prerequisite for ordinary POS, Complete Sale, Refund, Inventory, FIFO/FEFO, license, or payment operations.
- The exact semantics for a tenant who voluntarily enables 2FA (which sensitive actions require a fresh second factor, trusted session duration, recovery, and account recovery) must be designed and documented separately before implementation. Do not silently infer that tenant opt-in 2FA should block every workflow.
- Tenant opt-in enrollment must be user-controlled, securely authenticated, and recoverable. If tenant 2FA is enabled for a particular protected action, that action must fail closed when verification is required but unavailable; however, this must not be applied to tenants who have not opted in.

### Updated policy separation

Use three explicit authorization concepts rather than a shared Owner 2FA helper:

1. Platform Owner identity and mandatory 2FA gate — applies only to the single trusted Staging App Owner UID.
2. Tenant Store Owner identity and ordinary tenant authorization — preserves current verified identity, store ownership, license, membership, and role checks without inheriting Platform Owner 2FA.
3. Optional tenant 2FA state — separate opt-in capability, disabled by default, with its own enrollment/verification policy and clearly scoped protected actions. It cannot grant Platform Owner privileges and cannot be used to bypass tenant role/license checks.

The Firestore Rules call-site inventory must now classify each existing shared-helper use into Platform Owner-only, tenant ordinary authorization, optional tenant-2FA candidate, or ambiguous. Unless a tenant action is explicitly selected for optional 2FA in a separately approved design, preserve the existing tenant authorization behavior and do not gate it on tenant 2FA.


## Exact shared-helper occurrence audit (23 occurrences)

The Staging baseline Firestore Rules blob SHA remains `620f243c06d16884fef9b5b4d88d7f180e518d56`. A source scan found 23 textual occurrences of `isOwnerTwoFactorSatisfied()` including its definition. The 22 call sites are classified below. Line numbers refer to this exact baseline blob and must be refreshed if the file changes.

| Line | Caller / rule context | Classification under confirmed policy |
|---:|---|---|
| 67 | isPlatformAdmin() | Platform Owner mandatory gate — retain but replace with strict Platform Owner-specific predicate. |
| 134 | isStoreOwner(storeId) | Tenant owner identity helper — remove Platform Owner 2FA dependency; preserve verified tenant owner identity. |
| 159 | isStoreMember(storeId) owner branch | Tenant owner path — no Platform Owner 2FA dependency. |
| 166 | isStoreOwnerOrAdmin(storeId) owner branch | Tenant owner path — no Platform Owner 2FA dependency. |
| 183 | isManagerUp(storeId) owner branch | Tenant owner path — no Platform Owner 2FA dependency. |
| 189 | canSell(storeId) owner branch | Tenant owner/POS path — no Platform Owner 2FA dependency; preserve role checks. |
| 195 | canCreateInventoryMovement(storeId) owner branch | Tenant inventory path — no Platform Owner 2FA dependency; preserve role checks. |
| 210 | isSyncAndOwnerOrRole(storeId, ...) owner branch | Tenant sync path — no Platform Owner 2FA dependency; preserve license and role checks. |
| 227 | canCreatePosSale(storeId) owner branch | Critical tenant Complete Sale path — no Platform Owner 2FA dependency; preserve every existing sale/license/owner/member predicate. |
| 239 | canManageStock(storeId) owner branch | Tenant stock path — no Platform Owner 2FA dependency; preserve role checks. |
| 457 | canApplyPosStockUpdate(...) owner branch | Critical tenant stock update path — no Platform Owner 2FA dependency; preserve license, owner, stock and role checks. |
| 473 | canUpdateRetailPriceRole(storeId) owner branch | Tenant pricing path — no Platform Owner 2FA dependency; preserve maker-checker and role checks. |
| 487 | canManageOrConsumeFifoLot(...) owner branch | Tenant FIFO path — no Platform Owner 2FA dependency; preserve quantity and role checks. |
| 892 | storeInvites list, existing().ownerId == request.auth.uid branch | Tenant owner read path — no Platform Owner 2FA dependency; preserve exact owner binding. |
| 948 | tenantLicenses get owner branch | Tenant license read — no Platform Owner 2FA dependency; preserve verified identity and ownership. |
| 952 | tenantLicenses list ownerEmail branch | Tenant license list — no Platform Owner 2FA dependency; preserve exact ownerEmail binding. |
| 992 | tenantPayments get, storeId owner branch | Tenant payment read — no Platform Owner 2FA dependency; preserve verified identity and exact store ownership. |
| 993 | tenantPayments get, ownerEmail branch | Tenant payment read — no Platform Owner 2FA dependency; preserve verified identity and exact ownerEmail binding. |
| 997 | tenantPayments list, storeId owner branch | Tenant payment list — no Platform Owner 2FA dependency; preserve verified identity and exact store ownership. |
| 998 | tenantPayments list, ownerEmail branch | Tenant payment list — no Platform Owner 2FA dependency; preserve verified identity and exact ownerEmail binding. |
| 1119 | ownerChangeLogs get, ownerUid self-read branch | Tenant/owner self-read — no Platform Owner 2FA dependency; preserve verified identity and exact ownerUid binding. |
| 1121 | ownerChangeLogs list, ownerUid self-read branch | Tenant/owner self-read — no Platform Owner 2FA dependency; preserve verified identity and exact ownerUid binding. |

The helper definition itself is at line 51. It currently returns true when the security document is absent or TOTP is not enabled; that behavior is unacceptable for the mandatory Platform Owner gate. Do not simply change this shared helper to strict mode, because 21 tenant-oriented call sites above would then inherit mandatory 2FA and could block tenant workflows. Do not simply make the helper always true, because that would bypass Platform Owner 2FA.

### Optional tenant 2FA implementation boundary

No existing tenant path is to be gated merely because a tenant has opted in. The optional feature requires a separate design decision defining the exact protected actions. Until that is separately specified and implemented, tenant opt-in must not alter existing authorization behavior; the present task is to isolate mandatory Platform Owner 2FA without regressing tenants.


## Existing Emulator test coverage and identified policy gaps (Staging baseline)

Reviewed `tests/firestore-rules.test.mjs` (blob SHA `ce80a0c6a287609916485d2f3a9965dec7c12bf3`, 1,343 lines) and `.github/workflows/firestore-rules-emulator.yml` (blob SHA `b7951d3e89ed0826737609693664068395bdc1e9`). No tests were changed in this documentation-only review.

Existing relevant tests:

- `Owner 2FA private state is server-only and public security status is read-only`: confirms clients cannot write security status or read/write private TOTP/recovery state.
- `Owner with enabled 2FA needs a valid unexpired server-created session proof`: currently checks a tenant Store Owner with `totpEnabled: true` cannot read the store without a valid session, and can after a server-created session is seeded.
- `Platform Admin privileges require a valid server-created MFA session when 2FA is enabled`: currently checks a Platform Admin with enabled 2FA cannot read a store or create a tenant email mapping until a valid session exists.
- `enabled Owner 2FA gates direct and queried tenant financial and audit records`: currently checks the tenant Owner with enabled 2FA cannot read tenant license/payment/owner audit records until verified.
- `Owner with enabled 2FA cannot complete POS checkout until this auth session is verified`: explicitly checks tenant POS owner checkout is denied without a valid session and succeeds with a valid server-created session.
- `tests/owner-security-fail-closed.test.ts` checks client-side security lookup failure does not imply disabled/verified, and explicit retry/sign-out UI is available.

### Important interpretation of the new policy

The user has selected optional tenant 2FA. The existing conditional behavior is compatible with opt-in semantics only if enrollment itself is genuinely optional and secure: a tenant without an enabled 2FA record continues to use existing tenant workflows; a tenant who deliberately enables 2FA must satisfy the existing protected-action verification requirements. This policy must never make enrollment mandatory for tenants. Do not silently change which tenant actions are protected when opted in; document any proposed scope change separately.

### Test gaps to close before any rules refactor

1. Add a tenant Store Owner regression test with no `ownerSecurity` document proving ordinary tenant access and Complete Sale continue to work under the optional-by-default state.
2. Add a tenant Store Owner regression test with an explicit `totpEnabled: false` record proving ordinary tenant access and Complete Sale remain available.
3. Retain the existing tenant opted-in tests: no session denied for the protected action; valid server-created session allowed. Add negative expired/replayed/malformed session cases as needed.
4. Add a Platform Owner mandatory-policy test where the trusted Platform Owner identity has no security document: protected admin reads/writes must deny (unlike current shared helper behavior).
5. Add a Platform Owner mandatory-policy test where the security document exists but `totpEnabled` is false: protected admin actions must deny; only a narrowly scoped enrollment bootstrap action may proceed.
6. Add Platform Owner wrong UID / same email / wrong email / unverified email identity tests. The Platform Owner UID must come from trusted Staging Firebase Auth metadata, not be inferred from this test's email alone.
7. Add tests proving a tenant Owner UID can never gain Platform Admin rights by setting or inheriting any tenant 2FA state, profile field, email mapping, or store ID.
8. Add tenant Complete Sale, refund, inventory, FIFO/FEFO, and license regressions for both default-off and opted-in states. Use only emulator fixtures/test sales; never production/customer data.
9. Add tests that Platform Owner 2FA enforcement does not alter tenant staff/member role authorization.

### CI workflow note

The existing Firestore Rules Emulator workflow runs on pull requests targeting the Staging branch and includes Firestore Rules tests, Complete Sale and refund service integration tests, FIFO/FEFO allocation, refund safety, tenant email, and offline queue integrity. PR #49 remains a documentation-only draft; no claim is made that these new policy-specific test gaps have been implemented or run.

### Trusted identity verification blocker

The GitHub repository connector can inspect source and CI metadata but cannot read Firebase Authentication user records or the Staging project's trusted UID configuration. Therefore the actual Platform Owner UID has not been verified from Firebase Auth. Do not hard-code a guessed UID, use the email address alone as an immutable identity, or proceed to mandatory enforcement until the UID is obtained through an authorized Firebase Console/Admin inspection performed by the project owner or a properly authorized Firebase integration.


## Platform Owner UID confirmed by project owner for Staging review

The project owner supplied the Platform Owner UID after being asked to open the account in the `akt-firebase-pos-staging` Firebase Authentication Users list and copy its UID. The supplied value matches the candidate UID previously provided in this conversation. Treat this as project-owner confirmation for the Staging configuration review; this session still cannot independently query Firebase Auth metadata because no Firebase Auth connector is available.

Do not copy the raw UID into this design document, source control, logs, screenshots, or client-visible bundles. Before enforcement, place the confirmed UID only in the approved trusted server-side / Rules configuration location with reviewable change control, and verify that the account's verified App Owner identity is consistent. Email alone is not a substitute. This confirmation does not authorize any Production change.

## New bridge candidate review — Cloudflare OIDC federation and Firebase Auth custom claims (2026-12-28)

A further official-documentation review identified a potentially better bridge to prototype than a Firestore service-account writer. This is a candidate only; no credentials, IAM bindings, APIs, Worker, Firebase Auth claims, or runtime rules were changed.

### 1. Keyless Cloudflare-to-Google federation

Cloudflare now documents a native Google Cloud federated-credentials binding. A deployed Worker can obtain short-lived Google API credentials through Cloudflare OIDC and Google Security Token Service without storing a service-account JSON private key. The provider can be constrained to the exact Worker subject and deployed execution. This removes the exported-key/custom-token-minting risk associated with a static service-account key, but it does not by itself make the resulting Google permissions narrow. A service-account impersonation design must also avoid granting `iam.serviceAccounts.signBlob` / `signJwt` or broad Token Creator access.

Official references:
- Cloudflare Google Cloud federation: https://developers.cloudflare.com/workers/configuration/federated-credentials/google-cloud/
- Google Workload Identity Federation: https://cloud.google.com/iam/docs/workload-identity-federation

### 2. Candidate: short-lived Platform Owner 2FA custom claim

Firebase documents that trusted server-side Admin SDK code can set custom user claims, and Firestore Rules can inspect those claims in `request.auth.token`. Updated claims appear in a newly issued/refreshed ID token; clients can force-refresh with `getIdToken(true)`. Firebase IAM exposes `firebaseauth.users.update` as a permission.

Possible sequence to prove in an isolated prototype:
1. Cloudflare Worker verifies the Firebase ID token and binds it to the single trusted Staging Platform Owner UID.
2. Worker validates TOTP/recovery, anti-replay, brute-force limits, and current enrollment state.
3. Worker obtains a short-lived Google credential using Cloudflare OIDC federation (no exported service-account key).
4. A narrowly authorized Firebase Auth update operation sets a dedicated claim such as `platformOwner2faExp` to a short expiry timestamp. It must preserve all existing unrelated custom claims.
5. Client force-refreshes its Firebase ID token. Firestore Rules check the trusted claim and require its expiry to be in the future, in addition to the exact Platform Owner UID and existing authorization checks.
6. On every new protected action, Rules evaluate the expiry from the token; absent, malformed, stale, or expired claims deny. Worker failure or quota exhaustion cannot mint/refresh the claim.

This may avoid writing a session document to Firestore and therefore avoid a Worker-held Firestore data writer. It is not yet approved because the precise IAM boundary and revocation semantics remain to be proven.

### 3. Critical unresolved risks / proof gates

- Firebase's documented `firebaseauth.users.update` permission is broad at the user-account update surface. A custom IAM role can reduce permissions, but no document/UID-level condition has yet been proven for Firebase Auth user updates. Verify whether IAM Conditions can bind this principal to exactly one Auth UID. If not, the Worker credential could alter other users' Auth records/custom claims and this candidate must be rejected or further isolated.
- Do not grant `roles/firebaseauth.admin`; it includes broad Auth permissions. Do not grant service-account Token Creator or signing permissions.
- Verify the exact REST/Admin SDK call needed to set custom claims and its required IAM permissions without using service-account private-key signing or custom-token minting.
- Custom claims are stored on the user and propagate on token issuance/refresh, not instantaneously into an already issued ID token. Use an explicit numeric expiry checked by Rules; a short expiry limits stale-token exposure. Test clock skew, forced refresh failure, concurrent verification, and replay.
- A custom claim is not a substitute for the exact UID allowlist. Rules must check both the trusted Platform Owner UID and the claim; tenant users must never be able to set or inherit the claim.
- Confirm claim replacement/merge semantics so existing custom claims are not accidentally erased.
- Test revocation: a previously issued token with a still-valid expiry remains usable until expiry unless the design has a separate revocation mechanism. Choose a deliberately short TTL and document the maximum revocation delay.
- This design must never set a Platform Owner claim for a tenant UID, use an email-only identity check, or allow any client to write claims.
- No Platform Owner mandatory gate may be enabled until enrollment, recovery, expiry, revocation, and fail-closed behavior are fully tested together.

### 4. Firestore database-scoped IAM finding

Official Firestore Native documentation confirms IAM Conditions can scope access to a particular Firestore database resource. That is narrower than project-wide access, but still does not create document/collection-level ACLs. It could be useful only if a dedicated database were architecturally isolated; current Firestore Rules cannot use a document in a separate database as an authorization proof for the existing default database. Do not treat database scoping as sufficient for a Worker writing only `ownerSecurity/{uid}` in the current shared database.

Official reference:
- Firestore Native database-level IAM conditions: https://docs.cloud.google.com/firestore/native/docs/manage-databases

### Current decision

The preferred next technical proof is a **keyless OIDC + Firebase Auth custom-claim prototype**, with strict IAM review before any setup. This remains a design candidate, not a selected production architecture. Do not create a service account, IAM binding, Workload Identity Pool, Worker, custom claim, or Firestore Rules change yet. No billing upgrade is assumed. All further work remains Staging-only and requires explicit approval before any cloud-side configuration or deployment.

## Follow-up decision — keyless federation does not solve authorization scope (2026-12-28)

Official documentation confirms Cloudflare Workers can use OIDC federated credentials to obtain short-lived Google credentials without storing service-account private keys. This is a meaningful credential-hygiene improvement, but it is not a least-privilege authorization solution by itself.

The Firebase/Identity Platform documentation confirms:
- `setCustomUserClaims` is a privileged Admin SDK operation; claims propagate only when a new ID token is issued or the client force-refreshes.
- Identity Toolkit `SetAccountInfo` requires `firebaseauth.users.update`.
- Firebase IAM describes `firebaseauth.users.update` as permission to update existing Authentication users. The reviewed documentation does not establish a per-UID IAM resource boundary or condition for this operation.
- A static service-account key or permission to sign Firebase custom tokens can enable impersonation of any UID in the project and bypass MFA; this remains prohibited.

Therefore, the previously explored keyless OIDC + custom-claim design is **rejected for the current shared Firebase project** unless Google documents and a controlled proof demonstrates a strict per-UID authorization boundary. OIDC federation must not be mistaken for permission scoping.

### Remaining architecture paths to evaluate

1. **No-cloud-write Worker + separate authorization proxy:** Cloudflare Worker verifies 2FA, but the application must route all Platform Owner-only operations through a trusted server endpoint, and Firestore Rules must deny direct client access to those operations. The proxy must have narrowly isolated data access. This is a significant control-plane refactor; it must not be mixed into tenant POS paths.
2. **Isolated Platform Owner control-plane datastore/project:** Move only Platform Owner-exclusive control-plane records/actions into a separately isolated project or database whose IAM boundary can be granted to the Worker without access to tenant/customer/sales data. This requires a data-flow and migration design; no move is authorized.
3. **Firebase-native trusted backend:** Firebase Functions / other Google-hosted trusted backend may offer the natural Admin SDK bridge, but the current Functions deployment path requires a billing upgrade the project owner has declined. Do not enable billing.
4. **Keep existing 2FA enrollment paused:** Until one of the above paths is proven, do not activate mandatory enforcement or create a client-side-only substitute. Existing tenant logins and tenant workflows must continue unchanged. Platform Owner privileged actions must not be represented as protected by the new Worker until the full gate is implemented.

### Mandatory next proof before code

Produce a call graph of every Platform Owner-only action and the data it reads/writes, separate from tenant Owner and staff workflows. For each action, identify whether it can be moved behind a narrow proxy or isolated control-plane store without changing Complete Sale, Refund, Inventory, FIFO/FEFO, licensing, or payment flows. Then select one architecture and threat-model it before implementation.

No Cloudflare Worker source, Wrangler config, Firebase Auth claims, IAM roles, Firestore Rules, secrets, or deployments were changed by this review.

## Platform Owner authorization call-graph audit — Staging baseline (2026-12-28)

Inspected the following Staging baseline files and recorded their blob SHAs for reproducibility:
- `firestore.rules` — `620f243c06d16884fef9b5b4d88d7f180e518d56`
- `functions/src/index.ts` — `12db91d9d2dd7bcb899125a9bd483b1d020eef49`
- `functions/src/ownerTwoFactor.ts` — `4c5e9401a9180d110e6d8a30ef8400375fc60548`
- `src/App.tsx` — `2de952ddc750ce5235d2e35ccead746106b830a8`
- `src/services/ownerGovernanceService.ts` — `30a5f85010dde7485dcf3418c359bb4fb110826d`

### A. Current Platform Admin UI path

- `src/App.tsx:369-370`: derives `isPlatformAdmin` and read-only mode from the client-side email helper.
- `src/App.tsx:449-495`: fetches Owner security status and fails closed on fetch error; for Platform Admin with enabled TOTP, it asks the Functions session-status endpoint.
- `src/App.tsx:498-515`: polls/refreshes the 2FA session status only when the Platform Admin has `totpEnabled`.
- `src/App.tsx:587-651`: Platform Admin data loading is gated by auth readiness, Platform Admin status, owner-security readiness, and `twoFactorVerified`.
- `src/App.tsx:1358,1450-1454,1690-1734,2353`: SaaS Admin route/navigation/UI visibility is gated by the client-side Platform Admin flag.
- Important distinction: client UI gating is not a security boundary. Firestore Rules or a trusted server must enforce every protected operation.

### B. Firestore Rules authorization helpers and blast radius

- `firestore.rules:51-60` — `isOwnerTwoFactorSatisfied()` is a shared helper. It currently treats a missing `ownerSecurity/{uid}` document or `totpEnabled != true` as satisfied; this is the default-off behavior for tenant Owners and is not yet an acceptable mandatory Platform Owner policy.
- `firestore.rules:62-67` — `isPlatformAdminIdentity()` identifies Platform Admin by verified email string only; `isPlatformAdmin()` adds the shared 2FA helper. This must be hardened to the confirmed single Staging UID before mandatory enforcement, with the email retained only as a secondary consistency check if appropriate.
- `firestore.rules:92-240` — shared tenant helpers call Platform Admin and/or Owner 2FA logic: tenant operational/sync authorization, store owner, store member, manager, selling, inventory movement, POS sale, and stock management.
- `firestore.rules:457-489` — additional tenant owner/role authorization paths call the same Owner 2FA helper.
- Platform Admin-specific direct authorization call sites appear in the rules for signup requests, tenant license/payment/tenant email mapping, account/owner audit records, and administrative read/list/delete actions (including lines 888-1121).
- `canPlatformAdminPurgeStore()` is referenced across store-scoped collections for purge/delete authorization (including lines 1154, 1188, 1211, 1233, 1308, 1334, 1360, 1388, 1433, 1461, 1477, 1490, 1504, 1535, 1558, 1581, 1615, 1645, 1659, 1742, 1778, 1782, 1843, 1860). It is a cross-cutting tenant-data deletion gate, not a narrow control-plane-only operation.
- Conclusion: replacing or tightening the shared helper globally would affect tenant Store Owner operations and may block POS checkout, inventory, refunds, FIFO/FEFO, and other tenant workflows. Do not change it globally. Introduce a distinct Platform Owner gate and keep tenant Owner optional 2FA separate.

### C. Cloud Functions Owner 2FA endpoint authorization defect

- `functions/src/index.ts:19-31` exports the Owner 2FA callables.
- `functions/src/ownerTwoFactor.ts:35-52` — `requireVerifiedOwner()` checks authentication, verified email, and valid `auth_time`, then returns the caller UID. It does **not** restrict callers to the one Platform Owner UID.
- All exported endpoints call this generic helper: session status (69-70), migration (88-89), enrollment (166-167), rekey (197-198), confirmation (249-250), verification (313-314), disable (391-392), recovery regeneration (434-435).
- Before any endpoint is deployed or re-enabled for the Platform Owner policy, authorization must be restricted server-side to the exact configured Staging Platform Owner UID. Tenant Owner optional 2FA, if later built, must use a separate endpoint and separate policy.

### D. Data-flow classification and proxy feasibility

| Capability | Current data plane | Proposed treatment |
|---|---|---|
| Platform SaaS Admin UI / route | Client UI + Firestore Rules | UI only; authoritative checks remain server/Rules-side |
| Signup request review/approval | Firestore administrative collections | Candidate control-plane proxy, subject to collection inventory and write semantics |
| Tenant license and payment administration | Shared Firestore collections | Candidate control-plane proxy; preserve tenant read/sync paths and avoid broad Admin credentials |
| Tenant email mapping / ownership governance | Shared mapping and audit collections | Candidate control-plane proxy only after data ownership and recovery semantics are mapped |
| Store purge / tenant-data delete | Store-scoped tenant collections | Do not proxy or change until explicit destructive-action design, approval workflow, backup/restore and per-tenant isolation are proven |
| POS sales, refunds, inventory, FIFO/FEFO | Tenant operational Firestore collections | Keep on existing tenant authorization path; no Platform Owner 2FA dependency |
| Owner TOTP private state | `ownerSecurityPrivate` + public status/session metadata | Keep private state server-only; do not let Worker write tenant operational collections |

This is a first-pass code-path inventory, not yet a complete collection-by-collection data-flow proof. The next audit must inspect the exact match blocks and client service calls for signup/license/payment/email mapping before selecting any proxy boundary.

### E. Required remediation before runtime implementation

1. Replace email-only Platform Admin identity with the exact confirmed Staging UID plus verified-email consistency check. Never copy the raw UID into this document or a client bundle.
2. Split `isPlatformAdmin()` from tenant `isOwnerTwoFactorSatisfied()`; do not apply mandatory Platform Owner 2FA to tenant Owner paths.
3. Harden every 2FA callable to the one Platform Owner UID, or keep these endpoints disabled until that restriction is implemented.
4. Enumerate exact Firestore collections, service methods, callable endpoints, reads/writes, and destructive operations for SaaS Admin.
5. Define a dedicated narrow control-plane authorization path that does not grant Cloudflare access to the shared tenant operational database.
6. Add emulator tests proving: Platform Owner wrong UID denied; matching UID without proof denied; matching UID with valid unexpired proof allowed; tenant Owner without opt-in remains unaffected; tenant Owner optional 2FA never becomes Platform Owner; tenant staff unaffected; POS Complete Sale/refund/inventory/FIFO/FEFO remain unchanged.
7. Only after code review and all tests pass may a separate Staging-only runtime PR be proposed. No deploy without explicit approval.

No runtime source, Firestore Rules, Firebase Auth users/claims, IAM, Worker configuration, secrets, or deployments were changed in this audit.

## SaaS Admin service-to-Firestore data-flow audit — Staging baseline (2026-12-28)

Inspected:
- `src/services/saasService.ts` — blob `c3d0ead3b835da0647c5ff5edd32f2ddc49b8d1f`
- `src/services/approvalService.ts` — blob `0242cb2b0edb84b72516c6018a24348800e7a4c3`
- `src/services/ownerGovernanceService.ts` — blob `30a5f85010dde7485dcf3418c359bb4fb110826d`
- `src/views/SaasAdminView.tsx` — blob `43eed20320e025cf09951531ca3b748c1a66b6f6`
- Relevant Rules sections in `firestore.rules` at the Staging baseline SHA recorded above.

### 1. SaaS control-plane candidates currently written directly by the browser

`src/services/saasService.ts`:
- `saveTenantLicense()`: reads `signupRequests/{requestId}`, queries `tenantLicenses` by owner email, reads `tenantEmails/{emailKey}`, then batches writes to `tenantLicenses/{storeId}`, optional `tenantEmails/{emailKey}`, and `signupRequests/{requestId}`. This is an atomic cross-collection provisioning operation; moving only one write behind a proxy would break consistency. Duplicate-email checks and request binding must be repeated server-side in a transaction.
- `renewTenantLicense()`: atomically updates `tenantLicenses/{storeId}` and creates `tenantPayments/{paymentId}`. This is a high-integrity financial/license operation; server implementation must be idempotent and transactionally bind payment to the exact license and expiry change.
- `setTenantStatus()`, `setTenantSyncEnabled()`, `deleteTenantLicense()`: direct updates/deletion of `tenantLicenses`; these are privileged control-plane mutations.
- `purgeTenantStoreData()`: deletes store subcollection documents, invites, and root store record; destructive, broad tenant data deletion. Must remain out of scope for initial proxy migration. Requires explicit confirmation, backup/restore, audit, tenant isolation, resumability, and idempotency.
- `submitSignupRequest()`: public signup create to deterministic `signupRequests/{emailKey}`; should remain a narrowly constrained public create path and must not be routed through the Platform Owner 2FA Worker.
- `fetchSignupRequestsFromServer()`, `updateSignupRequestStatus()`, `deleteSignupRequest()`: App Owner queue read/update/delete; these are privileged approval operations.
- `saveSaasPlanConfig()`, `resetSaasPlansToDefault()`: writes global `saasPlans`; these are privileged configuration mutations. Reads are public to signed-in users under Rules.

### 2. Rules authorization and implications

- `saasPlans`: signed-in users may read; only `isPlatformAdmin()` may create/update. Do not put ordinary plan reads behind a Worker.
- `signupRequests`: public create is narrowly validated; get/list/update/delete are Platform Admin gated. Keep public request creation separate from owner approval.
- `tenantLicenses`: tenant owner/member reads are intentionally allowed under tenant identity/role rules; Platform Admin gets administrative reads. Keep tenant license reads and tenant operational workflows out of the mandatory Platform Owner 2FA path.
- `tenantEmails`: contains email-to-store ownership mapping and is sensitive; administrative access must not become a broad client read/write path. Preserve duplicate-owner prevention and legacy mapping compatibility.
- `tenantPayments`: payment records are financial audit data; reads/writes must be limited to intended owner/tenant contexts, immutable where possible, and atomically linked to license renewal.
- Rules for tenant license/payment/mapping are shared with tenant access paths in places. A global rewrite of the shared Owner helper would risk tenant workflows.

### 3. Store approval service is not the same as Platform signup approval

`src/services/approvalService.ts` primarily operates under `stores/{storeId}/...`:
- Store-scoped `approvalRequests`, `auditLogs`, products, sales, customers, FIFO lots, inventory movements, suppliers, shifts, purchases, supplier payments, and cash drawer transactions.
- It includes Maker-Checker business approval flows that can trigger real tenant operational writes (stock and financial records).
- This service must **not** be moved behind the Platform Owner 2FA Worker. It belongs to tenant business authorization and must retain its existing Maker-Checker and tenant role rules.
- This distinction is critical: “Approval” in tenant inventory/purchase workflow is not Platform SaaS signup approval.

### 4. Owner governance audit writes

`src/services/ownerGovernanceService.ts`:
- Reads only the caller's `ownerSecurity/{uid}` public status document.
- Calls Cloud Functions for enrollment, verification, recovery, and session status.
- Writes `ownerChangeLogs` and, when a store ID is supplied, mirrors logs to `stores/{storeId}/auditLogs` using the current authenticated client.
- Audit-log writes are not proof of 2FA and must not be accepted as an authorization signal. Keep the authoritative verified session in trusted server-controlled state.
- Consider moving only Platform Owner global governance logs to a dedicated control-plane audit sink; do not change tenant store audit logging in the same migration.

### 5. Recommended phased boundary (design only; not approved implementation)

**Phase A — narrow, low-blast-radius Platform Owner control plane**
- signup request queue review (read/list, approve/reject, delete only if product policy requires)
- SaaS plan configuration
- tenant license create/edit/status/sync changes
- tenant license renewal + tenant payment append as one atomic/idempotent operation
- tenant email ownership lock creation during provisioning

These operations should be exposed as explicit server endpoints with schema validation, exact Platform Owner UID authorization, fresh Firebase ID-token verification, trusted 2FA proof, CSRF/origin protections as applicable, replay/idempotency keys, audit trail, rate limits, and fail-closed behavior. Do not grant a Worker a broad service-account credential to the existing shared Firestore database.

**Phase B — defer**
- store purge and all cross-collection tenant data deletion
- tenant Maker-Checker approval workflows
- POS sales, refunds, inventory, FIFO/FEFO, stock movements, supplier payments, offline sync
- tenant Owner optional 2FA implementation

### 6. Architecture consequence

A Worker proxy alone cannot protect operations while the browser still has direct Firestore Rules permission to perform the same privileged writes. For every Phase A mutation, Rules must deny direct client writes and allow only a separately proven trusted backend path. The proxy must own the full atomic business operation; splitting the existing multi-document batches across client and Worker is not safe.

No client service, Firestore Rules, Functions, Worker code, credentials, or deployments were changed by this audit. This is a source-level data-flow review; emulator tests and a complete rule matrix are still required before implementation.
