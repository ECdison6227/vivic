import { useSyncExternalStore } from "react";

/** single: the user page shows the Space canvas underneath; dual: the canvas lives on another screen (/display). */
export type SpaceMode = "single" | "dual";
const KEY = "vivic.spaceMode";
const listeners = new Set<() => void>();
const read = (): SpaceMode => { try { return localStorage.getItem(KEY) === "dual" ? "dual" : "single"; } catch { return "single"; } };
let current = read();
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
const set = (mode: SpaceMode) => { current = mode; try { localStorage.setItem(KEY, mode); } catch { /* private mode */ } listeners.forEach((l) => l()); };
export const useSpaceMode = () => [useSyncExternalStore(subscribe, () => current), set] as const;
