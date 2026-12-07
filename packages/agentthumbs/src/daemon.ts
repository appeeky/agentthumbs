import { execFile } from "node:child_process";
import { mkdirSync, realpathSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

/**
 * Runs `agentthumbs serve` as a background service that starts at login and
 * restarts when it stops: a launchd agent on macOS, a systemd user unit on
 * Linux. The service reads the credentials saved by `agentthumbs login`, so no
 * token is written into the service definition.
 */

const run = promisify(execFile);

export const SERVICE_LABEL = "com.appeeky.agentthumbs";
export const SYSTEMD_UNIT = "agentthumbs.service";

export interface ServiceSpec {
  /** Absolute path of the node binary. */
  node: string;
  /** Absolute path of agentthumbs' bin.js. */
  bin: string;
  /** Extra `serve` arguments, for example ["--name", "mac-mini"]. Never a token. */
  args: string[];
  /** agentthumbs home, for logs and credentials. */
  home: string;
  /** PATH the service runs with, so adb, xcrun and iproxy are found. */
  path: string;
  /** Set when AGENTTHUMBS_HOME is not the default. */
  agentthumbsHome?: string;
}

export interface ServicePaths {
  definition: string;
  log: string;
}

function xml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export function launchdPlist(spec: ServiceSpec, log: string): string {
  const args = [spec.node, spec.bin, "serve", ...spec.args].map((a) => `    <string>${xml(a)}</string>`).join("\n");
  const env = [
    `    <key>PATH</key>\n    <string>${xml(spec.path)}</string>`,
    ...(spec.agentthumbsHome ? [`    <key>AGENTTHUMBS_HOME</key>\n    <string>${xml(spec.agentthumbsHome)}</string>`] : []),
  ].join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${SERVICE_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${env}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>ProcessType</key>
  <string>Background</string>
  <key>StandardOutPath</key>
  <string>${xml(log)}</string>
  <key>StandardErrorPath</key>
  <string>${xml(log)}</string>
</dict>
</plist>
`;
}

/** systemd quoting: wrap in double quotes, escape backslashes, quotes and %. */
function systemdQuote(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%")}"`;
}

export function systemdUnit(spec: ServiceSpec, log: string): string {
  const exec = [spec.node, spec.bin, "serve", ...spec.args].map(systemdQuote).join(" ");
  const env = [
    `Environment=${systemdQuote(`PATH=${spec.path}`)}`,
    ...(spec.agentthumbsHome ? [`Environment=${systemdQuote(`AGENTTHUMBS_HOME=${spec.agentthumbsHome}`)}`] : []),
  ].join("\n");
  return `[Unit]
Description=agentthumbs: share this computer's phones with a relay
After=network-online.target
Wants=network-online.target

[Service]
ExecStart=${exec}
${env}
Restart=always
RestartSec=10
StandardOutput=append:${log}
StandardError=append:${log}

[Install]
WantedBy=default.target
`;
}

export function servicePaths(home: string, platform: NodeJS.Platform = process.platform): ServicePaths {
  const log = join(home, "logs", "serve.log");
  if (platform === "darwin") return { definition: join(homedir(), "Library", "LaunchAgents", `${SERVICE_LABEL}.plist`), log };
  if (platform === "linux") return { definition: join(homedir(), ".config", "systemd", "user", SYSTEMD_UNIT), log };
  throw new Error(`agentthumbs service is supported on macOS and Linux, not ${platform}.`);
}

/** PATH for the service: the current one plus the usual Android SDK and Homebrew folders. */
export function servicePath(current = process.env.PATH ?? ""): string {
  const extra = [
    process.env.ANDROID_HOME && join(process.env.ANDROID_HOME, "platform-tools"),
    process.env.ANDROID_SDK_ROOT && join(process.env.ANDROID_SDK_ROOT, "platform-tools"),
    join(homedir(), "Library", "Android", "sdk", "platform-tools"),
    join(homedir(), "Android", "Sdk", "platform-tools"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
  ].filter((p): p is string => Boolean(p));
  const parts = [...current.split(":").filter(Boolean), ...extra];
  return [...new Set(parts)].join(":");
}

/** The node and bin.js of the running CLI, resolved through symlinks. */
export function currentCli(): { node: string; bin: string; ephemeral: boolean } {
  const bin = realpathSync(process.argv[1] ?? "");
  return { node: process.execPath, bin, ephemeral: /[\\/]_npx[\\/]/.test(bin) };
}

async function uid(): Promise<string> {
  return String(process.getuid?.() ?? (await run("id", ["-u"])).stdout.trim());
}

export async function installService(spec: ServiceSpec, platform: NodeJS.Platform = process.platform): Promise<ServicePaths> {
  const paths = servicePaths(spec.home, platform);
  mkdirSync(dirname(paths.log), { recursive: true });
  mkdirSync(dirname(paths.definition), { recursive: true });
  if (platform === "darwin") {
    const domain = `gui/${await uid()}`;
    // Replace a running copy so a reinstall picks up new arguments.
    await run("launchctl", ["bootout", `${domain}/${SERVICE_LABEL}`]).catch(() => undefined);
    writeFileSync(paths.definition, launchdPlist(spec, paths.log));
    await run("launchctl", ["bootstrap", domain, paths.definition]);
    await run("launchctl", ["enable", `${domain}/${SERVICE_LABEL}`]).catch(() => undefined);
  } else {
    writeFileSync(paths.definition, systemdUnit(spec, paths.log));
    await run("systemctl", ["--user", "daemon-reload"]);
    await run("systemctl", ["--user", "enable", "--now", SYSTEMD_UNIT]);
    await run("systemctl", ["--user", "restart", SYSTEMD_UNIT]);
  }
  return paths;
}

export async function uninstallService(home: string, platform: NodeJS.Platform = process.platform): Promise<boolean> {
  const paths = servicePaths(home, platform);
  const existed = existsSync(paths.definition);
  if (platform === "darwin") {
    await run("launchctl", ["bootout", `gui/${await uid()}/${SERVICE_LABEL}`]).catch(() => undefined);
  } else {
    await run("systemctl", ["--user", "disable", "--now", SYSTEMD_UNIT]).catch(() => undefined);
  }
  rmSync(paths.definition, { force: true });
  if (platform === "linux") await run("systemctl", ["--user", "daemon-reload"]).catch(() => undefined);
  return existed;
}

export async function serviceStatus(
  home: string,
  platform: NodeJS.Platform = process.platform,
): Promise<{ installed: boolean; running: boolean; paths: ServicePaths }> {
  const paths = servicePaths(home, platform);
  const installed = existsSync(paths.definition);
  let running = false;
  if (installed) {
    if (platform === "darwin") {
      const out = await run("launchctl", ["print", `gui/${await uid()}/${SERVICE_LABEL}`]).catch(() => undefined);
      running = Boolean(out && /state = running/.test(out.stdout));
    } else {
      const out = await run("systemctl", ["--user", "is-active", SYSTEMD_UNIT]).catch(() => undefined);
      running = out?.stdout.trim() === "active";
    }
  }
  return { installed, running, paths };
}
