import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { describe, expect, it } from "vitest";
import { AgentThumbs, type PrepareSettings } from "../src/core/index.js";
import { downloadPackage, normalizeLocale, validatePrepare } from "../src/prepare.js";
import { LocalPhoneService } from "../src/service.js";
import { toToolResult } from "../src/tools.js";
import { FakeDriver, provider } from "./core/fake-driver.js";

describe("validatePrepare", () => {
  it("accepts a full request and canonicalizes the locale", () => {
    const plan = validatePrepare({
      method: "prepare",
      locale: "es-mx",
      fontScale: 1.3,
      theme: "dark",
      network: "flaky",
      install: { url: "https://example.com/app.apk", sha256: "A".repeat(64) },
      appId: "com.example.notes",
      clearData: true,
    });
    expect(plan).toEqual({
      settings: { locale: "es-MX", fontScale: 1.3, theme: "dark", network: "flaky", appId: "com.example.notes", clearData: true },
      install: { url: "https://example.com/app.apk", sha256: "a".repeat(64) },
    });
  });

  it("accepts scripts and numeric regions", () => {
    expect(normalizeLocale("zh-Hans-CN")).toBe("zh-Hans-CN");
    expect(normalizeLocale("es-419")).toBe("es-419");
    expect(normalizeLocale("tr")).toBe("tr");
  });

  it.each([
    [{ locale: "english" }, /BCP 47/],
    [{ locale: "en_US" }, /BCP 47/],
    [{ locale: "en-US; rm -rf /" }, /BCP 47/],
    [{ fontScale: 3 }, /0.85 to 2.0/],
    [{ fontScale: 0.5 }, /0.85 to 2.0/],
    [{ theme: "sepia" }, /light or dark/],
    [{ network: "5g" }, /network must be/],
    [{ install: { url: "http://example.com/app.apk" } }, /https/],
    [{ install: { url: "file:///etc/passwd" } }, /https/],
    [{ install: { url: "https://example.com/a.apk", sha256: "abc" } }, /64 hex/],
    [{ appId: "com.example;reboot" }, /not a valid package name/],
    [{ clearData: true }, /needs the appId/],
  ])("refuses %j", (fields, message) => {
    expect(() => validatePrepare({ method: "prepare", ...(fields as object) })).toThrow(message);
  });
});

function fakeFetch(body: Buffer, init: { status?: number; url?: string; length?: number } = {}): typeof fetch {
  return (async () => {
    const response = new Response(body, {
      status: init.status ?? 200,
      headers: init.length !== undefined ? { "content-length": String(init.length) } : {},
    });
    Object.defineProperty(response, "url", { value: init.url ?? "https://example.com/app.apk" });
    return response;
  }) as unknown as typeof fetch;
}

describe("downloadPackage", () => {
  const body = Buffer.from("fake apk bytes");
  const sha = createHash("sha256").update(body).digest("hex");

  it("downloads into a temp dir, checks the sha256 and cleans up", async () => {
    const { file, cleanup } = await downloadPackage("https://example.com/builds/app.apk", { sha256: sha, fetch: fakeFetch(body) });
    expect(file.endsWith("app.apk")).toBe(true);
    expect(readFileSync(file)).toEqual(body);
    await cleanup();
    expect(existsSync(dirname(file))).toBe(false);
  });

  it("refuses a sha256 mismatch", async () => {
    await expect(downloadPackage("https://example.com/app.apk", { sha256: "0".repeat(64), fetch: fakeFetch(body) })).rejects.toThrow(
      /sha256 mismatch/,
    );
  });

  it("refuses packages over the size cap, announced or not", async () => {
    await expect(downloadPackage("https://example.com/app.apk", { maxBytes: 4, fetch: fakeFetch(body, { length: body.length }) })).rejects.toThrow(
      /larger than/,
    );
    await expect(downloadPackage("https://example.com/app.apk", { maxBytes: 4, fetch: fakeFetch(body) })).rejects.toThrow(/larger than/);
  });

  it("refuses plain http and redirects away from https", async () => {
    await expect(downloadPackage("http://example.com/app.apk", { fetch: fakeFetch(body) })).rejects.toThrow(/https/);
    await expect(downloadPackage("https://example.com/app.apk", { fetch: fakeFetch(body, { url: "http://evil.example/app.apk" }) })).rejects.toThrow(
      /redirected/,
    );
  });

  it("reports HTTP errors", async () => {
    await expect(downloadPackage("https://example.com/app.apk", { fetch: fakeFetch(Buffer.alloc(0), { status: 404 }) })).rejects.toThrow(/HTTP 404/);
  });
});

class PreparingDriver extends FakeDriver {
  received: PrepareSettings | undefined;
  installed: string | undefined;
  async prepare(settings: PrepareSettings) {
    this.received = settings;
    if (settings.installPath) this.installed = readFileSync(settings.installPath, "utf8");
    return { applied: ["language es-MX"], skipped: [{ setting: "network", reason: "needs an emulator" }] };
  }
  async crashes(appId: string, since: Date) {
    return [`${appId} crashed after ${since.toISOString()}`];
  }
}

describe("LocalPhoneService prepare", () => {
  it("downloads the install, hands the driver a local path and removes it after", async () => {
    const driver = new PreparingDriver();
    const service = new LocalPhoneService(new AgentThumbs({ providers: [provider(driver)] }), {
      download: { fetch: fakeFetch(Buffer.from("apk")) },
    });
    const result = await service.invoke({
      method: "prepare",
      locale: "es-MX",
      network: "slow",
      install: { url: "https://example.com/app.apk" },
      appId: "com.example.notes",
    });
    expect(result).toEqual({ kind: "prepared", applied: ["language es-MX"], skipped: [{ setting: "network", reason: "needs an emulator" }] });
    expect(driver.installed).toBe("apk");
    expect(driver.received).toMatchObject({ locale: "es-MX", network: "slow", appId: "com.example.notes" });
    expect(existsSync(driver.received!.installPath!)).toBe(false);
    expect(toToolResult(result).content[0]).toMatchObject({ text: expect.stringContaining("Skipped network: needs an emulator") });
  });

  it("skips every setting on a driver that cannot prepare, without failing", async () => {
    const service = new LocalPhoneService(new AgentThumbs({ providers: [provider(new FakeDriver())] }));
    const result = await service.invoke({ method: "prepare", locale: "ja-JP", theme: "dark", appId: "com.example.notes", clearData: true });
    expect(result).toEqual({
      kind: "prepared",
      applied: [],
      skipped: ["locale", "theme", "clearData"].map((setting) => ({ setting, reason: "the fake driver cannot change device settings" })),
    });
  });

  it("throws on a bad request instead of skipping", async () => {
    const service = new LocalPhoneService(new AgentThumbs({ providers: [provider(new FakeDriver())] }));
    await expect(service.invoke({ method: "prepare", locale: "not a locale" })).rejects.toThrow(/BCP 47/);
  });

  it("refuses prepare when the owner turned it off", async () => {
    const driver = new PreparingDriver();
    const service = new LocalPhoneService(new AgentThumbs({ providers: [provider(driver)] }), { prepare: false });
    await expect(service.invoke({ method: "prepare", theme: "dark" })).rejects.toMatchObject({ code: "METHOD_DISABLED" });
    expect(driver.received).toBeUndefined();
  });

  it("never asks the approver", async () => {
    let asked = false;
    const thumbs = new AgentThumbs({
      providers: [provider(new PreparingDriver())],
      approver: async () => ((asked = true), false),
      policy: { approveUnlabeledTaps: true },
    });
    await new LocalPhoneService(thumbs).invoke({ method: "prepare", theme: "dark" });
    expect(asked).toBe(false);
  });

  it("reads crashes since a time and checks the input", async () => {
    const service = new LocalPhoneService(new AgentThumbs({ providers: [provider(new PreparingDriver())] }));
    await expect(service.invoke({ method: "crashes", appId: "com.example.notes", since: "2026-12-18T10:00:00Z" })).resolves.toEqual({
      kind: "crashes",
      crashes: ["com.example.notes crashed after 2026-12-18T10:00:00.000Z"],
    });
    await expect(service.invoke({ method: "crashes", appId: "com.example.notes", since: "yesterday" })).rejects.toThrow(/ISO time/);
    const plain = new LocalPhoneService(new AgentThumbs({ providers: [provider(new FakeDriver())] }));
    await expect(plain.invoke({ method: "crashes", appId: "com.example.notes", since: "2026-12-18T10:00:00Z" })).rejects.toThrow(
      /cannot read crash reports/,
    );
  });

  it("answers unknown methods with UNKNOWN_METHOD", async () => {
    const service = new LocalPhoneService(new AgentThumbs({ providers: [provider(new FakeDriver())] }));
    await expect(service.invoke({ method: "teleport" } as never)).rejects.toMatchObject({ code: "UNKNOWN_METHOD" });
  });
});
