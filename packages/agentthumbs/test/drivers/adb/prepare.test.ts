import { describe, expect, it } from "vitest";
import { androidCrashes, parseCrashes, prepareAndroid, runningLocale, type AdbLike } from "../../../src/drivers/adb/index.js";

const fast = { pollMs: 1, settleMs: 0, timeoutMs: 1_000 };

/** A fake adb that records commands and answers like an emulator. */
function fakeAdb(serial: string, options: { locale?: string; root?: boolean; pmClear?: string; logcat?: string } = {}) {
  const calls: string[] = [];
  let locale = options.locale ?? "en-US";
  let pid = "100";
  const adb: AdbLike = {
    serial,
    async run(args) {
      calls.push(args.join(" "));
      if (args[0] === "logcat") return options.logcat ?? "";
      return "";
    },
    async shell(args) {
      const cmd = args.join(" ");
      calls.push(`shell ${cmd}`);
      if (cmd === "am get-config") return `config: mcc310-mnc260-${locale.replace("-", "-r")}-ldltr-sw411dp\n`;
      if (cmd === "id -u") return options.root === false ? "2000\n" : "0\n";
      if (cmd.startsWith("settings put system system_locales")) locale = args.at(-1)!;
      if (cmd.startsWith("cat /data/system")) return `<setting name="system_locales" value="${locale}" />`;
      if (cmd === "pidof system_server") return pid;
      if (cmd === "setprop ctl.restart zygote") pid = "200";
      if (cmd === "pm path android") return "package:/system/framework/framework-res.apk";
      if (cmd === "getprop sys.boot_completed") return "1";
      if (cmd.startsWith("pm clear")) return options.pmClear ?? "Success";
      return "";
    },
  };
  return { adb, calls };
}

describe("prepareAndroid", () => {
  it("installs fresh, switches the language with a runtime restart, then text, theme and network", async () => {
    const { adb, calls } = fakeAdb("emulator-5554");
    const report = await prepareAndroid(
      adb,
      { installPath: "/tmp/x/app.apk", appId: "com.example.notes", clearData: true, locale: "es-MX", fontScale: 1.3, theme: "dark", network: "flaky" },
      () => undefined,
      { restart: fast },
    );
    expect(report).toEqual({
      applied: ["fresh install of com.example.notes", "language es-MX", "font scale ×1.3", "dark theme", "flaky network"],
      skipped: [],
    });
    const order = [
      "uninstall com.example.notes",
      "install -r -g /tmp/x/app.apk",
      "root",
      "shell id -u",
      "shell settings put system system_locales es-MX",
      "shell setprop persist.sys.locale es-MX",
      "shell setprop ctl.restart zygote",
      "shell settings put system font_scale 1.3",
      "shell cmd uimode night yes",
      "shell cmd connectivity airplane-mode disable",
      "emu network speed edge",
      "emu network delay 500:3000",
    ];
    let last = -1;
    for (const step of order) {
      const at = calls.indexOf(step, last + 1);
      expect(at, step).toBeGreaterThan(last);
      last = at;
    }
    expect(calls).not.toContain("shell pm clear com.example.notes");
  });

  it("leaves the language alone when the device already runs it", async () => {
    const { adb, calls } = fakeAdb("emulator-5554", { locale: "tr-TR" });
    const report = await prepareAndroid(adb, { locale: "tr-TR" });
    expect(report.applied).toEqual(["language tr-TR"]);
    expect(calls).toEqual(["shell am get-config"]);
  });

  it("skips the language without root and changes nothing", async () => {
    const { adb, calls } = fakeAdb("R5CT1234", { root: false });
    const report = await prepareAndroid(adb, { locale: "ja-JP", theme: "light" });
    expect(report.applied).toEqual(["light theme"]);
    expect(report.skipped).toEqual([{ setting: "locale", reason: expect.stringMatching(/needs root/) }]);
    expect(calls.some((c) => c.includes("system_locales") || c.includes("persist.sys.locale"))).toBe(false);
  });

  it("shapes the network on emulators only, and turns on airplane mode for offline", async () => {
    const phone = fakeAdb("R5CT1234");
    const physical = await prepareAndroid(phone.adb, { network: "slow" });
    expect(physical.skipped).toEqual([{ setting: "network", reason: expect.stringMatching(/needs an emulator/) }]);
    expect(phone.calls).toEqual([]);

    const emu = fakeAdb("emulator-5556");
    expect((await prepareAndroid(emu.adb, { network: "offline" })).applied).toEqual(["offline (airplane mode)"]);
    expect(emu.calls).toEqual(["shell cmd connectivity airplane-mode enable"]);
  });

  it("clears data with pm clear, and skips it when the app is missing", async () => {
    const ok = fakeAdb("emulator-5554");
    expect((await prepareAndroid(ok.adb, { appId: "com.example.notes", clearData: true })).applied).toEqual(["cleared data of com.example.notes"]);
    expect(ok.calls).toEqual(["shell pm clear com.example.notes"]);

    const missing = fakeAdb("emulator-5554", { pmClear: "Failed" });
    const report = await prepareAndroid(missing.adb, { appId: "com.example.notes", clearData: true });
    expect(report.skipped[0]).toMatchObject({ setting: "clearData" });
  });

  it("refuses package names that could reach a shell", async () => {
    const { adb } = fakeAdb("emulator-5554");
    await expect(prepareAndroid(adb, { appId: "com.example-app.x", clearData: true })).rejects.toThrow(/valid Android package/);
  });

  it("reads the running locale from am get-config", async () => {
    const shell = async () => "config: mcc310-mnc260-tr-rTR-ldltr-sw411dp-w411dp\n";
    expect(await runningLocale({ shell })).toBe("tr-TR");
  });
});

describe("crashes", () => {
  const LOG = [
    "--------- beginning of crash",
    "E/AndroidRuntime( 4321): FATAL EXCEPTION: main",
    "E/AndroidRuntime( 4321): Process: com.example.notes, PID: 4321",
    "E/AndroidRuntime( 4321): java.lang.IllegalStateException: boom",
    "E/AndroidRuntime( 4321): \tat com.example.notes.Main.onCreate(Main.kt:10)",
    "E/AndroidRuntime( 5555): FATAL EXCEPTION: main",
    "E/AndroidRuntime( 5555): Process: com.other.app, PID: 5555",
    "E/AndroidRuntime( 5555): java.lang.NullPointerException",
  ].join("\n");

  it("keeps the app's own crashes", () => {
    expect(parseCrashes(LOG, "com.example.notes")).toEqual(["java.lang.IllegalStateException: boom"]);
  });

  it("asks logcat for the crash buffer since the given time", async () => {
    const { adb, calls } = fakeAdb("emulator-5554", { logcat: LOG });
    const crashes = await androidCrashes(adb, "com.example.notes", new Date("2026-12-18T10:00:00.250Z"));
    expect(crashes).toEqual(["java.lang.IllegalStateException: boom"]);
    expect(calls).toEqual([`logcat -b crash -d -v brief -t ${(Date.parse("2026-12-18T10:00:00.250Z") / 1000).toFixed(3)}`]);
  });
});
