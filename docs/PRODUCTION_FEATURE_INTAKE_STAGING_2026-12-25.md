# Production Feature Intake — Staging Integration

Date: 2026-12-25

## Safety boundary

- Production branch `main` is read-only for this work.
- Do not commit to, merge into, deploy from, or change Firebase resources for Production.
- All integration work belongs on `integration/production-features-to-staging-20261225`.
- Staging Hosting deployment is not authorized by this intake note; deploy only after code review and explicit validation.
- Do not deploy Firestore Rules, Functions, Storage, or other Firebase resources as part of this feature intake.
- Preserve the existing Complete Sale emulator-isolation work. No changes to the existing PR #26 branch.

## Repository refs observed

- Production source: `main`
- Existing Complete Sale isolation branch: `fix/complete-sale-emulator-project-isolation-20261225`
- Existing PR #26 head observed: `6e147c7b1796bb6b040ce2aa57df7a760a15cef0`
- New integration branch starts from that exact PR #26 head.
- The Production `main` branch and the Staging integration branch have diverged from common history. Do not merge the full `main` branch or bulk-copy its files.

## Production-only candidate areas observed in the comparison

| Area | Production-side paths | Initial treatment |
|---|---|---|
| Offline stock cache and reservations | `src/lib/offlineStockCache.ts` | Candidate; audit reservation lifecycle and checkout integration before porting |
| Sync conflict classification and local/cloud store | `src/lib/syncConflicts.ts` | Candidate; inspect persistence, replay, and authorization behavior |
| Conflict review UI | `src/components/SyncConflictsPanel.tsx` | Candidate; requires service, type, and role-permission dependencies |
| ERP service changes | `src/services/erpService.ts` | High-risk; do not wholesale replace; isolate feature-specific functions and compare checkout behavior |
| POS and Sales UI | `src/views/PosView.tsx`, `src/views/SalesView.tsx` | Candidate; port only required UI integration after service contracts are reconciled |
| Application wiring | `src/App.tsx` | Candidate; carefully integrate subscriptions and overlays without overwriting Staging changes |
| Offline queue / resilience / allocation | `src/lib/offlineQueue.ts`, `src/lib/resilience.ts`, `src/lib/stock-allocation.ts` | Shared critical dependencies; compare and test before any edits |
| ERP types | `src/types/erp.ts` | Shared contract; add only compatible missing types |
| Firestore Rules | `firestore.rules` | Security-critical; emulator review only; never deploy as part of this intake |
| Tests | `tests/checkout-and-rules.test.ts`, `tests/concurrency-guard.test.ts`, `tests/multi-tenant-isolation.test.ts`, `tests/offline-stock-and-conflicts.test.ts` | Candidate regression coverage; inspect test assumptions and execute in isolated emulators |

## Required porting order

1. Compare Production and Staging type/service contracts and identify exact missing symbols.
2. Port pure local modules and types first, with no UI or Firestore Rules changes.
3. Run typecheck, lint, build, and focused unit tests.
4. Integrate offline stock reservation and conflict handling into the existing checkout/replay path.
5. Add conflict UI and app subscriptions only after service contracts pass.
6. Review Firestore Rules changes separately with emulator tests and explicit authorization assertions.
7. Run Complete Sale, idempotency, rollback, FIFO/FEFO, offline replay, concurrency, and multi-tenant isolation regression tests.
8. Only after all checks pass, prepare a Staging-only deployment proposal. No automatic deployment or Production action.

## Initial code review warnings

- Production's `erpService.ts` contains checkout, idempotency, offline queue replay, conflict creation/resolution, and inventory logic. Whole-file replacement risks regressing the existing Staging Complete Sale fix.
- Production's Firestore Rules are materially different and must not be copied without rule-by-rule emulator validation.
- The presence of a feature in Production does not by itself prove it is safe or compatible with the Staging branch.
- No feature is considered ported or verified merely because its source file exists on this branch.

## Detailed checkout-path comparison

A focused read of the Production `main` and existing Staging Complete Sale branch confirms:

- Production adds `offlineStockCache.reserveOfflineSale()` before queueing an offline/transient sale. It reserves product and lot quantities locally, returns the reservation if durable queue insertion fails, and later releases reservations during replay/conflict resolution.
- Production adds local/cloud sync-conflict recording and manager/owner resolution functions in `erpService.ts`, plus `SyncConflictsPanel` and Sales UI wiring.
- Production App wiring subscribes to stock-cache/conflict-store changes, saves server snapshots, overlays pending reservations, and merges local/cloud conflicts.
- The current Staging Complete Sale branch does not yet contain these new modules or symbols.
- Staging's checkout implementation is not simply an older copy to replace: it contains the existing detailed permission-diagnostic path and the emulator-isolation work. Keep this Staging checkout implementation as the base and port only the missing offline reservation/conflict behavior around it.
- Production's checkout path has additional offline queue behavior, but the complete function must not be copied wholesale because it could discard Staging's permission-diagnostic and compatibility safeguards.

## Immediate integration gate

Before modifying the checkout service, map every new Production dependency and the exact replay lifecycle. In particular verify that reservation creation, durable queue failure rollback, successful replay release, terminal conflict handling, duplicate idempotency replay, and cache overlay cannot double-deduct or lose stock. Keep all Firestore Rules changes separate until the client-side data contract and emulator authorization tests are ready.


## 2026-12-25 — First isolated code port (core modules only)

Ported from Production `main` into this Staging integration branch:
- `src/lib/offlineStockCache.ts`
- `src/lib/syncConflicts.ts`
- `SyncConflictStatus`, `SyncConflictResolution`, `SyncConflictItem`, and `SyncConflict` types in `src/types/erp.ts`
- `tests/offline-stock-and-conflicts.test.ts`

This is deliberately a core-only port. It is not yet wired into checkout replay, the App stock overlay/subscriptions, or the Sales conflict panel. No checkout behavior has been changed by this step.

### Compatibility findings / required follow-up
- Production's offline reservation path reserves stock before enqueue and releases it on enqueue failure; it overlays reservations on stock snapshots.
- Production's replay handler differentiates transient/permission failures from deterministic stock/data conflicts, creates a conflict record for deterministic failures, and releases reservations only after confirmed commit or conflict recording.
- Staging's current checkout/replay contract is different: it uses the internal `__replayAttempt` flag and currently has no reservation release/conflict classification path. Production's `replayMode` handler must not be copied verbatim.
- Production's `App.tsx` and `SalesView.tsx` wiring depends on additional props/components and cloud conflict subscription logic. Those are not ported in this step.
- The Production tests were copied as regression candidates, but they have not yet been executed against this branch. GitHub Actions did not return a push workflow run for the current branch head when checked; therefore no test/build pass is claimed.

### Safety gate
Do not treat this commit as a complete feature or deployable checkout change. Next code step must adapt Staging's own `completeSale` and queue semantics (not replace them), add tests for reservation rollback, duplicate idempotency, tenant isolation, replay success, transient/permission retry, and deterministic conflict release, then require CI and emulator regression before any Staging deployment. Production remains read-only.
