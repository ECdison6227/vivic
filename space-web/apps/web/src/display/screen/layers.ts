import type { BoardAction, DisplayCard } from "../core/board";
import { STAGE_TTL_MS, type DisplayStage } from "../core/connection";

export const RAIL_LIMIT = 5;
export const STAGE_PAGE_SIZE = 4;
export type Layer = "persistent" | "stage";
type Selection = { layer: Layer; id: string };

export interface ScreenState {
  cards: Map<string, DisplayCard>;
  persistent: string[];
  stage: DisplayStage | null;
  selection: Selection | null;
  reading: string | null;
  railAnchor: string | null;
  page: number;
  zoom: 1 | 2;
}

export const initialScreen: ScreenState = {
  cards: new Map(), persistent: [], stage: null, selection: null, reading: null, railAnchor: null, page: 0, zoom: 1,
};

export type ScreenEvent = { type: "card"; card: DisplayCard } | { type: "removed"; id: string }
  | { type: "persistent"; ids: string[] } | { type: "stage"; stage: DisplayStage | null; now: number }
  | { type: "expire"; at: number } | { type: "say"; at: number } | { type: "select"; selection: Selection }
  | { type: "open"; selection: Selection } | { type: "navigate"; action: BoardAction };

function select(state: ScreenState, selection: Selection) {
  return { ...state, selection, railAnchor: selection.layer === "persistent" ? selection.id : state.railAnchor,
    page: selection.layer === "stage" ? Math.max(0, Math.floor((state.stage?.cards.indexOf(selection.id) ?? 0) / STAGE_PAGE_SIZE)) : state.page };
}

function read(state: ScreenState, id: string) {
  const layer = state.stage?.cards.includes(id) ? "stage" : "persistent";
  return { ...select(state, { id, layer }), reading: id };
}

function closeStage(state: ScreenState): ScreenState {
  if (!state.stage) return state;
  const readingStage = state.reading && state.stage.cards.includes(state.reading);
  return { ...state, stage: null, page: 0, reading: readingStage ? null : state.reading,
    selection: state.selection?.layer === "stage" ? null : state.selection };
}

export function reduceScreen(state: ScreenState, event: ScreenEvent): ScreenState {
  switch (event.type) {
    case "card": {
      const { card } = event;
      const cards = new Map(state.cards).set(card.id, card);
      const ids = state.persistent.filter(id => id !== card.id);
      if (card.panel || card.pinned) ids.push(card.id);
      ids.sort((a, b) => Number(cards.get(b)?.panel) - Number(cards.get(a)?.panel)
        || (cards.get(b)?.updatedAt ?? 0) - (cards.get(a)?.updatedAt ?? 0));
      return { ...state, cards, persistent: ids };
    }
    case "removed": {
      const cards = new Map(state.cards);
      cards.delete(event.id);
      return { ...state, cards, persistent: state.persistent.filter(id => id !== event.id),
        stage: state.stage && { ...state.stage, cards: state.stage.cards.filter(id => id !== event.id) },
        selection: state.selection?.id === event.id ? null : state.selection, reading: state.reading === event.id ? null : state.reading };
    }
    case "persistent": {
      const ids = event.ids.filter(id => state.cards.has(id));
      return ids.length === state.persistent.length && ids.every((id, i) => id === state.persistent[i])
        ? state : { ...state, persistent: ids };
    }
    case "stage": {
      const next = event.stage;
      if (!next?.cards.length || next.at + STAGE_TTL_MS <= event.now) return closeStage(state);
      if (state.stage?.messageId === next.messageId && state.stage.cards.join("\n") === next.cards.join("\n")) {
        return state.stage.at === next.at ? state : { ...state, stage: next };
      }
      return { ...state, stage: next, reading: null, page: 0, selection: state.selection?.layer === "persistent" ? state.selection : null };
    }
    case "say":
      if (!state.stage || event.at <= state.stage.at || event.at >= state.stage.at + STAGE_TTL_MS) return state;
      return { ...state, stage: { ...state.stage, at: event.at } };
    case "expire":
      return state.stage?.at === event.at ? closeStage(state) : state;
    case "select": return select(state, event.selection);
    case "open": return { ...select(state, event.selection), reading: event.selection.id };
    case "navigate": {
      const action = event.action;
      switch (action.type) {
        case "state":
          return action.state.mode === "card" && action.state.focus
            ? read({ ...state, zoom: action.state.zoom }, action.state.focus)
            : { ...state, zoom: action.state.zoom, reading: null, selection: null };
        case "focus": return read(state, action.cardId);
        case "board": return { ...state, reading: null };
        case "zoom": return { ...state, zoom: action.level };
        case "next":
        case "prev": {
          const ids = [...new Set([...state.persistent, ...(state.stage?.cards ?? [])])].filter(id => state.cards.has(id));
          if (!ids.length) return state;
          const index = ids.indexOf(state.reading ?? state.selection?.id ?? "");
          const offset = action.type === "next" ? index + 1 : (index < 0 ? -1 : index - 1);
          return read(state, ids[(offset + ids.length) % ids.length]);
        }
        case "page": return { ...state, page: action.page, selection: null, reading: null };
        default: return state;
      }
    }
  }
}

export function screenView(state: ScreenState, glasses: boolean) {
  const records = (ids: string[]) => ids.flatMap(id => state.cards.get(id) ?? []);
  const persistent = records(state.persistent);
  const stage = records(state.stage?.cards ?? []);
  const pageCount = Math.max(1, Math.ceil(stage.length / STAGE_PAGE_SIZE));
  const page = Math.min(state.page, pageCount - 1);
  const stagePage = stage.slice(page * STAGE_PAGE_SIZE, (page + 1) * STAGE_PAGE_SIZE);
  const anchor = persistent.findIndex(card => card.id === state.railAnchor);
  const start = Math.max(0, Math.min(anchor - RAIL_LIMIT + 1, persistent.length - RAIL_LIMIT));
  const rail = persistent.slice(start, start + RAIL_LIMIT);
  const reading = (state.reading && state.cards.get(state.reading)) || (glasses
    ? stagePage[0] ?? persistent.filter(c => c.pinned).sort((a, b) => b.updatedAt - a.updatedAt)[0] : undefined);
  const available = (layer: Layer) => layer === "stage" ? stagePage : rail;
  const selection = state.selection && available(state.selection.layer).some(c => c.id === state.selection!.id) ? state.selection : null;
  const current = selection ?? (rail[0] ? { layer: "persistent" as const, id: rail[0].id }
    : stagePage[0] && { layer: "stage" as const, id: stagePage[0].id });
  return { persistent, rail, stage: stagePage, selection, current, reading, page, pageCount };
}
