import { config } from './config.js';
import express from 'express';
import cors from 'cors';
import { KeyDB } from './db.js';
import { encrypt, decrypt, hashKey, generateApiKey, keyPrefix } from './crypto.js';
import { applyCredentialUpdate, CONNECTORS, describeSavedFields, validateCredentials } from './connectors.js';
import { RateLimiter } from './rate-limiter.js';
import { extractApiKey, isRecentSignIn, mcpUrl, RECENT_SIGN_IN_SECONDS } from './mcp-url.js';
import { userAuth, requireActiveSubscription, requireKeyOwnership, requireVerifiedEmail, needsEmailVerification } from './auth-middleware.js';
import { createCustomToken, createPasskeyUser, deleteFirebaseUser, emailInUse, isFirebaseConfigured, linkedProviderCount, setUnverifiedEmail } from './firebase-admin.js';
import { accountDeletion } from './account.js';
import {
  addOptions,
  canRemovePasskey,
  describePasskey,
  loginOptions,
  normalizeEmail,
  PasskeyError,
  signupOptions,
  verifyAdd,
  verifyLogin,
  verifySignup,
} from './passkeys.js';

const app = express();
const db = new KeyDB(config.dataDir);
const KEY_PREFIX_PATTERN = /^usr_[a-f0-9]{8}\.\.\.[a-f0-9]{4}$/i;

// Rate limiters
const registerLimiter = new RateLimiter(5, 60 * 60 * 1000);   // 5/hour
const rotateLimiter = new RateLimiter(10, 60 * 60 * 1000);    // 10/hour
const updateLimiter = new RateLimiter(30, 60 * 60 * 1000);    // 30/hour
const revealLimiter = new RateLimiter(30, 60 * 60 * 1000);    // 30/hour per user
const saveUrlLimiter = new RateLimiter(30, 60 * 60 * 1000);   // 30/hour per user
const passkeySignupLimiter = new RateLimiter(20, 60 * 60 * 1000); // 20/hour per visitor (options + verify)
const passkeyLoginLimiter = new RateLimiter(60, 60 * 60 * 1000);  // 60/hour per visitor (options + verify)
const passkeyAddLimiter = new RateLimiter(20, 60 * 60 * 1000);    // 20/hour per user
const emailChangeLimiter = new RateLimiter(10, 60 * 60 * 1000);   // 10/hour per user
const deleteAccountLimiter = new RateLimiter(5, 60 * 60 * 1000);   // 5/hour per user

// --- Middleware ---
app.set('trust proxy', config.trustProxy);
app.use(express.json());
app.use(cors());

// Request logging
app.use((req, _res, next) => {
  console.log(`[${new Date().toISOString()}] ${req.method} ${req.path} (${req.ip})`);
  next();
});

// --- Health ---
app.get('/health', (_req, res) => {
  res.json({
    status: 'ok',
    uptime: Math.floor(process.uptime()),
    version: '2.0.0',
    firebase: isFirebaseConfigured(),
  });
});

// --- Registration Page (redirect to portal) ---
app.get('/register', (_req, res) => {
  res.redirect('https://mcpkeys.techmavie.digital');
});

// --- Connectors info (public, used by portal to render forms) ---
app.get('/api/connectors', (_req, res) => {
  const connectors = Object.fromEntries(
    Object.entries(CONNECTORS).map(([id, c]) => [id, {
      label: c.label,
      fields: c.fields,
      servers: c.servers,
    }])
  );
  res.json({ connectors });
});

// ─── Public Registration (rate-limited, optionally authenticated) ────

app.post('/api/register', registerLimiter.middleware(), (req, res, next) => {
  // If Firebase is configured, require auth + subscription
  if (isFirebaseConfigured()) {
    userAuth(req, res, () => {
      requireVerifiedEmail(req, res, () => {
        requireActiveSubscription(db)(req, res, next);
      });
    });
  } else {
    // Legacy mode: no auth required
    next();
  }
}, (req, res) => {
  const { label, connector_id, credentials } = req.body;

  if (!label || typeof label !== 'string' || label.length > 100) {
    res.status(400).json({ error: 'Label is required (max 100 chars)' });
    return;
  }
  if (!connector_id || typeof connector_id !== 'string') {
    res.status(400).json({ error: 'connector_id is required' });
    return;
  }
  if (!credentials || typeof credentials !== 'object' || Array.isArray(credentials)) {
    res.status(400).json({ error: 'credentials must be a non-empty object' });
    return;
  }

  const validation = validateCredentials(connector_id, credentials);
  if (!validation.valid) {
    res.status(400).json({ error: validation.error });
    return;
  }

  const apiKey = generateApiKey();
  const hash = hashKey(apiKey);
  const prefix = keyPrefix(apiKey);
  const encrypted = encrypt(JSON.stringify(validation.credentials ?? credentials), config.encryptionSecret);

  // An encrypted copy of the key lets its owner see the MCP URL again later, after signing in again.
  const keyCopy = encrypt(apiKey, config.encryptionSecret);
  if (req.user) {
    db.registerWithUser(hash, prefix, label.trim(), connector_id, encrypted, req.user.uid, keyCopy);
  } else {
    db.register(hash, prefix, label.trim(), connector_id, encrypted, keyCopy);
  }
  db.logEvent('register', prefix, null, req.ip || null);

  const connector = CONNECTORS[connector_id];

  res.status(201).json({
    api_key: apiKey,
    label: label.trim(),
    connector_id,
    created_at: new Date().toISOString(),
    message: 'Save this API key. Its owner can see the URL again later from the portal, after signing in again.',
    usage: {
      url_example: mcpUrl(connector_id, apiKey),
      supported_servers: connector?.servers || [],
    },
  });
});

// ─── Key Rotation (rate-limited, optionally authenticated) ────

app.post('/api/rotate', rotateLimiter.middleware(), (req, res, next) => {
  if (isFirebaseConfigured()) {
    userAuth(req, res, () => {
      requireVerifiedEmail(req, res, () => {
        requireKeyOwnership(db)(req, res, next);
      });
    });
  } else {
    next();
  }
}, (req, res) => {
  const { current_api_key } = req.body;

  if (!current_api_key || typeof current_api_key !== 'string' || !current_api_key.startsWith('usr_')) {
    res.status(400).json({ error: 'current_api_key is required and must start with usr_' });
    return;
  }

  const oldHash = hashKey(current_api_key);
  const newKey = generateApiKey();
  const newHash = hashKey(newKey);
  const newPrefix = keyPrefix(newKey);

  const success = db.rotate(oldHash, newHash, newPrefix, encrypt(newKey, config.encryptionSecret));
  if (!success) {
    res.status(404).json({ error: 'API key not found or already revoked' });
    return;
  }

  db.logEvent('rotate', newPrefix, null, req.ip || null);

  res.json({
    new_api_key: newKey,
    message: 'Old key has been revoked. Update your MCP client URLs.',
  });
});

// ─── Internal Resolve (MCP servers only) ──────────────────────

app.post('/internal/resolve', (req, res) => {
  const authHeader = req.headers.authorization;
  const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  const callerServerId = token ? config.internalServerTokens.get(token) : undefined;

  if (!callerServerId) {
    res.status(403).json({ valid: false, error: 'Unauthorized' });
    return;
  }

  const { key, server_id } = req.body;

  if (!key || typeof key !== 'string') {
    res.status(400).json({ valid: false, error: 'key is required' });
    return;
  }
  if (server_id !== undefined && (typeof server_id !== 'string' || server_id !== callerServerId)) {
    res.status(403).json({ valid: false, error: 'server_id does not match the authenticated internal caller' });
    return;
  }

  const hash = hashKey(key);
  const entry = db.resolve(hash, callerServerId);

  if (!entry) {
    res.status(401).json({ valid: false, error: 'Invalid, revoked, or suspended API key, or server not authorized' });
    return;
  }

  try {
    const plaintext = decrypt(
      {
        ciphertext: entry.credentials_encrypted,
        iv: entry.credentials_iv,
        tag: entry.credentials_tag,
      },
      config.encryptionSecret
    );
    const credentials = JSON.parse(plaintext);

    db.logEvent('resolve', null, callerServerId, req.ip || null);

    res.json({
      valid: true,
      credentials,
      label: entry.label,
      connector_id: entry.connector_id,
    });
  } catch (err) {
    console.error('Decryption failed:', err);
    res.status(500).json({ valid: false, error: 'Failed to decrypt credentials' });
  }
});

// ─── User Routes (authenticated) ─────────────────────────────

// Get user profile (subscription status, key count)
app.get('/api/user/profile', userAuth, (req, res) => {
  const user = db.getUser(req.user!.uid);
  if (!user) {
    res.status(404).json({ error: 'User not found' });
    return;
  }
  const keys = db.listKeysByUser(req.user!.uid);
  res.json({
    email: user.email,
    display_name: user.display_name,
    subscription_status: user.subscription_status,
    current_period_end: user.current_period_end,
    is_admin: user.is_admin === 1,
    key_count: keys.length,
  });
});

// List user's own keys
app.get('/api/user/keys', userAuth, (req, res) => {
  const keys = db.listKeysByUser(req.user!.uid);
  res.json({ keys, total: keys.length });
});

// Revoke user's own key
app.delete('/api/user/keys/:prefix', userAuth, (req, res) => {
  const prefix = req.params.prefix;
  if (!KEY_PREFIX_PATTERN.test(prefix)) {
    res.status(400).json({ error: 'Invalid key prefix format' });
    return;
  }

  const success = db.revokeByUser(prefix, req.user!.uid);
  if (!success) {
    res.status(404).json({ error: 'Key not found or already revoked' });
    return;
  }
  db.logEvent('revoke', prefix, null, req.ip || null);
  res.json({ message: 'Key revoked successfully' });
});

// Rate limit by signed-in user rather than by IP: portal requests all reach this service from the
// portal's own address, so an IP limit would be shared by every user.
function limitPerUser(limiter: RateLimiter) {
  return (req: express.Request, res: express.Response, next: express.NextFunction): void => {
    const result = limiter.check(`user:${req.user!.uid}`);
    if (!result.allowed) {
      const retryAfterSec = Math.ceil(result.retryAfterMs / 1000);
      res.set('Retry-After', String(retryAfterSec));
      res.status(429).json({ error: 'Too many requests', retry_after_seconds: retryAfterSec });
      return;
    }
    next();
  };
}

// Decrypt a key's saved credentials (undefined if they can't be read).
function savedCredentials(row: { credentials_encrypted: string; credentials_iv: string; credentials_tag: string }): Record<string, unknown> | undefined {
  try {
    const plaintext = decrypt(
      { ciphertext: row.credentials_encrypted, iv: row.credentials_iv, tag: row.credentials_tag },
      config.encryptionSecret
    );
    const parsed = JSON.parse(plaintext);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined;
  } catch (err) {
    console.error('Decryption failed:', err);
    return undefined;
  }
}

// A connection's settings for the portal's edit form: the values of text and URL fields, and for
// each secret only whether one is saved (secrets are never sent back).
app.get('/api/user/keys/:prefix/settings', userAuth, (req, res) => {
  const prefix = req.params.prefix;
  if (!KEY_PREFIX_PATTERN.test(prefix)) {
    res.status(400).json({ error: 'Invalid key prefix format' });
    return;
  }
  const row = db.getUserKey(prefix, req.user!.uid);
  const connector = row ? CONNECTORS[row.connector_id] : undefined;
  if (!row || !connector) {
    res.status(404).json({ error: 'Key not found or already revoked' });
    return;
  }
  const credentials = savedCredentials(row);
  if (!credentials) {
    res.status(500).json({ error: 'Failed to decrypt credentials' });
    return;
  }
  res.json({
    key_prefix: row.key_prefix,
    label: row.label,
    connector_id: row.connector_id,
    connector_label: connector.label,
    fields: describeSavedFields(row.connector_id, credentials),
  });
});

// Change a connection's label or settings in place. The usr_ key stays the same, so MCP client
// URLs keep working. A secret left blank keeps its saved value; clear_fields removes saved values.
app.patch('/api/user/keys/:prefix', userAuth, requireVerifiedEmail, limitPerUser(updateLimiter), (req, res) => {
  const prefix = req.params.prefix;
  if (!KEY_PREFIX_PATTERN.test(prefix)) {
    res.status(400).json({ error: 'Invalid key prefix format' });
    return;
  }
  const { label, credentials, clear_fields } = req.body ?? {};
  if (label !== undefined && (typeof label !== 'string' || !label.trim() || label.length > 100)) {
    res.status(400).json({ error: 'Label is required (max 100 chars)' });
    return;
  }
  if (credentials !== undefined && (!credentials || typeof credentials !== 'object' || Array.isArray(credentials))) {
    res.status(400).json({ error: 'credentials must be an object' });
    return;
  }
  if (clear_fields !== undefined && (!Array.isArray(clear_fields) || clear_fields.some((key) => typeof key !== 'string'))) {
    res.status(400).json({ error: 'clear_fields must be a list of field names' });
    return;
  }

  const row = db.getUserKey(prefix, req.user!.uid);
  if (!row) {
    res.status(404).json({ error: 'Key not found or already revoked' });
    return;
  }
  const current = savedCredentials(row);
  if (!current) {
    res.status(500).json({ error: 'Failed to decrypt credentials' });
    return;
  }

  const result = applyCredentialUpdate(row.connector_id, current, credentials ?? {}, clear_fields ?? []);
  if (!result.valid) {
    res.status(400).json({ error: result.error });
    return;
  }

  const newLabel = typeof label === 'string' ? label.trim() : row.label;
  const encrypted = encrypt(JSON.stringify(result.credentials), config.encryptionSecret);
  if (!db.updateCredentials(row.key_hash, newLabel, encrypted)) {
    res.status(404).json({ error: 'Key not found or already revoked' });
    return;
  }
  db.logEvent('update', row.key_prefix, null, req.ip || null);
  res.json({
    message: 'Connection updated. The key and its URLs stay the same; MCP servers use the new settings within a minute.',
    key_prefix: row.key_prefix,
    label: newLabel,
    connector_id: row.connector_id,
  });
});

// Show a connection's full MCP URL. Needs the signed-in owner AND a sign-in made in the last two minutes:
// the portal asks Google or GitHub again before every call, so an open portal session alone isn't enough.
// Each reveal is logged. The answer is never cached.
app.post('/api/user/keys/:prefix/url/reveal', userAuth, requireVerifiedEmail, limitPerUser(revealLimiter), (req, res) => {
  res.set('Cache-Control', 'no-store');
  const prefix = req.params.prefix;
  if (!KEY_PREFIX_PATTERN.test(prefix)) {
    res.status(400).json({ error: 'Invalid key prefix format' });
    return;
  }
  if (!isRecentSignIn(req.user!.authTime)) {
    res.status(401).json({
      error: `Sign in again to see this URL (a sign-in from the last ${RECENT_SIGN_IN_SECONDS / 60} minutes is needed).`,
      code: 'RECENT_SIGN_IN_REQUIRED',
    });
    return;
  }
  const row = db.getUserKey(prefix, req.user!.uid);
  if (!row) {
    res.status(404).json({ error: 'Key not found or already revoked' });
    return;
  }
  if (!row.key_encrypted || !row.key_iv || !row.key_tag) {
    res.status(404).json({
      error: "This connection was made before URLs were kept. Paste its URL once to save it.",
      code: 'URL_NOT_SAVED',
    });
    return;
  }
  let apiKey: string;
  try {
    apiKey = decrypt({ ciphertext: row.key_encrypted, iv: row.key_iv, tag: row.key_tag }, config.encryptionSecret);
  } catch (err) {
    console.error('Decryption failed:', err);
    res.status(500).json({ error: 'Failed to decrypt the saved key' });
    return;
  }
  if (hashKey(apiKey) !== row.key_hash) {
    res.status(500).json({ error: 'The saved copy does not match this key' });
    return;
  }
  db.logEvent('reveal-url', row.key_prefix, null, req.ip || null);
  res.json({ url: mcpUrl(row.connector_id, apiKey), key_prefix: row.key_prefix });
});

// Save the URL of a connection made before URLs were kept: the pasted key must be this connection's own.
app.put('/api/user/keys/:prefix/url', userAuth, requireVerifiedEmail, limitPerUser(saveUrlLimiter), (req, res) => {
  const prefix = req.params.prefix;
  if (!KEY_PREFIX_PATTERN.test(prefix)) {
    res.status(400).json({ error: 'Invalid key prefix format' });
    return;
  }
  const text = req.body?.url;
  if (typeof text !== 'string' || !text.trim() || text.length > 2000) {
    res.status(400).json({ error: 'url is required: paste the connection\'s MCP URL' });
    return;
  }
  const apiKey = extractApiKey(text);
  if (!apiKey) {
    res.status(400).json({ error: 'No key found: paste the full MCP URL (it contains usr_ and 32 more characters).' });
    return;
  }
  const row = db.getUserKey(prefix, req.user!.uid);
  if (!row) {
    res.status(404).json({ error: 'Key not found or already revoked' });
    return;
  }
  if (hashKey(apiKey) !== row.key_hash) {
    res.status(400).json({ error: 'That URL belongs to another connection, or to a key that was rotated.' });
    return;
  }
  db.saveKeyCopy(row.key_hash, encrypt(apiKey, config.encryptionSecret));
  db.logEvent('save-url', row.key_prefix, null, req.ip || null);
  res.json({ message: 'URL saved. Show URL asks you to sign in again every time.' });
});

// Forget a saved URL: the key keeps working, but the portal can no longer show it.
app.delete('/api/user/keys/:prefix/url', userAuth, (req, res) => {
  const prefix = req.params.prefix;
  if (!KEY_PREFIX_PATTERN.test(prefix)) {
    res.status(400).json({ error: 'Invalid key prefix format' });
    return;
  }
  const row = db.getUserKey(prefix, req.user!.uid);
  if (!row) {
    res.status(404).json({ error: 'Key not found or already revoked' });
    return;
  }
  db.forgetKeyCopy(row.key_hash);
  db.logEvent('forget-url', row.key_prefix, null, req.ip || null);
  res.json({ message: 'Saved URL removed. The key keeps working.' });
});

// Claim a legacy key (no owner) by presenting the full key
app.post('/api/user/claim-key', userAuth, requireVerifiedEmail, (req, res) => {
  const { api_key } = req.body;
  if (!api_key || typeof api_key !== 'string' || !api_key.startsWith('usr_')) {
    res.status(400).json({ error: 'api_key is required and must start with usr_' });
    return;
  }

  const hash = hashKey(api_key);
  const success = db.claimKey(hash, req.user!.uid);
  if (!success) {
    res.status(404).json({ error: 'Key not found, already owned, or revoked' });
    return;
  }

  db.logEvent('claim', keyPrefix(api_key), null, req.ip || null);
  res.json({ message: 'Key claimed successfully' });
});

// ─── Passkeys (our own WebAuthn, signed in through Firebase custom tokens) ───

// The sign-up and sign-in steps are called by the portal only (with the admin key), which passes the
// visitor's address (nginx's X-Real-IP) for rate limiting: every request reaches this service from the
// portal's own address, so an IP limit would otherwise be shared by all visitors.
function isPortalRequest(req: express.Request): boolean {
  const authHeader = req.headers.authorization;
  const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : (req.headers['x-admin-key'] as string | undefined);
  return Boolean(token) && token === config.adminApiKey;
}

function portalOnly(req: express.Request, res: express.Response, next: express.NextFunction): void {
  if (!isPortalRequest(req)) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }
  next();
}

function clientIp(req: express.Request): string {
  const forwarded = isPortalRequest(req) ? req.get('X-Client-IP')?.trim() : undefined;
  return forwarded && forwarded.length <= 64 ? forwarded : req.ip || 'unknown';
}

function limitByClientIp(limiter: RateLimiter) {
  return (req: express.Request, res: express.Response, next: express.NextFunction): void => {
    const result = limiter.check(`ip:${clientIp(req)}`);
    if (!result.allowed) {
      const retryAfterSec = Math.ceil(result.retryAfterMs / 1000);
      res.set('Retry-After', String(retryAfterSec));
      res.status(429).json({ error: 'Too many requests', retry_after_seconds: retryAfterSec });
      return;
    }
    next();
  };
}

// Sign-in finishes in Firebase, so passkeys need it configured.
function requireFirebase(_req: express.Request, res: express.Response, next: express.NextFunction): void {
  if (!isFirebaseConfigured()) {
    res.status(503).json({ error: 'User authentication is not configured' });
    return;
  }
  next();
}

// Passkey errors carry their own status and message; anything else is a 500 without details.
function passkeyRoute(handler: (req: express.Request, res: express.Response) => Promise<void>) {
  return (req: express.Request, res: express.Response): void => {
    handler(req, res).catch((err: unknown) => {
      if (err instanceof PasskeyError) {
        res.status(err.status).json({ error: err.message });
        return;
      }
      console.error('Passkey request failed:', err);
      res.status(500).json({ error: 'The passkey request failed. Try again.' });
    });
  };
}

// Create an account with a passkey (no Google or GitHub). An email is required; it starts unverified
// and the portal has Firebase send the verification link right after the first sign-in.
app.post('/api/passkeys/signup/options', portalOnly, requireFirebase, limitByClientIp(passkeySignupLimiter), passkeyRoute(async (req, res) => {
  const email = normalizeEmail(req.body?.email);
  if (!email) throw new PasskeyError(400, 'Enter a valid email address.');
  if (await emailInUse(email)) {
    throw new PasskeyError(409, 'An account with this email already exists. Sign in with the method you used before (Google, GitHub or a passkey).');
  }
  res.json(await signupOptions(db, config.webauthn, req.body?.display_name, email));
}));

app.post('/api/passkeys/signup/verify', portalOnly, requireFirebase, limitByClientIp(passkeySignupLimiter), passkeyRoute(async (req, res) => {
  const { uid, displayName, email, passkey } = await verifySignup(db, config.webauthn, req.body?.challenge_id, req.body?.response, req.body?.name);
  if (await emailInUse(email)) {
    throw new PasskeyError(409, 'An account with this email already exists. Sign in with the method you used before (Google, GitHub or a passkey).');
  }
  await createPasskeyUser(uid, displayName, email);
  db.createUser(uid, '', displayName ?? null);
  db.savePasskey(passkey);
  db.logEvent('passkey-signup', null, null, clientIp(req));
  res.status(201).json({ custom_token: await createCustomToken(uid), uid });
}));

// Sign in with any passkey saved for this site. expect_uid (signing in again) refuses another account's.
app.post('/api/passkeys/login/options', portalOnly, requireFirebase, limitByClientIp(passkeyLoginLimiter), passkeyRoute(async (_req, res) => {
  res.json(await loginOptions(db, config.webauthn));
}));

app.post('/api/passkeys/login/verify', portalOnly, requireFirebase, limitByClientIp(passkeyLoginLimiter), passkeyRoute(async (req, res) => {
  const expectUid = typeof req.body?.expect_uid === 'string' ? req.body.expect_uid : undefined;
  const { uid } = await verifyLogin(db, config.webauthn, req.body?.challenge_id, req.body?.response, expectUid);
  db.logEvent('passkey-login', null, null, clientIp(req));
  res.json({ custom_token: await createCustomToken(uid), uid });
}));

// Correct the email of a passkey account that hasn't verified it yet (a typo at sign-up). The portal then
// has Firebase send a new verification link.
app.post('/api/user/email', userAuth, limitPerUser(emailChangeLimiter), passkeyRoute(async (req, res) => {
  const uid = req.user!.uid;
  if (!needsEmailVerification(uid, req.user!.emailVerified)) {
    throw new PasskeyError(400, 'Only an unverified email of an account made with a passkey can be changed here.');
  }
  const email = normalizeEmail(req.body?.email);
  if (!email) throw new PasskeyError(400, 'Enter a valid email address.');
  if (email !== req.user!.email && (await emailInUse(email))) {
    throw new PasskeyError(409, 'An account with this email already exists.');
  }
  await setUnverifiedEmail(uid, email);
  db.logEvent('email-change', null, null, req.ip || null);
  res.json({ message: 'Email updated. Check that inbox for the new verification link.' });
}));

// ─── Deleting an account ─────────────────────────────────────

// Whether the signed-in account can be deleted now (shown before anyone types DELETE).
app.get('/api/user/account', userAuth, (req, res) => {
  const user = db.getUser(req.user!.uid);
  res.json({
    deletion: accountDeletion(user),
    subscription_status: user?.subscription_status ?? 'none',
    current_period_end: user?.current_period_end ?? null,
  });
});

// Delete the signed-in account and everything stored for it: its Firebase sign-in, keys (every MCP URL
// stops working), saved credentials, passkeys. Needs confirm: "DELETE" and a sign-in from the last two
// minutes; refused while a subscription is running (a cancelled one counts once it has ended) and for
// admins. Stripe keeps its own billing records.
app.delete('/api/user/account', userAuth, limitPerUser(deleteAccountLimiter), passkeyRoute(async (req, res) => {
  if (req.body?.confirm !== 'DELETE') {
    res.status(400).json({ error: 'Type DELETE to confirm.' });
    return;
  }
  if (!isRecentSignIn(req.user!.authTime)) {
    res.status(401).json({ error: 'Sign in again to delete your account.', code: 'RECENT_SIGN_IN_REQUIRED' });
    return;
  }
  const uid = req.user!.uid;
  const decision = accountDeletion(db.getUser(uid));
  if (!decision.allowed) {
    res.status(409).json({ error: decision.reason, code: decision.code, until: decision.until ?? null });
    return;
  }
  const passkeyIds = db.listPasskeysByUser(uid).map(p => p.credential_id);
  // The sign-in goes first: if that fails, nothing is deleted and the user can try again.
  await deleteFirebaseUser(uid);
  const removed = db.deleteUserData(uid);
  db.logEvent('account-delete', null, null, req.ip || null);
  res.json({ message: 'Account deleted.', removed, passkey_ids: passkeyIds });
}));

// A signed-in user's passkeys: list, add, remove (never the last way to sign in).
app.get('/api/user/passkeys', userAuth, (req, res) => {
  res.json({ passkeys: db.listPasskeysByUser(req.user!.uid).map(describePasskey) });
});

app.post('/api/user/passkeys/options', userAuth, requireVerifiedEmail, limitPerUser(passkeyAddLimiter), passkeyRoute(async (req, res) => {
  const accountName = req.user!.email || db.getUser(req.user!.uid)?.display_name || 'MCP Keys account';
  res.json(await addOptions(db, config.webauthn, req.user!.uid, accountName));
}));

app.post('/api/user/passkeys/verify', userAuth, requireVerifiedEmail, limitPerUser(passkeyAddLimiter), passkeyRoute(async (req, res) => {
  const row = await verifyAdd(db, config.webauthn, req.user!.uid, req.body?.challenge_id, req.body?.response, req.body?.name);
  db.logEvent('passkey-add', null, null, req.ip || null);
  res.status(201).json({ passkey: describePasskey({ ...row, last_used: null }) });
}));

app.delete('/api/user/passkeys/:id', userAuth, requireVerifiedEmail, passkeyRoute(async (req, res) => {
  const uid = req.user!.uid;
  const id = req.params.id;
  const mine = db.listPasskeysByUser(uid);
  if (!mine.some(p => p.credential_id === id)) throw new PasskeyError(404, 'Passkey not found');
  if (!canRemovePasskey(mine.length - 1, await linkedProviderCount(uid))) {
    throw new PasskeyError(400, 'This passkey is your only way to sign in. Link Google or GitHub, or add another passkey first.');
  }
  db.deletePasskey(id, uid);
  db.logEvent('passkey-remove', null, null, req.ip || null);
  res.json({ message: 'Passkey removed.' });
}));

// ─── Admin Routes ─────────────────────────────────────────────

function adminAuth(req: express.Request, res: express.Response, next: express.NextFunction): void {
  const authHeader = req.headers.authorization;
  const headerKey = req.headers['x-admin-key'] as string | undefined;
  const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : headerKey;

  if (!token || token !== config.adminApiKey) {
    res.status(401).json({ error: 'Unauthorized — provide admin key via Authorization: Bearer or x-admin-key header' });
    return;
  }
  next();
}

// List all keys
app.get('/admin/keys', adminAuth, (_req, res) => {
  const keys = db.listKeys();
  res.json({ keys, total: keys.length });
});

// Revoke any key
app.delete('/admin/keys/:prefix', adminAuth, (req, res) => {
  const prefix = req.params.prefix;
  if (!KEY_PREFIX_PATTERN.test(prefix)) {
    res.status(400).json({ error: 'Invalid key prefix format' });
    return;
  }

  const success = db.revoke(prefix);
  if (!success) {
    res.status(404).json({ error: 'Key not found or already revoked' });
    return;
  }
  db.logEvent('revoke', prefix, null, req.ip || null);
  res.json({ message: 'Key revoked successfully' });
});

// Service stats
app.get('/admin/stats', adminAuth, (_req, res) => {
  const stats = db.getStats();
  res.json(stats);
});

// List all users
app.get('/admin/users', adminAuth, (_req, res) => {
  const users = db.listUsers();
  res.json({ users, total: users.length });
});

// Create or update a user (called by portal on Firebase sync)
app.post('/admin/users', adminAuth, (req, res) => {
  const { firebase_uid, email, display_name } = req.body;

  if (!firebase_uid || typeof firebase_uid !== 'string') {
    res.status(400).json({ error: 'firebase_uid is required' });
    return;
  }
  // Accounts made with a passkey have no email address (empty string).
  if (typeof email !== 'string') {
    res.status(400).json({ error: 'email must be a string' });
    return;
  }

  db.createUser(firebase_uid, email, display_name || null);

  // Seed admin flag if UID is in ADMIN_UIDS
  if (config.adminUids.includes(firebase_uid)) {
    db.setUserAdmin(firebase_uid, true);
  }

  const user = db.getUser(firebase_uid);
  res.json({ user });
});

// Update user's Stripe subscription info
app.put('/admin/users/:uid/subscription', adminAuth, (req, res) => {
  const { uid } = req.params;
  const { stripe_customer_id, subscription_status, subscription_id, current_period_end } = req.body;

  if (!stripe_customer_id || !subscription_status) {
    res.status(400).json({ error: 'stripe_customer_id and subscription_status are required' });
    return;
  }

  db.updateUserStripe(uid, stripe_customer_id, subscription_status, subscription_id || null, current_period_end || null);
  // A passkey account has no email until it subscribes: keep the one given to Stripe at checkout.
  const { email } = req.body;
  if (typeof email === 'string' && email.length <= 254 && /^[^\s@]+@[^\s@]+$/.test(email)) {
    db.setUserEmailIfMissing(uid, email);
  }
  res.json({ message: 'Subscription updated' });
});

// Suspend all keys for a user
app.post('/admin/users/:uid/suspend-keys', adminAuth, (req, res) => {
  const count = db.suspendKeysByUser(req.params.uid);
  db.logEvent('suspend-keys', null, null, req.ip || null);
  res.json({ message: `Suspended ${count} key(s)` });
});

// Reactivate all keys for a user
app.post('/admin/users/:uid/reactivate-keys', adminAuth, (req, res) => {
  const count = db.reactivateKeysByUser(req.params.uid);
  db.logEvent('reactivate-keys', null, null, req.ip || null);
  res.json({ message: `Reactivated ${count} key(s)` });
});

// ─── Fallback Handlers ────────────────────────────────────────

app.use((_req, res) => {
  res.status(404).json({ error: 'Not found' });
});

app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  console.error('Unhandled error:', err);
  res.status(500).json({ error: 'Internal server error' });
});

// ─── Start ────────────────────────────────────────────────────

app.listen(config.port, config.host, () => {
  console.log(`MCP Key Service v2.0.0 running on ${config.host}:${config.port}`);
  console.log(`Firebase auth: ${isFirebaseConfigured() ? 'enabled' : 'disabled'}`);
});
