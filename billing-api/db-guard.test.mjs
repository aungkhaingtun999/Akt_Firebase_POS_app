import test from "node:test";
import assert from "node:assert/strict";
import { assertReadOnlyDatabaseState } from "./db-guard.mjs";

// The current draft migration creates exactly 14 billing relations.
const safeState = () => ({
  read_only: "on",
  billing_relation_count: 14,
  writable_relation_count: 0,
  billing_sequence_count: 0,
  billing_schema_usage: 1,
  can_create_in_schema: false,
  has_sequence_write_privilege: false,
  is_superuser: false,
  can_create_roles: false,
  can_create_databases: false,
  can_replicate: false,
  bypasses_rls: false,
});

test("accepts only a read-only, least-privilege role", () => {
  assert.equal(assertReadOnlyDatabaseState(safeState()), true);
});

test("accepts a schema with the current 14 relations and no sequences", () => {
  assert.equal(assertReadOnlyDatabaseState(safeState()), true);
});

test("rejects write privileges across billing relations, including REFERENCES and TRIGGER", () => {
  for (const writable_relation_count of [1, 14]) {
    assert.throws(() => assertReadOnlyDatabaseState({
      ...safeState(), writable_relation_count
    }), /least-privilege read-only access/);
  }
});

test("rejects writable sequences, schema CREATE, missing schema USAGE, and unsafe role attributes", () => {
  const unsafeStates = [
    { has_sequence_write_privilege: true },
    { can_create_in_schema: true },
    { billing_schema_usage: 0 },
    { is_superuser: true },
    { can_create_roles: true },
    { can_create_databases: true },
    { can_replicate: true },
    { bypasses_rls: true },
    { read_only: "off" },
    { billing_relation_count: 0 },
  ];
  for (const patch of unsafeStates) {
    assert.throws(() => assertReadOnlyDatabaseState({
      ...safeState(), ...patch
    }), /least-privilege read-only access/);
  }
});

test("fails closed for missing, null, or malformed privilege evidence", () => {
  assert.throws(() => assertReadOnlyDatabaseState(null), /least-privilege read-only access/);
  assert.throws(() => assertReadOnlyDatabaseState({
    ...safeState(), bypasses_rls: undefined
  }), /least-privilege read-only access/);
  assert.throws(() => assertReadOnlyDatabaseState({
    ...safeState(), writable_relation_count: "unknown"
  }), /least-privilege read-only access/);
});
