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
1. Currency adapter is now implemented in `billing-api/money.mjs`: MMK uses exponent 0 (whole Kyat); USD, THB, and SGD use exponent 2. Exact decimal-string formatting and half-up conversion are covered by `billing-api/money.test.mjs`. Confirm business/accounting rounding policy before any write-side billing implementation.
2. Map the complete `PricingPlanVersion` lifecycle (draft, impact_reviewed, approved, scheduled, published, archived), multi-currency fee maps, region overrides, feature flags, approval metadata, and seed versions into `pricing_config`. The SQL lifecycle guard now mirrors the status transitions, but seed/import behavior still needs an adapter.
3. Map existing subscription, invoice, and commission settlement status vocabularies to SQL statuses. Main's `CommissionSettlementRecord` is not yet proven equivalent to the proposed commission settlement approval workflow.
4. Review the draft's append-only pricing trigger, deferred invoice/settlement reconciliation triggers, and one-settlement-per-commission constraint against all intended billing workflows.
5. Create a dedicated LOGIN role for Render and grant it membership in `billing_api_reader`; never use a Neon owner connection string in the application. The API refuses startup/health checks unless its connection is read-only and cannot INSERT into billing invoices.
6. Confirm retention, backup, and migration rollback strategy. Test the migration and triggers on a disposable database before applying to the isolated Staging branch.

## Tables
Pricing plans/versions, tenant subscriptions, usage records, invoices/lines, payments, commission ledger/settlements, settlement items, webhook events, idempotency records, and audit events.
