import { useCallback, useEffect, useRef, useState, type PointerEvent } from "react";
import { AnimatePresence, motion } from "motion/react";
import { SurfaceIcon } from "@/components/surface/SurfacePrimitives";
import { CanvasCardSurface } from "@/canvas/CanvasCardSurface";
import { CoreCardView } from "@/cards/CoreCardView";
import { toDisplayCard, type DisplayCard } from "@/display/core/board";
import { WebCardBody } from "../WebCardBody";
import { WebOverlay } from "../WebOverlay";
import type { CoreApi } from "../coreApi";
import { ReadStatus } from "../projects/ProjectDrawer";
import { useProjectAction, useProjectRequest } from "../projects/useProjectRequest";
import type { ComposerQuote } from "../chat/coreChat";

type Panel = {
  id: string; title: string; source: string; blocks: unknown; contentVersion?: number;
  refresh: string | null; refreshing: boolean; refresh_error: string | null;
  created_at: number; updated_at: number; last_checked_at: number | null; next_refresh_at: number | null;
  created_from_message_id: string | null;
};
type Home = { panels: Panel[]; order?: string[] };
type Selected = { id: string; mode: "menu" | "info" | "remove"; rect: DOMRect };
export type PanelBuild = { messageId?: string; panelId?: string };

const time = (at?: number | null) => at ? new Date(at).toLocaleString() : "—";
const relative = new Intl.RelativeTimeFormat("zh-CN", { numeric: "auto" });
function lastUpdate(at: number) {
  if (!at) return "尚未更新";
  const minutes = Math.floor(Math.max(0, Date.now() - at) / 60_000);
  return minutes < 1 ? "刚刚更新" : (minutes < 60 ? relative.format(-minutes, "minute")
    : minutes < 1440 ? relative.format(-Math.floor(minutes / 60), "hour")
    : relative.format(-Math.floor(minutes / 1440), "day")) + "更新";
}

export function HomePanels({ api, cards, version, build, onBuilt, open, reply, create, onUpdate }: {
  api: CoreApi; cards: DisplayCard[]; version: number; build?: PanelBuild; onBuilt(): void;
  open(id: string, trigger: HTMLElement, card: DisplayCard): void; reply(quote: ComposerQuote): void; create(): void;
  onUpdate(card: DisplayCard | string): void;
}) {
  const load = useCallback((signal: AbortSignal) => api.get<Home>("/api/panels", signal), [api]);
  const request = useProjectRequest(load);
  const { refresh, setData } = request;
  const action = useProjectAction();
  const [selection, setSelection] = useState<Selected>();
  const [moving, setMoving] = useState<string>();
  const drag = useRef<{ pointerId: number; id: string; x: number; y: number } | undefined>(undefined);
  const draggedGrip = useRef(false);
  const moveButton = useRef<HTMLButtonElement>(null);
  const skeleton = useRef<HTMLDivElement>(null);
  const panels = request.data?.panels ?? [];
  const byId = new Map(cards.map(card => [card.id, card]));
  const details = new Map(panels.map(panel => [`panel:${panel.id}`, panel]));
  for (const [id, panel] of details) {
    const card = toDisplayCard({ id, title: panel.title, blocks: panel.blocks, status: "active", pinned: true,
      kind: "pinned", contentVersion: panel.contentVersion, stale: panel.refresh_error, createdAt: panel.created_at, updatedAt: panel.updated_at });
    const live = byId.get(id);
    if (card && (!live || (card.checklistVersion !== undefined && live.checklistVersion !== undefined
      ? card.checklistVersion > live.checklistVersion : card.updatedAt > live.updatedAt))) byId.set(id, card);
  }
  const all = [...new Set([...(request.data?.order ?? []), ...details.keys(), ...byId.keys()])]
    .flatMap(id => byId.get(id) ?? []);
  const complete = build && panels.some(panel => panel.id === build.panelId || Boolean(build.messageId && panel.created_from_message_id === build.messageId));
  const builtRow = build && panels.find(panel => panel.id === build.panelId || Boolean(build.messageId && panel.created_from_message_id === build.messageId));
  const showSkeleton = Boolean(build && !builtRow);
  const selected = selection && byId.get(selection.id);
  const panel = selected && details.get(selected.id);

  useEffect(() => { if (version) void refresh(); }, [refresh, version]);
  useEffect(() => { if (showSkeleton) skeleton.current?.scrollIntoView({ block: "nearest" }); }, [showSkeleton]);
  useEffect(() => { if (moving) moveButton.current?.scrollIntoView({ block: "nearest" }); }, [moving, request.data?.order]);
  useEffect(() => {
    if (!complete && build?.panelId) void refresh();
  }, [complete, build?.panelId, refresh]);
  useEffect(() => { if (complete && build?.panelId) onBuilt(); }, [complete, build?.panelId, onBuilt]);
  useEffect(() => {
    if (moving) moveButton.current?.focus({ preventScroll: true });
  }, [moving]);
  useEffect(() => {
    if (!moving) return;
    const cancel = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setMoving(undefined);
        restoreMenuFocus(moving);
      }
    };
    window.addEventListener("keydown", cancel);
    return () => window.removeEventListener("keydown", cancel);
  }, [moving]);

  function restoreMenuFocus(id: string) {
    requestAnimationFrame(() => {
      document.querySelector<HTMLButtonElement>(`[data-home-card="${CSS.escape(id)}"] button[aria-label^="面板操作"]`)?.focus({ preventScroll: true });
    });
  }
  function choose(id: string, element: HTMLElement) {
    setMoving(undefined);
    element.focus({ preventScroll: true });
    setSelection({ id, rect: element.closest(".web-panel-row")!.getBoundingClientRect(), mode: "menu" });
  }
  function move(id: string, relativeTo: string, after: boolean) {
    if (id === relativeTo) return;
    void action.run(async signal => {
      const { order } = await api.json<{ order: string[] }>("/api/panels/order", "PATCH", { id, relativeTo, after }, signal);
      if (!signal.aborted) {
        setData(data => data && { ...data, order });
        moveButton.current?.scrollIntoView({ block: "nearest" });
        moveButton.current?.focus({ preventScroll: true });
      }
    });
  }
  function startDrag(event: PointerEvent<HTMLElement>, id: string) {
    if (event.button !== 0 || drag.current || all.length < 2) return;
    const target = event.target as Element;
    const grip = target.closest<HTMLButtonElement>(".web-panel-grip");
    if (!grip && (event.pointerType !== "mouse" || target.closest('a,button,input,textarea,select,[contenteditable=true]'))) return;
    drag.current = { id, pointerId: event.pointerId, x: event.clientX, y: event.clientY };
    draggedGrip.current = false;
    (grip ?? event.currentTarget).setPointerCapture(event.pointerId);
    if (!grip) event.preventDefault();
  }
  function finishDrag(event: PointerEvent<HTMLElement>) {
    const start = drag.current;
    if (!start || start.pointerId !== event.pointerId) return;
    drag.current = undefined;
    if (Math.hypot(event.clientX - start.x, event.clientY - start.y) < 6) return;
    draggedGrip.current = true;
    const target = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>("[data-home-card]");
    if (!target || target.parentElement !== event.currentTarget.parentElement) return;
    const index = all.findIndex(card => card.id === target.dataset.homeCard);
    if (index >= 0) move(start.id, all[index].id, index > all.findIndex(card => card.id === start.id));
  }
  function cancelDrag(event: PointerEvent<HTMLElement>) {
    if (drag.current?.pointerId === event.pointerId) drag.current = undefined;
  }
  function quote(card: DisplayCard) {
    setSelection(undefined);
    reply(card.panel ? { title: card.record.displayProps.title, kind: "panel", input: { panel: card.id.slice(6) } }
      : { title: card.record.displayProps.title, kind: "card", input: { replyTo: { cardId: card.id } } });
  }
  function reload(card: DisplayCard) {
    setSelection(undefined);
    void action.run(async signal => {
      if (card.panel) await api.json(`/api/panels/${encodeURIComponent(card.id.slice(6))}/refresh`, "POST", {}, signal);
      else {
        const { cards } = await api.get<{ cards: Record<string, unknown>[] }>(`/api/cards?ids=${encodeURIComponent(card.id)}`, signal);
        const next = cards.find(row => row.id === card.id);
        const value = next && toDisplayCard(next);
        if (value && !signal.aborted) onUpdate(value);
      }
      if (!signal.aborted) void refresh();
    });
  }
  function remove(card: DisplayCard) {
    void action.run(async signal => {
      if (card.panel) await api.json(`/api/panels/${encodeURIComponent(card.id.slice(6))}/remove`, "POST", { confirm: true }, signal);
      else {
        const result = await api.request(`/api/cards/${encodeURIComponent(card.id)}`, signal, { method: "DELETE" });
        if (!(await result.json()).removed) throw new Error("卡片已变化");
      }
      if (!signal.aborted) {
        if (card.panel) setData(data => data && { ...data, panels: data.panels.filter(row => `panel:${row.id}` !== card.id) });
        onUpdate(card.id);
        setSelection(undefined);
        void refresh();
      }
    });
  }

  return <section className="web-panels" aria-label="首页面板" data-moving={!!moving || undefined}>
    {request.error && <ReadStatus {...request} />}
    <div className="web-card-grid" data-screen-layer="persistent">
      <AnimatePresence initial={false}>
        {showSkeleton && <motion.div key="building" ref={skeleton} className="web-panel-skeleton" role="status"
          initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} layout="position">
          <span className="web-sr-only">你的新面板正在构建中。</span><i /><i /><i />
        </motion.div>}
        {all.map((card, index) => {
          const title = card.record.displayProps.title, active = moving === card.id;
          return <motion.article className="web-panel-row" key={card.id} layout="position" data-home-card={card.id}
            data-moving={active || undefined} onContextMenu={event => {
              if (moving) return;
              event.preventDefault();
              choose(card.id, event.currentTarget.querySelector("button[aria-label^='面板操作']")!);
            }} onPointerDown={event => startDrag(event, card.id)} onPointerUp={finishDrag}
            onPointerCancel={cancelDrag} onLostPointerCapture={cancelDrag}>
            <CanvasCardSurface record={card.record} className="screen-tile web-panel-tile">
              <WebCardBody card={card} listPageSize={4} api={api} onUpdate={onUpdate} />
              {details.get(card.id)?.refreshing && <small className="web-panel-refreshing" role="status">正在刷新</small>}
              <div className="web-panel-buttons">
                <button type="button" className="surface-icon-button" aria-label={`展开 ${title}`} onClick={event => open(card.id, event.currentTarget, card)}><SurfaceIcon name="expand" size={15} /></button>
                {active ? <button type="button" ref={moveButton} className="surface-icon-button web-panel-grip" aria-label={`移动 ${title}，使用方向键或拖动`}
                  onKeyDown={event => {
                    const step = ["ArrowUp", "ArrowLeft"].includes(event.key) ? -1 : ["ArrowDown", "ArrowRight"].includes(event.key) ? 1 : 0;
                    if (!step) return;
                    event.preventDefault();
                    const next = all[index + step];
                    if (next) move(card.id, next.id, step > 0);
                  }} onClick={event => {
                    if (event.detail && draggedGrip.current) return;
                    setMoving(undefined); restoreMenuFocus(card.id);
                  }}><SurfaceIcon name="list" size={17} /></button>
                  : <button type="button" className="surface-icon-button" aria-label={`面板操作 ${title}`} onClick={event => choose(card.id, event.currentTarget)}><SurfaceIcon name="more" /></button>}
              </div>
            </CanvasCardSurface>
          </motion.article>;
        })}
      </AnimatePresence>
    </div>
    {action.error && !selection && <p role="alert">{action.error}</p>}
    <button className="web-create-panel" type="button" onClick={() => { setMoving(undefined); create(); }}><SurfaceIcon name="add" size={17} />创建一个新面板</button>
    {selection && selected && <WebOverlay title={selected.record.displayProps.title} className={selection.mode === "menu" ? "web-lift-overlay" : "web-lift-overlay web-centered-overlay"}
      close={() => { if (!action.busy) setSelection(undefined); }}>
      {selection.mode === "menu" ? <div className="web-lift-content" style={{
        left: selection.rect.left, top: Math.max(12, Math.min(selection.rect.top, innerHeight - 410)), width: selection.rect.width,
      }}>
        <CanvasCardSurface record={selected.record} className="web-panel-lift-card"><CoreCardView card={selected.record} listPageSize={4} /></CanvasCardSurface>
        <div className="web-pop-menu">
          <small>{lastUpdate(panel?.updated_at ?? selected.updatedAt)}</small>
          <button type="button" autoFocus onClick={() => quote(selected)}><SurfaceIcon name="reply" />回复</button>
          <button type="button" disabled={action.busy || panel?.refreshing} onClick={() => reload(selected)}><SurfaceIcon name="refresh" />刷新</button>
          <button type="button" onClick={() => setSelection({ ...selection, mode: "info" })}><SurfaceIcon name="info" />更多信息</button>
          <button type="button" disabled={all.length < 2} onClick={() => { setSelection(undefined); setMoving(selected.id); }}><SurfaceIcon name="list" />移动</button>
          <button type="button" className="web-danger" onClick={() => setSelection({ ...selection, mode: "remove" })}><SurfaceIcon name="trash" />删除</button>
        </div>
      </div> : <div className="web-panel-dialog">
        {selection.mode === "info" ? <>
          <h2>{selected.record.displayProps.title}</h2>
          <dl>
            <dt>更新方式</dt><dd>{panel?.refresh ?? "手动刷新"}</dd>
            <dt>来源</dt><dd>{panel?.source || "Vivic Space"}</dd>
            <dt>上次更新</dt><dd>{time(panel?.updated_at ?? selected.updatedAt)}</dd>
            <dt>下次检查</dt><dd>{time(panel?.next_refresh_at)}</dd>
          </dl>
          <footer><button type="button" className="web-pill" autoFocus onClick={() => setSelection(undefined)}>完成</button></footer>
        </> : <>
          <h2>移除 {selected.record.displayProps.title}？</h2>
          <p>{selected.panel ? "这会删除面板、刷新历史和计划更新。" : "此卡片将移到回收站。"}</p>
          {action.error && <p role="alert">{action.error}</p>}
          <footer>
            <button type="button" className="web-pill" autoFocus disabled={action.busy} onClick={() => setSelection(undefined)}>取消</button>
            <button type="button" className="web-pill web-danger" disabled={action.busy} onClick={() => remove(selected)}>移除</button>
          </footer>
        </>}
      </div>}
    </WebOverlay>}
  </section>;
}
