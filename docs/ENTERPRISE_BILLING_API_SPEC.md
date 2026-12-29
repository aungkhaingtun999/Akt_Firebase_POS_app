# Enterprise POS SaaS Billing & Dynamic Pricing API Specification (v2)

All endpoints run over HTTPS behind verified server-side JWT authentication (`app.tenant_id` and `app.role` session variables bound per request). Client-supplied payment statuses, subscription tiers, or prices are **never trusted**; totals are computed server-side from versioned pricing snapshots and double-entry ledger entries.

## 1. Two Independent Financial Flows
- **Flow A — Platform → Merchant:** Subscriptions, proration, transaction commissions, merchant settlements, credit notes, and SaaS ledger (`saas_ledger_entries` / `saas_ledger_lines`).
- **Flow B — Merchant → Customer:** POS sales, taxes, multi-tender payments, and FIFO refunds (strictly isolated inside merchant store ledger; never deleted on subscription suspension).

---

## 2. Dynamic Pricing & Version Control (Platform Admin Only)

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/api/v2/billing/pricing/versions?tier=&status=` | List immutable pricing plan versions (latest first) |
| `POST` | `/api/v2/billing/pricing/versions` | Create a new **draft** pricing version (multi-currency, regional overrides, feature flags, policy) |
| `POST` | `/api/v2/billing/pricing/versions/:versionId/preview-impact` | Return affected tenants, grandfathered count, current vs. projected MRR delta, and notification queue |
| `POST` | `/api/v2/billing/pricing/versions/:versionId/schedule` | Schedule future publish date (requires `approvalRef` and future timestamp) |
| `POST` | `/api/v2/billing/pricing/versions/:versionId/publish` | Publish draft/scheduled version; atomically marks prior active version `archived` (never deleted) |
| `POST` | `/api/v2/billing/pricing/versions/:versionId/rollback` | Clone historical version into a **brand-new** version number (`rollbackFromVersionId`) |
| `GET` / `POST` | `/api/v2/billing/coupons` | Manage percentage/fixed promotional coupons with tier eligibility & redemption caps |
| `GET` / `POST` | `/api/v2/billing/negotiated-prices` | Save custom Enterprise negotiated contract pricing per `tenant_id` |
| `GET` | `/api/v2/billing/pricing/audit` | Read append-only pricing audit trail |

## 3. Price Change Notices & Tenant Acceptance

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/api/v2/billing/price-notices?tenant_id=&status=` | List queued/sent/accepted/grandfathered price change notices |
| `POST` | `/api/v2/billing/price-notices/:noticeId/respond` | Tenant owner accepts or declines pending price change notice (server validates JWT `tenant_id`) |

## 4. Tenant Billing Portal (Scoped to Verified `app.tenant_id`)

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/api/v2/portal/subscription` | Current frozen `SubscriptionPriceSnapshot`, trial/grace state, limits & entitlements |
| `POST` | `/api/v2/portal/subscription/preview-change` | Compute proration credit / due now for upgrade or downgrade |
| `POST` | `/api/v2/portal/subscription/change` | Server creates invoice/proration credit; upgrades apply **after** verified webhook payment |
| `GET` | `/api/v2/portal/invoices` | Paginated invoice history & linked credit notes |
| `GET` | `/api/v2/portal/invoices/:invoiceNo/pdf` | Stream printable PDF invoice / payment receipt |
| `GET` | `/api/v2/portal/payments` | Verified gateway payment records & idempotency references |
| `GET` | `/api/v2/portal/fees` | Daily usage, progressive volume band breakdown & monthly settlement preview |
| `GET` | `/api/v2/portal/usage` | Live product/user/transaction counts vs. plan entitlements |
| `PATCH` | `/api/v2/portal/settings` | Toggle `auto_renew`, preferred cycle, and regional billing metadata (no raw card/API secret storage) |

## 5. Invoices, Credit Notes, Commissions & Settlements

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/api/v2/billing/invoices/:invoiceNo/credit-notes` | Issue immutable credit note + balanced `CREDIT_NOTE` ledger entry without mutating original invoice |
| `POST` | `/api/v2/billing/commissions/accrue` | Record `COMMISSION_ACCRUAL` entry (`Idempotency-Key` required) |
| `POST` | `/api/v2/billing/settlements/run` | Execute daily/monthly merchant payout batch (`MERCHANT_SETTLEMENT`) |
| `GET` | `/api/v2/billing/ledger?tenant_id=&event_type=&cursor=` | Read-only balanced double-entry journal viewer (`SUM(debit) = SUM(credit)`) |

## 6. Independent Payment Gateway Webhooks (Zero Trust)

| Provider | Webhook Endpoint | Signature Header | Idempotency Header | Verification |
|---|---|---|---|---|
| **Stripe** | `POST /api/v2/webhooks/stripe` | `Stripe-Signature` | `Idempotency-Key` | HMAC-SHA256 + PaymentIntent API re-query |
| **KBZPay** | `POST /api/v2/webhooks/kbzpay` | `X-KBZ-Signature` | `X-Merchant-Order-Id` | RSA-signed callback + Order Query API |
| **WavePay** | `POST /api/v2/webhooks/wavepay` | `X-Wave-HMAC-SHA256` | `X-Idempotency-Key` | HMAC-SHA256 + Status API re-query |

**Retry & Replay Guarantee:** Duplicate webhook deliveries with an existing `(provider, event_id)` or `idempotency_key` return `200 OK` with no duplicate ledger posting.

## 7. Security & Immutability Checklist
1. **No raw secrets/card numbers** accepted or returned by API or browser UI.
2. **Historical pricing & ledger rows** are protected by PostgreSQL triggers (`trg_protect_published_pricing_version`, `trg_sle_immutable`, `trg_sll_immutable`, `trg_credit_notes_immutable`).
3. **Zero data loss on suspension:** Suspending a tenant disables cloud sync / new writes while preserving all Flow B POS sales, FIFO inventory, refund, and accounting records read-only.
4. **Deferred balance enforcement:** `trg_assert_saas_ledger_balanced` rejects any transaction whose debits and credits do not match to the cent.
