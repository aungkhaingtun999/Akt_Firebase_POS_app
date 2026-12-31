# Billing database migration — review draft only

Target application environment: Staging only, after a separate explicit approval. Earlier disposable PostgreSQL 17 integration branches have been deleted. A new disposable branch for the latest payment/refund/credit-note revision is currently retained pending cleanup approval.

## Status
- Earlier schema revisions and the latest 19-relation/18-function revision were executed transactionally on isolated disposable PostgreSQL 17 branches only. The current test branch is retained pending cleanup approval.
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
5. Current read-only role catalog/privilege checks passed for the 19-relation draft: `billing_api_reader` is NOLOGIN, has no unsafe role attributes, has schema USAGE without CREATE, has SELECT-only table grants, zero writable relations, zero sequences, and `default_transaction_read_only=on` in its role settings.
6. The disposable branch's parent already contained a membership row from `akt_mm_staging_owner` to `billing_api_reader` with `admin_option=true`, `inherit_option=false`, and `set_option=false`; the migration does not create this membership. The current connection could not `SET ROLE billing_api_reader`. Do not use this inherited membership as the Render login design; review/remove it through a separately approved environment change if it exists in the intended target. Actual dedicated Render LOGIN-role membership and startup verification remain untested.
7. Earlier 14-relation draft passed grace/churn and uncollectible integration fixtures. The current 19-relation/18-function revision also executed successfully. A synthetic MMK payment of 300 was allocated across two invoices (100 and 200); a partial refund of 50 was allocated back to the first invoice; a matching issued credit note of 50 reconciled successfully. Final net paid balances were 50 and 200 respectively. Expected failures rejected payment over-allocation, cumulative successful refunds exceeding the captured payment, refund allocations exceeding the original allocation or refund amount, cross-currency allocation, mismatched refund provider, duplicate credit note for one refund, and mutation of an issued credit note.

## Remaining gates before Staging
1. Grace/churn lifecycle history and uncollectible write-off columns/events are now present in the draft; add transition authorization and database-level consistency tests before write-side use.
2. SaaS payment allocation, refund allocation and credit-note schema passed the current disposable PostgreSQL integration fixture; complete remaining edge-case tests and application/API integration before Staging.
3. Lossless `PricingPlanVersion` adapter and unit tests are implemented in `billing-api/pricing-adapter.mjs`; Staging Branch Validation passed on commit `1644d964`, including the Billing API test step. A subsequent provider-identity migration test was added and awaits CI on the newest head. Add a narrowly scoped trusted import path for already-published baseline seed versions without weakening the normal lifecycle.
4. Separate platform commission revenue/receivable from merchant net settlement payable. Verified Staging code deducts commission/flat fees and refunds from gross to calculate merchant net payout; the SQL settlement table semantics still need an explicit accounting design, reversal linkage, idempotency, maker-checker authorization, and payout evidence.
5. Validate mappings with synthetic Staging-shaped fixtures only; do not use real tenant/customer financial records.
6. Create a dedicated Render LOGIN role, grant only the intended reader membership, and verify API startup against that exact connection.
7. Replace per-process in-memory rate limiting with a shared gateway/Redis-backed limiter before public deployment.
8. Confirm retention, backup, and rollback strategy.

## Pricing adapter
- `billing-api/pricing-adapter.mjs` preserves the full `PricingPlanVersion` source object in versioned JSONB and cross-checks indexed columns and four-currency minor-unit snapshots.
- `billing-api/pricing-adapter.test.mjs` covers round-trip preservation, missing currencies, precision, unknown fields, duplicate regions, missing approvals, indexed-column drift, and draft state handling. The full Staging Branch Validation test step passed on commit `1644d964`; the latest small migration-test addition is awaiting its own CI run.

## Current draft size
- 19 billing relations and 18 PL/pgSQL functions.
- Verified Staging Branch Validation and Firestore Rules Emulator Tests both passed on commit `1644d964`; latest commit has a new focused refund-provider regression assertion and must be rechecked.
- Current disposable integration branch: `billing-refund-allocation-itest-disposable-20261231` (`br-lingering-lab-bi7d8rk4`). It contains synthetic test fixtures only and is not Staging.

## Included tables
Pricing plans/versions, tenant subscriptions and lifecycle events, usage records, invoices/lines and write-off metadata, payments and multi-invoice allocations, provider refunds and refund allocations, credit notes/lines, commission ledger/settlements, settlement items, webhook events, idempotency records, and audit events.
