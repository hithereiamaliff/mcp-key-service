import { createPrivateKey } from 'node:crypto';

export interface ConnectorField {
  key: string;
  label: string;
  type: 'text' | 'url' | 'password';
  required: boolean;
  placeholder?: string;
  helpText?: string;
}

export interface Connector {
  label: string;
  fields: ConnectorField[];
  servers: string[]; // which MCP server IDs can resolve these credentials
  urlPath?: string;  // nginx path segment (defaults to servers[0] if omitted)
  // Optional extra check run after the per-field checks, for rules that span
  // fields (e.g. "either this field or those three"). Returns an error message,
  // or undefined when the credentials are fine. Never sent to the portal.
  validate?: (credentials: Record<string, unknown>) => string | undefined;
}

// Google Search Console: a service account key, or all three OAuth values.
function validateGoogleSearchConsole(credentials: Record<string, unknown>): string | undefined {
  const value = (key: string) => (typeof credentials[key] === 'string' ? (credentials[key] as string) : '');
  const json = value('gsc_service_account_json');
  const oauth = ['gsc_oauth_client_id', 'gsc_oauth_client_secret', 'gsc_oauth_refresh_token'].filter((key) => value(key));

  if (!json && oauth.length === 0) {
    return 'Enter a Service Account JSON Key, or the OAuth Client ID, Client Secret and Refresh Token.';
  }
  if (!json && oauth.length < 3) {
    return 'OAuth sign-in needs all three: Client ID, Client Secret and Refresh Token.';
  }
  if (json) {
    // The MCP server also accepts base64-encoded JSON (handy for env vars).
    const text = json.startsWith('{') ? json : Buffer.from(json, 'base64').toString('utf8').trim();
    let data: Record<string, unknown>;
    try {
      data = JSON.parse(text);
    } catch {
      return 'The Service Account JSON Key is not valid JSON. Paste the whole contents of the .json key file.';
    }
    if (data?.type === 'service_account') {
      if (!data.client_email || !data.private_key) return 'The Service Account JSON Key is missing client_email or private_key.';
    } else if (data?.type !== 'authorized_user') {
      return 'The Service Account JSON Key must be a service account key file ("type": "service_account").';
    }
  }
  return undefined;
}

// Google Play Console: a service account key (invited in Play Console → Users and permissions)
// or all three OAuth values (your own Google account), plus optional settings checked with the
// same rules the MCP server uses.
function validateGooglePlayConsole(credentials: Record<string, unknown>): string | undefined {
  const value = (key: string) => (typeof credentials[key] === 'string' ? (credentials[key] as string) : '');
  const json = value('play_service_account_json');
  const oauth = ['play_oauth_client_id', 'play_oauth_client_secret', 'play_oauth_refresh_token'].filter((key) => value(key));

  if (!json && oauth.length === 0) {
    return 'Enter a Service Account JSON Key, or the OAuth Client ID, Client Secret and Refresh Token.';
  }
  if (!json && oauth.length < 3) {
    return 'OAuth sign-in needs all three: Client ID, Client Secret and Refresh Token.';
  }
  if (json) {
    // The MCP server also accepts base64-encoded JSON (handy for env vars).
    const text = json.startsWith('{') ? json : Buffer.from(json, 'base64').toString('utf8').trim();
    let data: Record<string, unknown>;
    try {
      data = JSON.parse(text);
    } catch {
      return 'The Service Account JSON Key is not valid JSON. Paste the whole contents of the .json key file.';
    }
    if (data?.type === 'service_account') {
      if (!data.client_email || !data.private_key) return 'The Service Account JSON Key is missing client_email or private_key.';
    } else if (data?.type !== 'authorized_user') {
      // The MCP server also reads a gcloud "authorized_user" file (an OAuth client plus refresh token).
      return 'The Service Account JSON Key must be a service account key file ("type": "service_account").';
    }
  }

  const pkg = value('play_default_package');
  if (pkg && !/^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)+$/.test(pkg)) {
    return 'The Default App must be an Android package name, e.g. com.example.app.';
  }
  const developerId = value('play_developer_id');
  if (developerId && !/^\d{5,25}$/.test(developerId)) {
    return 'The Developer Account ID must be the number in your Play Console URL (play.google.com/console/developers/<number>).';
  }
  // Same rule as the MCP server (reportsBucketName in src/google/reports.ts): only Play's own bulk-reports buckets.
  const bucket = value('play_reports_bucket').trim();
  if (bucket) {
    const name = bucket.replace(/^gs:\/\//i, '').split('/')[0].toLowerCase();
    if (!/^pubsite_prod_[a-z0-9_]{1,49}$/.test(name)) {
      return (
        'The Reports Bucket must be the bucket of your Play bulk reports, gs://pubsite_prod_... (Play Console → Manage ' +
        'account → Play apps reports → Statistics → Copy Cloud Storage URI).'
      );
    }
  }
  return undefined;
}

// App Store Connect: rebuild a .p8 key the same way the MCP server does (normalizePrivateKey in
// mcp-appstoreconnect/src/apple/auth.ts), so the portal accepts exactly what the server can use:
// line breaks removed by the one-line field, spaces or "\n" escapes instead of line breaks,
// base64 of the whole file, or only the base64 body.
function rebuildAppStoreKey(text: string): string {
  const cleaned = text.replace(/\\r/g, '').replace(/\\n/g, '\n').replace(/\r\n?/g, '\n').trim();
  const armoured = /-----BEGIN ([A-Z0-9 ]+)-----([\s\S]*?)-----END \1-----/.exec(cleaned);
  if (armoured) {
    const lines = armoured[2].replace(/\s+/g, '').match(/.{1,64}/g) ?? [];
    return `-----BEGIN ${armoured[1]}-----\n${lines.join('\n')}\n-----END ${armoured[1]}-----\n`;
  }
  const compact = cleaned.replace(/\s+/g, '');
  if (/^[A-Za-z0-9+/=_-]+$/.test(compact)) {
    // base64 of the whole file? Then the decoded text has the BEGIN line.
    const decoded = Buffer.from(compact, 'base64').toString('utf8');
    if (decoded.includes('-----BEGIN ')) return rebuildAppStoreKey(decoded);
    // Otherwise treat it as the bare base64 body of a PKCS#8 key (what a .p8 holds).
    const lines = compact.match(/.{1,64}/g) ?? [];
    return `-----BEGIN PRIVATE KEY-----\n${lines.join('\n')}\n-----END PRIVATE KEY-----\n`;
  }
  return cleaned;
}

// App Store Connect: a Team API key (Issuer ID + Key ID + .p8 private key), plus optional
// settings checked with the same rules the MCP server uses.
function validateAppStoreConnect(credentials: Record<string, unknown>): string | undefined {
  const value = (key: string) => (typeof credentials[key] === 'string' ? (credentials[key] as string) : '');
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value('asc_issuer_id'))) {
    return 'The Issuer ID must be a UUID such as 69a6de7a-1234-47e3-e053-5b8c7c11a4d1 (shown above the keys table).';
  }
  // People sometimes paste the file name (AuthKey_2X9R4HXF34.p8) as the Key ID; the server accepts that too.
  const keyId = value('asc_key_id').replace(/^AuthKey_/i, '').replace(/\.p8$/i, '');
  if (!/^[A-Z0-9]{10}$/i.test(keyId)) return 'The Key ID must be 10 letters and digits, such as 2X9R4HXF34.';
  try {
    const key = createPrivateKey(rebuildAppStoreKey(value('asc_private_key')));
    if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
      return 'The Private Key is not an App Store Connect API key (the AuthKey_XXXXXXXXXX.p8 file).';
    }
  } catch {
    return 'The Private Key could not be read. Paste the whole contents of the AuthKey_XXXXXXXXXX.p8 file, including the BEGIN and END lines.';
  }
  const app = value('asc_default_app');
  if (app && !/^(\d{1,15}|[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+)$/.test(app)) {
    return "The Default App must be the app's Apple ID (digits) or its bundle ID, e.g. com.example.app.";
  }
  const vendor = value('asc_vendor_number');
  if (vendor && !/^\d{5,12}$/.test(vendor)) return 'The Vendor Number must be 5 to 12 digits (Payments and Financial Reports, top left).';
  return undefined;
}

// Known service types and their credential schemas.
// Add new connectors here — the registration form renders dynamically from this.
export const CONNECTORS: Record<string, Connector> = {
  nextcloud: {
    label: 'Nextcloud',
    fields: [
      {
        key: 'nextcloud_host',
        label: 'Nextcloud Host URL',
        type: 'url',
        required: true,
        placeholder: 'https://cloud.example.com',
      },
      {
        key: 'nextcloud_username',
        label: 'Username',
        type: 'text',
        required: true,
        placeholder: 'your-username',
      },
      {
        key: 'nextcloud_password',
        label: 'App Password',
        type: 'password',
        required: true,
        helpText: 'Generate an app password in Nextcloud → Settings → Security → Devices & sessions',
      },
    ],
    servers: ['nextcloud'],
  },
  'ghost-cms': {
    label: 'Ghost CMS',
    fields: [
      {
        key: 'ghost_url',
        label: 'Ghost Site URL',
        type: 'url',
        required: true,
        placeholder: 'https://your-ghost-site.com',
      },
      {
        key: 'ghost_admin_key',
        label: 'Admin API Key',
        type: 'password',
        required: true,
        helpText: 'Found in Ghost Admin → Settings → Integrations → Custom Integration',
      },
    ],
    servers: ['ghost-cms'],
    urlPath: 'ghostcms',
  },
  'keywords-everywhere': {
    label: 'Keywords Everywhere',
    fields: [
      {
        key: 'apiKey',
        label: 'API Key',
        type: 'password',
        required: true,
        helpText: 'Get your API key from keywordseverywhere.com → API',
      },
    ],
    servers: ['keywords-everywhere'],
  },
  grabmaps: {
    label: 'GrabMaps',
    fields: [
      {
        key: 'grabMapsApiKey',
        label: 'GrabMaps API Key',
        type: 'password',
        required: true,
      },
      {
        key: 'awsAccessKeyId',
        label: 'AWS Access Key ID',
        type: 'text',
        required: true,
      },
      {
        key: 'awsSecretAccessKey',
        label: 'AWS Secret Access Key',
        type: 'password',
        required: true,
      },
      {
        key: 'awsRegion',
        label: 'AWS Region',
        type: 'text',
        required: true,
        placeholder: 'ap-southeast-1',
      },
    ],
    servers: ['grabmaps'],
  },
  github: {
    label: 'GitHub',
    fields: [
      {
        key: 'token',
        label: 'Personal Access Token',
        type: 'password',
        required: true,
        helpText: 'Generate at GitHub → Settings → Developer settings → Personal access tokens',
      },
    ],
    servers: ['github'],
  },
  'brave-search': {
    label: 'Brave Search',
    fields: [
      {
        key: 'apiKey',
        label: 'API Key',
        type: 'password',
        required: true,
        helpText: 'Get your API key from brave.com/search/api',
      },
    ],
    servers: ['brave-search'],
    urlPath: 'bravesearch',
  },
  exa: {
    label: 'Exa.ai',
    fields: [
      {
        key: 'apiKey',
        label: 'API Key',
        type: 'password',
        required: true,
        helpText: 'Get your API key from exa.ai/dashboard',
      },
    ],
    servers: ['exa'],
  },
  perplexity: {
    label: 'Perplexity',
    fields: [
      {
        key: 'apiKey',
        label: 'API Key',
        type: 'password',
        required: true,
        helpText: 'Get your API key from perplexity.ai/settings/api',
      },
    ],
    servers: ['perplexity'],
  },
  reddit: {
    label: 'Reddit',
    fields: [
      {
        key: 'client_id',
        label: 'Client ID',
        type: 'text',
        required: true,
        helpText: 'Create an app at reddit.com/prefs/apps',
      },
      {
        key: 'client_secret',
        label: 'Client Secret',
        type: 'password',
        required: true,
      },
    ],
    servers: ['reddit'],
  },
  openwebui: {
    label: 'Open WebUI',
    fields: [
      {
        key: 'url',
        label: 'Open WebUI URL',
        type: 'url',
        required: true,
        placeholder: 'https://chat.example.com',
      },
      {
        key: 'key',
        label: 'API Key',
        type: 'password',
        required: true,
        helpText: 'Found in Open WebUI → Settings → Account → API Keys',
      },
    ],
    servers: ['openwebui'],
  },
  datagovmy: {
    label: 'Malaysia Open Data',
    fields: [
      {
        key: 'googleMapsApiKey',
        label: 'Google Maps API Key',
        type: 'password',
        required: false,
        helpText: 'Optional — enables enhanced geolocation features',
      },
      {
        key: 'grabMapsApiKey',
        label: 'GrabMaps API Key',
        type: 'password',
        required: false,
      },
      {
        key: 'awsAccessKeyId',
        label: 'AWS Access Key ID',
        type: 'text',
        required: false,
      },
      {
        key: 'awsSecretAccessKey',
        label: 'AWS Secret Access Key',
        type: 'password',
        required: false,
      },
      {
        key: 'awsRegion',
        label: 'AWS Region',
        type: 'text',
        required: false,
        placeholder: 'ap-southeast-1',
      },
    ],
    servers: ['datagovmy'],
  },
  ltadatamallsg: {
    label: 'Singapore LTA DataMall',
    fields: [
      {
        key: 'apiKey',
        label: 'LTA DataMall API Key',
        type: 'password',
        required: false,
        helpText: 'Optional — request at datamall.lta.gov.sg',
      },
    ],
    servers: ['ltadatamallsg'],
  },
  datagovsg: {
    label: 'Singapore Open Data (data.gov.sg)',
    fields: [
      {
        key: 'apiKey',
        label: 'data.gov.sg API Key',
        type: 'password',
        required: false,
        helpText:
          'Optional — gives you your own rate limit. Create one at data.gov.sg (Log in → API Keys). Leave blank to use the shared server key.',
      },
    ],
    servers: ['datagovsg'],
  },
  youtube: {
    label: 'YouTube',
    fields: [
      {
        key: 'apiKey',
        label: 'YouTube API Key',
        type: 'password',
        required: true,
        helpText: 'Get your API key from Google Cloud Console → APIs & Services → Credentials',
      },
    ],
    servers: ['youtube'],
  },
  zerobounce: {
    label: 'ZeroBounce',
    fields: [
      {
        key: 'apiKey',
        label: 'ZeroBounce API Key',
        type: 'password',
        required: true,
        helpText: 'Get your API key from the ZeroBounce dashboard → API → API Keys',
      },
      {
        // Free text (the portal has no dropdown field type yet). The MCP server only
        // accepts blank, "us" or "eu" and maps them to ZeroBounce's own hosts.
        key: 'region',
        label: 'API Region (optional)',
        type: 'text',
        required: false,
        placeholder: 'us or eu',
        helpText: 'Leave blank for the default endpoint. "us" = US-only processing, "eu" = EU-only processing.',
      },
    ],
    servers: ['zerobounce'],
  },
  plausible: {
    label: 'Plausible Analytics',
    fields: [
      {
        key: 'plausible_url',
        label: 'Plausible Instance URL',
        type: 'url',
        required: false,
        placeholder: 'https://plausible.example.com',
        helpText: 'Your self-hosted Plausible URL. Leave blank for Plausible Cloud (https://plausible.io).',
      },
      {
        key: 'plausible_api_key',
        label: 'Stats API Key',
        type: 'password',
        required: true,
        helpText: 'Plausible → Account Settings → API Keys → New API Key.',
      },
      {
        key: 'plausible_sites',
        label: 'Site Domains',
        type: 'text',
        required: false,
        placeholder: 'example.com, blog.example.com',
        helpText: 'Comma-separated. The first is the default site. Needed on self-hosted (no Sites API) so tools know your sites.',
      },
      {
        key: 'plausible_plugin_tokens',
        label: 'Plugin Tokens (optional)',
        type: 'password',
        required: false,
        placeholder: 'example.com=TOKEN, blog.example.com=TOKEN',
        helpText: 'Enables goal / shared-link / custom-property tools. Site Settings → Integrations → Plugin Tokens.',
      },
      {
        key: 'plausible_allow_writes',
        label: 'Allow Write Tools',
        type: 'text',
        required: false,
        placeholder: 'no',
        helpText: 'Type "yes" to enable tools that change data (create goals, shared links, send events).',
      },
    ],
    servers: ['plausible'],
    urlPath: 'plausibleanalytics',
  },
  forgejo: {
    label: 'Forgejo (self-hosted or Codeberg)',
    fields: [
      {
        key: 'forgejo_url',
        label: 'Forgejo Instance URL',
        type: 'url',
        required: true,
        placeholder: 'https://git.example.com',
        helpText:
          'Base URL of your Forgejo instance, e.g. https://codeberg.org. Must be reachable over HTTPS from the internet.',
      },
      {
        key: 'forgejo_token',
        label: 'Access Token',
        type: 'password',
        required: true,
        helpText:
          'Forgejo → Settings → Applications → Generate New Token. Grant read/write for repository, issue, notification and user ' +
          '(add organization/package/admin only if needed). Use read-only scopes for a read-only connection.',
      },
    ],
    servers: ['forgejo'],
  },
  calcom: {
    label: 'Cal.com / Cal.diy',
    fields: [
      {
        key: 'calcom_api_url',
        label: 'API URL',
        type: 'url',
        required: false,
        placeholder: 'https://cal.example.com/api/v2',
        helpText: 'Your self-hosted Cal.diy / Cal.com API v2 URL. Leave blank for Cal.com Cloud (https://api.cal.com/v2).',
      },
      {
        key: 'calcom_api_key',
        label: 'API Key',
        type: 'password',
        required: true,
        helpText: 'Cal → Settings → Developer → API Keys → New API key (starts with cal_).',
      },
      {
        // Free text (the portal has no dropdown field type yet). The MCP server accepts
        // "read" (default), "bookings" or "full" and falls back to read for anything else.
        key: 'calcom_access',
        label: 'Access Level',
        type: 'text',
        required: false,
        placeholder: 'read',
        helpText:
          '"read" (default) = view only · "bookings" = also create / reschedule / cancel bookings · "full" = also change event types, availability, webhooks and profile.',
      },
    ],
    servers: ['calcom'],
  },
  'google-search-console': {
    label: 'Google Search Console',
    fields: [
      {
        // A one-line field is fine: the line breaks of a pasted JSON file are only
        // whitespace between values (the private key keeps its \n escapes).
        key: 'gsc_service_account_json',
        label: 'Service Account JSON Key',
        type: 'password',
        required: false,
        placeholder: '{"type": "service_account", ...}',
        helpText:
          'Option A (recommended): paste the whole .json key file of a Google Cloud service account, then add its ' +
          'client_email as a user on each Search Console property (Settings → Users and permissions; "Restricted" is ' +
          'enough to read). Leave the OAuth fields empty. Guide: github.com/hithereiamaliff/mcp-googlesearchconsole',
      },
      {
        key: 'gsc_oauth_client_id',
        label: 'OAuth Client ID (option B)',
        type: 'text',
        required: false,
        placeholder: '1234567890-abc.apps.googleusercontent.com',
        helpText: 'Option B: sign in as your own Google account with an OAuth client from your Google Cloud project, plus the secret and refresh token below.',
      },
      {
        key: 'gsc_oauth_client_secret',
        label: 'OAuth Client Secret (option B)',
        type: 'password',
        required: false,
      },
      {
        key: 'gsc_oauth_refresh_token',
        label: 'OAuth Refresh Token (option B)',
        type: 'password',
        required: false,
        helpText:
          'Created with the webmasters.readonly scope (or webmasters to make changes). Publish the OAuth app first: ' +
          'refresh tokens of apps left in "Testing" expire after 7 days.',
      },
      {
        key: 'gsc_default_site',
        label: 'Default Property',
        type: 'text',
        required: false,
        placeholder: 'sc-domain:example.com',
        helpText: 'Optional. Used when a request names no property, e.g. sc-domain:example.com or https://www.example.com/.',
      },
      {
        key: 'gsc_allow_writes',
        label: 'Allow Write Tools',
        type: 'text',
        required: false,
        placeholder: 'no',
        helpText: 'Type "yes" to enable tools that change Search Console (submit or remove sitemaps, add or remove properties).',
      },
    ],
    servers: ['google-search-console'],
    urlPath: 'googlesearchconsole',
    validate: validateGoogleSearchConsole,
  },
  'google-play-console': {
    label: 'Google Play Console',
    fields: [
      {
        // One line is fine here too: the private key inside the JSON keeps its \n escapes.
        key: 'play_service_account_json',
        label: 'Service Account JSON Key',
        type: 'password',
        required: false,
        placeholder: '{"type": "service_account", ...}',
        helpText:
          'Option A: paste the whole .json key file of a Google Cloud service account, then invite its client_email in Play ' +
          'Console → Users and permissions with the permissions you need. Leave the OAuth fields empty. Either way, enable the ' +
          'Google Play Android Developer API and the Google Play Developer Reporting API in the Cloud project. ' +
          'Guide: github.com/hithereiamaliff/mcp-googleplayconsole',
      },
      {
        key: 'play_oauth_client_id',
        label: 'OAuth Client ID (option B)',
        type: 'text',
        required: false,
        placeholder: '1234567890-abc.apps.googleusercontent.com',
        helpText:
          'Option B: sign in as your own Google account (a Play Console user with the permissions you need) with an OAuth ' +
          'client from your Google Cloud project, plus the secret and refresh token below. The server can then do what that ' +
          'account can do in Play Console.',
      },
      {
        key: 'play_oauth_client_secret',
        label: 'OAuth Client Secret (option B)',
        type: 'password',
        required: false,
      },
      {
        key: 'play_oauth_refresh_token',
        label: 'OAuth Refresh Token (option B)',
        type: 'password',
        required: false,
        helpText:
          'Created with both scopes: https://www.googleapis.com/auth/androidpublisher and ' +
          'https://www.googleapis.com/auth/playdeveloperreporting (add https://www.googleapis.com/auth/devstorage.read_only ' +
          'for the statistics tools). Publish the OAuth app first: refresh tokens of apps left in "Testing" expire after 7 days.',
      },
      {
        key: 'play_default_package',
        label: 'Default App (package name)',
        type: 'text',
        required: false,
        placeholder: 'com.example.app',
        helpText: 'Optional. Used when a request names no app.',
      },
      {
        key: 'play_developer_id',
        label: 'Developer Account ID',
        type: 'text',
        required: false,
        placeholder: '1234567890123456789',
        helpText:
          'Optional. The number in your Play Console URL (play.google.com/console/developers/<number>). Used by the user ' +
          'and permission tools, which need the Admin permission.',
      },
      {
        key: 'play_reports_bucket',
        label: 'Reports Bucket (statistics)',
        type: 'text',
        required: false,
        placeholder: 'gs://pubsite_prod_rev_01234567890123456789',
        helpText:
          'Optional. For the install, store listing and rating statistics: Play Console → Manage account → Play apps ' +
          'reports → Statistics → Copy Cloud Storage URI. The account needs the account-level permission "View app ' +
          'information and download bulk reports".',
      },
      {
        key: 'play_allow_writes',
        label: 'Allow Write Tools',
        type: 'text',
        required: false,
        placeholder: 'no',
        helpText:
          'Type "yes" to enable tools that change Play Console: releases and rollouts (production changes stay a dry run ' +
          'until confirmed), listings, review replies, subscriptions and products, refunds and purchases, users.',
      },
    ],
    servers: ['google-play-console'],
    urlPath: 'googleplayconsole',
    validate: validateGooglePlayConsole,
  },
  'app-store-connect': {
    label: 'App Store Connect',
    fields: [
      {
        key: 'asc_issuer_id',
        label: 'Issuer ID',
        type: 'text',
        required: true,
        placeholder: '69a6de7a-1234-47e3-e053-5b8c7c11a4d1',
        helpText:
          'App Store Connect → Users and Access → Integrations → App Store Connect API → Team Keys: the Issuer ID above ' +
          'the keys table. Guide: github.com/hithereiamaliff/mcp-appstoreconnect',
      },
      {
        key: 'asc_key_id',
        label: 'Key ID',
        type: 'text',
        required: true,
        placeholder: '2X9R4HXF34',
        helpText: 'The Key ID of a Team key (also in the file name AuthKey_<Key ID>.p8). Its role decides what the key can do.',
      },
      {
        // One line is fine: the portal removes the .p8's line breaks and the MCP server rebuilds them.
        key: 'asc_private_key',
        label: 'Private Key (.p8)',
        type: 'password',
        required: true,
        placeholder: '-----BEGIN PRIVATE KEY-----...-----END PRIVATE KEY-----',
        helpText: 'Open AuthKey_XXXXXXXXXX.p8 in a text editor and paste all of it, including the BEGIN and END lines.',
      },
      {
        key: 'asc_default_app',
        label: 'Default App',
        type: 'text',
        required: false,
        placeholder: '1234567890 or com.example.app',
        helpText: "Optional. The app's Apple ID or bundle ID, used when a request names no app.",
      },
      {
        key: 'asc_vendor_number',
        label: 'Vendor Number',
        type: 'text',
        required: false,
        placeholder: '85012345',
        helpText: 'Optional. For sales and finance reports: Payments and Financial Reports, top left.',
      },
      {
        key: 'asc_allow_writes',
        label: 'Allow Write Tools',
        type: 'text',
        required: false,
        placeholder: 'no',
        helpText:
          'Type "yes" to enable tools that change App Store Connect: versions, store text, prices, TestFlight, review ' +
          'replies, submissions. Submitting, releasing, public replies and deletions still ask for confirmation.',
      },
    ],
    servers: ['app-store-connect'],
    urlPath: 'appstoreconnect',
    validate: validateAppStoreConnect,
  },
};

// Validate credentials against a connector's field schema
// and return a normalised copy (string values trimmed) to store.
export function validateCredentials(
  connectorId: string,
  credentials: Record<string, unknown>
): { valid: boolean; error?: string; credentials?: Record<string, unknown> } {
  const connector = CONNECTORS[connectorId];
  if (!connector) {
    return { valid: false, error: `Unknown connector: ${connectorId}` };
  }

  // Trim whitespace pasted around values (tokens, URLs) before validating and storing them.
  const normalized: Record<string, unknown> = { ...credentials };
  for (const [key, value] of Object.entries(normalized)) {
    if (typeof value === 'string') normalized[key] = value.trim();
  }

  for (const field of connector.fields) {
    if (field.required && !normalized[field.key]) {
      return { valid: false, error: `Missing required field: ${field.label}` };
    }
    if (normalized[field.key] !== undefined && typeof normalized[field.key] !== 'string') {
      return { valid: false, error: `Field ${field.label} must be a string` };
    }
    if (field.type === 'url' && normalized[field.key]) {
      let url: URL;
      try {
        url = new URL(normalized[field.key] as string);
      } catch {
        return { valid: false, error: `Field ${field.label} must be a valid URL` };
      }
      // Only web URLs: MCP servers call these, so file:, ftp:, javascript: etc. make no sense.
      if (url.protocol !== 'https:' && url.protocol !== 'http:') {
        return { valid: false, error: `Field ${field.label} must start with https:// (or http://)` };
      }
    }
  }

  const crossFieldError = connector.validate?.(normalized);
  if (crossFieldError) {
    return { valid: false, error: crossFieldError };
  }

  return { valid: true, credentials: normalized };
}

// One field of a saved connection, as the portal's edit form may show it: the value of a text or
// URL field, but for a secret (password field) only whether one is saved. Secrets never leave the
// service once saved.
export interface SavedField extends ConnectorField {
  saved: boolean;
  value?: string;
}

export function describeSavedFields(connectorId: string, credentials: Record<string, unknown>): SavedField[] {
  const connector = CONNECTORS[connectorId];
  if (!connector) return [];
  return connector.fields.map((field) => {
    const stored = credentials[field.key];
    const saved = typeof stored === 'string' && stored.trim() !== '';
    return field.type === 'password' ? { ...field, saved } : { ...field, saved, value: saved ? (stored as string) : '' };
  });
}

// Apply an edit to a connection's saved credentials, then check the result with the connector's
// rules. Text and URL fields take the value sent (blank clears an optional one). A password field
// left blank keeps its saved secret, so secrets never have to be shown or typed again;
// clearFields removes saved values on purpose (e.g. a key file when switching to OAuth sign-in).
// Fields that aren't sent keep their saved values.
export function applyCredentialUpdate(
  connectorId: string,
  current: Record<string, unknown>,
  update: Record<string, unknown>,
  clearFields: string[] = []
): { valid: boolean; error?: string; credentials?: Record<string, unknown> } {
  const connector = CONNECTORS[connectorId];
  if (!connector) {
    return { valid: false, error: `Unknown connector: ${connectorId}` };
  }
  const fields = new Map(connector.fields.map((field) => [field.key, field]));
  for (const key of [...Object.keys(update), ...clearFields]) {
    if (!fields.has(key)) {
      return { valid: false, error: `${connector.label} has no field "${key}"` };
    }
  }

  const merged: Record<string, unknown> = { ...current };
  for (const key of clearFields) delete merged[key];
  for (const [key, value] of Object.entries(update)) {
    const field = fields.get(key)!;
    if (typeof value !== 'string') {
      return { valid: false, error: `Field ${field.label} must be a string` };
    }
    const trimmed = value.trim();
    if (field.type === 'password' && trimmed === '') continue; // blank: keep the saved secret
    if (trimmed === '') delete merged[key];
    else merged[key] = trimmed;
  }
  return validateCredentials(connectorId, merged);
}

// Check if a server_id is allowed to access a connector's credentials
export function isServerAllowed(connectorId: string, serverId: string): boolean {
  const connector = CONNECTORS[connectorId];
  if (!connector) return false;
  return connector.servers.includes(serverId);
}
