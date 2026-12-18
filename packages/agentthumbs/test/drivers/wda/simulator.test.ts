import { mkdtemp, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  contentSizeFor,
  parseIpsHeader,
  prepareIphone,
  prepareSimulator,
  Simctl,
  simulatorCrashes,
  type Run,
  type WdaStarter,
} from "../../../src/drivers/wda/index.js";

const UDID = "11111111-2222-3333-4444-555555555555";

function fakeRun(language = "en-US", container = ""): { run: Run; calls: string[] } {
  const calls: string[] = [];
  const run: Run = async (bin, args) => {
    calls.push([bin, ...args].join(" ").replace("xcrun simctl ", "").replace(UDID, "U"));
    if (args.includes("read") && args.includes("AppleLanguages")) return `(\n    "${language}"\n)\n`;
    if (args.includes("get_app_container")) {
      if (!container) throw new Error("No such app");
      return `${container}\n`;
    }
    return "";
  };
  return { run, calls };
}

const starter = (started: string[], available = true): WdaStarter => ({
  available: () => available,
  start: async (udid, url) => void started.push(`${udid} ${url}`),
});

describe("prepareSimulator", () => {
  it("sets language, text size and appearance, then installs the app fresh", async () => {
    const { run, calls } = fakeRun("es-MX");
    const report = await prepareSimulator(
      new Simctl(UDID, run),
      { locale: "es-MX", fontScale: 1.3, theme: "dark", network: "slow", installPath: "/tmp/x/Notes.app", appId: "com.example.notes", clearData: true },
      () => undefined,
      { wdaUrl: "http://localhost:8100", run },
    );
    expect(report).toEqual({
      applied: ["language es-MX", "text size extra-extra-large", "dark mode", "fresh install of com.example.notes"],
      skipped: [{ setting: "network", reason: expect.stringMatching(/Network Link Conditioner/) }],
    });
    expect(calls).toEqual([
      "spawn U defaults read -g AppleLanguages",
      "spawn U defaults write -g AppleLanguages -array es-MX",
      "spawn U defaults write -g AppleLocale -string es_MX",
      "ui U content_size extra-extra-large",
      "ui U appearance dark",
      "terminate U com.example.notes",
      "uninstall U com.example.notes",
      "install U /tmp/x/Notes.app",
      "privacy U reset all com.example.notes",
    ]);
  });

  it("reboots for a language change and starts WebDriverAgent again when it runs on this Mac", async () => {
    const { run, calls } = fakeRun("en-US");
    const started: string[] = [];
    const report = await prepareSimulator(new Simctl(UDID, run), { locale: "ja-JP" }, () => undefined, {
      wdaUrl: "http://127.0.0.1:8100",
      wda: starter(started),
    });
    expect(calls.slice(3)).toEqual(["shutdown U", "boot U", "bootstatus U -b"]);
    expect(started).toEqual([`${UDID} http://127.0.0.1:8100`]);
    expect(report.applied).toEqual(["language ja-JP"]);
  });

  it("says the system UI kept the old language when it cannot reboot", async () => {
    for (const options of [{ wdaUrl: "http://localhost:8100" }, { wdaUrl: "http://10.0.0.5:8100", wda: starter([]) }, { wdaUrl: "http://localhost:8100", wda: starter([], false) }]) {
      const { run, calls } = fakeRun("en-US");
      const report = await prepareSimulator(new Simctl(UDID, run), { locale: "ja-JP" }, () => undefined, options);
      expect(report.applied).toEqual(["language ja-JP (system dialogs and keyboard still in en-US)"]);
      expect(calls).not.toContain("shutdown U");
    }
  });

  it("clears the data container and permission answers", async () => {
    const container = await mkdtemp(join(tmpdir(), "sim-container-"));
    await writeFile(join(container, "notes.db"), "x");
    const { run, calls } = fakeRun("en-US", container);
    const report = await prepareSimulator(new Simctl(UDID, run), { appId: "com.example.notes", clearData: true }, () => undefined, {
      wdaUrl: "http://localhost:8100",
    });
    expect(report.applied).toEqual(["cleared data of com.example.notes"]);
    expect(calls).toContain("privacy U reset all com.example.notes");
    const missing = fakeRun("en-US");
    const skipped = await prepareSimulator(new Simctl(UDID, missing.run), { appId: "com.apple.reminders", clearData: true }, () => undefined, {
      wdaUrl: "http://localhost:8100",
    });
    expect(skipped.skipped[0]).toMatchObject({ setting: "clearData" });
  });

  it("maps text scales onto the iOS ladder", () => {
    expect(contentSizeFor(1)).toBe("large");
    expect(contentSizeFor(0.85)).toBe("medium");
    expect(contentSizeFor(1.15)).toBe("extra-large");
    expect(contentSizeFor(2)).toBe("accessibility-extra-large");
  });
});

describe("prepareIphone", () => {
  it("changes only the appearance and skips the rest with reasons", async () => {
    const themes: string[] = [];
    const report = await prepareIphone(
      { locale: "es-MX", fontScale: 1.3, theme: "dark", network: "slow", installPath: "/tmp/a.zip", appId: "com.example.notes", clearData: true },
      async (theme) => void themes.push(theme),
    );
    expect(themes).toEqual(["dark"]);
    expect(report.applied).toEqual(["dark mode"]);
    expect(report.skipped.map((s) => s.setting)).toEqual(["locale", "fontScale", "network", "install", "clearData"]);
    expect(report.skipped[0]!.reason).toMatch(/Settings app/);
  });

  it("skips the appearance when WebDriverAgent refuses", async () => {
    const report = await prepareIphone({ theme: "light" }, async () => {
      throw new Error("unknown command");
    });
    expect(report).toEqual({ applied: [], skipped: [{ setting: "theme", reason: expect.stringMatching(/unknown command/) }] });
  });
});

describe("simulator crashes", () => {
  const ips = (bundleID: string) =>
    `${JSON.stringify({ bundleID, app_name: "Notes", bug_type: "309" })}\n${JSON.stringify({ exception: { type: "EXC_CRASH", signal: "SIGABRT" } })}`;

  it("reads .ips headers for the app", () => {
    expect(parseIpsHeader(ips("com.example.notes"), "com.example.notes")).toBe("Notes crashed: EXC_CRASH SIGABRT");
    expect(parseIpsHeader(ips("com.other"), "com.example.notes")).toBeUndefined();
    expect(parseIpsHeader("not json", "com.example.notes")).toBeUndefined();
  });

  it("lists reports written since the given time", async () => {
    const dir = await mkdtemp(join(tmpdir(), "diag-"));
    await writeFile(join(dir, "Notes-old.ips"), ips("com.example.notes"));
    await utimes(join(dir, "Notes-old.ips"), new Date("2026-01-01"), new Date("2026-01-01"));
    await writeFile(join(dir, "Notes-new.ips"), ips("com.example.notes"));
    await writeFile(join(dir, "Other-new.ips"), ips("com.other"));
    expect(await simulatorCrashes("com.example.notes", new Date(Date.now() - 60_000), dir)).toEqual(["Notes crashed: EXC_CRASH SIGABRT"]);
  });
});
