import { initializeApp } from 'firebase/app';
import {
  getAuth,
  getRedirectResult,
  GoogleAuthProvider,
  onAuthStateChanged,
  signInWithPopup,
  signInWithRedirect,
  signOut,
  type User,
} from 'firebase/auth';
import {
  doc,
  getDocFromServer,
  getFirestore,
  initializeFirestore,
  persistentLocalCache,
  persistentMultipleTabManager,
} from 'firebase/firestore';
import firebaseConfig from '../firebase-applet-config.json';

export const WORKSPACE_SCOPES = [
  'https://www.googleapis.com/auth/drive.readonly',
  'https://www.googleapis.com/auth/documents.readonly',
];

const app = initializeApp(firebaseConfig);
export const db = (() => {
  try {
    return initializeFirestore(
      app,
      {
        localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() }),
        experimentalAutoDetectLongPolling: true,
      },
      firebaseConfig.firestoreDatabaseId
    );
  } catch {
    try {
      return initializeFirestore(
        app,
        { experimentalAutoDetectLongPolling: true },
        firebaseConfig.firestoreDatabaseId
      );
    } catch {
      return getFirestore(app, firebaseConfig.firestoreDatabaseId);
    }
  }
})();
export const auth = getAuth(app);

export function isFirestoreQuotaError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err || '')).toLowerCase();
  return (
    msg.includes('quota limit exceeded') ||
    msg.includes('resource-exhausted') ||
    msg.includes('resource_exhausted') ||
    msg.includes('free daily read units')
  );
}

export function formatFirestoreErrorMessage(err: unknown): string {
  if (isFirestoreQuotaError(err)) {
    return 'Quota giornaliera gratuita di letture Firestore raggiunta per questo database. Si azzera automaticamente al reset giornaliero di Google Cloud.';
  }
  const raw = err instanceof Error ? err.message : String(err || '');
  let innerMsg = raw;
  if (raw.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(raw) as { error?: string };
      if (parsed?.error) innerMsg = parsed.error;
    } catch {
      // keep raw
    }
  }
  if (innerMsg.toLowerCase().includes('missing or insufficient permissions')) {
    return 'Permessi Firestore insufficienti per completare l’operazione. Se stai usando un codice invito della tua stessa campagna o di una campagna già attiva, verifica la connessione e riprova.';
  }
  return innerMsg || 'Errore di connessione al database Firestore.';
}

// Standard login provider (no sensitive Drive scopes — ideal for all players)
const baseProvider = new GoogleAuthProvider();
baseProvider.setCustomParameters({ prompt: 'select_account' });

// Drive authorization provider (requested only when a user connects/syncs Google Drive)
const driveProvider = new GoogleAuthProvider();
for (const scope of WORKSPACE_SCOPES) {
  driveProvider.addScope(scope);
}

let isSigningIn = false;
let cachedAccessToken: string | null = null;

export function formatAuthError(err: unknown): string {
  const code = (err as { code?: string } | null)?.code || '';
  const msg = err instanceof Error ? err.message : String(err || '');

  if (code === 'auth/popup-closed-by-user' || msg.includes('auth/popup-closed-by-user')) {
    return 'La finestra di accesso Google è stata chiusa o bloccata dal browser prima di completare il login. Su smartphone o all’interno dell’anteprima AI Studio, apri l’app in una scheda dedicata oppure usa l’accesso alternativo qui sotto.';
  }
  if (code === 'auth/popup-blocked' || msg.includes('auth/popup-blocked')) {
    return 'Il browser ha bloccato il popup di accesso Google. Consenti i popup, apri l’app in una scheda dedicata o usa l’accesso alternativo qui sotto.';
  }
  if (code === 'auth/cancelled-popup-request' || msg.includes('auth/cancelled-popup-request')) {
    return 'Richiesta di accesso annullata perché ne è già attiva un’altra. Riprova tra un attimo.';
  }
  if (code === 'auth/unauthorized-domain' || msg.includes('auth/unauthorized-domain')) {
    return 'Questo dominio non è autorizzato in Firebase Auth. Apri l’URL ufficiale condiviso dell’app.';
  }
  if (code === 'auth/network-request-failed' || msg.includes('auth/network-request-failed')) {
    return 'Connessione di rete interrotta durante l’accesso con Google. Riprova.';
  }
  return msg || 'Accesso con Google non completato.';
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
  path: string | null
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
        auth.currentUser?.providerData?.map((p) => ({
          providerId: p.providerId,
          email: p.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

export async function testConnection(): Promise<void> {
  try {
    const rawLastCheck = localStorage.getItem('pf2e_firestore_checked_at');
    const lastCheck = rawLastCheck ? Number(rawLastCheck) : 0;
    if (lastCheck && Date.now() - lastCheck < 24 * 60 * 60 * 1000) {
      return;
    }
    await getDocFromServer(doc(db, 'test', 'connection'));
    localStorage.setItem('pf2e_firestore_checked_at', String(Date.now()));
  } catch (error) {
    if (isFirestoreQuotaError(error)) {
      console.warn('Firestore quota giornaliera raggiunta durante testConnection.');
      return;
    }
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.warn('Verifica la configurazione Firebase: il client risulta offline.');
    }
  }
}

export async function checkRedirectSignIn(): Promise<void> {
  try {
    const result = await getRedirectResult(auth);
    if (result) {
      const credential = GoogleAuthProvider.credentialFromResult(result);
      if (credential?.accessToken) {
        cachedAccessToken = credential.accessToken;
      }
    }
  } catch (err) {
    console.warn('Redirect sign-in non completato:', formatAuthError(err));
  }
}

export function subscribeToAuth(
  onUserChanged: (user: User | null, hasDriveToken: boolean) => void
): () => void {
  return onAuthStateChanged(auth, (user) => {
    if (!user) {
      cachedAccessToken = null;
      onUserChanged(null, false);
      return;
    }
    if (!isSigningIn && !cachedAccessToken) {
      cachedAccessToken = null;
    }
    onUserChanged(user, Boolean(cachedAccessToken));
  });
}

export async function googleSignIn(): Promise<{ user: User; accessToken: string | null }> {
  isSigningIn = true;
  try {
    const result = await signInWithPopup(auth, baseProvider);
    const credential = GoogleAuthProvider.credentialFromResult(result);
    if (credential?.accessToken) {
      cachedAccessToken = credential.accessToken;
    }
    return { user: result.user, accessToken: cachedAccessToken };
  } catch (err) {
    throw new Error(formatAuthError(err));
  } finally {
    isSigningIn = false;
  }
}

export async function googleSignInWithRedirect(): Promise<void> {
  isSigningIn = true;
  try {
    await signInWithRedirect(auth, baseProvider);
  } catch (err) {
    isSigningIn = false;
    throw new Error(formatAuthError(err));
  }
}

export async function authorizeGoogleDrive(): Promise<{ user: User; accessToken: string }> {
  isSigningIn = true;
  try {
    const currentEmail = auth.currentUser?.email;
    driveProvider.setCustomParameters({
      prompt: 'consent',
      ...(currentEmail ? { login_hint: currentEmail } : {}),
    });
    const result = await signInWithPopup(auth, driveProvider);
    const credential = GoogleAuthProvider.credentialFromResult(result);
    if (!credential?.accessToken) {
      throw new Error(
        'Impossibile ottenere il permesso di lettura per Google Drive. Assicurati di spuntare la casella Google Drive nella finestra di consenso.'
      );
    }
    cachedAccessToken = credential.accessToken;
    return { user: result.user, accessToken: cachedAccessToken };
  } catch (err) {
    throw new Error(formatAuthError(err));
  } finally {
    isSigningIn = false;
  }
}

export function getAccessToken(): string | null {
  return cachedAccessToken;
}

export function clearAccessToken(): void {
  cachedAccessToken = null;
}

export async function logout(): Promise<void> {
  cachedAccessToken = null;
  await signOut(auth);
}
