# Billing database migration — review draft only

Target application environment: Staging only, after a separate explicit approval. Both disposable PostgreSQL 17 integration branches have been deleted after testing; no test branch remains active.

## Status
- Earlier schema revisions were executed successfully against disposable PostgreSQL 17 child branches for integration testing only; both branches have been cleaned up. The latest payment-allocation/refund/credit-note revision has not yet been executed against PostgreSQL.
- The migration has NOT been applied to the Staging billing database, Production, Firebase, or the existing POS database.
- No tenant, invoice, payment, POS sale, or customer financial records were copied or transformed.
- Do not apply this draft to Staging until the schema/domain gaps in `DOMAIN_MAPPING.draft.md` are closed and a separate Staging execution approval is obtained.

## Security model
- Browser clients must never connect to this database.
- A server-side API must verify Firebase identity, tenant membership, role, and server-verified Platform Owner 2FA before privileged operations.
- Tenant 2FA remains opt-in and separate from Platform Owner MFA; if enabled, require the matching server-verified tenant session.
- Do not create Firestore client-write paths for invoices, payments, pricing publication, or commission settlements.
- Provider webhooks must verify signatures before changing payment state; use provider event IDs and idempotency keys to prevent replay/double processing.
- Published pricing versions and financial audit records must be treated as immutable by application policy and database privileges.

## Validation completed
1. Currency adapter in `billing-api/money.mjs`: MMK exponent 0; USD, THB, SGD exponent 2. Exact decimal-string formatting and half-up conversion tests pass.
2. SQL draft parsed and executed transactionally on an isolated disposable PostgreSQL 17 branch. Schema creation and lifecycle triggers passed.
3. Valid pricing lifecycle, invoice reconciliation, and settlement approval/payment fixtures passed.
4. Expected invalid invoice reconciliation, published-pricing mutation, approved/paid settlement mutation/deletion, and missing payout-reference cases were rejected.
5. Read-only role catalog/privilege checks passed: NOLOGIN role, no unsafe role attributes, schema USAGE without CREATE, SELECT-only table grants, no sequence write grants, and zero role memberships.
6. The database connection used for integration testing could not `SET ROLE billing_api_reader`; this was expected because the test connection was not a member. Actual Render LOGIN-role membership and startup verification remain untested.
7. Earlier 14-relation draft executed transactionally on the second disposable PostgreSQL 17 branch. Synthetic grace/churn lifecycle and uncollectible invoice fixtures passed; missing write-off metadata, missing terminal churn metadata, and duplicate lifecycle event IDs were rejected. Read-only privilege audit still reports schema USAGE without CREATE and zero writable relations.

## Remaining gates before Staging
1. Grace/churn lifecycle history and uncollectible write-off columns/events are now present in the draft; add transition authorization and database-level consistency tests before write-side use.
2. SaaS payment allocation, refund allocation and credit-note schema are now present in the draft; execute a fresh disposable PostgreSQL integration test and validate all reconciliation/immutability cases before Staging.
3. Implement and test a lossless validated adapter for all `PricingPlanVersion` fields, plus a trusted import path for already-published baseline seed versions.
4. Define commission receivable/payable direction, accrual idempotency, refund/chargeback reversals, settlement eligibility, maker-checker authorization, and payout evidence.
5. Validate mappings with synthetic Staging-shaped fixtures only; do not use real tenant/customer financial records.
6. Create a dedicated Render LOGIN role, grant only the intended reader membership, and verify API startup against that exact connection.
7. Replace per-process in-memory rate limiting with a shared gateway/Redis-backed limiter before public deployment.
8. Confirm retention, backup, and rollback strategy.

## Included tables
Pricing plans/versions, tenant subscriptions and lifecycle events, usage records, invoices/lines and write-off metadata, payments and multi-invoice allocations, provider refunds and refund allocations, credit notes/lines, commission ledger/settlements, settlement items, webhook events, idempotency records, and audit events.
