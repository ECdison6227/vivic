import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useState, type CSSProperties } from "react";
import { AnimatePresence } from "motion/react";
import { canvasStore, useDisplayPreferences } from "@/state/canvasStore";
import { ScreenCanvas } from "@/canvas/ScreenCanvas";
import { useSystemReducedMotion } from "@/motion/useMotionVisibility";
import { ScreenTime, useMinuteClock } from "@/stage/AwakeningClock";
import { DisplayApp } from "../DisplayApp";
import type { BoardAction } from "../core/board";
import { STAGE_TTL_MS } from "../core/connection";
import { startDisplaySession } from "../core/displaySession";
import { installDisplayDiagnostics } from "../core/diagnostics";
import { CANVAS_WIDTH, CANVAS_HEIGHT, RAIL_WIDTH, READING_HEIGHT, STAGE_OFFSET, nearest, pageEntries, projectAmbient, projectPage, projectRail, type Direction, type ScreenNode } from "./layout";
import { initialScreen, reduceScreen, screenView, STAGE_PAGE_SIZE, type Layer } from "./layers";
import { useScreenLayout } from "./useScreenLayout";
import { StageTransition } from "./StageTransition";
import { useViewReceipt } from "./useViewReceipt";
import { VivicCloud } from "@/components/vivic/VivicCloud";
import "./screen.css";

const directions: Record<string, Direction> = { ArrowUp: "up", ArrowDown: "down", ArrowLeft: "left", ArrowRight: "right" };

function adjacentLane(source: ScreenNode | undefined, candidates: ScreenNode[]) {
  if (!source || !candidates.length) return candidates[0]?.record.sourceData.coreId;
  const y = source.y + source.height / 2;
  let best = candidates[0];
  for (const node of candidates) {
    if (Math.abs(node.y + node.height / 2 - y) < Math.abs(best.y + best.height / 2 - y)) best = node;
  }
  return best.record.sourceData.coreId;
}

function greeting(hour: number) {
  return hour < 5 ? "夜深了" : hour < 11 ? "早上好" : hour < 13 ? "中午好" : hour < 18 ? "下午好" : "晚上好";
}

function StandbyClock() {
  const now = useMinuteClock();
  return <>
    <ScreenTime now={now} large />
    <p className="screen-greeting"><VivicCloud size={84} />{greeting(now.getHours())}</p>
  </>;
}

function ScreenHeader() {
  const now = useMinuteClock();
  return <header className="screen-header"><span>Vivic Space</span><ScreenTime now={now} /></header>;
}

export function ScreenBoard({ base = "", token, glasses, onUnauthorized }: { base?: string; token: string; glasses: boolean; onUnauthorized: () => void }) {
  const [model, dispatch] = useReducer(reduceScreen, initialScreen);
  const [connected, setConnected] = useState(false);
  const { ratio, simple } = useScreenLayout();
  const reduced = useSystemReducedMotion();
  const preferences = useDisplayPreferences();
  const still = simple || reduced || preferences.reducedMotion;
  const navigate = useCallback((action: BoardAction) => dispatch({ type: "navigate", action }), []);
  useEffect(() => {
    const diagnostics = installDisplayDiagnostics(token, fetch, base);
    const stop = startDisplaySession({ base, token, onUnauthorized, onAction: navigate, onConnected: setConnected,
      onDiagnostic: diagnostics.report,
      onCard: card => dispatch({ type: "card", card }), onRemoved: id => dispatch({ type: "removed", id }),
      onPersistent: ids => dispatch({ type: "persistent", ids }),
      onStage: stage => dispatch({ type: "stage", stage, now: Date.now() }),
      onSay: ({ text, at }) => {
        const durationMs = Math.min(8000, at + 8000 - Date.now());
        if (durationMs <= 0) return;
        dispatch({ type: "say", at });
        canvasStore.loadState({ ...canvasStore.getState(), subtitle: { id: "say-" + at, text, shownAt: Date.now(), durationMs } });
      },
    });
    return () => { stop(); diagnostics.stop(); canvasStore.reset(); };
  }, [base, token, navigate, onUnauthorized]);

  const at = model.stage?.at;
  useEffect(() => {
    if (at === undefined) return;
    const timer = setTimeout(() => dispatch({ type: "expire", at }), Math.max(0, at + STAGE_TTL_MS - Date.now()));
    return () => clearTimeout(timer);
  }, [at]);

  const view = useMemo(() => screenView(model, glasses), [model, glasses]);
  const ambient = !view.reading && !view.stage.length;
  const hasRail = Boolean(view.rail.length && !view.reading && !glasses);
  const stageLeft = hasRail ? STAGE_OFFSET : 0;
  const railNodes = useMemo(() => ambient ? projectAmbient(hasRail ? view.rail : [], view.selection?.layer === "persistent" ? view.selection.id : undefined) : projectRail(hasRail ? view.rail : []), [ambient, hasRail, view]);
  const stageNodes = useMemo(() => projectPage(view.reading ? [view.reading] : view.stage, Boolean(view.reading), CANVAS_WIDTH - stageLeft), [view, stageLeft]);
  const nodes = useMemo(() => [...railNodes, ...stageNodes], [railNodes, stageNodes]);
  useLayoutEffect(() => {
    const state = canvasStore.getState();
    const uniqueNodes = new Map(nodes.map(node => [node.record.id, node]));
    canvasStore.loadState({ ...state, cards: pageEntries([...uniqueNodes.values()]), stage: ambient ? "STANDBY" : "WORKSPACE" });
  }, [nodes, ambient]);
  useViewReceipt(base, token, connected, JSON.stringify({ mode: view.reading ? "card" : nodes.length ? "board" : "ambient",
    focus: view.reading?.id ?? null, cardIds: [...new Set(nodes.map(n => n.record.sourceData.coreId))] }));

  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
      const back = ["Back", "Backspace", "BrowserBack", "GoBack", "Escape"].includes(event.key) || event.keyCode === 461;
      const direction = directions[event.key];
      if (!direction && !back && event.key !== "Enter") return;
      if (back && !model.reading) return;
      if (event.key === "Enter" && event.target instanceof Element && event.target.closest("button, a")) return;
      event.preventDefault();
      if (back) return navigate({ type: "board" });
      if (view.reading) {
        if (direction === "left" || direction === "right") navigate({ type: direction === "left" ? "prev" : "next" });
        else if (direction) {
          const body = document.querySelector<HTMLElement>("[data-screen-expanded] .vivic-core-card");
          if (body) body.scrollTop += (direction === "up" ? -1 : 1) * body.clientHeight * .8;
        }
        return;
      }
      const current = view.current;
      if (!current) return;
      if (!direction) return dispatch({ type: "open", selection: current });
      const select = (layer: Layer, id?: string) => {
        if (id) dispatch({ type: "select", selection: { layer, id } });
      };
      if (current.layer === "persistent") {
        const index = view.persistent.findIndex(c => c.id === current.id);
        if (direction === "right" && stageNodes.length) {
          return select("stage", adjacentLane(railNodes.find(n => n.record.sourceData.coreId === current.id), stageNodes));
        }
        const delta = direction === "down" ? 1 : direction === "up" ? -1 : 0;
        return select("persistent", view.persistent[Math.max(0, Math.min(view.persistent.length - 1, index + delta))]?.id);
      }
      const id = nearest(stageNodes, current.id, direction);
      if (id) return select("stage", id);
      if (direction === "left" && railNodes.length) {
        return select("persistent", adjacentLane(stageNodes.find(n => n.record.sourceData.coreId === current.id), railNodes));
      }
      if (direction === "right" && view.pageCount > 1) {
        const index = (view.page + 1) % view.pageCount;
        return select("stage", model.stage?.cards[index * STAGE_PAGE_SIZE]);
      }
      select("stage", current.id);
    };
    window.addEventListener("keydown", keydown);
    return () => window.removeEventListener("keydown", keydown);
  }, [model, view, railNodes, stageNodes, navigate]);

  const open = (layer: Layer) => (id: string) => dispatch({ type: "open", selection: { id, layer } });
  const stageCanvas = view.stage.length > 0 && <ScreenCanvas layer="stage" nodes={stageNodes}
    focusedId={view.selection?.layer === "stage" ? view.selection.id : undefined} defaultTab={!hasRail && !view.selection}
    open={open("stage")} simple={simple} left={stageLeft} width={CANVAS_WIDTH - stageLeft} />;
  return <main className="core-display-board screen-scene" data-ambient={ambient || undefined} data-rail={hasRail || undefined}
    data-glasses={glasses || undefined} data-zoom={model.zoom} style={{ "--screen-scale": ratio } as CSSProperties}>
    <DisplayApp screen coreBoard standbyClock={ambient && !glasses && <StandbyClock />} staticBackdrop={simple} showStandbyCanvas
      renderCanvas={() => <div className="screen-canvas" data-vivic-canvas="screen" data-static={simple || undefined}
        style={{ width: CANVAS_WIDTH, height: view.reading ? READING_HEIGHT : CANVAS_HEIGHT, top: view.reading ? "50%" : undefined,
          transform: `translate(-50%, -50%) scale(${ratio})` }}>
        {view.reading ? <ScreenCanvas layer="reading" nodes={stageNodes} focusedId={view.reading.id}
          open={open("stage")} simple={simple} left={0} width={CANVAS_WIDTH} /> : <>
          {hasRail && <ScreenCanvas layer="persistent" nodes={railNodes}
            focusedId={view.selection?.layer === "persistent" ? view.selection.id : undefined} defaultTab={!view.selection}
            open={open("persistent")} simple={simple} left={0} width={ambient ? CANVAS_WIDTH : RAIL_WIDTH} />}
          {still ? stageCanvas : <AnimatePresence initial={false}>{stageCanvas &&
            <StageTransition key={model.stage?.messageId}>{stageCanvas}</StageTransition>}</AnimatePresence>}
        </>}
      </div>}>
      {!glasses && !view.reading && !ambient && <ScreenHeader />}
      {!glasses && ambient && <p className="screen-hint"><VivicCloud size={30} still />对手机里的 Vivic 说「放到大屏上」</p>}
      {!view.reading && view.pageCount > 1 && <nav className="screen-pages" aria-label="回复卡片页码">
        {Array.from({ length: view.pageCount }, (_, page) => <button key={page} aria-label={`第 ${page + 1} 页`}
          aria-current={page === view.page ? "page" : undefined} onClick={() => navigate({ type: "page", page })} />)}
      </nav>}
      {!connected && <p className="screen-connection" role="status">正在连接…</p>}
    </DisplayApp>
  </main>;
}
