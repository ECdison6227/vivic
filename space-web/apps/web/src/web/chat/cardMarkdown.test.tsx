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

it("escapes link definitions and GFM tables inside detail lines so TodoCard refresh retains receipt URLs and amounts", async () => {
  const { openCards } = await import("../../../../../../plugins/space/lib/cards.js");
  const { createPanelRefresh } = await import("../../../../../../plugins/space/lib/refresh.js");

  // Each detail has an exact wire representation and an exact refreshed value.
  const cases: { source: string; markdown: string; text: string }[] = [];
  const url = "https://pay.example.com/receipt?id=123";
  const escapedUrl = "https\\://pay.example.com/receipt?id=123";
  for (const [source, markdown] of [
    ["（详见 " + url + "）内部_归档_版", "（详见 " + escapedUrl + "）内部\\_归档\\_版"],
    ["（详见 " + url + "）", "（详见 " + escapedUrl + "）"],
    ["【" + url + "】*归档*", "【" + escapedUrl + "】\\*归档\\*"],
    ["原件：" + url + " 内部_归档_版", "原件：" + url + " 内部\\_归档\\_版"],
    ["原件：" + url, "原件：" + url],
  ]) {
    cases.push({ source, markdown, text: source });
  }
  for (const source of [
    "参数：dir=v2/`12`/Archive", "附件：=v2/`12`/Archive", "附件：rc1/`12`",
    "附件：dec12/`12`", "附件：dir=B2/`12`", "附件：dir=SUM(B2)/`12`",
    "附件：=B2/`12`/Archive", "附件：=B2/`12`\\Archive", "附件：=B2/`12`.pdf",
    "附件：=SUM(B2)/`12`/Archive", "附件：=B2/`12`/12Archive", "附件：receipts/`Archive(2026)`",
    "附件：dir=(B2/`12`).pdf", "附件：=ROUND(B2*`12`,2).pdf",
    "运行：python check.py dir=v2/`12`/Archive", "运行：python check.py --dir=rc1/`12`.pdf",
    "附件：XFD1048577/`12`", "附件：ZZZ1/`12`", "附件：A0/`12`",
    "附件：=rc1/Receipts/`December`/Archive",
    "附件：amount/`SUM(C100000:XFE1048576)`",
    "归档配置：output = receipts/2026/`Q4`", "归档配置：output = receipts/2026/`Q4`_final.pdf",
    "归档配置：=receipts/2026/`Q4`_final.pdf",
    "归档配置：=receipts/`Q4`/final.pdf", "路径： =receipts/`Q4`/Archive",
    "参数：=reports/`Q4`/pending", "目录：=B2/`12`/Pending",
    "明细：=receipts/`Q4`/final.xlsx", "明细：=B2/`12`/final.ofx",
    "明细：=receipts/final.CSV/`Q4`", "明细：=receipts/`Q4`/final.custom2",
    "明细：=report.txt/`Q4`/C2",
    "原件：Excel =receipts/`Q4`/final.pdf",
    "明细：=receipts/`Q4`/FINAL.PARQUET", "明细：=receipts/`Q4`/FINAL.XML",
    ...["PARQUET", "XML", "YML", "PROPERTIES", "BAK", "SQL", "MD", "HTML", "JPEG", "7Z", "MP3", "MP4", "TS"]
      .map(ext => "明细：=ledger/`Q4`/batch." + ext),
    "明细：=ledger/source.YAML/`Q4`", "明细：=receipts/`Q4`/final",
    "明细：=Ledger/`Q4`/Backups", "明细：=Ledger/SHARED/`Q4`",
    ...["备份", "存档", "位置", "地址", "文件夹", "输出", "输入", "来源", "目标", "Attachment", "PATH"]
      .map(label => label + ": =Ledger/`Q4`/Quarter"),
  ]) {
    cases.push({ source, markdown: source.replace(/[\\`*_]/g, "\\$&"), text: source });
  }
  for (const source of [
    "核对（=B2/`12`）", "核对 =B2/`12`", "核对：=B2/`12`.",
    "对账公式 Excel =SUM(B2:B12)/`C2`", "公式：Excel = -ROUND(B2/`C2`,2)",
    "公式：Excel = SUM(B2:B12)/`C2`", "对账公式 Excel = -B2/`C2`",
    ...["+", "*", "^"].map(op => "公式 Excel = B2" + op + "D2/`C2`"),
    "对账公式 Excel = B2:B12/`C2`", "每人每月应付：=YTD1/`12`/MonthsInPeriod",
    "每人每月应付：=B2/`12`/MonthsInPeriod",
    "明细：=SUM(B2)/`12`/Pending", "明细：=B2:B12/`12`/Data",
    "明细：=$B$2/`12`/Reports", "明细：=Reports/`$C$2`/D2",
    "明细：=Reports/`SUM(C2:C12)`", "明细：=B2/`12`+Data",
  ]) {
    cases.push({ source, markdown: source.replaceAll("*", "\\*"), text: source.replaceAll("`", "") });
  }
  const receipt = "原件：https://pay.example.com/receipt?";
  const escapedReceipt = "原件：https\\://pay.example.com/receipt?";
  for (const [separator, clause, plain] of [
    ...[..."。；！？"].map(mark => [mark, "分摊按`=B2/C2`计算", "分摊按=B2/C2计算"]),
    ["。", "参照`单据`核对", "参照单据核对"],
    ["，", "分摊按`=B2/C2`计算", "分摊按=B2/C2计算"],
    ["，", "查询``SELECT `order` FROM invoices``核对", "查询SELECT `order` FROM invoices核对"],
    ["，", "请加`--dry-run`运行", "请加--dry-run运行"],
    ["，", "字段：`amount`核对", "字段：amount核对"],
    ["，", "请使用`amount`核对", "请使用amount核对"],
    ["，", "注`--dry-run`运行", "注--dry-run运行"],
    ["。", "分摊按`=B2/C2`计算，另存a.pdf", "分摊按=B2/C2计算，另存a.pdf"],
    ["。", "分摊按`=B2/C2`参照`a/b.pdf`核对", "分摊按=B2/C2参照a/b.pdf核对"],
    ["。", "分摊按`=B2/C2`计算 另存a.pdf", "分摊按=B2/C2计算 另存a.pdf"],
    ["。", "分摊按`=B2/C2`（元/人）", "分摊按=B2/C2（元/人）"],
    ["。", "分摊按`=B2/C2` (USD/person) 核对", "分摊按=B2/C2 (USD/person) 核对"],
    ["。", "分摊按`=B2/C2`（以 USD/人计）见明细.xlsx", "分摊按=B2/C2（以 USD/人计）见明细.xlsx"],
    ["。", "分摊按`=B2/C2`核对脚本reconcile.applescript", "分摊按=B2/C2核对脚本reconcile.applescript"],
    ["。", "查询`SELECT total`核对脚本reconcile.applescript", "查询SELECT total核对脚本reconcile.applescript"],
    ["。", "备注`dry run`核对脚本reconcile.applescript", "备注dry run核对脚本reconcile.applescript"],
    ["。", "请加`--dry-run`(USD/person)", "请加--dry-run(USD/person)"],
    ["。", "字段：`code`(USD/person)", "字段：code(USD/person)"],
    ["。", "字段：`code`核对脚本reconcile.applescript", "字段：code核对脚本reconcile.applescript"],
    ["。", "回单`12`另存copy.pdf", "回单12另存copy.pdf"],
    ["。", "单价`6.5`(元/件)", "单价6.5(元/件)"],
    ["。", "金额`100`(元)", "金额100(元)"],
    ["。", "单价`6.5`(USD/pc)", "单价6.5(USD/pc)"],
    ["。", "汇率`7.2`(USD/CNY)", "汇率7.2(USD/CNY)"],
    ["。", "合计`12`(items)", "合计12(items)"],
    ["。", "备注`12`(CNY/pc)", "备注12(CNY/pc)"],
    ["。", "备注`12`(件)", "备注12(件)"],
    ["。", "实付`6.5`(USD)", "实付6.5(USD)"],
    ["。", "税率`6%`(VAT)", "税率6%(VAT)"],
    ...["应付", "已付", "未付", "待付", "预付", "尾款", "原价", "现价", "均价", "差价", "费率", "利率", "折合", "共计"]
      .map(label => ["。", label + "`12`(net)", label + "12(net)"]),
    ...["6.5", "6%", "7.25%"].map(value => ["。", "备注`" + value + "`(net)", "备注" + value + "(net)"]),
    ...["USD", "VAT", "tax", "SGD/pc", "kg", "mins", "items", "cost/person", "cost/kg"]
      .map(unit => ["。", "备注`12`(" + unit + ")", "备注12(" + unit + ")"]),
    ...["另存为copy.pdf", "保存至backup.pdf", "导出到out.csv", "见附件a.pdf", "打开报表Q4.xlsx", "参考清单A.csv"]
      .map(tail => ["。", "回单`12`" + tail, "回单12" + tail]),
  ]) {
    const head = "id=123" + separator;
    cases.push({ source: receipt + head + clause, markdown: escapedReceipt + head + clause, text: receipt + head + plain });
  }
  for (const query of [
    "file=2026，批次`12`", "file=Dec2026，批次`12`", "batch=归档，批次`12`",
    "memo=已审核；待归档&batch=归档，`12`", "batch=归档)批次`12`",
    "file=2026。批次`12`.ofx", "file=2026；分摊按`=B2/C2`&key=1", "file=2026；分摊按`=B2/C2`?key=1",
    "file=2026，字段：`code`.qif",
    ...["月.pdf&download=1", "月.pdf", "月&download=1", "月?key=1", "月/原件", "月#原件",
      "月`第。1版`.pdf", "（最终版）.pdf", "（最终版）&download=1"].map(tail => "file=已付款。批次`12`" + tail),
  ]) {
    cases.push({ source: receipt + query, markdown: escapedReceipt + query.replaceAll("`", "\\`"), text: receipt + query });
  }
  const configUrl = "https://docs.example.com/download?file=生产。配置`12`.properties";
  const signedUrl = "https://docs.example.com/download?file=财务。回单`12`";
  const receiptFilename = "https://docs.example.com/download?file=付款。回单`12`";
  for (const source of [configUrl, configUrl + "&download=1", signedUrl + "(signed/2026)", signedUrl + "(signed/2026)版", signedUrl + "(signed)",
    receiptFilename + "最终版v2.pdf", receiptFilename + "正式版final.pdf"]) {
    cases.push({ source, markdown: source.replace("https:", "https\\:").replaceAll("`", "\\`"), text: source });
  }
  const noQuery = "原件：https://docs.example.com/receipt。备注`12`(signed)";
  cases.push({ source: noQuery, markdown: noQuery.replace("https:", "https\\:"), text: noQuery.replaceAll("`", "") });
  cases.push({
    source: "（" + url + "。分摊按`=B2/C2`计算）另存a.pdf",
    markdown: "（" + escapedUrl + "。分摊按`=B2/C2`计算）另存a.pdf",
    text: "（" + url + "。分摊按=B2/C2计算）另存a.pdf",
  });
  const wrappedFile = "（" + url + "。批次`12`月.pdf）已归档";
  cases.push({ source: wrappedFile, markdown: wrappedFile.replace(url, escapedUrl).replaceAll("`", "\\`"), text: wrappedFile });
  for (const formula of [
    "=ROUND(B2/`AVERAGE(C2:C6)`,2)", "=IFERROR(B2/`SUM(C2:C6)`, 0)", "=(B2+D2)/`COUNT(C2:C6)`",
    "`SUM(B2:B10)`/`COUNT(C2:C10)`", "B2/`AVERAGE(C2:C6)`", "b2/`average(c2:c6)`", "(B2+D2)/`COUNT(C2:C6)`",
    "= -ROUND((B2+D2)/`AVERAGE(C2:C6)`, 2)", "B2/`(C2+D2)`", "=ROUND((B2*D2)/`IF(C2=0,1,C2)`, 2)", "=IF(B2,`)`,ROUND(C2/`D2`,2))",
    "=B100000/`C2`", "B100000/`C2`", "=XFD1048576/`C2`", "XFD1048576/`C2`",
    "=b100000/`C2`", "=$b$100000/`C2`", "=YTD1/`C2`", "=XFE1048576/`12`",
    "=Revenue.YTD/`C2`/b100000", "=Revenue.ytd/`C2`/b100000", "=B2*Revenue.YTD/`C2`",
    "=YTD1/`C2`/MonthsInPeriod",
    "=B2/`$XFD$1048576`", "B2/`$XFD$1048576`", "amount/`SUM(C100000:XFD1048576)`",
  ]) {
    const source = "每人应付：" + formula;
    cases.push({ source, markdown: source.replaceAll("*", "\\*"), text: source.replaceAll("`", "") });
  }
  cases.push({
    source: "=ROUND(B2*`SUM(C2*C3,D2)`,2) 附件：/Users/shared/Dec`12`.ofx",
    markdown: "\\=ROUND(B2\\*`SUM(C2*C3,D2)`,2) 附件：/Users/shared/Dec\\`12\\`.ofx",
    text: "=ROUND(B2*SUM(C2*C3,D2),2) 附件：/Users/shared/Dec`12`.ofx",
  });
  for (const executable of [
    "./bin/check-receipt", "../bin/check-receipt", "~/bin/check-receipt", "scripts/check-receipt",
    "./tools/check-receipt", "/Users/shared/project/bin/check-receipt", "./check-receipt",
    "../jobs/check-receipt", "scripts/accounting/check-receipt",
  ]) {
    for (const arg of ["`--dry-run`", "`-n`", "`KEY=val`", "--dry-run", "-n", "KEY=val"]) {
      const source = "检查：" + executable + " " + arg + (arg.startsWith("`") ? " receipt.pdf" : " `receipt` receipt.pdf");
      cases.push({ source, markdown: source.replace("~", "\\~"), text: source.replaceAll("`", "") });
    }
  }
  for (const file of ["December.ofx", "December.qif", "December.parquet", "December.bak", "ledger"]) {
    for (const arg of ["`--output`", "-o `ledger`"]) {
      const source = "运行：python reconcile.py /Users/shared/" + file + " " + arg + " ledger.csv";
      cases.push({ source, markdown: source, text: source.replaceAll("`", "") });
    }
  }
  for (const ext of ["ofx", "qif", "parquet", "bak", "properties", "sh", "pdf"]) {
    const source = "附件：/Users/shared/December." + ext + " `Archive` ledger.csv";
    cases.push({ source, markdown: source, text: source.replaceAll("`", "") });
  }
  for (const source of [
    "附件：/Users/shared/财务/预算.R `2026` 终版",
    "运行：python reconcile.py /Users/shared/ledger `December` invoices.csv",
    "检查：./reconcile.R `--draft` ledger.xlsx", "运行：\"/opt/vivic/reconcile.R `--draft` ledger.xlsx\"",
    "检查：./Reconcile.R `--draft` ledger.xlsx",
    "原件：pdf -q /Users/shared/ledger `December` invoices.csv",
    "运行：R CMD /Users/shared/ledger `December` invoices.csv",
    "运行：PowerShell reconcile.PS1 /Users/shared/ledger `December` invoices.csv",
    "运行：Pwsh reconcile.ps1 /Users/shared/ledger `December` invoices.csv",
    "运行：PDF -q /Users/shared/ledger `December` invoices.csv",
  ]) {
    cases.push({ source, markdown: source, text: source.replaceAll("`", "") });
  }
  for (const filename of [
    "财务/预算.R `2026` 终版.xlsx",
    "财务/预算.R `--draft` 终版.xlsx",
    ...["v2", "rev2", "ver2", "rc1", "r2", "part1"].map(tag => "Receipts/December." + tag + " `12` Final.pdf"),
    ...["No", "Nr", "Num", "ID", "Ref", "Pt", "Vol3", "Ch", "Sec", "Fig", "Ed", "Co", "Inc", "Ltd", "Corp", "St", "Mr", "Dr"]
      .map(tag => "Receipts/回单." + tag + " `12` Final.pdf"),
    "Receipts/December `--draft` Final.pdf", "project/bin/Install `Archive` Notes.txt", "project/bin/Install `--draft`.txt",
  ]) {
    const source = "附件：/Users/shared/" + filename;
    cases.push({ source, markdown: source.replaceAll("`", "\\`"), text: source });
  }
  for (const quote of ["'", '"']) {
    for (const prefix of ["附件：", "运行：curl -c ", "运行：bash -e ", "bash -c echo；curl -c ",
      "运行：env curl -c ", "运行：echo bash -c ", "运行：bash -l curl -c ", "运行：sudo nonwrapper bash -c ",
      "运行：sudo -u bash -c ", "运行：-E bash -c ", "运行：bash deploy.sh -c ",
      "运行：bash -o errexit deploy.sh -c ", "运行：bash +e stray -c ", "运行：bash -- -c ",
      "运行：sudo -uroot deploy.sh bash -c ", "运行：bash -o -c "]) {
      const source = prefix + quote + "/Users/shared/Receipts/December `--draft` Final.pdf" + quote;
      cases.push({ source, markdown: source.replaceAll("`", "\\`"), text: source });
    }
    const draft = "附件：" + quote + "/Users/shared/财务/预算.R `--draft` 终版.xlsx" + quote;
    cases.push({ source: draft, markdown: draft.replaceAll("`", "\\`"), text: draft });
    const innerQuote = quote === "'" ? '"' : "'";
    const nested = "运行：env VAR=1 /bin/bash -l -c " + quote + "python reconcile.py " + innerQuote +
      "/Users/shared/Receipts/December `--draft` Final.pdf" + innerQuote + quote;
    cases.push({ source: nested, markdown: nested.replaceAll("`", "\\`"), text: nested });
    const file = "运行：python reconcile.py " + quote + "/Users/shared/Receipts/December `--output` backup.csv" + quote;
    cases.push({ source: file, markdown: file.replaceAll("`", "\\`"), text: file });
    const command = "运行：" + quote + "./bin/check-receipt `--dry-run` receipt.pdf" + quote;
    cases.push({ source: command, markdown: command, text: command.replaceAll("`", "") });
    for (const shell of ["bash -c ", "sh -lc ", "fish --command ", "bash -ce ", "bash -ec ", "/bin/bash -ce ", "",
      "env bash -c ", "env VAR=1 /bin/bash -lc ", "sudo -E bash -ce ", "bash -l -c ",
      "sudo -Eu root bash -c ", "env -iu VAR bash -c ", "bash -o pipefail -c ", "bash +e -c ",
      "sudo -uroot bash -c ", "env -iuSTATUS bash -c ",
      "bash -eo errexit +O extglob -lc ", "env -iu VAR sudo -Eu root /bin/bash +o pipefail --command ",
      "env VAR=1 sudo -u root command /bin/zsh -l -c ", "nohup time nice -n 5 exec dash --command ",
      "MODE=check ksh -c ", "echo done && env ash -c "]) {
      const run = "运行：" + shell + quote + "/opt/vivic/check-receipt `--dry-run` receipt.pdf" + quote;
      cases.push({ source: run, markdown: run, text: run.replaceAll("`", "") });
      const args = "运行：" + shell + quote + "python reconcile.py /Users/shared/ledger `--output` ledger.csv" + quote;
      cases.push({ source: args, markdown: args, text: args.replaceAll("`", "") });
    }
  }
  const quotedInput = "运行：sh -lc 'python reconcile.py \"/Users/shared/Receipts/December `--draft` Final.pdf\"'";
  cases.push({ source: quotedInput, markdown: quotedInput.replaceAll("`", "\\`"), text: quotedInput });
  for (const dir of ["bin", "libexec"]) {
    for (const option of ["-I/opt/homebrew/include", "-L/usr/local/lib", "-DDEBUG=1", "-Wl,-rpath,/opt/lib", "-o/tmp/out",
      "-DVERSION='\"beta\"'", '--sysroot="/opt/sdk"']) {
      const command = "编译：/usr/" + dir + "/clang `" + option + "` main.c";
      cases.push({ source: command, markdown: command, text: command.replaceAll("`", "") });
    }
  }
  const script = "运行：Rscript /Users/shared/reconcile.R `December` invoices.csv";
  cases.push({ source: script, markdown: script, text: script.replaceAll("`", "") });
  const bareOption = "编译：/usr/bin/clang -I/opt/homebrew/include `main` main.c";
  cases.push({ source: bareOption, markdown: bareOption, text: bareOption.replaceAll("`", "") });

  for (const label of ["原件：PDF", "附件：CSV", "格式：  pdf", "原件：pdf", "CSV", "XLSX", "See", "File", "Excel"]) {
    const source = label + " /Users/shared/Receipts/December `12` Final.pdf";
    cases.push({ source, markdown: source.replaceAll("`", "\\`"), text: source });
  }
  for (const label of ["MP4", "A4", "UTF8", "UTF-8", "Ver.2", "Attachment: pdf", "FILE: pdf",
    "Path: pdf", "original: pdf", "receipt: pdf", "invoice: pdf", "format: pdf", "type: pdf", "formula: pdf"]) {
    const source = label + " /Users/shared/Receipts/December `12` Final.mp4";
    cases.push({ source, markdown: source.replaceAll("`", "\\`"), text: source });
  }
  for (const label of ["See", "PDF", "R", "Tool reconcile.py", "File CMD"]) {
    const source = label + " /Users/shared/财务/预算.R `--draft` 终版.xlsx";
    cases.push({ source, markdown: source.replaceAll("`", "\\`"), text: source });
  }
  const genericHead = "运行：Tool reconcile.py /Users/shared/ledger `December` invoices.csv";
  cases.push({ source: genericHead, markdown: genericHead.replaceAll("`", "\\`"), text: genericHead });
  const documentInProse = "See /Users/shared/Receipts/December `--draft` Final.pdf";
  cases.push({ source: documentInProse, markdown: documentInProse.replaceAll("`", "\\`"), text: documentInProse });

  const displayProps = CoreCardSchema.shape.displayProps.parse({
    title: "十二月付款待办",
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
            lines: [
              "付款成功\n\n[电子回单]: https://example.com/receipts/RC-2026-01",
              "| 收款方 |\n| --- |\n| 科技园物业 | ¥3,000 |",
              "\\[备用回单]: https://example.com/receipts/RC-2026-02",
              "查询回单：https://example.com/receipts?ids[]=RC-2026-01",
              "核算公式：`=B2*C2*D2`",
              "电子回单：[打开原件](https://example.com/receipts/RC-2026-01)",
              "本地归档：C:\\_archive\\receipts",
              "开头分隔符 `\n结尾分隔符 `",
              "内网回单：http://nas:5000/invoices/receipt_2026.pdf",
              "围栏标记 ``` 行内标记 `",
              "大写门户：WWW.EXAMPLE.COM/_archive_/receipt.pdf",
              "收件邮箱：_finance_@example.com",
              "反引号参数回单：https://pay.example.com/receipt?file=dec`12`.pdf",
              "中文标点反引号回单：https://pay.example.com/receipt?file=归档，`12`月.pdf",
              "门户反引号回单：www.pay.example.com/receipt?file=dec`12`.pdf",
              "本地反引号文件：C:\\_archive\\dec`12`.pdf",
              "相对路径反引号回单：receipts/dec`12`.pdf",
              "全角冒号参数回单：https://pay.example.com/receipt?file=归档：`12`月.pdf&download=1",
              "带空格路径回单：/Users/shared/Receipts/Dec`12 final`.pdf",
              "反引号后空格路径回单：/Users/shared/Receipts/Dec`12` Final.pdf",
              "双侧空格路径回单：/Users/shared/Receipts/Dec `12` Final Report.pdf",
              "段首反引号带空格路径：/Users/shared/Receipts/`Dec 12` Final.pdf",
              "相对带空格路径回单：receipts/Dec`12` Final.pdf",
              "反斜杠紧接反引号路径：C:\\_archive\\`12` Final.pdf",
              "方括号包裹含右括号反引号路径：【/Users/shared/Receipts/报告`第1】版`.pdf】",
              "内嵌括号反引号文件名：/Users/shared/报告（`第1版`）.pdf",
              "长空格英文路径回单：/Users/shared/Receipts/2026 December Office Electricity Receipt `12` Final.pdf",
              "外层括号附注路径与查询：（详见 /Users/shared/Receipts/Dec`12` Final.pdf）查询``SELECT `order` FROM invoices``",
              "目录后括号内嵌代码与附件：上传至 /Users/shared/dir（含`README`与a.pdf）",
              "相对目录包裹全名反引号：receipts/`dec12.pdf`",
              "相对目录含反引号无扩展名：receipts/`2026`/December",
              "中文相对目录含反引号：财务/回单`12`/电子版",
              "相对目录数字段含反引号：receipts/`12`/Archive",
              "查询参数句尾逗号反引号：https://pay.example.com/receipt?batch=归档，批次`12`",
              "跨查询参数分号反引号：https://pay.example.com/receipt?memo=已审核；待归档&batch=归档，`12`",
              "网址后句号另起公式：原件：https://pay.example.com/receipt?id=123。分摊按`=B2/C2`",
              "查询参数单独右括号反引号：https://pay.example.com/receipt?batch=归档)批次`12`",
              "版本号加括号反引号路径：/Users/shared/Receipts/December.v2(批次`12`).pdf",
              "版本号加空格反引号路径：/Users/shared/Receipts/December.v2 `12` Final.pdf",
              "修订号加空格反引号路径：/Users/shared/Receipts/December.rev2 `12` Final.pdf",
              "文件名内嵌短横标记反引号：/Users/shared/Receipts/December `--draft` Final.pdf",
              "项目bin目录带空格文档：/Users/shared/project/bin/Install `Archive` Notes.txt",
              "脚本加命令选项与文件：/usr/local/bin/check-receipt.sh `--dry-run` receipt.pdf",
              "无后缀命令加选项与文件：/usr/local/bin/check-receipt `--dry-run` receipt.pdf",
              "裸文件名带空格反引号：Dec`12` Final.pdf",
              "查询SQL``SELECT `order` FROM invoices``",
              "原件：https://example.com/receipt，查询``SELECT `order` FROM invoices``",
              "比例核算：A/B=`净额`/`税率`",
              "月人均金额：B2/`C2`/12",
              "月均分摊：total/`headcount`/12",
              "请在财务系统核对本月物业电费和办公室租金的付款记录再把电子回单上传到共享文件夹",
            ],
          },
          {
            id: "net",
            title: "专线宽带",
            value: "¥450",
            tag: "待付款",
            done: false,
          },
          { id: "boundaries", title: "明细核对", done: false, lines: cases.map(entry => entry.source) },
        ],
      },
    ],
  });

  const md = cardMarkdown(displayProps);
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
    expect(md).toContain("https://example.com/receipts?ids[]=RC-2026-01");
    expect(md).toContain("`=B2*C2*D2`");
    const res = await refresh.refreshNow(created.id);
    expect(res.refreshStatus).toBe("ok");
    expect(res.updated).toBe(true);
    const stored = kv.get(created.id) as {
      data: { record: { displayProps: { items: { text: string; done: boolean }[] } } };
    };
    const items = stored.data.record.displayProps.items;
    expect(items).toHaveLength(3);
    expect(md.split("- [ ] 明细核对\n")[1]?.trimEnd().split("\n")).toEqual(cases.map(entry => "  - " + entry.markdown));
    expect(items[2].text.split("\n")).toEqual(["明细核对", ...cases.map(entry => "- " + entry.text)]);
    expect(items[0].done).toBe(true);
    expect(items[0].text).toContain("[电子回单]: https://example.com/receipts/RC-2026-01");
    expect(items[0].text).toContain("| 科技园物业 | ¥3,000 |");
    expect(items[0].text).toContain("\\[备用回单]: https://example.com/receipts/RC-2026-02");
    expect(items[0].text).toContain("https://example.com/receipts?ids[]=RC-2026-01");
    expect(items[0].text).toContain("=B2*C2*D2");
    expect(items[0].text).toContain("电子回单：[打开原件](https://example.com/receipts/RC-2026-01)");
    expect(items[0].text).toContain("本地归档：C:\\_archive\\receipts");
    expect(items[0].text).toContain("开头分隔符 `\n结尾分隔符 `");
    expect(items[0].text).toContain("内网回单：http://nas:5000/invoices/receipt_2026.pdf");
    expect(items[0].text).toContain("围栏标记 ``` 行内标记 `");
    expect(items[0].text).toContain("大写门户：WWW.EXAMPLE.COM/_archive_/receipt.pdf");
    expect(items[0].text).toContain("收件邮箱：_finance_@example.com");
    expect(items[0].text).toContain("反引号参数回单：https://pay.example.com/receipt?file=dec`12`.pdf");
    expect(items[0].text).toContain("中文标点反引号回单：https://pay.example.com/receipt?file=归档，`12`月.pdf");
    expect(items[0].text).toContain("门户反引号回单：www.pay.example.com/receipt?file=dec`12`.pdf");
    expect(items[0].text).toContain("本地反引号文件：C:\\_archive\\dec`12`.pdf");
    expect(items[0].text).toContain("相对路径反引号回单：receipts/dec`12`.pdf");
    expect(items[0].text).toContain("全角冒号参数回单：https://pay.example.com/receipt?file=归档：`12`月.pdf&download=1");
    expect(items[0].text).toContain("带空格路径回单：/Users/shared/Receipts/Dec`12 final`.pdf");
    expect(items[0].text).toContain("反引号后空格路径回单：/Users/shared/Receipts/Dec`12` Final.pdf");
    expect(items[0].text).toContain("双侧空格路径回单：/Users/shared/Receipts/Dec `12` Final Report.pdf");
    expect(items[0].text).toContain("段首反引号带空格路径：/Users/shared/Receipts/`Dec 12` Final.pdf");
    expect(items[0].text).toContain("相对带空格路径回单：receipts/Dec`12` Final.pdf");
    expect(items[0].text).toContain("反斜杠紧接反引号路径：C:\\_archive\\`12` Final.pdf");
    expect(items[0].text).toContain("方括号包裹含右括号反引号路径：【/Users/shared/Receipts/报告`第1】版`.pdf】");
    expect(items[0].text).toContain("内嵌括号反引号文件名：/Users/shared/报告（`第1版`）.pdf");
    expect(items[0].text).toContain("长空格英文路径回单：/Users/shared/Receipts/2026 December Office Electricity Receipt `12` Final.pdf");
    expect(items[0].text).toContain("外层括号附注路径与查询：（详见 /Users/shared/Receipts/Dec`12` Final.pdf）查询SELECT `order` FROM invoices");
    expect(items[0].text).toContain("目录后括号内嵌代码与附件：上传至 /Users/shared/dir（含README与a.pdf）");
    expect(items[0].text).toContain("相对目录包裹全名反引号：receipts/`dec12.pdf`");
    expect(items[0].text).toContain("相对目录含反引号无扩展名：receipts/`2026`/December");
    expect(items[0].text).toContain("中文相对目录含反引号：财务/回单`12`/电子版");
    expect(items[0].text).toContain("相对目录数字段含反引号：receipts/`12`/Archive");
    expect(items[0].text).toContain("查询参数句尾逗号反引号：https://pay.example.com/receipt?batch=归档，批次`12`");
    expect(items[0].text).toContain("跨查询参数分号反引号：https://pay.example.com/receipt?memo=已审核；待归档&batch=归档，`12`");
    expect(items[0].text).toContain("网址后句号另起公式：原件：https://pay.example.com/receipt?id=123。分摊按=B2/C2");
    expect(items[0].text).toContain("查询参数单独右括号反引号：https://pay.example.com/receipt?batch=归档)批次`12`");
    expect(items[0].text).toContain("版本号加括号反引号路径：/Users/shared/Receipts/December.v2(批次`12`).pdf");
    expect(items[0].text).toContain("版本号加空格反引号路径：/Users/shared/Receipts/December.v2 `12` Final.pdf");
    expect(items[0].text).toContain("修订号加空格反引号路径：/Users/shared/Receipts/December.rev2 `12` Final.pdf");
    expect(items[0].text).toContain("文件名内嵌短横标记反引号：/Users/shared/Receipts/December `--draft` Final.pdf");
    expect(items[0].text).toContain("项目bin目录带空格文档：/Users/shared/project/bin/Install `Archive` Notes.txt");
    expect(items[0].text).toContain("脚本加命令选项与文件：/usr/local/bin/check-receipt.sh --dry-run receipt.pdf");
    expect(md).toContain("`=B2/C2`");
    expect(items[0].text).toContain("无后缀命令加选项与文件：/usr/local/bin/check-receipt --dry-run receipt.pdf");
    expect(items[0].text).toContain("裸文件名带空格反引号：Dec`12` Final.pdf");
    expect(items[0].text).toContain("查询SQLSELECT `order` FROM invoices");
    expect(items[0].text).toContain("原件：https://example.com/receipt，查询SELECT `order` FROM invoices");
    expect(items[0].text).toContain("比例核算：A/B=净额/税率");
    expect(items[0].text).toContain("月人均金额：B2/C2/12");
    expect(items[0].text).toContain("月均分摊：total/headcount/12");
    expect(md).toContain("`--dry-run`");
    expect(md).toContain("B2/`C2`/12");
    expect(items[0].text).toContain("请在财务系统核对本月物业电费和办公室租金的付款记录再把电子回单上传到共享文件夹");
    expect(md).toContain("A/B=`净额`/`税率`");
    expect(items[1].done).toBe(false);
    expect(items[1].text).toContain("专线宽带 · ¥450 · 待付款");
  } finally {
    refresh.stop();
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
  expect(md).toContain("把 /Users/shared/dir 里的 `readme` 备份到 backup.zip");
  expect(md).toContain("查看 /Users/shared/dir（见`README`）");
});

it("scales with line length across URLs, formulas, command arguments and unmatched delimiters", () => {
  function measure(repeats: number) {
    const receipt = "原件：https://pay.test/r?id=12。分摊按`=B2/C2`计算；";
    const price = "原件：https://pay.test/r?id=12。单价`6.5`(USD/pc)；";
    const formula = "每人应付：=ROUND(B2/`AVERAGE(C2:C6)`,2)；每月应付：=YTD1/`12`/MonthsInPeriod；";
    const command = "运行：python run.py /Users/shared/ledger `--output` ledger.csv；" +
      "运行：env VAR=1 /bin/bash -l -c 'python run.py /Users/shared/ledger `--output` ledger.csv'；";
    const archive = "归档配置：=receipts/`Q4`/final.pdf；原件：PDF /Users/shared/预算.R `--draft` 终版.xlsx；";
    // Later apparent invocations are arguments to echo or to the script.
    const argumentsWithQuotes = " bash -c '/opt/vivic/December `12` Final.pdf'".repeat(repeats) + "；";
    const quotedFiles = "运行：" + "env ".repeat(repeats) + "echo" + argumentsWithQuotes +
      "运行：bash " + "-o pipefail ".repeat(repeats) + "deploy.sh" + argumentsWithQuotes;
    const prefix = "word,".repeat(repeats) + "sum(".repeat(repeats);
    const wrapped = "(https://p.test/r)".repeat(repeats) + "`code`";
    const detail = prefix + (receipt + price + formula + command + archive).repeat(repeats) + quotedFiles + wrapped;
    const expectedClause = (receipt + price).replaceAll("https:", "https\\:") + formula + command + archive.replaceAll("`", "\\`");
    const expected = prefix + expectedClause.repeat(repeats) + quotedFiles.replaceAll("`", "\\`") + wrapped.replaceAll("https:", "https\\:");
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
