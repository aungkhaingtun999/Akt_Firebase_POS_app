import { initializeApp } from 'firebase/app';
import { getFunctions, httpsCallable } from 'firebase/functions';
import {
  GoogleAuthProvider,
  getAuth,
  getRedirectResult,
  signInWithPopup,
  signInWithRedirect,
  signOut,
} from 'firebase/auth';
import {
  CACHE_SIZE_UNLIMITED,
  disableNetwork,
  doc,
  enableNetwork,
  getDocFromServer,
  getFirestore,
  initializeFirestore,
  onSnapshotsInSync,
  persistentLocalCache,
  persistentMultipleTabManager,
  waitForPendingWrites,
  type Firestore,
} from 'firebase/firestore';
import firebaseConfig from '../../firebase-applet-config.json';
import { syncManager } from './syncManager';

const app = initializeApp(firebaseConfig);

function initPersistentDb(): Firestore {
  try {
    const persistentDb = initializeFirestore(
      app,
      {
        localCache: persistentLocalCache({
          tabManager: persistentMultipleTabManager(),
          cacheSizeBytes: CACHE_SIZE_UNLIMITED,
        }),
      },
      firebaseConfig.firestoreDatabaseId,
    );
    syncManager.setPersistenceReady(true);
    return persistentDb;
  } catch (err) {
    console.warn('Firestore persistent cache unavailable, falling back to memory cache:', err);
    syncManager.setPersistenceReady(false);
    return getFirestore(app, firebaseConfig.firestoreDatabaseId);
  }
}

export const db = initPersistentDb();
export const auth = getAuth(app);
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

onSnapshotsInSync(db, () => {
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

export async function logOut() {
  return signOut(auth);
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
