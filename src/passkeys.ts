import { randomBytes } from 'node:crypto';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type AuthenticatorTransportFuture,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import { isoBase64URL } from '@simplewebauthn/server/helpers';
import type { KeyDB, PasskeyRow } from './db.js';
import { PASSKEY_UID_PREFIX } from './auth-middleware.js';

// Our own passkeys (WebAuthn). Only public keys are stored; the private key never leaves the user's
// device or password manager. After a passkey is verified, the caller signs the user in to Firebase
// with a custom token, so the rest of the portal works the same for every sign-in method.

export interface WebAuthnSettings {
  rpID: string;
  rpName: string;
  origins: string[];
}

export class PasskeyError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
  }
}

// How long a browser has to answer a challenge.
export const CHALLENGE_TTL_MS = 5 * 60 * 1000;

const encoder = new TextEncoder();

// A new passkey account's Firebase uid.
export function newPasskeyUid(): string {
  return `${PASSKEY_UID_PREFIX}${randomBytes(16).toString('hex')}`;
}

// An email address as Firebase stores it (lower case), or undefined if it isn't one.
export function normalizeEmail(text: unknown): string | undefined {
  if (typeof text !== 'string') return undefined;
  const email = text.trim().toLowerCase();
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : undefined;
}

// A name for a passkey: what the portal suggests (e.g. "iPhone"), else the day it was added.
export function passkeyName(requested: unknown): string {
  const text = typeof requested === 'string' ? requested.replace(/\s+/g, ' ').trim().slice(0, 60) : '';
  return text || `Passkey added ${new Date().toISOString().slice(0, 10)}`;
}

const TRANSPORTS = new Set<string>(['ble', 'cable', 'hybrid', 'internal', 'nfc', 'smart-card', 'usb']);

function transportsOf(row: PasskeyRow): AuthenticatorTransportFuture[] | undefined {
  try {
    const parsed = row.transports ? JSON.parse(row.transports) : undefined;
    return Array.isArray(parsed)
      ? parsed.filter((t): t is AuthenticatorTransportFuture => typeof t === 'string' && TRANSPORTS.has(t))
      : undefined;
  } catch {
    return undefined;
  }
}

function saveChallenge(db: KeyDB, challenge: string, purpose: string, userId: string | null, displayName: string | null, email: string | null = null): string {
  const id = randomBytes(18).toString('base64url');
  db.saveChallenge({ id, challenge, purpose, user_id: userId, display_name: displayName, email, expires_at: Date.now() + CHALLENGE_TTL_MS });
  return id;
}

// Every passkey must check who is there (Face ID, fingerprint, PIN): for many accounts it is the only
// way in, so possession of a device alone must not be enough.
const AUTHENTICATOR_SELECTION = { residentKey: 'required', userVerification: 'required' } as const;

// Sign-up: options for a new account's first passkey. The caller has checked the email (format, unused).
export async function signupOptions(db: KeyDB, settings: WebAuthnSettings, displayName: unknown, email: string) {
  const uid = newPasskeyUid();
  const name = (typeof displayName === 'string' ? displayName.replace(/\s+/g, ' ').trim().slice(0, 60) : '') || email;
  const options = await generateRegistrationOptions({
    rpName: settings.rpName,
    rpID: settings.rpID,
    userID: encoder.encode(uid),
    userName: name,
    userDisplayName: name,
    attestationType: 'none',
    authenticatorSelection: AUTHENTICATOR_SELECTION,
  });
  return { challenge_id: saveChallenge(db, options.challenge, 'signup', uid, name, email), options };
}

async function verifyNewPasskey(settings: WebAuthnSettings, expectedChallenge: string, response: RegistrationResponseJSON) {
  let verification;
  try {
    verification = await verifyRegistrationResponse({
      response,
      expectedChallenge,
      expectedOrigin: settings.origins,
      expectedRPID: settings.rpID,
      requireUserVerification: true,
    });
  } catch (err) {
    throw new PasskeyError(400, `The passkey could not be verified: ${(err as Error).message}`);
  }
  if (!verification.verified) throw new PasskeyError(400, 'The passkey could not be verified.');
  return verification.registrationInfo;
}

function passkeyRow(userId: string, info: Awaited<ReturnType<typeof verifyNewPasskey>>, name: string): Omit<PasskeyRow, 'last_used'> {
  return {
    credential_id: info.credential.id,
    user_id: userId,
    public_key: isoBase64URL.fromBuffer(info.credential.publicKey),
    counter: info.credential.counter,
    transports: JSON.stringify(info.credential.transports ?? []),
    device_type: info.credentialDeviceType,
    backed_up: info.credentialBackedUp ? 1 : 0,
    name,
    created_at: new Date().toISOString(),
  };
}

// Sign-up: check the new passkey. The caller creates the Firebase account, then stores the passkey.
export async function verifySignup(db: KeyDB, settings: WebAuthnSettings, challengeId: unknown, response: unknown, name: unknown) {
  const challenge = typeof challengeId === 'string' ? db.takeChallenge(challengeId, 'signup') : undefined;
  if (!challenge?.user_id || !challenge.email) throw new PasskeyError(400, 'This sign-up expired or was already used. Start again.');
  const info = await verifyNewPasskey(settings, challenge.challenge, response as RegistrationResponseJSON);
  if (db.getPasskey(info.credential.id)) throw new PasskeyError(409, 'This passkey is already registered.');
  return {
    uid: challenge.user_id,
    displayName: challenge.display_name ?? undefined,
    email: challenge.email,
    passkey: passkeyRow(challenge.user_id, info, passkeyName(name)),
  };
}

// Sign-in: options that let the browser offer any passkey saved for this site.
export async function loginOptions(db: KeyDB, settings: WebAuthnSettings) {
  const options = await generateAuthenticationOptions({ rpID: settings.rpID, userVerification: 'required' });
  return { challenge_id: saveChallenge(db, options.challenge, 'login', null, null), options };
}

// Sign-in: check the passkey's signature and return whose it is. expectUid (signing in again before
// Show URL) refuses another account's passkey before anything is issued.
export async function verifyLogin(db: KeyDB, settings: WebAuthnSettings, challengeId: unknown, response: unknown, expectUid?: string) {
  const challenge = typeof challengeId === 'string' ? db.takeChallenge(challengeId, 'login') : undefined;
  if (!challenge) throw new PasskeyError(400, 'This sign-in expired or was already used. Try again.');
  const answer = response as AuthenticationResponseJSON;
  const passkey = typeof answer?.id === 'string' ? db.getPasskey(answer.id) : undefined;
  if (!passkey) throw new PasskeyError(400, "This passkey isn't registered here (it may have been removed).");
  if (expectUid && passkey.user_id !== expectUid) throw new PasskeyError(400, 'That passkey belongs to another account.');
  let verification;
  try {
    verification = await verifyAuthenticationResponse({
      response: answer,
      expectedChallenge: challenge.challenge,
      expectedOrigin: settings.origins,
      expectedRPID: settings.rpID,
      credential: {
        id: passkey.credential_id,
        publicKey: isoBase64URL.toBuffer(passkey.public_key),
        counter: passkey.counter,
        transports: transportsOf(passkey),
      },
      requireUserVerification: true,
    });
  } catch (err) {
    throw new PasskeyError(400, `The passkey could not be verified: ${(err as Error).message}`);
  }
  if (!verification.verified) throw new PasskeyError(400, 'The passkey could not be verified.');
  db.updatePasskeyUsage(passkey.credential_id, verification.authenticationInfo.newCounter, verification.authenticationInfo.credentialBackedUp);
  return { uid: passkey.user_id };
}

// Add a passkey to a signed-in account.
export async function addOptions(db: KeyDB, settings: WebAuthnSettings, uid: string, accountName: string) {
  const existing = db.listPasskeysByUser(uid);
  const name = accountName || 'MCP Keys account';
  const options = await generateRegistrationOptions({
    rpName: settings.rpName,
    rpID: settings.rpID,
    userID: encoder.encode(uid),
    userName: name,
    userDisplayName: name,
    attestationType: 'none',
    excludeCredentials: existing.map(p => ({ id: p.credential_id, transports: transportsOf(p) })),
    authenticatorSelection: AUTHENTICATOR_SELECTION,
  });
  return { challenge_id: saveChallenge(db, options.challenge, 'add', uid, null), options };
}

export async function verifyAdd(db: KeyDB, settings: WebAuthnSettings, uid: string, challengeId: unknown, response: unknown, name: unknown) {
  const challenge = typeof challengeId === 'string' ? db.takeChallenge(challengeId, 'add') : undefined;
  if (!challenge || challenge.user_id !== uid) throw new PasskeyError(400, 'This request expired or was already used. Try again.');
  const info = await verifyNewPasskey(settings, challenge.challenge, response as RegistrationResponseJSON);
  if (db.getPasskey(info.credential.id)) throw new PasskeyError(409, 'This passkey is already registered.');
  const row = passkeyRow(uid, info, passkeyName(name));
  db.savePasskey(row);
  return row;
}

// A passkey can go unless it is the account's last way to sign in.
export function canRemovePasskey(passkeysLeftAfter: number, linkedProviders: number): boolean {
  return passkeysLeftAfter + linkedProviders > 0;
}

// What the portal may show about a passkey (no key material).
export function describePasskey(row: PasskeyRow) {
  return {
    id: row.credential_id,
    name: row.name,
    created_at: row.created_at,
    last_used: row.last_used,
    synced: row.backed_up === 1,
  };
}
