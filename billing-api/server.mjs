import { createServer } from "node:http";
import { cert, getApps, initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getFirestore } from "firebase-admin/firestore";
import pg from "pg";
import { ApiError, authorizePlatformOwner, authorizeTenant, requireTenantBillingOwner } from "./security.mjs";
import { createRateLimiter } from "./rate-limit.mjs";
import { assertReadOnlyDatabaseState } from "./db-guard.mjs";

const { Pool } = pg;
const PROJECT_ID = process.env.FIREBASE_PROJECT_ID;
const DATABASE_URL = process.env.BILLING_DATABASE_URL;
const PORT = Number(process.env.PORT || 10000);
const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN || "https://akt-firebase-pos-staging.web.app";
if (!PROJECT_ID || !DATABASE_URL) throw new Error("FIREBASE_PROJECT_ID and BILLING_DATABASE_URL are required.");

function firebaseCredential() {
  let value;
  try { value = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON || ""); }
  catch { throw new Error("FIREBASE_SERVICE_ACCOUNT_JSON must be valid JSON."); }
  if (value.project_id !== PROJECT_ID || !value.client_email || !value.private_key) {
    throw new Error("Firebase Admin credential does not match the configured project.");
  }
  return cert(value);
}
const apps = getApps();
if (apps.length && apps[0].options.projectId !== PROJECT_ID) throw new Error("Firebase Admin project mismatch.");
const app = apps[0] || initializeApp({ credential: firebaseCredential(), projectId: PROJECT_ID });
const auth = getAuth(app);
const db = getFirestore(app);
const billingRateLimiter = createRateLimiter({ windowMs: 60_000, maxRequests: 60 });

const pool = new Pool({
  connectionString: DATABASE_URL,
  max: 5,
  idleTimeoutMillis: 10000,
  connectionTimeoutMillis: 5000,
  ssl: { rejectUnauthorized: true },
  // Defense in depth; the Neon login role must also have SELECT-only grants.
  options: "-c default_transaction_read_only=on",
});

function send(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", "content-length": Buffer.byteLength(body) });
  res.end(body);
}
async function authenticate(req) {
  const header = req.headers.authorization || "";
  if (!header.startsWith("Bearer ")) throw new ApiError(401, "Firebase ID token required.");
  try { return await auth.verifyIdToken(header.slice(7), true); }
  catch { throw new ApiError(401, "Firebase ID token is invalid or revoked."); }
}
let databaseReadOnlyVerified = false;
async function verifyDatabaseReadOnly() {
  if (databaseReadOnlyVerified) return;
  const result = await pool.query(`
    SELECT current_user AS role_name,
           current_setting('default_transaction_read_only') AS read_only,
           COUNT(c.oid)::integer AS billing_relation_count,
           COALESCE(SUM(CASE WHEN
             has_table_privilege(current_user, c.oid, 'INSERT') OR
             has_table_privilege(current_user, c.oid, 'UPDATE') OR
             has_table_privilege(current_user, c.oid, 'DELETE') OR
             has_table_privilege(current_user, c.oid, 'TRUNCATE') OR
             has_table_privilege(current_user, c.oid, 'REFERENCES') OR
             has_table_privilege(current_user, c.oid, 'TRIGGER')
             THEN 1 ELSE 0 END), 0)::integer AS writable_relation_count,
           (SELECT COUNT(*)::integer FROM pg_class s
             JOIN pg_namespace sn ON sn.oid = s.relnamespace
             WHERE sn.nspname = 'billing' AND s.relkind = 'S') AS billing_sequence_count,
           COALESCE((SELECT bool_or(
             has_sequence_privilege(current_user, s.oid, 'USAGE') OR
             has_sequence_privilege(current_user, s.oid, 'UPDATE')
           ) FROM pg_class s JOIN pg_namespace sn ON sn.oid = s.relnamespace
             WHERE sn.nspname = 'billing' AND s.relkind = 'S'), false) AS has_sequence_write_privilege,
           CASE WHEN has_schema_privilege(current_user, 'billing', 'USAGE') THEN 1 ELSE 0 END AS billing_schema_usage,
           has_schema_privilege(current_user, 'billing', 'CREATE') AS can_create_in_schema,
           r.rolsuper AS is_superuser,
           r.rolcreaterole AS can_create_roles,
           r.rolcreatedb AS can_create_databases,
           r.rolreplication AS can_replicate,
           r.rolbypassrls AS bypasses_rls
      FROM pg_roles r
      LEFT JOIN pg_class c ON c.relnamespace = (SELECT oid FROM pg_namespace WHERE nspname = 'billing')
                         AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
     WHERE r.rolname = current_user
     GROUP BY r.rolsuper, r.rolcreaterole, r.rolcreatedb, r.rolreplication, r.rolbypassrls
  `);
  assertReadOnlyDatabaseState(result.rows[0]);
  databaseReadOnlyVerified = true;
}

async function handle(req, res) {
  const url = new URL(req.url || "/", "http://localhost");
  if (req.method === "GET" && url.pathname === "/healthz") {
    await verifyDatabaseReadOnly();
    await pool.query("SELECT 1");
    return send(res, 200, { ok: true, service: "billing-api", databaseAccess: "read-only" });
  }
  if (req.method !== "GET") throw new ApiError(405, "Method not allowed.");
  await verifyDatabaseReadOnly();
  const token = await authenticate(req);
  const rate = billingRateLimiter.consume(token.uid);
  if (!rate.allowed) {
    res.setHeader("retry-after", String(Math.max(1, Math.ceil(rate.retryAfterMs / 1000))));
    throw new ApiError(429, "Billing API rate limit exceeded. Retry shortly.");
  }

  if (url.pathname === "/v1/billing/tenant/summary") {
    const context = requireTenantBillingOwner(await authorizeTenant({ token, storeId: url.searchParams.get("storeId"), db }));
    const [subscription, invoices, usage] = await Promise.all([
      pool.query("SELECT subscription_id, plan_id, status, billing_cycle, currency, current_period_start, current_period_end, cancel_at_period_end FROM billing.tenant_subscriptions WHERE tenant_id = $1 ORDER BY created_at DESC LIMIT 1", [context.storeId]),
      pool.query("SELECT invoice_id, invoice_number, currency, total_minor, amount_paid_minor, status, due_at, issued_at FROM billing.invoices WHERE tenant_id = $1 ORDER BY created_at DESC LIMIT 20", [context.storeId]),
      pool.query(`SELECT COALESCE(SUM(transaction_count),0)::text AS transaction_count,
        COALESCE(SUM(sales_volume_minor),0)::text AS sales_volume_minor
        FROM billing.usage_records
        WHERE tenant_id = $1
          AND period_start >= date_trunc('month', now())
          AND period_start < date_trunc('month', now()) + interval '1 month'`, [context.storeId]),
    ]);
    return send(res, 200, { subscription: subscription.rows[0] || null, invoices: invoices.rows, usage: usage.rows[0], tenantId: context.storeId });
  }

  if (url.pathname === "/v1/billing/platform/overview") {
    await authorizePlatformOwner({ token, db });
    const [plans, subscriptions, receivables, commissions] = await Promise.all([
      pool.query("SELECT plan_id, plan_code, display_name, currency, active FROM billing.pricing_plans ORDER BY plan_code"),
      pool.query("SELECT status, COUNT(*)::text AS count FROM billing.tenant_subscriptions GROUP BY status ORDER BY status"),
      pool.query("SELECT status, COUNT(*)::text AS count, COALESCE(SUM(total_minor - amount_paid_minor),0)::text AS outstanding_minor FROM billing.invoices GROUP BY status ORDER BY status"),
      pool.query("SELECT status, COUNT(*)::text AS count, COALESCE(SUM(amount_minor),0)::text AS amount_minor FROM billing.commission_ledger GROUP BY status ORDER BY status"),
    ]);
    return send(res, 200, { plans: plans.rows, subscriptions: subscriptions.rows, receivables: receivables.rows, commissions: commissions.rows });
  }
  throw new ApiError(404, "Route not found.");
}

const server = createServer(async (req, res) => {
  const origin = req.headers.origin;
  if (origin && origin === ALLOWED_ORIGIN) {
    res.setHeader("access-control-allow-origin", ALLOWED_ORIGIN);
    res.setHeader("vary", "Origin");
    res.setHeader("access-control-allow-headers", "authorization, content-type");
    res.setHeader("access-control-allow-methods", "GET, OPTIONS");
  }
  if (req.method === "OPTIONS") {
    if (origin !== ALLOWED_ORIGIN) return send(res, 403, { error: "Origin not allowed." });
    res.writeHead(204); return res.end();
  }
  try { await handle(req, res); }
  catch (error) {
    const status = error instanceof ApiError ? error.status : 500;
    if (status === 500) console.error("Billing API error:", error?.message || "unknown");
    if (!res.writableEnded) send(res, status, { error: status === 500 ? "Billing service error." : error.message });
  }
});
server.listen(PORT, "0.0.0.0", () => console.log("Billing API listening."));
