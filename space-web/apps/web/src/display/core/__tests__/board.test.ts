import { describe, expect, it } from "vitest";
import { boardView, initialPosition, moveBoard, TASK_WINDOW_MS, toDisplayCard, visibleCards } from "../board";

const NOW = new Date(2026, 10, 18, 12).getTime();
function raw(id: string, fields: Record<string, unknown> = {}) {
  return { id, title: id, status: "active", pinned: true, updatedAt: NOW - 1_000, blocks: [{ type: "text", text: id }], ...fields };
}

describe("Display card projection", () => {
  it("shows only active panels, pins and tasks updated within 24 hours, with panels first", () => {
    const rows = [
      raw("reply", { pinned: false }),
      raw("not-active", { status: "archived" }),
      raw("task:old", { kind: "task", pinned: false, updatedAt: NOW - TASK_WINDOW_MS - 1 }),
      raw("panel:older", { pinned: false, updatedAt: NOW - 2_000 }),
      raw("pin"),
      raw("task:new", { kind: "task", pinned: false, updatedAt: NOW - 5 }),
      raw("panel:latest", { pinned: false, updatedAt: NOW - 1_000 }),
      raw("panel:deleted", { status: "deleted" }),
    ].flatMap(card => toDisplayCard(card) ?? []);
    expect(visibleCards(rows, NOW).map(card => card.id)).toEqual(["panel:latest", "panel:older", "task:new", "pin"]);
    expect(visibleCards(rows, NOW - 1).some(card => card.id === "task:old")).toBe(true);
  });

  it("keeps task results and foreign rich records read-only and marks source-backed panels read-only even before the first refresh", () => {
    expect(toDisplayCard(raw("task:run"))?.readonlyChecklist).toBe(true);
    expect(toDisplayCard(raw("scene", { type: "WeeklyScheduleCard", data: { record: {} } }))?.readonlyChecklist).toBe(true);
    expect(toDisplayCard(raw("panel:manual", { readonlyChecklist: true }))?.readonlyChecklist).toBe(true);
    expect(toDisplayCard(raw("panel:daily", { refresh: { rhythm: "daily" } }))?.readonlyChecklist).toBe(true);
    expect(toDisplayCard(raw("panel:plan"))?.readonlyChecklist).toBeFalsy();
    expect(toDisplayCard(raw("todo", {
      type: "TodoCard", data: { record: { displayProps: { items: [] } } },
      blocks: [{ type: "list", items: [], empty: "暂无待办" }],
    }))?.readonlyChecklist).toBeFalsy();
  });

  it("preserves absolute deadlines and renders both old and ID-bearing Core list items", () => {
    const dated = toDisplayCard(raw("pin", { blocks: [{ type: "list", items: [
      { id: "todo_1", title: "First", date: { at: NOW, allDay: false } }, { title: "Old", done: true },
    ] }] }));
    expect(dated?.record.displayProps.blocks).toEqual([{ type: "list", items: [
      { id: "todo_1", title: "First", date: { at: NOW, allDay: false } }, { title: "Old", done: true },
    ] }]);
    expect(toDisplayCard(raw("invalid", { blocks: [{ type: "unexpected" }] }))).toBeNull();
  });
});

describe("Display navigation", () => {
  const cards = Array.from({ length: 8 }, (_, index) => toDisplayCard(raw(`card-${index}`))!);

  it("cycles page groups of six and clamps the page when cards disappear", () => {
    expect(boardView(initialPosition, cards, false).pageCards).toEqual(cards.slice(0, 6));
    const second = moveBoard(initialPosition, { type: "rotate" }, cards, false);
    expect(boardView(second, cards, false)).toMatchObject({ page: 1, pageCount: 2, pageCards: cards.slice(6) });
    expect(moveBoard(second, { type: "rotate" }, cards, false)).toEqual(initialPosition);
    expect(boardView(second, cards.slice(0, 5), false).page).toBe(0);
  });

  it("supports board, focus, remote next and prev, zoom and restored state", () => {
    const second = moveBoard(initialPosition, { type: "focus", cardId: "card-7" }, cards, false);
    expect(boardView(second, cards, false)).toMatchObject({ page: 1, selected: cards[7], single: true });
    const next = moveBoard(second, { type: "next" }, cards, false);
    expect(next.focus).toBe("card-0");
    const previous = moveBoard(next, { type: "prev" }, cards, false);
    expect(previous.focus).toBe("card-7");
    expect(moveBoard(previous, { type: "zoom", level: 2 }, cards, false).zoom).toBe(2);
    expect(moveBoard(previous, { type: "rotate" }, cards, false)).toBe(previous);
    const board = moveBoard(previous, { type: "board" }, cards, false);
    expect(board).toMatchObject({ mode: "board", focus: null, page: 1 });
    expect(moveBoard(board, { type: "enter" }, cards, false)).toMatchObject({ mode: "card", focus: "card-6" });
    const restored = moveBoard(board, { type: "state", state: { mode: "card", focus: "card-4", zoom: 2 } }, [], false);
    expect(restored).toMatchObject({ mode: "card", focus: "card-4", zoom: 2 });
    expect(boardView(restored, cards, false)).toMatchObject({ single: true, page: 0, selected: cards[4] });
  });

  it("focuses from the board by phone and cycles the current page selection by TV keyboard", () => {
    expect(moveBoard(initialPosition, { type: "next" }, cards, false)).toMatchObject({ mode: "card", focus: "card-0" });
    expect(moveBoard(initialPosition, { type: "prev" }, cards, false)).toMatchObject({ mode: "card", focus: "card-7" });
    const pageTwo = moveBoard(initialPosition, { type: "rotate" }, cards, false);
    const end = moveBoard(pageTwo, { type: "moveSelection", direction: "prev" }, cards, false);
    expect(end).toMatchObject({ mode: "board", focus: "card-7", page: 1 });
    expect(moveBoard(end, { type: "moveSelection", direction: "next" }, cards, false)).toMatchObject({ focus: "card-6", page: 1 });
  });

  it("uses the freshest pinned card for glasses regardless of panel sorting, and keeps the screen empty without a pin", () => {
    const panel = toDisplayCard(raw("panel:first", { updatedAt: NOW - 1_000 }))!;
    const newest = toDisplayCard(raw("newest", { updatedAt: NOW - 20 }))!;
    const unpinned = toDisplayCard(raw("panel:unpinned", { pinned: false, updatedAt: NOW - 1 }))!;
    expect(boardView(initialPosition, [unpinned, panel, newest], true)).toMatchObject({ single: true, selected: newest });
    expect(boardView(initialPosition, [unpinned], true).selected).toBeUndefined();
    const focused = moveBoard(initialPosition, { type: "focus", cardId: unpinned.id }, [unpinned, newest], true);
    expect(boardView(focused, [unpinned, newest], true).selected).toBe(unpinned);
  });
});

it("ages a countdown off the board without another card event", () => {
  const at = Date.now();
  const card = toDisplayCard(raw("timer", { blocks: [{ type: "countdown", items: [{ label: "结束", date: { at, allDay: false } }] }] }))!;
  expect(visibleCards([card], at)).toHaveLength(1);
  expect(visibleCards([card], at + 3_600_001)).toEqual([]);
});
