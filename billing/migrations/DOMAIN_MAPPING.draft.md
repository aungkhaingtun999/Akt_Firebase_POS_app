# Billing Domain Mapping — Draft (No Data Migration)

This document records the current Staging domain vocabulary and the proposed PostgreSQL mapping. It is design-only: it does not seed, transform, or migrate tenant or financial data.

## 1. Plan and tier mapping

| Staging tier | Legacy `SubscriptionPlan` | Proposed `pricing_plans.plan_code` |
|---|---|---|
| `free` | `trial` | `free` |
| `basic` | `starter` | `basic` |
| `pro` | `business` | `pro` |
| `enterprise` | `enterprise` | `enterprise` |

Use a stable explicit mapping adapter. Do not infer plan identity from display labels.

## 2. Tenant lifecycle versus subscription status

Staging `TenantLifecycleStatus` is broader than a subscription lifecycle:

| Staging tenant status | Proposed subscription status | Handling |
|---|---|---|
| `Registered`, `KYC_Pending`, `KYC_Verified` | no subscription row required | Keep onboarding/KYC state separate from billing subscription state. |
| `Trial` | `trialing` | Preserve trial end timestamp. |
| `Active` | `active` | Direct mapping. |
| `Past_Due` | `past_due` | Derive from unpaid invoice state only after reconciliation. |
| `Grace` | `past_due` plus explicit grace deadline | SQL draft now preserves grace start/end and lifecycle policy snapshots; transition authorization remains a write-side gate. |
| `Suspended` | `suspended` | Preserve reason and effective timestamp in lifecycle/audit data. |
| `Cancelled` | `cancelled` | Preserve cancellation effective date and period-end behavior. |
| `Churned` | `churned` plus terminal churn event/time | Do not collapse churn history into a simple status overwrite. |

The existing Firestore `TenantLicense.status` values are narrower (`trial`, `active`, `suspended`, `expired`). These must be handled by a separate license adapter, not confused with `TenantLifecycleStatus`.

## 3. Payment and invoice statuses

Staging `TenantPaymentStatus`: `Paid`, `Past Due`, `Grace`, `Delinquent`.

These are tenant-level derived states, not invoice states. Proposed derivation must consider all open invoices, payment allocations, due dates, grace deadline and successful refunds.

| Staging/Main invoice state | SQL draft candidate | Decision |
|---|---|---|
| `draft` | `draft` | Direct. |
| `open` | `issued` or `partially_paid` | Depends on successful payment allocations. |
| `paid` | `paid` | Require reconciled successful payments. |
| `past_due` | `overdue` | Direct after due-date policy. |
| `void` | `void` | Direct. |
| `uncollectible` | `uncollectible` | Explicit write-off reason, time and actor are required; do not map to `void`. |
| `refunded` | no exact current SQL status | Represent refund/credit-note events separately; do not silently map to `void`. |

The SQL draft has `issued`, `partially_paid`, `overdue`, `uncollectible`, and `void`. The existing app's `refunded` label is not an invoice state to map directly: provider refunds and credit notes are separate financial records.

## 4. Commission and settlement workflow

Staging exposes commission snapshots on `TenantLicense` and aggregate fields on `TenantBillingRecord`. These are read-model snapshots, not an authoritative commission ledger.

The verified Staging `saasBilling.ts` source distinguishes two sides of the Platform → Merchant flow:

- `calculateTransactionFee` calculates a platform fee from merchant gross transaction volume: commission plus any flat over-quota fee. The result is deducted from gross to calculate `netMerchantPayoutMmk`.
- `buildMerchantSettlementBatch` calculates merchant payout as gross sales minus refunds minus platform fees.
- `buildSaaSJournalEntry(COMMISSION_ACCRUAL)` debits Merchant Settlement Payable and credits Commission Revenue. This records the platform fee as revenue and reduces the amount payable to the merchant.
- `buildSaaSJournalEntry(MERCHANT_SETTLEMENT)` debits Merchant Settlement Payable and credits Cash/Bank when the merchant payout is made.
- `TenantLicense.commissionAccruedMmk`, `commissionPaidMmk`, and `commissionOutstandingMmk` are aggregate snapshots, not event-level accrual records.

Therefore, platform commission revenue / receivable and merchant net payout payable are different accounting directions and must not be conflated. The current SQL `commission_ledger` and `commission_settlements` names are not yet sufficient to prove that separation. Before implementing write paths, define:
- a unique immutable platform-fee accrual per source POS transaction, with gross, refund, rate/flat-fee snapshot, currency and amount;
- idempotent reversal links for POS refund/chargeback events, with partial refund allocation and no double reversal;
- merchant settlement batches that reserve net payout amounts (gross less refunds and platform fees), not platform commission revenue;
- distinct platform commission receivable/revenue and merchant settlement payable directions in the double-entry journal;
- daily/monthly cycle, cut-off, eligibility and currency/tenant reconciliation;
- maker-checker approval, approver separation, payout provider/reference evidence, and immutable audit history;
- a rule preventing commission accrual from being confused with SaaS subscription invoice/payment/refund events.

Do not infer a settlement payee or map existing Main-branch settlement records without a field-by-field review.
## 5. Dynamic pricing version mapping

Staging `PricingPlanVersion` includes multi-currency monthly/annual fees, region overrides, feature flags, commission basis points, flat MMK transaction fees, duration, price-change policy, impact review, approval metadata, schedule, rollback source and publisher metadata.

`billing-api/pricing-adapter.mjs` now validates and round-trips the complete `PricingPlanVersion` shape into `pricing_config` schema version 1, retaining all four currency fee maps, regional overrides, flags, commission/flat fees, policy, impact review, approval, schedule, rollback and publisher metadata. It cross-checks indexed SQL columns against the JSON source. The adapter has unit tests; CI confirmation is pending. All fields above must be versioned in `pricing_config` or explicit columns. The default Staging seed versions are already `published`; the SQL trigger only permits new rows in `draft`. A trusted one-time seed/import procedure is required before any seed data can be loaded. Do not weaken the normal draft → review → approve → schedule → publish lifecycle for routine writes.

## 6. Currency and amount units

The API adapter supports MMK exponent 0 and USD/THB/SGD exponent 2. SQL `*_minor` values must be converted at the API boundary using the currency exponent. Never use floating-point arithmetic for ledger reconciliation.

## 7. Migration blockers

- Grace/churn: SQL draft now stores explicit grace start/end, cancellation requested/effective timestamps, reason, terminal churn timestamp, and idempotent subscription lifecycle events with policy snapshots. Validate lifecycle transition authorization and event/row consistency before write-side use.
- Uncollectible: invoice status now includes `uncollectible` with required write-off reason, timestamp, and actor; it is not mapped to `void`.
- Implemented in the SQL draft: provider payments are invoice-independent; `payment_allocations` supports one payment across multiple invoices; `payment_refunds` and `payment_refund_allocations` preserve partial/full provider refunds against original payment allocations; `credit_notes` and `credit_note_lines` remain distinct invoice adjustments. Deferred checks enforce tenant/currency alignment, allocation ceilings, refund ceilings, invoice net-paid reconciliation, and immutable issued credit notes. These schema-draft features passed a disposable PostgreSQL 17 integration fixture using synthetic data; broader edge-case and application integration tests remain.
- Add a narrowly authorized trusted import path for already-published baseline seed versions; do not weaken routine draft/review/approve/publish lifecycle.
- Complete commission accrual/reversal/settlement state machine and its authorization model.
- Validate all mapping rules with fixtures from Staging-shaped records before any database write.

## 8. Source audit — verified Staging code facts

The following facts were checked against the Staging base commit used by PR #74 (`037c188ab04d8eb355ed556c7a9cf4249180a6f5`):

- `TenantLicense` stores `plan`, `status` (`trial | active | suspended | expired`), `monthlyFee`, `expiresAtMs`, optional `unpaidBalanceDueAtMs`, usage snapshots, and commission snapshots (`commissionAccruedMmk`, `commissionPaidMmk`, `commissionOutstandingMmk`).
- `TenantPayment` is a platform-to-tenant subscription-extension/payment record: `storeId`, `plan`, `monthsAdded`, `amount`, `paymentMethod`, optional `paymentRef`, and `newExpiresAtMs`. It is not a payment-allocation ledger and has no invoice ID or allocation rows.
- `TenantLifecycleStatus` and `TenantPaymentStatus` are currently projection/read-model types. `buildTenantBillingRecords` infers lifecycle from License status and days since `expiresAtMs`; payment status is then derived from that projection. Do not backfill these projected labels as verified invoice facts.
- `DUNNING_SCHEDULE` defines policy offsets at days 0, 3, 7, 14, 44, and 90. The actions include retry/reminder, Grace, suspension, marking an open invoice uncollectible, cancellation, and churn archive. SQL draft now stores grace start/end, cancellation and churn metadata, and lifecycle events; transition authorization and event/row consistency tests remain.
- POS `Sale` and `Refund` are merchant-to-customer operational records. A `Refund` references a POS `saleId`, invoice number, items, refund amount and restock flag. It must not be imported as a SaaS subscription refund or treated as a billing credit note.
- `PricingPlanVersion` carries monthly/annual fees in MMK/USD/THB/SGD, region overrides, feature flags, commission BPS, flat MMK transaction fee, duration, price-change policy, impact review, approval metadata, schedule, rollback source, and publisher metadata. `toLegacyPlanConfig` currently projects only a subset into the legacy plan config; it is not a lossless persistence adapter.
- `TenantLicense` commission values are aggregate snapshots. `buildMerchantSettlementBatch` operates on POS transaction settlement items (gross, refund, platform fee) and is not by itself proof of the SaaS commission payee/approval workflow.

## 9. Required target mapping before write-side implementation

| Domain | Required target behavior | Current SQL gap |
|---|---|---|
| Grace | Preserve `grace_started_at` and `grace_ends_at`; use the configured plan grace policy and the explicit dunning event, not an expiry-only guess. | Fields and lifecycle events exist; authorized transition enforcement remains. |
| Cancel / churn | Preserve cancellation effective time, reason, period-end behavior, and a distinct terminal churn event/time. | Fields and terminal churn state/event exist; consistency and authorization tests remain. |
| Uncollectible | Keep invoice as an invoice with a write-off/uncollectible state and audit reason/time; do not void it. | Status and required write-off metadata are implemented. |
| Refund / credit note | Record provider refund events against the original SaaS payment; allocate refunds to original invoice allocations; issue separate credit notes against the invoice; preserve partial vs full refund and idempotency. Never map POS sale refunds into SaaS billing. | Draft tables and deferred reconciliation passed a synthetic PostgreSQL integration fixture; complete edge-case and API integration tests. |
| Payment allocation | Permit one successful payment to be allocated across one or more invoices; reconcile invoice paid balance from successful allocations; reject over-allocation and currency mismatch. | Draft `payment_allocations` and deferred reconciliation passed synthetic multi-invoice, over-allocation and currency-mismatch tests; complete edge-case and API integration tests. |
| Pricing config | Use a versioned, validated, lossless adapter for all `PricingPlanVersion` fields; preserve four currency fee maps and region overrides. | Lossless adapter and unit tests are implemented; Firebase Staging Branch Validation has passed on the latest PR head; trusted baseline seed importer remains. |
| Commission | Define the platform's commission receivable/payable direction, accrual source, unique source event, reversal linkage for refund/chargeback, settlement eligibility, maker-checker policy, and payout evidence before write endpoints. | Ledger supports only positive `subscription | usage | payment` rows and simple statuses; no explicit reversal linkage or authorization policy. |

## 10. Safety boundaries and readiness

- The current API remains read-only. No write-side invoice, payment, refund, pricing publication, or commission endpoint is approved by this draft.
- Existing POS sale/refund, inventory, stock, and checkout flows remain outside this SaaS billing migration.
- No Firestore tenant/license/payment records have been copied or transformed. No live tenant fixture or customer financial record was used in the PostgreSQL integration test.
- The schema is not ready for Staging application until the gaps in Section 9 are implemented and tested, and the Render login-role membership/startup path is validated with a dedicated least-privilege connection.
