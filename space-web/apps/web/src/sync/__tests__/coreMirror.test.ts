import { describe, expect, it } from "vitest";
import { CoreCardSchema } from "@vivic/contracts";
import { coreToRecord, sseParser } from "../coreMirror";

const core = { id: "panel:race", kind: "pinned", title: "比赛进度", pinned: true, status: "active", version: 7, createdAt: 1, updatedAt: 2,
  origin: { app: "vivicloud", ref: null }, stale: "刷新失败",
  blocks: [{ type: "progress", items: [{ label: "作品", value: 60 }] }, { type: "table", columns: ["车次", "余票"], rows: [{ cells: ["G1", "有"] }] }] };

describe("Vivic Core mirror", () => {
  it("turns a Core card into a valid canvas CoreCard", () => {
    const record = coreToRecord(core)!;
    expect(CoreCardSchema.safeParse(record).success).toBe(true);
    expect(record).toMatchObject({ id: "core_panel_race", type: "CoreCard", displayProps: { title: "比赛进度", kind: "pinned", stale: "刷新失败" },
      sourceData: { coreId: "panel:race", version: 7 } });
    expect(record.layout.width).toBe(480);
    expect(coreToRecord({ ...core, blocks: [{ type: "nope" }] })).toBeNull();
  });

  it("parses SSE across chunk boundaries", () => {
    const parse = sseParser();
    expect(parse("event: card\ndata: {\"id\":")).toEqual([]);
    expect(parse("\"a\"}\n\nevent: ping\r\ndata: {}\r\n\r\n")).toEqual([{ event: "card", data: "{\"id\":\"a\"}" }, { event: "ping", data: "{}" }]);
  });
});
