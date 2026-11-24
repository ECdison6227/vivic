import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CardRecord } from "@/contracts";
import { testCards } from "@/cards/__tests__/fixtures";
import { createCanvasStore } from "@/state/canvasStore";
import { createMemoryDB } from "@/persistence/db";
import { createControlHost, type ControlHost } from "../controlHost";
import { createMemoryHub } from "../channel";
import { createMemoryLockProvider } from "../testing";
import { coreToRecord, followCoreCards, normalizeCoreDates, sseParser, startCoreBoard, startCoreMirror } from "../coreMirror";

const seenKey = "vivic.coreMirror.seen", trashKey = "vivic.coreMirror.trashed", oldKey = "vivic.coreMirror.since";
const stop: (() => void)[] = [];
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
const note = testCards.NoteCard, todo = testCards.TodoCard;
const native = { id: "c" + "x".repeat(126), kind: "pinned", pinned: true, status: "active", version: 1,
  blocks: [{ type: "text", text: "比赛" }], title: "赛程", createdAt: 1, updatedAt: 2 };
const edit = (record: CardRecord, version: number) => ({ id: "space-core-id", version, status: "active",
  origin: { ref: `space:a:${record.id}` }, data: { record } });
beforeEach(() => {
  vi.useFakeTimers();
  const values = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (k: string) => values.get(k) ?? null,
    setItem: (k: string, v: string) => values.set(k, v), removeItem: (k: string) => values.delete(k) });
});
afterEach(() => { while (stop.length) stop.pop()!(); vi.unstubAllGlobals(); vi.useRealTimers(); });

type Reply = () => Promise<Response> | Response;
function setup(options: { readonly?: boolean; status?: Reply; snapshot?: Reply; write?: Reply } = {}) {
  const store = createCanvasStore();
  const replace = (...records: CardRecord[]) => store.loadState({ ...store.getState(), cards: records.map(record => ({ record })) });
  const state = { activeCanvasId: "a", ready: true, ownerMode: options.readonly ? "readonly" : "owner", ownerId: "owner-1" };
  const listeners = new Set<() => void>();
  const setHost = (change: Partial<typeof state>) => { Object.assign(state, change); listeners.forEach(f => f()); };
  const dispatch = vi.fn((raw: { requestId: string; actions: { type: string }[] }) => {
    const result = store.dispatch(raw);
    if (result.ok && raw.actions.some(a => a.type === "card.delete")) store.internal({ type: "card.delete.commit", requestId: raw.requestId });
    return result;
  });
  const host = { getSnapshot: () => state, dispatch, subscribe: (fn: () => void) => { listeners.add(fn); return () => listeners.delete(fn); } } as unknown as ControlHost;
  const writes: { url: string; body: { record?: CardRecord; force?: boolean; mode?: string }; at: number }[] = [];
  const streams: { url: string; signal?: AbortSignal | null; emit: (event: string, data: unknown) => void; cancel: ReturnType<typeof vi.fn> }[] = [];
  const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
    const url = String(input);
    if (url.endsWith("/status")) return options.status?.() ?? Response.json({ cards: true });
    if (url.endsWith("/cards")) return options.snapshot?.() ?? Response.json({ version: 1, cards: [] });
    if (url.includes("/stream")) {
      const cancel = vi.fn();
      return new Response(new ReadableStream<Uint8Array>({ start(c) {
        streams.push({ url, signal: init?.signal, cancel,
          emit: (event, data) => c.enqueue(new TextEncoder().encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)) });
      }, cancel }));
    }
    writes.push({ url, body: JSON.parse(String(init?.body)), at: Date.now() });
    return options.write?.() ?? Response.json({ ok: true });
  });
  const start = async () => { const end = await startCoreMirror({ host, store, fetchImpl }); if (end) stop.push(end); await tick(); };
  return { fetchImpl, writes, streams, start, replace, setHost, dispatch, store };
}

describe("Core mirror lifecycle", () => {
  it("starts from snapshots only as owner, cancels obsolete streams and replays idempotently", async () => {
    localStorage.setItem(oldKey, '"999"');
    localStorage.setItem(seenKey, JSON.stringify({ a: { [todo.id]: todo.metadata.updatedAt } }));
    const snapshot = vi.fn(() => Response.json({ version: 3, cards: [native, edit({ ...todo, displayProps: { items: [{ done: false, text: "TEST task", id: "TEST-task" }] } }, 3)] }));
    const h = setup({ readonly: true, snapshot });
    h.replace(todo);
    await h.start();
    expect(h.fetchImpl).not.toHaveBeenCalled();
    expect(localStorage.getItem(oldKey)).toBe('"999"');
    h.setHost({ ownerMode: "owner" }); await tick();
    expect(localStorage.getItem(oldKey)).toBeNull();
    expect(h.streams[0].url).toMatch(/since=3$/);
    expect(h.dispatch).toHaveBeenCalledTimes(1);
    h.streams[0].emit("ready", { version: 90 }); await tick();
    h.setHost({ ownerMode: "readonly" }); await tick(3000);
    expect(h.streams[0].signal?.aborted).toBe(true);
    expect(h.streams[0].cancel).toHaveBeenCalledTimes(1);
    expect(h.writes).toHaveLength(0);
    h.setHost({ ownerMode: "owner" }); await tick();
    expect(h.dispatch).toHaveBeenCalledTimes(1);
    h.setHost({ activeCanvasId: "b" }); await tick();
    expect(h.streams[1].signal?.aborted).toBe(true);
    expect(h.streams.map(s => s.url)).toEqual(Array(3).fill("/api/core/cards/stream?since=3"));
    h.setHost({ ownerId: "owner-2" }); await tick();
    expect(h.streams[2].signal?.aborted).toBe(true);
    expect(snapshot).toHaveBeenCalledTimes(4);
    expect(localStorage.getItem(oldKey)).toBeNull();
  });

  it("rejects late snapshots from the previous owner session", async () => {
    let complete!: (response: Response) => void;
    const h = setup({ snapshot: () => new Promise(r => { complete = r; }) });
    await h.start();
    h.setHost({ ownerMode: "readonly" });
    complete(Response.json({ cards: [native], version: 1 })); await tick(5000);
    expect(h.dispatch).not.toHaveBeenCalled();
    expect(h.streams).toHaveLength(0);
    expect(h.writes).toHaveLength(0);
  });

  it("separates native updates, tombstones and restores by version even for long IDs", async () => {
    const h = setup(); await h.start();
    const emit = async (card: unknown) => { h.streams[0].emit("card", card); await tick(); };
    await emit(native);
    await emit({ ...native, version: 2, title: "进度" });
    await emit({ ...native, version: 3, status: "deleted", blocks: [], title: "" });
    await emit({ ...native, version: 4 });
    const ids = h.dispatch.mock.calls.map(([request]) => request.requestId);
    expect(new Set(ids).size).toBe(4);
    for (const id of ids) expect(id).toMatch(/^core_card_[a-z0-9]{1,7}$/);
    expect(h.store.getState().cards.map(c => c.record.metadata.aliases)).toEqual([["赛程"]]);
  });

  it("rechecks an in-flight batch and preserves phone edits and tombstones in seen", async () => {
    let release!: (response: Response) => void;
    const write = vi.fn<Reply>().mockImplementationOnce(() => new Promise(r => { release = r; }))
      .mockImplementation(() => Response.json({ ok: true }));
    const h = setup({ write });
    const other = { ...note, id: "edited" }, gone = { ...note, id: "gone" }, phone = { ...todo, id: "phone" };
    h.replace(note, other, gone, phone);
    localStorage.setItem(seenKey, JSON.stringify({ a: { [phone.id]: phone.metadata.updatedAt, [gone.id]: "old" } }));
    await h.start(); await tick(800);
    expect(h.writes.map(w => w.body.record?.id)).toEqual([note.id]);
    const newer = { ...other, metadata: { ...other.metadata, updatedAt: new Date().toISOString() } };
    h.replace(note, newer, gone, phone);
    h.streams[0].emit("card", { ...edit(gone, 2), data: undefined, title: "", blocks: [], status: "deleted" });
    h.streams[0].emit("card", edit({ ...phone, displayProps: { items: [{ ...todo.displayProps.items[0], done: true }] } }, 3));
    await tick();
    const phoneStamp = h.store.getState().cards.find(c => c.record.id === phone.id)!.record.metadata.updatedAt;
    expect(phoneStamp).not.toBe(phone.metadata.updatedAt);
    release(Response.json({ ok: true })); await tick();
    expect(h.writes).toHaveLength(1);
    expect(JSON.parse(localStorage.getItem(seenKey)!).a).toEqual({ [note.id]: note.metadata.updatedAt, [phone.id]: phoneStamp });
    expect(JSON.parse(localStorage.getItem(trashKey)!)).toEqual({ "a:gone": true });
    await tick(800);
    expect(h.writes.map(w => w.body.record?.id)).toEqual([note.id, other.id]);
    expect(h.writes[1].body.record?.metadata.updatedAt).toBe(newer.metadata.updatedAt);
    // Even if an old local state is restored it must not resurrect the tombstoned card.
    h.replace(note, newer, gone, phone); await tick(800);
    expect(h.writes.some(w => w.url.includes("/gone"))).toBe(false);
  });

  it("skips a stale removal when its card has returned during another write", async () => {
    let release!: (response: Response) => void;
    const h = setup({ write: () => new Promise(r => { release = r; }) });
    localStorage.setItem(seenKey, JSON.stringify({ a: { [todo.id]: todo.metadata.updatedAt } }));
    h.replace(note); await h.start(); await tick(800);
    h.replace(note, todo);
    release(Response.json({})); await tick(2000);
    expect(h.writes.map(w => w.url)).toEqual([`/api/core/space-cards/a/${note.id}`]);
  });

  it("retries status until explicitly disabled and backs off failed PUT and remove up to 60s", async () => {
    const status = vi.fn<Reply>().mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockImplementation(() => Response.json({ cards: true }));
    let failing = true;
    const h = setup({ status, write: () => new Response(null, { status: failing ? 503 : 200 }) });
    h.replace(todo); await h.start();
    await tick(1999); expect(status).toHaveBeenCalledTimes(1);
    await tick(1); expect(status).toHaveBeenCalledTimes(2);
    await tick(4000); expect(h.streams).toHaveLength(1);
    await tick(800);
    for (const delay of [2000, 4000, 8000, 16000, 32000, 60000, 60000]) {
      const before = h.writes.length;
      await tick(delay - 1); expect(h.writes).toHaveLength(before);
      await tick(1); expect(h.writes).toHaveLength(before + 1);
    }
    failing = false; await tick(60000);
    h.replace(); failing = true; await tick(800);
    const remove = h.writes.at(-1)!;
    expect(remove.url).toContain("/remove");
    failing = false; await tick(2000);
    expect(h.writes.at(-1)?.at).toBe(remove.at + 2000);
    expect(JSON.parse(localStorage.getItem(seenKey)!).a).toEqual({});
    const off = setup({ status: () => Response.json({ cards: false }) });
    await off.start(); await tick(60000);
    expect(off.fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("forces the original payload after undoing a phone edit and retains force on retry", async () => {
    const write = vi.fn<Reply>().mockResolvedValueOnce(new Response(null, { status: 503 })).mockImplementation(() => Response.json({}));
    const h = setup({ write });
    h.replace(todo); localStorage.setItem(seenKey, JSON.stringify({ a: { [todo.id]: todo.metadata.updatedAt } }));
    await h.start();
    h.streams[0].emit("card", edit({ ...todo, displayProps: { items: [{ ...todo.displayProps.items[0], done: true }] } }, 2));
    await tick(800);
    expect(h.writes).toHaveLength(0);
    h.replace(todo); await tick(800); await tick(2000);
    expect(h.writes.map(w => w.body)).toEqual([{ record: todo, force: true }, { record: todo, force: true }]);
    h.replace({ ...todo, metadata: { ...todo.metadata, updatedAt: new Date().toISOString() } }); await tick(800);
    expect(h.writes[2].body.force).toBeUndefined();
  });

  it("sends a forced PUT when the owner undoes a streamed phone edit", async () => {
    const h = setup();
    const host = createControlHost({ db: createMemoryDB(), channel: createMemoryHub().createChannel(), store: h.store,
      lockProvider: createMemoryLockProvider(), reminderPollMs: 1_000_000 });
    stop.push(host.stop);
    await host.start();
    const canvasId = host.getSnapshot().activeCanvasId!;
    expect(host.dispatch({ schemaVersion: "0.6", canvasId, requestId: "add-todo", actions: [{ type: "card.create", card: todo }] }).ok).toBe(true);
    const end = await startCoreMirror({ host, store: h.store, fetchImpl: h.fetchImpl });
    if (end) stop.push(end);
    await tick(800);
    const original = h.writes[0].body.record!;
    const changed = { ...todo, displayProps: { items: [{ ...todo.displayProps.items[0], done: true }] } };
    h.streams[0].emit("card", { ...edit(changed, 2), origin: { ref: `space:${canvasId}:${todo.id}` } });
    await tick(800);
    expect(h.store.getState().cards[0].record.displayProps).toEqual(changed.displayProps);
    expect(h.writes).toHaveLength(1);
    expect(host.undo()).toBe(true);
    await tick(800);
    expect(h.writes[1].body).toEqual({ record: original, force: true });
  });

  it("parses CRLF even when every CR is separated from its LF", () => {
    const parse = sseParser();
    expect([..."event: ready\r\ndata: {\"version\":3}\r\n\r\n"].flatMap(parse)).toEqual([{ event: "ready", data: '{"version":3}' }]);
  });

  it("backs off empty streams and releases readers before reconnecting, resetting on ready or card", async () => {
    const events = ["", "ping", "ready", "", "card", ""];
    const times: number[] = [], released: number[] = [];
    let cursor = "1";
    const fetchImpl: typeof fetch = async () => {
      const n = times.length, event = events[n];
      times.push(Date.now());
      const stream = new ReadableStream<Uint8Array>({ start(c) {
        if (event) c.enqueue(new TextEncoder().encode(`event: ${event}\ndata: {"version":${n+2}}\n\n`));
        c.close();
      } });
      const original = stream.getReader.bind(stream);
      vi.spyOn(stream, "getReader").mockImplementation(() => {
        const reader = original();
        vi.spyOn(reader, "cancel").mockImplementation(async () => { released.push(n); });
        return reader;
      });
      return new Response(stream);
    };
    stop.push(followCoreCards({ fetchImpl, onCard: () => {}, onRemoved: () => {}, since: { get: () => cursor, set: v => { cursor = v; } } }));
    await tick();
    for (const delay of [1000, 2000, 1000, 2000, 1000]) {
      const n = times.length;
      expect(released).toContain(n - 1);
      await tick(delay - 1); expect(times).toHaveLength(n);
      await tick(1); expect(times).toHaveLength(n + 1);
    }
    expect(cursor).toBe("4") // The last card preceded ready on its new connection.;
  });

  it("normalizes countdown, list and stages dates in both native and rich board records", async () => {
    const at = new Date(2026, 10, 18, 0, 7).getTime();
    const blocks = [{ type: "countdown", items: [{ label: "计时", date: { at, allDay: false } }] },
      { type: "list", items: [{ title: "全天", date: { at, allDay: true } }] },
      { type: "stages", items: [{ label: "阶段", state: "done", date: { at, allDay: false } }] }];
    const expected = blocks.map((b, i) => ({ ...b, items: [{ ...b.items[0], date: i === 1 ? "2026-11-18" : "2026-11-18 00:07" }] }));
    expect(normalizeCoreDates(blocks)).toEqual(expected);
    expect(coreToRecord({ ...native, blocks })?.displayProps.blocks).toEqual(expected);
    const rich = { ...testCards.CoreCard, displayProps: { ...testCards.CoreCard.displayProps, title: "富卡", blocks } };
    const h = setup({ snapshot: () => Response.json({ version: 3, cards: [
      { ...native, blocks }, { ...native, id: "pack", origin: { ref: "space:a:pack" }, data: { record: rich } },
    ] }) });
    stop.push(startCoreBoard(h.store, h.fetchImpl)); await tick();
    const cards = h.store.getState().cards.map(c => c.record);
    expect(cards.map(c => c.type === "CoreCard" && [c.displayProps.title, c.displayProps.blocks]))
      .toEqual([["赛程", expected], ["富卡", expected]]);
  });
});

it("restores a Core checklist using the original Space ids", async () => {
  const item = { id: "legacy_1", text: "恢复的事项", done: true };
  const rich = { ...todo, displayProps: { items: [item] } };
  const event = edit(rich, 3);
  localStorage.setItem(trashKey, JSON.stringify({ [`a:${todo.id}`]: true }));
  const h = setup();
  await h.start();
  h.streams[0].emit("card", { ...event, data: { ...event.data, todoItemIds: { legacy_1: "旧 编号" } } });
  await tick();
  expect(h.store.getState().cards[0].record.displayProps).toMatchObject({ items: [{ ...item, id: "旧 编号" }] });
});
