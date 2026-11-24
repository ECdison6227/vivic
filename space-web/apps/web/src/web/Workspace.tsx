import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { MotionConfig } from "motion/react";
import { ScreenCanvas } from "@/canvas/ScreenCanvas";
import { SurfaceIcon } from "@/components/surface/SurfacePrimitives";
import { VivicCloud } from "@/components/vivic/VivicCloud";
import { type DisplayCard } from "@/display/core/board";
import { startDisplaySession } from "@/display/core/displaySession";
import { projectPage, projectRail } from "@/display/screen/layout";
import { useViewReceipt } from "@/display/screen/useViewReceipt";
import { screenView } from "@/display/screen/layers";
import { useSystemReducedMotion } from "@/motion/useMotionVisibility";
import { BackgroundLayer } from "@/stage/BackgroundLayer";
import { HomeActions } from "./actions/HomeActions";
import { ActionApi } from "./actions/actionApi";
import { CardReader } from "./chat/CardReader";
import { ChatAnchor, type Anchor } from "./chat/ChatAnchor";
import type { ComposerQuote } from "./chat/coreChat";
import { HomePanels, type PanelBuild } from "./panels/HomePanels";
import { ChatPanel, type ChatCompose } from "./chat/ChatPanel";
import { type Persona } from "./settings/SettingsPages";
import { WebSettings } from "./settings/WebSettings";
import { useWebTheme } from "./settings/useWebTheme";
import { initialWorkspace, workspaceReducer } from "./workspaceState";
import "@/display/screen/screen.css";
import "@/control/surface-control.css";
import { ProjectApi } from "./projects/projectApi";
import { useProjectRequest } from "./projects/useProjectRequest";
import { AllCards, ChatSearch } from "./projects/ProjectNavigation";
import { Drawer } from "./projects/ProjectDrawer";
import "./workspace.css";
import "./projects/projects.css";

const narrowQuery = "(max-width: 720px)";

function HomeClock() {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(timer);
  }, []);
  return <time className="web-clock" dateTime={now.toISOString()}>
    {now.toLocaleDateString("zh-CN", { month: "long", day: "numeric", weekday: "short" })} · {now.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })}
  </time>;
}

type Session = { base: string; token: string; onUnauthorized: () => void };

export function Workspace({ base, token, onUnauthorized }: Session) {
  const [state, dispatch] = useReducer(workspaceReducer, initialWorkspace);
  const [connected, setConnected] = useState(false);
  const [desktopHomeOpen, setDesktopHomeOpen] = useState(true);
  const [mobileHomeOpen, setMobileHomeOpen] = useState(true);
  const [narrow, setNarrow] = useState(() => matchMedia(narrowQuery).matches);
  const homeOpen = narrow ? mobileHomeOpen : desktopHomeOpen;
  const [reading, setReading] = useState<{ id: string; messageId?: string; fallback?: DisplayCard }>();
  const readingId = useRef<string | undefined>(undefined);
  const homeButton = useRef<HTMLButtonElement>(null);
  const dialogue = useRef<HTMLElement>(null);
  const readerTrigger = useRef<HTMLElement | null>(null);
  const [compose, setCompose] = useState<ChatCompose>();
  const [build, setBuild] = useState<PanelBuild>();
  const [panelVersion, bumpPanels] = useState(0);
  const [anchor, setAnchor] = useState<Anchor>();
  const api = useMemo(() => new ProjectApi(base, token, onUnauthorized), [base, token, onUnauthorized]);
  const actionApi = useMemo(() => new ActionApi(base, token, onUnauthorized), [base, token, onUnauthorized]);
  const persona = useProjectRequest(useCallback((signal: AbortSignal) => api.get<{ persona: Persona }>("/api/persona", signal), [api]));
  const [panel, setPanel] = useState<"search">();
  const [schedulesVersion, bumpSchedules] = useState(0);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const settingsButton = useRef<HTMLButtonElement>(null);
  const threadId = "main";
  const { appearance: theme, choice, setTheme } = useWebTheme();
  const reduced = useSystemReducedMotion();
  useEffect(() => {
    const query = matchMedia(narrowQuery);
    const update = () => setNarrow(query.matches);
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);
  const closeReader = useCallback((restore = true) => {
    readingId.current = undefined;
    setReading(undefined);
    const trigger = readerTrigger.current;
    readerTrigger.current = null;
    if (restore) requestAnimationFrame(() => {
      if (readingId.current) return;
      const composer = dialogue.current?.querySelector<HTMLTextAreaElement>("textarea:not(:disabled)");
      const target = trigger?.isConnected && !trigger.closest("[inert]") ? trigger : composer ?? homeButton.current;
      target?.focus({ preventScroll: true });
    });
  }, []);
  const removeCard = useCallback((id: string) => {
    dispatch({ type: "removed", id });
    if (readingId.current === id) closeReader();
  }, [closeReader]);
  useEffect(() => startDisplaySession({
    base, token, onUnauthorized, onConnected: setConnected,
    onCard: card => dispatch({ type: "card", card }),
    onRemoved: removeCard,
    onPersistent: ids => dispatch({ type: "persistent", ids }),
    onAction: () => {},
    // The web workspace is not a screen: reply cards live in the conversation, Vivic Space shows the stage.
  }), [base, token, onUnauthorized, removeCard]);
  const cardTitles = useMemo(() => new Map([...state.cards].map(([id, card]) => [id, card.record.displayProps.title])), [state.cards]);
  const view = screenView(state, false);
  const rail = projectRail(view.persistent);
  useViewReceipt(base, token, connected, JSON.stringify({
    mode: reading ? "card" : homeOpen && rail.length ? "board" : "ambient",
    focus: reading?.id ?? null,
    cardIds: homeOpen ? rail.map(n => n.record.sourceData.coreId) : [],
  }));
  const onBuilt = useCallback(() => setBuild(undefined), []);
  function quote(value: ComposerQuote) {
    if (narrow) setMobileHomeOpen(false);
    setCompose({ quote: value });
  }
  function openReader(id: string, messageId?: string, trigger?: HTMLElement, fallback?: DisplayCard) {
    readerTrigger.current = trigger ?? document.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(messageId ?? "")}"] [data-screen-id="${CSS.escape(id)}"]`);
    readingId.current = id;
    setReading({ id, messageId, fallback });
  }
  const inlineCards = (ids: string[], messageId: string) => {
    const cards = ids.map(id => state.cards.get(id)).filter((card): card is DisplayCard => !!card);
    if (!cards.length) return null;
    return <div className="web-chat-cards">
      <ScreenCanvas responsive layer="stage" nodes={projectPage(cards, false)} open={id => openReader(id, messageId)}
        renderActions={id => <button type="button" className="surface-icon-button web-card-expand" aria-label={`展开 ${cardTitles.get(id) ?? "卡片"}`}
          title="展开" onClick={event => openReader(id, messageId, event.currentTarget)}><SurfaceIcon name="expand" size={15} /></button>} />
    </div>;
  };
  const readingCard = reading && (state.cards.get(reading.id) ?? reading.fallback);
  const readerQuote: ComposerQuote | undefined = readingCard && reading ? {
    title: readingCard.record.displayProps.title,
    ...(reading.messageId ? { kind: "card", input: { replyTo: { messageId: reading.messageId, cardId: reading.id } } }
      : readingCard.panel ? { kind: "panel", input: { panel: reading.id.slice(6) } }
      : { kind: "card", input: { replyTo: { cardId: reading.id } } }),
  } : undefined;

  return <main className="vh-surface web-space web-surface" data-appearance={theme} data-home={homeOpen ? "open" : "closed"}>
    <BackgroundLayer theme={theme} staticBackdrop={reduced} />
    <header className="web-top">
      <button ref={homeButton} className="web-round web-home-button" aria-label={homeOpen ? "折叠首页" : "展开首页"} aria-pressed={homeOpen} title="首页"
        onClick={() => setDesktopHomeOpen(!homeOpen)}><SurfaceIcon name="home" />
        <span className="web-online" role="status" data-connected={connected} title={connected ? "已连接" : "正在连接…"}>
          <span className="web-sr-only">{connected ? "已连接" : "正在连接…"}</span></span></button>
      {!homeOpen && <HomeClock />}
      <span className="web-top-gap" />
      <nav className="web-segment web-mobile-nav" aria-label="工作区">
        <button type="button" aria-current={homeOpen ? "page" : undefined} onClick={() => setMobileHomeOpen(true)}>主页</button>
        <button type="button" aria-current={!homeOpen ? "page" : undefined} onClick={() => setMobileHomeOpen(false)}>聊天</button>
      </nav>
      <button className="web-pill web-search-pill" aria-label="搜索对话" onClick={() => setPanel("search")}><SurfaceIcon name="search" size={15} /><span>搜索</span></button>
      <button ref={settingsButton} type="button" className="web-round web-avatar" aria-label="设置" title="设置" aria-haspopup="dialog"
        onClick={() => setSettingsOpen(true)}>
        <VivicCloud size={40} disc />
      </button>
    </header>
    <MotionConfig reducedMotion="user"><div className="web-body">
      <aside id="web-board" className="web-home" inert={!homeOpen} aria-hidden={!homeOpen} aria-label="首页">
        <div className="web-home-scroll">
          <HomeActions api={actionApi} visible={homeOpen} reply={action => quote({
            title: action.title, kind: "action", input: { replyTo: { actionId: action.id } },
          })} />
          <HomePanels api={api} cards={view.persistent.filter(card => card.pinned || card.panel)} version={panelVersion} build={build} onBuilt={onBuilt}
            open={(id, trigger, fallback) => openReader(id, undefined, trigger, fallback)} reply={quote}
            create={() => setCompose({ createPanel: true })}
            onUpdate={card => typeof card === "string" ? removeCard(card) : dispatch({ type: "card", card })} />
        </div>
      </aside>
      <section ref={dialogue} className="web-dialogue" aria-label="对话">
        <ChatPanel threadId={threadId} base={base} token={token} onUnauthorized={onUnauthorized} onStage={() => {}}
          active={!settingsOpen && !panel && !reading && !anchor} cardTitles={cardTitles} renderCards={inlineCards}
          historyHidden={narrow && homeOpen} compose={compose} onComposeEnd={submitted => setCompose(current => current === submitted ? undefined : current)} onBuild={setBuild}
          onTypedSend={() => { if (narrow && !(compose && "createPanel" in compose)) setMobileHomeOpen(false); }}
          onAnchor={(kind, id) => setAnchor({ kind, id })}
          onPanelsChange={() => bumpPanels(value => value + 1)}
          onSchedulesChange={() => bumpSchedules(v => v + 1)} />
      </section>
    </div></MotionConfig>
    {readingCard && <CardReader key={readingCard.id} card={readingCard} api={api} onUpdate={card => dispatch({ type: "card", card })} close={closeReader} reply={readerQuote && (reading?.messageId || readingCard.pinned)
      ? () => { closeReader(false); quote(readerQuote); } : undefined} />}
    {anchor && <ChatAnchor api={api} anchor={anchor} close={() => setAnchor(undefined)} />}
    {panel === "search" && <Drawer title="搜索对话" onClose={() => setPanel(undefined)}>
      <ChatSearch api={api} projects={[]} />
    </Drawer>}
    {settingsOpen && <WebSettings api={api} theme={choice} setTheme={setTheme} schedulesVersion={schedulesVersion}
      cards={<AllCards cards={state.cards.values()} open={id => {
        openReader(id, undefined, settingsButton.current ?? undefined); setSettingsOpen(false);
      }} />}
      onProfile={next => persona.setData({ persona: next })} onClose={() => {
        setSettingsOpen(false);
        settingsButton.current?.focus();
      }} />}
  </main>;
}
