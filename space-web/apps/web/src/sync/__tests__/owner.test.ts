import { describe, expect, it, vi } from "vitest";
import { createMemoryHub, flushChannel } from "../channel";
import { createOwnerManager } from "../owner";
import { createMemoryLockProvider } from "../testing";

describe("single-owner election", () => {
  it("first control is owner; second control in same browser is read-only", async () => {
    const hub = createMemoryHub();
    const locks = createMemoryLockProvider();
    const a = createOwnerManager({
      channel: hub.createChannel(),
      instanceId: "A",
      lockProvider: locks,
    });
    await a.start();
    expect(a.mode()).toBe("owner");
    const b = createOwnerManager({
      channel: hub.createChannel(),
      instanceId: "B",
      lockProvider: locks,
    });
    await b.start();
    expect(b.mode()).toBe("readonly");
    expect(a.mode()).toBe("owner");
    a.stop();
    b.stop();
  });

  it("takeover steals ownership and the old owner demotes itself", async () => {
    const hub = createMemoryHub();
    const locks = createMemoryLockProvider();
    const a = createOwnerManager({
      channel: hub.createChannel(),
      instanceId: "A",
      lockProvider: locks,
    });
    const b = createOwnerManager({
      channel: hub.createChannel(),
      instanceId: "B",
      lockProvider: locks,
    });
    await a.start();
    await b.start();
    expect(a.mode()).toBe("owner");
    expect(b.mode()).toBe("readonly");

    b.takeover();
    await flushChannel();
    await flushChannel();
    expect(b.mode()).toBe("owner");
    expect(a.mode()).toBe("readonly");
    a.stop();
    b.stop();
  });

  it("owner stop frees the slot; waiting control takes over", async () => {
    const hub = createMemoryHub();
    const locks = createMemoryLockProvider();
    const a = createOwnerManager({
      channel: hub.createChannel(),
      instanceId: "A",
      lockProvider: locks,
    });
    const b = createOwnerManager({
      channel: hub.createChannel(),
      instanceId: "B",
      lockProvider: locks,
    });
    await a.start();
    await b.start();
    a.stop();
    await flushChannel();
    // B reacts to the off heartbeat and re-elects.
    await new Promise((r) => setTimeout(r, 20));
    await flushChannel();
    expect(b.mode()).toBe("owner");
    b.stop();
  });

  it("heartbeat fallback elects one owner without Web Locks", async () => {
    const hub = createMemoryHub();
    const a = createOwnerManager({
      channel: hub.createChannel(),
      instanceId: "A",
      lockProvider: null,
      electWaitMs: 30,
      heartbeatMs: 20,
    });
    await a.start();
    expect(a.mode()).toBe("owner");
    const b = createOwnerManager({
      channel: hub.createChannel(),
      instanceId: "B",
      lockProvider: null,
      electWaitMs: 30,
      heartbeatMs: 20,
    });
    await b.start();
    expect(b.mode()).toBe("readonly");
    a.stop();
    b.stop();
  });
});

describe("reload without an 'off' message", () => {
  it("a read-only tab claims the slot once the old page's lock is gone", async () => {
    vi.useFakeTimers();
    try {
      const hub = createMemoryHub();
      const locks = createMemoryLockProvider();
      // Old page: holds the lock, then vanishes without stop() (no "off" broadcast), like a reload.
      const held = await locks.request("vivic:control-owner:lock", { ifAvailable: true, steal: false });
      const fresh = createOwnerManager({ channel: hub.createChannel(), instanceId: "N", lockProvider: locks });
      await fresh.start();
      expect(fresh.mode()).toBe("readonly");
      held?.release();
      await vi.advanceTimersByTimeAsync(2500);
      expect(fresh.mode()).toBe("owner");
      fresh.stop();
    } finally { vi.useRealTimers(); }
  });
});

it("retries after a revoked owner loses the lock without a subsequent off broadcast", async () => {
  vi.useFakeTimers();
  const locks = createMemoryLockProvider();
  const owner = createOwnerManager({ channel: createMemoryHub().createChannel(), instanceId: "A", lockProvider: locks });
  try {
    await owner.start();
    const replacement = await locks.request("vivic:control-owner:lock", { steal: true });
    await vi.advanceTimersByTimeAsync(2100);
    expect(owner.mode()).toBe("readonly");
    replacement!.release();
    await vi.advanceTimersByTimeAsync(2100);
    expect(owner.mode()).toBe("owner");
  } finally { owner.stop(); vi.useRealTimers(); }
});

it("releases a grant arriving after stop", async () => {
  const handle = { release: vi.fn(), onRevoked: vi.fn() };
  let grant!: (value: typeof handle) => void;
  const owner = createOwnerManager({ channel: createMemoryHub().createChannel(), instanceId: "A",
    lockProvider: { request: () => new Promise(resolve => { grant = resolve; }) } });
  const started = owner.start();
  owner.stop();
  grant(handle);
  await started;
  expect(handle.release).toHaveBeenCalledOnce();
  expect(owner.mode()).toBe("readonly");
});
