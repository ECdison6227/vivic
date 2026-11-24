export type TtsProvider = "stepfun" | "none";
interface VoiceConfiguration { tts: TtsProvider }
const key = "vivic.voice.providers.v1";
const defaults: VoiceConfiguration = { tts: "stepfun" };
let state: VoiceConfiguration = { ...defaults };
try {
  const value: unknown = JSON.parse(localStorage.getItem(key) ?? "null");
  if (value && typeof value === "object" && "tts" in value && (value.tts === "stepfun" || value.tts === "none")) {
    state.tts = value.tts;
  }
} catch { /* Preferences remain available for this tab. */ }
const listeners = new Set<() => void>();
export const getVoiceConfiguration = () => state;
export const subscribeVoiceConfiguration = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
export const resetVoiceConfiguration = () => {
  window.dispatchEvent(new Event("vivic:voice-config-change"));
  localStorage.removeItem(key);
  state = { ...defaults };
  listeners.forEach(listener => listener());
};
export const setVoiceConfiguration = (patch: Partial<VoiceConfiguration>) => {
  if (patch.tts !== undefined && patch.tts !== "stepfun" && patch.tts !== "none") return;
  window.dispatchEvent(new Event("vivic:voice-config-change"));
  state = { tts: patch.tts ?? state.tts };
  try { localStorage.setItem(key, JSON.stringify(state)); } catch { /* Nonessential preference storage. */ }
  listeners.forEach(listener => listener());
};
