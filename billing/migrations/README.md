# Billing database migration — review draft only

Target isolated Neon branch: `akt-billing-dynamic-pricing-staging-20261230`

## Status
- This file is a migration draft only. It has NOT been executed.
- No production database, Firebase project, or existing POS database is modified.
- Do not apply until the schema is reviewed and the user explicitly authorizes execution on the isolated Neon branch.

## Security model
- Browser clients must never connect to this database.
- A server-side API must verify Firebase identity, tenant membership, role, and server-verified Platform Owner 2FA before privileged operations.
- Tenant 2FA remains opt-in and separate from Platform Owner MFA; if enabled, require a server-verified tenant session.
- Do not create Firestore client-write paths for invoices, payments, pricing publication, or commission settlements.
- Provider webhooks must verify signatures before changing payment state; use provider event IDs and idempotency keys to prevent replay/double processing.
- Published pricing versions and financial audit records must be treated as immutable by application policy and database privileges.

## Open design checks before execution
1. Confirm tenant identity key and currency/minor-unit convention against the deployed app.
2. Confirm pricing configuration JSON contract with `saasBilling.ts` and `dynamicPricing.ts`.
3. Add database constraints/triggers for immutable published versions, balanced settlement items, and invoice amount reconciliation.
4. Define dedicated Render server DB role and grants; never use an owner connection string in the application.
5. Confirm retention, backup, and migration rollback strategy.

## Tables
Pricing plans/versions, tenant subscriptions, usage records, invoices/lines, payments, commission ledger/settlements, settlement items, webhook events, idempotency records, and audit events.
