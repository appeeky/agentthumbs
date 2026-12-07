import { describe, expect, it, vi } from "vitest";
import { AgentThumbs, PolicyError, type ApprovalRequest } from "../src/core/index.js";
import { Connector } from "../src/connector.js";

const request: ApprovalRequest = {
  device: { id: "adb:x", name: "x", platform: "android", driver: "adb", screen: { width: 1, height: 1 } },
  action: "tap",
  label: "Post",
  reason: 'Tapping "Post" may publish, send or pay for something.',
};

describe("Connector with a shared AgentThumbs", () => {
  it("sends local actions to the fallback approver", async () => {
    const thumbs = new AgentThumbs({ providers: [] });
    const connector = new Connector({ relayUrl: "ws://127.0.0.1:1", token: "t", thumbs });
    const fallback = vi.fn(async () => true);

    await expect(connector.approver(fallback)(request)).resolves.toBe(true);
    expect(fallback).toHaveBeenCalledWith(request);
  });

  it("refuses local actions when there is no fallback", async () => {
    const connector = new Connector({ relayUrl: "ws://127.0.0.1:1", token: "t", thumbs: new AgentThumbs({ providers: [] }) });

    await expect(connector.approver()(request)).rejects.toBeInstanceOf(PolicyError);
  });
});

describe("Connector joining a relay", () => {
  it("says hello before a slow scan finishes, then reports the phones", async () => {
    const { createServer } = await import("node:http");
    const { RelayHub } = await import("../src/relay.js");
    const { FakeDriver, provider } = await import("./core/fake-driver.js");

    const hub = new RelayHub({ authenticate: () => "me" });
    const server = createServer();
    server.on("upgrade", (req, socket, head) => void hub.handleUpgrade(req, socket, head));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;

    // A provider that takes a while to find its phone, like WebDriverAgent starting up.
    let release!: () => void;
    const ready = new Promise<void>((resolve) => (release = resolve));
    const fast = provider(new FakeDriver([]));
    const slow = { name: "slow", discover: async () => (await ready, fast.discover()) };
    const connector = new Connector({
      relayUrl: `ws://127.0.0.1:${port}`,
      token: "t",
      name: "mini",
      helloTimeoutMs: 50,
      thumbs: new AgentThumbs({ providers: [slow] }),
    });

    try {
      connector.start();
      await expect.poll(() => hub.connectors("me").length).toBe(1);
      expect(hub.connectors("me")[0]).toMatchObject({ name: "mini", devices: [] });
      expect(hub.connectors("me")[0]!.problems[0]).toMatch(/Still looking for phones/);

      release();
      await expect.poll(() => hub.devices("me").length).toBe(1);
      expect(hub.connectors("me")[0]!.problems).toEqual([]);
    } finally {
      connector.stop();
      hub.close();
      server.close();
    }
  });
});
