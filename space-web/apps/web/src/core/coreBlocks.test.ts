import { describe, expect, it } from "vitest";
import { CardRecordSchema, CoreBlocksSchema, coreKindFor, toCoreBlocks, type CardRecord } from "@vivic/contracts";
import { buildEdgeFixtures, buildSceneFixtures } from "@/cards/scene/fixtures";

const stamp = "2026-11-17T08:00:00.000Z";
const base = { variant: "standard" as const, sources: [], layout: { x: 0, y: 0, width: 300, height: 160, pinned: false }, metadata: { createdAt: stamp, updatedAt: stamp } };
const core: CardRecord[] = [
  { ...base, id: "cd", type: "CountdownCard", displayProps: {}, sourceData: { targetAt: "2026-11-17T08:10:00.000Z", reminderText: "喝水", timeZone: "Asia/Shanghai" } },
  { ...base, id: "todo", type: "TodoCard", displayProps: { title: "周末", items: [{ id: "a", text: "买牛奶", done: true }, { id: "b", text: "洗车", done: false }] } , sourceData: {} },
  { ...base, id: "w", type: "WeatherCard", displayProps: { tempC: 5.5, conditionIcon: "cloud" }, sourceData: { city: "北京" } },
  { ...base, id: "n", type: "NoteCard", displayProps: { text: "明天中午吃寿喜烧", bullets: ["订位", "带伞"] }, sourceData: {} },
  { ...base, id: "t", type: "TableCard", displayProps: { columns: ["车次及区间很长的列名", "出发", "到达", "二等座", "一等座"], rows: Array.from({ length: 20 }, (_, i) => [`G${i} 北京南→上海虹桥（经停济南西、南京南）`, "06:30", "11:24", "候补", "有"]) }, sourceData: {} },
  { ...base, id: "c", type: "ChartCard", displayProps: { title: "体重", chartKind: "line", points: [{ x: "周一", y: 60 }, { x: "周二", y: 59.5 }] }, sourceData: {} },
] as CardRecord[];

const all = (): { label: string; card: CardRecord }[] => [
  ...core.map((card) => ({ label: card.type, card })),
  ...Object.entries(buildSceneFixtures(Date.parse(stamp))).map(([label, card]) => ({ label, card })),
  ...buildEdgeFixtures(Date.parse(stamp)),
];

describe("Space 卡片 → Core L0 blocks", () => {
  it.each(all())("$label 转换后的 blocks 能通过 Core 的校验", ({ card }) => {
    expect(CardRecordSchema.safeParse(card).success).toBe(true);
    const blocks = toCoreBlocks(card);
    const parsed = CoreBlocksSchema.safeParse(blocks);
    expect(parsed.error?.issues ?? []).toEqual([]);
    expect(["reply", "task", "pinned", "doc"]).toContain(coreKindFor(card));
  });

  it("keeps todo done-state, countdown local time and clips big tables to Core limits", () => {
    const [cd, todo, , , table] = core;
    expect(toCoreBlocks(cd)).toEqual([{ type: "countdown", items: [{ label: "喝水", date: "2026-11-17 16:10" }] }]);
    expect(toCoreBlocks(todo)[0]).toMatchObject({ type: "list", title: "周末", items: [{ title: "买牛奶", done: true }, { title: "洗车", done: false }] });
    // Every todo item carries done, so the phone draws it as a checklist even before anything is ticked.
    expect((toCoreBlocks({ ...todo, displayProps: { items: [{ id: "n", text: "新的", done: false }] } } as never)[0] as { items: object[] }).items[0]).toEqual({ id: "n", title: "新的", done: false });
    const t = toCoreBlocks(table)[0] as { columns: string[]; rows: { cells: string[] }[] };
    expect(t.columns).toHaveLength(4);
    expect(t.rows).toHaveLength(12);
    expect([...t.rows[0].cells[0]].length).toBeLessThanOrEqual(24);
  });

  it("projects all 30 todo items in stable order across three Core lists", () => {
    const items = Array.from({ length: 30 }, (_, index) => ({ id: `todo_${index}`, text: `待办 ${index + 1}`, done: index === 17 }));
    const todo = CardRecordSchema.parse({ ...core[1], displayProps: { title: "周末", items } });
    const blocks = CoreBlocksSchema.parse(toCoreBlocks(todo));
    const lists = blocks.filter(block => block.type === "list");
    expect(blocks).toHaveLength(3);
    expect(lists.map(list => list.title)).toEqual(["周末", "（续）", "（续）"]);
    expect(lists.map(list => list.items.length)).toEqual([12, 12, 6]);
    expect(lists.flatMap(list => list.items)).toEqual(items.map(({ id, text, done }) => ({ id, title: text, done })));
  });

  it("keeps legacy todo values outside the Core id format readable", () => {
    const todo = CardRecordSchema.parse({ ...core[1], displayProps: { items: [{ id: "旧格式 编号", text: "还可以读", done: false }] } });
    expect(toCoreBlocks(todo)).toEqual([{ type: "list", items: [{ id: expect.stringMatching(/^[A-Za-z0-9_-]{1,64}$/), title: "还可以读", done: false }] }]);
  });

  it("classifies kinds by how long a card should live", () => {
    expect(core.map(coreKindFor)).toEqual(["task", "doc", "reply", "doc", "doc", "doc"]);
  });

  it("a weekly schedule is never a checklist on the phone: done items get a tag, not done", () => {
    const week = buildSceneFixtures(Date.parse(stamp)).weekly_schedule as CardRecord & { displayProps: { events: { done?: boolean }[] } };
    const ticked = { ...week, displayProps: { ...week.displayProps, events: week.displayProps.events.map((e, i) => i === 0 ? { ...e, done: true } : e) } } as CardRecord;
    const items = (toCoreBlocks(ticked)[0] as { items: Record<string, unknown>[] }).items;
    expect(items.some(i => "done" in i)).toBe(false);
    expect(items.filter(i => i.tag === "已完成")).toHaveLength(1);
  });
});
