import { afterEach, describe, expect, it, vi } from "vitest";
import { STALL_MS } from "@/sync/coreMirror";
import { coreDirectFetch, startLegacyDisplaySession as startDisplaySession } from "../connection";

const snapshot = "/api/cards";
const cardStream = "/api/cards/stream?since=3";
const commandStream = "/api/display/stream";
const ready = "event: ready\ndata: {}\n\n";

function stream() {
  let body!: ReadableStreamDefaultController<Uint8Array>;
  const cancel = vi.fn();
  const response = new Response(new ReadableStream<Uint8Array>({
    start(controller) { body = controller; },
    cancel,
  }));
  return { response, cancel, send: (text: string) => body.enqueue(new TextEncoder().encode(text)), close: () => body.close() };
}

let stop: (() => void) | undefined;
afterEach(() => { stop?.(); stop = undefined; vi.useRealTimers(); });

describe("Direct Core connection", () => {
  it("only rewrites the card routes, preserves queries and request options, and adds bearer auth", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response());
    const direct = coreDirectFetch("test-device-token", fetchImpl);
    const { signal } = new AbortController();
    await direct("/api/core/cards", { signal, headers: { Accept: "application/json" } });
    await direct("/api/core/cards/stream?since=abc%2F1");
    await direct(commandStream);
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([snapshot, "/api/cards/stream?since=abc%2F1", commandStream]);
    expect(fetchImpl.mock.calls[0]?.[1]?.signal).toBe(signal);
    const headers = new Headers(fetchImpl.mock.calls[0]?.[1]?.headers);
    expect(headers.get("Accept")).toBe("application/json");
    for (const [, init] of fetchImpl.mock.calls) expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer test-device-token");
    await expect(direct("https://example.invalid/api/core/cards")).rejects.toThrow();
    await expect(direct("/api/core/cards/bin")).rejects.toThrow();
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it("follows the shared cursor, restores state and commands, and reconnects stalled or closed streams", async () => {
    vi.useFakeTimers();
    const cardStreams: ReturnType<typeof stream>[] = [];
    const commandStreams: ReturnType<typeof stream>[] = [];
    const fetchImpl = vi.fn<typeof fetch>(async input => {
      if (input === snapshot) return Response.json({ version: 3, cards: [] });
      const connection = stream();
      (input === commandStream ? commandStreams : cardStreams).push(connection);
      return connection.response;
    });
    const onAction = vi.fn();
    const onConnected = vi.fn();
    stop = startDisplaySession({ token: "test-device-token", fetchImpl, onAction, onConnected,
      onCard: vi.fn(), onRemoved: vi.fn(), onUnauthorized: vi.fn() });
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([snapshot, commandStream, cardStream]);
    commandStreams[0].send('event: state\ndata: {"focus":"card","zoom":2,');
    commandStreams[0].send('"mode":"card"}\n\n' + ready + 'event: command\ndata: {"type":"next"}\n\n');
    commandStreams[0].send('event: command\ndata: {"type":"zoom","level":99}\n\n');
    cardStreams[0].send('event: ready\ndata: {"version":4}\n\n');
    await vi.advanceTimersByTimeAsync(0);
    expect(onAction.mock.calls).toEqual([
      [{ type: "state", state: { focus: "card", zoom: 2, mode: "card" } }], [{ type: "next" }],
    ]);
    expect(onConnected).toHaveBeenLastCalledWith(true);
    cardStreams[0].close();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(onConnected).toHaveBeenLastCalledWith(false);
    expect(fetchImpl.mock.calls.at(-1)?.[0]).toBe("/api/cards/stream?since=4");
    cardStreams[1].send(ready);
    await vi.advanceTimersByTimeAsync(0);
    expect(onConnected).toHaveBeenLastCalledWith(true);
    await vi.advanceTimersByTimeAsync(STALL_MS);
    expect(commandStreams[0].cancel).toHaveBeenCalledOnce();
    expect(onConnected).toHaveBeenLastCalledWith(false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(commandStreams).toHaveLength(2);
  });

  it.each([snapshot, cardStream, commandStream])("stops both subscriptions once on a 401 from %s", async rejected => {
    vi.useFakeTimers();
    const fetchImpl = vi.fn<typeof fetch>(async input => {
      if (input === rejected) return new Response(null, { status: 401 });
      if (input === snapshot) return Response.json({ version: 3, cards: [] });
      return stream().response;
    });
    const onUnauthorized = vi.fn();
    stop = startDisplaySession({ token: "test-device-token", fetchImpl, onUnauthorized,
      onCard: vi.fn(), onRemoved: vi.fn(), onAction: vi.fn(), onConnected: vi.fn() });
    await vi.advanceTimersByTimeAsync(0);
    expect(onUnauthorized).toHaveBeenCalledOnce();
    const calls = fetchImpl.mock.calls.length;
    await vi.advanceTimersByTimeAsync(90_000);
    expect(fetchImpl).toHaveBeenCalledTimes(calls);
    expect(fetchImpl.mock.calls.every(([, init]) => init?.signal?.aborted)).toBe(true);
  });
});

it("retries a command stream that never returns headers", async () => {
  vi.useFakeTimers();
  const signals: AbortSignal[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    if (input === snapshot) return Response.json({ version: 3, cards: [] });
    if (input !== commandStream) return stream().response;
    const signal = init!.signal!;
    signals.push(signal);
    return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
  };
  stop = startDisplaySession({ token: "test", fetchImpl, onAction: vi.fn(), onCard: vi.fn(),
    onRemoved: vi.fn(), onConnected: vi.fn(), onUnauthorized: vi.fn() });
  await vi.advanceTimersByTimeAsync(STALL_MS + 1000);
  expect(signals.map(signal => signal.aborted)).toEqual([true, false]);
});

it("lets an absolute state supersede moves received before the first snapshot", async () => {
  vi.useFakeTimers();
  let resolveSnapshot!: (response: Response) => void;
  const commands = stream();
  const fetchImpl: typeof fetch = async input => {
    if (input === snapshot) return new Promise(resolve => { resolveSnapshot = resolve; });
    return input === commandStream ? commands.response : stream().response;
  };
  const onAction = vi.fn();
  stop = startDisplaySession({ token: "test", fetchImpl, onAction, onCard: vi.fn(), onRemoved: vi.fn(),
    onConnected: vi.fn(), onUnauthorized: vi.fn() });
  commands.send('event: command\ndata: {"type":"next"}\n\nevent: state\ndata: {"focus":"a","zoom":2,"mode":"card"}\n\n');
  await vi.advanceTimersByTimeAsync(0);
  resolveSnapshot(Response.json({ version: 3, cards: [] }));
  await vi.advanceTimersByTimeAsync(0);
  expect(onAction.mock.calls).toEqual([[{ type: "state", state: { focus: "a", zoom: 2, mode: "card" } }]]);
});
