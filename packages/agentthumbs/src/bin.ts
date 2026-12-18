#!/usr/bin/env node
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  describeObservation,
  type ActionResult,
  type DeviceSession,
  type Direction,
  type Key,
  type Observation,
  type ObservationState,
  type Target,
} from "./core/index.js";
import { discoverIosDevices, findSigningTeams, pickTeam, WdaProvider } from "./drivers/wda/index.js";
import { macDialogApprover, ttyApprover } from "./approval.js";
import { Connector, type ConnectorApproval, type ConnectorStatus } from "./connector.js";
import { runRelay } from "./relay.js";
import {
  currentCli,
  installService,
  servicePath,
  serviceStatus,
  uninstallService,
} from "./daemon.js";
import { DEFAULT_SERVER, discover, login, LoginError, logout, normalizeServer, openBrowser, readCredentials } from "./login.js";
import { runMcpServer, type ApprovalMode } from "./mcp.js";
import { createAgentThumbs, HOME } from "./setup.js";

const USAGE = `agentthumbs: give your AI agent a real phone

Usage:
  agentthumbs mcp [--approval auto|elicit|dialog|off]   Start the MCP server (stdio)
  agentthumbs login [--server url] [--name n] [--no-open]
                                                        Sign in to a hosted relay (default ${DEFAULT_SERVER})
  agentthumbs logout                                    Revoke and forget the saved relay token
  agentthumbs whoami                                    Show the saved relay login
  agentthumbs serve [--relay <wss url> --token t] [--name n] [--approval relay|dialog|off] [--no-ios] [--no-prepare]
                                                        Share this computer's phones with a relay
                                                        (uses AGENTTHUMBS_TOKEN or the saved login when no
                                                        relay is given; on macOS also starts WebDriverAgent)
  agentthumbs service <install|uninstall|status> [--name n] [--team t] [--no-ios] [--no-prepare]
                                                        Run serve in the background at login (launchd / systemd)
  agentthumbs relay [--port 8787]                       Run a relay: connectors on /connect, MCP on /mcp
  agentthumbs devices                                   List connected phones
  agentthumbs observe [--out file]                      Screenshot + numbered elements
  agentthumbs tap <id | x,y>                            Tap an element or point
  agentthumbs long-press <id | x,y> [--duration ms]
  agentthumbs swipe <id | x,y> <id | x,y> [--duration ms]
  agentthumbs scroll <up|down|left|right> [--amount 0.5]
  agentthumbs type <text>
  agentthumbs key <home|back|enter|delete|app_switch|volume_up|volume_down|lock>
  agentthumbs open <app id>
  agentthumbs apps
  agentthumbs push <file>
  agentthumbs ios teams                                 List Apple signing teams in the keychain
  agentthumbs ios devices                               List iPhones and whether they are ready
  agentthumbs ios setup [--team <id|name>] [--udid u]   Build & start WebDriverAgent on every connected iPhone

Options:
  --device <id>   Pick a phone when several are connected
  --team <t>      Apple signing team id or name for iOS setup (or AGENTTHUMBS_IOS_TEAM)
  --udid <u>      Set up only this iPhone (or AGENTTHUMBS_WDA_UDID)
  --yes           Skip approval prompts (publish-like taps go through)
  --token <t>     Relay token for serve/relay (or AGENTTHUMBS_RELAY_TOKEN)
  --server <url>  Server to log in to (default ${DEFAULT_SERVER})
  --no-open       Do not open the browser during login
  --no-ios        serve: don't build and start WebDriverAgent on connected iPhones
  --no-prepare    serve: refuse the relay's prepare requests (settings, app installs)
                  (or AGENTTHUMBS_NO_PREPARE=1)

Coordinates are pixels in the last observation's screenshot (${HOME}/last.jpg).`;

/** Element ids from an observation older than this are not trusted across CLI calls. */
const STATE_TTL_MS = 10 * 60_000;

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      device: { type: "string" },
      out: { type: "string" },
      duration: { type: "string" },
      amount: { type: "string" },
      approval: { type: "string" },
      relay: { type: "string" },
      token: { type: "string" },
      name: { type: "string" },
      team: { type: "string" },
      udid: { type: "string" },
      port: { type: "string" },
      server: { type: "string" },
      "no-open": { type: "boolean", default: false },
      "no-ios": { type: "boolean", default: false },
      "no-prepare": { type: "boolean", default: false },
      yes: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  const [command, ...args] = positionals;

  if (!command || values.help) {
    console.log(USAGE);
    return;
  }

  if (command === "mcp") {
    const approval = (values.approval ?? "auto") as ApprovalMode;
    if (!["auto", "elicit", "dialog", "off"].includes(approval)) fail(`Unknown approval mode "${approval}".`);
    await runMcpServer({ approval });
    return;
  }

  if (command === "login") {
    try {
      const { credentials, path } = await login({
        home: HOME,
        ...(values.server ? { server: values.server } : {}),
        ...(values.name ? { name: values.name } : {}),
        onCode: (authorization, discovery) => {
          const url = authorization.verification_uri_complete ?? authorization.verification_uri;
          console.error(`Confirm this computer in your browser${discovery.name ? ` (${discovery.name})` : ""}:\n`);
          console.error(`  ${url}`);
          console.error(`  Code: ${authorization.user_code}\n`);
          if (!values["no-open"] && process.stdout.isTTY) void openBrowser(url);
          console.error("Waiting for confirmation…");
        },
      });
      console.error(
        `Logged in${credentials.account ? ` as ${credentials.account}` : ""}. Token saved to ${path}.\n` +
          "Run `agentthumbs serve` to share this computer's phones, or `agentthumbs service install` to keep it running.",
      );
    } catch (error) {
      if (error instanceof LoginError) fail(error.message);
      throw error;
    }
    return;
  }

  if (command === "logout") {
    const { removed, revoked } = await logout(HOME);
    if (!removed) console.error("Not logged in.");
    else console.error(revoked ? "Logged out and revoked the token." : "Logged out. The token could not be revoked on the server; revoke it in the dashboard.");
    return;
  }

  if (command === "whoami") {
    const credentials = readCredentials(HOME);
    if (!credentials) fail("Not logged in. Run `agentthumbs login`.");
    console.log(`server\t${credentials.serverName ? `${credentials.serverName} ` : ""}${credentials.server}`);
    if (credentials.account) console.log(`account\t${credentials.account}`);
    console.log(`relay\t${credentials.relay}`);
    if (credentials.name) console.log(`name\t${credentials.name}`);
    console.log(`since\t${credentials.savedAt}`);
    return;
  }

  if (command === "service") {
    await runServiceCommand(args[0], {
      name: values.name,
      approval: values.approval,
      team: values.team,
      noIos: values["no-ios"],
      noPrepare: values["no-prepare"],
    });
    return;
  }

  if (command === "serve") {
    const { relayUrl, token, saved, flagRelay } = await serveTarget(values);
    const approval = (values.approval ?? "relay") as ConnectorApproval;
    if (!["relay", "dialog", "off"].includes(approval)) fail(`Unknown approval mode "${approval}".`);
    const name = values.name ?? (flagRelay ? undefined : saved?.name);
    // Like Appeeky Desktop: on a Mac, build and start WebDriverAgent on connected iPhones, so
    // `ios setup` need not run in another terminal. Needs Xcode and a signing team; without
    // them iPhones report why in `devices` and Android keeps working.
    const ios = process.platform === "darwin" && !values["no-ios"];
    const team = values.team ?? process.env.AGENTTHUMBS_IOS_TEAM;
    const noPrepare = values["no-prepare"] || process.env.AGENTTHUMBS_NO_PREPARE === "1";
    const connector = new Connector({
      relayUrl,
      token,
      approval,
      prepare: !noPrepare,
      onLog: (line: string) => console.error(`[prepare] ${line}`),
      ...(name ? { name } : {}),
      ...(ios
        ? { wda: { autoStart: true, ...(team ? { team } : {}), onLog: (line: string) => console.error(`[ios] ${line}`) } }
        : {}),
    });
    connector.on("status", (status: ConnectorStatus) => {
      if (status.state === "connected") console.error(`Connected to ${relayUrl}`);
      else if (status.state === "disconnected")
        console.error(`Disconnected (${status.reason}). Retrying in ${Math.round(status.retryInMs / 1000)}s.`);
    });
    for (const signal of ["SIGINT", "SIGTERM"] as const) {
      process.on(signal, () => {
        connector.stop();
        process.exit(0);
      });
    }
    connector.start();
    await new Promise<never>(() => undefined);
  }

  if (command === "relay") {
    const token = values.token ?? process.env.AGENTTHUMBS_RELAY_TOKEN;
    if (!token) fail("relay needs --token (or AGENTTHUMBS_RELAY_TOKEN).");
    const port = Number(values.port ?? process.env.PORT ?? 8787);
    const relay = await runRelay({ port, token });
    console.error(`Relay listening on ${relay.url}: connectors → /connect, MCP → /mcp`);
    await new Promise<never>(() => undefined);
  }

  if (command === "ios") {
    await runIosCommand(args[0], values.team, values.udid);
    return;
  }

  const pw = createAgentThumbs({
    ...(values.yes
      ? { policy: { requireApproval: false } }
      : { approver: process.stdin.isTTY ? ttyApprover() : macDialogApprover() }),
  });

  if (command === "devices") {
    const devices = await pw.devices();
    if (devices.length === 0) {
      console.log("No phones connected.");
      for (const problem of await pw.diagnose()) console.log(`- ${problem}`);
    }
    for (const d of devices) console.log(`${d.id}\t${d.name}\t${d.platform}\t${d.screen.width}x${d.screen.height}`);
    return;
  }

  const session = await pw.device(values.device);
  loadState(session);
  const duration = values.duration ? Number(values.duration) : undefined;

  switch (command) {
    case "observe":
      return show(session, await session.observe(), values.out);
    case "tap":
      return report(session, await session.tap(target(args[0])), values.out);
    case "long-press":
      return report(session, await session.longPress(target(args[0]), duration), values.out);
    case "swipe":
      return report(session, await session.swipe(target(args[0]), target(args[1]), duration), values.out);
    case "scroll": {
      const direction = args[0] as Direction;
      if (!["up", "down", "left", "right"].includes(direction)) fail("scroll needs up, down, left or right.");
      const amount = values.amount ? Number(values.amount) : undefined;
      return report(session, await session.scroll(direction, amount), values.out);
    }
    case "type":
      if (!args[0]) fail("type needs text.");
      return report(session, await session.type(args.join(" ")), values.out);
    case "key":
      if (!args[0]) fail("key needs a key name.");
      return report(session, await session.key(args[0] as Key), values.out);
    case "open":
      if (!args[0]) fail("open needs an app id.");
      return report(session, await session.openApp(args[0]), values.out);
    case "apps":
      for (const app of await session.listApps()) console.log(app.id);
      return;
    case "push":
      if (!args[0]) fail("push needs a file.");
      console.log(await session.pushMedia(resolve(args[0])));
      return;
    default:
      fail(`Unknown command "${command}".\n\n${USAGE}`);
  }
}

async function runIosCommand(sub: string | undefined, team: string | undefined, udid: string | undefined): Promise<void> {
  if (sub === "teams") {
    const teams = await findSigningTeams();
    if (teams.length === 0) fail("No Apple Development certificate found. Sign in to Xcode (Settings > Accounts).");
    for (const t of teams) {
      console.log(`${t.id}\t${t.name}\texpires ${t.expires?.toISOString().slice(0, 10) ?? "?"}`);
    }
    return;
  }
  if (sub === "devices") {
    const devices = await discoverIosDevices();
    if (devices.length === 0) console.log("No iPhones found. Connect one with a cable and unlock it.");
    for (const d of devices) {
      console.log(`${d.udid}\t${d.name}\t${d.osVersion ?? "?"}\t${d.blocker ? `blocked: ${d.blocker}` : "ready"}`);
    }
    return;
  }
  if (sub === "setup") {
    const chosen = pickTeam(await findSigningTeams(), team);
    console.error(`Using signing team ${chosen.name} (${chosen.id}).`);
    const provider = new WdaProvider({
      autoStart: true,
      team: chosen.id,
      ...(udid ? { udid } : {}),
      onLog: (l) => console.error(`[ios] ${l}`),
    });
    const drivers = await provider.discover();
    if (drivers.length === 0) {
      for (const problem of await provider.diagnose()) console.error(`- ${problem}`);
      fail("WebDriverAgent could not start.");
    }
    for (const d of drivers) console.error(`Ready: ${d.info.name} (${d.info.id}).`);
    console.error("Leave this running; agentthumbs will use these iPhones. Ctrl-C to stop.");
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
      process.on(signal, () => {
        provider.stop();
        process.exit(0);
      });
    }
    await new Promise<never>(() => undefined);
  }
  fail("Usage: agentthumbs ios <teams|devices|setup> [--team <id|name>] [--udid <udid>]");
}

async function runServiceCommand(
  sub: string | undefined,
  {
    name,
    approval,
    team,
    noIos,
    noPrepare,
  }: { name?: string; approval?: string; team?: string; noIos: boolean; noPrepare: boolean },
): Promise<void> {
  if (sub === "install") {
    if (!readCredentials(HOME)) fail("Run `agentthumbs login` first: the service uses the saved login.");
    if (approval && !["relay", "dialog", "off"].includes(approval)) fail(`Unknown approval mode "${approval}".`);
    const cli = currentCli();
    if (cli.ephemeral) {
      fail("Install agentthumbs first so the service has a stable path: npm install -g @appeeky/agentthumbs");
    }
    const paths = await installService({
      node: cli.node,
      bin: cli.bin,
      args: [
        ...(name ? ["--name", name] : []),
        ...(approval ? ["--approval", approval] : []),
        ...(team ? ["--team", team] : []),
        ...(noIos ? ["--no-ios"] : []),
        ...(noPrepare ? ["--no-prepare"] : []),
      ],
      home: HOME,
      path: servicePath(),
      ...(process.env.AGENTTHUMBS_HOME ? { agentthumbsHome: process.env.AGENTTHUMBS_HOME } : {}),
    });
    console.error(`Installed and started. Definition: ${paths.definition}\nLogs: ${paths.log}`);
    if (process.platform === "linux") {
      console.error("To keep it running while you are logged out: loginctl enable-linger $USER");
    }
    return;
  }
  if (sub === "uninstall") {
    console.error((await uninstallService(HOME)) ? "Stopped and removed the service." : "The service was not installed.");
    return;
  }
  if (sub === "status") {
    const status = await serviceStatus(HOME);
    console.log(`installed\t${status.installed ? "yes" : "no"}`);
    console.log(`running\t${status.running ? "yes" : "no"}`);
    if (status.installed) {
      console.log(`definition\t${status.paths.definition}`);
      console.log(`logs\t${status.paths.log}`);
    }
    return;
  }
  fail("Usage: agentthumbs service <install|uninstall|status> [--name n] [--approval relay|dialog|off] [--team t] [--no-ios] [--no-prepare]");
}

/**
 * Where serve connects, in order: --relay/--token (or AGENTTHUMBS_RELAY_URL
 * and AGENTTHUMBS_RELAY_TOKEN); AGENTTHUMBS_TOKEN, a connector token for a
 * hosted server (AGENTTHUMBS_SERVER, default the Appeeky API) whose relay is
 * looked up, for containers and CI where nobody can run `login`; then the
 * login saved by `agentthumbs login`.
 */
async function serveTarget(values: { relay?: string; token?: string }) {
  const saved = readCredentials(HOME);
  const flagRelay = values.relay ?? process.env.AGENTTHUMBS_RELAY_URL;
  const flagToken = values.token ?? process.env.AGENTTHUMBS_RELAY_TOKEN;
  if (flagRelay) {
    // A relay given on the command line never gets the saved token: it was issued for another server.
    if (!flagToken) fail("serve needs --token (or AGENTTHUMBS_RELAY_TOKEN) for that relay.");
    return { relayUrl: flagRelay, token: flagToken, saved, flagRelay };
  }
  const hostedToken = process.env.AGENTTHUMBS_TOKEN;
  if (!flagToken && hostedToken) {
    const server = normalizeServer(process.env.AGENTTHUMBS_SERVER ?? DEFAULT_SERVER);
    try {
      const { relay } = await discover(server);
      return { relayUrl: relay, token: hostedToken, saved: undefined, flagRelay: relay };
    } catch (error) {
      fail(`Could not find the relay of ${server}: ${(error as Error).message}`);
    }
  }
  const relayUrl = saved?.relay;
  const token = flagToken ?? saved?.token;
  if (!relayUrl || !token) {
    fail(
      "Not logged in. Run `agentthumbs login`, set AGENTTHUMBS_TOKEN, or pass --relay <wss url> and --token (or AGENTTHUMBS_RELAY_URL / _TOKEN).",
    );
  }
  return { relayUrl, token, saved, flagRelay: undefined };
}

function target(arg: string | undefined): Target {
  if (!arg) fail("Missing target: an element id or x,y.");
  const point = /^(\d+(?:\.\d+)?),(\d+(?:\.\d+)?)$/.exec(arg);
  if (point) return { x: Number(point[1]), y: Number(point[2]) };
  if (/^\d+$/.test(arg)) return { element: Number(arg) };
  fail(`"${arg}" is not an element id or x,y.`);
}

function report(session: DeviceSession, result: ActionResult, out: string | undefined): void {
  if (result.observation) show(session, result.observation, out);
  else console.log(`${result.action}: done`);
}

function show(session: DeviceSession, observation: Observation, out: string | undefined): void {
  mkdirSync(HOME, { recursive: true });
  const ext = observation.image.mimeType === "image/png" ? "png" : "jpg";
  const last = join(HOME, `last.${ext}`);
  writeFileSync(last, observation.image.data);
  if (out) writeFileSync(resolve(out), observation.image.data);
  saveState(session);
  console.log(describeObservation(observation));
  console.log(`\nScreenshot: ${out ? resolve(out) : last}`);
}

function statePath(session: DeviceSession): string {
  return join(HOME, "state", `${session.info.id.replace(/[^\w.-]/g, "_")}.json`);
}

function saveState(session: DeviceSession): void {
  const state = session.exportState();
  if (!state) return;
  mkdirSync(join(HOME, "state"), { recursive: true });
  writeFileSync(statePath(session), JSON.stringify(state));
}

function loadState(session: DeviceSession): void {
  try {
    const path = statePath(session);
    if (Date.now() - statSync(path).mtimeMs > STATE_TTL_MS) return;
    session.importState(JSON.parse(readFileSync(path, "utf8")) as ObservationState);
  } catch {
    // No saved observation yet.
  }
}

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

main().then(
  // Exit explicitly: the iPhone Mirroring helper may still be attached.
  () => process.exit(0),
  (error: unknown) => {
    const code = (error as { code?: string }).code;
    console.error(`${code ? `${code}: ` : ""}${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  },
);
