import Database from 'better-sqlite3';
import path from 'path';
import fs from 'fs';
import { isServerAllowed } from './connectors.js';

export interface KeyRow {
  key_hash: string;
  key_prefix: string;
  label: string;
  connector_id: string;
  credentials_encrypted: string;
  credentials_iv: string;
  credentials_tag: string;
  created_at: string;
  last_used: string | null;
  usage_count: number;
  revoked: number;
  user_id: string | null;
  status: string;
  // An encrypted copy of the key, so its owner can see the MCP URL again (null for keys made before)
  key_encrypted: string | null;
  key_iv: string | null;
  key_tag: string | null;
}

type EncryptedCopy = { ciphertext: string; iv: string; tag: string };

export interface KeyMetadata {
  key_prefix: string;
  label: string;
  connector_id: string;
  created_at: string;
  last_used: string | null;
  usage_count: number;
  user_id: string | null;
  status: string;
  // 1 when the portal can show this key's MCP URL again
  url_saved: number;
}

export interface PasskeyRow {
  credential_id: string;       // base64url
  user_id: string;             // Firebase uid
  public_key: string;          // base64url COSE public key (no secret is stored)
  counter: number;
  transports: string | null;   // JSON array
  device_type: string | null;  // singleDevice | multiDevice
  backed_up: number;           // 1 when the passkey syncs (iCloud Keychain, Google Password Manager...)
  name: string;
  created_at: string;
  last_used: string | null;
}

export interface ChallengeRow {
  id: string;
  challenge: string;
  purpose: string;             // signup | login | add
  user_id: string | null;
  display_name: string | null;
  email: string | null;        // sign-up: the email the new account starts with
  expires_at: number;          // ms since 1970
}

export interface UserRow {
  firebase_uid: string;
  email: string;
  display_name: string | null;
  stripe_customer_id: string | null;
  subscription_status: string;
  subscription_id: string | null;
  current_period_end: string | null;
  is_admin: number;
  created_at: string;
  updated_at: string;
}

export class KeyDB {
  private db: Database.Database;

  constructor(dataDir: string) {
    fs.mkdirSync(dataDir, { recursive: true });
    const dbPath = path.join(dataDir, 'keys.db');
    this.db = new Database(dbPath);

    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = ON');

    this.initTables();
    this.migrate();
  }

  private initTables(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS keys (
        key_hash TEXT PRIMARY KEY,
        key_prefix TEXT NOT NULL,
        label TEXT NOT NULL,
        connector_id TEXT NOT NULL,
        credentials_encrypted TEXT NOT NULL,
        credentials_iv TEXT NOT NULL,
        credentials_tag TEXT NOT NULL,
        created_at TEXT NOT NULL,
        last_used TEXT,
        usage_count INTEGER DEFAULT 0,
        revoked INTEGER DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS audit_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event TEXT NOT NULL,
        key_prefix TEXT,
        server_id TEXT,
        ip TEXT,
        timestamp TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS passkeys (
        credential_id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        public_key TEXT NOT NULL,
        counter INTEGER NOT NULL DEFAULT 0,
        transports TEXT,
        device_type TEXT,
        backed_up INTEGER NOT NULL DEFAULT 0,
        name TEXT NOT NULL,
        created_at TEXT NOT NULL,
        last_used TEXT
      );

      CREATE TABLE IF NOT EXISTS webauthn_challenges (
        id TEXT PRIMARY KEY,
        challenge TEXT NOT NULL,
        purpose TEXT NOT NULL,
        user_id TEXT,
        display_name TEXT,
        email TEXT,
        expires_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS users (
        firebase_uid TEXT PRIMARY KEY,
        email TEXT NOT NULL,
        display_name TEXT,
        stripe_customer_id TEXT UNIQUE,
        subscription_status TEXT DEFAULT 'none',
        subscription_id TEXT,
        current_period_end TEXT,
        is_admin INTEGER DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
  }

  // Safe migration: check column existence before ALTER TABLE
  private migrate(): void {
    const cols = this.db.pragma('table_info(keys)') as { name: string }[];
    const colNames = new Set(cols.map(c => c.name));

    if (!colNames.has('user_id')) {
      this.db.exec("ALTER TABLE keys ADD COLUMN user_id TEXT REFERENCES users(firebase_uid)");
    }
    if (!colNames.has('status')) {
      this.db.exec("ALTER TABLE keys ADD COLUMN status TEXT DEFAULT 'active'");
    }
    // An encrypted copy of each key (same AES-256-GCM secret as the credentials), so its owner can see
    // the MCP URL again after signing in again. Keys made before this column stay hash-only.
    for (const column of ['key_encrypted', 'key_iv', 'key_tag']) {
      if (!colNames.has(column)) this.db.exec(`ALTER TABLE keys ADD COLUMN ${column} TEXT`);
    }

    const challengeCols = new Set((this.db.pragma('table_info(webauthn_challenges)') as { name: string }[]).map(c => c.name));
    if (!challengeCols.has('email')) {
      this.db.exec('ALTER TABLE webauthn_challenges ADD COLUMN email TEXT');
    }

    // Ensure indices exist
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_passkeys_user_id ON passkeys(user_id);
      CREATE INDEX IF NOT EXISTS idx_keys_user_id ON keys(user_id);
      CREATE INDEX IF NOT EXISTS idx_keys_status ON keys(status);
    `);
  }

  // ─── Key Operations ─────────────────────────────────────────

  // Store a new key entry (legacy: no user_id)
  register(
    keyHash: string,
    keyPrefix: string,
    label: string,
    connectorId: string,
    encryptedData: { ciphertext: string; iv: string; tag: string },
    keyCopy?: EncryptedCopy
  ): void {
    this.db.prepare(`
      INSERT INTO keys (key_hash, key_prefix, label, connector_id,
        credentials_encrypted, credentials_iv, credentials_tag, created_at, status,
        key_encrypted, key_iv, key_tag)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)
    `).run(
      keyHash, keyPrefix, label, connectorId,
      encryptedData.ciphertext, encryptedData.iv, encryptedData.tag,
      new Date().toISOString(),
      keyCopy?.ciphertext ?? null, keyCopy?.iv ?? null, keyCopy?.tag ?? null
    );
  }

  // Store a new key entry with user ownership
  registerWithUser(
    keyHash: string,
    keyPrefix: string,
    label: string,
    connectorId: string,
    encryptedData: { ciphertext: string; iv: string; tag: string },
    userId: string,
    keyCopy?: EncryptedCopy
  ): void {
    this.db.prepare(`
      INSERT INTO keys (key_hash, key_prefix, label, connector_id,
        credentials_encrypted, credentials_iv, credentials_tag, created_at, user_id, status,
        key_encrypted, key_iv, key_tag)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)
    `).run(
      keyHash, keyPrefix, label, connectorId,
      encryptedData.ciphertext, encryptedData.iv, encryptedData.tag,
      new Date().toISOString(), userId,
      keyCopy?.ciphertext ?? null, keyCopy?.iv ?? null, keyCopy?.tag ?? null
    );
  }

  // Look up a key by hash, check server access and status, update usage stats
  resolve(
    keyHash: string,
    serverId: string
  ): {
    credentials_encrypted: string;
    credentials_iv: string;
    credentials_tag: string;
    connector_id: string;
    label: string;
  } | null {
    const row = this.db.prepare(
      "SELECT * FROM keys WHERE key_hash = ? AND revoked = 0 AND (status = 'active' OR status IS NULL)"
    ).get(keyHash) as KeyRow | undefined;

    if (!row) return null;

    if (!isServerAllowed(row.connector_id, serverId)) {
      return null;
    }

    this.db.prepare(
      'UPDATE keys SET last_used = ?, usage_count = usage_count + 1 WHERE key_hash = ?'
    ).run(new Date().toISOString(), keyHash);

    return {
      credentials_encrypted: row.credentials_encrypted,
      credentials_iv: row.credentials_iv,
      credentials_tag: row.credentials_tag,
      connector_id: row.connector_id,
      label: row.label,
    };
  }

  // Rotate: create new key entry with same credentials, revoke old
  rotate(
    oldKeyHash: string,
    newKeyHash: string,
    newKeyPrefix: string,
    newKeyCopy?: EncryptedCopy
  ): boolean {
    const row = this.db.prepare(
      'SELECT * FROM keys WHERE key_hash = ? AND revoked = 0'
    ).get(oldKeyHash) as KeyRow | undefined;

    if (!row) return false;

    const txn = this.db.transaction(() => {
      this.db.prepare(`
        INSERT INTO keys (key_hash, key_prefix, label, connector_id,
          credentials_encrypted, credentials_iv, credentials_tag, created_at, user_id, status,
          key_encrypted, key_iv, key_tag)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        newKeyHash, newKeyPrefix, row.label, row.connector_id,
        row.credentials_encrypted, row.credentials_iv, row.credentials_tag,
        new Date().toISOString(), row.user_id, row.status || 'active',
        newKeyCopy?.ciphertext ?? null, newKeyCopy?.iv ?? null, newKeyCopy?.tag ?? null
      );
      this.db.prepare('UPDATE keys SET revoked = 1 WHERE key_hash = ?').run(oldKeyHash);
    });

    txn();
    return true;
  }

  // A user's own active (not revoked) key by its display prefix, with its encrypted credentials.
  // Undefined unless exactly one key matches, so an edit can never reach the wrong key.
  getUserKey(prefix: string, userId: string): KeyRow | undefined {
    const rows = this.db.prepare(
      'SELECT * FROM keys WHERE key_prefix = ? AND user_id = ? AND revoked = 0'
    ).all(prefix, userId) as KeyRow[];
    return rows.length === 1 ? rows[0] : undefined;
  }

  // Replace a key's label and credentials in place. The key itself, and so every MCP client URL
  // that uses it, stays the same.
  updateCredentials(
    keyHash: string,
    label: string,
    encryptedData: { ciphertext: string; iv: string; tag: string }
  ): boolean {
    const result = this.db.prepare(`
      UPDATE keys SET label = ?, credentials_encrypted = ?, credentials_iv = ?, credentials_tag = ?
      WHERE key_hash = ? AND revoked = 0
    `).run(label, encryptedData.ciphertext, encryptedData.iv, encryptedData.tag, keyHash);
    return result.changes === 1;
  }

  // Keep an encrypted copy of a key made before copies were kept (the caller checked it is this key).
  saveKeyCopy(keyHash: string, keyCopy: EncryptedCopy): boolean {
    const result = this.db.prepare(
      'UPDATE keys SET key_encrypted = ?, key_iv = ?, key_tag = ? WHERE key_hash = ? AND revoked = 0'
    ).run(keyCopy.ciphertext, keyCopy.iv, keyCopy.tag, keyHash);
    return result.changes === 1;
  }

  // Forget a key's copy: the key keeps working, but its URL can no longer be shown.
  forgetKeyCopy(keyHash: string): boolean {
    const result = this.db.prepare(
      'UPDATE keys SET key_encrypted = NULL, key_iv = NULL, key_tag = NULL WHERE key_hash = ? AND revoked = 0'
    ).run(keyHash);
    return result.changes === 1;
  }

  // Get a key's owner (for ownership verification)
  getKeyOwner(keyHash: string): string | null {
    const row = this.db.prepare(
      'SELECT user_id FROM keys WHERE key_hash = ? AND revoked = 0'
    ).get(keyHash) as { user_id: string | null } | undefined;
    return row?.user_id ?? null;
  }

  // List all active keys (metadata only, no credentials)
  listKeys(): KeyMetadata[] {
    return this.db.prepare(
      'SELECT key_prefix, label, connector_id, created_at, last_used, usage_count, user_id, status, (key_encrypted IS NOT NULL) AS url_saved FROM keys WHERE revoked = 0 ORDER BY created_at DESC'
    ).all() as KeyMetadata[];
  }

  // List keys belonging to a specific user
  listKeysByUser(userId: string): KeyMetadata[] {
    return this.db.prepare(
      'SELECT key_prefix, label, connector_id, created_at, last_used, usage_count, user_id, status, (key_encrypted IS NOT NULL) AS url_saved FROM keys WHERE user_id = ? AND revoked = 0 ORDER BY created_at DESC'
    ).all(userId) as KeyMetadata[];
  }

  // Count keys that are still usable by the user
  countUsableKeysByUser(userId: string): number {
    const row = this.db.prepare(
      "SELECT COUNT(*) as count FROM keys WHERE user_id = ? AND revoked = 0 AND (status = 'active' OR status IS NULL)"
    ).get(userId) as { count: number };
    return row.count;
  }

  // Revoke a key by exact prefix match
  revoke(prefix: string): boolean {
    const result = this.db.prepare(
      'UPDATE keys SET revoked = 1 WHERE key_prefix = ? AND revoked = 0'
    ).run(prefix);
    return result.changes > 0;
  }

  // Revoke a key by prefix, but only if owned by this user
  revokeByUser(prefix: string, userId: string): boolean {
    const result = this.db.prepare(
      'UPDATE keys SET revoked = 1 WHERE key_prefix = ? AND user_id = ? AND revoked = 0'
    ).run(prefix, userId);
    return result.changes > 0;
  }

  // Claim a legacy key (set user_id on a key that has no owner)
  claimKey(keyHash: string, userId: string): boolean {
    const result = this.db.prepare(
      'UPDATE keys SET user_id = ? WHERE key_hash = ? AND user_id IS NULL AND revoked = 0'
    ).run(userId, keyHash);
    return result.changes > 0;
  }

  // Suspend all keys for a user (subscription lapsed)
  suspendKeysByUser(userId: string): number {
    const result = this.db.prepare(
      "UPDATE keys SET status = 'suspended' WHERE user_id = ? AND revoked = 0 AND status = 'active'"
    ).run(userId);
    return result.changes;
  }

  // Reactivate all keys for a user (subscription restored)
  reactivateKeysByUser(userId: string): number {
    const result = this.db.prepare(
      "UPDATE keys SET status = 'active' WHERE user_id = ? AND revoked = 0 AND status = 'suspended'"
    ).run(userId);
    return result.changes;
  }

  // Service stats
  getStats(): {
    totalKeys: number;
    totalRevoked: number;
    totalValidations: number;
    totalUsers: number;
    byConnector: Record<string, number>;
  } {
    const totalKeys = (this.db.prepare('SELECT COUNT(*) as count FROM keys WHERE revoked = 0').get() as { count: number }).count;
    const totalRevoked = (this.db.prepare('SELECT COUNT(*) as count FROM keys WHERE revoked = 1').get() as { count: number }).count;
    const totalValidations = (this.db.prepare('SELECT COALESCE(SUM(usage_count), 0) as total FROM keys').get() as { total: number }).total;
    const totalUsers = (this.db.prepare('SELECT COUNT(*) as count FROM users').get() as { count: number }).count;

    const connectorRows = this.db.prepare(
      'SELECT connector_id, COUNT(*) as count FROM keys WHERE revoked = 0 GROUP BY connector_id'
    ).all() as { connector_id: string; count: number }[];

    const byConnector: Record<string, number> = {};
    for (const row of connectorRows) {
      byConnector[row.connector_id] = row.count;
    }

    return { totalKeys, totalRevoked, totalValidations, totalUsers, byConnector };
  }

  // ─── User Operations ────────────────────────────────────────

  createUser(uid: string, email: string, displayName: string | null): void {
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO users (firebase_uid, email, display_name, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(firebase_uid) DO UPDATE SET
        email = CASE WHEN excluded.email != '' THEN excluded.email ELSE users.email END,
        display_name = excluded.display_name,
        updated_at = excluded.updated_at
    `).run(uid, email, displayName, now, now);
  }

  // Record an email for an account that has none (a passkey account that subscribed through Stripe).
  setUserEmailIfMissing(uid: string, email: string): boolean {
    const result = this.db.prepare(
      "UPDATE users SET email = ?, updated_at = ? WHERE firebase_uid = ? AND (email IS NULL OR email = '')"
    ).run(email, new Date().toISOString(), uid);
    return result.changes === 1;
  }

  getUser(uid: string): UserRow | null {
    return (this.db.prepare('SELECT * FROM users WHERE firebase_uid = ?').get(uid) as UserRow) || null;
  }

  getUserByStripeCustomer(stripeCustomerId: string): UserRow | null {
    return (this.db.prepare('SELECT * FROM users WHERE stripe_customer_id = ?').get(stripeCustomerId) as UserRow) || null;
  }

  updateUserStripe(
    uid: string,
    stripeCustomerId: string,
    subscriptionStatus: string,
    subscriptionId: string | null,
    currentPeriodEnd: string | null
  ): void {
    this.db.prepare(`
      UPDATE users SET
        stripe_customer_id = ?,
        subscription_status = ?,
        subscription_id = ?,
        current_period_end = ?,
        updated_at = ?
      WHERE firebase_uid = ?
    `).run(stripeCustomerId, subscriptionStatus, subscriptionId, currentPeriodEnd, new Date().toISOString(), uid);
  }

  setUserAdmin(uid: string, isAdmin: boolean): void {
    this.db.prepare('UPDATE users SET is_admin = ?, updated_at = ? WHERE firebase_uid = ?')
      .run(isAdmin ? 1 : 0, new Date().toISOString(), uid);
  }

  listUsers(): UserRow[] {
    return this.db.prepare('SELECT * FROM users ORDER BY created_at DESC').all() as UserRow[];
  }

  // ─── Passkeys ───────────────────────────────────────────────

  savePasskey(row: Omit<PasskeyRow, 'last_used'>): void {
    this.db.prepare(`
      INSERT INTO passkeys (credential_id, user_id, public_key, counter, transports, device_type, backed_up, name, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(row.credential_id, row.user_id, row.public_key, row.counter, row.transports, row.device_type, row.backed_up, row.name, row.created_at);
  }

  getPasskey(credentialId: string): PasskeyRow | undefined {
    return this.db.prepare('SELECT * FROM passkeys WHERE credential_id = ?').get(credentialId) as PasskeyRow | undefined;
  }

  listPasskeysByUser(userId: string): PasskeyRow[] {
    return this.db.prepare('SELECT * FROM passkeys WHERE user_id = ? ORDER BY created_at').all(userId) as PasskeyRow[];
  }

  updatePasskeyUsage(credentialId: string, counter: number, backedUp: boolean): void {
    this.db.prepare('UPDATE passkeys SET counter = ?, backed_up = ?, last_used = ? WHERE credential_id = ?')
      .run(counter, backedUp ? 1 : 0, new Date().toISOString(), credentialId);
  }

  deletePasskey(credentialId: string, userId: string): boolean {
    const result = this.db.prepare('DELETE FROM passkeys WHERE credential_id = ? AND user_id = ?').run(credentialId, userId);
    return result.changes === 1;
  }

  // A WebAuthn challenge, kept for a few minutes and usable once.
  saveChallenge(row: ChallengeRow): void {
    this.db.prepare('DELETE FROM webauthn_challenges WHERE expires_at < ?').run(Date.now());
    this.db.prepare(
      'INSERT INTO webauthn_challenges (id, challenge, purpose, user_id, display_name, email, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ).run(row.id, row.challenge, row.purpose, row.user_id, row.display_name, row.email, row.expires_at);
  }

  // Take (and delete) a challenge: undefined when unknown, used, expired or meant for another step.
  takeChallenge(id: string, purpose: string): ChallengeRow | undefined {
    const take = this.db.transaction(() => {
      const row = this.db.prepare('SELECT * FROM webauthn_challenges WHERE id = ?').get(id) as ChallengeRow | undefined;
      if (row) this.db.prepare('DELETE FROM webauthn_challenges WHERE id = ?').run(id);
      return row;
    });
    const row = take();
    if (!row || row.purpose !== purpose || row.expires_at < Date.now()) return undefined;
    return row;
  }

  // Delete everything stored for a user: keys (with their encrypted credentials and key copies),
  // passkeys, pending challenges and the user row. Audit entries name no user and stay.
  deleteUserData(userId: string): { keys: number; passkeys: number } {
    const run = this.db.transaction(() => {
      const keys = this.db.prepare('DELETE FROM keys WHERE user_id = ?').run(userId).changes;
      const passkeys = this.db.prepare('DELETE FROM passkeys WHERE user_id = ?').run(userId).changes;
      this.db.prepare('DELETE FROM webauthn_challenges WHERE user_id = ?').run(userId);
      this.db.prepare('DELETE FROM users WHERE firebase_uid = ?').run(userId);
      return { keys, passkeys };
    });
    return run();
  }

  // ─── Audit ──────────────────────────────────────────────────

  logEvent(event: string, keyPrefix: string | null, serverId: string | null, ip: string | null): void {
    this.db.prepare(
      'INSERT INTO audit_log (event, key_prefix, server_id, ip, timestamp) VALUES (?, ?, ?, ?, ?)'
    ).run(event, keyPrefix, serverId, ip, new Date().toISOString());
  }

  close(): void {
    this.db.close();
  }
}
