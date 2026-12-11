import { initializeApp, cert, getApps, type ServiceAccount } from 'firebase-admin/app';
import { getAuth, type DecodedIdToken } from 'firebase-admin/auth';

let initialized = false;

function ensureInitialized(): void {
  if (initialized) return;

  const projectId = process.env.FIREBASE_ADMIN_PROJECT_ID;
  const clientEmail = process.env.FIREBASE_ADMIN_CLIENT_EMAIL;
  const privateKey = process.env.FIREBASE_ADMIN_PRIVATE_KEY?.replace(/\\n/g, '\n');

  if (!projectId || !clientEmail || !privateKey) {
    console.warn('Firebase Admin SDK not configured — user auth endpoints will be disabled');
    return;
  }

  if (getApps().length === 0) {
    const serviceAccount: ServiceAccount = { projectId, clientEmail, privateKey };
    initializeApp({ credential: cert(serviceAccount) });
  }

  initialized = true;
}

export function isFirebaseConfigured(): boolean {
  ensureInitialized();
  return initialized;
}

// A Firebase account for someone who signs up with a passkey. Its email starts unverified: the portal
// asks Firebase to send the verification link right after the first sign-in.
export async function createPasskeyUser(uid: string, displayName: string | undefined, email: string): Promise<void> {
  ensureInitialized();
  await getAuth().createUser({ uid, email, emailVerified: false, ...(displayName ? { displayName } : {}) });
}

// Whether any Firebase account (Google, GitHub or passkey) already has this email.
export async function emailInUse(email: string): Promise<boolean> {
  ensureInitialized();
  try {
    await getAuth().getUserByEmail(email);
    return true;
  } catch (err) {
    if ((err as { code?: string }).code === 'auth/user-not-found') return false;
    throw err;
  }
}

// Correct a passkey account's unverified email (a typo at sign-up).
export async function setUnverifiedEmail(uid: string, email: string): Promise<void> {
  ensureInitialized();
  await getAuth().updateUser(uid, { email, emailVerified: false });
}

// A custom token for a verified passkey: the portal exchanges it for a normal Firebase session.
export async function createCustomToken(uid: string): Promise<string> {
  ensureInitialized();
  return getAuth().createCustomToken(uid);
}

// How many Google, GitHub (or other) sign-ins are linked to an account.
export async function linkedProviderCount(uid: string): Promise<number> {
  ensureInitialized();
  const user = await getAuth().getUser(uid);
  return user.providerData.length;
}

// Delete a Firebase account (already gone counts as done).
export async function deleteFirebaseUser(uid: string): Promise<void> {
  ensureInitialized();
  try {
    await getAuth().deleteUser(uid);
  } catch (err) {
    if ((err as { code?: string }).code !== 'auth/user-not-found') throw err;
  }
}

export async function verifyIdToken(idToken: string): Promise<DecodedIdToken | null> {
  if (!isFirebaseConfigured()) return null;

  try {
    return await getAuth().verifyIdToken(idToken);
  } catch (err) {
    console.error('[Auth] Failed to verify Firebase token:', (err as Error).message);
    return null;
  }
}
