import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { PrepareReport, PrepareSettings } from "../../core/index.js";
import { requestedSettings } from "../../core/index.js";

/** Runs a command and returns stdout; injectable so the setup logic is testable off a Mac. */
export type Run = (bin: string, args: string[]) => Promise<string>;

type Log = (line: string) => void;

export const defaultRun: Run = (bin, args) =>
  new Promise((resolve, reject) => {
    execFile(bin, args, { timeout: 300_000, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) reject(new Error(`${bin} ${args.slice(0, 2).join(" ")} failed: ${String(stderr).trim() || error.message}`));
      else resolve(String(stdout));
    });
  });

/** iOS bundle ids: letters, digits, dashes and dots. Checked before they reach a command line. */
export function assertBundleId(appId: string): void {
  if (!/^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/.test(appId)) throw new Error(`"${appId}" is not a valid iOS bundle id.`);
}

/** `xcrun simctl` for one simulator. */
export class Simctl {
  constructor(
    readonly udid: string,
    private readonly run: Run = defaultRun,
  ) {}

  call(args: string[]): Promise<string> {
    return this.run("xcrun", ["simctl", ...args]);
  }

  /** True when this UDID is a booted simulator (and not a physical iPhone). */
  async isBootedSimulator(): Promise<boolean> {
    const json = JSON.parse(await this.call(["list", "devices", "booted", "-j"])) as {
      devices?: Record<string, Array<{ udid: string; state: string }>>;
    };
    return Object.values(json.devices ?? {}).some((list) => list.some((d) => d.udid === this.udid && d.state === "Booted"));
  }
}

/** iOS has a ladder of text sizes rather than a scale; the closest step to a scale. */
export function contentSizeFor(fontScale: number): string {
  if (fontScale >= 1.9) return "accessibility-extra-large";
  if (fontScale >= 1.6) return "accessibility-medium";
  if (fontScale >= 1.4) return "extra-extra-extra-large";
  if (fontScale >= 1.25) return "extra-extra-large";
  if (fontScale >= 1.1) return "extra-large";
  if (fontScale <= 0.9) return "medium";
  return "large";
}

/** The Simulator's current first language, from the global defaults. */
export async function currentLanguage(sim: Simctl): Promise<string | undefined> {
  const out = await sim.call(["spawn", sim.udid, "defaults", "read", "-g", "AppleLanguages"]).catch(() => "");
  return /"?([A-Za-z]{2,3}(?:-[A-Za-z0-9]+)*)"?/.exec(out.replace(/[()\s,]/g, " ").trim())?.[1];
}

/** Starts WebDriverAgent again on a Simulator after a reboot. */
export interface WdaStarter {
  /** Whether it can start WebDriverAgent at all (for example, a checkout exists). */
  available(): boolean;
  /** Resolves when WebDriverAgent answers on `url`. */
  start(udid: string, url: string, log: Log): Promise<void>;
}

export interface SimulatorPrepareOptions {
  /** The WebDriverAgent URL this Simulator is driven through. */
  wdaUrl: string;
  /** Restarts WebDriverAgent after a language reboot. Without one, the language changes without a reboot. */
  wda?: WdaStarter;
  run?: Run;
}

/**
 * Prepare settings on a booted iOS Simulator through simctl. Apps read the
 * language when they launch, but SpringBoard, the keyboard and permission
 * dialogs only after a reboot: when the language changes, the Simulator
 * reboots and WebDriverAgent is started again (only for a WebDriverAgent on
 * this machine). Otherwise the report says the system UI kept the old language.
 */
export async function prepareSimulator(
  sim: Simctl,
  settings: PrepareSettings,
  log: Log,
  options: SimulatorPrepareOptions,
): Promise<PrepareReport> {
  if (settings.appId !== undefined) assertBundleId(settings.appId);
  const report: PrepareReport = { applied: [], skipped: [] };
  const step = async (setting: string, fn: () => Promise<string | undefined>) => {
    try {
      const applied = await fn();
      if (applied) report.applied.push(applied);
    } catch (error) {
      const reason = (error instanceof Error ? error.message : String(error)).split("\n")[0]!;
      log(`could not set ${setting}: ${reason}`);
      report.skipped.push({ setting, reason });
    }
  };
  const appId = settings.appId;

  if (settings.locale) {
    const locale = settings.locale;
    await step("locale", async () => {
      const [language, ...rest] = locale.split("-");
      const region = rest.find((part) => /^([A-Z]{2}|\d{3})$/.test(part));
      const before = await currentLanguage(sim);
      await sim.call(["spawn", sim.udid, "defaults", "write", "-g", "AppleLanguages", "-array", locale]);
      await sim.call(["spawn", sim.udid, "defaults", "write", "-g", "AppleLocale", "-string", region ? `${language}_${region}` : language!]);
      if (!before || before === locale) return `language ${locale}`;
      const local = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?\/?$/.test(options.wdaUrl);
      if (options.wda?.available() && local) {
        log(`switching the Simulator from ${before} to ${locale} (reboots it, then restarts WebDriverAgent)`);
        await sim.call(["shutdown", sim.udid]);
        await sim.call(["boot", sim.udid]);
        await sim.call(["bootstatus", sim.udid, "-b"]);
        await options.wda.start(sim.udid, options.wdaUrl, log);
        return `language ${locale}`;
      }
      log(`language set without a reboot: system dialogs and the keyboard stay in ${before}`);
      return `language ${locale} (system dialogs and keyboard still in ${before})`;
    });
  }
  if (settings.fontScale !== undefined) {
    const size = contentSizeFor(settings.fontScale);
    await step("fontScale", async () => {
      await sim.call(["ui", sim.udid, "content_size", size]);
      return `text size ${size}`;
    });
  }
  if (settings.theme) {
    const theme = settings.theme;
    await step("theme", async () => {
      await sim.call(["ui", sim.udid, "appearance", theme]);
      return `${theme} mode`;
    });
  }
  if (settings.network && settings.network !== "normal") {
    report.skipped.push({
      setting: "network",
      reason: "the Simulator shares the Mac's network; use Network Link Conditioner on the Mac",
    });
  } else if (settings.network) {
    report.applied.push("normal network");
  }

  if (appId) await sim.call(["terminate", sim.udid, appId]).catch(() => "");
  let fresh = false;
  if (settings.installPath) {
    const path = settings.installPath;
    await step("install", async () => {
      if (settings.clearData && appId) {
        await sim.call(["uninstall", sim.udid, appId]).catch(() => "");
        fresh = true;
      }
      const { app, cleanup } = await unpackApp(path, options.run ?? defaultRun);
      try {
        log(`installing ${app}`);
        await sim.call(["install", sim.udid, app]);
      } finally {
        await cleanup();
      }
      return fresh ? `fresh install of ${appId}` : "app installed";
    });
  }
  if (settings.clearData && appId) {
    if (!fresh) {
      await step("clearData", async () => {
        const container = (await sim.call(["get_app_container", sim.udid, appId, "data"]).catch(() => "")).trim();
        // System apps such as Reminders keep their data outside the app container.
        if (!container) throw new Error(`no data container for ${appId} (not installed, or a system app)`);
        for (const entry of await readdir(container).catch(() => [] as string[])) {
          await rm(join(container, entry), { recursive: true, force: true });
        }
        return `cleared data of ${appId}`;
      });
    }
    // Permission answers are data too: forget them so prompts show again.
    await sim.call(["privacy", sim.udid, "reset", "all", appId]).catch(() => "");
  }
  return report;
}

/**
 * The .app to install from a prepare download: an .app directory as is, or a
 * zip holding one, unpacked into a temp directory the caller cleans up.
 */
export async function unpackApp(path: string, run: Run): Promise<{ app: string; cleanup: () => Promise<void> }> {
  if (path.endsWith(".app")) return { app: path, cleanup: async () => undefined };
  const dir = await mkdtemp(join(tmpdir(), "agentthumbs-ios-app-"));
  const cleanup = () => rm(dir, { recursive: true, force: true });
  try {
    await run("ditto", ["-x", "-k", path, dir]);
    const app = await findApp(dir);
    if (!app) throw new Error("the zip holds no .app (zip a Simulator build's .app folder)");
    return { app, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

async function findApp(dir: string, depth = 0): Promise<string | undefined> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) if (entry.isDirectory() && entry.name.endsWith(".app")) return join(dir, entry.name);
  if (depth >= 2) return undefined;
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === "__MACOSX") continue;
    const found = await findApp(join(dir, entry.name), depth + 1);
    if (found) return found;
  }
  return undefined;
}

/**
 * Prepare on a physical iPhone over WebDriverAgent: only the appearance can
 * change (WebDriverAgent's /wda/device/appearance). Everything else is skipped
 * with the reason.
 */
export async function prepareIphone(
  settings: PrepareSettings,
  setAppearance: (theme: "light" | "dark") => Promise<void>,
): Promise<PrepareReport> {
  const report: PrepareReport = { applied: [], skipped: [] };
  const reasons: Record<string, string> = {
    locale: "the language of a physical iPhone can only be changed in its Settings app",
    fontScale: "the text size of a physical iPhone can only be changed in its Settings app",
    network: "a physical iPhone keeps its own connection",
    install: "installing needs a Simulator build; a physical iPhone needs a signed build (TestFlight or Xcode)",
    clearData: "a physical iPhone's app data cannot be cleared from here; delete and reinstall the app",
  };
  for (const setting of requestedSettings(settings)) {
    if (setting === "theme") continue;
    report.skipped.push({ setting, reason: reasons[setting] ?? "not supported on a physical iPhone" });
  }
  if (settings.theme) {
    try {
      await setAppearance(settings.theme);
      report.applied.push(`${settings.theme} mode`);
    } catch (error) {
      report.skipped.push({ setting: "theme", reason: `WebDriverAgent could not change the appearance: ${(error as Error).message.split("\n")[0]}` });
    }
  }
  return report;
}

/** Where the Simulator writes crash reports on the Mac. */
export const DIAGNOSTIC_REPORTS = join(homedir(), "Library", "Logs", "DiagnosticReports");

/**
 * Crashes of one app since `since`, from the .ips reports the Simulator writes
 * on the Mac (one file per crash, JSON header on the first line). File times
 * are coarse, so a couple of seconds of slack.
 */
export async function simulatorCrashes(appId: string, since: Date, dir: string = DIAGNOSTIC_REPORTS): Promise<string[]> {
  assertBundleId(appId);
  let files: string[];
  try {
    files = (await readdir(dir)).filter((f) => f.endsWith(".ips")).sort();
  } catch {
    return [];
  }
  const crashes: string[] = [];
  for (const file of files) {
    const path = join(dir, file);
    const info = await stat(path).catch(() => undefined);
    if (!info || info.mtimeMs < since.getTime() - 2_000) continue;
    const crash = parseIpsHeader(await readFile(path, "utf8").catch(() => ""), appId);
    if (crash) crashes.push(crash);
  }
  return crashes;
}

/** One line about the crash when an .ips report belongs to the app, else undefined. */
export function parseIpsHeader(ips: string, appId: string): string | undefined {
  const [header, ...rest] = ips.split("\n");
  try {
    const meta = JSON.parse(header ?? "") as { bundleID?: string; app_name?: string };
    if (meta.bundleID !== appId) return undefined;
    let reason = "";
    try {
      const body = JSON.parse(rest.join("\n")) as { exception?: { type?: string; signal?: string }; termination?: { indicator?: string } };
      reason = [body.exception?.type, body.exception?.signal, body.termination?.indicator].filter(Boolean).join(" ");
    } catch {
      // Older or truncated reports: the header is enough.
    }
    return `${meta.app_name ?? appId} crashed${reason ? `: ${reason}` : ""}`;
  } catch {
    return undefined;
  }
}

const READY_TIMEOUT_MS = 5 * 60_000;

/**
 * Starts WebDriverAgent on a Simulator: builds once per simulator into
 * ~/.agentthumbs/wda-sim-build/<udid> from the WebDriverAgent checkout that
 * `agentthumbs ios setup` makes, then runs `xcodebuild test-without-building`.
 * The runner lives as long as this process.
 */
export class SimulatorWdaStarter implements WdaStarter {
  private readonly children = new Map<string, ChildProcess>();

  constructor(private readonly home = process.env.AGENTTHUMBS_HOME ?? join(homedir(), ".agentthumbs")) {}

  available(): boolean {
    return process.platform === "darwin" && existsSync(join(this.home, "WebDriverAgent"));
  }

  async start(udid: string, url: string, log: Log): Promise<void> {
    if (await answers(url)) return;
    const source = join(this.home, "WebDriverAgent");
    const buildDir = join(this.home, "wda-sim-build", udid);
    let xctestrun = await findXctestrun(buildDir);
    if (!xctestrun) {
      log("building WebDriverAgent for this Simulator (once, a few minutes)");
      await spawnAndWait("xcodebuild", [
        "build-for-testing",
        "-project",
        join(source, "WebDriverAgent.xcodeproj"),
        "-scheme",
        "WebDriverAgentRunner",
        "-destination",
        `id=${udid}`,
        "-derivedDataPath",
        buildDir,
      ]);
      xctestrun = await findXctestrun(buildDir);
      if (!xctestrun) throw new Error("the WebDriverAgent build produced no .xctestrun file");
    }
    log("starting WebDriverAgent");
    this.children.get(udid)?.kill();
    const child = spawn("xcodebuild", ["test-without-building", "-xctestrun", xctestrun, "-destination", `id=${udid}`], { stdio: "ignore" });
    this.children.set(udid, child);
    process.once("exit", () => child.kill());
    const deadline = Date.now() + READY_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) throw new Error(`WebDriverAgent exited before it was ready (code ${child.exitCode})`);
      if (await answers(url)) return;
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
    throw new Error("WebDriverAgent did not come back in time after the Simulator restarted");
  }

  stop(): void {
    for (const child of this.children.values()) child.kill();
    this.children.clear();
  }
}

async function answers(url: string): Promise<boolean> {
  try {
    const response = await fetch(`${url.replace(/\/$/, "")}/status`, { signal: AbortSignal.timeout(2_000) });
    return response.ok;
  } catch {
    return false;
  }
}

async function findXctestrun(dir: string): Promise<string | undefined> {
  const products = join(dir, "Build", "Products");
  const file = (await readdir(products).catch(() => [] as string[])).find((f) => f.endsWith(".xctestrun"));
  return file ? join(products, file) : undefined;
}

function spawnAndWait(command: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: "ignore" });
    child.on("error", (error) => reject(new Error(`${command} could not start: ${error.message}`)));
    child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`${command} ${args[0]} failed (exit ${code ?? "?"})`))));
  });
}
