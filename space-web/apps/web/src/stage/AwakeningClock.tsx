import { useEffect, useState, type ReactNode } from "react";
import { useReducedMotion } from "motion/react";
import { canvasStore, useVivicState, useDisplayPreferences } from "@/state/canvasStore";

/** How long the stage stays in AWAKENING before the workspace takes over. */
export const AWAKENING_TOTAL_MS = 960;

/**
 * The Display shows the same shared sky background as the user page in every
 * stage — no black standby veil (user request, 2026-10-17). Waking only
 * advances AWAKENING → WORKSPACE after a short beat; the orb and the cards'
 * own transitions provide the motion. Reduced motion advances sooner.
 */
export const AwakeningClock = ({ standby }: { standby?: ReactNode }) => {
  const stage = useVivicState((s) => s.stage);
  const preferences = useDisplayPreferences();
  const reduceMotion = useReducedMotion() || preferences.reducedMotion;
  useEffect(() => {
    if (stage !== "AWAKENING") return;
    const timer = setTimeout(() => canvasStore.internal({ type: "stage.awakening.complete" }), reduceMotion ? 400 : AWAKENING_TOTAL_MS);
    return () => clearTimeout(timer);
  }, [stage, reduceMotion]);
  return stage === "STANDBY" ? standby : null;
};

export function useMinuteClock() {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = setTimeout(() => setNow(new Date()), 60_000 - Date.now() % 60_000);
    return () => clearTimeout(timer);
  }, [now]);
  return now;
}

export function ScreenTime({ now, large = false }: { now: Date; large?: boolean }) {
  const time = String(now.getHours()).padStart(2, "0") + ":" + String(now.getMinutes()).padStart(2, "0");
  const day = now.toLocaleDateString("zh-CN", { month: "long", day: "numeric", weekday: "long" });
  return <div className={large ? "screen-clock large" : "screen-clock"}><time>{time}</time><span>{day}</span></div>;
}
