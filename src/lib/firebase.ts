import { initializeApp } from 'firebase/app';
import { getFunctions, httpsCallable } from 'firebase/functions';
import {
  GoogleAuthProvider,
  connectAuthEmulator,
  getAuth,
  getRedirectResult,
  signInWithPopup,
  signInWithRedirect,
  signOut,
} from 'firebase/auth';
import {
  disableNetwork,
  doc,
  enableNetwork,
  getDocFromServer,
  getFirestore,
  initializeFirestore,
  memoryLocalCache,
  connectFirestoreEmulator,
  onSnapshotsInSync,
  waitForPendingWrites,
  type Firestore,
} from 'firebase/firestore';
import appletConfig from '../../firebase-applet-config.json';

const viteEnv = import.meta.env ?? ({} as ImportMetaEnv);
const stagingTarget = viteEnv.VITE_FIREBASE_TARGET === 'staging';
const emulatorProjectId =
  typeof process !== 'undefined' ? process.env.AKT_FIREBASE_EMULATOR_PROJECT_ID : undefined;
const firebaseConfig = stagingTarget
  ? {
      apiKey: viteEnv.VITE_FIREBASE_API_KEY,
      authDomain: viteEnv.VITE_FIREBASE_AUTH_DOMAIN,
      projectId: viteEnv.VITE_FIREBASE_PROJECT_ID,
      appId: viteEnv.VITE_FIREBASE_APP_ID,
      storageBucket: viteEnv.VITE_FIREBASE_STORAGE_BUCKET,
      messagingSenderId: viteEnv.VITE_FIREBASE_MESSAGING_SENDER_ID,
      measurementId: '',
      firestoreDatabaseId: viteEnv.VITE_FIRESTORE_DATABASE_ID || '(default)',
    }
  : emulatorProjectId
    ? { ...appletConfig, projectId: emulatorProjectId, firestoreDatabaseId: '(default)' }
    : appletConfig;

if (stagingTarget) {
  const requiredStagingConfig = [
    firebaseConfig.apiKey,
    firebaseConfig.authDomain,
    firebaseConfig.projectId,
    firebaseConfig.appId,
    firebaseConfig.storageBucket,
    firebaseConfig.messagingSenderId,
  ];
  if (firebaseConfig.projectId !== 'akt-firebase-pos-staging' || requiredStagingConfig.some((value) => !value)) {
    throw new Error('Staging Firebase config is incomplete or targets an unexpected Firebase project.');
  }
}
import { syncManager } from './syncManager';

const app = initializeApp(firebaseConfig);

function clearLegacyFirestoreIndexedDbOnce(): void {
  if (typeof window === 'undefined' || typeof indexedDB === 'undefined') return;
  try {
    const flag = 'akt_ass_firestore_idb_cleared_v1';
    if (localStorage.getItem(flag) === '1') return;
    localStorage.setItem(flag, '1');
    if (typeof indexedDB.databases === 'function') {
      void indexedDB
        .databases()
        .then((dbs) => {
          for (const info of dbs) {
            if (info.name && info.name.startsWith('firestore/')) {
              indexedDB.deleteDatabase(info.name);
            }
          }
        })
        .catch(() => {});
    }
  } catch {
    // ignore storage errors
  }
}

function initDb(): Firestore {
  clearLegacyFirestoreIndexedDbOnce();
  // Use memoryLocalCache to eliminate Firestore 13.5.0 IndexedDB watch-target
  // internal assertion failures (ID: ca9 / b815) seen across logout, 2FA, and batch writes.
  syncManager.setPersistenceReady(false);
  try {
    return initializeFirestore(
      app,
      { localCache: memoryLocalCache() },
      firebaseConfig.firestoreDatabaseId,
    );
  } catch {
    return getFirestore(app, firebaseConfig.firestoreDatabaseId);
  }
}

export const db = initDb();
export const auth = getAuth(app);

// Emulator routing is enabled only by explicit test-process environment variables.
// Connect before onSnapshotsInSync or any other Firestore/Auth operation starts the SDK.
const emulatorFirestoreHost =
  typeof process !== 'undefined' ? process.env.AKT_FIREBASE_EMULATOR_FIRESTORE_HOST : undefined;
const emulatorAuthUrl =
  typeof process !== 'undefined' ? process.env.AKT_FIREBASE_EMULATOR_AUTH_URL : undefined;
if (emulatorProjectId && emulatorFirestoreHost) {
  const [host, portText] = emulatorFirestoreHost.split(':');
  const port = Number(portText || '8085');
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Invalid AKT_FIREBASE_EMULATOR_FIRESTORE_HOST value.');
  }
  connectFirestoreEmulator(db, host, port);
}
if (emulatorProjectId && emulatorAuthUrl) {
  connectAuthEmulator(auth, emulatorAuthUrl, { disableWarnings: true });
}
export const functions = getFunctions(app, 'us-central1');

export async function initializeTenantTrialLicenseCallable(storeName: string) {
  const callable = httpsCallable<{ storeName: string }, { created: boolean; license: Record<string, unknown> }>(
    functions,
    'initializeTenantTrialLicense',
  );
  return (await callable({ storeName })).data;
}

syncManager.registerNetworkController({
  enable: () => enableNetwork(db),
  disable: () => disableNetwork(db),
  waitForSync: () => waitForPendingWrites(db),
});

const activeFirestoreUnsubs = new Set<() => void>();
let signingOutInProgress = false;
let firestoreAssertionTripped = false;

export function isFirestoreInternalAssertion(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return (
    msg.includes('INTERNAL ASSERTION FAILED') ||
    msg.includes('(ID: b815)') ||
    msg.includes('(ID: ca9)')
  );
}

export function isSigningOut(): boolean {
  return signingOutInProgress;
}

export function trackFirestoreListener(unsub: () => void): () => void {
  let called = false;
  const safeUnsub = () => {
    if (called) return;
    called = true;
    activeFirestoreUnsubs.delete(safeUnsub);
    try {
      unsub();
    } catch (err) {
      if (isFirestoreInternalAssertion(err)) {
        firestoreAssertionTripped = true;
      }
      console.warn('Suppressed Firestore listener unsubscribe error:', err);
    }
  };
  activeFirestoreUnsubs.add(safeUnsub);
  return safeUnsub;
}

export function drainFirestoreListeners(): void {
  const list = Array.from(activeFirestoreUnsubs);
  activeFirestoreUnsubs.clear();
  for (const unsub of list) {
    unsub();
  }
}

onSnapshotsInSync(db, () => {
  if (signingOutInProgress || !auth.currentUser) return;
  syncManager.recordSnapshotsInSync();
});

const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: 'select_account' });

export async function signInWithGoogle() {
  // Mobile browsers and in-app browsers often close or block Firebase popups.
  // Use the full-page redirect flow there; keep the existing popup flow on desktop.
  const isMobileBrowser =
    typeof navigator !== 'undefined' &&
    /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent);

  if (isMobileBrowser) {
    await signInWithRedirect(auth, googleProvider);
    return;
  }

  return signInWithPopup(auth, googleProvider);
}

export async function completeGoogleRedirectSignIn() {
  try {
    const result = await getRedirectResult(auth);
    return { user: result?.user ?? null, error: null };
  } catch (error) {
    const authError = error as { code?: string; message?: string };
    const code = authError.code || 'auth/redirect-result-error';
    const message = authError.message || 'Google redirect sign-in could not be completed.';
    console.error('Google redirect sign-in result failed:', code, message);
    return { user: null, error: `${code}: ${message}` };
  }
}

export function clearTwoFactorSessionFlags(): void {
  try {
    for (let i = sessionStorage.length - 1; i >= 0; i -= 1) {
      const k = sessionStorage.key(i);
      if (k && k.startsWith('akt_ass_2fa_ok_')) {
        sessionStorage.removeItem(k);
      }
    }
  } catch {
    // ignore storage errors
  }
}

let beforeSignOutHook: (() => Promise<void>) | null = null;

export function registerBeforeSignOutHook(hook: (() => Promise<void>) | null): void {
  beforeSignOutHook = hook;
}

export async function logOut() {
  if (signingOutInProgress) return;
  signingOutInProgress = true;
  clearTwoFactorSessionFlags();
  try {
    if (beforeSignOutHook) {
      await Promise.race([
        beforeSignOutHook().catch((err) => {
          console.warn('Before sign-out hook error:', err);
        }),
        new Promise<void>((resolve) => setTimeout(resolve, 2500)),
      ]);
    }
    // Unsubscribe all active Firestore onSnapshot listeners BEFORE revoking the auth token
    // so Firestore 13.5.0 does not hit internal assertion ca9/b815 on mid-stream credential loss.
    drainFirestoreListeners();
    await new Promise((resolve) => setTimeout(resolve, 80));
    await signOut(auth);
  } catch (err) {
    if (isFirestoreInternalAssertion(err)) {
      firestoreAssertionTripped = true;
    }
    throw err;
  } finally {
    signingOutInProgress = false;
    // Once a Firestore SDK instance trips an internal assertion, it cannot be safely reused;
    // reload cleanly so the user lands directly on a fresh Sign-In screen.
    if (firestoreAssertionTripped && typeof window !== 'undefined') {
      window.location.replace(window.location.pathname);
    }
  }
}

/**
 * Offline-safe Firestore write wrapper:
 * - Tracks every mutation in syncManager's pending queue.
 * - When offline (or manual offline mode), resolves right after IndexedDB queues the write
 *   instead of hanging UI spinners until reconnection.
 * - When online with spotty connectivity, waits up to 6s so real permission/validation errors
 *   still surface immediately; if still awaiting ACK after 6s, keeps tracking in background.
 */
export async function commitOfflineSafe(
  writePromise: Promise<void>,
  label: string,
): Promise<{ queuedOffline: boolean }> {
  const opId = syncManager.enqueueOp(label);

  const settleBg = writePromise.then(
    () => {
      syncManager.markOpSynced(opId);
    },
    (err) => {
      const msg = err instanceof Error ? err.message : String(err);
      syncManager.markOpFailed(opId, msg);
    },
  );

  if (!syncManager.isEffectivelyOnline()) {
    // Allow IndexedDB write queue a brief tick to persist before returning control to the UI
    await Promise.race([
      settleBg,
      new Promise<void>((resolve) => setTimeout(resolve, 60)),
    ]);
    return { queuedOffline: true };
  }

  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      writePromise.then(() => {
        syncManager.markOpSynced(opId);
      }),
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          resolve();
        }, 6000);
      }),
    ]);
    if (timedOut) {
      // Keep tracking in background without crashing UI
      void settleBg;
      return { queuedOffline: true };
    }
    return { queuedOffline: false };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    syncManager.markOpFailed(opId, msg);
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null,
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error:', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

export async function testConnection(): Promise<boolean> {
  if (!syncManager.isEffectivelyOnline()) return false;
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
    return true;
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      return false;
    }
    // Permission denied confirms the server was reached and rules are active
    return true;
  }
}
