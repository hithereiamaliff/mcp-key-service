import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';

const rootDir = process.cwd();
const port = 19090;
const adminApiKey = 'admin-test-key';
const encryptionSecret = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const nextcloudToken = randomBytes(16).toString('hex');
const ghostToken = randomBytes(16).toString('hex');
const youtubeToken = randomBytes(16).toString('hex');
const zerobounceToken = randomBytes(16).toString('hex');
const plausibleToken = randomBytes(16).toString('hex');
const forgejoToken = randomBytes(16).toString('hex');
const calcomToken = randomBytes(16).toString('hex');
const dataDir = path.join(rootDir, '.tmp-smoke-data');

const child = spawn(
  process.execPath,
  ['dist/server.js'],
  {
    cwd: rootDir,
    env: {
      ...process.env,
      PORT: String(port),
      HOST: '127.0.0.1',
      DATA_DIR: dataDir,
      ADMIN_API_KEY: adminApiKey,
      KEY_ENCRYPTION_SECRET: encryptionSecret,
      INTERNAL_SERVER_TOKENS: `nextcloud:${nextcloudToken},ghost-cms:${ghostToken},youtube:${youtubeToken},zerobounce:${zerobounceToken},plausible:${plausibleToken},forgejo:${forgejoToken},calcom:${calcomToken}`,
      TRUST_PROXY: '0',
    },
    stdio: 'inherit',
  }
);

async function waitForHealth() {
  // Up to 20 s: a cold start (first build, native modules) can take ~5 s on its own
  for (let attempt = 0; attempt < 200; attempt++) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`);
      if (response.ok) {
        return;
      }
    } catch {
      // Retry until the server is up.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  throw new Error('Server did not become healthy in time');
}

async function request(pathname, options = {}) {
  const response = await fetch(`http://127.0.0.1:${port}${pathname}`, options);
  const contentType = response.headers.get('content-type') || '';

  if (contentType.includes('application/json')) {
    return {
      status: response.status,
      body: await response.json(),
      headers: response.headers,
    };
  }

  return {
    status: response.status,
    body: await response.text(),
    headers: response.headers,
  };
}

function buildRegisterBody(label) {
  return JSON.stringify({
    label,
    connector_id: 'nextcloud',
    credentials: {
      nextcloud_host: 'https://cloud.example.com',
      nextcloud_username: 'user',
      nextcloud_password: 'app-pass',
    },
  });
}

async function run() {
  await fs.rm(dataDir, { recursive: true, force: true });
  await waitForHealth();

  // URL fields only accept web URLs (checked directly: every /api/register slot is used below).
  const { CONNECTORS, isServerAllowed, validateCredentials } = await import('../dist/connectors.js');
  const forgejoField = (forgejo_url) => validateCredentials('forgejo', { forgejo_url, forgejo_token: 't' });
  assert.equal(forgejoField('https://git.example.com').valid, true);
  assert.equal(forgejoField('http://git.example.com').valid, true);
  assert.match(forgejoField('file:///etc/passwd').error, /must start with https:\/\//);
  assert.match(forgejoField('javascript:alert(1)').error, /must start with https:\/\//);
  assert.match(forgejoField('not a url').error, /valid URL/);
  assert.equal(forgejoField('  ').valid, false, 'blank after trimming counts as missing');
  assert.deepEqual(forgejoField('  https://git.example.com/ ').credentials, { forgejo_url: 'https://git.example.com/', forgejo_token: 't' });

  // Cal.com connector: API key required, API URL optional (blank = Cal.com Cloud), keys only
  // resolvable by the calcom server, user URLs under /calcom/.
  const calcom = (credentials) => validateCredentials('calcom', credentials);
  assert.equal(calcom({ calcom_api_key: 'cal_test' }).valid, true);
  assert.deepEqual(
    calcom({ calcom_api_url: ' https://cal.example.com/api/v2 ', calcom_api_key: 'cal_test', calcom_access: 'bookings' }).credentials,
    { calcom_api_url: 'https://cal.example.com/api/v2', calcom_api_key: 'cal_test', calcom_access: 'bookings' },
  );
  assert.match(calcom({ calcom_api_url: 'ftp://cal.example.com', calcom_api_key: 'cal_test' }).error, /must start with https:\/\//);
  assert.match(calcom({ calcom_api_url: 'https://cal.example.com/api/v2' }).error, /Missing required field: API Key/);
  assert.equal(isServerAllowed('calcom', 'calcom'), true);
  assert.equal(isServerAllowed('calcom', 'plausible'), false);
  assert.equal(CONNECTORS.calcom.urlPath ?? CONNECTORS.calcom.servers[0], 'calcom');

  // The portal's registration form lists the connector.
  const connectorList = await request('/api/connectors');
  assert.equal(connectorList.status, 200);
  assert.deepEqual(connectorList.body.connectors.calcom.servers, ['calcom']);
  assert.deepEqual(connectorList.body.connectors.calcom.fields.map((field) => field.key), ['calcom_api_url', 'calcom_api_key', 'calcom_access']);

  // Google Search Console connector: a service account key OR all three OAuth values,
  // checked by its cross-field validate hook (which must never reach the portal).
  const gsc = (credentials) => validateCredentials('google-search-console', credentials);
  const serviceAccount = JSON.stringify({ type: 'service_account', client_email: 'bot@p.iam.gserviceaccount.com', private_key: '-----BEGIN PRIVATE KEY-----\\nX\\n-----END PRIVATE KEY-----\\n' });
  assert.equal(gsc({ gsc_service_account_json: serviceAccount }).valid, true);
  assert.equal(gsc({ gsc_service_account_json: Buffer.from(serviceAccount).toString('base64') }).valid, true, 'base64 is accepted too');
  assert.equal(gsc({ gsc_oauth_client_id: 'cid', gsc_oauth_client_secret: 'cs', gsc_oauth_refresh_token: 'rt', gsc_allow_writes: 'yes' }).valid, true);
  assert.match(gsc({}).error, /Service Account JSON Key, or the OAuth/);
  assert.match(gsc({ gsc_oauth_client_id: 'cid', gsc_oauth_refresh_token: 'rt' }).error, /needs all three/);
  assert.match(gsc({ gsc_service_account_json: '{not json' }).error, /not valid JSON/);
  assert.match(gsc({ gsc_service_account_json: '{"installed": {}}' }).error, /must be a service account key/);
  assert.match(gsc({ gsc_service_account_json: '{"type": "service_account"}' }).error, /missing client_email or private_key/);
  assert.equal(isServerAllowed('google-search-console', 'google-search-console'), true);
  assert.equal(CONNECTORS['google-search-console'].urlPath, 'googlesearchconsole');
  assert.equal(connectorList.body.connectors['google-search-console'].validate, undefined);
  assert.deepEqual(
    connectorList.body.connectors['google-search-console'].fields.map((field) => field.key),
    ['gsc_service_account_json', 'gsc_oauth_client_id', 'gsc_oauth_client_secret', 'gsc_oauth_refresh_token', 'gsc_default_site', 'gsc_allow_writes'],
  );

  // Google Play Console connector: a service account key OR all three OAuth values (like
  // Search Console), plus optional settings checked with the MCP server's own rules
  // (package name, numeric developer account ID, Play bulk-reports bucket).
  const play = (credentials) => validateCredentials('google-play-console', credentials);
  const playOAuth = { play_oauth_client_id: 'cid', play_oauth_client_secret: 'cs', play_oauth_refresh_token: 'rt' };
  assert.equal(play({ play_service_account_json: serviceAccount }).valid, true);
  assert.equal(play({ play_service_account_json: Buffer.from(serviceAccount).toString('base64') }).valid, true, 'base64 is accepted too');
  assert.equal(
    play({ play_service_account_json: serviceAccount, play_default_package: 'com.example.app', play_developer_id: '1234567890123456789', play_allow_writes: 'yes' }).valid,
    true,
  );
  assert.equal(play({ ...playOAuth, play_default_package: 'com.example.app', play_allow_writes: 'yes' }).valid, true, 'OAuth instead of a key');
  for (const bucket of ['gs://pubsite_prod_rev_01234567890123456789', 'pubsite_prod_0123456789', 'GS://PUBSITE_PROD_REV_0123/stats/installs/']) {
    assert.equal(play({ play_service_account_json: serviceAccount, play_reports_bucket: bucket }).valid, true, bucket);
  }
  assert.equal(
    play({ play_service_account_json: JSON.stringify({ type: 'authorized_user', client_id: 'c', client_secret: 's', refresh_token: 'r' }) }).valid,
    true,
    'a gcloud authorized_user file is OAuth too',
  );
  assert.match(play({}).error, /Service Account JSON Key, or the OAuth/);
  assert.match(play({ play_oauth_client_id: 'cid', play_oauth_refresh_token: 'rt' }).error, /needs all three/);
  assert.match(play({ play_service_account_json: '{not json' }).error, /not valid JSON/);
  assert.match(play({ play_service_account_json: '{"installed": {}}' }).error, /must be a service account key/);
  assert.match(play({ play_service_account_json: '{"type": "service_account"}' }).error, /missing client_email or private_key/);
  assert.match(play({ play_service_account_json: serviceAccount, play_default_package: 'example' }).error, /Android package name/);
  assert.match(play({ ...playOAuth, play_default_package: 'example' }).error, /Android package name/, 'settings are checked with OAuth too');
  assert.match(play({ play_service_account_json: serviceAccount, play_developer_id: 'acme' }).error, /Developer Account ID/);
  for (const bucket of ['gs://my-company-backups', 'pubsite_prod_', 'https://storage.googleapis.com/pubsite_prod_1']) {
    assert.match(play({ play_service_account_json: serviceAccount, play_reports_bucket: bucket }).error, /Reports Bucket/, bucket);
  }
  assert.equal(isServerAllowed('google-play-console', 'google-play-console'), true);
  assert.equal(isServerAllowed('google-play-console', 'google-search-console'), false);
  assert.equal(CONNECTORS['google-play-console'].urlPath, 'googleplayconsole');
  assert.equal(connectorList.body.connectors['google-play-console'].validate, undefined);
  assert.deepEqual(
    connectorList.body.connectors['google-play-console'].fields.map((field) => field.key),
    [
      'play_service_account_json',
      'play_oauth_client_id',
      'play_oauth_client_secret',
      'play_oauth_refresh_token',
      'play_default_package',
      'play_developer_id',
      'play_reports_bucket',
      'play_allow_writes',
    ],
  );

  // Editing a connection in place (the portal's Edit button): text fields take the value sent, a
  // secret left blank keeps its saved value, clear_fields removes values, and the result must still
  // pass the connector's rules. The edit form is told only whether each secret is saved.
  const { applyCredentialUpdate, describeSavedFields } = await import('../dist/connectors.js');
  const savedPlay = {
    play_oauth_client_id: 'cid',
    play_oauth_client_secret: 'saved-client-secret',
    play_oauth_refresh_token: 'saved-refresh-token',
    play_developer_id: '1234567890123456789',
    play_allow_writes: 'yes',
  };
  const edited = applyCredentialUpdate('google-play-console', savedPlay, {
    play_oauth_client_id: 'cid',
    play_oauth_client_secret: '',
    play_oauth_refresh_token: ' new-refresh-token ',
    play_reports_bucket: 'gs://pubsite_prod_rev_0123456789',
    play_allow_writes: '',
  });
  assert.equal(edited.valid, true, edited.error);
  assert.deepEqual(edited.credentials, {
    play_oauth_client_id: 'cid',
    play_oauth_client_secret: 'saved-client-secret',
    play_oauth_refresh_token: 'new-refresh-token',
    play_developer_id: '1234567890123456789',
    play_reports_bucket: 'gs://pubsite_prod_rev_0123456789',
  });
  assert.match(applyCredentialUpdate('google-play-console', savedPlay, { play_reports_bucket: 'my-bucket' }).error, /Reports Bucket/);
  assert.match(applyCredentialUpdate('google-play-console', savedPlay, { play_oauth_client_id: '' }).error, /needs all three/);
  assert.match(applyCredentialUpdate('google-play-console', savedPlay, { play_secret: 'x' }).error, /has no field "play_secret"/);
  assert.match(applyCredentialUpdate('google-play-console', savedPlay, { play_allow_writes: 1 }).error, /must be a string/);
  const fromKeyFile = { play_service_account_json: serviceAccount, play_developer_id: '1234567890123456789' };
  const switched = applyCredentialUpdate('google-play-console', fromKeyFile, playOAuth, ['play_service_account_json']);
  assert.equal(switched.valid, true, 'switching from a key file to OAuth sign-in');
  assert.equal(switched.credentials.play_service_account_json, undefined);
  assert.match(applyCredentialUpdate('google-play-console', fromKeyFile, {}, ['play_service_account_json']).error, /Service Account JSON Key, or the OAuth/);
  const nextcloudSaved = { nextcloud_host: 'https://cloud.example.com', nextcloud_username: 'user', nextcloud_password: 'app-pass' };
  assert.match(applyCredentialUpdate('nextcloud', nextcloudSaved, {}, ['nextcloud_password']).error, /Missing required field/);
  assert.equal(applyCredentialUpdate('nextcloud', nextcloudSaved, { nextcloud_password: '' }).credentials.nextcloud_password, 'app-pass');
  const described = Object.fromEntries(describeSavedFields('google-play-console', savedPlay).map((field) => [field.key, field]));
  assert.deepEqual([described.play_oauth_refresh_token.saved, described.play_oauth_refresh_token.value], [true, undefined]);
  assert.deepEqual([described.play_service_account_json.saved, described.play_developer_id.value, described.play_reports_bucket.value], [false, '1234567890123456789', '']);
  assert.equal(described.play_reports_bucket.label, 'Reports Bucket (statistics)', 'field definitions come along for the form');
  const describedText = JSON.stringify(describeSavedFields('google-play-console', savedPlay));
  assert.ok(!describedText.includes('saved-client-secret') && !describedText.includes('saved-refresh-token'), 'secrets are never described back');

  // In place: the same key resolves to the new settings; only its owner can reach it by prefix.
  const { KeyDB } = await import('../dist/db.js');
  const { encrypt, decrypt, hashKey, generateApiKey, keyPrefix } = await import('../dist/crypto.js');
  const editDir = path.join(rootDir, '.tmp-smoke-edit');
  await fs.rm(editDir, { recursive: true, force: true });
  const editDb = new KeyDB(editDir);
  try {
    const secret = Buffer.from(encryptionSecret, 'hex');
    editDb.createUser('owner-uid', 'owner@example.com', null);
    editDb.createUser('other-uid', 'other@example.com', null);
    const editKey = generateApiKey();
    const editPrefix = keyPrefix(editKey);
    editDb.registerWithUser(hashKey(editKey), editPrefix, 'Play', 'google-play-console', encrypt(JSON.stringify(savedPlay), secret), 'owner-uid');
    assert.equal(editDb.getUserKey(editPrefix, 'other-uid'), undefined, "another user can't reach the key");
    const editRow = editDb.getUserKey(editPrefix, 'owner-uid');
    assert.equal(editRow.connector_id, 'google-play-console');
    assert.equal(editDb.updateCredentials(editRow.key_hash, 'Play (statistics)', encrypt(JSON.stringify(edited.credentials), secret)), true);
    const resolvedEdit = editDb.resolve(hashKey(editKey), 'google-play-console');
    assert.equal(resolvedEdit.label, 'Play (statistics)');
    assert.deepEqual(
      JSON.parse(decrypt({ ciphertext: resolvedEdit.credentials_encrypted, iv: resolvedEdit.credentials_iv, tag: resolvedEdit.credentials_tag }, secret)),
      edited.credentials,
      'the same usr_ key now resolves to the edited settings',
    );
    assert.equal(editDb.revokeByUser(editPrefix, 'owner-uid'), true);
    assert.equal(editDb.getUserKey(editPrefix, 'owner-uid'), undefined, 'a revoked key cannot be edited');
    assert.equal(editDb.updateCredentials(editRow.key_hash, 'x', encrypt('{}', secret)), false);
  } finally {
    editDb.close();
    await fs.rm(editDir, { recursive: true, force: true });
  }

  // Showing a connection's URL again: helpers, the encrypted copy in the database, and the routes.
  const { extractApiKey, isRecentSignIn, mcpUrl } = await import('../dist/mcp-url.js');
  const sampleKey = 'usr_' + '0123456789abcdef'.repeat(2);
  assert.equal(mcpUrl('google-play-console', sampleKey), `https://mcp.techmavie.digital/googleplayconsole/mcp?api_key=${sampleKey}`);
  assert.equal(extractApiKey(`https://mcp.techmavie.digital/googleplayconsole/mcp/${sampleKey}`), sampleKey);
  assert.equal(extractApiKey(`https://mcp.techmavie.digital/googleplayconsole/mcp?api_key=${sampleKey.toUpperCase().replace('USR_', 'usr_')}`), sampleKey);
  assert.equal(extractApiKey(`  ${sampleKey}  `), sampleKey);
  assert.equal(extractApiKey(`${sampleKey}0`), undefined, 'one character too many is not a key');
  assert.equal(extractApiKey('https://mcp.techmavie.digital/googleplayconsole/mcp'), undefined);
  const nowMs = Date.UTC(2026, 11, 11, 7, 0, 0);
  assert.equal(isRecentSignIn(nowMs / 1000 - 30, nowMs), true);
  assert.equal(isRecentSignIn(nowMs / 1000 - 121, nowMs), false, 'a sign-in more than two minutes old is not enough');
  assert.equal(isRecentSignIn(undefined, nowMs), false);

  const urlDir = path.join(rootDir, '.tmp-smoke-url');
  await fs.rm(urlDir, { recursive: true, force: true });
  const urlDb = new KeyDB(urlDir);
  try {
    const secret = Buffer.from(encryptionSecret, 'hex');
    urlDb.createUser('owner-uid', 'owner@example.com', null);
    const newKey = generateApiKey();
    urlDb.registerWithUser(hashKey(newKey), keyPrefix(newKey), 'New', 'google-play-console', encrypt('{}', secret), 'owner-uid', encrypt(newKey, secret));
    const oldKey = generateApiKey();
    urlDb.registerWithUser(hashKey(oldKey), keyPrefix(oldKey), 'Old', 'google-play-console', encrypt('{}', secret), 'owner-uid');
    const listed = Object.fromEntries(urlDb.listKeysByUser('owner-uid').map((key) => [key.label, key.url_saved]));
    assert.deepEqual(listed, { New: 1, Old: 0 });
    const newRow = urlDb.getUserKey(keyPrefix(newKey), 'owner-uid');
    assert.equal(decrypt({ ciphertext: newRow.key_encrypted, iv: newRow.key_iv, tag: newRow.key_tag }, secret), newKey);
    assert.equal(newRow.key_encrypted.includes(newKey.slice(4)), false, 'the copy is encrypted, not the key itself');
    const oldRow = urlDb.getUserKey(keyPrefix(oldKey), 'owner-uid');
    assert.equal(oldRow.key_encrypted, null, 'keys made before stay hash-only until their URL is pasted once');
    assert.equal(urlDb.saveKeyCopy(oldRow.key_hash, encrypt(oldKey, secret)), true);
    assert.equal(urlDb.forgetKeyCopy(newRow.key_hash), true);
    assert.deepEqual(Object.fromEntries(urlDb.listKeysByUser('owner-uid').map((key) => [key.label, key.url_saved])), { New: 0, Old: 1 });
    assert.ok(urlDb.resolve(hashKey(newKey), 'google-play-console'), 'forgetting the copy leaves the key working');
    const rotatedKey = generateApiKey();
    assert.equal(urlDb.rotate(hashKey(oldKey), hashKey(rotatedKey), keyPrefix(rotatedKey), encrypt(rotatedKey, secret)), true);
    const rotatedRow = urlDb.getUserKey(keyPrefix(rotatedKey), 'owner-uid');
    assert.equal(decrypt({ ciphertext: rotatedRow.key_encrypted, iv: rotatedRow.key_iv, tag: rotatedRow.key_tag }, secret), rotatedKey, 'a rotated key keeps a copy of the new key');
  } finally {
    urlDb.close();
    await fs.rm(urlDir, { recursive: true, force: true });
  }
  for (const [method, suffix] of [['POST', '/url/reveal'], ['PUT', '/url'], ['DELETE', '/url']]) {
    const routeCheck = await request(`/api/user/keys/usr_0123abcd...ef01${suffix}`, { method, headers: { 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(routeCheck.status, 503, `${method} ${suffix} needs a signed-in portal user`);
  }

  // Passkeys (our own WebAuthn). The ceremonies themselves were checked with Chromium's virtual
  // authenticator; here: the stored rows, one-time challenges, and who may call the routes.
  const passkeyModule = await import('../dist/passkeys.js');
  assert.match(passkeyModule.newPasskeyUid(), /^pk_[0-9a-f]{32}$/);
  assert.equal(passkeyModule.passkeyName('  My   iPhone '), 'My iPhone');
  assert.match(passkeyModule.passkeyName(''), /^Passkey added \d{4}-\d{2}-\d{2}$/);
  assert.equal(passkeyModule.canRemovePasskey(0, 0), false, 'never the last way to sign in');
  assert.equal(passkeyModule.canRemovePasskey(1, 0), true);
  assert.equal(passkeyModule.canRemovePasskey(0, 1), true, 'Google or GitHub is still linked');
  // Email at passkey sign-up: required, stored lower case, verified before anything that matters.
  assert.equal(passkeyModule.normalizeEmail('  Aliff@Example.COM '), 'aliff@example.com');
  for (const bad of ['', 'aliff', 'aliff@', '@example.com', 'a b@example.com', `${'a'.repeat(250)}@example.com`, 42]) {
    assert.equal(passkeyModule.normalizeEmail(bad), undefined, String(bad));
  }
  const { needsEmailVerification } = await import('../dist/auth-middleware.js');
  assert.equal(needsEmailVerification('pk_0123', false), true, 'a passkey account must verify its email');
  assert.equal(needsEmailVerification('pk_0123', true), false);
  assert.equal(needsEmailVerification('googleUid123', false), false, 'Google and GitHub accounts are not held back');
  // A database made by the previous version gains the challenges' email column.
  const { default: Database } = await import('better-sqlite3');
  const oldDir = path.join(rootDir, '.tmp-smoke-old-db');
  await fs.rm(oldDir, { recursive: true, force: true });
  await fs.mkdir(oldDir, { recursive: true });
  const oldDb = new Database(path.join(oldDir, 'keys.db'));
  oldDb.exec('CREATE TABLE webauthn_challenges (id TEXT PRIMARY KEY, challenge TEXT NOT NULL, purpose TEXT NOT NULL, user_id TEXT, display_name TEXT, expires_at INTEGER NOT NULL)');
  oldDb.close();
  const migrated = new KeyDB(oldDir);
  migrated.saveChallenge({ id: 'm1', challenge: 'c', purpose: 'signup', user_id: 'pk_x', display_name: null, email: 'x@example.com', expires_at: Date.now() + 60000 });
  assert.equal(migrated.takeChallenge('m1', 'signup').email, 'x@example.com');
  migrated.close();
  await fs.rm(oldDir, { recursive: true, force: true });
  const settings = { rpID: 'mcpkeys.techmavie.digital', rpName: 'MCP Key Service', origins: ['https://mcpkeys.techmavie.digital'] };
  const pkDir = path.join(rootDir, '.tmp-smoke-passkeys');
  await fs.rm(pkDir, { recursive: true, force: true });
  const pkDb = new KeyDB(pkDir);
  try {
    const signup = await passkeyModule.signupOptions(pkDb, settings, 'Aliff', 'aliff@example.com');
    assert.equal(signup.options.rp.id, 'mcpkeys.techmavie.digital');
    assert.equal(signup.options.user.name, 'Aliff');
    const unnamed = await passkeyModule.signupOptions(pkDb, settings, '', 'someone@example.com');
    assert.equal(unnamed.options.user.name, 'someone@example.com', 'without a name the passkey is labelled with the email');
    assert.equal(pkDb.takeChallenge(unnamed.challenge_id, 'signup').email, 'someone@example.com', 'the sign-up remembers its email');
    assert.equal(signup.options.authenticatorSelection.residentKey, 'required');
    assert.equal(signup.options.authenticatorSelection.userVerification, 'required');
    assert.ok(pkDb.takeChallenge(signup.challenge_id, 'login') === undefined, 'a challenge only serves its own step');
    const login = await passkeyModule.loginOptions(pkDb, settings);
    assert.equal(pkDb.takeChallenge(login.challenge_id, 'login').challenge, login.options.challenge);
    assert.equal(pkDb.takeChallenge(login.challenge_id, 'login'), undefined, 'a challenge is used once');
    pkDb.saveChallenge({ id: 'old', challenge: 'c', purpose: 'login', user_id: null, display_name: null, expires_at: Date.now() - 1 });
    assert.equal(pkDb.takeChallenge('old', 'login'), undefined, 'an expired challenge is refused');
    await assert.rejects(passkeyModule.verifyLogin(pkDb, settings, 'unknown', { id: 'x' }), /expired or was already used/);
    pkDb.savePasskey({ credential_id: 'cred-1', user_id: 'pk_owner', public_key: 'AQID', counter: 0, transports: '["internal"]', device_type: 'multiDevice', backed_up: 1, name: 'iPhone', created_at: new Date().toISOString() });
    assert.deepEqual(passkeyModule.describePasskey(pkDb.getPasskey('cred-1')), { id: 'cred-1', name: 'iPhone', created_at: pkDb.getPasskey('cred-1').created_at, last_used: null, synced: true });
    const unknown = await passkeyModule.loginOptions(pkDb, settings);
    await assert.rejects(passkeyModule.verifyLogin(pkDb, settings, unknown.challenge_id, { id: 'not-registered' }), /isn't registered here/);
    const other = await passkeyModule.loginOptions(pkDb, settings);
    await assert.rejects(passkeyModule.verifyLogin(pkDb, settings, other.challenge_id, { id: 'cred-1' }, 'pk_someone_else'), /belongs to another account/);
    const add = await passkeyModule.addOptions(pkDb, settings, 'pk_owner', 'Aliff');
    assert.deepEqual(add.options.excludeCredentials.map((c) => c.id), ['cred-1'], 'a device that has one is not asked again');
    await assert.rejects(passkeyModule.verifyAdd(pkDb, settings, 'pk_intruder', add.challenge_id, {}, 'x'), /expired or was already used/, "another user can't finish someone's request");
    assert.equal(pkDb.deletePasskey('cred-1', 'pk_intruder'), false);
    assert.equal(pkDb.deletePasskey('cred-1', 'pk_owner'), true);
  } finally {
    pkDb.close();
    await fs.rm(pkDir, { recursive: true, force: true });
  }
  // Sign-up and sign-in steps: the portal only (admin key), and only with Firebase configured.
  assert.equal((await request('/api/passkeys/login/options', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 401);
  assert.equal(
    (await request('/api/passkeys/signup/options', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminApiKey}`, 'X-Client-IP': '203.0.113.9' }, body: '{}' })).status,
    503,
  );
  for (const [method, route] of [['GET', '/api/user/passkeys'], ['POST', '/api/user/passkeys/options'], ['DELETE', '/api/user/passkeys/cred-1'], ['POST', '/api/user/email']]) {
    assert.equal((await request(route, { method, headers: { 'Content-Type': 'application/json' }, ...(method === 'GET' ? {} : { body: '{}' }) })).status, 503, `${method} ${route}`);
  }
  // A passkey account has no email; the one given to Stripe at checkout is kept, and a sync without one keeps it.
  const adminJson = { 'Content-Type': 'application/json', Authorization: `Bearer ${adminApiKey}` };
  assert.equal((await request('/admin/users', { method: 'POST', headers: adminJson, body: JSON.stringify({ firebase_uid: 'pk_smoke', email: '' }) })).status, 200);
  assert.equal((await request('/admin/users', { method: 'POST', headers: adminJson, body: JSON.stringify({ firebase_uid: 'pk_smoke2', email: 7 }) })).status, 400);
  assert.equal(
    (await request('/admin/users/pk_smoke/subscription', { method: 'PUT', headers: adminJson, body: JSON.stringify({ stripe_customer_id: 'cus_1', subscription_status: 'active', email: 'buyer@example.com' }) })).status,
    200,
  );
  await request('/admin/users', { method: 'POST', headers: adminJson, body: JSON.stringify({ firebase_uid: 'pk_smoke', email: '' }) });
  const usersAfter = await request('/admin/users', { headers: adminJson });
  assert.equal(usersAfter.body.users.find((u) => u.firebase_uid === 'pk_smoke').email, 'buyer@example.com');

  // Deleting an account: refused while a subscription runs (a cancelled one counts once it has ended)
  // and for admins; otherwise everything stored for the user goes.
  const { accountDeletion } = await import('../dist/account.js');
  const userRow = (status, extra = {}) => ({ firebase_uid: 'u', email: '', display_name: null, stripe_customer_id: null, subscription_status: status, subscription_id: null, current_period_end: '2027-01-11T00:00:00.000Z', is_admin: 0, created_at: '', updated_at: '', ...extra });
  assert.equal(accountDeletion(null).allowed, true, 'no stored user: nothing to keep');
  assert.equal(accountDeletion(userRow('none')).allowed, true);
  assert.equal(accountDeletion(userRow('canceled')).allowed, true, 'an ended subscription');
  for (const running of ['active', 'trialing', 'past_due', 'unpaid', 'incomplete', 'paused']) {
    const decision = accountDeletion(userRow(running));
    assert.equal(decision.allowed, false, running);
    assert.equal(decision.code, 'SUBSCRIPTION_RUNNING');
  }
  assert.match(accountDeletion(userRow('active')).reason, /current period ends on 2027-01-11/, 'cancelled at period end: still active until then');
  assert.equal(accountDeletion(userRow('none', { is_admin: 1 })).code, 'ADMIN');
  const delDir = path.join(rootDir, '.tmp-smoke-delete');
  await fs.rm(delDir, { recursive: true, force: true });
  const delDb = new KeyDB(delDir);
  try {
    const secret = Buffer.from(encryptionSecret, 'hex');
    delDb.createUser('gone', 'gone@example.com', null);
    delDb.createUser('stays', 'stays@example.com', null);
    const goneKey = generateApiKey();
    delDb.registerWithUser(hashKey(goneKey), keyPrefix(goneKey), 'A', 'nextcloud', encrypt('{}', secret), 'gone', encrypt(goneKey, secret));
    const staysKey = generateApiKey();
    delDb.registerWithUser(hashKey(staysKey), keyPrefix(staysKey), 'B', 'nextcloud', encrypt('{}', secret), 'stays');
    delDb.savePasskey({ credential_id: 'gone-pk', user_id: 'gone', public_key: 'AQID', counter: 0, transports: '[]', device_type: null, backed_up: 0, name: 'x', created_at: new Date().toISOString() });
    delDb.saveChallenge({ id: 'gone-ch', challenge: 'c', purpose: 'add', user_id: 'gone', display_name: null, email: null, expires_at: Date.now() + 60000 });
    assert.deepEqual(delDb.deleteUserData('gone'), { keys: 1, passkeys: 1 });
    assert.equal(delDb.getUser('gone'), null);
    assert.equal(delDb.resolve(hashKey(goneKey), 'nextcloud'), null, "a deleted account's URLs stop working");
    assert.equal(delDb.getPasskey('gone-pk'), undefined);
    assert.equal(delDb.takeChallenge('gone-ch', 'add'), undefined);
    assert.ok(delDb.resolve(hashKey(staysKey), 'nextcloud'), 'other accounts are untouched');
    assert.ok(delDb.getUser('stays'));
  } finally {
    delDb.close();
    await fs.rm(delDir, { recursive: true, force: true });
  }
  for (const method of ['GET', 'DELETE']) {
    assert.equal((await request('/api/user/account', { method, headers: { 'Content-Type': 'application/json' }, ...(method === 'GET' ? {} : { body: '{"confirm":"DELETE"}' }) })).status, 503, `${method} /api/user/account needs a signed-in user`);
  }

  // The edit routes need a signed-in portal user (Firebase), like the other /api/user routes.
  assert.equal((await request('/api/user/keys/usr_0123abcd...ef01/settings')).status, 503);
  assert.equal(
    (await request('/api/user/keys/usr_0123abcd...ef01', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status,
    503,
  );

  // App Store Connect connector: a Team API key (Issuer ID, Key ID, .p8 key). The portal's one-line
  // field strips the .p8's line breaks, so every form the MCP server accepts must pass here too.
  const asc = (credentials) => validateCredentials('app-store-connect', credentials);
  const p8 = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const ascKey = { asc_issuer_id: '69a6de7a-1234-47e3-e053-5b8c7c11a4d1', asc_key_id: '2X9R4HXF34', asc_private_key: p8 };
  assert.equal(asc(ascKey).valid, true);
  assert.equal(asc({ ...ascKey, asc_private_key: p8.replace(/\n/g, '') }).valid, true, 'line breaks stripped by the one-line field');
  assert.equal(asc({ ...ascKey, asc_private_key: p8.replace(/\n/g, '\\n') }).valid, true, 'literal \\n escapes');
  assert.equal(asc({ ...ascKey, asc_private_key: Buffer.from(p8).toString('base64') }).valid, true, 'base64 of the whole file');
  assert.equal(asc({ ...ascKey, asc_private_key: p8.replace(/-----[A-Z ]+-----/g, '').replace(/\s+/g, '') }).valid, true, 'bare base64 body');
  assert.equal(
    asc({ ...ascKey, asc_key_id: 'AuthKey_2X9R4HXF34.p8', asc_default_app: 'com.example.app', asc_vendor_number: '85012345', asc_allow_writes: 'yes' }).valid,
    true,
  );
  assert.equal(asc({ ...ascKey, asc_default_app: '1234567890' }).valid, true, 'an Apple ID works as the default app');
  assert.match(asc({}).error, /Missing required field: Issuer ID/);
  assert.match(asc({ ...ascKey, asc_issuer_id: 'not-a-uuid' }).error, /Issuer ID must be a UUID/);
  assert.match(asc({ ...ascKey, asc_key_id: 'ABC' }).error, /Key ID must be 10 letters and digits/);
  assert.match(asc({ ...ascKey, asc_private_key: 'not a key' }).error, /could not be read/);
  const rsaKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  assert.match(asc({ ...ascKey, asc_private_key: rsaKey }).error, /not an App Store Connect API key/);
  assert.match(asc({ ...ascKey, asc_default_app: 'my app' }).error, /Default App/);
  assert.match(asc({ ...ascKey, asc_vendor_number: '12ab' }).error, /Vendor Number/);
  assert.equal(isServerAllowed('app-store-connect', 'app-store-connect'), true);
  assert.equal(isServerAllowed('app-store-connect', 'google-play-console'), false);
  assert.equal(CONNECTORS['app-store-connect'].urlPath, 'appstoreconnect');
  assert.equal(connectorList.body.connectors['app-store-connect'].validate, undefined);
  assert.deepEqual(
    connectorList.body.connectors['app-store-connect'].fields.map((field) => field.key),
    ['asc_issuer_id', 'asc_key_id', 'asc_private_key', 'asc_default_app', 'asc_vendor_number', 'asc_allow_writes'],
  );

  const registerPage = await request('/register', { redirect: 'manual' });
  assert.equal(registerPage.status, 302);
  assert.equal(registerPage.headers.get('location'), 'https://mcpkeys.techmavie.digital');

  const firstRegister = await request('/api/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: buildRegisterBody('Primary key'),
  });
  assert.equal(firstRegister.status, 201);

  const resolved = await request('/internal/resolve', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${nextcloudToken}`,
    },
    body: JSON.stringify({ key: firstRegister.body.api_key }),
  });
  assert.equal(resolved.status, 200);
  assert.equal(resolved.body.connector_id, 'nextcloud');
  assert.equal(resolved.body.credentials.nextcloud_username, 'user');

  // YouTube connector: register + resolve
  const youtubeRegister = await request('/api/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      label: 'YouTube key',
      connector_id: 'youtube',
      credentials: { apiKey: 'yt-test-key-123' },
    }),
  });
  assert.equal(youtubeRegister.status, 201);

  const youtubeResolved = await request('/internal/resolve', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${youtubeToken}`,
    },
    body: JSON.stringify({ key: youtubeRegister.body.api_key }),
  });
  assert.equal(youtubeResolved.status, 200);
  assert.equal(youtubeResolved.body.connector_id, 'youtube');
  assert.equal(youtubeResolved.body.credentials.apiKey, 'yt-test-key-123');

  // ZeroBounce connector: register (with optional region) + resolve
  const zerobounceRegister = await request('/api/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      label: 'ZeroBounce key',
      connector_id: 'zerobounce',
      credentials: { apiKey: 'zb-test-key-123', region: 'us' },
    }),
  });
  assert.equal(zerobounceRegister.status, 201);

  const zerobounceResolved = await request('/internal/resolve', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${zerobounceToken}`,
    },
    body: JSON.stringify({ key: zerobounceRegister.body.api_key, server_id: 'zerobounce' }),
  });
  assert.equal(zerobounceResolved.status, 200);
  assert.equal(zerobounceResolved.body.connector_id, 'zerobounce');
  assert.equal(zerobounceResolved.body.credentials.apiKey, 'zb-test-key-123');
  assert.equal(zerobounceResolved.body.credentials.region, 'us');

  // Another server's token must not be able to read ZeroBounce credentials
  const crossServerResolve = await request('/internal/resolve', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${youtubeToken}`,
    },
    body: JSON.stringify({ key: zerobounceRegister.body.api_key }),
  });
  assert.equal(crossServerResolve.status, 401);

  // Plausible Analytics connector: register + resolve
  const plausibleCredentials = {
    plausible_url: 'https://plausible.example.com',
    plausible_api_key: 'test-plausible-key',
    plausible_sites: 'example.com',
  };
  const plausibleRegister = await request('/api/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      label: 'Plausible key',
      connector_id: 'plausible',
      credentials: plausibleCredentials,
    }),
  });
  assert.equal(plausibleRegister.status, 201);
  assert.match(plausibleRegister.body.usage.url_example, /\/plausibleanalytics\/mcp\?api_key=/);

  const plausibleResolved = await request('/internal/resolve', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${plausibleToken}`,
    },
    body: JSON.stringify({ key: plausibleRegister.body.api_key }),
  });
  assert.equal(plausibleResolved.status, 200);
  assert.equal(plausibleResolved.body.valid, true);
  assert.equal(plausibleResolved.body.connector_id, 'plausible');
  assert.deepEqual(plausibleResolved.body.credentials, plausibleCredentials);

  const spoofedResolve = await request('/internal/resolve', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${ghostToken}`,
    },
    body: JSON.stringify({ key: firstRegister.body.api_key, server_id: 'nextcloud' }),
  });
  assert.equal(spoofedResolve.status, 403);

  const rotated = await request('/api/rotate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ current_api_key: firstRegister.body.api_key }),
  });
  assert.equal(rotated.status, 200);
  assert.ok(rotated.body.new_api_key);

  const oldKeyResolve = await request('/internal/resolve', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${nextcloudToken}`,
    },
    body: JSON.stringify({ key: firstRegister.body.api_key }),
  });
  assert.equal(oldKeyResolve.status, 401);

  const rotatedKeyResolve = await request('/internal/resolve', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${nextcloudToken}`,
    },
    body: JSON.stringify({ key: rotated.body.new_api_key }),
  });
  assert.equal(rotatedKeyResolve.status, 200);

  // Forgejo connector: register + resolve. It doubles as the "Second key" that is revoked
  // below, so it doesn't use up another /api/register slot (5 per hour per IP).
  // Whitespace around values is trimmed before the credentials are stored.
  const forgejoCredentials = { forgejo_url: 'https://git.example.com', forgejo_token: 'test-forgejo-token' };
  const secondRegister = await request('/api/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      label: 'Second key',
      connector_id: 'forgejo',
      credentials: { forgejo_url: ' https://git.example.com ', forgejo_token: ' test-forgejo-token\n' },
    }),
  });
  assert.equal(secondRegister.status, 201);
  assert.match(secondRegister.body.usage.url_example, /\/forgejo\/mcp\?api_key=/);

  const forgejoResolved = await request('/internal/resolve', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${forgejoToken}`,
    },
    body: JSON.stringify({ key: secondRegister.body.api_key, server_id: 'forgejo' }),
  });
  assert.equal(forgejoResolved.status, 200);
  assert.equal(forgejoResolved.body.connector_id, 'forgejo');
  assert.deepEqual(forgejoResolved.body.credentials, forgejoCredentials);

  // Another server's token can't resolve a Forgejo key.
  const forgejoCrossServer = await request('/internal/resolve', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${zerobounceToken}`,
    },
    body: JSON.stringify({ key: secondRegister.body.api_key }),
  });
  assert.equal(forgejoCrossServer.status, 401);

  // Cal.com connector over HTTP, without a registration (every /api/register slot is used): the
  // calcom token is a known internal caller (401 for an unknown key, not 403), and it cannot
  // resolve another connector's key.
  const calcomUnknownKey = await request('/internal/resolve', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${calcomToken}`,
    },
    body: JSON.stringify({ key: 'usr_not_a_registered_key', server_id: 'calcom' }),
  });
  assert.equal(calcomUnknownKey.status, 401);

  const calcomReadsForgejo = await request('/internal/resolve', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${calcomToken}`,
    },
    body: JSON.stringify({ key: secondRegister.body.api_key }),
  });
  assert.equal(calcomReadsForgejo.status, 401);

  const listBeforeRevoke = await request('/admin/keys', {
    headers: { Authorization: `Bearer ${adminApiKey}` },
  });
  assert.equal(listBeforeRevoke.status, 200);
  assert.equal(listBeforeRevoke.body.total, 5); // rotated nextcloud + youtube + zerobounce + plausible + second (forgejo)
  const rotatedKeyMetadata = listBeforeRevoke.body.keys.find((entry) => entry.label === 'Primary key');
  const secondKeyMetadata = listBeforeRevoke.body.keys.find((entry) => entry.label === 'Second key');
  assert.ok(rotatedKeyMetadata);
  assert.ok(secondKeyMetadata);
  assert.equal(rotatedKeyMetadata.url_saved, 1, 'a rotated key keeps a copy, so its URL can be shown again');
  assert.equal(secondKeyMetadata.url_saved, 1, 'a new key keeps a copy');

  const revoke = await request(`/admin/keys/${encodeURIComponent(secondKeyMetadata.key_prefix)}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${adminApiKey}` },
  });
  assert.equal(revoke.status, 200);

  const listAfterRevoke = await request('/admin/keys', {
    headers: { Authorization: `Bearer ${adminApiKey}` },
  });
  assert.equal(listAfterRevoke.status, 200);
  assert.equal(listAfterRevoke.body.total, 4);
  assert.ok(listAfterRevoke.body.keys.some((entry) => entry.key_prefix === rotatedKeyMetadata.key_prefix));

  // /api/register allows 5 requests per hour per IP. All five were used above (nextcloud,
  // youtube, zerobounce, plausible, second key), so the next one is limited, even with a
  // different X-Forwarded-For (TRUST_PROXY=0 means it must be ignored).
  for (let attempt = 0; attempt < 2; attempt++) {
    const rateLimitedCandidate = await request('/api/register', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-For': `198.51.100.${attempt}`,
      },
      body: buildRegisterBody(`Rate test ${attempt}`),
    });

    assert.equal(rateLimitedCandidate.status, 429);
  }

  const stats = await request('/admin/stats', {
    headers: { Authorization: `Bearer ${adminApiKey}` },
  });
  assert.equal(stats.status, 200);
  assert.equal(stats.body.totalKeys, 4); // active: rotated nextcloud, youtube, zerobounce, plausible
}

try {
  await run();
} finally {
  if (child.exitCode === null) {
    child.kill('SIGTERM');
    await new Promise((resolve) => child.once('exit', resolve));
  }
  await fs.rm(dataDir, { recursive: true, force: true });
}
