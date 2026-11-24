import { STALL_MS } from "@/sync/coreMirror";
import { ChatApi, messageMeta, type ChatInput, type ChatMessage } from "./coreChat";

export type StageSource = "history" | "reply" | "click";
export type PlaceCards = (ids: string[], messageId: string, source?: StageSource, at?: number) => void;
export interface ThreadState {
  messages: ChatMessage[];
  loading: boolean;
  sending: boolean;
  hasOlder: boolean;
  loadingOlder: boolean;
  error: string;
  progress?: string;
}
export const emptyThread: ThreadState = {
  messages: [], loading: true, sending: false, hasOlder: false, loadingOlder: false, error: "",
};

export class ChatThread {
  readonly controller = new AbortController();
  private state = emptyThread;
  private replies = new Set<string>();
  private pendingStart = false;
  private firstPage = true;
  private refreshVersion = 0;
  private refreshTimer?: ReturnType<typeof setTimeout>;
  private eventTimer?: ReturnType<typeof setTimeout>;
  private lastStage?: { id: string; at: number };
  private loadedOlder = false;
  private updates = new Map<string, symbol>();
  readonly api: ChatApi;
  private update: (state: ThreadState) => void;
  private stage: PlaceCards;
  private schedulesChanged?: () => void;
  private panelsChanged?: () => void;
  constructor(api: ChatApi, update: (state: ThreadState) => void, stage: PlaceCards, schedulesChanged?: () => void, panelsChanged?: () => void) {
    this.api = api;
    this.update = update;
    this.stage = stage;
    this.schedulesChanged = schedulesChanged;
    this.panelsChanged = panelsChanged;
  }

  private get signal() { return this.controller.signal; }
  private patch(patch: Partial<ThreadState>) {
    if (!this.signal.aborted) this.update(this.state = { ...this.state, ...patch });
  }
  private upsert(...rows: ChatMessage[]) {
    const byId = new Map(this.state.messages.map(m => [m.id, m]));
    for (const row of rows) byId.set(row.id, row);
    this.patch({ messages: [...byId.values()].sort((a, b) => a.created_at - b.created_at) });
  }
  private present(messages: ChatMessage[], source: StageSource) {
    const latest = messages.flatMap(m => {
      if (m.role !== "assistant" || m.status !== "done") return [];
      const meta = messageMeta(m);
      // Versioned stages come from the device-scoped display stream. Chat is
      // shared by every paired browser and must not cast them again.
      if (meta.stageVersion) return [];
      const cards = meta.stageCards, cardsAt = meta.cardsAt;
      return cards?.length ? [{ id: m.id, cards, at: meta.stageAt ?? cardsAt ?? m.created_at }] : [];
    }).sort((a, b) => b.at - a.at)[0];
    if (latest && (latest.id !== this.lastStage?.id || latest.at > this.lastStage.at) && latest.at >= (this.lastStage?.at ?? 0)) {
      this.lastStage = latest;
      this.stage(latest.cards, latest.id, source, latest.at);
    }
  }
  private scheduleRefresh(delay: number) {
    if (this.signal.aborted) return;
    clearTimeout(this.refreshTimer);
    this.refreshTimer = setTimeout(() => void this.refresh(), delay);
  }
  async refresh() {
    const version = ++this.refreshVersion;
    try {
      const page = await this.api.page(this.signal);
      if (this.signal.aborted || version !== this.refreshVersion) return;
      const known = new Map(this.state.messages.map(m => [m.id, m]));
      this.upsert(...page.messages.map(row => {
        const local = known.get(row.id);
        return row.status === "streaming" && local && (this.replies.has(row.id) || local.status !== "streaming") ? local : row;
      }));
      this.patch({ loading: false, hasOlder: this.loadedOlder ? this.state.hasOlder : page.hasMore, error: "" });
      if (!this.firstPage) this.present(page.messages.filter(row => {
        const previous = known.get(row.id);
        return previous?.status !== "done" || messageMeta(row).stageAt !== messageMeta(previous).stageAt;
      }), "reply");
      this.firstPage = false;
      if (!this.pendingStart) for (const row of this.state.messages) {
        if (row.status === "streaming" && !this.replies.has(row.id)) void this.follow(row.id);
      }
    } catch (error) {
      if (this.signal.aborted || version !== this.refreshVersion) return;
      this.patch({ loading: false, error: error instanceof Error ? error.message : "读取对话失败" });
      this.scheduleRefresh(3000);
    }
  }
  private async updateLoadedCall(id: string) {
    const marker = Symbol();
    this.updates.set(id, marker);
    try {
      const row = await this.api.byId(id, this.signal);
      if (row && this.updates.get(id) === marker && this.state.messages.some(message => message.id === id)) {
        this.upsert(row);
        this.present([row], "reply");
      }
    } catch { /* reconnect will refresh history */ }
    finally { if (this.updates.get(id) === marker) this.updates.delete(id); }
  }
  async older() {
    const oldest = this.state.messages[0];
    if (!oldest || this.state.loadingOlder || !this.state.hasOlder) return false;
    this.patch({ loadingOlder: true });
    try {
      const page = await this.api.page(this.signal, oldest.created_at);
      if (this.signal.aborted) return;
      this.loadedOlder = true;
      this.upsert(...page.messages);
      this.patch({ hasOlder: page.hasMore && page.messages.some(row => row.created_at < oldest.created_at) });
      return true;
    } catch (e) { this.patch({ error: e instanceof Error ? e.message : "读取历史失败" }); return false; }
    finally { this.patch({ loadingOlder: false }); }
  }
  async findEarlier(id: string) {
    while (!this.signal.aborted) {
      if (this.state.messages.some(row => row.id === id)) return true;
      if (!await this.older()) return false;
    }
    return false;
  }
  start() {
    void this.refresh();
    let retry = 1000;
    const connect = async () => {
      const idle = new AbortController();
      let watchdog: ReturnType<typeof setTimeout>;
      const heartbeat = () => { clearTimeout(watchdog); watchdog = setTimeout(() => idle.abort(), STALL_MS); };
      heartbeat();
      try {
        await this.api.stream("/api/events", AbortSignal.any([this.signal, idle.signal]), ({ event, data }) => {
          heartbeat();
          if (event === "ready") {
            retry = 1000;
            this.scheduleRefresh(0);
            this.schedulesChanged?.();
            this.panelsChanged?.();
            for (const row of this.state.messages) if (messageMeta(row).voice) void this.updateLoadedCall(row.id);
          }
          if (event === "live") {
            const update = JSON.parse(data);
            if (update.type === "panels") this.panelsChanged?.();
            if (update.type === "schedules") this.schedulesChanged?.();
            if (update.type !== "message" || (update.threadId && update.threadId !== this.api.threadId)) return;
            if (update.id === "history-cleared") {
              // Cleared from another device: drop what is on screen and rebuild from Core.
              this.refreshVersion++;
              this.updates.clear();
              this.loadedOlder = false;
              this.patch({ messages: [], hasOlder: false });
              this.scheduleRefresh(0);
              return;
            }
            if (update.status === "removed") {
              this.refreshVersion++;
              this.updates.delete(update.id);
              this.patch({ messages: this.state.messages.filter(row => row.id !== update.id) });
            }
            const known = this.state.messages.find(row => row.id === update.id);
            if (update.status === "done" && known && messageMeta(known).voice) void this.updateLoadedCall(update.id);
            else this.scheduleRefresh(0);
          }
        });
      } catch { /* The next ready event fetches everything missed while disconnected. */ }
      finally { clearTimeout(watchdog!); }
      if (this.signal.aborted) return;
      this.patch({ error: "正在重新连接…" });
      this.eventTimer = setTimeout(connect, retry);
      retry = Math.min(30000, retry * 2);
    };
    void connect();
    window.addEventListener("online", this.onVisible);
    document.addEventListener("visibilitychange", this.onVisible);
  }
  private onVisible = () => { if (!document.hidden) this.scheduleRefresh(0); };
  dispose() {
    this.controller.abort();
    clearTimeout(this.refreshTimer);
    clearTimeout(this.eventTimer);
    window.removeEventListener("online", this.onVisible);
    document.removeEventListener("visibilitychange", this.onVisible);
  }

  async send(input: ChatInput, accepted: (user: ChatMessage) => void = () => {}) {
    if (this.state.sending || this.pendingStart) return;
    this.pendingStart = true;
    this.patch({ sending: true, error: "", progress: undefined });
    return this.follow(undefined, input, accepted);
  }
  async cancel(id: string) {
    try { await this.api.cancel(id, this.signal); }
    catch (e) { this.patch({ error: e instanceof Error ? e.message : "停止失败" }); }
  }
  private async follow(id?: string, input?: ChatInput, accepted?: (user: ChatMessage) => void) {
    if (id) this.replies.add(id);
    // Core replays the whole job when reattaching, including text already saved in SQLite.
    let text = "", terminal = false;
    let finished: ChatMessage | undefined;
    const path = input ? "/api/chat" : this.api.messagePath(id!, "stream");
    try {
      await this.api.stream(path, this.signal, ({ event, data }) => {
        if (this.signal.aborted || terminal) return;
        const frame = JSON.parse(data);
        if (event === "start") {
          id = frame.assistantMessage.id;
          this.replies.add(id!);
          // An already committed completion may have arrived through the shared event stream first.
          const known = this.state.messages.find(m => m.id === id);
          this.upsert(frame.userMessage, known?.status === "done" ? known : frame.assistantMessage);
          if (input) { this.pendingStart = false; accepted?.(frame.userMessage); }
          return;
        }
        if (event === "progress" && typeof frame.status === "string") this.patch({ progress: frame.status });
        if (event === "text" && typeof frame.text === "string") {
          text += frame.text;
          const row = this.state.messages.find(m => m.id === id);
          if (row?.status === "streaming") this.upsert({ ...row, content: text });
        }
        if (event === "done" || event === "error") {
          terminal = true;
          this.patch({ progress: undefined });
          if (frame.message) {
            finished = frame.message;
            this.upsert(frame.message);
            this.present([frame.message], "reply");
          } else if (frame.error) this.patch({ error: frame.error });
          if (input) this.patch({ sending: false });
        }
      }, input);
      if (!terminal && !this.signal.aborted) throw new Error("回复连接中断，正在同步…");
    } catch (e) {
      if (!this.signal.aborted) this.patch({ error: e instanceof Error ? e.message : "连接中断" });
    } finally {
      if (id) this.replies.delete(id);
      if (input && !terminal) { this.pendingStart = false; this.patch({ sending: false }); }
      if (!terminal && !this.signal.aborted) this.scheduleRefresh(1800);
    }
    return finished;
  }
}
