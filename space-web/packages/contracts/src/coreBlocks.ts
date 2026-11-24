import type { CardRecord, TodoItem } from "./cardRecord";
import { CoreBlockSchema, CoreListItemIdSchema, type CoreBlock, type Tone } from "./coreBlockSchema";
export * from "./coreBlockSchema";
import { isReadableFile } from "./files";
import { cardTitle } from "./cardTargets";

/**
 * Vivic Core L0 blocks: the 8 panel components every Vivic surface can draw
 * (phone home, Space, Display). Mirrors vivicloud `cli/src/panels.ts` block()
 * limits exactly, so anything produced here is accepted by Core as-is.
 */

/** reply = one-off answer · task = has an end · pinned = always-on · doc = kept until deleted. */
export type CoreCardKind = "reply" | "task" | "pinned" | "doc";

export const coreKindFor = (card: CardRecord): CoreCardKind => {
  switch (card.type) {
    case "CoreCard": return card.displayProps.kind;
    case "CountdownCard": return card.sourceData.event ? "pinned" : "task";
    case "WeatherCard": case "SearchResultCard": case "NewsCard": case "TravelOffersCard":
    case "NotificationCard": case "ActivityFeedCard": return "reply";
    default: return "doc";
  }
};

// ── helpers ───────────────────────────────────────────────────────────────
const cut = (value: unknown, max: number) => {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text.length <= max ? text : `${text.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, "")}…`;
};
export const coreTodoTitle = (text: string) => cut(text, 40);

/** Stable within a card, including when a generated name is already a real row ID. */
export function coreTodoIds(items: Pick<TodoItem, "id">[]) {
  const ids = [...new Set(items.map(item => item.id))].sort();
  const used = new Set(ids.filter(id => CoreListItemIdSchema.safeParse(id).success));
  const projected = new Map([...used].map(id => [id, id]));
  for (const id of ids) {
    if (projected.has(id)) continue;
    let hash = 2166136261;
    for (let i = 0; i < id.length; i++) hash = Math.imul(hash ^ id.charCodeAt(i), 16777619);
    const base = `legacy_${(hash >>> 0).toString(36)}`;
    let name = base;
    for (let suffix = 1; used.has(name); suffix++) name = `${base}_${suffix}`;
    projected.set(id, name);
    used.add(name);
  }
  return projected;
}

const opt = (value: unknown, max: number) => { const t = cut(value, max); return t ? t : undefined; };
const DEFAULT_TZ = "Asia/Shanghai";
/** "YYYY-MM-DD HH:mm" in the given zone (Core reads dates in the user's zone). */
export const localDateTime = (iso: string, timeZone = DEFAULT_TZ) => {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false })
    .formatToParts(new Date(iso)).map((p) => [p.type, p.value]));
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour === "24" ? "00" : parts.hour}:${parts.minute}`;
};
const text = (t: unknown): CoreBlock | null => { const v = opt(t, 300); return v ? { type: "text", text: v } : null; };
const LIST_ITEMS_LIMIT = 12;
const BLOCKS_LIMIT = 6;
const list = (title: string | undefined, items: { id?: string; title: unknown; note?: unknown; tag?: unknown; done?: boolean; date?: string; tone?: Tone }[], ordered = false): CoreBlock | null => {
  const rows = items.map((i) => ({ title: cut(i.title, 40), ...(i.id ? { id: i.id } : {}), ...(opt(i.note, 80) ? { note: opt(i.note, 80) } : {}), ...(opt(i.tag, 8) ? { tag: opt(i.tag, 8) } : {}),
    ...(typeof i.done === "boolean" ? { done: i.done } : {}), ...(i.date ? { date: i.date } : {}), ...(i.tone ? { tone: i.tone } : {}) })).filter((i) => i.title).slice(0, LIST_ITEMS_LIMIT);
  return rows.length ? { type: "list", ...(opt(title, 24) ? { title: opt(title, 24) } : {}), ...(ordered ? { ordered: true as const } : {}), items: rows } : null;
};
const table = (title: string | undefined, columns: unknown[], rows: unknown[][]): CoreBlock | null => {
  const cols = columns.slice(0, 4).map((c, i) => cut(c, 10) || `列${i + 1}`);
  const body = rows.slice(0, 12).map((r) => ({ cells: cols.map((_, i) => cut(r[i] ?? "", 24)) }));
  return cols.length && body.length ? { type: "table", ...(opt(title, 24) ? { title: opt(title, 24) } : {}), columns: cols, rows: body } : null;
};
const links = (title: string | undefined, items: { title: unknown; url?: string; note?: unknown }[]): CoreBlock | null => {
  const rows = items.filter((i) => i.url && /^https?:\/\//i.test(i.url)).slice(0, 6)
    .map((i) => ({ title: cut(i.title, 30) || "链接", url: i.url!.slice(0, 500), ...(opt(i.note, 30) ? { note: opt(i.note, 30) } : {}) }));
  return rows.length ? { type: "links", ...(opt(title, 24) ? { title: opt(title, 24) } : {}), items: rows } : null;
};
const WEEKDAY = ["", "周一", "周二", "周三", "周四", "周五", "周六", "周日"];

/** One card's L0 blocks (1–6, valid against Core). Never throws: unknown shapes degrade to text. */
export function toCoreBlocks(card: CardRecord, options: { timeZone?: string } = {}): CoreBlock[] {
  const tz = options.timeZone ?? DEFAULT_TZ;
  const blocks = ((): (CoreBlock | null)[] => {
    switch (card.type) {
      case "CoreCard": return card.displayProps.blocks;
      case "CountdownCard": {
        const sd = card.sourceData;
        const label = cut(sd.event?.title ?? sd.reminderText ?? "计时", 20);
        const date = sd.event ? (sd.event.time ? `${sd.event.date} ${sd.event.time}` : sd.event.date) : localDateTime(sd.targetAt, sd.timeZone ?? tz);
        return [{ type: "countdown", items: [{ label, date, ...(opt(sd.event?.note, 30) ? { note: opt(sd.event?.note, 30) } : {}) }] }];
      }
      case "TodoCard": {
        const { title, items } = card.displayProps;
        const ids = coreTodoIds(items);
        const rows = items.filter(i => i.text.trim()).map(i => ({
          id: ids.get(i.id), title: i.text, done: Boolean(i.done),
        }));
        if (!rows.length) return [text(title)];
        const lists: (CoreBlock | null)[] = [];
        for (let offset = 0; offset < rows.length && lists.length < BLOCKS_LIMIT; offset += LIST_ITEMS_LIMIT) {
          lists.push(list(offset === 0 ? title : "（续）", rows.slice(offset, offset + LIST_ITEMS_LIMIT)));
        }
        return lists;
      }
      case "WeatherCard": {
        const sd = card.sourceData as { location?: { name?: unknown }; city?: unknown };
        const city = typeof sd.location?.name === "string" ? sd.location.name : typeof sd.city === "string" ? sd.city : card.metadata.aliases?.[0];
        return [{ type: "stats", items: [{ label: cut(city ?? "天气", 12), value: `${Math.round(card.displayProps.tempC)}`, unit: "°C" }] }];
      }
      case "NoteCard": {
        const d = card.displayProps;
        if (d.sections) return d.sections.slice(0, 6).map((sec) => list(sec.title, sec.items.map((t) => ({ title: t }))));
        return [text(d.text), d.bullets?.length ? list(undefined, d.bullets.map((b) => ({ title: b }))) : null];
      }
      case "SearchResultCard": return [text(`${card.displayProps.title}：${card.displayProps.summary}`), links("来源", card.sources.map((src) => ({ title: src.title, url: src.url })))];
      case "TableCard": return [table(undefined, card.displayProps.columns, card.displayProps.rows.map((r) => r.map((v) => v ?? "—")))];
      case "ChartCard": return [table(card.displayProps.title, [card.displayProps.xLabel ?? "项目", card.displayProps.yLabel ?? "数值"], card.displayProps.points.map((p) => [p.x, p.y]))];
      case "FileCard": return [text(`文件：${card.displayProps.name}`), isReadableFile(card.displayProps.mediaType) ? text(card.displayProps.previewText) : null];
      case "PaperCard": { const d = card.displayProps; return [text([d.title, d.authors?.join("、"), d.venue, d.year].filter(Boolean).join(" · ")), d.keyPoints?.length ? list("要点", d.keyPoints.map((k) => ({ title: k }))) : text(d.abstract), links(undefined, [{ title: "原文", url: d.url }])]; }
      case "GalleryCard": return [text(`${card.displayProps.title}（${card.displayProps.images.length} 张图片，在 Space 查看）`)];
      case "WeeklyScheduleCard": {
        const d = card.displayProps;
        const byDay = [...d.events].sort((a, b) => a.day - b.day || (a.start ?? "").localeCompare(b.start ?? ""));
        return [list(d.title, byDay.map((e) => ({ title: `${WEEKDAY[e.day]} ${e.start ? `${e.start}${e.end ? `-${e.end}` : ""} ` : ""}${e.title}`, note: e.location, ...(e.done ? { tag: "已完成", tone: "green" as const } : {}) })))];
      }
      case "RoadmapCard": return [{ type: "stages", ...(opt(card.displayProps.title, 24) ? { title: opt(card.displayProps.title, 24) } : {}),
        items: card.displayProps.phases.slice(0, 6).map((p) => ({ label: cut(p.name, 10), state: p.status === "done" ? "done" as const : p.status === "active" ? "current" as const : "todo" as const, ...(opt(p.goal, 30) ? { note: opt(p.goal, 30) } : {}) })) }];
      case "NewsCard": { const d = card.displayProps; return [text(`${d.headline}：${d.summary}`), d.keyPoints?.length ? list(undefined, d.keyPoints.map((k) => ({ title: k }))) : null, links(undefined, [{ title: d.source ?? "原文", url: d.url }])]; }
      case "TimelineCard": return [list(card.displayProps.title, card.displayProps.events.map((e) => ({ title: `${e.date} ${e.title}`, note: e.description })))];
      case "QuoteCard": return [text(`“${card.displayProps.text}”${card.displayProps.author ? ` —— ${card.displayProps.author}` : ""}`)];
      case "StoryCarouselCard": return [list(card.displayProps.title, card.displayProps.slides.map((sl) => ({ title: sl.heading ?? sl.text, note: sl.heading ? sl.text : undefined })))];
      case "ActivityFeedCard": return [list(card.displayProps.title, card.displayProps.items.map((i) => ({ title: i.text, note: i.time }))) ?? text(card.displayProps.title)];
      case "ProgressRingCard": { const d = card.displayProps;
        return [{ type: "progress", items: [{ label: cut(d.title, 20), value: Math.max(0, Math.min(100, Math.round((d.current / d.target) * 100))), note: cut(`${d.current}/${d.target}${d.unit ?? ""}`, 24) }] },
          d.deadline ? { type: "countdown", items: [{ label: "截止", date: d.deadline }] } : null]; }
      case "HabitHeatmapCard": { const d = card.displayProps;
        return [{ type: "stats", items: [{ label: cut(d.habit, 12), value: String(d.checkins.length), unit: "次" }, ...(d.weeklyGoal ? [{ label: "每周目标", value: String(d.weeklyGoal), unit: "次" }] : [])] }]; }
      case "BookCard": { const d = card.displayProps; const status = { want: "想读", reading: "在读", paused: "暂停", finished: "读完" }[d.status];
        return [text(`《${d.title}》${d.author ? ` ${d.author}` : ""} · ${status}`), d.totalPages ? { type: "progress", items: [{ label: "阅读进度", value: Math.round(((d.currentPage ?? 0) / d.totalPages) * 100), note: cut(`${d.currentPage ?? 0}/${d.totalPages} 页`, 24) }] } : null,
          d.notes?.length ? list("笔记", d.notes.map((n) => ({ title: n }))) : null]; }
      case "MonthCalendarCard": return [list(card.displayProps.title ?? card.displayProps.month, card.displayProps.events.map((e) => ({ title: `${e.date.slice(5)}${e.time ? ` ${e.time}` : ""} ${e.title}`, date: e.time ? `${e.date} ${e.time}` : e.date })))];
      case "ComparisonCard": { const d = card.displayProps;
        return [table(d.title, ["指标", ...d.options.map((o) => o.name)], d.criteria.map((c) => [c.name, ...c.values.map((v) => v === null ? "—" : `${v}${c.unit ?? ""}`)])), text(d.recommendation)]; }
      case "LinkPreviewCard": { const d = card.displayProps; return [links(undefined, [{ title: d.title ?? d.siteName ?? d.url, url: d.url, note: d.siteName }]), text(d.description)]; }
      case "PhotoCoverCard": return [text([card.displayProps.title, card.displayProps.date, card.displayProps.caption].filter(Boolean).join(" · "))];
      case "NotificationCard": { const d = card.displayProps; const tone = d.level === "error" ? "red" as const : d.level === "warning" ? "orange" as const : d.level === "success" ? "green" as const : "blue" as const;
        return [list(undefined, [{ title: d.title, note: d.body, tone, tag: d.source }])]; }
      case "TravelOffersCard": return [table(undefined, ["名称", "说明", "价格"], card.displayProps.items.map((i) => [i.title, i.subtitle ?? "", i.price ? `${i.price.amount}${i.price.currency === "CNY" ? "元" : i.price.currency}` : ""])),
        card.displayProps.mode === "demo" ? text("演示数据，不代表真实价格或库存") : null];
      default: return [];
    }
  })().filter((b): b is CoreBlock => b !== null);
  const valid = blocks.filter((b) => CoreBlockSchema.safeParse(b).success).slice(0, BLOCKS_LIMIT);
  return valid.length ? valid : [{ type: "text", text: cut(cardTitle(card), 300) || "卡片" }];
}
