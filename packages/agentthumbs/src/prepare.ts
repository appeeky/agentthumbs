import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, extname, join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { NetworkProfile, PrepareSettings, Theme } from "./core/index.js";
import { InvocationError } from "./errors.js";
import type { Invocation } from "./protocol.js";

/** Largest app package `prepare` downloads. */
export const MAX_PACKAGE_BYTES = 500 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 10 * 60_000;

const THEMES: readonly Theme[] = ["light", "dark"];
const NETWORKS: readonly NetworkProfile[] = ["normal", "slow", "flaky", "offline"];

export type PrepareInvocation = Extract<Invocation, { method: "prepare" }>;

/** A checked prepare request: settings for the driver, plus what to download first. */
export interface PreparePlan {
  settings: Omit<PrepareSettings, "installPath">;
  install?: { url: string; sha256?: string };
}

/**
 * Checks a prepare invocation. Throws an InvocationError for a bad request
 * (an invalid locale, a non-https URL, a malformed sha256); whether a device
 * can take a valid setting is the driver's call, reported as skipped.
 */
export function validatePrepare(invocation: PrepareInvocation): PreparePlan {
  const settings: PreparePlan["settings"] = {};
  if (invocation.locale !== undefined) settings.locale = normalizeLocale(invocation.locale);
  if (invocation.fontScale !== undefined) {
    const scale = invocation.fontScale;
    if (typeof scale !== "number" || !Number.isFinite(scale) || scale < 0.85 || scale > 2) {
      throw new InvocationError(`fontScale must be a number from 0.85 to 2.0 (got ${String(scale)}).`);
    }
    settings.fontScale = scale;
  }
  if (invocation.theme !== undefined) {
    if (!THEMES.includes(invocation.theme)) throw new InvocationError(`theme must be light or dark (got ${String(invocation.theme)}).`);
    settings.theme = invocation.theme;
  }
  if (invocation.network !== undefined) {
    if (!NETWORKS.includes(invocation.network)) {
      throw new InvocationError(`network must be one of ${NETWORKS.join(", ")} (got ${String(invocation.network)}).`);
    }
    settings.network = invocation.network;
  }
  if (invocation.appId !== undefined) {
    if (typeof invocation.appId !== "string" || !/^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)+$/.test(invocation.appId)) {
      throw new InvocationError(`"${String(invocation.appId)}" is not a valid package name or bundle id.`);
    }
    settings.appId = invocation.appId;
  }
  if (invocation.clearData !== undefined) {
    if (typeof invocation.clearData !== "boolean") throw new InvocationError("clearData must be true or false.");
    if (invocation.clearData && !settings.appId) throw new InvocationError("clearData needs the appId of the app to clear.");
    settings.clearData = invocation.clearData;
  }
  const plan: PreparePlan = { settings };
  if (invocation.install !== undefined) {
    const { url, sha256 } = invocation.install ?? {};
    if (typeof url !== "string") throw new InvocationError("install needs a url.");
    httpsUrl(url);
    if (sha256 !== undefined && (typeof sha256 !== "string" || !/^[a-f0-9]{64}$/i.test(sha256))) {
      throw new InvocationError("install.sha256 must be 64 hex characters.");
    }
    plan.install = { url, ...(sha256 ? { sha256: sha256.toLowerCase() } : {}) };
  }
  return plan;
}

/**
 * A BCP 47 tag of the shape devices understand: language, optional script,
 * optional region ("es-MX", "zh-Hans-CN", "es-419"). Returned in canonical case.
 */
export function normalizeLocale(locale: unknown): string {
  if (typeof locale !== "string" || !/^[A-Za-z]{2,3}(-[A-Za-z]{4})?(-([A-Za-z]{2}|\d{3}))?$/.test(locale)) {
    throw new InvocationError(`"${String(locale)}" is not a BCP 47 locale like en-US or es-MX.`);
  }
  try {
    return Intl.getCanonicalLocales(locale)[0]!;
  } catch {
    throw new InvocationError(`"${locale}" is not a BCP 47 locale like en-US or es-MX.`);
  }
}

function httpsUrl(url: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new InvocationError(`"${url}" is not a URL.`);
  }
  if (parsed.protocol !== "https:") throw new InvocationError(`Only https:// downloads are allowed (got ${parsed.protocol}//).`);
  return parsed;
}

export interface DownloadOptions {
  sha256?: string;
  maxBytes?: number;
  fetch?: typeof fetch;
}

/**
 * Downloads an app package over https into a fresh temp directory, refusing
 * anything over `maxBytes` and checking the sha256 when one is given. The
 * caller must call `cleanup`, which removes the directory; on any failure the
 * directory is already gone.
 */
export async function downloadPackage(
  url: string,
  { sha256, maxBytes = MAX_PACKAGE_BYTES, fetch: fetcher = fetch }: DownloadOptions = {},
): Promise<{ file: string; cleanup: () => Promise<void> }> {
  const parsed = httpsUrl(url);
  const response = await fetcher(url, { redirect: "follow", signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
  // A redirect may not downgrade to plain http.
  if (response.url && !response.url.startsWith("https:")) throw new InvocationError("The download redirected away from https.");
  if (!response.ok || !response.body) throw new InvocationError(`Could not download ${parsed.host}${parsed.pathname}: HTTP ${response.status}.`);
  const length = Number(response.headers.get("content-length") ?? 0);
  if (length > maxBytes) throw new InvocationError(`The app package is larger than ${Math.round(maxBytes / 1024 / 1024)} MB.`);

  const dir = await mkdtemp(join(tmpdir(), "agentthumbs-app-"));
  const cleanup = () => rm(dir, { recursive: true, force: true });
  const name = basename(decodeURIComponent(parsed.pathname)).replace(/[^\w.-]/g, "_") || "app";
  const file = join(dir, extname(name) ? name : `${name}.bin`);
  const hash = createHash("sha256");
  let bytes = 0;
  const meter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      bytes += chunk.length;
      if (bytes > maxBytes) {
        callback(new InvocationError(`The app package is larger than ${Math.round(maxBytes / 1024 / 1024)} MB.`));
        return;
      }
      hash.update(chunk);
      callback(null, chunk);
    },
  });
  try {
    await pipeline(Readable.fromWeb(response.body as import("node:stream/web").ReadableStream), meter, createWriteStream(file));
    const digest = hash.digest("hex");
    if (sha256 && digest !== sha256.toLowerCase()) {
      throw new InvocationError(`sha256 mismatch: expected ${sha256.toLowerCase()}, got ${digest}.`);
    }
  } catch (error) {
    await cleanup();
    throw error;
  }
  return { file, cleanup };
}
