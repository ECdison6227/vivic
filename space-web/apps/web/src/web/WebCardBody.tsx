import { useEffect, useReducer, useRef, useState } from "react";
import { isKnownCoreBlock, type CoreBlock, type CoreCard, type KnownCoreBlock, type MindNode } from "@vivic/contracts";
import { formatCalendarDay, formatRefreshedAt, formatRefreshStatus, formatUrlDomain } from "@/cards/CoreCardView";
import { CARD_INNER_HEIGHT } from "@/cards/metrics";
import "@/cards/coreCard.css";
import { SurfaceIcon } from "@/components/surface/SurfacePrimitives";
import { useScrollEdgeFade } from "@/components/surface/useScrollEdgeFade";
import { toDisplayCard, type DisplayCard } from "@/display/core/board";
import { CoreApiError, type CoreApi } from "./coreApi";
import { useProjectAction } from "./projects/useProjectRequest";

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

const Title = ({ text }: { text?: string }) => text ? <div className="vivic-core-block-title">{text}</div> : null;

function MindMap({ root }: { root: MindNode }) {
  return <div className="vivic-core-mind">
    <span className="vivic-core-mind-root">{root.label}</span>
    {root.children?.length ? <ul className="vivic-core-mind-branches">{root.children.map((branch, i) => <li key={i}>
      <span className="vivic-core-mind-branch">{branch.label}</span>
      {branch.children?.length ? <span className="vivic-core-mind-leaves">{branch.children.map((leaf, j) => <span key={j} className="vivic-core-mind-leaf">{leaf.label}</span>)}</span> : null}
    </li>)}</ul> : null}
  </div>;
}

type ListCheck = (item: number | string, done: boolean) => void;

function ListBlock({ block, pageSize = Infinity, onCheck, busy }: {
  block: Extract<KnownCoreBlock, { type: "list" }>; pageSize?: number; onCheck?: ListCheck; busy?: boolean;
}) {
  const [page, setPage] = useState(0);
  if (!block.items.length) {
    return <div>
      <Title text={block.title} />
      {block.empty ? <p className="vivic-core-list-empty vivic-core-muted">{block.empty}</p> : null}
    </div>;
  }
  const pages = Math.max(1, Math.ceil(block.items.length / pageSize));
  const index = Math.min(page, pages - 1);
  const start = index ? index * pageSize : 0;
  const items = block.items.slice(start, start + pageSize);
  const checklist = Boolean(onCheck && !block.ordered && block.items.some(item => item.done !== undefined));
  return <div>
    <Title text={block.title} />
    <ul className="vivic-core-list" data-ordered={block.ordered || undefined}>{items.map((item, i) => {
      const showMarker = checklist || block.ordered || typeof item.done === "boolean";
      const dayLabel = item.day ? formatCalendarDay(item.day) : null;
      const domain = item.url ? formatUrlDomain(item.url) : null;
      const badge = item.tag
        ? <span className="vivic-core-pill" data-tone={item.tone}>{item.tag}</span>
        : item.date
          ? <span className="vivic-core-pill" data-tone={remaining(item.date).tone}>{remaining(item.date).text}</span>
          : null;
      const hasRight = Boolean(item.value || dayLabel || badge);
      return <li key={item.id ?? start + i} data-done={item.done || undefined} data-plain={!showMarker || undefined}>
        {checklist ? <button type="button" role="checkbox" aria-checked={Boolean(item.done)} aria-label={item.title}
          className="vivic-core-check" data-tone={item.tone} disabled={busy} onClick={() => onCheck!(item.id ?? start + i, !item.done)}>
          {item.done ? "✓" : ""}
        </button> : showMarker ? <span className="vivic-core-check" data-tone={item.tone} aria-hidden="true">
          {block.ordered ? start + i + 1 : item.done ? "✓" : ""}
        </span> : null}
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
    {pages > 1 && <div className="web-panel-pagination">
      <small>{start + 1}–{start + items.length} / {block.items.length}</small>
      <button type="button" aria-label="上一页" disabled={index === 0} onClick={() => setPage(index - 1)}><SurfaceIcon name="back" size={14} /></button>
      <button type="button" aria-label="下一页" disabled={index + 1 === pages} onClick={() => setPage(index + 1)}><SurfaceIcon name="next" size={14} /></button>
    </div>}
  </div>;
}

function Block({ block, listPageSize, onCheck, busy }: {
  block: CoreBlock; listPageSize?: number; onCheck?: ListCheck; busy?: boolean;
}) {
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
    case "list": return <ListBlock block={block} pageSize={listPageSize} onCheck={onCheck} busy={busy} />;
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
}

export function WebCardView({ card, listPageSize, onCheck, busy }: {
  card: CoreCard; listPageSize?: number; onCheck?: (block: number, item: string | number, done: boolean) => void; busy?: boolean;
}) {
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
  const legacyFailure = Boolean(refreshNotice) && refreshCheckedAt === undefined;
  const refreshedLabel = legacyFailure ? null : formatRefreshedAt(refreshedAt);
  const checkLabel = refreshNotice && (formatRefreshedAt(refreshCheckedAt ?? refreshedAt, "检查失败") ?? "检查失败");
  const reason = card.displayProps.refreshError || (refreshNotice !== "检查失败" ? refreshNotice : null);
  return (
    <div ref={cardRef} className="vivic-core-card" style={{ maxHeight: Math.max(56, card.layout.height - CARD_INNER_HEIGHT) }}
      data-vivic-core-card={card.sourceData.coreId} data-readonly-checklist={card.displayProps.readonlyChecklist || undefined} data-scroll-fade={scrollFade}>
      <div className="vivic-core-head">
        <div className="vivic-core-head-main">
          <span className="vivic-core-title">{card.displayProps.title}</span>
          {sources?.length ? <span className="vivic-core-sources vivic-core-muted">{sources.map((source, i) => <span key={i}
            className="vivic-core-source" data-brand={source.brand}>{source.label || source.brand}</span>)}</span> : null}
        </div>
        {card.displayProps.stale ? <span className="vivic-core-pill" data-tone="orange" title={card.displayProps.stale}>旧数据</span> : null}
      </div>
      {card.displayProps.blocks.map((block, i) => <Block key={i} block={block} listPageSize={listPageSize} busy={busy}
        onCheck={onCheck && ((item, done) => onCheck(i, item, done))} />)}
      {refreshNotice || refreshedLabel ? <div className="vivic-core-footer vivic-core-muted">
        {checkLabel ? <span className="vivic-core-refresh-status">{checkLabel}{reason && ` · ${reason}`}</span> : null}
        {refreshedLabel ? <span className="vivic-core-refreshed-at">{refreshedLabel}</span> : null}
      </div> : null}
    </div>
  );
}

export function WebCardBody({ card, api, onUpdate, listPageSize }: {
  card: DisplayCard; api: CoreApi; onUpdate(card: DisplayCard): void; listPageSize?: number;
}) {
  const action = useProjectAction();
  function check(block: number, item: string | number, done: boolean) {
    void action.run(async signal => {
      const id = encodeURIComponent(card.id).replace(/%3A/g, ":");
      const body = { block, ...(typeof item === "string" ? { itemId: item } : { item }), done, expectedVersion: card.checklistVersion };
      let raw: Record<string, unknown> | undefined;
      let conflict = false;
      try {
        raw = (await api.json<{ card: Record<string, unknown> }>(`/api/cards/${id}/check`, "POST", body, signal)).card;
      } catch (error) {
        if (!(error instanceof CoreApiError) || error.status !== 409) throw error;
        conflict = true;
        try {
          [raw] = (await api.get<{ cards: Record<string, unknown>[] }>(`/api/cards?ids=${encodeURIComponent(card.id)}`, signal)).cards;
        } catch {
          throw new Error("清单已变化，刷新失败。请刷新后再勾选。");
        }
      }
      if (signal.aborted) return;
      const next = raw && toDisplayCard(raw);
      if (!next) throw new Error(conflict ? "这份清单已无法读取，请刷新。" : "无法读取更新后的卡片");
      onUpdate(next);
      if (conflict) throw new Error("已刷新清单，请确认条目后重新勾选。");
    });
  }
  return <>
    <WebCardView card={card.record} listPageSize={listPageSize} busy={action.busy} onCheck={card.readonlyChecklist ? undefined : check} />
    {action.error && <p role="alert">{action.error}</p>}
  </>;
}
