# Firebase Spark Free Plan Validation

## Deployment boundary

- Firebase Hosting is deployed only to `akt-firebase-pos-staging` using `firebase.staging.json`.
- The Hosting config must remain Hosting-only. It must not include Firestore Rules, Cloud Functions, Storage, or Database deployment targets.
- Cloud Functions are tested locally with the Firebase Local Emulator Suite. Do not attempt to deploy Cloud Functions on the Spark plan; Firebase requires Blaze billing for Functions deployment.
- Complete Sale integration tests run against isolated Auth and Firestore emulators using the demo project ID `demo-akt-pos-complete-sale`.
- Never use Production Firebase project or Production database for emulator fixtures or staging tests.
- Keep PR #26 open and draft. Do not merge or deploy Production without explicit approval.

## Verification sequence

1. Typecheck and build the Staging frontend.
2. Verify the generated bundle contains no Production Firebase identifiers.
3. Deploy Hosting only to the dedicated Staging site.
4. Run Functions, Auth, and Firestore emulators locally/CI for backend behavior.
5. Exercise Complete Sale through the application Firebase singleton and verify stock, FIFO/FEFO allocation, COGS, ledger, idempotency, and rollback.
