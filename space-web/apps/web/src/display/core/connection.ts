import { coreUrl } from "./coreUrl";
import { followCoreCards, sseParser, STALL_MS } from "@/sync/coreMirror";
import { toDisplayCard, type BoardAction, type DisplayCard } from "./board";

import type { DisplayDiagnostic } from "./diagnostics";

const CARDS = "/api/core/cards";
const COMMANDS = "/api/display/stream";

export function coreDirectFetch(token: string, fetchImpl: typeof fetch = fetch, onUnauthorized?: () => void, base = ""): typeof fetch {
  return async (input, init) => {
    if (typeof input !== "string" || !/^\/api\/(?:core\/cards(?:\/stream)?|display\/(?:stream|state|stream-token))(?:\?|$)/.test(input)) {
      throw new Error("Unexpected Display API path");
    }
    const url = input.startsWith(CARDS) ? input.replace("/api/core/", "/api/") : input;
    const headers = new Headers(init?.headers);
    headers.set("Authorization", `Bearer ${token}`);
    const response = await fetchImpl(coreUrl(base, url), { ...init, headers, cache: "no-store", redirect: "error" });
    if (response.status === 401 && !init?.signal?.aborted) onUnauthorized?.();
    return response;
  };
}

export function parseRemoteAction(event: string, data: string): BoardAction | null {
  if (event !== "state" && event !== "command") return null;
  let value: Record<string, unknown>;
  try { value = JSON.parse(data); } catch { return null; }
  if (!value || typeof value !== "object") return null;
  if (event === "state") {
    const { focus, mode, zoom } = value;
    if ((focus === null || typeof focus === "string") && (mode === "board" || mode === "card") && (zoom === 1 || zoom === 2)) {
      return { type: "state", state: { focus, mode, zoom } };
    }
    return null;
  }
  const { type, cardId, level } = value;
  switch (type) {
    case "focus": return typeof cardId === "string" && cardId ? { type, cardId } : null;
    case "zoom": return level === 1 || level === 2 ? { type, level } : null;
    case "board":
    case "next":
    case "prev": return { type };
    default: return null;
  }
}

export type DisplayStage = { cards: string[]; messageId: string; at: number; say: string; version?: string };
export const STAGE_TTL_MS = 10 * 60_000;

export function parseStage(value: unknown): DisplayStage | null {
  if (value === null) return null;
  if (!value || typeof value !== "object" || !("cards" in value) || !Array.isArray(value.cards)
      || !value.cards.every(id => typeof id === "string") || !("messageId" in value) || typeof value.messageId !== "string"
      || !("at" in value) || typeof value.at !== "number" || !Number.isSafeInteger(value.at)
      || !("say" in value) || typeof value.say !== "string") throw new Error("Invalid display stage");
  const version = "version" in value && typeof value.version === "string" ? value.version : undefined;
  return { cards: [...new Set<string>(value.cards)], messageId: value.messageId, at: value.at, say: value.say, ...(version ? { version } : {}) };
}

export type DisplaySay = { text: string; at: number };

export function freshCaption(value: unknown, lastAt: number, now: number): DisplaySay | undefined {
  if (!value || typeof value !== "object" || !("text" in value) || typeof value.text !== "string"
      || !value.text.trim() || !("at" in value) || typeof value.at !== "number" || !Number.isSafeInteger(value.at)) return;
  if (value.at <= lastAt || value.at <= now - 8_000 || value.at > now + 8_000) return;
  return { at: value.at, text: Array.from(value.text.trim()).slice(0, 60).join("") };
}

function followDisplayCommands(
  fetchImpl: typeof fetch, onAction: (action: BoardAction) => void, onConnected: (connected: boolean) => void, report?: DisplayDiagnostic, onSay?: (say: DisplaySay) => void,
) {
  let stopped = false;
  let backoff = 1_000;
  let lastSayAt = -1;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let closeConnection: (() => void) | undefined;

  async function connect() {
    const controller = new AbortController();
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    const close = () => {
      controller.abort();
      void reader?.cancel().catch(() => undefined);
    };
    const arm = () => {
      clearTimeout(watchdog);
      watchdog = setTimeout(close, STALL_MS);
    };
    closeConnection = close;
    arm();
    try {
      const response = await fetchImpl(COMMANDS, { signal: controller.signal });
      if (!response.ok) report?.("Legacy command stream failed", response.status);
      if (!response.ok || !response.body || controller.signal.aborted) {
        await response.body?.cancel().catch(() => undefined);
        return;
      }
      arm();
      reader = response.body.getReader();
      const decoder = new TextDecoder();
      const parse = sseParser();
      let ready = false;
      while (!controller.signal.aborted) {
        const { value, done } = await reader.read();
        if (done || controller.signal.aborted) break;
        arm(); // Core pings every 25 seconds, including when the board is idle.
        for (const { event, data } of parse(decoder.decode(value, { stream: true }))) {
          if (event === "ready" && !ready) {
            ready = true;
            backoff = 1_000;
            onConnected(true);
          }
          if (event === "say" && onSay) {
            try {
              const value = freshCaption(JSON.parse(data), lastSayAt, Date.now());
              if (value) { lastSayAt = value.at; onSay(value); }
            } catch { /* Ignore malformed caption without interrupting commands. */ }
          }
          const action = parseRemoteAction(event, data);
          if (action) onAction(action);
        }
      }
    } catch {
      // Network loss follows the same retry path as a closed stream.
    } finally {
      clearTimeout(watchdog);
      if (reader) {
        await reader.cancel().catch(() => undefined);
        reader.releaseLock();
      }
      closeConnection = undefined;
      if (!stopped) {
        report?.("Legacy command stream disconnected; retrying");
        onConnected(false);
        retry = setTimeout(() => void connect(), backoff);
        backoff = Math.min(backoff * 2, 30_000);
      }
    }
  }

  void connect();
  return () => {
    stopped = true;
    clearTimeout(retry);
    closeConnection?.();
  };
}

export type DisplaySession = {
  base?: string;
  token: string;
  fetchImpl?: typeof fetch;
  onSay?: (say: DisplaySay) => void;
  onPersistent?: (ids: string[]) => void;
  onStage?: (stage: DisplayStage | null) => void;
  onDiagnostic?: DisplayDiagnostic;
  onCard: (card: DisplayCard) => void;
  onRemoved: (id: string) => void;
  onAction: (action: BoardAction) => void;
  onConnected: (connected: boolean) => void;
  onUnauthorized: () => void;
};

export function startLegacyDisplaySession({
  base, token, fetchImpl = fetch, onSay, onDiagnostic: optionsReport, onCard, onRemoved, onAction, onConnected, onUnauthorized,
}: DisplaySession): () => void {
  let cursor: string | null = null;
  let stopped = false;
  let stopCards: (() => void) | undefined;
  let stopCommands: (() => void) | undefined;
  let cardsConnected = false;
  let commandsConnected = false;
  const stop = () => {
    stopped = true;
    stopCards?.();
    stopCommands?.();
  };
  const directFetch = coreDirectFetch(token, fetchImpl, () => {
    if (stopped) return;
    stop();
    onUnauthorized();
  }, base);

  // Keep followCoreCards responsible for snapshots, cursors, and reconnecting. Only observe its stream lifetime.
  const cardFetch: typeof fetch = async (input, init) => {
    const setConnected = (value: boolean) => {
      if (stopped || cardsConnected === value) return;
      cardsConnected = value;
      onConnected(value && commandsConnected);
    };
    try {
      const response = await directFetch(input, init);
      if (!response.ok) optionsReport?.("Legacy card connection failed", response.status);
      if (!String(input).startsWith(`${CARDS}/stream`)) return response;
      if (!response.ok || !response.body || stopped) {
        setConnected(false);
        return response;
      }
      const stream = new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          setConnected(true);
          controller.enqueue(chunk);
        },
      });
      const disconnected = () => setConnected(false);
      void response.body.pipeTo(stream.writable).then(disconnected, disconnected);
      return new Response(stream.readable, { status: response.status, headers: response.headers });
    } catch (error) {
      setConnected(false);
      throw error;
    }
  };
  let hasSnapshot = false;
  let pending: BoardAction[] = [];
  const remoteAction = (action: BoardAction) => {
    if (hasSnapshot) { onAction(action); return; }
    // An absolute state supersedes all older commands, including queued moves.
    if (action.type === "state") pending = [];
    if (pending.length || action.type === "next" || action.type === "prev") pending.push(action);
    else onAction(action);
  };
  stopCards = followCoreCards({
    fetchImpl: cardFetch,
    since: { get: () => cursor, set: version => { cursor = version; } },
    onRemoved,
    onSnapshot() {
      hasSnapshot = true;
      for (const action of pending) onAction(action);
      pending = [];
    },
    onCard(raw) {
      if (stopped || typeof raw?.id !== "string") return;
      const card = toDisplayCard(raw);
      if (card) onCard(card);
      else onRemoved(raw.id);
    },
  });
  stopCommands = followDisplayCommands(directFetch, remoteAction, connected => {
    if (stopped || commandsConnected === connected) return;
    commandsConnected = connected;
    onConnected(connected && cardsConnected);
  }, optionsReport, onSay);
  return stop;
}
