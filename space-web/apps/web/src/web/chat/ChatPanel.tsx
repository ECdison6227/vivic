import { BreathingDots } from "@/components/vivic/VivicCloud";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { SurfaceIcon, Surface } from "@/components/surface/SurfacePrimitives";
import { ComposerMenu } from "@/control/ComposerMenu";
import { ComposerBar } from "@/control/ComposerBar";
import "../../control/surface-control.css";
import { CoreApi } from "../coreApi";
import { ChatImage } from "./ChatImage";
import { ChatApi, messageMeta, type Attachment, type ComposerQuote } from "./coreChat";
import { ChatThread, emptyThread, type PlaceCards } from "./thread";
import { useCameraAvailable } from "./useCameraAvailable";
import { useVoiceCall, VoiceInputButton, VoiceCallHistory, VoiceCallStatus } from "./VoiceCall";
import { MessageMenu, MessageText, messageOutput } from "./MessageOutput";
import type { PanelBuild } from "../panels/HomePanels";
import "./chat.css";

const panelExamples = ["每天早上更新的上海天气", "接下来一周的比赛和截止日期", "这个月的阅读进度"];
const referenceLink = (quote: ReturnType<typeof messageMeta>["replyTo"]) => quote?.kind === "message" ? quote.id : quote?.messageId;

export type ChatCompose = { quote: ComposerQuote } | { createPanel: true };

interface ChatPanelProps {
  threadId?: string;
  base: string;
  token: string;
  onStage: PlaceCards;
  onUnauthorized: () => void;
  suggestion?: { text: string; key: number };
  cardTitles?: ReadonlyMap<string, string>;
  /** Surface web layout: render reply cards inline under the bubble instead of title chips. */
  renderCards?: (ids: string[], messageId: string) => ReactNode;
  compose?: ChatCompose;
  historyHidden?: boolean;
  onComposeEnd?: (compose: ChatCompose | undefined) => void;
  onTypedSend?: () => void;
  onPanelsChange?: () => void;
  onBuild?: (panel: PanelBuild | undefined) => void;
  onAnchor?: (kind: "task" | "schedule", id: string) => void;
  active?: boolean;
  onSchedulesChange?: () => void;
}
interface DraftFile { file: File; uploaded?: Attachment }

export function ChatPanel(props: ChatPanelProps) {
  // Reset the draft and subscriptions together when the paired device changes.
  return <PairedChat key={JSON.stringify([props.base, props.token])} {...props} />;
}

interface Draft { text: string; files: DraftFile[]; quote: ComposerQuote | null; suggestionKey?: number; textVersion?: number; quoteVersion?: number }
function persistText(key: string, text: string) {
  try {
    if (text) localStorage.setItem(key, text);
    else localStorage.removeItem(key);
  } catch { /* Private browsing or a full store still allows in-memory drafts. */ }
}

function PairedChat(props: ChatPanelProps) {
  const [drafts] = useState(() => new Map<string, Draft>());
  const threadId = props.threadId ?? "main";
  const [storagePrefix, setStoragePrefix] = useState("");
  useEffect(() => {
    // The public pairing ID also works on local HTTP origins without Web Crypto.
    const controller = new AbortController();
    const api = new CoreApi(props.base, props.token, props.onUnauthorized);
    void api.request("/api/me", controller.signal).then(response => response.json()).then(({ device }) => {
      if (controller.signal.aborted || !device?.id) return;
      const prefix = "vivic.web.draft." + encodeURIComponent(device.id) + ".";
      for (const [thread, draft] of drafts) persistText(prefix + thread, draft.text);
      setStoragePrefix(prefix);
    }).catch(() => {});
    return () => controller.abort();
  }, [props.base, props.token, drafts]);
  return <Conversation key={threadId} {...props} threadId={threadId} drafts={drafts} storageKey={storagePrefix && storagePrefix + threadId} />;
}

function Conversation({ base, token, onStage, onUnauthorized, suggestion, cardTitles, renderCards, active = true, onSchedulesChange, onPanelsChange, compose, historyHidden, onComposeEnd, onTypedSend, onBuild, onAnchor, threadId, drafts, storageKey }:
  ChatPanelProps & { threadId: string; drafts: Map<string, Draft>; storageKey: string }) {
  const handlers = useRef({ onStage, onUnauthorized, onSchedulesChange, onPanelsChange });
  useLayoutEffect(() => { handlers.current = { onStage, onUnauthorized, onSchedulesChange, onPanelsChange }; }, [onStage, onUnauthorized, onSchedulesChange, onPanelsChange]);
  const session = useRef<ChatThread | null>(null);
  const [state, setState] = useState(emptyThread);
  const [entry, setEntry] = useState<Draft>(() => drafts.get(threadId) ?? { text: "", files: [], quote: null });
  const { text: draft, files, quote } = entry;
  function edit(patch: Partial<Draft>) {
    const previous = drafts.get(threadId) ?? entry;
    const next = { ...previous, ...patch };
    if ("text" in patch) next.textVersion = (previous.textVersion ?? 0) + 1;
    if ("quote" in patch) next.quoteVersion = (previous.quoteVersion ?? 0) + 1;
    drafts.set(threadId, next);
    setEntry(next);
    if (storageKey) persistText(storageKey, next.text);
  }
  useLayoutEffect(() => {
    if (!storageKey) return;
    try {
      if (!drafts.has(threadId)) {
        const text = localStorage.getItem(storageKey);
        if (text) {
          const restored = { text, files: [], quote: null };
          drafts.set(threadId, restored);
          setEntry(restored);
        }
      }
    } catch { /* Browser storage is optional. */ }
  }, [storageKey, threadId, drafts]);
  const [uploading, setUploading] = useState(false);
  const submitting = useRef(false);
  const [error, setError] = useState("");
  const filePicker = useRef<HTMLInputElement>(null);
  const cameraPicker = useRef<HTMLInputElement>(null);
  const composer = useRef<HTMLTextAreaElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const followBottom = useRef(true);
  const scrollContent = useRef<HTMLDivElement>(null);
  const prependAnchor = useRef<{ id: string; top: number } | null>(null);
  const jumpTo = useRef<string | null>(null);
  const [atBottom, setAtBottom] = useState(true);
  const [highlight, setHighlight] = useState<string>();
  const [menu, setMenu] = useState<string>();
  const menuTrigger = useRef<HTMLButtonElement | null>(null);
  const [copyNotice, setCopyNotice] = useState("");
  const [example, setExample] = useState(0);
  const creating = Boolean(compose && "createPanel" in compose);
  const findMessage = (id: string) => [...(scroller.current?.querySelectorAll<HTMLElement>("[data-message-id]") ?? [])].find(element => element.dataset.messageId === id);
  const bottom = () => {
    followBottom.current = true;
    setAtBottom(true);
    if (scroller.current) scroller.current.scrollTop = scroller.current.scrollHeight;
  };
  const clearMenu = useCallback((restore = true) => {
    setMenu(undefined);
    if (restore) menuTrigger.current?.focus({ preventScroll: true });
  }, []);
  function startReply(next: ComposerQuote) {
    clearMenu(false);
    onComposeEnd?.(compose);
    edit({ quote: next });
    composer.current?.focus();
  }
  function older() {
    const el = scroller.current;
    if (!el || !session.current || state.loadingOlder) return;
    const top = el.getBoundingClientRect().top;
    const first = [...el.querySelectorAll<HTMLElement>("[data-message-id]")].find(row => row.getBoundingClientRect().bottom > top);
    followBottom.current = false;
    prependAnchor.current = first?.dataset.messageId ? { id: first.dataset.messageId, top: first.getBoundingClientRect().top } : null;
    void session.current.older();
  }
  async function reveal(id: string) {
    const current = session.current;
    if (!current) return;
    if (!findMessage(id) && !await current.findEarlier(id)) return setError("原消息已不可用");
    jumpTo.current = id;
    setHighlight(id);
    setJumpVersion(value => value + 1);
  }
  const [jumpVersion, setJumpVersion] = useState(0);
  const call = useVoiceCall(base, token, threadId, active, () => { void session.current?.refresh(); });
  const calling = call.state.phase !== "idle";
  const cameraAvailable = useCameraAvailable();

  useEffect(() => {
    const api = new ChatApi(base, token, () => handlers.current.onUnauthorized(), threadId);
    const thread = new ChatThread(api, setState, (...args) => handlers.current.onStage(...args), () => handlers.current.onSchedulesChange?.(),
      () => handlers.current.onPanelsChange?.());
    session.current = thread;
    thread.start();
    return () => { thread.dispose(); session.current = null; };
  }, [base, token, threadId]);

  useLayoutEffect(() => {
    if (suggestion && drafts.get(threadId)?.suggestionKey !== suggestion.key) {
      edit({ text: suggestion.text, suggestionKey: suggestion.key });
      composer.current?.focus();
    }
  }, [suggestion, drafts, threadId]);
  useLayoutEffect(() => {
    if (!compose) return;
    edit({ quote: "quote" in compose ? compose.quote : null });
    setExample(0);
    composer.current?.focus();
  }, [compose]);
  useLayoutEffect(() => {
    const node = scroller.current;
    if (!node) return;
    if (jumpTo.current) {
      const target = findMessage(jumpTo.current);
      jumpTo.current = null;
      if (target) {
        followBottom.current = false;
        target.scrollIntoView?.({ block: "center" });
        target.focus({ preventScroll: true });
      }
    } else if (prependAnchor.current && !state.loadingOlder) {
      const anchor = prependAnchor.current;
      const row = findMessage(anchor.id);
      if (row) node.scrollTop += row.getBoundingClientRect().top - anchor.top;
      prependAnchor.current = null;
    } else if (followBottom.current && !historyHidden) node.scrollTop = node.scrollHeight;
  }, [state.messages, state.loadingOlder, historyHidden, jumpVersion]);
  useEffect(() => {
    if (!scrollContent.current || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      const node = scroller.current;
      if (node && followBottom.current && !historyHidden) node.scrollTop = node.scrollHeight;
    });
    observer.observe(scrollContent.current);
    if (scroller.current) observer.observe(scroller.current);
    return () => observer.disconnect();
  }, [historyHidden]);
  useEffect(() => {
    if (!highlight) return;
    const timer = setTimeout(() => setHighlight(undefined), 2300);
    return () => clearTimeout(timer);
  }, [highlight, jumpVersion]);
  useEffect(() => {
    if (!copyNotice) return;
    const timer = setTimeout(() => setCopyNotice(""), 1600);
    return () => clearTimeout(timer);
  }, [copyNotice]);
  const busy = state.sending || state.messages.some(m => m.status === "streaming");
  const hasDraft = draft.trim().length > 0 || files.length > 0;
  const canSend = !busy && !uploading && !calling && hasDraft;

  const addFiles = (picked: FileList | null, photo = false) => {
    if (!picked?.length) return;
    const additions = Array.from(picked);
    if (files.length + additions.length > 5) return setError("每次最多添加 5 个文件");
    if (photo ? additions.some(file => !/\.(jpe?g|png|webp)$/i.test(file.name)) : additions.some(file => !/\.(pdf|md)$/i.test(file.name))) {
      return setError(photo ? "请使用 JPG、PNG 或 WebP 照片" : "请添加 PDF 或 Markdown 文件");
    }
    if ([...files.map(f => f.file), ...additions].reduce((bytes, file) => bytes + file.size, 0) > 10 * 1024 * 1024) return setError("附件合计不能超过 10 MB");
    setError("");
    edit({ files: [...files, ...additions.map(file => ({ file }))] });
  };

  const send = async () => {
    const current = session.current;
    if (!canSend || !active || !current || submitting.current) return;
    submitting.current = true;
    const submitted = drafts.get(threadId) ?? entry;
    const text = submitted.text.trim(), signal = current.controller.signal;
    setError("");
    setUploading(true);
    try {
      const attachments: string[] = [];
      for (const entry of submitted.files) {
        const uploaded = entry.uploaded ?? await current.api.upload(entry.file, signal);
        if (signal.aborted) return;
        attachments.push(uploaded.id);
        // Keep successful uploads available if a later file or the message request fails.
        edit({ files: (drafts.get(threadId)?.files ?? files).map(item => item === entry ? { ...item, uploaded } : item) });
      }
      bottom();
      onTypedSend?.();
      if (creating) onBuild?.({});
      let messageId: string | undefined;
      const response = current.send({
        text: creating ? "请在首页创建一个面板：" + text : text,
        ...(attachments.length ? { attachments } : {}),
        ...submitted.quote?.input,
      }, user => {
        messageId = user.id;
        if (creating) onBuild?.({ messageId });
        const latest = drafts.get(threadId) ?? submitted;
        const sentFiles = new Set(submitted.files.map(item => item.file));
        const sameQuote = latest.quoteVersion === submitted.quoteVersion;
        edit({
          ...(latest.textVersion === submitted.textVersion && { text: "" }),
          ...(sameQuote && { quote: null }),
          files: latest.files.filter(item => !sentFiles.has(item.file)),
        });
        if (sameQuote) onComposeEnd?.(compose);
      });
      if (creating) void response.then(message => {
        const id = message?.status === "done" && messageMeta(message).cards?.find(card => card.startsWith("panel:"));
        if (!signal.aborted) onBuild?.(id ? { messageId, panelId: id.slice(6) } : undefined);
      });
    } catch (e) { if (!signal.aborted) setError(e instanceof Error ? e.message : "上传失败"); }
    finally { submitting.current = false; if (!signal.aborted) setUploading(false); }
  };

  const working = (status?: string) => <div className="web-working" role="status">
    <BreathingDots label="工作中" /><span className="web-sr-only">工作中</span>{status ? <small>{status}</small> : null}
  </div>;

  return <div className="web-chat-panel">
    <div className="web-chat-scroll" role="log" aria-label="对话记录" aria-live="off" ref={scroller}
      data-creating={creating || undefined} hidden={historyHidden} inert={creating}
      onScroll={event => {
        const el = event.currentTarget;
        followBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 72;
        setAtBottom(followBottom.current);
      }}>
      <div ref={scrollContent}>
      {state.hasOlder && <button className="web-chat-older" type="button" disabled={state.loadingOlder}
        onClick={older}>{state.loadingOlder ? "正在读取…" : "查看更早的消息"}</button>}
      {!state.messages.length && !state.sending && <p className="web-chat-empty">{state.loading ? "正在读取对话…" : "从这里开始对话"}</p>}
      {state.messages.map(message => {
        const meta = messageMeta(message);
        const { chunks, sources } = message.role === "assistant" ? messageOutput(message.content) : { chunks: message.content ? [message.content] : [], sources: [] };
        const ref = referenceLink(meta.replyTo);
        const hasMenu = message.status !== "streaming" && Boolean(message.content);
        return <article key={message.id} className="web-chat-message" data-role={message.role} data-message-id={message.id}
          data-highlighted={highlight === message.id || undefined} tabIndex={-1} aria-label={message.role === "user" ? "你" : "Vivic"}
          onContextMenu={event => {
            if (!hasMenu || (event.target as Element).closest("a, button")) return;
            event.preventDefault();
            menuTrigger.current = event.currentTarget.querySelector("[data-message-menu-trigger]");
            setMenu(message.id);
          }}>
          {(meta.replyTo || meta.attachments?.length || meta.voice || message.role === "user") ? <Surface as="div" className="web-chat-bubble">
            {meta.replyTo && <blockquote>
              {meta.replyTo.excerpt ?? meta.replyTo.title}
              {ref && <button className="web-quote-link" type="button" onClick={() => void reveal(ref)}>前往被引用的消息</button>}
            </blockquote>}
            {meta.voice ? <VoiceCallHistory call={meta.voice} summary={message.content} /> : message.role === "user" && <p>{message.content}</p>}
            {meta.attachments?.map(attachment => attachment.mime?.startsWith("image/")
              ? <ChatImage key={attachment.id} base={base} token={token} attachment={attachment} />
              : <div className="web-chat-file" key={attachment.id}><SurfaceIcon name="file" />{attachment.name}</div>)}
          </Surface> : null}
          {message.role === "assistant" && !meta.voice && chunks.map((text, index) => <Surface as="div" className="web-chat-bubble" key={index}><MessageText text={text} /></Surface>)}
          {message.status === "streaming" && working(state.progress)}
          {message.error && <p className="web-chat-muted" role="status">{message.error}</p>}
          {renderCards && !!meta.cards?.length && renderCards(meta.cards, message.id)}
          {!renderCards && meta.cards?.map(id => <button key={id} type="button" className="web-chat-card" title="在舞台查看" disabled={cardTitles !== undefined && !cardTitles.has(id)}
            onClick={() => onStage([id], message.id, "click", meta.cardsAt ?? message.created_at)}>
            <SurfaceIcon name="card" /><span>{cardTitles?.get(id) ?? (cardTitles ? "卡片暂不可用" : "查看卡片")}</span><SurfaceIcon name="chevron" size={12} />
          </button>)}
          {sources.map(source => <a className="web-chat-source" key={source.url} href={source.url} target="_blank" rel="noopener noreferrer">
            <SurfaceIcon name="web" /><span>{source.title}<small>{new URL(source.url).hostname}</small></span><SurfaceIcon name="link-out" size={14} />
          </a>)}
          {meta.task && onAnchor && <button type="button" className="web-chat-card" onClick={() => onAnchor("task", meta.task!)}><SurfaceIcon name="computer" />任务进度</button>}
          {meta.schedule && onAnchor && <button type="button" className="web-chat-card" onClick={() => onAnchor("schedule", meta.schedule!.id)}><SurfaceIcon name="schedule" />管理{meta.schedule.title}</button>}
          <div className="web-chat-actions" data-open={menu === message.id || undefined}>
            {hasMenu && <button type="button" data-message-menu-trigger aria-label="消息操作" aria-expanded={menu === message.id}
              onClick={event => { menuTrigger.current = event.currentTarget; setMenu(menu === message.id ? undefined : message.id); }}><SurfaceIcon name="more" size={16} /></button>}
            {message.role === "user" && <button type="button" aria-label="重新回答" title="重新回答" disabled={busy || uploading}
              onClick={() => void session.current?.send({ text: message.content, retryOf: message.id,
                ...(meta.replyTo?.kind === "message" && meta.replyTo.id && { replyTo: { messageId: meta.replyTo.id } }),
              })}><SurfaceIcon name="refresh" size={14} /></button>}
            {message.status === "streaming" && <button type="button" aria-label="停止回复" title="停止回复"
              onClick={() => void session.current?.cancel(message.id)}><SurfaceIcon name="stop" size={14} /></button>}
            {menu === message.id && <MessageMenu close={clearMenu} copy={async () => {
              try { await navigator.clipboard.writeText(message.content); setCopyNotice("已复制"); }
              catch { setCopyNotice("复制失败"); }
              clearMenu();
            }} reply={() => startReply({ kind: "message", title: message.content, input: { replyTo: { messageId: message.id } } })} />}
          </div>
        </article>;
      })}
      {state.sending && !state.messages.some(message => message.status === "streaming") && working()}
      </div>
    </div>
    <footer className="web-chat-footer" onKeyDown={event => {
      if (event.key === "Escape" && !event.nativeEvent.isComposing && (quote || creating)) {
        event.preventDefault();
        event.stopPropagation();
        edit({ quote: null });
        onComposeEnd?.(compose);
        composer.current?.focus();
      }
    }}>
      {!atBottom && !historyHidden && !creating && <button type="button" className="web-round web-jump-bottom" aria-label="滚动到底部" onClick={bottom}><SurfaceIcon name="down" /></button>}
      {copyNotice && <p className="web-chat-muted" role="status">{copyNotice}</p>}
      {(call.state.error || error || state.error) && <p className="web-chat-muted" role="status">{call.state.error || error || state.error}</p>}
      <VoiceCallStatus call={call} />
      {quote && <div className="web-chat-draft-row web-quote-draft"><SurfaceIcon name={quote.kind === "message" ? "reply" : "card"} /><span>{quote.title}</span>
        <button type="button" aria-label="取消引用" onClick={() => { edit({ quote: null }); onComposeEnd?.(compose); composer.current?.focus(); }}><SurfaceIcon name="close" /></button></div>}
      {creating && <div className="web-chat-draft-row web-quote-draft"><SurfaceIcon name="card" /><span>创建一个新面板</span>
        <button type="button" aria-label="换一个示例" title={panelExamples[example]} onClick={() => {
          const index = (example + 1) % panelExamples.length;
          setExample(index); composer.current?.focus();
        }}><SurfaceIcon name="refresh" /></button>
        <button type="button" aria-label="退出面板创建" onClick={() => { edit({ quote: null }); onComposeEnd?.(compose); }}><SurfaceIcon name="close" /></button>
      </div>}
      {files.map(({ file }, index) => <div className="web-chat-draft-row" key={index}><SurfaceIcon name="file" /><span>{file.name}</span>
        <button type="button" disabled={uploading || busy} aria-label={`移除 ${file.name}`} onClick={() => edit({ files: files.filter((_, i) => i !== index) })}><SurfaceIcon name="close" /></button></div>)}
      {uploading && files.length > 0 && <p role="status" className="web-chat-muted">正在上传附件…</p>}
      <input ref={filePicker} type="file" accept=".pdf,.md" multiple hidden aria-label="选择附件"
        onChange={event => { addFiles(event.target.files); event.target.value = ""; }} />
      {cameraAvailable && <input ref={cameraPicker} type="file" accept="image/jpeg,image/png,image/webp" capture="environment" hidden aria-label="拍摄照片"
        onChange={event => { addFiles(event.target.files, true); event.target.value = ""; }} />}
      <ComposerBar onSubmit={event => { event.preventDefault(); void send(); }}>
        <ComposerMenu keepMounted={false}>{close => <>
          {hasDraft && <button type="button" className="vivic-menu-action" aria-label="发送" disabled={!canSend || !active}
            onClick={() => { close(); void send(); }}><SurfaceIcon name="send" />发送</button>}
          <button type="button" className="vivic-menu-action" disabled={uploading || busy}
            onClick={() => { close(); filePicker.current?.click(); }}><SurfaceIcon name="file" />上传文件</button>
          {cameraAvailable && <button type="button" className="vivic-menu-action" disabled={uploading || busy}
            onClick={() => { close(); cameraPicker.current?.click(); }}><SurfaceIcon name="photo" />拍照</button>}
        </>}</ComposerMenu>
        <textarea ref={composer} rows={1} className="vivic-composer-input" value={draft} aria-label="给 Vivic 发消息"
          placeholder={creating ? panelExamples[example] : quote ? "回复消息" : undefined}
          readOnly={uploading || state.sending} onChange={event => edit({ text: event.target.value })} onKeyDown={event => {
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229) {
              event.preventDefault(); void send();
            }
          }} />
        <VoiceInputButton call={call} disabled={uploading || busy || !active} />
      </ComposerBar>
    </footer>
  </div>;
}
