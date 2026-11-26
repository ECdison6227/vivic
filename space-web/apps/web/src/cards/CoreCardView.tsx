import { useEffect, useReducer, useRef } from "react";
import { isKnownCoreBlock, type CoreBlock, type CoreCard, type KnownCoreBlock, type MindNode } from "@vivic/contracts";
import { useScrollEdgeFade } from "@/components/surface/useScrollEdgeFade";
import { CARD_INNER_HEIGHT } from "./metrics";
import "./coreCard.css";

/**
 * Draws a Vivic Core card: the same L0 components the phone home screen uses
 * (sentence, stats, countdown, progress, stages, list, table, text, links, mindmap).
 */
const WEEKDAYS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"] as const;
// Values written by plugins/space lib/refresh.js: ok | needs_reconnect | limited | failed.
const REFRESH_STATUS_TEXT: Record<string, string> = { needs_reconnect: "需要重新连接", limited: "额度不足" };

const parseLocal = (date: string) => {
  const [d, t = "23:59"] = date.split(" ");
  const [y, m, day] = d.split("-").map(Number);
  const [h, min] = t.split(":").map(Number);
  return new Date(y, m - 1, day, h, min).getTime();
};
const remaining = (date: string | { at: number }, now = Date.now()) => {
  const ms = (typeof date === "string" ? parseLocal(date) : date.at) - now;
  if (ms <= 0) return { text: "已到", tone: "red" };
  const hours = ms / 3_600_000;
  if (hours < 1) return { text: `还剩 ${Math.max(1, Math.round(ms / 60_000))} 分钟`, tone: "red" };
  if (hours < 48) return { text: `还剩 ${Math.round(hours)} 小时`, tone: hours < 24 ? "orange" : "accent" };
  return { text: `还剩 ${Math.floor(hours / 24)} 天`, tone: hours < 24 * 7 ? "accent" : "neutral" };
};

export function formatCalendarDay(day: string): string | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const date = Number(match[3]);
  const local = new Date(year, month - 1, date);
  if (local.getFullYear() !== year || local.getMonth() !== month - 1 || local.getDate() !== date) return null;
  return `${local.getMonth() + 1}月${local.getDate()}日 ${WEEKDAYS[local.getDay()]}`;
}

export function formatUrlDomain(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.hostname.replace(/^www\./i, "") || null;
  } catch {
    return null;
  }
}

export function formatRefreshStatus(status?: string | null): string | null {
  if (!status || status === "ok") return null;
  return REFRESH_STATUS_TEXT[status] ?? "检查失败";
}

export function formatRefreshedAt(value?: number | string | null, label = "更新"): string | null {
  if (value === undefined || value === null) return null;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return null;
  return `${date.getHours()}:${String(date.getMinutes()).padStart(2, "0")} ${label}`;
}

const Title = ({ text }: { text?: string }) => text ? <div className="vivic-core-block-title">{text}</div> : null;

const Block = ({ block }: { block: CoreBlock }) => {
  if (!isKnownCoreBlock(block)) return null;
  switch (block.type) {
    case "sentence": return <div className="vivic-core-sentence">
      <p className="vivic-core-sentence-runs">{block.runs.map((run, i) => <span key={i}
        className={run.secondary ? "vivic-core-sentence-secondary" : undefined}
        data-secondary={run.secondary ? "true" : undefined}>{run.text}</span>)}</p>
      {block.aside ? <p className="vivic-core-sentence-aside vivic-core-muted">{block.aside}</p> : null}
    </div>;
    case "stats": return <div className="vivic-core-stats">{block.items.map((s, i) => <div key={i} className="vivic-core-stat" data-tone={s.tone}>
      <span className="vivic-core-stat-value">
        {s.value}
        {s.unit ? <small>{s.unit}</small> : null}
        {s.suffix ? <span className="vivic-core-stat-suffix">{s.suffix}</span> : null}
      </span>
      <span className="vivic-core-muted">{s.label}{s.note ? ` · ${s.note}` : ""}</span>
    </div>)}</div>;
    case "countdown": return <div><Title text={block.title} />{block.items.map((c, i) => { const r = remaining(c.date); return <div key={i} className="vivic-core-row">
      <span>{c.label}{c.note ? <span className="vivic-core-muted"> · {c.note}</span> : null}</span>
      <span className="vivic-core-pill" data-tone={r.tone}>{r.text}</span>
    </div>; })}</div>;
    case "progress": return <div><Title text={block.title} />{block.items.map((p, i) => <div key={i} className="vivic-core-progress">
      <div className="vivic-core-row"><span>{p.label}</span><span className="vivic-core-muted">{p.note ?? `${p.value}%`}</span></div>
      <div className="vivic-core-track"><div className="vivic-core-fill" data-tone={p.tone} style={{ width: `${p.value}%` }} /></div>
    </div>)}</div>;
    case "stages": return <div><Title text={block.title} /><ol className="vivic-core-stages">{block.items.map((s, i) => <li key={i} data-state={s.state}>
      <span className="vivic-core-dot" aria-hidden="true" /><span>{s.label}</span>{s.date || s.note ? <span className="vivic-core-muted">{s.date ?? s.note}</span> : null}
    </li>)}</ol></div>;
    case "list": return <ListBlock block={block} />;
    case "table": return <div><Title text={block.title} /><table className="vivic-core-table">
      <thead><tr>{block.columns.map((c, i) => <th key={i}>{c}</th>)}</tr></thead>
      <tbody>{block.rows.map((r, i) => <tr key={i} data-tone={r.tone}>{r.cells.map((cell, j) => <td key={j}>{cell}</td>)}</tr>)}</tbody>
    </table></div>;
    case "text": return <p className="vivic-core-text">{block.text}</p>;
    case "mindmap": return <div><Title text={block.title} /><MindMap root={block.root} /></div>;
    case "links": return <div><Title text={block.title} />{block.items.map((l, i) => <a key={i} className="vivic-core-link" href={l.url} target="_blank" rel="noreferrer noopener">
      <span>{l.title}</span>{l.note ? <span className="vivic-core-muted">{l.note}</span> : null}<span aria-hidden="true">↗</span>
    </a>)}</div>;
  }
};

/** Root on the left, branches fanning out to the right, leaves as quiet chips. */
function MindMap({ root }: { root: MindNode }) {
  return <div className="vivic-core-mind">
    <span className="vivic-core-mind-root">{root.label}</span>
    {root.children?.length ? <ul className="vivic-core-mind-branches">{root.children.map((branch, i) => <li key={i}>
      <span className="vivic-core-mind-branch">{branch.label}</span>
      {branch.children?.length ? <span className="vivic-core-mind-leaves">{branch.children.map((leaf, j) => <span key={j} className="vivic-core-mind-leaf">{leaf.label}</span>)}</span> : null}
    </li>)}</ul> : null}
  </div>;
}

function ListBlock({ block }: { block: Extract<KnownCoreBlock, { type: "list" }> }) {
  if (!block.items.length) {
    return <div>
      <Title text={block.title} />
      {block.empty ? <p className="vivic-core-list-empty vivic-core-muted">{block.empty}</p> : null}
    </div>;
  }
  return <div>
    <Title text={block.title} />
    <ul className="vivic-core-list" data-ordered={block.ordered || undefined}>{block.items.map((item, i) => {
      const showMarker = block.ordered || typeof item.done === "boolean";
      const dayLabel = item.day ? formatCalendarDay(item.day) : null;
      const domain = item.url ? formatUrlDomain(item.url) : null;
      const badge = item.tag
        ? <span className="vivic-core-pill" data-tone={item.tone}>{item.tag}</span>
        : item.date
          ? <span className="vivic-core-pill" data-tone={remaining(item.date).tone}>{remaining(item.date).text}</span>
          : null;
      const hasRight = Boolean(item.value || dayLabel || badge);
      return <li key={item.id ?? i} data-done={item.done || undefined} data-plain={!showMarker || undefined}>
        {showMarker ? <span className="vivic-core-check" data-tone={item.tone} aria-hidden="true">{block.ordered ? i + 1 : item.done ? "✓" : ""}</span> : null}
        <span className="vivic-core-list-body">
          <span>{item.title}</span>
          {item.note ? <span className="vivic-core-muted">{item.note}</span> : null}
          {item.lines?.map((line, j) => <span key={j} className="vivic-core-list-line vivic-core-muted">{line}</span>)}
          {domain ? <a className="vivic-core-list-domain vivic-core-muted" href={item.url} target="_blank" rel="noopener noreferrer">{domain}</a> : null}
        </span>
        {hasRight ? <span className="vivic-core-list-aside">
          {item.value ? <span className="vivic-core-list-value" data-tone={item.tone}>{item.value}</span> : null}
          {dayLabel ? <span className="vivic-core-list-day vivic-core-muted">{dayLabel}</span> : null}
          {badge}
        </span> : null}
      </li>;
    })}</ul>
  </div>;
}

export const CoreCardView = ({ card }: { card: CoreCard }) => {
  const cardRef = useRef<HTMLDivElement>(null);
  const scrollFade = useScrollEdgeFade(cardRef, card);
  const timed = card.displayProps.blocks.some(b => isKnownCoreBlock(b) && (b.type === "countdown" || (b.type === "list" && b.items.some(i => i.date))));
  const [, tick] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    if (!timed) return;
    const timer = setInterval(tick, 30_000);
    return () => clearInterval(timer);
  }, [timed]);
  const sources = card.displayProps.sources;
  const refreshNotice = formatRefreshStatus(card.displayProps.refreshStatus);
  const { refreshedAt, refreshCheckedAt } = card.displayProps;
  // Older failed cards used refreshedAt for the failed check, with no known content time.
  const legacyFailure = Boolean(refreshNotice) && refreshCheckedAt === undefined;
  const refreshedLabel = legacyFailure ? null : formatRefreshedAt(refreshedAt);
  const checkLabel = refreshNotice && (formatRefreshedAt(refreshCheckedAt ?? refreshedAt, "检查失败") ?? "检查失败");
  const reason = card.displayProps.refreshError || (refreshNotice !== "检查失败" ? refreshNotice : null);
  return (
    <div ref={cardRef} className="vivic-core-card" style={{ maxHeight: Math.max(56, card.layout.height - CARD_INNER_HEIGHT) }} data-vivic-core-card={card.sourceData.coreId} data-readonly-checklist={card.displayProps.readonlyChecklist || undefined} data-scroll-fade={scrollFade}>
      <div className="vivic-core-head">
        <div className="vivic-core-head-main">
          <span className="vivic-core-title">{card.displayProps.title}</span>
          {sources?.length ? <span className="vivic-core-sources vivic-core-muted">{sources.map((source, i) => <span key={i}
            className="vivic-core-source" data-brand={source.brand}>{source.label || source.brand}</span>)}</span> : null}
        </div>
        {card.displayProps.stale ? <span className="vivic-core-pill" data-tone="orange" title={card.displayProps.stale}>旧数据</span> : null}
      </div>
      {card.displayProps.blocks.map((block, i) => <Block key={i} block={block} />)}
      {refreshNotice || refreshedLabel ? <div className="vivic-core-footer vivic-core-muted">
        {checkLabel ? <span className="vivic-core-refresh-status">{checkLabel}{reason && ` · ${reason}`}</span> : null}
        {refreshedLabel ? <span className="vivic-core-refreshed-at">{refreshedLabel}</span> : null}
      </div> : null}
    </div>
  );
};
