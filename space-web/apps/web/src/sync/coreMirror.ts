/**
 * Vivic Core 卡片同步（第二阶段，服务端开关 VIVIC_CORE_CARDS=on 时才启动）
 *
 * - 双写：当前画布上的卡有新增或改动，写进 Core（手机首页能看到）；卡从画布上消失，在 Core 里归档（可找回）。
 * - 订阅：Core 里别处产生的卡（手机固定的、电脑办完事的结果）以 CoreCard 出现在画布上，Core 改了画布跟着改。
 * 只在控制页的 owner 上运行，令牌留在本地服务里，这里只调 /api/core/*。
 */
import type { CardRecord, CoreBlock, CoreCard, TodoCard } from "@/contracts";
import { CardRecordSchema, CoreBlocksSchema, coreTodoIds, coreTodoTitle } from "@/contracts";
import type { ControlHost } from "./controlHost";
import type { CanvasStore } from "@/state/canvasStore";

type Json = Record<string, any>;
const DEBOUNCE_MS = 800;
const SEEN_KEY = "vivic.coreMirror.seen";
const TRASH_KEY = "vivic.coreMirror.trashed";
/** A Core card newer than this shows up on the canvas even when it is not pinned (fresh task results). */
const FRESH_MS = 10 * 60_000;

// ---------------------------------------------------------------- pure parts

/** Cards to write / archive given what was last mirrored for this canvas. CoreCards are views of Core, never echoed. */
export const diffForMirror = (seen: Record<string, string>, cards: CardRecord[]) => {
  const upserts: CardRecord[] = [], next: Record<string, string> = {};
  for (const card of cards) {
    // Cards drawn from Core are views of it; "local:" cards (Connect packs) were made here and still need writing.
    if (card.type === "CoreCard" && !card.sourceData.coreId.startsWith("local:")) continue;
    next[card.id] = card.metadata.updatedAt;
    if (seen[card.id] !== card.metadata.updatedAt) upserts.push(card);
  }
  const removals = Object.keys(seen).filter(id => !(id in next));
  return { upserts, removals, next };
};

const blockHeight = (b: CoreBlock): number => {
  const title = "title" in b && b.title ? 20 : 0;
  switch (b.type) {
    case "stats": return 64;
    case "text": return 20 + Math.ceil(b.text.length / 26) * 19;
    case "table": return title + 30 + b.rows.length * 33;
    case "list": return title + b.items.reduce((h, i) => h + (i.note ? 48 : 32), 0);
    case "progress": return title + b.items.length * 34;
    case "mindmap": return title + 16 + Math.max(1, b.root.children?.length ?? 0) * 34
      + (b.root.children ?? []).reduce((h, branch) => h + Math.floor((branch.children?.length ?? 0) / 4) * 26, 0);
    default: return title + b.items.length * 30;
  }
};

/** Should this Core card be on the canvas at all? */
export const wantsCanvas = (card: Json, now = Date.now()) =>
  card?.status === "active" && !String(card?.origin?.ref ?? "").startsWith("space:")
  && (card.pinned === true || card.kind === "task" || now - Number(card.updatedAt ?? 0) < FRESH_MS);

/** A Space card the user deleted elsewhere (phone trash): its id on this canvas, else null. */
export const deletedElsewhere = (card: Json, canvasId: string): string | null => {
  const ref = String(card?.origin?.ref ?? ""), prefix = `space:${canvasId}:`;
  return card?.status === "deleted" && ref.startsWith(prefix) ? ref.slice(prefix.length) || null : null;
};

// JSON object key order can differ between the Core snapshot and a local record.
const equalProps = (a: unknown, b: unknown): boolean => {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object" || Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(k =>
    Object.hasOwn(b, k) && equalProps((a as Json)[k], (b as Json)[k]));
};

function originalTodoId(id: unknown, aliases: unknown): unknown {
  if (typeof id === "string" && aliases && typeof aliases === "object" && Object.hasOwn(aliases, id)) {
    const original: unknown = (aliases as Json)[id];
    if (typeof original === "string" && original.length > 0 && original.length <= 128) return original;
  }
  return id;
}

function mergeTodoChecks(local: TodoCard, blocks: unknown, richItems: unknown, aliases: unknown): TodoCard["displayProps"] | null {
  const listItems: Json[] = Array.isArray(blocks) ? blocks.flatMap(block =>
    block?.type === "list" && !block.ordered && Array.isArray(block.items) ? block.items : []) : [];
  const rich: Json[] = Array.isArray(richItems) ? richItems.filter(row => typeof row?.text === "string" && row.text.trim()) : [];
  const rows = listItems.length ? listItems : rich;
  const localRows = local.displayProps.items.filter(row => row.text.trim());
  const titleOf = (row: Json) => coreTodoTitle(row.text);
  const aligned = rows.every((row, i) => !!row && i < localRows.length &&
    (listItems.length ? row.title : titleOf(row)) === titleOf(localRows[i]));
  const doneById = new Map<string, boolean>();
  const ambiguous = new Set<string>();
  const ids = coreTodoIds(local.displayProps.items);
  rows.forEach((row, index) => {
    if (typeof row?.done !== "boolean") return;
    let id = row.id;
    const generatedId = Array.isArray(richItems) && typeof id === "string" &&
      /^check_[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id) && !localRows.some(item => item.id === id || ids.get(item.id) === id);
    if (id === undefined || generatedId) {
      id = undefined;
      const title = listItems.length ? row.title : titleOf(row);
      const matches = rich.filter(item => titleOf(item) === title);
      if (matches.length === 1) id = matches[0].id;
      if (id === undefined && aligned && localRows.filter(item => titleOf(item) === title).length === 1) id = localRows[index].id;
    }
    id = originalTodoId(id, aliases);
    if (typeof id !== "string") return;
    if (doneById.has(id)) ambiguous.add(id);
    doneById.set(id, row.done);
  });
  let changed = false;
  const items = local.displayProps.items.map(item => {
    const key = doneById.has(item.id) ? item.id : ids.get(item.id)!;
    if (ambiguous.has(key) || localRows.filter(row => row.id === item.id).length !== 1) return item;
    const done = doneById.get(key);
    if (done === undefined || done === item.done) return item;
    changed = true;
    return { ...item, done };
  });
  return changed ? { ...local.displayProps, items } : null;
}

/**
 * A Space card of this canvas changed on Core by someone else (phone ticked a todo):
 * the display props to merge in, or null when nothing differs / it is not ours.
 */
export const remoteSpaceEdit = (card: Json, canvasId: string, local: CardRecord | undefined): { cardId: string; displayProps: Json } | null => {
  const ref = String(card?.origin?.ref ?? ""), prefix = `space:${canvasId}:`;
  if (card?.status !== "active" || !local || ref !== `${prefix}${local.id}`) return null;
  const remote = card?.data?.record;
  const sameRecord = remote && typeof remote === "object" && remote.type === local.type && remote.id === local.id;
  if (local.type === "TodoCard") {
    const displayProps = mergeTodoChecks(local, card.blocks, sameRecord ? remote.displayProps?.items : undefined, sameRecord ? card.data?.todoItemIds : undefined);
    return displayProps ? { cardId: local.id, displayProps } : null;
  }
  if (!sameRecord) return null;
  if (equalProps(remote.displayProps, local.displayProps)) return null;
  return { cardId: local.id, displayProps: remote.displayProps as Json };
};

/** Home panels collapsed on this computer: hidden from the canvas only, never archived in Core (Core refuses that). */
export const HIDDEN_KEY = "vivic.coreMirror.hidden";
export const hiddenCoreIds = (): Set<string> => {
  try { const v = JSON.parse(localStorage.getItem(HIDDEN_KEY) ?? "[]"); return new Set(Array.isArray(v) ? v.filter(x => typeof x === "string") : []); }
  catch { return new Set(); }
};
export const hideCoreCardLocally = (coreId: string) => {
  const ids = hiddenCoreIds(); ids.add(coreId);
  try { localStorage.setItem(HIDDEN_KEY, JSON.stringify([...ids].slice(-500))); } catch { /* storage unavailable */ }
};
/** Panels collapse locally; every other Core card is archived in Core. */
export const collapsesLocally = (coreId: string) => coreId.startsWith("panel:");

export const canvasIdForCore = (coreId: string) => `core_${coreId.replace(/[^A-Za-z0-9_-]/g, "_")}`.slice(0, 128);

/** Core returns epoch dates in blocks; the canvas contract uses local calendar strings. */
export const normalizeCoreDates = (blocks: unknown): unknown => {
  if (!Array.isArray(blocks)) return blocks;
  return blocks.map(block => {
    if (!Array.isArray(block?.items)) return block;
    return { ...block, items: block.items.map((item: Json | null) => {
      const date = item?.date;
      if (!date || !Number.isFinite(date.at) || typeof date.allDay !== "boolean") return item;
      const d = new Date(date.at);
      if (!Number.isFinite(d.getTime())) return item;
      const pad = (n: number) => String(n).padStart(2, "0");
      const day = `${String(d.getFullYear()).padStart(4, "0")}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
      return { ...item, date: date.allDay ? day : `${day} ${pad(d.getHours())}:${pad(d.getMinutes())}` };
    }) };
  });
};

const rid = (kind: "edit" | "restore" | "del" | "card" | "rm", ...parts: unknown[]) => {
  let hash = 2166136261;
  const input = JSON.stringify(parts);
  for (let i = 0; i < input.length; i++) hash = Math.imul(hash ^ input.charCodeAt(i), 16777619);
  return `core_${kind}_${(hash >>> 0).toString(36)}`;
};

/** A Core card (validated blocks only) as a canvas record; null when Core sent something we cannot draw. */
export const coreToRecord = (card: Json, now = new Date()): CoreCard | null => {
  const blocks = CoreBlocksSchema.safeParse(normalizeCoreDates(card?.blocks));
  if (!blocks.success || typeof card.id !== "string") return null;
  const stamp = new Date(Number(card.updatedAt) || now.getTime()).toISOString();
  const title = String(card.title ?? "Vivic 卡片").slice(0, 80) || "Vivic 卡片";
  const kind = ["reply", "task", "pinned", "doc"].includes(card.kind) ? card.kind : "reply";
  const height = Math.min(560, 64 + blocks.data.reduce((h, b) => h + blockHeight(b) + 12, 0));
  return {
    id: canvasIdForCore(card.id), type: "CoreCard", variant: "standard", sources: [],
    layout: { x: 0, y: 0, width: blocks.data.some(b => b.type === "table") ? 480 : 360, height: Math.max(140, height), pinned: false },
    metadata: { createdAt: new Date(Number(card.createdAt) || now.getTime()).toISOString(), updatedAt: stamp, aliases: [title] },
    displayProps: { title, kind, blocks: blocks.data, ...(card.stale ? { stale: String(card.stale).slice(0, 120) } : {}) },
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

// ---------------------------------------------------------------- runtime

/**
 * Follow Core's cards: snapshot first when there is no cursor (the stream only carries changes),
 * then the SSE stream; reconnects with backoff. Returns stop().
 */
/** Every Core card the stream delivers, for UI caches that mirror Core state (pin/save buttons). */
export const CORE_CARD_EVENT = "vivic:core-card";
const announceCoreCard = (card: Json) => {
  if (typeof window !== "undefined" && typeof window.dispatchEvent === "function" && typeof CustomEvent === "function") {
    window.dispatchEvent(new CustomEvent(CORE_CARD_EVENT, { detail: card }));
  }
};

/** No byte (not even Core's 25 s ping) for this long means the stream is dead. */
export const STALL_MS = 60_000;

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
        for (const card of Array.isArray(snap.cards) ? snap.cards : []) { onCard(card); announceCoreCard(card); }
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
          if (event === "card") { onCard(payload); announceCoreCard(payload); }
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

/**
 * Read-only board for Vivic Display (TV / glasses): /display?source=core.
 * No owner page needed; shows what the phone home screen pins, plus running tasks and fresh results.
 * Space cards mirrored into Core come back with their full record, so they keep their rich look.
 */
export const startCoreBoard = (store: CanvasStore, fetchImpl: typeof fetch = fetch) => {
  let cursor: string | null = null, n = 0;
  const send = (actions: unknown[]) => store.dispatch({ schemaVersion: "0.6", requestId: `board_${++n}`, canvasId: "core-board", actions });
  send([{ type: "stage.awaken" }]);
  const present = (id: string) => store.getState().cards.some(c => c.record.id === id && !c.exitingRequestId);
  const boardRecord = (card: Json): CardRecord | null => {
    const rich = card?.data?.record;
    if (String(card?.origin?.ref ?? "").startsWith("space:") && rich && typeof rich === "object") {
      const displayProps = rich.type === "CoreCard"
        ? { ...rich.displayProps, blocks: normalizeCoreDates(rich.displayProps?.blocks) } : rich.displayProps;
      const parsed = CardRecordSchema.safeParse({ ...rich, displayProps, id: canvasIdForCore(String(card.id)), layout: { ...rich.layout, x: 0, y: 0, pinned: false, surface: undefined } });
      if (parsed.success) return parsed.data;
    }
    return coreToRecord(card);
  };
  const onCard = (card: Json) => {
    const id = canvasIdForCore(String(card?.id ?? ""));
    const show = card?.status === "active" && (card.pinned === true || card.kind === "task" || Date.now() - Number(card.updatedAt ?? 0) < FRESH_MS);
    if (!show) { if (present(id)) send([{ type: "card.delete", targetId: id }]); return; }
    const record = boardRecord(card);
    if (!record) return;
    send(present(id) ? [{ type: "card.update", targetId: id, displayProps: record.displayProps as Json, sourceData: record.sourceData as Json }] : [{ type: "card.create", card: record }]);
  };
  const onRemoved = (coreId: string) => { const id = canvasIdForCore(coreId); if (present(id)) send([{ type: "card.delete", targetId: id }]); };
  return followCoreCards({ fetchImpl, onCard, onRemoved, since: { get: () => cursor, set: v => { cursor = v; } } });
};

const readJson = <T,>(key: string, fallback: T): T => {
  try { return JSON.parse(localStorage.getItem(key) ?? "") as T; } catch { return fallback; }
};
const writeJson = (key: string, value: unknown) => { try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* quota: re-sync next time */ } };

export interface CoreMirrorDeps { host: ControlHost; store: CanvasStore; fetchImpl?: typeof fetch }

/** One owner and one canvas for the entire lifetime of this subscription. */
const mirrorCanvas = ({ host, store, fetchImpl = fetch }: CoreMirrorDeps, canvasId: string, remoteTouched: Set<string>) => {
  const controller = new AbortController();
  const active = () => !controller.signal.aborted && host.getSnapshot().ownerMode === "owner"
    && host.getSnapshot().ready && host.getSnapshot().activeCanvasId === canvasId;
  type Seen = Record<string, Record<string, string>>;
  const revisions = readJson<Seen>(SEEN_KEY, {})[canvasId] ?? {};
  const trash = readJson<Record<string, true>>(TRASH_KEY, {});
  const trashKey = (id: string) => `${canvasId}:${id}`;
  const recordFor = (id: string) => store.getState().cards.find(c => c.record.id === id && !c.exitingRequestId)?.record;
  const mark = (id: string, stamp?: string) => {
    const latest = readJson<Seen>(SEEN_KEY, {});
    const saved = latest[canvasId] ??= {};
    if (stamp === undefined) { delete revisions[id]; delete saved[id]; }
    else { revisions[id] = stamp; saved[id] = stamp; }
    writeJson(SEEN_KEY, latest);
  };
  const send = (id: string, method: "POST" | "PUT", body: unknown) => {
    const path = `/api/core/space-cards/${encodeURIComponent(canvasId)}/${encodeURIComponent(id)}`;
    return fetchImpl(method === "POST" ? path + "/remove" : path, {
      method, signal: controller.signal, headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    }).then(r => r.ok).catch(() => false);
  };
  let ready = false, running = false, again = false, retrying = false, backoff = 2000;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function schedule() {
    if (!ready || !active() || retrying) return;
    if (running) { again = true; return; }
    clearTimeout(timer);
    timer = setTimeout(() => void flush(), DEBOUNCE_MS);
  }
  async function flush() {
    if (!active()) return;
    running = true;
    again = false;
    let failed = false;
    try {
      const cards = store.getState().cards.filter(c => !c.exitingRequestId).map(c => c.record);
      const previous = { ...revisions };
      const { upserts, removals } = diffForMirror(previous, cards);
      for (const card of upserts) {
        if (!active()) return;
        const id = card.id, current = recordFor(id);
        if (trash[trashKey(id)]) continue;
        if (!current || current.metadata.updatedAt !== card.metadata.updatedAt || revisions[id] !== previous[id]) { again = true; continue; }
        const force = remoteTouched.delete(id);
        if (!await send(id, "PUT", { record: current, ...(force ? { force } : {}) })) {
          if (force) remoteTouched.add(id);
          failed = true;
        } else if (active() && !trash[trashKey(id)] && revisions[id] === previous[id]) {
          mark(id, current.metadata.updatedAt);
        }
      }
      for (const id of removals) {
        if (!active()) return;
        if (trash[trashKey(id)] || revisions[id] !== previous[id]) continue;
        if (recordFor(id)) { again = true; continue; }
        if (!await send(id, "POST", { mode: "archive" })) failed = true;
        else if (active() && revisions[id] === previous[id]) mark(id);
      }
    } finally {
      running = false;
      if (active()) {
        if (failed) {
          retrying = true;
          timer = setTimeout(() => { retrying = false; void flush(); }, backoff);
          backoff = Math.min(backoff * 2, 60_000);
        } else {
          backoff = 2000;
          if (again) schedule();
        }
      }
    }
  }

  const spaceRefs = new Map<string, string>();
  const dropSpaceCard = (id: string, coreId: string, version?: number) => {
    trash[trashKey(id)] = true;
    writeJson(TRASH_KEY, trash);
    mark(id);
    if (recordFor(id)) host.dispatch({ schemaVersion: "0.6", requestId: rid("del", canvasId, coreId, version ?? Date.now()), canvasId,
      actions: [{ type: "card.delete", targetId: id }] });
  };
  const apply = (card: Json) => {
    if (!active()) return;
    const prefix = `space:${canvasId}:`;
    if (typeof card.origin?.ref === "string" && card.origin.ref.startsWith(prefix)) {
      const id: string = card.origin.ref.slice(prefix.length);
      spaceRefs.set(card.id, id);
      const deleted = deletedElsewhere(card, canvasId);
      if (deleted) { dropSpaceCard(deleted, card.id, card.version); return; }
      const local = recordFor(id);
      if (!local && card.status === "active" && trash[trashKey(id)]) {
        const rich = card.data?.record;
        const displayProps = rich?.displayProps;
        const originals = card.data?.todoItemIds;
        const restoreIds = rich?.type === "TodoCard" && originals && Array.isArray(displayProps?.items);
        const parsed = CardRecordSchema.safeParse({ ...rich, layout: { ...rich?.layout, x: 0, y: 0 },
          displayProps: restoreIds ? { ...displayProps, items: displayProps.items.map((item: Json | null) =>
            ({ ...item, id: originalTodoId(item?.id, originals) })) } : displayProps });
        if (!parsed.success || parsed.data.id !== id) return;
        host.dispatch({ schemaVersion: "0.6", requestId: rid("restore", canvasId, card.id, card.version), canvasId,
          actions: [{ type: "card.create", card: parsed.data }] });
        const restored = recordFor(id);
        if (restored) {
          delete trash[trashKey(id)];
          writeJson(TRASH_KEY, trash);
          remoteTouched.add(id);
          mark(id, restored.metadata.updatedAt);
        }
        return;
      }
      if (!local || revisions[id] !== local.metadata.updatedAt) return;
      const edit = remoteSpaceEdit(card, canvasId, local);
      if (!edit) return;
      const result = host.dispatch({ schemaVersion: "0.6", requestId: rid("edit", canvasId, card.id, card.version), canvasId,
        actions: [{ type: "card.update", targetId: id, displayProps: edit.displayProps }] });
      const after = recordFor(id);
      if (result.ok && !result.deduplicated && after) { remoteTouched.add(id); mark(id, after.metadata.updatedAt); }
      return;
    }
    const id = canvasIdForCore(String(card.id));
    const existing = recordFor(id);
    const requestId = rid("card", canvasId, card.id, card.version);
    if (!wantsCanvas(card) || hiddenCoreIds().has(String(card.id))) {
      if (existing && (card.status !== "active" || hiddenCoreIds().has(String(card.id)))) host.dispatch({ schemaVersion: "0.6", requestId, canvasId, actions: [{ type: "card.delete", targetId: id }] });
      return;
    }
    const record = coreToRecord(card);
    if (!record) return;
    if (!existing) host.dispatch({ schemaVersion: "0.6", requestId, canvasId, actions: [{ type: "card.create", card: record }] });
    else if (existing.type === "CoreCard" && existing.sourceData.version !== record.sourceData.version) {
      host.dispatch({ schemaVersion: "0.6", requestId, canvasId, actions: [{ type: "card.update", targetId: id,
        displayProps: { ...record.displayProps, stale: record.displayProps.stale }, sourceData: record.sourceData }] });
    }
  };
  const removeById = (coreId: string, version?: number) => {
    if (!active()) return;
    const gone = spaceRefs.get(coreId);
    if (gone) { dropSpaceCard(gone, coreId, version); return; }
    const id = canvasIdForCore(coreId);
    if (recordFor(id)) host.dispatch({ schemaVersion: "0.6", requestId: rid("rm", canvasId, coreId, version ?? Date.now()), canvasId,
      actions: [{ type: "card.delete", targetId: id }] });
  };
  // The Display window hides a panel through localStorage; take it off this canvas right away.
  const onStorage = (event: StorageEvent) => {
    if (event.key !== HIDDEN_KEY || !active()) return;
    for (const coreId of hiddenCoreIds()) {
      const id = canvasIdForCore(coreId);
      if (recordFor(id)) host.dispatch({ schemaVersion: "0.6", requestId: rid("rm", canvasId, coreId, "hidden", Date.now()), canvasId, actions: [{ type: "card.delete", targetId: id }] });
    }
  };
  if (typeof window !== "undefined") window.addEventListener("storage", onStorage);
  let cursor: string | null = null;
  const unsub = store.subscribe(schedule);
  const stopStream = followCoreCards({ fetchImpl, onCard: apply, onRemoved: removeById,
    onSnapshot: () => { ready = true; schedule(); }, since: { get: () => cursor, set: v => { cursor = v; } } });
  return () => { controller.abort(); stopStream(); unsub(); clearTimeout(timer); if (typeof window !== "undefined") window.removeEventListener("storage", onStorage); };
};

export const startCoreMirror = async (deps: CoreMirrorDeps): Promise<(() => void) | null> => {
  const { host, fetchImpl = fetch } = deps;
  const touched = new Map<string, Set<string>>();
  let canvasId: string | null = null, ownerId: string | null = null, enabled: boolean | undefined;
  let endSession: (() => void) | undefined;
  const refresh = async () => {
    const snapshot = host.getSnapshot();
    const next = snapshot.ready && snapshot.ownerMode === "owner" ? snapshot.activeCanvasId : null;
    const owner = next ? snapshot.ownerId : null;
    if (next === canvasId && owner === ownerId) return;
    endSession?.();
    canvasId = next;
    ownerId = owner;
    if (!next) return;
    const controller = new AbortController();
    let stopMirror: (() => void) | undefined, timer: ReturnType<typeof setTimeout> | undefined;
    endSession = () => { controller.abort(); clearTimeout(timer); stopMirror?.(); };
    let backoff = 2000;
    const start = async () => {
      if (enabled === undefined) {
        try {
          const res = await fetchImpl("/api/core/status", { signal: controller.signal });
          if (!res.ok) throw new Error("status");
          const status = await res.json();
          if (controller.signal.aborted) return;
          if (typeof status?.cards !== "boolean") throw new Error("status");
          enabled = status.cards;
        } catch {
          if (!controller.signal.aborted) {
            timer = setTimeout(() => void start(), backoff);
            backoff = Math.min(backoff * 2, 60_000);
          }
          return;
        }
      }
      if (!enabled) { stop(); return; }
      try { localStorage.removeItem("vivic.coreMirror.since"); } catch { /* storage unavailable */ }
      const remoteTouched = touched.get(next) ?? new Set<string>();
      touched.set(next, remoteTouched);
      stopMirror = mirrorCanvas(deps, next, remoteTouched);
    };
    await start();
  };
  const unsubscribe = host.subscribe(() => void refresh());
  const stop = () => { unsubscribe(); endSession?.(); };
  await refresh();
  return enabled === false ? null : stop;
};
