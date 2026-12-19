# NEXORA ERP & POS — Windows `.exe` & Desktop App Guide

## Option 1: Instant Windows Desktop App (PWA)
1. Open the app in **Google Chrome** or **Microsoft Edge**.
2. Click **Install App** in the top navigation bar (or the install icon in the browser address bar).
3. NEXORA launches in its own standalone Windows desktop window with a taskbar & Start Menu icon and offline asset caching.

## Option 2: Automated `.exe` via GitHub Actions
1. Push this project to a GitHub repository (`main` branch).
2. Open the **Actions** tab → select **Build Windows EXE** (it runs automatically on push or click **Run workflow**).
3. When finished, download the **NEXORA-ERP-POS-Windows-EXE** artifact containing:
   - `NEXORA-ERP-POS-Setup-0.0.0.exe` (Windows Installer with Desktop & Start Menu shortcuts)
   - `NEXORA-ERP-POS-Portable-0.0.0.exe` (Single-file portable `.exe`)

## Option 3: Build `.exe` Locally on Windows PC
Make sure Node.js 20+ is installed, open PowerShell or Command Prompt inside the project folder, and run:

```bash
npm install
npm run build:exe
```

Generated `.exe` files will appear inside the `release\` folder.

> **Google Sign-In Note (Electron)**: Firebase Google Sign-In works via `http://127.0.0.1:<port>`. In Firebase Console → **Authentication → Settings → Authorized domains**, ensure `127.0.0.1` and `localhost` are listed (both are enabled by default in Firebase).
