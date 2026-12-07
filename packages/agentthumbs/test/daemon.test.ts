import { describe, expect, it } from "vitest";
import { launchdPlist, servicePath, systemdUnit, type ServiceSpec } from "../src/daemon.js";

const spec: ServiceSpec = {
  node: "/usr/local/bin/node",
  bin: "/usr/local/lib/node_modules/@appeeky/agentthumbs/dist/bin.js",
  args: ["--name", "Erencan's <Mac> & mini"],
  home: "/Users/e/.agentthumbs",
  path: "/usr/bin:/bin",
};

describe("service definitions", () => {
  it("writes a launchd agent that runs serve and keeps it alive", () => {
    const plist = launchdPlist(spec, "/Users/e/.agentthumbs/logs/serve.log");
    expect(plist).toContain("<string>com.appeeky.agentthumbs</string>");
    expect(plist).toContain("<string>serve</string>");
    expect(plist).toContain("<string>Erencan's &lt;Mac&gt; &amp; mini</string>");
    expect(plist).toContain("<key>KeepAlive</key>\n  <true/>");
    expect(plist).not.toMatch(/token/i);
  });

  it("writes a systemd unit with quoted arguments", () => {
    const unit = systemdUnit({ ...spec, args: ["--name", 'say "hi" 100%'] }, "/home/e/.agentthumbs/logs/serve.log");
    expect(unit).toContain('ExecStart="/usr/local/bin/node" "/usr/local/lib/node_modules/@appeeky/agentthumbs/dist/bin.js" "serve" "--name" "say \\"hi\\" 100%%"');
    expect(unit).toContain("Restart=always");
    expect(unit).toContain('Environment="PATH=/usr/bin:/bin"');
  });

  it("adds the Android SDK folder to PATH once", () => {
    const path = servicePath("/usr/bin:/custom");
    expect(path.split(":")[0]).toBe("/usr/bin");
    expect(path).toContain("platform-tools");
    expect(path.split(":").filter((p) => p === "/usr/bin")).toHaveLength(1);
  });
});
