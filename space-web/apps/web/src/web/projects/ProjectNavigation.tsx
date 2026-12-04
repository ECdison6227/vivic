import { useCallback, useEffect, useRef, useState } from "react";
import { SurfaceIcon } from "@/components/surface/SurfacePrimitives";
import type { DisplayCard } from "@/display/core/board";
import { ReadStatus } from "./ProjectDrawer";
import { ProjectApi, type Project, type SearchHit } from "./projectApi";
import { useProjectRequest } from "./useProjectRequest";

export function ProjectName({ project }: { project: Project }) {
  return <><span aria-hidden="true" className="web-project-icon" style={{ color: project.color || undefined }}>
    {project.emoji || <SurfaceIcon name="folder" />}</span>{project.name}</>;
}

export function ProjectMenu({ selected, projects, loading, error, refresh, select, open }: {
  selected?: Project; projects: Project[]; loading: boolean; error: string; refresh(): void;
  select(project?: Project): void; open(panel: "create" | "recovery" | "search" | "cards"): void;
}) {
  const [expanded, setExpanded] = useState(false);
  const menu = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!expanded) return;
    function outside(e: PointerEvent) { if (!menu.current?.contains(e.target as Node)) setExpanded(false); }
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [expanded]);
  function choose(action: () => void) { setExpanded(false); trigger.current?.focus(); action(); }
  return <div className="web-project-menu" ref={menu} onKeyDown={event => {
    if (event.key === "Escape") { setExpanded(false); trigger.current?.focus(); }
  }} onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setExpanded(false); }}>
    <h2><button className="web-project-trigger" ref={trigger} aria-expanded={expanded} aria-controls="web-project-choices"
      onClick={() => { if (!expanded) refresh(); setExpanded(!expanded); }}>
      {selected ? <ProjectName project={selected} /> : "对话"}<SurfaceIcon name="down" size={13} /></button></h2>
    {expanded && <nav id="web-project-choices" aria-label="切换对话" className="web-project-popover">
      <button aria-current={!selected ? "page" : undefined} onClick={() => choose(() => select())}><SurfaceIcon name="chat" />对话</button>
      <ReadStatus loading={loading} error={error} refresh={refresh} />
      {projects.map(p => <button key={p.id} aria-current={p.id === selected?.id ? "page" : undefined} onClick={() => choose(() => select(p))}>
        <span className="web-project-choice"><span><ProjectName project={p} /></span>{p.lastMessage && <small>{p.lastMessage}</small>}</span>
        {p.lastMessageAt && <time dateTime={new Date(p.lastMessageAt).toISOString()}>{new Date(p.lastMessageAt).toLocaleDateString(undefined, { month: "numeric", day: "numeric" })}</time>}</button>)}
      <hr /><button onClick={() => choose(() => open("search"))}><SurfaceIcon name="search" />搜索对话</button>
      {projects.length > 0 && <button onClick={() => choose(() => open("cards"))}><SurfaceIcon name="card" />全部卡片</button>}
      <button onClick={() => choose(() => open("recovery"))}><SurfaceIcon name="history" />归档与回收站</button>
      <button onClick={() => choose(() => open("create"))}><SurfaceIcon name="add" />新建项目</button>
    </nav>}
  </div>;
}

export function ChatSearch({ api, project, projects }: { api: ProjectApi; project?: Project; projects: Project[] }) {
  const [input, setInput] = useState("");
  const [query, setQuery] = useState("");
  const [scope, setScope] = useState(project ? "project" : "all");
  const [hit, setHit] = useState<SearchHit>();
  const results = useProjectRequest(useCallback((signal: AbortSignal) =>
    query ? api.search(query, scope === "project" && project ? "project:" + project.id : undefined, signal) : Promise.resolve([]), [query, scope, project, api]));
  const context = useProjectRequest(useCallback((signal: AbortSignal) => hit ? api.context(hit.id, signal) : Promise.resolve([]), [api, hit]));
  return <>
    <form onSubmit={e => { e.preventDefault(); setHit(undefined); setQuery(input.trim()); if (query === input.trim()) void results.refresh(); }}>
      <label>关键词<input type="search" value={input} onChange={e => setInput(e.target.value)} required /></label>
      <label>搜索范围<select value={scope} onChange={e => { setScope(e.target.value); setHit(undefined); }}>
        <option value="all">全部</option>{project && <option value="project">当前项目</option>}</select></label>
      <button className="web-pill" disabled={!input.trim()}>搜索</button>
    </form>
    {hit ? <section><div className="web-project-heading"><h3>消息上下文</h3><button onClick={() => setHit(undefined)}>返回结果</button></div>
      <ReadStatus {...context} />{context.data?.map(m => <p key={m.id} className="web-search-message" data-selected={m.id === hit.id}>
        <small>{m.role === "user" ? "你" : "Vivic"}</small>{m.content}</p>)}</section>
      : query && <section><ReadStatus {...results} />{results.data?.length === 0 && <p>没有找到匹配的消息</p>}
        {results.data?.map(m => <button className="web-search-hit" key={m.id} onClick={() => setHit(m)}>
          <small>{m.thread_id === "main" ? "对话" : projects.find(p => "project:" + p.id === m.thread_id)?.name ?? "项目对话"} · {new Date(m.created_at).toLocaleString()}</small>
          {m.content}</button>)}</section>}
  </>;
}

export function AllCards({ cards, open }: { cards: Iterable<DisplayCard>; open(id: string): void }) {
  const rows = [...cards].filter(card => !card.projectId);
  return rows.length ? <section><h3>对话</h3>
    {rows.map(row => <button key={row.id} className="web-search-hit" onClick={() => open(row.id)}>
      <small>{row.panel || row.pinned ? "常驻卡片" : "回复卡片"}</small>{row.record.displayProps.title}</button>)}
  </section> : <p>还没有卡片</p>;
}
