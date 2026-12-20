import { afterEach, describe, expect, it, vi } from "vitest";
import { followCoreCards, STALL_MS } from "../coreMirror";

afterEach(() => { vi.useRealTimers(); });

describe("Core card stream watchdog", () => {
  it("reconnects from the cursor when the stream goes silent (Core restarted behind the tunnel)", async () => {
    vi.useFakeTimers();
    const urls: string[] = [];
    const enc = new TextEncoder();
    const fetchImpl = vi.fn(async (url: string) => {
      urls.push(url);
      // Sends `ready` and then nothing, never closing: a half-open connection.
      return new Response(new ReadableStream({ start(c) { c.enqueue(enc.encode("event: ready\ndata: {\"version\":7}\n\n")); } }));
    }) as unknown as typeof fetch;
    let cursor = "7";
    const stop = followCoreCards({ fetchImpl, onCard: () => {}, onRemoved: () => {}, since: { get: () => cursor, set: v => { cursor = v; } } });
    await vi.advanceTimersByTimeAsync(STALL_MS - 1000);
    expect(urls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(5000);
    expect(urls.length).toBeGreaterThanOrEqual(2);
    expect(urls[1]).toContain("since=7");
    stop();
  });
});

it.each(["snapshot headers", "snapshot body", "stream headers"])("aborts and retries stalled %s with a fresh signal", async stage => {
  vi.useFakeTimers();
  const signals: AbortSignal[] = [];
  const fetchImpl: typeof fetch = async (_input, init) => {
    const signal = init!.signal!;
    signals.push(signal);
    const pending = () => new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
    if (stage === "snapshot body") return new Response(new ReadableStream({
      start(c) { signal.addEventListener("abort", () => c.error(signal.reason)); },
    }));
    return pending();
  };
  const stop = followCoreCards({ fetchImpl, onCard: vi.fn(), onRemoved: vi.fn(),
    since: { get: () => stage === "stream headers" ? "1" : null, set: vi.fn() } });
  try {
    await vi.advanceTimersByTimeAsync(STALL_MS + 1000);
    expect(signals.map(signal => signal.aborted)).toEqual([true, false]);
  } finally { stop(); }
});

it("replays interrupted deletes from the committed cursor and advances live updates after ready", async () => {
  vi.useFakeTimers();
  let cursor = "1";
  const streams: ReadableStreamDefaultController<string>[] = [];
  const fetchImpl = vi.fn<typeof fetch>(async () => new Response(new ReadableStream<string>({
    start(c) { streams.push(c); },
  }).pipeThrough(new TextEncoderStream())));
  const removed = vi.fn();
  const stop = followCoreCards({ fetchImpl, onRemoved: removed, onCard: vi.fn(), since: { get: () => cursor, set: v => { cursor = v; } } });
  try {
    const first = 'event: removed\ndata: {"id":"a","version":8}\n\n';
    streams[0].enqueue(first);
    streams[0].close();
    await vi.advanceTimersByTimeAsync(1000);
    expect(fetchImpl.mock.calls[1][0]).toContain("since=1");
    streams[1].enqueue(first + 'event: removed\ndata: {"id":"b","version":8}\n\nevent: ready\ndata: {"version":8}\n\n');
    await vi.advanceTimersByTimeAsync(0);
    expect(removed).toHaveBeenCalledWith("b", 8);
    expect(cursor).toBe("8");
    streams[1].enqueue('event: removed\ndata: {"id":"c","version":9}\n\n');
    await vi.advanceTimersByTimeAsync(0);
    expect(cursor).toBe("9");
  } finally { stop(); }
});
