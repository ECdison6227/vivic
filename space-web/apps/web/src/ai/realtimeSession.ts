import { useSyncExternalStore } from "react";
import { RealtimeVoice, type RealtimeSnapshot } from "./realtimeVoice";

/** The page's single realtime voice session (composer button + voice capsule share it). */
let envelopeHandler: ((envelope: unknown) => boolean) | null = null;
export const setRealtimeEnvelopeHandler = (handler: ((envelope: unknown) => boolean) | null) => { envelopeHandler = handler; };
export const realtimeVoice = new RealtimeVoice({ onEnvelope: (envelope) => envelopeHandler ? envelopeHandler(envelope) : false });

export const isRealtimeActive = (s: RealtimeSnapshot) => s.status !== "idle" && s.status !== "error";
export const useRealtimeSnapshot = () => useSyncExternalStore(realtimeVoice.subscribe, realtimeVoice.getSnapshot);
export const useRealtimeActive = () => isRealtimeActive(useRealtimeSnapshot());
