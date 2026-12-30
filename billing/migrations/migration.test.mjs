import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const migration = await readFile(new URL("./001_billing_core.draft.sql", import.meta.url), "utf8");

test("draft migration has balanced PostgreSQL dollar-quoted bodies", () => {
  const delimiters = migration.match(/\$\$/g) || [];
  assert.ok(delimiters.length > 0);
  assert.equal(delimiters.length % 2, 0, "every $$ body opener must have a closer");
  assert.equal((migration.match(/CREATE OR REPLACE FUNCTION/g) || []).length, 7);
  assert.equal(migration.split("LANGUAGE plpgsql AS " + String.fromCharCode(36, 36)).length - 1, 6);
  assert.equal(migration.split("LANGUAGE plpgsql AS $fn$").length - 1, 1);
  assert.equal((migration.match(/\n\$\$;/g) || []).length, 7);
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

test("migration remains transactional and explicitly grants only read access to API role", () => {
  assert.match(migration, /^BEGIN;$/m);
  assert.match(migration.trimEnd(), /COMMIT;$/);
  assert.match(migration, /CREATE ROLE billing_api_reader NOLOGIN/);
  assert.match(migration, /GRANT SELECT ON ALL TABLES IN SCHEMA billing TO billing_api_reader/);
  assert.match(migration, /REVOKE ALL ON ALL TABLES IN SCHEMA billing FROM PUBLIC/);
});
