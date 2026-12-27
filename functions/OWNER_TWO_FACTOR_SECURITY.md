# Owner Two-Factor Authentication Security

## Trust boundaries

- `ownerSecurity/{uid}` contains public status only: whether TOTP is enabled, failed-attempt/lock status, and the count of unused recovery codes.
- `ownerSecurityPrivate/{uid}` is server-only. It stores the TOTP secret, salted recovery-code hashes, pending enrollment state, and the last accepted TOTP time step.
- Firestore Rules deny every client create/update/delete on the public status document and deny all client reads/writes to the private document.
- Legacy secret fields on `ownerSecurity/{uid}` are not client-readable. The authenticated migration callable moves valid legacy data into the private collection and removes the old fields before the client fetches public status.

## Verification lifecycle

1. Enrollment starts through a callable that generates the TOTP secret and one-time recovery codes on the server. Only the one-time setup response returns the plaintext values.
2. Enrollment is activated only after the server validates a current TOTP code.
3. Login verification, recovery-code matching/consumption, failed-attempt counting, and temporary lockouts run inside trusted callable transactions.
4. TOTP replay is blocked by storing the last accepted time step. Recovery codes are salted, hashed, and atomically marked used.
5. Successful verification atomically writes a short-lived server-only session proof bound to the Firebase `auth_time` for the current login session.
6. Firestore Rules require that proof for an Owner or Platform Admin whenever that UID has TOTP enabled. Missing, expired, or different-session proofs fail closed.
7. The client UI asks a callable for the current session status; it does not use browser storage or client-writable claims as proof of MFA.

## Operational constraints

- Functions are configured for the Staging Firebase project through the existing Staging deployment configuration.
- This PR changes source and tests only. It does not deploy Functions, migrate live documents, or alter Production.
- After explicit Staging deployment approval, validate first-time enrollment, existing-account legacy migration, valid/invalid TOTP, TOTP replay, recovery-code single use under concurrent requests, lockout, re-key, disable, MFA session expiry, and Platform Admin access.
