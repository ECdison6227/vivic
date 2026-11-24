import { useSyncExternalStore } from "react";
import type { Activity, CoreCard } from "@vivic/contracts";
import { DEFAULT_DISPLAY_PREFERENCES, DisplayPreferencesSchema, type DisplayPreferences } from "@/sync/protocol";

export type VisualStage = "STANDBY" | "AWAKENING" | "WORKSPACE";
export type ThemeMode = "auto" | "light" | "dark";

export interface CardState { record: CoreCard }

export interface SubtitleState {
  id: string;
  text: string;
  durationMs: number;
  shownAt: number;
  priority?: "normal" | "reminder";
}

export interface VivicState {
  stage: VisualStage;
  cards: CardState[];
  focus: { cardId: string } | null;
  subtitle: SubtitleState | null;
  activity: Activity | null;
  ambient: { theme: ThemeMode };
}

const initialState = (): VivicState => ({
  stage: "STANDBY", cards: [], focus: null, subtitle: null, activity: null, ambient: { theme: "auto" },
});

type InternalAction =
  | { type: "activity.set"; activity: VivicState["activity"] }
  | { type: "stage.awakening.complete" }
  | { type: "subtitle.dismiss"; id: string };

function reduceInternal(state: VivicState, action: InternalAction): VivicState {
  switch (action.type) {
    case "activity.set":
      return { ...state, activity: action.activity };
    case "stage.awakening.complete":
      return state.stage === "AWAKENING" ? { ...state, stage: "WORKSPACE" } : state;
    case "subtitle.dismiss":
      return state.subtitle?.id === action.id ? { ...state, subtitle: null } : state;
  }
}

const createCanvasStore = () => {
  let state = initialState();
  let preferences = { ...DEFAULT_DISPLAY_PREFERENCES };
  const applyPreferences = (next: VivicState): VivicState => ({ ...next,
    ambient: { ...next.ambient, theme: preferences.theme },
    subtitle: preferences.subtitles || next.subtitle?.priority === "reminder" ? next.subtitle : null,
  });
  const listeners = new Set<() => void>();
  const emit = () => listeners.forEach((l) => l());

  return {
    getState: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getPreferences: () => preferences,
    setPreferences(raw: DisplayPreferences) {
      const parsed = DisplayPreferencesSchema.safeParse(raw);
      if (!parsed.success) return;
      preferences = parsed.data;
      state = applyPreferences(state);
      emit();
    },
    internal(action: InternalAction) {
      const next = reduceInternal(state, action);
      if (next !== state) {
        state = next;
        emit();
      }
    },
    loadState(next: VivicState) {
      state = applyPreferences(next);
      emit();
    },
    reset() {
      state = initialState();
      emit();
    },
  };
};

export const canvasStore = createCanvasStore();

export const useVivicState = <T,>(selector: (state: VivicState) => T): T =>
  useSyncExternalStore(canvasStore.subscribe, () =>
    selector(canvasStore.getState()),
  );

export const useDisplayPreferences = (): DisplayPreferences =>
  useSyncExternalStore(canvasStore.subscribe, canvasStore.getPreferences);
