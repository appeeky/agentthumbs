import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEVICE_CODE_GRANT,
  login,
  LoginError,
  logout,
  normalizeServer,
  readCredentials,
  type Discovery,
} from "../src/login.js";

const SERVER = "https://api.example.com";
const discovery: Discovery = {
  name: "Example",
  relay: "wss://phones.example.com/connect",
  device_authorization_endpoint: `${SERVER}/device/code`,
  token_endpoint: `${SERVER}/device/token`,
  revocation_endpoint: `${SERVER}/device/revoke`,
};

const homes: string[] = [];
function home(): string {
  const dir = mkdtempSync(join(tmpdir(), "agentthumbs-login-"));
  homes.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type Reply = { status: number; body: unknown };
interface Call {
  url: string;
  body: unknown;
  authorization: string | undefined;
}

/** A fake server: well-known, device code, then the queued token replies in order. */
function fakeServer(tokenReplies: Reply[], options: { wellKnown?: Reply } = {}) {
  const calls: Call[] = [];
  const fetcher = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url, body, authorization: headers.authorization });
    const reply = (r: Reply) => new Response(JSON.stringify(r.body), { status: r.status });
    if (url === `${SERVER}/.well-known/agentthumbs`) return reply(options.wellKnown ?? { status: 200, body: discovery });
    if (url === discovery.device_authorization_endpoint) {
      return reply({
        status: 200,
        body: {
          device_code: "dev-1",
          user_code: "ABCD-EFGH",
          verification_uri: "https://example.com/connect",
          verification_uri_complete: "https://example.com/connect?code=ABCD-EFGH",
          expires_in: 600,
          interval: 1,
        },
      });
    }
    if (url === discovery.token_endpoint) return reply(tokenReplies.shift() ?? { status: 400, body: { error: "expired_token" } });
    if (url === discovery.revocation_endpoint) return new Response(null, { status: 204 });
    return reply({ status: 404, body: { error: "not found" } });
  }) as typeof fetch;
  return { fetcher, calls };
}

const instant = { sleep: async () => undefined };

describe("normalizeServer", () => {
  it("adds https and strips trailing slashes", () => {
    expect(normalizeServer("api.example.com/")).toBe("https://api.example.com");
    expect(normalizeServer("http://localhost:3000")).toBe("http://localhost:3000");
  });

  it("refuses plain http to a remote host", () => {
    expect(() => normalizeServer("http://api.example.com")).toThrow(LoginError);
  });
});

describe("login", () => {
  it("polls until approved and saves private credentials", async () => {
    const dir = home();
    const { fetcher, calls } = fakeServer([
      { status: 400, body: { error: "authorization_pending" } },
      { status: 400, body: { error: "slow_down" } },
      { status: 200, body: { access_token: "apc_secret", token_type: "Bearer", account: "me@example.com", connector_name: "mini" } },
    ]);
    let shown = "";
    const { credentials, path } = await login({
      home: dir,
      server: SERVER,
      name: "mac-mini",
      fetcher,
      onCode: (a) => (shown = a.user_code),
      ...instant,
    });

    expect(shown).toBe("ABCD-EFGH");
    expect(credentials).toMatchObject({
      server: SERVER,
      serverName: "Example",
      relay: discovery.relay,
      token: "apc_secret",
      account: "me@example.com",
      name: "mini",
      revocationEndpoint: discovery.revocation_endpoint,
    });
    expect(readCredentials(dir)).toEqual(credentials);
    expect(statSync(path).mode & 0o777).toBe(0o600);

    const started = calls.find((c) => c.url === discovery.device_authorization_endpoint);
    expect(started?.body).toMatchObject({ client_id: "agentthumbs", connector_name: "mac-mini" });
    const polls = calls.filter((c) => c.url === discovery.token_endpoint);
    expect(polls).toHaveLength(3);
    expect(polls[0]?.body).toMatchObject({ grant_type: DEVICE_CODE_GRANT, device_code: "dev-1" });
  });

  it("reports a denial without saving anything", async () => {
    const dir = home();
    const { fetcher } = fakeServer([{ status: 400, body: { error: "access_denied" } }]);
    await expect(login({ home: dir, server: SERVER, fetcher, onCode: () => undefined, ...instant })).rejects.toThrow(
      "denied",
    );
    expect(readCredentials(dir)).toBeUndefined();
  });

  it("explains a server without discovery", async () => {
    const { fetcher } = fakeServer([], { wellKnown: { status: 404, body: {} } });
    await expect(login({ home: home(), server: SERVER, fetcher, onCode: () => undefined, ...instant })).rejects.toThrow(
      "does not support agentthumbs login",
    );
  });

  it("refuses a relay that is not a WebSocket URL", async () => {
    const { fetcher } = fakeServer([], { wellKnown: { status: 200, body: { ...discovery, relay: "https://x" } } });
    await expect(login({ home: home(), server: SERVER, fetcher, onCode: () => undefined, ...instant })).rejects.toThrow(
      "invalid relay",
    );
  });
});

describe("logout", () => {
  it("revokes the token with the server and deletes it", async () => {
    const dir = home();
    const { fetcher, calls } = fakeServer([{ status: 200, body: { access_token: "apc_secret" } }]);
    await login({ home: dir, server: SERVER, fetcher, onCode: () => undefined, ...instant });

    expect(await logout(dir, fetcher)).toEqual({ removed: true, revoked: true });
    expect(calls.at(-1)).toMatchObject({ url: discovery.revocation_endpoint, authorization: "Bearer apc_secret" });
    expect(readCredentials(dir)).toBeUndefined();
    expect(await logout(dir, fetcher)).toEqual({ removed: false, revoked: false });
  });
});
