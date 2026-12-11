'use client';

import { browserSupportsWebAuthn, startAuthentication, startRegistration } from '@simplewebauthn/browser';
import { sendEmailVerification, signInWithCustomToken, type User } from 'firebase/auth';
import { getFirebaseAuth, getIdToken } from './firebase';

// Our own passkeys: the key service checks them and answers with a Firebase custom token, which signs
// the browser in like any other method.

export { browserSupportsWebAuthn };

export interface PasskeyInfo {
  id: string;
  name: string;
  created_at: string;
  last_used: string | null;
  synced: boolean;
}

// A friendly name for a passkey made on this device.
export function deviceName(): string {
  const ua = typeof navigator === 'undefined' ? '' : navigator.userAgent;
  if (/iPhone/.test(ua)) return 'iPhone';
  if (/iPad/.test(ua)) return 'iPad';
  if (/Android/.test(ua)) return 'Android';
  if (/Macintosh/.test(ua)) return 'Mac';
  if (/Windows/.test(ua)) return 'Windows';
  if (/Linux/.test(ua)) return 'Linux';
  return 'Passkey';
}

// Browser errors in plain words: cancelled, timed out, or already registered on this device.
export function passkeyErrorMessage(err: unknown): string {
  const e = err as { name?: string; message?: string };
  if (e?.name === 'NotAllowedError') return 'The passkey request was cancelled or timed out.';
  if (e?.name === 'InvalidStateError') return 'This device already has a passkey for this account.';
  return e?.message || 'The passkey request failed.';
}

async function call(path: string, method: string, body?: unknown, token?: string | null) {
  const res = await fetch(path, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'The passkey request failed.');
  return data;
}

// Accounts made with a passkey (their Firebase uids start with pk_) must verify their email address.
export function isPasskeyAccount(user: User | null | undefined): boolean {
  return Boolean(user?.uid.startsWith('pk_'));
}

// Firebase sends the link; it brings the user back to the dashboard.
export async function sendVerificationEmail(user: User): Promise<void> {
  await sendEmailVerification(user, { url: `${window.location.origin}/dashboard` });
}

// Create an account with a passkey (no Google or GitHub). The email starts unverified: Firebase sends
// the verification link right away, and the account can't do anything that matters until it is opened.
export async function signUpWithPasskey(displayName: string, email: string) {
  const auth = getFirebaseAuth();
  if (!auth) throw new Error('Sign-in is not configured');
  const { challenge_id, options } = await call('/api/passkeys/signup/options', 'POST', { display_name: displayName, email });
  const response = await startRegistration({ optionsJSON: options });
  const { custom_token } = await call('/api/passkeys/signup/verify', 'POST', { challenge_id, response, name: deviceName() });
  // After the email is verified, the dashboard suggests linking Google or GitHub as a backup.
  sessionStorage.setItem('passkey-welcome', '1');
  const credential = await signInWithCustomToken(auth, custom_token);
  await sendVerificationEmail(credential.user);
  return credential;
}

// Correct an unverified email (a typo at sign-up), then send a new verification link.
export async function changeUnverifiedEmail(email: string): Promise<void> {
  const auth = getFirebaseAuth();
  const user = auth?.currentUser;
  if (!user) throw new Error('Sign in first');
  await call('/api/user/email', 'POST', { email }, await getIdToken());
  await user.reload();
  await user.getIdToken(true);
  await sendVerificationEmail(user);
}

// Ask Firebase again whether the email is verified (after the user opened the link).
export async function refreshEmailVerified(): Promise<boolean> {
  const user = getFirebaseAuth()?.currentUser;
  if (!user) return false;
  await user.reload();
  await user.getIdToken(true);
  return user.emailVerified;
}

// Sign in with any passkey saved for this site.
export async function signInWithPasskey() {
  const auth = getFirebaseAuth();
  if (!auth) throw new Error('Sign-in is not configured');
  const { challenge_id, options } = await call('/api/passkeys/login/options', 'POST', {});
  const response = await startAuthentication({ optionsJSON: options });
  const { custom_token } = await call('/api/passkeys/login/verify', 'POST', { challenge_id, response });
  return signInWithCustomToken(auth, custom_token);
}

// Sign in again with one of this account's passkeys (before Show URL). Returns a fresh ID token.
export async function reauthenticateWithPasskey(): Promise<string | null> {
  const auth = getFirebaseAuth();
  const user = auth?.currentUser;
  if (!auth || !user) return null;
  const { challenge_id, options } = await call('/api/passkeys/login/options', 'POST', {});
  const response = await startAuthentication({ optionsJSON: options });
  const { custom_token } = await call('/api/passkeys/login/verify', 'POST', { challenge_id, response, expect_uid: user.uid });
  const credential = await signInWithCustomToken(auth, custom_token);
  return credential.user.getIdToken(true);
}

export async function listPasskeys(): Promise<PasskeyInfo[]> {
  const data = await call('/api/user/passkeys', 'GET', undefined, await getIdToken());
  return data.passkeys ?? [];
}

// Add a passkey (this device, or a phone or security key) to the signed-in account.
export async function addPasskey(): Promise<PasskeyInfo> {
  const { challenge_id, options } = await call('/api/user/passkeys/options', 'POST', {}, await getIdToken());
  const response = await startRegistration({ optionsJSON: options });
  const data = await call('/api/user/passkeys/verify', 'POST', { challenge_id, response, name: deviceName() }, await getIdToken());
  return data.passkey;
}

// Ask the browser's password manager to stop offering passkeys this site no longer knows (the WebAuthn
// Signal API, where supported). Best effort: elsewhere the user removes them in their password manager.
export async function forgetPasskeysOnDevice(ids: string[]): Promise<void> {
  if (typeof window === 'undefined' || !('PublicKeyCredential' in window)) return;
  const signal = (PublicKeyCredential as unknown as {
    signalUnknownCredential?: (options: { rpId: string; credentialId: string }) => Promise<void>;
  }).signalUnknownCredential;
  if (typeof signal !== 'function') return;
  for (const credentialId of ids) {
    try {
      await signal.call(PublicKeyCredential, { rpId: window.location.hostname, credentialId });
    } catch {
      // Not supported or refused: nothing more to do.
    }
  }
}

export async function removePasskey(id: string): Promise<void> {
  await call(`/api/user/passkeys/${encodeURIComponent(id)}`, 'DELETE', undefined, await getIdToken());
}
