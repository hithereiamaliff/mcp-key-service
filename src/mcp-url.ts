import { CONNECTORS } from './connectors.js';

// Where users reach the MCP servers (the address the portal shows when a key is created).
export const MCP_BASE_URL = 'https://mcp.techmavie.digital';

// A connection's MCP URL, in the same form the portal shows when the key is created.
export function mcpUrl(connectorId: string, apiKey: string): string {
  const connector = CONNECTORS[connectorId];
  const segment = connector?.urlPath || connector?.servers[0] || connectorId;
  return `${MCP_BASE_URL}/${segment}/mcp?api_key=${apiKey}`;
}

// The usr_ key inside a pasted MCP URL (path or query form) or on its own. Keys are lower-case hex.
const API_KEY_PATTERN = /(?<![a-z0-9])usr_[a-f0-9]{32}(?![a-z0-9])/i;

export function extractApiKey(text: string): string | undefined {
  return API_KEY_PATTERN.exec(text)?.[0].toLowerCase();
}

// Showing a saved key needs a sign-in made moments ago (Google or GitHub asked again), not just an
// open portal session. Firebase's auth_time is in seconds; a minute of clock skew is tolerated.
export const RECENT_SIGN_IN_SECONDS = 120;

export function isRecentSignIn(authTimeSeconds: number | undefined, nowMs = Date.now()): boolean {
  if (typeof authTimeSeconds !== 'number' || !Number.isFinite(authTimeSeconds)) return false;
  const age = nowMs / 1000 - authTimeSeconds;
  return age >= -60 && age <= RECENT_SIGN_IN_SECONDS;
}
