import { useEffect, useReducer, useState } from "react";
import type { CoreBlock, CoreCard, MindNode } from "@vivic/contracts";
import { SurfaceIcon } from "@/components/surface/SurfacePrimitives";
import { CARD_INNER_HEIGHT } from "./metrics";
import "./coreCard.css";

/**
 * Draws a Vivic Core card: the same 8 L0 components the phone home screen uses
 * (stats, countdown, progress, stages, list, table, text, links, mindmap).
 */
const parseLocal = (date: string) => {
  const [d, t = "23:59"] = date.split(" ");
  const [y, m, day] = d.split("-").map(Number);
  const [h, min] = t.split(":").map(Number);
  return new Date(y, m - 1, day, h, min).getTime();
};
const remaining = (date: string, now = Date.now()) => {
  const ms = parseLocal(date) - now;
  if (ms <= 0) return { text: "已到", tone: "red" };
  const hours = ms / 3_600_000;
  if (hours < 1) return { text: `还剩 ${Math.max(1, Math.round(ms / 60_000))} 分钟`, tone: "red" };
  if (hours < 48) return { text: `还剩 ${Math.round(hours)} 小时`, tone: hours < 24 ? "orange" : "accent" };
  return { text: `还剩 ${Math.floor(hours / 24)} 天`, tone: hours < 24 * 7 ? "accent" : "neutral" };
};

const Title = ({ text }: { text?: string }) => text ? <div className="vivic-core-block-title">{text}</div> : null;

type ListCheck = (item: number | string, done: boolean) => void;
const Block = ({ block, listPageSize, onCheck, busy }: { block: CoreBlock; listPageSize?: number; onCheck?: ListCheck; busy?: boolean }) => {
  switch (block.type) {
    case "stats": return <div className="vivic-core-stats">{block.items.map((s, i) => <div key={i} className="vivic-core-stat" data-tone={s.tone}>
      <span className="vivic-core-stat-value">{s.value}<small>{s.unit}</small></span>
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

function ListBlock({ block, pageSize = Infinity, onCheck, busy }: {
  block: Extract<CoreBlock, { type: "list" }>; pageSize?: number; onCheck?: ListCheck; busy?: boolean;
}) {
  const [page, setPage] = useState(0);
  const pages = Math.max(1, Math.ceil(block.items.length / pageSize));
  const index = Math.min(page, pages - 1);
  const start = index ? index * pageSize : 0;
  const items = block.items.slice(start, start + pageSize);
  const checklist = onCheck && !block.ordered && block.items.some(item => item.done !== undefined);
  return <div><Title text={block.title} /><ul className="vivic-core-list" data-ordered={block.ordered || undefined}>{items.map((item, i) => <li key={item.id ?? i} data-done={item.done || undefined}>
      {checklist ? <button type="button" role="checkbox" aria-checked={!!item.done} aria-label={item.title}
        className="vivic-core-check" data-tone={item.tone} disabled={busy} onClick={() => onCheck(item.id ?? start + i, !item.done)}>
        {item.done ? "✓" : ""}
      </button> : <span className="vivic-core-check" data-tone={item.tone} aria-hidden="true">{block.ordered ? start + i + 1 : item.done ? "✓" : ""}</span>}
      <span className="vivic-core-list-body"><span>{item.title}</span>{item.note ? <span className="vivic-core-muted">{item.note}</span> : null}</span>
      {item.tag ? <span className="vivic-core-pill" data-tone={item.tone}>{item.tag}</span> : item.date ? <span className="vivic-core-pill" data-tone={remaining(item.date).tone}>{remaining(item.date).text}</span> : null}
    </li>)}</ul>
    {pages > 1 && <div className="web-panel-pagination">
      <small>{start + 1}–{start + items.length} / {block.items.length}</small>
      <button type="button" aria-label="上一页" disabled={index === 0} onClick={() => setPage(index - 1)}><SurfaceIcon name="prev" size={14} /></button>
      <button type="button" aria-label="下一页" disabled={index + 1 === pages} onClick={() => setPage(index + 1)}><SurfaceIcon name="next" size={14} /></button>
    </div>}
  </div>;
}

export const CoreCardView = ({ card, listPageSize, onCheck, busy }: {
  card: CoreCard; listPageSize?: number; onCheck?: (block: number, item: string | number, done: boolean) => void; busy?: boolean;
}) => {
  const timed = card.displayProps.blocks.some(b => b.type === "countdown" || (b.type === "list" && b.items.some(i => i.date)));
  const [, tick] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    if (!timed) return;
    const timer = setInterval(tick, 30_000);
    return () => clearInterval(timer);
  }, [timed]);
  return (
    <div className="vivic-core-card" style={{ maxHeight: Math.max(56, card.layout.height - CARD_INNER_HEIGHT) }} data-vivic-core-card={card.sourceData.coreId}>
      <div className="vivic-core-head">
        <span className="vivic-core-title">{card.displayProps.title}</span>
        {card.displayProps.stale ? <span className="vivic-core-pill" data-tone="orange" title={card.displayProps.stale}>旧数据</span> : null}
      </div>
      {card.displayProps.blocks.map((block, i) => <Block key={i} block={block} listPageSize={listPageSize} busy={busy}
        onCheck={onCheck && ((item, done) => onCheck(i, item, done))} />)}
    </div>
  );
};
