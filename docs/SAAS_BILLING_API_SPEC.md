# POS SaaS Advanced Billing & Tenant Lifecycle — REST API Contract

All endpoints require a verified bearer JWT (`Authorization: Bearer <token>`). Platform-wide listing, stats, export, and admin lifecycle overrides require `role = platform_admin`. Tenant-scoped reads restrict rows to `req.auth.tenant_id` via PostgreSQL `FORCE ROW LEVEL SECURITY`.

---

## 1. `GET /api/v1/tenants`
Multi-filter, grouped, sorted, cursor-paginated tenant classification endpoint.

**Query Parameters**
| Param | Values | Default |
|---|---|---|
| `search` | substring match on `tenant_id`, `business_name`, `owner`, `region` | `""` |
| `tier` | `free \| basic \| pro \| enterprise \| all` | `all` |
| `business_type` | `retail \| wholesale \| fnb \| pharmacy \| mini_mart \| fashion \| electronics \| services \| all` | `all` |
| `status` | `Registered \| KYC_Pending \| KYC_Verified \| Trial \| Active \| Past_Due \| Grace \| Suspended \| Cancelled \| Churned \| all` | `all` |
| `payment_status` | `Paid \| Past Due \| Grace \| Delinquent \| all` | `all` |
| `region` | e.g. `MM-YGN`, `TH-BKK`, `SG`, `US`, `all` | `all` |
| `currency` | `MMK \| THB \| SGD \| USD \| all` | `all` |
| `onboarding_stage` | `Registered \| KYC \| Live \| all` | `all` |
| `group_by` | `none \| tier \| business_type \| status \| payment_status \| region \| currency \| onboarding_stage` | `none` |
| `sort_by` | `MRR \| last_active \| date \| LTV \| tx_count_30d` | `MRR` |
| `sort_dir` | `asc \| desc` | `desc` |
| `limit` | `1..200` | `20` |
| `cursor` | opaque Base64 keyset cursor from previous `nextCursor` | `null` |

**Response `200 OK`**
```json
{
  "items": [
    {
      "tenant_id": "store_abc123",
      "business_name": "Golden Coffee Roasters",
      "owner": "owner@example.com",
      "tier": "pro",
      "business_type": "fnb",
      "status": "Active",
      "payment_status": "Paid",
      "currency": "MMK",
      "region": "MM-YGN",
      "onboarded_at": "2026-06-14",
      "last_active_at": "2026-12-28",
      "MRR": 65000,
      "tx_count_30d": 1480,
      "LTV": 390000
    }
  ],
  "totalMatched": 42,
  "nextCursor": "MjB8NjUwMDB8c3RvcmVfYWJjMTIz",
  "hasMore": true,
  "groups": [
    { "key": "pro", "count": 14, "totalMrr": 910000, "totalLtv": 5460000 }
  ]
}
```

---

## 2. `GET /api/v1/tenants/:id`
Returns full tenant profile, current subscription, recent invoices, latest settlement batch, and immutable `tenant_status_history`.

---

## 3. `GET /api/v1/tenants/export`
Accepts the same filter/sort parameters as `GET /tenants` and streams a formula-injection-safe CSV (`Content-Type: text/csv; charset=utf-8`, `Content-Disposition: attachment; filename="tenants-export.csv"`) with all 14 columns:
`tenant_id,business_name,owner,tier,business_type,status,payment_status,currency,region,onboarded_at,last_active_at,MRR,tx_count_30d,LTV`.

---

## 4. `PATCH /api/v1/tenants/:id/status`
Executes a validated state-machine transition inside a `SELECT ... FOR UPDATE` transaction, writes an immutable row into `tenant_status_history`, and dispatches side effects (sync gate, dunning timer, webhook/email).

**Headers**: `Idempotency-Key: <key>` (required)
**Request Body**
```json
{
  "targetStatus": "Suspended",
  "reason": "Grace period expired after 14 days past due",
  "actorType": "platform_admin"
}
```
**Responses**:
- `200 OK` — returns `{ tenant, historyRecord, sideEffectsTriggered }`
- `409 Conflict` — invalid state transition or actor not permitted for that edge

---

## 5. `GET /api/v1/tenants/stats`
Aggregated dashboard metrics:
- `tenantsByStatus[]` (`status`, `count`, `mrr`)
- `mrrByTier[]` (`tier`, `label`, `count`, `mrr`)
- `churnTrend[]` (last 6 months: `month`, `active`, `churned`, `churnPct`)
- `pastDueAlerts[]` (all `Past_Due`, `Grace`, `Suspended` tenants ordered by `daysPastDue DESC`)
- `top10Tenants[]` (highest MRR, then LTV)

---

## 6. Billing & Webhook Endpoints (Flow A: Platform → Merchant)
- `POST /api/v1/billing/subscriptions/change-plan` — computes proration (`calculatePlanProration`), charges net delta immediately on upgrade, or schedules downgrade at period end.
- `GET /api/v1/billing/invoices/:id/pdf` — renders/streams signed tax invoice PDF (`application/pdf`).
- `POST /api/v1/billing/settlements/run` — creates idempotent daily or monthly `settlement_batches` row (`UNIQUE (tenant_id, cycle, period_key)`).
- `POST /api/v1/billing/webhooks/:gateway` (`stripe | kbzpay | wavepay`) — verifies HMAC-SHA256 signature + 5-min timestamp skew window, inserts `event_id` into `webhook_events` (`ON CONFLICT DO NOTHING`) for strict idempotency, then updates invoice & triggers lifecycle transition.
- `POST /api/v1/billing/invoices/:id/refund` — atomic partial/full refund guarded by `refunded_minor <= total_minor` CHECK constraint and `Idempotency-Key`.
