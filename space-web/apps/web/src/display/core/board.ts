import type { CoreCard } from "@vivic/contracts";
import { coreToRecord } from "@/sync/coreMirror";

export const PAGE_SIZE = 6;
export const PAGE_DURATION_MS = 12_000;
export const TASK_WINDOW_MS = 24 * 60 * 60_000;

export type DisplayCard = {
  id: string;
  pinned: boolean;
  projectId?: string;
  readonlyChecklist?: boolean;
  panel: boolean;
  updatedAt: number;
  checklistVersion?: number;
  task: boolean;
  record: CoreCard;
  expiresAt?: number;
};

export function toDisplayCard(card: Record<string, unknown>): DisplayCard | null {
  if (!card || typeof card.id !== "string" || card.status !== "active") return null;
  const panel = card.id.startsWith("panel:");
  const pinned = card.pinned === true;
  const task = card.kind === "task";


  // Suppress duplicate block headings without losing stable checklist item IDs.
  const blocks = Array.isArray(card.blocks) ? card.blocks.map((block: unknown) => {
    if (!block || typeof block !== "object" || !("title" in block) || block.title !== card.title) return block;
    const { title: _title, ...rest } = block;
    return rest;
  }) : card.blocks;
  const rich = card.data && typeof card.data === "object" && "record" in card.data && card.data.record;
  const updatedAt = Number(card.updatedAt);
  const checklistVersion = card.contentVersion ?? card.version;
  const record = coreToRecord({
    ...card,
    blocks,
    updatedAt: validTimestamp(updatedAt) ? updatedAt : undefined,
    createdAt: validTimestamp(card.createdAt) ? card.createdAt : undefined,
  });
  if (!record) return null;
  const readonlyChecklist = record.displayProps.readonlyChecklist || card.id.startsWith("task:") || Boolean(rich && card.type !== "TodoCard");
  return { id: card.id, ...(readonlyChecklist && { readonlyChecklist }), ...(typeof card.projectId === "string" && { projectId: card.projectId }), pinned, panel, task, updatedAt: validTimestamp(updatedAt) ? updatedAt : 0,
    checklistVersion: typeof checklistVersion === "number" ? checklistVersion : undefined, expiresAt: countdownExpiry(card.blocks), record };
}

/** A countdown-only card leaves the board an hour after its last reminder. */
function countdownExpiry(blocks: unknown): number | undefined {
  if (!Array.isArray(blocks) || !blocks.length) return;
  let latest = -Infinity;
  for (const block of blocks) {
    if (block?.type !== "countdown" || !Array.isArray(block.items) || !block.items.length) return;
    for (const item of block.items) {
      const date = item?.date;
      const at = typeof date === "string" ? Date.parse(date.replace(" ", "T")) : date?.at;
      if (!Number.isFinite(at)) return;
      latest = Math.max(latest, at);
    }
  }
  return latest + 3_600_000;
}

function validTimestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(new Date(value).getTime());
}

export function visibleCards(cards: Iterable<DisplayCard>, now: number): DisplayCard[] {
  return [...cards]
    .filter(card => card.expiresAt === undefined || now <= card.expiresAt)
    .filter(card => card.panel || card.pinned || (card.task && now - card.updatedAt <= TASK_WINDOW_MS))
    .sort((left, right) => Number(right.panel) - Number(left.panel) || right.updatedAt - left.updatedAt);
}

export type DisplayState = { focus: string | null; zoom: 1 | 2; mode: "board" | "card" };
export type DisplayCommand =
  | { type: "focus"; cardId: string }
  | { type: "board" | "next" | "prev" }
  | { type: "zoom"; level: 1 | 2 };
export type BoardAction = DisplayCommand
  | { type: "state"; state: DisplayState }
  | { type: "moveSelection"; direction: "next" | "prev" }
  | { type: "rotate" | "enter" }
  | { type: "page"; page: number };
export type Position = DisplayState & { page: number };
export const initialPosition: Position = { mode: "board", focus: null, zoom: 1, page: 0 };

export function boardView(position: Position, cards: DisplayCard[], glasses: boolean, activeFocus?: DisplayCard) {
  const pageCount = Math.max(1, Math.ceil(cards.length / PAGE_SIZE));
  const focused = cards.find(card => card.id === position.focus) ?? (position.mode === "card" ? activeFocus : undefined);
  const fallback = glasses && !focused
    ? cards.reduce<DisplayCard | undefined>((newest, card) =>
      card.pinned && (!newest || card.updatedAt > newest.updatedAt) ? card : newest, undefined)
    : undefined;
  const current = focused ?? fallback;
  const index = current ? cards.indexOf(current) : -1;
  const page = index >= 0 ? Math.floor(index / PAGE_SIZE) : Math.min(position.page, pageCount - 1);
  const pageCards = cards.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);
  return {
    page,
    pageCount,
    pageCards,
    selected: current ?? (glasses ? undefined : pageCards[0]),
    single: glasses || (position.mode === "card" && focused !== undefined),
  };
}

export function moveBoard(position: Position, action: BoardAction, cards: DisplayCard[], glasses: boolean): Position {
  const view = boardView(position, cards, glasses);
  switch (action.type) {
    case "state":
      return { ...action.state, page: view.page };
    case "focus":
      return { ...position, mode: "card", focus: action.cardId, page: view.page };
    case "board":
      return { ...position, mode: "board", focus: null, page: view.page };
    case "zoom":
      return { ...position, zoom: action.level };
    case "enter":
      return view.selected ? { ...position, mode: "card", focus: view.selected.id, page: view.page } : position;
    case "next":
    case "prev": {
      // Core remembers phone remote commands against the entire sorted board.
      if (!cards.length) return position;
      const index = cards.findIndex(card => card.id === position.focus);
      const next = cycleIndex(index, cards.length, action.type);
      return { ...position, mode: "card", focus: cards[next].id, page: view.page };
    }
    case "moveSelection": {
      if (!view.pageCards.length) return position;
      const current = view.pageCards.findIndex(card => card.id === view.selected?.id);
      const index = cycleIndex(current, view.pageCards.length, action.direction);
      return { ...position, focus: view.pageCards[index].id, page: view.page };
    }
    case "rotate":
      if (view.single || view.pageCount < 2) return position;
      return { ...position, focus: position.mode === "card" ? position.focus : null, page: (view.page + 1) % view.pageCount };
    case "page":
      return { ...position, mode: "board", focus: null, page: action.page };
  }
}

function cycleIndex(current: number, length: number, direction: "next" | "prev"): number {
  if (current < 0) return direction === "next" ? 0 : length - 1;
  return (current + (direction === "next" ? 1 : length - 1)) % length;
}
