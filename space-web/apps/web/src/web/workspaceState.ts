import type { DisplayStage } from "../display/core/connection";
import { initialScreen, reduceScreen, type ScreenEvent } from "../display/screen/layers";

type StageSource = "history" | "reply" | "click" | "screen";
export type WorkspaceEvent = Exclude<ScreenEvent, { type: "stage" }>
  | { type: "switch-thread"; projectId?: string }
  | { type: "show"; stage: DisplayStage; source: StageSource };
export const stageIdentity = (stage: DisplayStage) => stage.version ?? stage.messageId;
export const initialWorkspace = { ...initialScreen, projectId: undefined as string | undefined, latestAt: 0, latestScreen: "" };

/** The TV expires its stage after ten minutes. The browser keeps its last reply until another card arrives. */
export function workspaceReducer(state: typeof initialWorkspace, event: WorkspaceEvent): typeof initialWorkspace {
  if (event.type === "switch-thread") return {
    ...initialWorkspace, cards: state.cards, persistent: state.persistent, latestScreen: state.latestScreen, projectId: event.projectId,
  };
  if (event.type === "card" && Number(state.cards.get(event.card.id)?.record.sourceData.version) > Number(event.card.record.sourceData.version)) return state;
  if (event.type !== "show") return { ...state, ...reduceScreen(state, event) };
  const { stage, source } = event;
  // The display feed is shared across conversations. Explicit casts still target this screen.
  if (source === "screen" && !stage.version && !stage.messageId.startsWith("cast:")
      && !stage.cards.some(id => state.cards.get(id)?.projectId === state.projectId)) return state;
  if (!stage.cards.length || source === "history") return state;
  if (source !== "click" && stage.at < state.latestAt) return state;
  if (source === "screen" && stageIdentity(stage) === state.latestScreen) return state;
  const next = reduceScreen(state, { type: "stage", stage, now: stage.at });
  return { ...state, ...next, reading: source === "click" ? null : next.reading,
    latestAt: Math.max(state.latestAt, stage.at),
    latestScreen: source === "screen" ? stageIdentity(stage) : state.latestScreen };
}
