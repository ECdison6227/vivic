import { describe, expect, it, vi } from "vitest";
import { CardRecordSchema, toCoreBlocks } from "@/contracts";
import { collapsesLocally, hiddenCoreIds, hideCoreCardLocally, coreToRecord, deletedElsewhere, remoteSpaceEdit, diffForMirror, sseParser, wantsCanvas } from "../coreMirror";
import { testCards } from "@/cards/__tests__/fixtures";

const core = { id: "panel:race", kind: "pinned", title: "比赛进度", pinned: true, status: "active", version: 7, createdAt: 1, updatedAt: 2,
  origin: { app: "vivicloud", ref: null }, stale: "刷新失败",
  blocks: [{ type: "progress", items: [{ label: "作品", value: 60 }] }, { type: "table", columns: ["车次", "余票"], rows: [{ cells: ["G1", "有"] }] }] };

describe("Vivic Core mirror", () => {
  it("writes new and changed cards, archives the ones that left, skips CoreCards", () => {
    const todo = testCards.TodoCard, note = testCards.NoteCard;
    const first = diffForMirror({}, [todo, note, testCards.CoreCard]);
    expect(first.upserts.map(c => c.id)).toEqual([todo.id, note.id]);
    expect(Object.keys(first.next)).toEqual([todo.id, note.id]);
    const changed = { ...todo, metadata: { ...todo.metadata, updatedAt: "2026-11-17T09:00:00.000Z" } };
    const second = diffForMirror(first.next, [changed]);
    expect(second.upserts.map(c => c.id)).toEqual([todo.id]);
    expect(second.removals).toEqual([note.id]);
  });

  it("turns a Core card into a valid canvas CoreCard", () => {
    const record = coreToRecord(core)!;
    expect(CardRecordSchema.safeParse(record).success).toBe(true);
    expect(record).toMatchObject({ id: "core_panel_race", type: "CoreCard", displayProps: { title: "比赛进度", kind: "pinned", stale: "刷新失败" },
      sourceData: { coreId: "panel:race", version: 7 } });
    expect(record.layout.width).toBe(480);
    expect(coreToRecord({ ...core, blocks: [{ type: "nope" }] })).toBeNull();
  });

  it("puts pinned, task and fresh cards on the canvas, never our own echoes", () => {
    const now = 10 * 60_000 + 5;
    expect(wantsCanvas(core, now)).toBe(true);
    expect(wantsCanvas({ ...core, pinned: false, kind: "reply" }, now)).toBe(false);
    expect(wantsCanvas({ ...core, pinned: false, kind: "reply", updatedAt: now - 1000 }, now)).toBe(true);
    expect(wantsCanvas({ ...core, origin: { app: "vivic-space", ref: "space:c1:card" } }, now)).toBe(false);
    expect(wantsCanvas({ ...core, status: "archived" }, now)).toBe(false);
  });

  it("parses SSE across chunk boundaries", () => {
    const parse = sseParser();
    expect(parse("event: card\ndata: {\"id\":")).toEqual([]);
    expect(parse("\"a\"}\n\nevent: ping\r\ndata: {}\r\n\r\n")).toEqual([{ event: "card", data: "{\"id\":\"a\"}" }, { event: "ping", data: "{}" }]);
  });

  it("a Space card trashed on the phone leaves this canvas only", () => {
    const card = { id: "c_9", status: "deleted", origin: { app: "Vivic Space", ref: "space:canvas_a:card_todo" } };
    expect(deletedElsewhere(card, "canvas_a")).toBe("card_todo");
    expect(deletedElsewhere(card, "canvas_b")).toBeNull();
    expect(deletedElsewhere({ ...card, status: "archived" }, "canvas_a")).toBeNull();
    expect(deletedElsewhere({ ...card, origin: { app: "core", ref: null } }, "canvas_a")).toBeNull();
  });

  it("takes a todo ticked on the phone into the local card", () => {
    const local = testCards.TodoCard;
    const ticked = { ...local, displayProps: { items: local.displayProps.items.map(i => ({ ...i, done: true })) } };
    const event = { id: "c_1", status: "active", version: 9, origin: { ref: `space:canvas_a:${local.id}` }, data: { record: ticked } };
    expect(remoteSpaceEdit(event, "canvas_a", local)).toEqual({ cardId: local.id, displayProps: ticked.displayProps });
    expect(remoteSpaceEdit({ ...event, data: { record: local } }, "canvas_a", local)).toBeNull();
    expect(remoteSpaceEdit(event, "canvas_b", local)).toBeNull();
    expect(remoteSpaceEdit(event, "canvas_a", undefined)).toBeNull();
  });

  it("merges a continuation by id, preserving local rows and wording", () => {
    const items = Array.from({ length: 30 }, (_, index) => ({ id: `task-${index}`, text: `本地标题 ${index}`, done: index === 23 }));
    const local = { ...testCards.TodoCard, displayProps: { title: "本地清单", items } };
    const event = { status: "active", origin: { ref: `space:canvas_a:${local.id}` },
      blocks: [
        { type: "list", items: [{ id: "task-23", title: "旧标题", done: false }] },
        { type: "list", title: "（续）", items: [{ id: "missing-item", done: true }, { id: "task-29", done: true }] },
      ] };
    const edit = remoteSpaceEdit(event, "canvas_a", local);
    expect(edit?.displayProps).toEqual({ title: "本地清单", items: items.map(item =>
      item.id === "task-23" ? { ...item, done: false } : item.id === "task-29" ? { ...item, done: true } : item) });
    expect(remoteSpaceEdit({ ...event, origin: { ref: "space:canvas_a:someone-else" } }, "canvas_a", local)).toBeNull();
    expect(coreToRecord({ ...core, blocks: [{ type: "list", items: [{ id: "task-29", title: "待办", done: true }] }] })?.displayProps.blocks)
      .toEqual([{ type: "list", items: [{ id: "task-29", title: "待办", done: true }] }]);
  });

  it("uses positions for legacy rows but never for an unknown explicit id", () => {
    const items = [{ id: "a", text: "甲", done: false }, { id: "b", text: "乙", done: false }];
    const local = { ...testCards.TodoCard, displayProps: { items } };
    const event = { status: "active", origin: { ref: `space:canvas_a:${local.id}` } };
    expect(remoteSpaceEdit({ ...event, blocks: [{ type: "list", items: [{ title: "甲", done: true }, { id: "x", title: "乙", done: true }] }] }, "canvas_a", local)?.displayProps.items)
      .toEqual([{ ...items[0], done: true }, items[1]]);
    expect(remoteSpaceEdit({ ...event, data: { record: { ...local, displayProps: { items: [{ text: "甲", done: true }] } } } }, "canvas_a", local)?.displayProps.items)
      .toEqual([{ ...items[0], done: true }, items[1]]);
  });

  it("merges a migrated Core checklist ID using the same legacy Space record and unique title", () => {
    const items = [{ id: "old-a", text: "甲", done: false }, { id: "old-b", text: "乙", done: false }];
    const local = { ...testCards.TodoCard, displayProps: { items } };
    const remote = { ...local, displayProps: { items: items.map(({ text }) => ({ text })) } };
    const event = { status: "active", origin: { ref: `space:canvas_a:${local.id}` }, data: { record: remote },
      blocks: [{ type: "list", items: [
        { id: "check_5cd832fe-bbac-4ce4-b32b-39a66859be16", title: "甲", done: true },
        { id: "unrelated-explicit-id", title: "乙", done: true },
      ] }] };
    expect(remoteSpaceEdit(event, "canvas_a", local)?.displayProps.items).toEqual([{ ...items[0], done: true }, items[1]]);
    expect(remoteSpaceEdit({ ...event, data: undefined }, "canvas_a", local)).toBeNull();
  });

  it("home panels collapse on this computer only; other Core cards archive in Core", () => {
    expect(collapsesLocally("panel:race")).toBe(true);
    expect(collapsesLocally("task:t9")).toBe(false);
    expect(collapsesLocally("c_abc")).toBe(false);
    const mem = new Map<string, string>();
    vi.stubGlobal("localStorage", { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => { mem.set(k, v); }, removeItem: (k: string) => { mem.delete(k); } });
    hideCoreCardLocally("panel:race");
    hideCoreCardLocally("panel:race");
    expect([...hiddenCoreIds()]).toEqual(["panel:race"]);
    vi.unstubAllGlobals();
  });
});

it("uses remote rich identities for legacy rows and declines ambiguous positional matches", () => {
  const items = [{ id: "a", text: "甲", done: false }, { id: "b", text: "乙", done: false }];
  const rich = { ...testCards.TodoCard, displayProps: { items } };
  const local = { ...rich, displayProps: { items: [...items].reverse() } };
  const event = { status: "active", origin: { ref: `space:a:${local.id}` },
    blocks: [{ type: "list", items: [{ title: "甲", done: true }, { title: "乙", done: false }] }] };
  expect(remoteSpaceEdit({ ...event, data: { record: rich } }, "a", local)?.displayProps.items)
    .toEqual([items[1], { ...items[0], done: true }]);
  expect(remoteSpaceEdit(event, "a", local)).toBeNull();
});

it("round-trips a legacy row id in the second block after local reorder", () => {
  const items = Array.from({ length: 13 }, (_, i) => ({ id: i === 12 ? "旧 编号" : String(i), text: String(i), done: false }));
  const local = { ...testCards.TodoCard, displayProps: { items } };
  const blocks = toCoreBlocks(local);
  const second = blocks[1];
  if (second.type !== "list") throw new Error("expected continuation");
  expect(second.items[0].id).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
  second.items[0].done = true;
  const reversed = { ...local, displayProps: { items: [...items].reverse() } };
  const event = { status: "active", origin: { ref: `space:a:${local.id}` }, blocks };
  expect(remoteSpaceEdit(event, "a", reversed)?.displayProps.items[0]).toEqual({ ...items[12], done: true });
});
