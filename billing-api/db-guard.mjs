export function assertReadOnlyDatabaseState(state) {
  const requiredBooleans = [
    "can_create_in_schema",
    "is_superuser",
    "can_create_roles",
    "can_create_databases",
    "can_replicate",
    "bypasses_rls",
    "has_sequence_write_privilege",
  ];
  const malformed = !state ||
    requiredBooleans.some((key) => typeof state[key] !== "boolean") ||
    !Number.isSafeInteger(Number(state.billing_relation_count)) ||
    !Number.isSafeInteger(Number(state.writable_relation_count)) ||
    !Number.isSafeInteger(Number(state.billing_sequence_count)) ||
    !Number.isSafeInteger(Number(state.billing_schema_usage));
  if (
    malformed ||
    state.read_only !== "on" ||
    Number(state.billing_relation_count) < 1 ||
    Number(state.writable_relation_count) !== 0 ||
    Number(state.billing_sequence_count) < 0 ||
    Number(state.billing_schema_usage) !== 1 ||
    state.can_create_in_schema ||
    state.has_sequence_write_privilege ||
    state.is_superuser ||
    state.can_create_roles ||
    state.can_create_databases ||
    state.can_replicate ||
    state.bypasses_rls
  ) {
    throw new Error("Billing API database role is not restricted to least-privilege read-only access.");
  }
  return true;
}
