import { describe, expect, it } from "vitest";
import { CoreCardSchema, PanelRefreshSchema } from "@vivic/contracts";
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

  it("accepts new panel blocks, card metadata, empty lists, and mixed unknown blocks", () => {
    const refreshedAt = new Date(2026, 10, 16, 8, 0).getTime();
    const panel = {
      ...core,
      sources: [{ brand: "calendar", label: "日历" }],
      buttons: [
        { kind: "prompt", label: "整理一下", prompt: "帮我整理", compose: false, targetSessionKey: "agent:main:main", agentId: "main" },
        { kind: "url", label: "查看详情", url: "https://example.com/detail" },
      ],
      refresh: {
        rhythm: "daily",
        at: "08:00",
        timezone: "Asia/Shanghai",
        source: { type: "memory_file", ref: "memory/today.md" },
        use: "早上看一眼",
      },
      refreshStatus: "failed",
      refreshError: "刷新模型不在网关的模型许可名单内",
      refreshCheckedAt: refreshedAt + 60_000,
      refreshedAt,
      blocks: [
        { type: "sentence", runs: [{ text: "今日晴 " }, { text: "22°C", secondary: true }], aside: "空气优" },
        { type: "stats", items: [{ label: "气温", value: "22", unit: "°C", suffix: "当前" }] },
        {
          type: "list", id: "meetings",
          empty: "暂无安排",
          items: [{
            title: "周会",
            value: "10:00",
            lines: ["大会议室", "准备演示"],
            day: "2026-11-16",
            url: "https://example.com/meeting",
          }],
        },
        { type: "list", empty: "今天没有待办", items: [] },
        { type: "future_widget", extra: 1 },
      ],
    };
    const record = coreToRecord(panel)!;
    expect(record).not.toBeNull();
    expect(CoreCardSchema.safeParse(record).success).toBe(true);
    expect(record.displayProps.sources).toEqual([{ brand: "calendar", label: "日历" }]);
    expect(record.displayProps.buttons).toEqual(panel.buttons);
    expect(record.displayProps).not.toHaveProperty("refresh");
    expect(record.displayProps.refreshStatus).toBe("failed");
    expect(record.displayProps.refreshError).toBe(panel.refreshError);
    expect(record.displayProps.refreshCheckedAt).toBe(panel.refreshCheckedAt);
    expect(record.displayProps.readonlyChecklist).toBe(true);
    expect(record.displayProps.blocks[2]).toMatchObject({ id: "meetings" });
    expect(record.displayProps.refreshedAt).toBe(refreshedAt);
    expect(record.displayProps.blocks).toHaveLength(5);
    expect(coreToRecord({ ...core, blocks: [{ type: "sentence", runs: [] }] })).toBeNull();
  });

  it("rejects URL credentials in refresh sources and accepts signed query strings", () => {
    const valid = (ref: string) => PanelRefreshSchema.safeParse({
      rhythm: "none", timezone: "UTC", use: "看汇总", source: { type: "url", ref },
    }).success;
    expect(valid("https://example.org/data?sig=fixture")).toBe(true);
    for (const auth of ["reader", ":password", "reader:password"]) {
      expect(valid(`https://${auth}@example.org/data`)).toBe(false);
    }
  });

  it("parses SSE across chunk boundaries", () => {
    const parse = sseParser();
    expect(parse("event: card\ndata: {\"id\":")).toEqual([]);
    expect(parse("\"a\"}\n\nevent: ping\r\ndata: {}\r\n\r\n")).toEqual([{ event: "card", data: "{\"id\":\"a\"}" }, { event: "ping", data: "{}" }]);
  });
});
