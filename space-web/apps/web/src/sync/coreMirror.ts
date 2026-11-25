import {
  CoreBlocksSchema,
  isKnownCoreBlock,
  PanelButtonsSchema,
  PanelSourcesSchema,
  RefreshedAtSchema,
  RefreshStatusSchema,
  type CoreBlock,
  type CoreCard,
} from "@vivic/contracts";

type Json = Record<string, any>;

const blockHeight = (b: CoreBlock): number => {
  if (!isKnownCoreBlock(b)) return 0;
  const title = "title" in b && b.title ? 20 : 0;
  switch (b.type) {
    case "sentence": {
      const len = b.runs.reduce((n, run) => n + run.text.length, 0);
      return 24 + Math.ceil(len / 20) * 24 + (b.aside ? 22 : 0);
    }
    case "stats": return 64;
    case "text": return 20 + Math.ceil(b.text.length / 26) * 19;
    case "table": return title + 30 + b.rows.length * 33;
    case "list": return title + (b.items.length
      ? b.items.reduce((h, i) => h + 32 + (i.note ? 16 : 0) + (i.lines?.length ?? 0) * 18 + (i.url ? 16 : 0), 0)
      : b.empty ? 32 : 0);
    case "progress": return title + b.items.length * 34;
    case "countdown":
    case "stages":
    case "links": return title + b.items.length * 30;
    case "mindmap": return title + 16 + Math.max(1, b.root.children?.length ?? 0) * 34
      + (b.root.children ?? []).reduce((h, branch) => h + Math.floor((branch.children?.length ?? 0) / 4) * 26, 0);
  }
};
export const canvasIdForCore = (coreId: string) => `core_${coreId.replace(/[^A-Za-z0-9_-]/g, "_")}`.slice(0, 128);

/** Stage dates are display labels. Countdown and list deadlines keep the server instant. */
export const normalizeCoreDates = (blocks: unknown): unknown => {
  if (!Array.isArray(blocks)) return blocks;
  return blocks.map(block => {
    if (!Array.isArray(block?.items)) return block;
    return { ...block, items: block.items.map((item: Json | null) => {
      const date = item?.date;
      if (!date || !Number.isFinite(date.at) || typeof date.allDay !== "boolean") return item;
      const d = new Date(date.at);
      if (!Number.isFinite(d.getTime())) return item;
      if (block.type === "countdown" || block.type === "list")
        return { ...item, date: { at: date.at, allDay: date.allDay } };
      const pad = (n: number) => String(n).padStart(2, "0");
      const day = `${String(d.getFullYear()).padStart(4, "0")}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
      return { ...item, date: date.allDay ? day : `${day} ${pad(d.getHours())}:${pad(d.getMinutes())}` };
    }) };
  });
};

/** A Core card (validated blocks only) as a canvas record; null when Core sent something we cannot draw. */
export const coreToRecord = (card: Json, now = new Date()): CoreCard | null => {
  const blocks = CoreBlocksSchema.safeParse(normalizeCoreDates(card?.blocks));
  if (!blocks.success || !blocks.data.some(isKnownCoreBlock) || typeof card.id !== "string") return null;
  const stamp = new Date(Number(card.updatedAt) || now.getTime()).toISOString();
  const title = String(card.title ?? "Vivic 卡片").slice(0, 80) || "Vivic 卡片";
  const kind = ["reply", "task", "pinned", "doc"].includes(card.kind) ? card.kind : "reply";
  const sources = PanelSourcesSchema.safeParse(card.sources);
  const buttons = PanelButtonsSchema.safeParse(card.buttons);
  const refreshStatus = RefreshStatusSchema.safeParse(card.refreshStatus);
  const refreshedAt = RefreshedAtSchema.safeParse(card.refreshedAt);
  const checkedAt = RefreshedAtSchema.safeParse(card.refreshCheckedAt);
  const height = Math.min(560, 64 + blocks.data.reduce((h, b) => h + blockHeight(b) + 12, 0));
  return {
    id: canvasIdForCore(card.id), type: "CoreCard", variant: "standard", sources: [],
    layout: { x: 0, y: 0, width: blocks.data.some(b => b.type === "table") ? 480 : 360, height: Math.max(140, height), pinned: false },
    metadata: { createdAt: new Date(Number(card.createdAt) || now.getTime()).toISOString(), updatedAt: stamp, aliases: [title] },
    displayProps: {
      title, kind, blocks: blocks.data,
      ...(card.stale ? { stale: String(card.stale).slice(0, 120) } : {}),
      ...(sources.success ? { sources: sources.data } : {}),
      ...(buttons.success ? { buttons: buttons.data } : {}),
      ...(refreshStatus.success ? { refreshStatus: refreshStatus.data } : {}),
      ...(typeof card.refreshError === "string" && { refreshError: card.refreshError.slice(0, 120) }),
      ...(checkedAt.success ? { refreshCheckedAt: checkedAt.data } : {}),
      ...((card.readonlyChecklist === true || card.refresh) && { readonlyChecklist: true }),
      ...(refreshedAt.success ? { refreshedAt: refreshedAt.data } : {}),
    },
    sourceData: { coreId: card.id, version: Number(card.version) || 0 },
  } as CoreCard;
};

/** Minimal SSE parser: feed text chunks, get complete events back. */
export const sseParser = () => {
  let buffer = "";
  return (chunk: string): { event: string; data: string }[] => {
    buffer = (buffer + chunk).replace(/\r\n/g, "\n");
    const out: { event: string; data: string }[] = [];
    let end: number;
    while ((end = buffer.indexOf("\n\n")) >= 0) {
      const raw = buffer.slice(0, end); buffer = buffer.slice(end + 2);
      let event = "message"; const data: string[] = [];
      for (const line of raw.split("\n")) {
        if (line.startsWith("event:")) event = line.slice(6).trim();
        else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
      }
      if (data.length) out.push({ event, data: data.join("\n") });
    }
    return out;
  };
};

/** No byte (not even Core's 25 s ping) for this long means the stream is dead. */
export const STALL_MS = 60_000;

/**
 * Follow Core's cards: snapshot first when there is no cursor (the stream only carries changes),
 * then the SSE stream; reconnects with backoff. Returns stop().
 */
export const followCoreCards = ({ fetchImpl = fetch, onCard, onRemoved, onSnapshot, since }: {
  fetchImpl?: typeof fetch; onCard: (card: Json) => void; onRemoved: (id: string, version?: number) => void;
  onSnapshot?: () => void; since: { get: () => string | null; set: (v: string) => void };
}) => {
  let stopped = false;
  let closeAttempt: (() => void) | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let backoff = 1000;
  const follow = async () => {
    const controller = new AbortController();
    const { signal } = controller;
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
    closeAttempt = close;
    try {
      if (!since.get()) {
        arm();
        const res = await fetchImpl("/api/core/cards", { signal });
        if (!res.ok || signal.aborted) throw new Error("snapshot");
        arm();
        const snap: Json = await res.json();
        if (signal.aborted) return;
        for (const card of Array.isArray(snap.cards) ? snap.cards : []) onCard(card);
        if (Number.isFinite(Number(snap.version))) since.set(String(snap.version));
        onSnapshot?.();
      }
      if (signal.aborted) return;
      const cursor = since.get();
      arm();
      const res = await fetchImpl(`/api/core/cards/stream${cursor ? `?since=${encodeURIComponent(cursor)}` : ""}`, { signal });
      if (!res.ok || !res.body || signal.aborted) { await res.body?.cancel(); throw new Error("stream"); }
      reader = res.body.getReader();
      const decoder = new TextDecoder(), parse = sseParser();
      let ready = false;
      arm();
      while (!signal.aborted) {
        const { value, done } = await reader.read();
        if (done || signal.aborted) break;
        arm();
        for (const { event, data } of parse(decoder.decode(value, { stream: true }))) {
          let payload: Json;
          try { payload = JSON.parse(data); } catch { continue; }
          if (!payload || typeof payload !== "object") continue;
          if (event === "card") onCard(payload);
          else if (event === "removed" && typeof payload.id === "string") onRemoved(payload.id, payload.version);
          else if (event === "ready") ready = true;
          else continue;
          if (event === "card" || event === "ready") backoff = 1000;
          if (ready && Number.isSafeInteger(payload.version)) since.set(String(payload.version));
        }
      }
    } catch { /* Retry from the last committed cursor. */ }
    finally {
      clearTimeout(watchdog);
      if (reader) {
        await reader.cancel().catch(() => undefined);
        reader.releaseLock();
      }
      closeAttempt = undefined;
      if (!stopped) {
        retry = setTimeout(() => void follow(), backoff);
        backoff = Math.min(backoff * 2, 30_000);
      }
    }
  };
  void follow();
  return () => { stopped = true; clearTimeout(retry); closeAttempt?.(); };
};
