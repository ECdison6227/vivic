import { afterEach, expect, it, vi } from "vitest";
import { startDisplaySession } from "../displaySession";

const ticket = "t".repeat(43);
const snapshot = {
  epoch: "core-a", seq: 0, version: 1, commands: [],
  cards: [{ id: "pin", status: "active", pinned: true, blocks: [{ type: "text", text: "内容" }] }],
  state: { mode: "board", focus: null, zoom: 1 },
};
class NativeEvents extends EventTarget {
  static instance: NativeEvents;
  onerror?: () => void;
  close = vi.fn();
  readonly url: string;
  constructor(url: string) { super(); this.url = url; NativeEvents.instance = this; }
  send(event: string, data: unknown) { this.dispatchEvent(new MessageEvent(event, { data: JSON.stringify(data) })); }
}
let stop: (() => void) | undefined;
afterEach(() => { stop?.(); vi.unstubAllGlobals(); vi.useRealTimers(); });

it.each(["", "https://vivic.edsionc.top/core"])("uses a one-time stream ticket and resumes polling with base %s", async base => {
  vi.useFakeTimers();
  vi.stubGlobal("EventSource", NativeEvents);
  vi.stubGlobal("TransformStream", undefined);
  vi.stubGlobal("AbortController", undefined);
  const onAction = vi.fn(), onCard = vi.fn(), onRemoved = vi.fn(), onUnauthorized = vi.fn();
  const fetchImpl = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ ticket }))
    .mockResolvedValueOnce(Response.json({ ...snapshot, seq: 2, cards: [],
      commands: [{ seq: 1, command: { type: "next" } }, { seq: 2, command: { type: "board" } }] }))
    .mockResolvedValueOnce(new Response(null, { status: 401 }));
  stop = startDisplaySession({ base, token: "fixture", fetchImpl, onAction, onCard, onRemoved, onConnected: vi.fn(), onUnauthorized });
  await vi.advanceTimersByTimeAsync(0);
  const events = NativeEvents.instance;
  expect(events.url).toBe(base + "/api/display/events?ticket=" + ticket);
  expect(fetchImpl.mock.calls[0][0]).toBe(base + "/api/display/stream-token");
  expect(new Headers(fetchImpl.mock.calls[0][1]?.headers).get("Authorization")).toBe("Bearer fixture");
  events.send("snapshot", snapshot);
  events.send("remote", { seq: 1, command: { type: "next" } });
  expect(onCard.mock.calls[0][0].id).toBe("pin");
  expect(onAction.mock.calls).toEqual([[{ type: "state", state: snapshot.state }], [{ type: "next" }]]);
  events.onerror!();
  await vi.advanceTimersByTimeAsync(0);
  expect(events.close).toHaveBeenCalledOnce();
  expect(onRemoved).toHaveBeenCalledWith("pin");
  expect(onAction.mock.calls.slice(2)).toEqual([[{ type: "board" }]]);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(onUnauthorized).toHaveBeenCalledOnce();
  expect(fetchImpl.mock.calls.map(([path]) => path)).toEqual([base + "/api/display/stream-token", base + "/api/display/state", base + "/api/display/state"]);
});

it("forwards an explicit removal before the card was seen in the display feed", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("EventSource", NativeEvents);
  const onRemoved = vi.fn();
  const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ ticket }));
  stop = startDisplaySession({ token: "fixture", fetchImpl, onRemoved, onAction: vi.fn(), onCard: vi.fn(),
    onConnected: vi.fn(), onUnauthorized: vi.fn() });
  await vi.advanceTimersByTimeAsync(0);
  NativeEvents.instance.send("removed", "panel:loaded-separately");
  expect(onRemoved).toHaveBeenCalledExactlyOnceWith("panel:loaded-separately");
});

it("falls back when a native stream stalls before the first snapshot, and ignores late messages", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("EventSource", NativeEvents);
  const fetchImpl = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ ticket }))
    .mockResolvedValueOnce(Response.json(snapshot));
  const onAction = vi.fn(), onCard = vi.fn();
  stop = startDisplaySession({ token: "fixture", fetchImpl, onAction, onCard, onRemoved: vi.fn(), onConnected: vi.fn(), onUnauthorized: vi.fn() });
  await vi.advanceTimersByTimeAsync(10_000);
  NativeEvents.instance.send("remote", { seq: 1, command: { type: "next" } });
  expect(NativeEvents.instance.close).toHaveBeenCalledOnce();
  expect(onCard).toHaveBeenCalledOnce();
  expect(onAction.mock.calls).toEqual([[{ type: "state", state: snapshot.state }]]);
});

it("shows only fresh, new captions across streaming and polling; identical snapshots do not wake the screen", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("EventSource", NativeEvents);
  const at = Date.now();
  const first = { text: "屏幕已打开。", at };
  const second = { text: "明天的行程在这里。", at: at + 1 };
  const onSay = vi.fn(), onCard = vi.fn(), onDiagnostic = vi.fn();
  const fetchImpl = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ ticket }))
    .mockImplementation(async () => Response.json({ ...snapshot, say: second }));
  stop = startDisplaySession({ token: "fixture", fetchImpl, onAction: vi.fn(), onCard,
    onRemoved: vi.fn(), onConnected: vi.fn(), onUnauthorized: vi.fn(), onSay, onDiagnostic });
  await vi.advanceTimersByTimeAsync(0);
  const events = NativeEvents.instance;
  events.send("snapshot", { ...snapshot, say: { text: "过期", at: at - 8000 } });
  expect(onSay).not.toHaveBeenCalled();
  events.send("say", first);
  events.send("say", first);
  events.send("say", { text: 1, at });
  await vi.advanceTimersByTimeAsync(1);
  events.onerror!();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(onSay.mock.calls).toEqual([[first], [second]]);
  expect(onCard).toHaveBeenCalledOnce();
  expect(onDiagnostic).toHaveBeenCalledWith(expect.stringContaining("EventSource disconnected"));
});

it("includes HTTP status when stream tickets are rejected or snapshot polling fails", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("EventSource", NativeEvents);
  const onDiagnostic = vi.fn();
  const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(null, { status: 403 }))
    .mockResolvedValueOnce(new Response(null, { status: 502 }));
  stop = startDisplaySession({ token: "fixture", fetchImpl, onAction: vi.fn(), onCard: vi.fn(), onRemoved: vi.fn(),
    onConnected: vi.fn(), onUnauthorized: vi.fn(), onDiagnostic });
  await vi.advanceTimersByTimeAsync(0);
  expect(onDiagnostic.mock.calls).toEqual([[expect.stringContaining("polling"), 403], [expect.stringContaining("snapshot"), 502]]);
});

it("recovers absolute state after a gap instead of replaying a relative move on an incorrect selection", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("EventSource", NativeEvents);
  const state = { mode: "card", focus: "new", zoom: 2 };
  const onAction = vi.fn();
  const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ ticket }))
    .mockResolvedValueOnce(Response.json({ ...snapshot, state, seq: 3, commands: [
      { seq: 1, command: { type: "next" } }, { seq: 3, command: { type: "prev" } },
    ] }));
  stop = startDisplaySession({ token: "fixture", fetchImpl, onAction, onCard: vi.fn(), onRemoved: vi.fn(),
    onConnected: vi.fn(), onUnauthorized: vi.fn() });
  await vi.advanceTimersByTimeAsync(0);
  NativeEvents.instance.send("snapshot", snapshot);
  NativeEvents.instance.send("remote", { seq: 3, command: { type: "next" } });
  await vi.advanceTimersByTimeAsync(0);
  expect(onAction.mock.calls).toEqual([[{ type: "state", state: snapshot.state }], [{ type: "state", state }]]);
});

it("projects the rail and stage independently, receives the reply caption once, and rejects stale restored reading", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("EventSource", NativeEvents);
  const at = Date.now();
  const stage = { cards: ["reply"], say: "到了。", at, messageId: "message" };
  const onAction = vi.fn(), onStage = vi.fn(), onSay = vi.fn(), onPersistent = vi.fn();
  const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ ticket }))
    .mockResolvedValueOnce(Response.json({ ...snapshot, epoch: "new-session", persistent: ["pin"], stage: null,
      state: { mode: "card", zoom: 2, focus: "reply" } }));
  stop = startDisplaySession({ token: "fixture", fetchImpl, onStage, onPersistent, onAction, onSay,
    onCard: vi.fn(), onRemoved: vi.fn(), onConnected: vi.fn(), onUnauthorized: vi.fn() });
  await vi.advanceTimersByTimeAsync(0);
  const events = NativeEvents.instance;
  events.send("snapshot", { ...snapshot, persistent: ["pin"], stage: null });
  events.send("stage", stage);
  events.send("say", { text: stage.say, at });
  expect(onPersistent).toHaveBeenCalledWith(["pin"]);
  expect(onStage.mock.calls).toEqual([[null], [stage]]);
  expect(onSay.mock.calls).toEqual([[{ text: stage.say, at }]]);
  // Reconnect after a plain reply renewed the stage. Only the snapshot's
  // dedicated caption can speak for that reply, even though stage.at is fresh.
  const renewed = { ...stage, at: at + 1 };
  events.send("snapshot", { ...snapshot, persistent: ["pin"], stage: renewed });
  expect(onStage).toHaveBeenLastCalledWith(renewed);
  expect(onSay.mock.calls).toEqual([[{ text: stage.say, at }]]);
  events.onerror!();
  await vi.advanceTimersByTimeAsync(0);
  expect(onAction).toHaveBeenLastCalledWith({ type: "state", state: { mode: "board", focus: null, zoom: 2 } });
  expect(onStage).toHaveBeenLastCalledWith(null);
});
