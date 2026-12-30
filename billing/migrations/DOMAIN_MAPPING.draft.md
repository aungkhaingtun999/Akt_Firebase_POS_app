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
| `Grace` | `past_due` plus explicit grace deadline | SQL draft needs a grace deadline field before implementing this mapping. |
| `Suspended` | `suspended` | Preserve reason and effective timestamp in lifecycle/audit data. |
| `Cancelled` | `cancelled` | Preserve cancellation effective date and period-end behavior. |
| `Churned` | `cancelled` plus terminal churn event | Do not collapse churn history into a simple status overwrite. |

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
| `uncollectible` | no exact current SQL status | Add explicit status or a documented write-off state before migration. |
| `refunded` | no exact current SQL status | Represent refund/credit-note events separately; do not silently map to `void`. |

The SQL draft currently has `issued`, `partially_paid`, and `overdue`, while the existing app has `open`, `past_due`, `uncollectible`, and `refunded`. The SQL check constraint must not be treated as final until this mapping is approved.

## 4. Commission and settlement workflow

Staging currently exposes commission snapshots on `TenantLicense` and aggregate fields on `TenantBillingRecord`. These are read-model snapshots, not an authoritative commission ledger.

The SQL draft's `commission_ledger` and `commission_settlements` are a proposed future authoritative ledger and maker-checker settlement workflow. Before writing data, define:
- exact accrual source and idempotency key for subscription, usage and payment commission;
- reversal/refund/chargeback behavior;
- whether settlement approval is platform Owner-only or requires a second checker;
- daily/monthly settlement cycle and cut-off;
- commission item currency, tenant and amount reconciliation;
- when commission ledger rows transition from accrued to settled;
- payout provider/reference evidence and immutable audit event.

Do not import or equate any similarly named Main-branch settlement record without a field-by-field review.

## 5. Dynamic pricing version mapping

Staging `PricingPlanVersion` includes multi-currency monthly/annual fees, region overrides, feature flags, commission basis points, flat MMK transaction fees, duration, price-change policy, impact review, approval metadata, schedule, rollback source and publisher metadata.

The SQL `pricing_versions` table currently has a JSON `pricing_config` field, but no adapter is implemented. All fields above must be versioned in `pricing_config` or explicit columns. The default Staging seed versions are already `published`; the SQL trigger only permits new rows in `draft`. A trusted one-time seed/import procedure is required before any seed data can be loaded. Do not weaken the normal draft → review → approve → schedule → publish lifecycle for routine writes.

## 6. Currency and amount units

The API adapter supports MMK exponent 0 and USD/THB/SGD exponent 2. SQL `*_minor` values must be converted at the API boundary using the currency exponent. Never use floating-point arithmetic for ledger reconciliation.

## 7. Migration blockers

- Add explicit grace-period, churn, uncollectible, refund/credit-note and payment-allocation semantics.
- Complete the pricing JSON adapter and trusted seed-import path.
- Complete commission accrual/reversal/settlement state machine and its authorization model.
- Validate all mapping rules with fixtures from Staging-shaped records before any database write.
