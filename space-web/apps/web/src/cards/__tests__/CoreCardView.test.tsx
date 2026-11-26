// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CoreCardSchema, type CoreCard } from "@vivic/contracts";
import { coreToRecord } from "../../sync/coreMirror";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { CoreCardView, formatCalendarDay, formatRefreshedAt, formatRefreshStatus, formatUrlDomain } from "../CoreCardView";

function makeCard(displayProps: Partial<CoreCard["displayProps"]> & Pick<CoreCard["displayProps"], "blocks">): CoreCard {
  return {
    id: "core_panel_test",
    type: "CoreCard",
    variant: "standard",
    sources: [],
    layout: { x: 0, y: 0, width: 600, height: 420, pinned: true },
    metadata: { createdAt: "2026-11-16T00:00:00.000Z", updatedAt: "2026-11-16T00:00:00.000Z", aliases: ["测试面板"] },
    displayProps: {
      title: "测试面板",
      kind: "pinned",
      ...displayProps,
    },
    sourceData: { coreId: "panel:test", version: 1 },
  };
}

let parent: HTMLDivElement | undefined;
let root: Root | undefined;

async function unmountCard() {
  if (root) {
    await act(async () => root!.unmount());
    root = undefined;
  }
  parent?.remove();
  parent = undefined;
}

async function renderCard(card: CoreCard): Promise<HTMLDivElement> {
  await unmountCard();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  parent = document.body.appendChild(document.createElement("div"));
  root = createRoot(parent);
  await act(async () => root!.render(<CoreCardView card={card} />));
  return parent;
}

afterEach(async () => {
  await unmountCard();
  vi.unstubAllGlobals();
});

describe("CoreCardView panel extensions", () => {
  it("renders sentence runs with dimmed secondary spans, boundary spaces, and aside note", async () => {
    const el = await renderCard(makeCard({
      title: "今天天气",
      blocks: [{
        type: "sentence",
        runs: [
          { text: "今天多云 " },
          { text: "最高 22°C", secondary: true },
          { text: "，傍晚有风" },
        ],
        aside: "出门记得带件薄外套",
      }],
    }));
    const runs = el.querySelector(".vivic-core-sentence-runs");
    expect(runs?.textContent).toBe("今天多云 最高 22°C，傍晚有风");
    const secondary = el.querySelectorAll(".vivic-core-sentence-secondary");
    expect(secondary).toHaveLength(1);
    expect(secondary[0]?.textContent).toBe("最高 22°C");
    expect(secondary[0]?.getAttribute("data-secondary")).toBe("true");
    expect(el.querySelector(".vivic-core-sentence-aside")?.textContent).toBe("出门记得带件薄外套");
  });

  it("renders stats suffix badge alongside value and unit", async () => {
    const el = await renderCard(makeCard({
      title: "空气与温度",
      blocks: [{
        type: "stats",
        items: [
          { label: "气温", value: "23", unit: "°C", suffix: "当前", note: "体感舒适" },
          { label: "湿度", value: "58", unit: "%" },
        ],
      }],
    }));
    const suffixes = el.querySelectorAll(".vivic-core-stat-suffix");
    expect(suffixes).toHaveLength(1);
    expect(suffixes[0]?.textContent).toBe("当前");
    expect(el.textContent).toContain("23°C当前");
    expect(el.textContent).toContain("气温 · 体感舒适");
    expect(el.textContent).toContain("58%");
  });

  it("renders list value, multi-line grey lines, local calendar day, and a domain link", async () => {
    const el = await renderCard(makeCard({
      title: "待看与安排",
      blocks: [{
        type: "list",
        items: [
          {
            title: "项目评审",
            value: "14:00",
            lines: ["3 楼会议室", "带设计稿和排期表"],
            day: "2026-11-16",
            url: "https://www.github.com/vivic/space/pull/42",
          },
        ],
      }],
    }));
    const list = el.querySelector(".vivic-core-list");
    expect(list?.querySelector("li")?.getAttribute("data-plain")).toBe("true");
    expect(el.querySelector(".vivic-core-check")).toBeNull();
    expect(el.querySelector(".vivic-core-list-value")?.textContent).toBe("14:00");
    expect([...el.querySelectorAll(".vivic-core-list-line")].map(n => n.textContent)).toEqual([
      "3 楼会议室",
      "带设计稿和排期表",
    ]);
    expect(el.querySelector(".vivic-core-list-day")?.textContent).toBe("11月16日 周一");
    const link = list?.querySelector<HTMLAnchorElement>("a.vivic-core-list-domain");
    expect(link?.textContent).toBe("github.com");
    expect(link?.href).toBe("https://www.github.com/vivic/space/pull/42");
    expect(link?.target).toBe("_blank");
    expect(link?.rel).toBe("noopener noreferrer");
    link?.focus();
    expect(document.activeElement).toBe(link);
  });

  it("only links list domains for absolute HTTP and HTTPS URLs", async () => {
    const urls = ["http://example.org/path?q=1#item", "ftp://example.org", "javascript:alert(1)", "/relative", "invalid"];
    const el = await renderCard(makeCard({ blocks: [{ type: "list", items: urls.map(url => ({ title: "查看", url })) }] }));
    expect([...el.querySelectorAll(".vivic-core-list a")].map(link => link.getAttribute("href"))).toEqual([urls[0]]);
  });

  it("renders empty state text when a list block has no items", async () => {
    const el = await renderCard(makeCard({
      title: "今日日程",
      blocks: [{ type: "list", title: "上午", items: [], empty: "今天没有安排，好好休息" }],
    }));
    expect(el.querySelector(".vivic-core-list")).toBeNull();
    expect(el.querySelector(".vivic-core-list-empty")?.textContent).toBe("今天没有安排，好好休息");
  });

  it("keeps legacy checklist and ordered list rendering intact", async () => {
    const el = await renderCard(makeCard({
      title: "购物清单",
      blocks: [
        { type: "list", items: [
          { id: "a", title: "买牛奶", note: "脱脂", tag: "优先", done: true },
          { title: "待买面包", done: false }, { title: "备注行" },
        ] },
        { type: "list", ordered: true, items: [{ title: "第一步", done: true }, { title: "第二步" }] },
      ],
    }));
    const rows = [...el.querySelectorAll(".vivic-core-list li")];
    expect(rows.map(row => row.querySelector(".vivic-core-check")?.textContent)).toEqual(["✓", "", undefined, "1", "2"]);
    expect(rows.map(row => row.hasAttribute("data-plain"))).toEqual([false, false, true, false, false]);
    expect(el.textContent).toContain("买牛奶");
    expect(el.textContent).toContain("脱脂");
    expect(el.textContent).toContain("优先");
  });

  it("lays out plain screen rows in two columns alongside three-column checklist rows", async () => {
    const el = await renderCard(makeCard({ blocks: [{ type: "list", items: [
      { title: "普通行", value: "右侧" }, { id: "task", title: "待办", done: true },
    ] }] }));
    el.className = "screen-scene";
    const style = document.createElement("style");
    style.textContent = readFileSync(resolve(import.meta.dirname, "../../display/screen/screen.css"), "utf8");
    el.append(style);
    const [plain, checked] = el.querySelectorAll("li");
    expect(getComputedStyle(plain).gridTemplateColumns).toBe("1fr auto");
    expect(getComputedStyle(checked).gridTemplateColumns).toBe("28px 1fr auto");
  });

  it("keeps the absolute New York deadline across display time zones for countdowns and dated list rows", async () => {
    const at = Date.parse("2026-11-25T23:59:00-05:00");
    const shanghai = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Shanghai", dateStyle: "short", timeStyle: "short" });
    expect(shanghai.format(at)).toBe("26/11/2026, 12:59");
    const clock = vi.spyOn(Date, "now").mockReturnValue(at - 3_600_000);
    try {
      const date = { at, allDay: true };
      const record = coreToRecord({ id: "deadline", blocks: [
        { type: "countdown", items: [{ label: "截止", date }] },
        { type: "list", items: [{ title: "提醒", date }] },
      ] })!;
      expect(CoreCardSchema.safeParse(record).success).toBe(true);
      let el = await renderCard(record);
      expect([...el.querySelectorAll(".vivic-core-pill")].map(pill => pill.textContent)).toEqual(["还剩 1 小时", "还剩 1 小时"]);
      clock.mockReturnValue(at);
      el = await renderCard(record);
      expect([...el.querySelectorAll(".vivic-core-pill")].map(pill => pill.textContent)).toEqual(["已到", "已到"]);
    } finally {
      clock.mockRestore();
    }
  });

  it("renders sources next to the card title and hides panel buttons on the display", async () => {
    const el = await renderCard(makeCard({
      title: "科技早报",
      sources: [{ brand: "github", label: "GitHub" }, { brand: "和风天气" }],
      buttons: [
        { kind: "prompt", label: "展开聊聊", prompt: "展开说说第一条", compose: false },
        { kind: "url", label: "打开原网页", url: "https://example.com/news" },
      ],
      blocks: [{ type: "text", text: "今日暂无重要故障" }],
    }));
    const sources = [...el.querySelectorAll(".vivic-core-head .vivic-core-source")].map(n => n.textContent);
    expect(sources).toEqual(["GitHub", "和风天气"]);
    expect(el.querySelectorAll("button")).toHaveLength(0);
    expect(el.querySelectorAll("a")).toHaveLength(0);
    expect(el.textContent).not.toContain("展开聊聊");
    expect(el.textContent).not.toContain("打开原网页");
  });

  it("renders refresh status notices without hiding existing content, and formats refreshedAt", async () => {
    const eightAm = new Date(2026, 10, 16, 8, 0).getTime();

    const okEl = await renderCard(makeCard({
      title: "正常面板",
      refreshStatus: "ok",
      refreshedAt: eightAm,
      blocks: [{ type: "text", text: "最新数据" }],
    }));
    expect(okEl.querySelector(".vivic-core-refresh-status")).toBeNull();
    expect(okEl.querySelector(".vivic-core-refreshed-at")?.textContent).toBe("8:00 更新");

    const cases: Array<[string, string]> = [
      ["needs_reconnect", "8:00 检查失败 · 需要重新连接"],
      ["limited", "8:00 检查失败 · 额度不足"],
      ["failed", "8:00 检查失败"],
    ];
    for (const [status, expected] of cases) {
      const el = await renderCard(makeCard({
        title: "异常面板",
        refreshStatus: status,
        refreshedAt: eightAm - 3_600_000,
        refreshCheckedAt: eightAm,
        blocks: [{ type: "text", text: "保留的旧内容" }],
      }));
      expect(el.querySelector(".vivic-core-text")?.textContent).toBe("保留的旧内容");
      expect(el.querySelector(".vivic-core-refresh-status")?.textContent).toBe(expected);
      expect(el.querySelector(".vivic-core-refreshed-at")?.textContent).toBe("7:00 更新");
    }
    for (const stamp of [{ refreshedAt: eightAm }, { refreshCheckedAt: eightAm }]) {
      const el = await renderCard(makeCard({ refreshStatus: "failed", ...stamp, blocks: [{ type: "text", text: "旧内容" }] }));
      expect(el.querySelector(".vivic-core-refresh-status")?.textContent).toBe("8:00 检查失败");
      expect(el.querySelector(".vivic-core-refreshed-at")).toBeNull();
    }
    const denied = await renderCard(makeCard({ refreshStatus: "failed", refreshCheckedAt: eightAm,
      refreshError: "刷新模型不在网关的模型许可名单内", blocks: [{ type: "text", text: "旧内容" }] }));
    expect(denied.querySelector(".vivic-core-refresh-status")?.textContent).toBe("8:00 检查失败 · 刷新模型不在网关的模型许可名单内");
  });

  it("tolerates unknown block types without crashing the card", async () => {
    const parsed = CoreCardSchema.parse(makeCard({
      title: "混合面板",
      blocks: [
        { type: "sentence", runs: [{ text: "已知内容正常显示" }] },
        { type: "future_chart", series: [1, 2, 3] },
      ],
    }));
    const el = await renderCard(parsed);
    expect(el.querySelector(".vivic-core-title")?.textContent).toBe("混合面板");
    expect(el.querySelector(".vivic-core-sentence-runs")?.textContent).toBe("已知内容正常显示");

    const unknownOnly = CoreCardSchema.parse(makeCard({
      title: "仅未知组件",
      blocks: [{ type: "future_widget", value: 42 }],
    }));
    const onlyEl = await renderCard(unknownOnly);
    expect(onlyEl.querySelector(".vivic-core-title")?.textContent).toBe("仅未知组件");
  });
});

describe("CoreCardView formatting helpers", () => {
  it("formats calendar days, domains, refresh statuses, and refresh times safely", () => {
    expect(formatCalendarDay("2026-11-16")).toBe("11月16日 周一");
    expect(formatCalendarDay("2026-02-30")).toBeNull();
    expect(formatUrlDomain("https://www.news.example.com/a/b")).toBe("news.example.com");
    expect(formatUrlDomain("javascript:alert(1)")).toBeNull();
    expect(formatRefreshStatus("ok")).toBeNull();
    expect(formatRefreshStatus("needs_reconnect")).toBe("需要重新连接");
    expect(formatRefreshStatus("limited")).toBe("额度不足");
    expect(formatRefreshStatus("failed")).toBe("检查失败");
    expect(formatRefreshedAt(new Date(2026, 10, 16, 8, 5).getTime())).toBe("8:05 更新");
    expect(formatRefreshedAt("invalid")).toBeNull();
  });
});
