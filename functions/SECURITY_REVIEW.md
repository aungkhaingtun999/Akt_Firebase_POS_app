# Existing App Owner 2FA — backend trust gap

Reviewed on 2026-12-19 against the current clean tenant-license branch.

## Observed implementation

- The browser loads `ownerSecurity/{ownerUid}` through the Firebase client SDK.
- `OwnerTwoFactorGate.tsx` verifies TOTP with the client-side `verifyTotpCode` helper.
- A successful browser verification calls `onVerified`; the current gate does not obtain a server-signed session claim.
- Recovery-code matching and consumption are also initiated from the browser. The browser updates the recovery-code list and failed-attempt counters through the client SDK.
- The TOTP secret is stored in the Firestore owner security document. The browser receives it to perform verification.

## Security consequence

The current 2FA gate is a user-interface/application gate, not a server-verifiable authorization factor for Admin SDK operations. A modified client can bypass local UI state. Therefore it is unsafe to mint `platformAdmin` or `owner2faVerified` custom claims based only on the current client callback or a client-writable Firestore flag.

## Required trusted design

1. Move TOTP verification and recovery-code consumption to a callable HTTPS function.
2. Keep TOTP secrets encrypted at rest with a managed secret/key service; do not return the secret to the client after enrollment.
3. Enforce server-side attempt throttling/lockout and atomic one-time recovery-code consumption.
4. After successful step-up verification, issue a short-lived custom claim or server-side session marker bound to the authenticated UID, with expiry and explicit revocation semantics.
5. The privileged audit function must verify the Firebase ID token, App Check, UID/email identity, platform-admin authorization, and unexpired step-up proof on every invocation.
6. Add emulator tests for replay, concurrent recovery-code use, expired proof, revoked admin access, missing App Check, forged client fields, and cross-account attempts.

## Rollout boundary

This review is read-only. No ownerSecurity documents, TOTP secrets, recovery codes, Rules, user accounts, or Production data were read or changed by this PR. No custom claims were issued. Do not enable privileged audit access until the trusted flow is implemented and independently reviewed.
