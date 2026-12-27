# Owner Two-Factor Authentication Security

## Trust boundaries

- `ownerSecurity/{uid}` contains public status only: whether TOTP is enabled, failed-attempt/lock status, unused recovery-code count, and an opaque `verifiedSessions` map. Clients may read this status but cannot write it.
- `ownerSecurityPrivate/{uid}` is server-only. It stores the TOTP secret, salted recovery-code hashes, pending enrollment state, and the last accepted TOTP time step.
- Firestore Rules deny every client create/update/delete on the public status document and deny all client reads/writes to the private document.
- Legacy secret fields on `ownerSecurity/{uid}` are not client-readable. The authenticated migration callable moves valid legacy data into the private collection and removes the old fields before the client fetches public status.

## Verification lifecycle

1. Enrollment starts through a callable that generates the TOTP secret and one-time recovery codes on the server. Only the one-time setup response returns the plaintext values.
2. Enrollment is activated only after the server validates a current TOTP code.
3. Login verification, recovery-code matching/consumption, failed-attempt counting, and temporary lockouts run inside trusted callable transactions.
4. TOTP replay is blocked by storing the last accepted time step. Recovery codes are salted, hashed, and atomically marked used.
5. Successful verification atomically writes a short-lived proof into `ownerSecurity/{uid}.verifiedSessions`, keyed by the Firebase `auth_time` for that login session. The callable prunes expired entries and retains a bounded set of active sessions.
6. Firestore Rules read the server-written proof map and require an unexpired entry for the current `auth_time` whenever Owner 2FA is enabled. Missing, expired, or different-session proofs fail closed.
7. The client UI asks a callable for the current session status; it does not use browser storage or client-writable claims as proof of MFA.

## Operational constraints

- Functions are configured for the Staging Firebase project through the existing Staging deployment configuration.
- This PR changes source and tests only. It does not deploy Functions, migrate live documents, or alter Production.
- After explicit Staging deployment approval, validate first-time enrollment, existing-account legacy migration, valid/invalid TOTP, TOTP replay, recovery-code single use under concurrent requests, lockout, re-key, disable, MFA session expiry, and Platform Admin access.
