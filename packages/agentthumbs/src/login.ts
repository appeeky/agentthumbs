import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { VERSION } from "./tools.js";

/**
 * Signing in to a hosted relay from the CLI, so `agentthumbs serve` needs no
 * flags. A server describes itself at `/.well-known/agentthumbs`; the CLI
 * then runs an OAuth 2.0 device authorization flow (RFC 8628) against it and
 * saves the connector token it gets back.
 */

export const DEFAULT_SERVER = "https://api.appeeky.com";
export const DEVICE_CODE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";

/** What a server publishes at `/.well-known/agentthumbs`. */
export interface Discovery {
  /** Shown to the user, for example "Appeeky". */
  name?: string;
  /** WebSocket URL connectors join. */
  relay: string;
  device_authorization_endpoint: string;
  token_endpoint: string;
  /** Optional: called with the token as a bearer when the user logs out. */
  revocation_endpoint?: string;
}

export interface DeviceAuthorization {
  device_code: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete?: string;
  expires_in: number;
  interval?: number;
}

export interface Credentials {
  server: string;
  /** The server's display name from discovery. */
  serverName?: string;
  relay: string;
  token: string;
  /** Who the token belongs to, as the server reported it. */
  account?: string;
  /** Connector name to use with `serve`. */
  name?: string;
  revocationEndpoint?: string;
  savedAt: string;
}

export class LoginError extends Error {}

export function credentialsPath(home: string): string {
  return join(home, "credentials.json");
}

export function readCredentials(home: string): Credentials | undefined {
  try {
    const parsed = JSON.parse(readFileSync(credentialsPath(home), "utf8")) as Partial<Credentials>;
    if (typeof parsed.relay !== "string" || typeof parsed.token !== "string" || typeof parsed.server !== "string") {
      return undefined;
    }
    return parsed as Credentials;
  } catch {
    return undefined;
  }
}

/** Writes the credentials readable by this user only. */
export function writeCredentials(home: string, credentials: Credentials): string {
  const path = credentialsPath(home);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, `${JSON.stringify(credentials, null, 2)}\n`, { mode: 0o600 });
  // writeFileSync keeps the mode of an existing file; make sure it is private.
  chmodSync(path, 0o600);
  return path;
}

export function deleteCredentials(home: string): boolean {
  const path = credentialsPath(home);
  try {
    readFileSync(path);
  } catch {
    return false;
  }
  rmSync(path, { force: true });
  return true;
}

/** Normalizes a server argument: adds https://, refuses plain http except for local addresses. */
export function normalizeServer(server: string): string {
  const withScheme = /^[a-z]+:\/\//i.test(server) ? server : `https://${server}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    throw new LoginError(`"${server}" is not a valid server address.`);
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) {
    throw new LoginError(`Use an https:// server address (got ${url.protocol}//${url.host}).`);
  }
  return url.origin + url.pathname.replace(/\/+$/, "");
}

async function getJson(fetcher: typeof fetch, url: string, init?: RequestInit): Promise<{ status: number; body: unknown }> {
  let response: Response;
  try {
    response = await fetcher(url, { ...init, headers: { accept: "application/json", ...init?.headers } });
  } catch (error) {
    throw new LoginError(`Could not reach ${new URL(url).host}: ${(error as Error).message}`);
  }
  const text = await response.text();
  let body: unknown;
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    body = { error: text.slice(0, 200) };
  }
  return { status: response.status, body };
}

function postJson(fetcher: typeof fetch, url: string, body: unknown, headers: Record<string, string> = {}) {
  return getJson(fetcher, url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

export async function discover(server: string, fetcher: typeof fetch = fetch): Promise<Discovery> {
  const { status, body } = await getJson(fetcher, `${server}/.well-known/agentthumbs`);
  const d = body as Partial<Discovery>;
  if (status !== 200 || typeof d.relay !== "string" || typeof d.device_authorization_endpoint !== "string" || typeof d.token_endpoint !== "string") {
    throw new LoginError(`${server} does not support agentthumbs login (no /.well-known/agentthumbs).`);
  }
  for (const key of ["device_authorization_endpoint", "token_endpoint", "revocation_endpoint"] as const) {
    const value = d[key];
    if (value !== undefined && !/^https?:\/\//.test(value)) throw new LoginError(`${server} published an invalid ${key}.`);
  }
  if (!/^wss?:\/\//.test(d.relay)) throw new LoginError(`${server} published an invalid relay address.`);
  return d as Discovery;
}

export interface LoginOptions {
  server?: string;
  /** Connector name to register; defaults to the host name. */
  name?: string;
  home: string;
  fetcher?: typeof fetch;
  /** Called once the user has a code to confirm. */
  onCode: (authorization: DeviceAuthorization, discovery: Discovery) => void;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export async function login(options: LoginOptions): Promise<{ credentials: Credentials; path: string }> {
  const fetcher = options.fetcher ?? fetch;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? Date.now;
  const server = normalizeServer(options.server ?? DEFAULT_SERVER);
  const name = options.name ?? hostname().replace(/\.local$/, "");
  const discovery = await discover(server, fetcher);

  const started = await postJson(fetcher, discovery.device_authorization_endpoint, {
    client_id: "agentthumbs",
    client_version: VERSION,
    connector_name: name,
    platform: process.platform,
  });
  const authorization = started.body as Partial<DeviceAuthorization> & { error?: string; error_description?: string };
  if (started.status !== 200 || typeof authorization.device_code !== "string" || typeof authorization.user_code !== "string" || typeof authorization.verification_uri !== "string") {
    throw new LoginError(
      `Could not start login: ${authorization.error_description ?? authorization.error ?? `HTTP ${started.status}`}`,
    );
  }
  const auth = authorization as DeviceAuthorization;
  options.onCode(auth, discovery);

  let interval = Math.max(1, auth.interval ?? 5) * 1000;
  const deadline = now() + Math.max(30, auth.expires_in) * 1000;
  while (now() < deadline) {
    await sleep(interval);
    const { status, body } = await postJson(fetcher, discovery.token_endpoint, {
      grant_type: DEVICE_CODE_GRANT,
      device_code: auth.device_code,
      client_id: "agentthumbs",
    });
    const reply = body as {
      access_token?: string;
      relay?: string;
      account?: string;
      connector_name?: string;
      error?: string;
      error_description?: string;
    };
    if (status === 200 && typeof reply.access_token === "string") {
      const credentials: Credentials = {
        server,
        ...(discovery.name ? { serverName: discovery.name } : {}),
        relay: typeof reply.relay === "string" && /^wss?:\/\//.test(reply.relay) ? reply.relay : discovery.relay,
        token: reply.access_token,
        ...(reply.account ? { account: reply.account } : {}),
        name: reply.connector_name ?? name,
        ...(discovery.revocation_endpoint ? { revocationEndpoint: discovery.revocation_endpoint } : {}),
        savedAt: new Date(now()).toISOString(),
      };
      return { credentials, path: writeCredentials(options.home, credentials) };
    }
    switch (reply.error) {
      case "authorization_pending":
        continue;
      case "slow_down":
        interval += 5_000;
        continue;
      case "access_denied":
        throw new LoginError("Login was denied in the browser.");
      case "expired_token":
        throw new LoginError("The login code expired. Run `agentthumbs login` again.");
      default:
        throw new LoginError(`Login failed: ${reply.error_description ?? reply.error ?? `HTTP ${status}`}`);
    }
  }
  throw new LoginError("The login code expired. Run `agentthumbs login` again.");
}

/** Revokes the saved token on the server (best effort) and deletes it locally. */
export async function logout(home: string, fetcher: typeof fetch = fetch): Promise<{ removed: boolean; revoked: boolean }> {
  const credentials = readCredentials(home);
  let revoked = false;
  if (credentials?.revocationEndpoint) {
    try {
      const { status } = await postJson(fetcher, credentials.revocationEndpoint, {}, {
        authorization: `Bearer ${credentials.token}`,
      });
      revoked = status >= 200 && status < 300;
    } catch {
      revoked = false;
    }
  }
  return { removed: deleteCredentials(home), revoked };
}

/** Opens a URL in the default browser; returns false when it could not. */
export function openBrowser(url: string): Promise<boolean> {
  const command = process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open";
  return new Promise((resolve) => {
    try {
      const child = spawn(command, [url], { stdio: "ignore", detached: true });
      child.on("error", () => resolve(false));
      child.on("spawn", () => {
        child.unref();
        resolve(true);
      });
    } catch {
      resolve(false);
    }
  });
}
