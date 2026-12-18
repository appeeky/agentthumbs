import type { NetworkProfile, PrepareReport, PrepareSettings } from "../../core/index.js";
import type { RunOptions } from "./adb.js";

/** The parts of Adb that prepare uses; tests pass a fake. */
export interface AdbLike {
  readonly serial?: string;
  run(args: string[], options?: RunOptions): Promise<string>;
  shell(args: string[], options?: RunOptions): Promise<string>;
}

type Log = (line: string) => void;

/** Android package names: letters, digits, underscores and dots. Checked before they reach a shell. */
export function assertPackageName(appId: string): void {
  if (!/^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)+$/.test(appId)) {
    throw new Error(`"${appId}" is not a valid Android package name.`);
  }
}

export function isEmulator(serial: string | undefined): boolean {
  return serial?.startsWith("emulator-") ?? false;
}

const NETWORK_PROFILES: Record<Exclude<NetworkProfile, "offline">, { speed: string; delay: string }> = {
  normal: { speed: "full", delay: "none" },
  slow: { speed: "edge", delay: "edge" },
  flaky: { speed: "edge", delay: "500:3000" },
};

/**
 * Applies prepare settings over adb. Order: app install and data first (an
 * install may take minutes), then the language (it restarts the Android
 * runtime), then text size, theme and network. Each step is independent: one
 * the device refuses is listed in `skipped` and the rest still run.
 */
export interface PrepareAndroidOptions {
  /** How the wait for the Android runtime after a language switch polls; tests shorten it. */
  restart?: { timeoutMs?: number; pollMs?: number; settleMs?: number };
}

export async function prepareAndroid(
  adb: AdbLike,
  settings: PrepareSettings,
  log: Log = () => undefined,
  options: PrepareAndroidOptions = {},
): Promise<PrepareReport> {
  if (settings.appId !== undefined) assertPackageName(settings.appId);
  const report: PrepareReport = { applied: [], skipped: [] };
  const step = async (setting: string, fn: () => Promise<string | undefined>) => {
    try {
      const applied = await fn();
      if (applied) report.applied.push(applied);
    } catch (error) {
      const reason = firstLine(error);
      log(`could not set ${setting}: ${reason}`);
      report.skipped.push({ setting, reason });
    }
  };

  let freshInstall = false;
  if (settings.installPath) {
    await step("install", async () => {
      // A fresh install also drops the app's data, so clearData is done by uninstalling first.
      if (settings.clearData && settings.appId) {
        await adb.run(["uninstall", settings.appId]).catch(() => "");
        freshInstall = true;
      }
      log(`installing ${settings.installPath}`);
      await installApk(adb, settings.installPath!);
      return freshInstall ? `fresh install of ${settings.appId}` : "app installed";
    });
  }
  if (settings.clearData && settings.appId && !freshInstall) {
    await step("clearData", async () => {
      const out = await adb.shell(["pm", "clear", settings.appId!]);
      if (!/Success/i.test(out)) throw new Error(`pm clear failed (is ${settings.appId} installed?): ${out.trim()}`);
      return `cleared data of ${settings.appId}`;
    });
  }
  if (settings.locale) {
    const locale = settings.locale;
    await step("locale", async () => {
      await setLocale(adb, locale, log, options.restart);
      return `language ${locale}`;
    });
  }
  if (settings.fontScale !== undefined) {
    const scale = settings.fontScale;
    await step("fontScale", async () => {
      await adb.shell(["settings", "put", "system", "font_scale", String(scale)]);
      return `font scale ×${scale}`;
    });
  }
  if (settings.theme) {
    const theme = settings.theme;
    await step("theme", async () => {
      await adb.shell(["cmd", "uimode", "night", theme === "dark" ? "yes" : "no"]);
      return `${theme} theme`;
    });
  }
  if (settings.network) {
    const network = settings.network;
    if (!isEmulator(adb.serial)) {
      report.skipped.push({ setting: "network", reason: "network shaping needs an emulator; a physical phone keeps its own connection" });
    } else {
      await step("network", async () => {
        if (network === "offline") {
          await adb.shell(["cmd", "connectivity", "airplane-mode", "enable"]);
          return "offline (airplane mode)";
        }
        await adb.shell(["cmd", "connectivity", "airplane-mode", "disable"]).catch(() => "");
        const profile = NETWORK_PROFILES[network];
        await adb.run(["emu", "network", "speed", profile.speed]);
        await adb.run(["emu", "network", "delay", profile.delay]);
        return `${network} network`;
      });
    }
  }
  return report;
}

/**
 * The system language is a read-only property for apps, so this needs root
 * (emulator google_apis images and userdebug builds allow it) and a restart of
 * the Android runtime, then waits for it to come back. Without root nothing is
 * changed, so a phone is never left half switched.
 */
export async function setLocale(
  adb: AdbLike,
  locale: string,
  log: Log,
  restart: PrepareAndroidOptions["restart"] = {},
): Promise<void> {
  // The running configuration is the truth: persist.sys.locale alone can say
  // en-US while apps run in another language.
  const current = await runningLocale(adb);
  if (current === locale) return;
  await adb.run(["root"]).catch(() => "");
  await adb.run(["wait-for-device"], { timeoutMs: 60_000 });
  const uid = (await adb.shell(["id", "-u"]).catch(() => "")).trim();
  if (uid !== "0") throw new Error("changing the language needs root (an emulator with a google_apis image, or a userdebug build)");
  log(`switching ${adb.serial ?? "the device"} to ${locale} (restarts the Android runtime)`);
  // Android 13+ keeps the language list in the system_locales setting, which wins
  // over persist.sys.locale once it is set; both have to change.
  await adb.shell(["settings", "put", "system", "system_locales", locale]);
  await adb.shell(["setprop", "persist.sys.locale", locale]);
  // SettingsProvider writes to disk a moment later; a runtime restart before then loses the value.
  await waitForPersistedSetting(adb, "system_locales", locale);
  const before = await systemServerPid(adb);
  await adb.shell(["setprop", "ctl.restart", "zygote"]);
  await waitForRuntimeRestart(adb, before, restart);
  const now = await runningLocale(adb);
  if (now !== locale) throw new Error(`the device runs in ${now ?? "an unknown language"} after switching to ${locale}`);
}

/**
 * The language apps actually get, from the running configuration
 * (`am get-config`: "config: mcc310-mnc260-tr-rTR-ldltr-…" is tr-TR), or
 * undefined when it can't be read.
 */
export async function runningLocale(adb: Pick<AdbLike, "shell">): Promise<string | undefined> {
  const out = await adb.shell(["am", "get-config"]).catch(() => "");
  const config = /^config:\s*(\S+)/m.exec(out)?.[1];
  if (!config) return undefined;
  const parts = config.split("-");
  const i = parts.findIndex((part) => /^[a-z]{2,3}$/.test(part));
  if (i < 0) return undefined;
  const region = /^r([A-Z]{2}|\d{3})$/.exec(parts[i + 1] ?? "")?.[1];
  return region ? `${parts[i]}-${region}` : parts[i];
}

/** Waits until a system setting is in settings_system.xml (readable with root), or a few seconds when it can't be read. */
async function waitForPersistedSetting(adb: Pick<AdbLike, "shell">, name: string, value: string, pauseMs = 3_000): Promise<void> {
  for (let attempt = 0; attempt < 20; attempt++) {
    const xml = await adb.shell(["cat", "/data/system/users/0/settings_system.xml"]).catch(() => "");
    if (!xml.includes(name)) break; // not readable as text here: fall back to a fixed wait
    // XML or Android's binary XML (ABX): either way the value follows the name closely.
    const at = xml.indexOf(name);
    if (xml.slice(at, at + name.length + 120).includes(value)) return;
    await sleep(500);
  }
  await sleep(pauseMs);
}

async function systemServerPid(adb: Pick<AdbLike, "shell">): Promise<string> {
  return (await adb.shell(["pidof", "system_server"]).catch(() => "")).trim();
}

/**
 * Waits until the Android runtime is back after a zygote restart.
 * `sys.boot_completed` stays "1" through the restart, so the new
 * system_server's pid and a package manager that answers are the signal, with
 * a short pause for the launcher to come up.
 */
export async function waitForRuntimeRestart(
  adb: Pick<AdbLike, "shell">,
  previousPid: string,
  options: { timeoutMs?: number; pollMs?: number; settleMs?: number } = {},
): Promise<void> {
  const { timeoutMs = 180_000, pollMs = 1_000, settleMs = 3_000 } = options;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await sleep(pollMs);
    const pid = await systemServerPid(adb);
    if (!pid || pid === previousPid) continue;
    const pm = await adb.shell(["pm", "path", "android"]).catch(() => "");
    const booted = await adb.shell(["getprop", "sys.boot_completed"]).catch(() => "");
    if (pm.includes("package:") && booted.trim() === "1") {
      await sleep(settleMs);
      return;
    }
  }
  throw new Error("the Android runtime did not come back in time");
}

export async function installApk(adb: Pick<AdbLike, "run">, apkPath: string): Promise<void> {
  // -g grants runtime permissions, which is what most test runs want; retry without it for old images.
  await adb
    .run(["install", "-r", "-g", apkPath], { timeoutMs: 300_000 })
    .catch(() => adb.run(["install", "-r", apkPath], { timeoutMs: 300_000 }));
}

/**
 * Crashes of one app since `since`, from the crash log buffer. The time is
 * compared on the device's clock (emulators follow the host's).
 */
export async function androidCrashes(adb: Pick<AdbLike, "run">, appId: string, since: Date): Promise<string[]> {
  assertPackageName(appId);
  const epoch = (since.getTime() / 1000).toFixed(3);
  const out = await adb
    .run(["logcat", "-b", "crash", "-d", "-v", "brief", "-t", epoch], { timeoutMs: 15_000 })
    .catch(() => "");
  return [...new Set(parseCrashes(out, appId))];
}

/** Pulls `FATAL EXCEPTION` and native crash headers for one package out of a crash buffer dump. */
export function parseCrashes(logcat: string, appId: string): string[] {
  const crashes: string[] = [];
  const lines = logcat.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.includes("FATAL EXCEPTION") && !line.includes("Fatal signal")) continue;
    const block = lines.slice(i, i + 6).join("\n");
    if (!block.includes(appId)) continue;
    const reason = lines
      .slice(i + 1, i + 6)
      .map((l) => l.replace(/^[A-Z]\/[^:]+:\s*/, "").trim())
      .find((l) => /(Exception|Error|signal)/.test(l) && !l.startsWith("Process:"));
    crashes.push((reason ?? line.replace(/^[A-Z]\/[^:]+:\s*/, "")).slice(0, 300));
  }
  return crashes;
}

function firstLine(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).split("\n")[0]!;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
