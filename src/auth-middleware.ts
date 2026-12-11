import type { Request, Response, NextFunction } from 'express';
import { verifyIdToken, isFirebaseConfigured } from './firebase-admin.js';
import { KeyDB } from './db.js';
import { hashKey } from './crypto.js';

// Extend Express Request to carry authenticated user info
declare global {
  namespace Express {
    interface Request {
      user?: {
        uid: string;
        email: string;
        // When the user last signed in (Firebase auth_time, seconds since 1970).
        authTime?: number;
        // Whether Firebase has confirmed the email address (Google always; passkey accounts by link).
        emailVerified?: boolean;
      };
    }
  }
}

// Verify Firebase ID token from Authorization header
// Attaches req.user = { uid, email } on success
export function userAuth(req: Request, res: Response, next: NextFunction): void {
  if (!isFirebaseConfigured()) {
    res.status(503).json({ error: 'User authentication is not configured' });
    return;
  }

  const authHeader = req.headers.authorization;
  const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';

  if (!token) {
    res.status(401).json({ error: 'Authorization header with Bearer token required' });
    return;
  }

  verifyIdToken(token).then(decoded => {
    // Accounts made with a passkey have no email address.
    if (!decoded || !decoded.uid) {
      res.status(401).json({ error: 'Invalid or expired authentication token' });
      return;
    }
    req.user = { uid: decoded.uid, email: decoded.email ?? '', authTime: decoded.auth_time, emailVerified: decoded.email_verified === true };
    next();
  }).catch(() => {
    res.status(401).json({ error: 'Authentication failed' });
  });
}

// Accounts created with a passkey get Firebase uids with this prefix (see passkeys.ts).
export const PASSKEY_UID_PREFIX = 'pk_';

// A passkey account must confirm its email (the link Firebase sends) before it can do anything that
// matters. Google and GitHub accounts come with their provider's email.
export function needsEmailVerification(uid: string, emailVerified: boolean | undefined): boolean {
  return uid.startsWith(PASSKEY_UID_PREFIX) && emailVerified !== true;
}

export function requireVerifiedEmail(req: Request, res: Response, next: NextFunction): void {
  if (req.user && needsEmailVerification(req.user.uid, req.user.emailVerified)) {
    res.status(403).json({
      error: 'Verify your email address first: open the link we sent you, then try again.',
      code: 'EMAIL_NOT_VERIFIED',
    });
    return;
  }
  next();
}

// Maximum number of free connections allowed without a subscription
const FREE_CONNECTION_LIMIT = 1;

// Check that the authenticated user has an active subscription,
// or is within the free connection limit
export function requireActiveSubscription(db: KeyDB) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.user) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    const user = db.getUser(req.user.uid);
    if (!user) {
      res.status(403).json({ error: 'User account not found. Please sign in through the portal first.' });
      return;
    }

    // Active subscribers can always create connections
    if (user.subscription_status === 'active') {
      next();
      return;
    }

    // Free tier: allow up to FREE_CONNECTION_LIMIT usable connections without subscription
    const usableKeyCount = db.countUsableKeysByUser(req.user.uid);
    if (usableKeyCount < FREE_CONNECTION_LIMIT) {
      next();
      return;
    }

    res.status(403).json({
      error: 'Free plan allows 1 connection. Subscribe to add more.',
      code: 'SUBSCRIPTION_REQUIRED',
      free_limit: FREE_CONNECTION_LIMIT,
      current_count: usableKeyCount,
    });
  };
}

// Verify the authenticated user owns the key being operated on
export function requireKeyOwnership(db: KeyDB) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.user) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    // Get the key hash from either body (rotate) or params (revoke)
    const rawKey = req.body?.current_api_key;
    const prefixParam = req.params?.prefix;

    if (rawKey) {
      // Rotate flow: verify via key hash
      const owner = db.getKeyOwner(hashKey(rawKey));
      if (owner !== null && owner !== req.user.uid) {
        // Return 404 to prevent enumeration
        res.status(404).json({ error: 'API key not found or already revoked' });
        return;
      }
    }

    // For prefix-based operations, ownership is checked in the route handler
    // using revokeByUser() which enforces user_id match
    next();
  };
}
