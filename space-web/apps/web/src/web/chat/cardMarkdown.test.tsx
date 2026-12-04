// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { CoreCardSchema } from "@vivic/contracts";
import { expect, it, vi } from "vitest";
import { toDisplayCard } from "@/display/core/board";
import { CoreApi } from "../coreApi";
import { CardReader } from "./CardReader";
import { cardMarkdown } from "./cardMarkdown";

it("exports paid and unpaid checklist items with amounts, dates, detail lines, URLs, and sibling block fields", () => {
  const displayProps = CoreCardSchema.shape.displayProps.parse({
    title: "十二月费用结算",
    kind: "reply",
    blocks: [
      {
        type: "stats",
        items: [
          { label: "已付合计", value: "3,000", unit: "元", suffix: "环比持平", note: "含物业" },
        ],
      },
      {
        type: "list",
        title: "付款清单",
        items: [
          {
            id: "rent",
            title: "工位租金",
            value: "¥3,000",
            day: "2026-12-01",
            tag: "已付款",
            done: true,
            note: "对公转账",
            lines: ["收款方：科技园物业", "回单号：20261201-09"],
            url: "https://example.com/receipts/rent",
          },
          {
            id: "cloud",
            title: "云主机续费",
            value: "¥860",
            date: "2026-12-10 18:00",
            tag: "待付款",
            done: false,
            note: "到期前三天提醒",
          },
        ],
      },
      {
        type: "list",
        title: "异常账单",
        empty: "本月暂无异常账单",
        items: [],
      },
      {
        type: "stages",
        title: "报销进度",
        items: [
          { label: "提交单据", state: "done", date: "2026-12-01" },
          { label: "财务复核", state: "current", note: "预计今日完成" },
        ],
      },
    ],
  });

  const md = cardMarkdown(displayProps);
  expect(md).toContain("# 十二月费用结算");
  expect(md).toContain("- 已付合计 · 3,000元 环比持平 · 含物业");
  expect(md).toContain("- [x] [工位租金](<https://example.com/receipts/rent>) · ¥3,000 · 2026-12-01 · 已付款 · 对公转账");
  expect(md).toContain("  - 收款方：科技园物业");
  expect(md).toContain("  - 回单号：20261201-09");
  expect(md).toContain("- [ ] 云主机续费 · ¥860 · 待付款 · 到期前三天提醒 · 2026-12-10 18:00");
  expect(md).toContain("## 异常账单\n\n本月暂无异常账单");
  expect(md).toContain("- 提交单据 · 已完成 · 2026-12-01");
  expect(md).toContain("- 财务复核 · 进行中 · 预计今日完成");
});

it("downloads complete payment checklist markdown through CardReader", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) { this.setAttribute("open", ""); };
  HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) { this.removeAttribute("open"); };
  let downloadedBlob: Blob | undefined;
  let downloadedName = "";
  const origCreateObjectURL = URL.createObjectURL;
  const origRevokeObjectURL = URL.revokeObjectURL;
  URL.createObjectURL = vi.fn((obj: Blob | MediaSource) => {
    downloadedBlob = obj as Blob;
    return "blob:vivic-test-card";
  });
  URL.revokeObjectURL = vi.fn();
  const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
    downloadedName = this.download;
  });

  const card = toDisplayCard({
    id: "card:rent",
    title: "行政账单核对",
    kind: "reply",
    pinned: false,
    status: "active",
    contentVersion: 1,
    blocks: [
      {
        type: "list",
        title: "本月支出",
        items: [
          {
            id: "rent",
            title: "工位租金",
            value: "¥3,000",
            day: "2026-12-01",
            tag: "已付款",
            done: true,
            lines: ["发票已归档"],
            url: "https://example.com/invoice/1",
          },
          {
            id: "net",
            title: "专线宽带",
            value: "¥450",
            date: "2026-12-08",
            tag: "未付款",
            done: false,
          },
        ],
      },
    ],
  })!;

  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    const api = new CoreApi("https://example.com/core", "token", () => {});
    await act(async () => {
      root.render(<CardReader card={card} api={api} onUpdate={() => {}} close={() => {}} />);
    });
    const moreBtn = document.querySelector<HTMLButtonElement>('button[aria-label="摘要操作"]')!;
    await act(async () => moreBtn.click());
    const dlBtn = [...document.querySelectorAll("button")].find(btn => btn.textContent?.includes("下载为 Markdown"))!;
    await act(async () => dlBtn.click());

    expect(downloadedName).toBe("行政账单核对.md");
    expect(downloadedBlob).toBeDefined();
    const text = await downloadedBlob!.text();
    expect(text).toContain("- [x] [工位租金](<https://example.com/invoice/1>) · ¥3,000 · 2026-12-01 · 已付款");
    expect(text).toContain("  - 发票已归档");
    expect(text).toContain("- [ ] 专线宽带 · ¥450 · 未付款 · 2026-12-08");
  } finally {
    clickSpy.mockRestore();
    URL.createObjectURL = origCreateObjectURL;
    URL.revokeObjectURL = origRevokeObjectURL;
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it("indents ordered checklist detail lines by marker width so items 10–12 round-trip through todo-markdown", async () => {
  const { parsePanelSource } = await import("../../../../../../plugins/space/lib/todo-markdown.js");
  const displayProps = CoreCardSchema.shape.displayProps.parse({
    title: "年度十二笔对公账单",
    kind: "pinned",
    blocks: [
      {
        type: "list",
        title: "逐月付款核销",
        ordered: true,
        items: Array.from({ length: 12 }, (_, idx) => {
          const month = idx + 1;
          const no = String(month).padStart(2, "0");
          return {
            id: `bill-${no}`,
            title: `${month}月园区电费`,
            value: `¥${1000 + month * 10}`,
            done: month <= 10,
            lines: [`回单编号：RC-2026-${no}`],
          };
        }),
      },
    ],
  });

  const md = cardMarkdown(displayProps);
  expect(md).toContain("9. [x] 9月园区电费 · ¥1090\n   - 回单编号：RC-2026-09");
  expect(md).toContain("10. [x] 10月园区电费 · ¥1100\n    - 回单编号：RC-2026-10");
  expect(md).toContain("12. [ ] 12月园区电费 · ¥1120\n    - 回单编号：RC-2026-12");

  const reparsed = parsePanelSource(md, true, true) as { items: { text: string; done: boolean }[] };
  expect(reparsed.items).toHaveLength(12);
  reparsed.items.forEach((entry, idx) => {
    const month = idx + 1;
    const no = String(month).padStart(2, "0");
    expect(entry.done).toBe(month <= 10);
    expect(entry.text).toContain(`${month}月园区电费`);
    expect(entry.text).toContain(`回单编号：RC-2026-${no}`);
  });
});

it("preserves multiline detail lines and escapes literal checkbox markers so receipts never split into extra todos", async () => {
  const { parsePanelSource } = await import("../../../../../../plugins/space/lib/todo-markdown.js");
  const displayProps = CoreCardSchema.shape.displayProps.parse({
    title: "行政付款对账",
    kind: "pinned",
    blocks: [
      {
        type: "list",
        items: [
          {
            id: "rent",
            title: "工位租金",
            value: "¥3,000",
            tag: "已付款",
            done: true,
            lines: ["[ ]\n回单编号：RC-2026-01", "[x] 财务已复核\n- 归档柜：A-03"],
          },
          {
            id: "net",
            title: "专线宽带",
            value: "¥450",
            tag: "待付款",
            done: false,
            lines: ["\n[ ]\n回单编号：待回传"],
          },
        ],
      },
    ],
  });

  const md = cardMarkdown(displayProps);
  expect(md).toContain("  - \\[ ]\n    回单编号：RC-2026-01");
  const reparsed = parsePanelSource(md, true, true) as { items: { text: string; done: boolean }[] };
  expect(reparsed.items).toHaveLength(2);
  expect(reparsed.items[0].done).toBe(true);
  expect(reparsed.items[0].text).toContain("工位租金 · ¥3,000 · 已付款");
  expect(reparsed.items[0].text).toContain("[ ]\n回单编号：RC-2026-01");
  expect(reparsed.items[0].text).toContain("[x] 财务已复核\n- 归档柜：A-03");
  expect(reparsed.items[1].done).toBe(false);
  expect(reparsed.items[1].text).toContain("专线宽带 · ¥450 · 待付款");
  expect(reparsed.items[1].text).toContain("[ ]\n回单编号：待回传");
});

function normalized(source: string) {
  return source.replace(/\r\n?/g, "\n").split("\n").map(part => part.trim()).join("\n").trim().replace(/\n\n+/g, "\n\n");
}

it("refreshes a TodoCard from the literal titles, fields and details of the exported checklist", async () => {
  const { openCards } = await import("../../../../../../plugins/space/lib/cards.js");
  const { createPanelRefresh } = await import("../../../../../../plugins/space/lib/refresh.js");
  const details = [
    "`已核对`、``含 ` 反引号``、```未关闭``、孤立的 `",
    "=B2*C2*D2", "=YTD1/`12`/MonthsInPeriod",
    "本地：C:\\财务 归档\\\"Dec `12` Final\"\\_回单_.pdf",
    "运行：bash -c 'printf \"%s\\n\" `date` | tee \"a b\"' && echo $HOME",
    "https://pay.example/r_(中文)?ids[]=1&file=十二`月`.pdf",
    "HTTP://nas:5000/回单_(已付)?id=12 ftp://files.example/旧_(账)?q=a_b",
    "mailto:_finance_@example.com?subject=付款_(核对) XMPP:账务@example.com",
    "www.example.com/_archive_/(回单)?a=b&c=d _finance_@example.com",
    "| 金额 | 日期 |\n| :--- | ---: |\n| ¥300 | 12月 |", "单列表头\n:---:",
    "[x]: https://pay.example/回单", "![alt](url) [a](b) \\[备用回单]",
    "<b>原文</b> <https://pay.example> <!--注释-->\n<!--",
    "&amp; &#65; &#x41; &#X1f600; &NotEqualTilde; \\&amp; &unknown;",
    "- [x] 已付\n+ [ ] 待付\n* 新条目\n1) 顺序\n12. 顺序",
    "# 标题\n> 引用\n---\n***\n___\n===\n~~~\n```",
    " \t 首行  \r\n\t\r\n　\n\n  末行\\  \r",
  ];
  const fields = {
    value: "  *¥3,000*  ", day: "2026-12-01", tag: " ~付~ ",
    note: "\t[x]: url\n   <!--   ", date: "2026-12-01 09:30",
  };
  const titles = ["  `工位租金` \n # 账单 ", " [x](y)\r\n\n\n ![z](a) "];
  const md = cardMarkdown(CoreCardSchema.shape.displayProps.parse({
    title: "十二月费用", kind: "pinned", blocks: [{
      type: "list", title: "核对 <!--", items: [
        { title: titles[0], ...fields, done: true, lines: details },
        { title: titles[1], ...fields, url: "https://example.com/receipts", done: false },
        { title: "　", done: true, lines: ["仅有明细"] },
      ],
    }],
  }));
  const { marked } = await import("marked");
  const template = document.createElement("template");
  template.innerHTML = await marked.parse(md);
  expect([...template.content.querySelectorAll("a")].map(link => link.href)).toEqual(["https://example.com/receipts"]);
  const kv = new Map<string, unknown>();
  const store = {
    async entries() { return [...kv].map(([key, value]) => ({ key, value })); },
    async register(k: string, v: unknown) { kv.set(k, v); },
  };
  let clock = 1_700_000_000_000;
  const panelHost = {
    async defaultAgentId() { return "main"; },
    async validateMemoryFile() {},
    async readSource() { return { bytes: new TextEncoder().encode(md), contentType: "text/markdown" }; },
    async renderPanel() { throw new Error("should not invoke model for checklist markdown"); },
  };
  const cards = await openCards(store, () => {}, () => (clock += 1000), panelHost, { warn() {}, error() {} });
  const created = await cards.write("create", {
    kind: "pinned",
    title: "十二月付款待办",
    type: "TodoCard",
    data: {
      record: {
        displayProps: {
          items: [{ id: "rent", text: "旧工位租金", done: false }],
        },
      },
    },
    refresh: {
      rhythm: "daily",
      at: "09:00",
      timezone: "Asia/Shanghai",
      source: { type: "memory_file", ref: "memory/bills.md" },
      use: "同步待办",
    },
  }, { app: "web", agentId: "main", assertCurrent: () => true });

  const refresh = createPanelRefresh(cards, panelHost, () => (clock += 1000));
  try {
    const result = await refresh.refreshNow(created.id);
    expect(result).toMatchObject({ refreshStatus: "ok", updated: true });
    const stored = kv.get(created.id) as {
      data: { record: { displayProps: { items: { text: string; done: boolean }[] } } };
    };
    const mainText = (title: string) => [title, ...Object.values(fields)].map(normalized).join(" · ");
    expect(stored.data.record.displayProps.items.map(({ text, done }) => ({ text, done }))).toEqual([
      { done: true, text: [mainText(titles[0]), ...details.map(detail => "- " + normalized(detail))].join("\n") },
      { done: false, text: mainText(titles[1]) },
      { done: true, text: "- 仅有明细" },
    ]);
  } finally {
    refresh.stop();
  }
});

it("renders one clickable link for each linked list or links item and keeps its entire literal label", async () => {
  const { marked } = await import("marked");
  const { parsePanelSource } = await import("../../../../../../plugins/space/lib/todo-markdown.js");
  const items = [
    { title: "![x](y) [a](b) \\[] `a`", url: "https://e.test/a)b(?(x)=1&amp;b=2" },
    { title: " &amp; &#65; &#x41; &#X1f600; ", url: "https://e.test/a%20b?q=1&#65;" },
    { title: "www.x.io _a_@x.io HTTPS://x.io", url: "https://e.test/中文_(a)?q=\"a b\"" },
    { title: "\n 第  一行 \n \t\n\r\n <!-- | \\ \t", url: "https://e.test/<>?q=<x>" },
    { title: "方括号和查询参数", url: "http://[::1]:8080/回单?q[]=a|b^{c}" },
    { title: "反斜杠和换行", url: "https://e.test\\@other.test/?q=\\a\r\nb" },
  ];
  for (const type of ["list", "links"] as const) {
    const markdown = cardMarkdown(CoreCardSchema.shape.displayProps.parse({
      title: "回单", kind: "pinned", blocks: [{
        type, title: "票据 <!-- ###", items: type === "list" ? items.map(item => ({ ...item, done: true })) : items,
      }],
    }));
    const template = document.createElement("template");
    template.innerHTML = await marked.parse(markdown);
    const links = [...template.content.querySelectorAll("a")];
    expect(links.map(link => [link.textContent, link.href])).toEqual(items.map(item => [normalized(item.title), new URL(item.url).href]));
    expect(template.content.querySelector("img")).toBeNull();
    const labels = items.map(item => normalized(item.title));
    expect(parsePanelSource(markdown, true, true)).toEqual(type === "list"
      ? { items: labels.map(text => ({ text, done: true })) }
      : { content: "回单\n\n票据 <!-- ###\n\n" + labels.map(text => "- " + text).join("\n") });
  }
});

it("round-trips 640 seeded combinations of literal punctuation, entities, URLs and multiline text", async () => {
  const { parsePanelSource } = await import("../../../../../../plugins/space/lib/todo-markdown.js");
  let seed = 0xc0ffee;
  function pick<T>(choices: readonly T[]) {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    return choices[Math.floor(seed / 2 ** 32 * choices.length)];
  }
  const punctuation = "!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~";
  const tokens = [
    ...punctuation, "`", "``", "```", "````", "账单", "Report", " x  y ", "　", "\t", "\n", "\r", "\r\n", "\n　\n\n",
    "http://", "HTTPS://", "ftp:", "mailto:", "xmpp:", "WWW.", "@x.test", "/中文_(x)?a=1&",
    "&amp;", "&#65;", "&#x41;", "&#X1f600;", "&#91;", "<!--", "[x](url)", "![x](y)", ":---:", "[ ]", "\\",
  ];
  function sample(index: number, length: number) {
    return punctuation[index % punctuation.length] + Array.from({ length }, () => pick(tokens)).join("");
  }
  for (let i = 0; i < 640; i++) {
    const title = sample(i, 7).slice(0, 40);
    const detail = sample(i + 1, 14) + pick(["\n", "\r\n", "\n\t\n\n"]) + sample(i + 2, 8);
    const done = i % 2 === 0;
    const md = cardMarkdown(CoreCardSchema.shape.displayProps.parse({
      title: "原文", kind: "reply", blocks: [{
        type: "list", items: [{ title, done, url: "https://example.com/receipt/" + i, lines: [detail] }],
      }],
    }));
    expect(parsePanelSource(md, true, true), "样本 " + i).toEqual({
      items: [{ done, text: normalized(title) + "\n- " + normalized(detail) }],
    });
  }
});

it("exports long prose and pathological punctuation/backtick checklist lines in linear time without stalling", () => {
  const displayProps = CoreCardSchema.shape.displayProps.parse({
    title: "长文本性能校验",
    kind: "reply",
    blocks: [
      {
        type: "list",
        items: [
          {
            id: "perf",
            title: "请在财务系统核对本月物业电费和办公室租金的付款记录再把电子回单上传到共享文件夹",
            done: false,
            lines: [
              "请在财务系统核对本月物业电费和办公室租金的付款记录再把电子回单上传到共享文件夹".repeat(8),
              `${"财务归档核对说明".repeat(20)} ` + "`单段代码` ".repeat(20) + "/Users/shared/Receipts/Dec`12` Final",
              "把 /Users/shared/dir 里的 `readme` 备份到 backup.zip，查看 /Users/shared/dir（见`README`）",
            ],
          },
        ],
      },
    ],
  });

  const start = performance.now();
  const md = cardMarkdown(displayProps);
  const elapsedMs = performance.now() - start;
  expect(elapsedMs).toBeLessThan(50);
  expect(md).toContain("把 /Users/shared/dir 里的 \\`readme\\` 备份到 backup.zip");
  expect(md).toContain("查看 /Users/shared/dir（见\\`README\\`）");
});

it("scales with line length across URLs, formulas, command arguments and unmatched delimiters", () => {
  function measure(repeats: number) {
    const receipt = "原件：https://pay.test/r?id=12。分摊按`=B2/C2`计算；";
    const price = "原件：https://pay.test/r?id=12。单价`6.5`(USD/pc)；";
    const formula = "每人应付：=ROUND(B2/`AVERAGE(C2:C6)`,2)；每月应付：=YTD1/`12`/MonthsInPeriod；";
    const command = "运行：python run.py /Users/shared/ledger `--output` ledger.csv；" +
      "运行：env VAR=1 /bin/bash -l -c 'python run.py /Users/shared/ledger `--output` ledger.csv'；";
    const archive = "归档配置：=receipts/`Q4`/final.pdf；原件：PDF /Users/shared/预算.R `--draft` 终版.xlsx；";
    const argumentsWithQuotes = " bash -c '/opt/vivic/December `12` Final.pdf'".repeat(repeats) + "；";
    const quotedFiles = "运行：" + "env ".repeat(repeats) + "echo" + argumentsWithQuotes +
      "运行：bash " + "-o pipefail ".repeat(repeats) + "deploy.sh" + argumentsWithQuotes;
    const prefix = "word,".repeat(repeats) + "sum(".repeat(repeats);
    const wrapped = "(https://p.test/r)".repeat(repeats) + "`code`";
    const detail = prefix + (receipt + price + formula + command + archive).repeat(repeats) + quotedFiles + wrapped;
    const expected = detail.replaceAll("`", "\\`").replaceAll("https:", "https\\:");
    const card = CoreCardSchema.shape.displayProps.parse({
      title: "长行", kind: "reply", blocks: [{ type: "list", items: [{ title: "核对", done: false, lines: [detail] }] }],
    });
    let fastest = Infinity;
    for (let run = 0; run < 3; run++) {
      const start = performance.now();
      const markdown = cardMarkdown(card);
      fastest = Math.min(fastest, performance.now() - start);
      expect(markdown).toBe("# 长行\n\n- [ ] 核对\n  - " + expected + "\n");
    }
    return fastest;
  }

  const small = measure(128);
  const large = measure(512);
  // Four times as much text. Allow timer and worker scheduling noise.
  expect(large).toBeLessThan(8 * small + 5);
});
