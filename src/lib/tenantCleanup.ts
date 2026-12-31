/**
 * A tenant root may be removed only after every child collection and invite
 * cleanup step completed successfully. An empty error list is the sole proof
 * that cleanup reached a safe terminal state.
 */
export function canDeleteTenantRootAfterCleanup(errors: readonly string[]): boolean {
  return errors.length === 0;
}
