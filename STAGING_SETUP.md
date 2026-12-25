# Firebase Staging Environment

This branch keeps the existing Production Firebase configuration unchanged.

## Project boundary

- Staging Firebase project: `akt-firebase-pos-staging`
- Staging Firestore database: `(default)`
- Production project remains `gen-lang-client-0297552690`
- Never use the Production service-account secret for Staging.

## Client build environment

Set these Vite variables only in a Staging build:

- `VITE_FIREBASE_TARGET=staging`
- `VITE_FIREBASE_API_KEY`
- `VITE_FIREBASE_AUTH_DOMAIN`
- `VITE_FIREBASE_PROJECT_ID=akt-firebase-pos-staging`
- `VITE_FIREBASE_APP_ID`
- `VITE_FIREBASE_STORAGE_BUCKET`
- `VITE_FIREBASE_MESSAGING_SENDER_ID`
- `VITE_FIRESTORE_DATABASE_ID=(default)`

The client refuses to initialize in Staging mode if required values are missing or the project ID is not exactly `akt-firebase-pos-staging`. Without `VITE_FIREBASE_TARGET=staging`, the existing applet configuration remains in effect.

## Firebase CLI boundary

Use the separate config and explicit project selector for every Staging operation:

```sh
firebase --config firebase.staging.json --project akt-firebase-pos-staging deploy --only firestore:rules
firebase --config firebase.staging.json --project akt-firebase-pos-staging deploy --only functions
firebase --config firebase.staging.json --project akt-firebase-pos-staging deploy --only hosting
```

Do not run these commands until the Staging project, database, rules, indexes, function environment, and credentials have been reviewed. Never omit `--project`.

## Current status

- Staging project and Web App were created in Firebase Console.
- Google provider is enabled and Staging Hosting domains are authorized.
- Firestore default database exists. Keep its rules deny-by-default until reviewed deployment.
- No Hosting or Functions deployment is authorized or performed by this setup change.
- No Production database, rules, Hosting site, or credentials are changed.
