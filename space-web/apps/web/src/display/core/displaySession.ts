import { coreUrl } from "./coreUrl";
import { STALL_MS } from "@/sync/coreMirror";
import { toDisplayCard } from "./board";
import { coreDirectFetch, STAGE_TTL_MS, freshCaption, parseStage, parseRemoteAction, startLegacyDisplaySession, type DisplaySession } from "./connection";

type RawCard = Record<string, unknown>;
type Remote = { seq: number; command: unknown };
type Snapshot = { epoch: string; seq: number; persistent?: string[]; stage?: unknown; say?: unknown; state: unknown; commands: Remote[]; version: number; cards: RawCard[] };
const POLL_MS = 5_000;
const REQUEST_MS = 10_000;

function canReadLegacyStreams() {
  return typeof AbortController === "function" && typeof TextDecoder === "function"
    && typeof ReadableStream === "function" && typeof TransformStream === "function"
    && typeof ReadableStream.prototype.getReader === "function" && typeof ReadableStream.prototype.pipeTo === "function"
    && typeof Response === "function" && "body" in Response.prototype;
}

export function startDisplaySession(options: DisplaySession): () => void {
  const { base = "", token, fetchImpl, onRemoved, onCard, onAction, onConnected, onUnauthorized, onDiagnostic, onSay } = options;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout>;
  let cancelRequest: (() => void) | undefined;
  let events: EventSource | undefined;
  let legacy: (() => void) | undefined;
  let epoch: string | undefined;
  let seq = -1;
  const cards = new Map<string, string>();
  let lastSayAt = -1;
  function say(value: unknown) {
    const caption = freshCaption(value, lastSayAt, Date.now());
    if (caption) {
      lastSayAt = caption.at;
      onSay?.(caption);
    }
  }

  function stage(value: unknown) {
    const next = parseStage(value);
    options.onStage?.(next);
    if (next) say({ text: next.say, at: next.at });
  }

  function stop() {
    stopped = true;
    clearTimeout(timer);
    cancelRequest?.();
    events?.close();
    legacy?.();
  }

  const direct = coreDirectFetch(token, fetchImpl, undefined, base);
  // Include reading JSON in the deadline. Older TVs cannot abort fetch but late results are ignored.
  async function request(path: string, method = "GET") {
    const controller = typeof AbortController === "function" ? new AbortController() : undefined;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        (async () => {
          const res = await direct(path, { method, signal: controller?.signal });
          return { status: res.status, data: res.ok ? await res.json() : null };
        })(),
        new Promise<never>((_, reject) => {
          cancelRequest = () => { controller?.abort(); reject(new Error("Display request ended")); };
          deadline = setTimeout(cancelRequest, REQUEST_MS);
        }),
      ]);
    } finally {
      clearTimeout(deadline);
      cancelRequest = undefined;
    }
  }

  function putCard(raw: RawCard) {
    if (typeof raw?.id !== "string") return;
    const signature = JSON.stringify(raw);
    if (cards.get(raw.id) === signature) return;
    const card = toDisplayCard(raw);
    if (card) { onCard(card); cards.set(card.id, signature); }
    else if (cards.delete(raw.id)) onRemoved(raw.id);
  }
  function applyRemote(item: Remote) {
    if (!Number.isSafeInteger(item?.seq)) throw new Error("Invalid remote sequence");
    if (item.seq <= seq) return;
    if (item.seq !== seq + 1) throw new Error("Missing remote command");
    const action = parseRemoteAction("command", JSON.stringify(item.command));
    if (action) onAction(action);
    seq = item.seq;
  }
  function applySnapshot(data: Snapshot) {
    let state = parseRemoteAction("state", JSON.stringify(data?.state));
    if (!state || !Array.isArray(data.cards) || !Array.isArray(data.commands)
        || !Number.isSafeInteger(data.seq) || typeof data.epoch !== "string") throw new Error("Invalid display snapshot");
    const missing = new Set(cards.keys());
    for (const card of data.cards) {
      if (typeof card?.id === "string") missing.delete(card.id);
      putCard(card);
    }
    for (const id of missing) {
      cards.delete(id);
      onRemoved(id);
    }
    if (epoch !== data.epoch) lastSayAt = -1;
    if (data.persistent !== undefined) {
      if (!Array.isArray(data.persistent) || !data.persistent.every(id => typeof id === "string")) throw new Error("Invalid persistent cards");
      options.onPersistent?.(data.persistent);
    }
    if (data.stage !== undefined) {
      // Snapshot captions have their own timestamp: a plain reply may have renewed an older stage.
      const current = parseStage(data.stage);
      options.onStage?.(current);
      if (state.type === "state" && state.state.mode === "card" && state.state.focus && data.persistent
          && !data.persistent.includes(state.state.focus)
          && !(current && current.at + STAGE_TTL_MS > Date.now() && current.cards.includes(state.state.focus))) {
        state = { type: "state", state: { ...state.state, mode: "board", focus: null } };
      }
    }
    say(data.say);

    const missed = data.commands.filter(item => item.seq > seq);
    const contiguous = missed.length === data.seq - seq && missed.every((item, index) => item.seq === seq + index + 1);
    if (data.epoch !== epoch || !contiguous) {
      onAction(state);
    } else {
      for (const item of missed) applyRemote(item);
    }
    epoch = data.epoch;
    seq = data.seq;
    onConnected(true);
  }

  async function poll() {
    try {
      const { status, data } = await request("/api/display/state");
      if (stopped) return;
      if (status === 401) { stop(); onUnauthorized(); return; }
      // Existing Core versions only expose the two authenticated fetch streams.
      if (status !== 200) onDiagnostic?.("Display snapshot request failed", status);
      if ((status === 404 || status === 403) && canReadLegacyStreams()) {
        legacy = startLegacyDisplaySession(options);
        return;
      }
      if (status === 200) applySnapshot(data);
      else onConnected(false);
    } catch {
      if (!stopped) {
        onDiagnostic?.("Display snapshot unavailable or invalid");
        onConnected(false);
      }
    }
    if (!stopped) timer = setTimeout(() => void poll(), POLL_MS);
  }

  async function stream() {
    try {
      const { status, data } = await request("/api/display/stream-token", "POST");
      if (stopped) return;
      if (status === 401) { stop(); onUnauthorized(); return; }
      if (status !== 200) {
        onDiagnostic?.("Stream ticket rejected; using polling", status);
        void poll();
        return;
      }
      if (typeof data?.ticket !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(data.ticket)) throw new Error("Missing stream ticket");
      const source = new EventSource(coreUrl(base, "/api/display/events?ticket=" + encodeURIComponent(data.ticket)));
      events = source;
      const fallback = (reason: string) => {
        if (events !== source || stopped) return;
        // A native automatic retry would reuse a consumed ticket.
        onDiagnostic?.(reason);
        source.close();
        events = undefined;
        clearTimeout(timer);
        onConnected(false);
        void poll();
      };
      const arm = () => {
        clearTimeout(timer);
        timer = setTimeout(() => fallback("Stream heartbeat timed out; using polling"), STALL_MS);
      };
      for (const event of ["snapshot", "card", "removed", "remote", "say", "stage", "ping"]) {
        source.addEventListener(event, ((message: MessageEvent<string>) => {
          if (stopped || events !== source) return;
          try {
            const value = JSON.parse(message.data);
            if (event === "snapshot") applySnapshot(value);
            if (event === "card") putCard(value);
            if (event === "removed" && typeof value === "string") {
              // The workspace can read a panel loaded through its own HTTP request.
              cards.delete(value);
              onRemoved(value);
            }
            if (event === "stage") stage(value);
            if (event === "say") say(value);
            if (event === "remote") applyRemote(value);
            arm();
          } catch { fallback("Invalid stream event; using polling"); }
        }) as EventListener);
      }
      source.onerror = () => fallback("EventSource disconnected; using polling");
      timer = setTimeout(() => fallback("Stream startup timed out; using polling"), REQUEST_MS);
    } catch {
      if (!stopped) {
        onDiagnostic?.("Stream ticket or EventSource unavailable; using polling");
        void poll();
      }
    }
  }

  if (typeof EventSource === "function") void stream();
  else { onDiagnostic?.("EventSource unsupported; using polling"); void poll(); }
  return stop;
}
