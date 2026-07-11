/**
 * Beatport OAuth via the docs-page client_id, mirroring beets-beatport4 v1.1.1:
 * login (cookie session) -> authorize (code from redirect) -> token.
 * Node/Bun fetch has no cookie jar, so Set-Cookie headers from login are
 * replayed manually as a Cookie header on the authorize/token steps.
 */

import { mkdir, readFile, writeFile, chmod } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const API_BASE = "https://api.beatport.com/v4";
const REDIRECT_URI = `${API_BASE}/auth/o/post-message/`;
const DOCS_URL = `${API_BASE}/docs/`;
const CLIENT_ID_RE = /API_CLIENT_ID:\s*['"]([^'"]+)['"]/;

// Refresh access tokens this many seconds before their actual expiry.
const EXPIRY_SLACK_S = 60;

export interface StoredToken {
  access_token: string;
  refresh_token: string;
  expires_at: number; // unix ms
  client_id: string;
}

function tokenPath(): string {
  return (
    process.env.BEATPORT_TOKEN_PATH ?? join(homedir(), ".beatport-mcp", "token.json")
  );
}

/** Log to stderr only — stdout is the MCP transport. Never pass secrets in. */
export function log(msg: string): void {
  console.error(`[beatport-mcp] ${msg}`);
}

/**
 * Bun only auto-loads .env from the cwd, but MCP hosts launch this server from
 * elsewhere — so fall back to the project-root .env. Keeps credentials out of
 * claude_desktop_config.json entirely.
 */
async function loadProjectEnv(): Promise<void> {
  let raw: string;
  try {
    raw = await readFile(join(import.meta.dir, "..", ".env"), "utf8");
  } catch {
    return;
  }
  for (const line of raw.split("\n")) {
    const m = /^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (m && !(m[1]! in process.env)) {
      process.env[m[1]!] = m[2]!.replace(/^["']|["']$/g, "");
    }
  }
}

async function requireCreds(): Promise<{ username: string; password: string }> {
  if (!process.env.BEATPORT_USERNAME || !process.env.BEATPORT_PASSWORD) {
    await loadProjectEnv();
  }
  const username = process.env.BEATPORT_USERNAME;
  const password = process.env.BEATPORT_PASSWORD;
  if (!username || !password) {
    throw new Error(
      "BEATPORT_USERNAME and BEATPORT_PASSWORD must be set in the environment or the project .env",
    );
  }
  return { username, password };
}

async function fetchClientId(): Promise<string> {
  const override = process.env.BEATPORT_CLIENT_ID;
  if (override) return override;

  const docsRes = await fetch(DOCS_URL);
  if (!docsRes.ok) {
    throw new Error(`GET /docs/ failed: ${docsRes.status} ${docsRes.statusText}`);
  }
  const html = await docsRes.text();

  const scriptSrcs = [...html.matchAll(/<script[^>]+src="([^"]+)"/g)].map((m) => m[1]!);
  if (scriptSrcs.length === 0) {
    throw new Error("no <script src> bundles found on /docs/ page");
  }

  for (const src of scriptSrcs) {
    const url = new URL(src, DOCS_URL).toString();
    const res = await fetch(url);
    if (!res.ok) continue;
    const match = CLIENT_ID_RE.exec(await res.text());
    if (match) {
      log(`resolved client_id from docs bundle ${url.split("/").pop()}`);
      return match[1]!;
    }
  }
  throw new Error(
    "API_CLIENT_ID not found in any /docs/ script bundle — Beatport may have changed the docs page; set BEATPORT_CLIENT_ID to override",
  );
}

/** POST /auth/login/ — establishes the cookie session; returns cookies to replay. */
async function login(): Promise<string> {
  const { username, password } = await requireCreds();
  const res = await fetch(`${API_BASE}/auth/login/`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username, password }),
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok || !("username" in body) || !("email" in body)) {
    // Do not include the response body — it can echo the submitted username.
    throw new Error(`Beatport login failed (HTTP ${res.status}) — check credentials`);
  }
  const setCookies = res.headers.getSetCookie();
  if (setCookies.length === 0) {
    throw new Error("login succeeded but no Set-Cookie headers were returned");
  }
  // "name=value; Path=/; HttpOnly" -> "name=value"
  return setCookies.map((c) => c.split(";")[0]!).join("; ");
}

/** GET /auth/o/authorize/ with the session cookies; code comes back in Location. */
async function authorize(cookies: string, clientId: string): Promise<string> {
  const url = new URL(`${API_BASE}/auth/o/authorize/`);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", REDIRECT_URI);

  const res = await fetch(url, { redirect: "manual", headers: { Cookie: cookies } });
  const location = res.headers.get("location");
  if (!location) {
    throw new Error(
      `authorize did not redirect (HTTP ${res.status}) — session cookies may not have been accepted`,
    );
  }
  const code = new URL(location, API_BASE).searchParams.get("code");
  if (!code) {
    throw new Error("authorize redirect Location had no ?code= parameter");
  }
  return code;
}

interface TokenResponse {
  access_token: string;
  refresh_token: string;
  expires_in: number;
}

async function requestToken(params: Record<string, string>): Promise<TokenResponse> {
  // Params go on the query string with an empty body, mirroring the reference plugin.
  const url = new URL(`${API_BASE}/auth/o/token/`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);

  const res = await fetch(url, { method: "POST" });
  if (!res.ok) {
    throw new Error(`token endpoint failed: HTTP ${res.status} ${res.statusText}`);
  }
  const body = (await res.json()) as Partial<TokenResponse>;
  if (!body.access_token || !body.refresh_token || !body.expires_in) {
    throw new Error("token endpoint response missing access_token/refresh_token/expires_in");
  }
  return body as TokenResponse;
}

function toStored(t: TokenResponse, clientId: string): StoredToken {
  return {
    access_token: t.access_token,
    refresh_token: t.refresh_token,
    expires_at: Date.now() + (t.expires_in - EXPIRY_SLACK_S) * 1000,
    client_id: clientId,
  };
}

async function persist(token: StoredToken): Promise<void> {
  const path = tokenPath();
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(token, null, 2));
  await chmod(path, 0o600);
}

async function loadPersisted(): Promise<StoredToken | null> {
  try {
    const raw = await readFile(tokenPath(), "utf8");
    const t = JSON.parse(raw) as StoredToken;
    if (t.access_token && t.refresh_token && t.expires_at && t.client_id) return t;
    return null;
  } catch {
    return null;
  }
}

/** Full login -> authorize -> token flow. */
async function fullFlow(): Promise<StoredToken> {
  log("running full OAuth flow (login -> authorize -> token)");
  const clientId = await fetchClientId();
  const cookies = await login();
  const code = await authorize(cookies, clientId);
  const token = await requestToken({
    code,
    grant_type: "authorization_code",
    redirect_uri: REDIRECT_URI,
    client_id: clientId,
  });
  const stored = toStored(token, clientId);
  await persist(stored);
  return stored;
}

/**
 * Verified live 2026-07-11: Beatport accepts the refresh grant as query params.
 * Any failure still falls back to a full re-login.
 */
async function refresh(prev: StoredToken): Promise<StoredToken> {
  log("access token expired, attempting refresh");
  try {
    const token = await requestToken({
      grant_type: "refresh_token",
      refresh_token: prev.refresh_token,
      client_id: prev.client_id,
    });
    const stored = toStored(token, prev.client_id);
    await persist(stored);
    return stored;
  } catch (err) {
    log(`refresh failed (${err instanceof Error ? err.message : "unknown"}), re-running full login`);
    return fullFlow();
  }
}

let cached: StoredToken | null = null;

/** Returns a valid access token, refreshing or re-authing as needed. */
export async function getToken(forceNew = false): Promise<StoredToken> {
  if (forceNew) {
    cached = await fullFlow();
    return cached;
  }
  cached ??= await loadPersisted();
  if (!cached) {
    cached = await fullFlow();
  } else if (Date.now() >= cached.expires_at) {
    cached = await refresh(cached);
  }
  return cached;
}
