import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const migration = await readFile(new URL("./001_billing_core.draft.sql", import.meta.url), "utf8");

test("draft migration has balanced PostgreSQL dollar-quoted bodies", () => {
  const delimiters = migration.match(/\$\$/g) || [];
  assert.ok(delimiters.length > 0);
  assert.equal(delimiters.length % 2, 0, "every $$ body opener must have a closer");
  assert.equal((migration.match(/CREATE OR REPLACE FUNCTION/g) || []).length, 18);
  assert.equal(migration.split("LANGUAGE plpgsql AS " + String.fromCharCode(36, 36)).length - 1, 17);
  assert.equal(migration.split("LANGUAGE plpgsql AS $fn$").length - 1, 1);
  assert.equal((migration.match(/\n\$\$;/g) || []).length, 18);
  assert.equal((migration.match(/\n\$fn\$;/g) || []).length, 1);
  assert.match(migration, /DO \$\$[\s\S]*?\n\$\$;/);
});

test("invoice and settlement reconciliation triggers are deferred", () => {
  assert.match(migration, /CREATE CONSTRAINT TRIGGER invoices_reconcile_at_commit[\s\S]*?DEFERRABLE INITIALLY DEFERRED/);
  assert.match(migration, /CREATE CONSTRAINT TRIGGER invoice_lines_reconcile_at_commit[\s\S]*?DEFERRABLE INITIALLY DEFERRED/);
  assert.match(migration, /CREATE CONSTRAINT TRIGGER settlements_reconcile_at_commit[\s\S]*?DEFERRABLE INITIALLY DEFERRED/);
  assert.match(migration, /CREATE CONSTRAINT TRIGGER settlement_items_reconcile_at_commit[\s\S]*?DEFERRABLE INITIALLY DEFERRED/);
});

test("approved and paid settlement items are protected on insert, update and delete", () => {
  assert.match(migration, /BEFORE INSERT OR UPDATE OR DELETE ON billing\.settlement_items/);
  assert.match(migration, /Cannot add or move items into an approved or paid settlement/);
  assert.match(migration, /Approved or paid settlement items are immutable/);
  assert.match(migration, /BEFORE UPDATE OR DELETE ON billing\.commission_settlements/);
  assert.match(migration, /Approved or paid settlement records cannot be deleted/);
  assert.match(migration, /Approved or paid settlement records are immutable except approved -> paid with payout evidence/);
  assert.match(migration, /guard_settlement_parent_mutation\(\)[\s\S]*?LANGUAGE plpgsql AS \$fn\$/);
  assert.ok(migration.includes("NEW.status = 'paid'") && migration.includes("NEW.paid_at IS NOT NULL"));
  assert.ok(migration.includes("NULLIF(btrim(NEW.external_reference), '') IS NOT NULL"),
    "approved -> paid must include a non-empty payout reference");
});

test("subscription schema preserves grace, cancellation and terminal churn history", () => {
  assert.match(migration, /grace_started_at timestamptz/);
  assert.match(migration, /grace_ends_at timestamptz/);
  assert.match(migration, /cancellation_effective_at timestamptz/);
  assert.match(migration, /cancellation_reason text/);
  assert.match(migration, /churned_at timestamptz/);
  assert.match(migration, /CREATE TABLE IF NOT EXISTS billing\.subscription_lifecycle_events/);
  assert.match(migration, /UNIQUE\(subscription_id, source_event_id\)/);
  assert.match(migration, /'grace_started'.*'grace_ended'/s);
  assert.match(migration, /'cancellation_scheduled'.*'cancelled'.*'churned'/s);
});

test("uncollectible invoices require an auditable write-off reason, time and actor", () => {
  assert.match(migration, /'uncollectible'/);
  assert.match(migration, /write_off_reason text/);
  assert.match(migration, /written_off_at timestamptz/);
  assert.match(migration, /written_off_by text/);
  assert.match(migration, /status = 'uncollectible'[\s\S]*?written_off_at IS NOT NULL/);
  assert.match(migration, /status <> 'uncollectible'[\s\S]*?written_off_at IS NULL/);
});

test("payments support multi-invoice allocations without binding to one invoice", () => {
  assert.match(migration, /CREATE TABLE IF NOT EXISTS billing\.payment_allocations/);
  assert.match(migration, /UNIQUE\(payment_id, invoice_id\)/);
  const paymentTableStart = migration.indexOf("CREATE TABLE IF NOT EXISTS billing.payments (");
  const paymentTableEnd = migration.indexOf("\n);", paymentTableStart);
  const paymentTable = paymentTableStart >= 0 && paymentTableEnd >= 0
    ? migration.slice(paymentTableStart, paymentTableEnd + 3)
    : "";
  assert.ok(paymentTable, "payments table must exist");
  assert.doesNotMatch(paymentTable, /invoice_id uuid NOT NULL/);
  assert.match(migration, /Payment allocations exceed captured payment amount/);
  assert.match(migration, /Payment allocation tenant or currency mismatch/);
  assert.match(migration, /Only succeeded payments may be allocated/);
});

test("SaaS refunds are idempotent and allocated back to original payment allocations", () => {
  assert.match(migration, /CREATE TABLE IF NOT EXISTS billing\.payment_refunds/);
  assert.match(migration, /CREATE TABLE IF NOT EXISTS billing\.payment_refund_allocations/);
  assert.match(migration, /idempotency_key text NOT NULL UNIQUE/);
  assert.match(migration, /UNIQUE\(provider, provider_refund_id\)/);
  assert.match(migration, /Refund allocations exceed an individual refund amount/);
  assert.match(migration, /Refunds against an invoice allocation exceed its captured amount/);
  assert.match(migration, /Succeeded payment refunds are immutable/);
});

test("refunds must match the original payment provider as well as tenant and currency", () => {
  assert.match(migration, /SELECT tenant_id, provider, amount_minor, currency, status INTO pay/);
  assert.match(migration, /pr\.provider <> pay\.provider/);
  assert.match(migration, /Refund tenant, provider or currency mismatch/);
});

test("refund-linked allocations and succeeded refund records are immutable", () => {
  assert.match(migration, /Payment allocations referenced by refunds are immutable/);
  assert.match(migration, /Allocations for succeeded refunds are immutable/);
  assert.match(migration, /CREATE TRIGGER payment_allocations_immutable_after_refund/);
  assert.match(migration, /CREATE TRIGGER payment_refund_allocations_immutable_after_success/);
  assert.match(migration, /i\.status NOT IN \('issued','partially_paid','paid','overdue'\)/);
});

test("credit notes reconcile to original SaaS invoices and become immutable after issue", () => {
  assert.match(migration, /CREATE TABLE IF NOT EXISTS billing\.credit_notes/);
  assert.match(migration, /CREATE TABLE IF NOT EXISTS billing\.credit_note_lines/);
  assert.match(migration, /UNIQUE INDEX IF NOT EXISTS credit_notes_source_refund_once_idx/);
  assert.match(migration, /Credit note source refund is not a matching successful refund/);
  assert.match(migration, /Issued credit notes are immutable/);
  assert.match(migration, /Credit note % does not reconcile to its lines/);
  assert.match(migration, /Invoice % does not reconcile to lines, payment allocations and credit notes/);
});

test("migration remains transactional and explicitly grants only read access to API role", () => {
  assert.match(migration, /^BEGIN;$/m);
  assert.match(migration.trimEnd(), /COMMIT;$/);
  assert.match(migration, /CREATE ROLE billing_api_reader NOLOGIN/);
  assert.match(migration, /GRANT SELECT ON ALL TABLES IN SCHEMA billing TO billing_api_reader/);
  assert.match(migration, /REVOKE ALL ON ALL TABLES IN SCHEMA billing FROM PUBLIC/);
});
