# Akt_A_SS ERP & POS — Windows `.exe` & Desktop App Guide

## Option 1: Instant Windows Desktop App (PWA)
1. Open the app in **Google Chrome** or **Microsoft Edge**.
2. Click **Install App** in the top navigation bar (or the install icon in the browser address bar).
3. Akt_A_SS launches in its own standalone Windows desktop window with a taskbar & Start Menu icon and offline asset caching.

## Option 2: Automated `.exe` via GitHub Actions
1. Push this project to a GitHub repository (`main` branch).
2. Open the **Actions** tab → select **Build Windows EXE** (it runs automatically on push or click **Run workflow**).
3. When finished, download the **Akt_A_SS-ERP-POS-Windows-EXE** artifact containing:
   - `Akt_A_SS-ERP-POS-Setup-0.0.0.exe` (Windows Installer with Desktop & Start Menu shortcuts)
   - `Akt_A_SS-ERP-POS-Portable-0.0.0.exe` (Single-file portable `.exe`)

## Option 3: Build `.exe` Locally on Windows PC
Make sure Node.js 20+ is installed, open PowerShell or Command Prompt inside the project folder, and run:

```bash
npm install
npm run build:exe
```

Generated `.exe` files will appear inside the `release\` folder.

> **Google Sign-In Note (Electron)**: Firebase Google Sign-In works via `http://127.0.0.1:<port>`. In Firebase Console → **Authentication → Settings → Authorized domains**, ensure `127.0.0.1` and `localhost` are listed (both are enabled by default in Firebase).


## Option 4: Browser Website via Firebase Hosting (same Firebase database)

The browser website and Windows Electron app use the same Firebase project and Firestore database configured in `firebase-applet-config.json`. No second database or Render API is required for the current client-side architecture.

1. In Firebase Console, open project `gen-lang-client-0297552690` and enable Firebase Hosting if it is not already enabled.
2. In Firebase Authentication → Settings → Authorized domains, confirm the Firebase Hosting domain (for example `gen-lang-client-0297552690.web.app`) and any custom domain are listed. Keep the existing localhost entries for Electron development.
3. In GitHub → repository Settings → Secrets and variables → Actions, add a repository secret named `FIREBASE_SERVICE_ACCOUNT`. Its value must be the JSON for a dedicated Firebase deploy service account with permission to deploy Firebase Hosting to this project. Never commit the JSON key or put it in the app bundle.
4. Push to `main` or manually run **Deploy NEXORA Website to Firebase Hosting** from Actions.
5. The workflow typechecks, builds the Vite/PWA output, verifies the service worker and manifest, then deploys the `dist/` directory.

### Security and data boundary

- Both clients authenticate users with Firebase Authentication and access the same Firestore database directly using the Firebase Web SDK.
- Firestore Security Rules, not hidden frontend controls, are the data access boundary. Keep the default-deny rules and validate owner/store isolation with the Firebase Emulator before changing or deploying rules.
- Never put Firebase Admin SDK credentials, service-account JSON, private API keys, or server secrets in the desktop EXE or browser bundle. The Firebase Web API key in the client config is a public project identifier; protect data with Authentication, Security Rules, and API restrictions.
- Hosting deployment does not migrate, overwrite, or clear Firestore data.
- Render is not required for static browser hosting. Add a Render backend only if a trusted server-side API, scheduled jobs, or server-only secrets are later required.
