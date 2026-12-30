import test from "node:test";
import assert from "node:assert/strict";
import { assertReadOnlyDatabaseState } from "./db-guard.mjs";

test("read-only guard accepts a read-only role with no write privileges", () => {
  assert.equal(assertReadOnlyDatabaseState({
    read_only: "on", billing_table_count: 14, writable_table_count: 0, can_create_in_schema: false
  }), true);
});

test("read-only guard rejects a role with any table write privilege", () => {
  for (const writable_table_count of [1, 14]) {
    assert.throws(() => assertReadOnlyDatabaseState({
      read_only: "on", billing_table_count: 14, writable_table_count, can_create_in_schema: false
    }), /not restricted to read-only access/);
  }
});

test("read-only guard fails closed for missing tables, read-write sessions or schema CREATE", () => {
  const cases = [
    { read_only: "off", billing_table_count: 14, writable_table_count: 0, can_create_in_schema: false },
    { read_only: "on", billing_table_count: 0, writable_table_count: 0, can_create_in_schema: false },
    { read_only: "on", billing_table_count: 14, writable_table_count: 0, can_create_in_schema: true },
    null
  ];
  for (const state of cases) {
    assert.throws(() => assertReadOnlyDatabaseState(state), /not restricted to read-only access/);
  }
});
