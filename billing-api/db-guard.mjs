export function assertReadOnlyDatabaseState(state) {
  if (!state || state.read_only !== "on" || Number(state.billing_table_count) < 1 || Number(state.writable_table_count) !== 0 || state.can_create_in_schema === true) {
    throw new Error("Billing API database role is not restricted to read-only access.");
  }
  return true;
}
