import type { ReactNode } from "react";
import { useVivicState, useDisplayPreferences } from "@/state/canvasStore";
import { BackgroundLayer } from "./BackgroundLayer";
import { AwakeningClock } from "./AwakeningClock";
import { OrbLayer } from "./OrbLayer";
import { SubtitleLayer } from "./SubtitleLayer";
import { useResolvedTheme } from "./useResolvedTheme";
import { motion, MotionConfig } from "motion/react";
import { useSystemReducedMotion } from "@/motion/useMotionVisibility";

/**
 * Display layering (bottom → top):
 * z-0  Vivic CloudSeaBackdrop (independent of canvas transforms)
 * z-10 React Flow canvas + cards
 * (no veil: standby shows the same background as the user page)
 * z-30 SmoothUI Siri Orb
 * z-40 transient subtitle
 */
export interface StageOptions {
  renderCanvas: (theme: "light" | "dark") => ReactNode;
  staticBackdrop?: boolean;
  standbyClock?: ReactNode;
  showStandbyCanvas?: boolean;
}

export const StageRoot = ({ renderCanvas, staticBackdrop, standbyClock, showStandbyCanvas }: StageOptions) => {
  const stage = useVivicState((s) => s.stage);
  const reminderAlert = useVivicState((s) => s.subtitle?.priority === "reminder");
  const preferences = useDisplayPreferences();
  const reduced = useSystemReducedMotion() || preferences.reducedMotion;
  const resolvedTheme = useResolvedTheme();

  return (
    <MotionConfig reducedMotion={reduced ? "always" : "user"}><div
      className="fixed inset-0 overflow-hidden"
      style={{ backgroundColor: resolvedTheme === "dark" ? "#0d1626" : "#dfecf8" }}
      data-vivic-stage={stage}
      data-vivic-theme={resolvedTheme}
      data-space-motion={preferences.ambientMotion ?? "subtle"}
      data-reduced-motion={reduced || undefined}
    >
      <BackgroundLayer theme={resolvedTheme} staticBackdrop={staticBackdrop} />
      <motion.div className="vivic-reminder-glow pointer-events-none absolute inset-0 z-[25]"
        aria-hidden="true" data-vivic-reminder-glow={reminderAlert ? "true" : undefined}
        animate={{ opacity: reminderAlert ? 1 : 0 }} transition={{ duration: reduced ? 0 : 0.6 }}
      />
      {(stage === "WORKSPACE" || (showStandbyCanvas && stage === "STANDBY")) && renderCanvas(resolvedTheme)}
      <AwakeningClock standby={standbyClock} />
      <OrbLayer paused={staticBackdrop} />
      <SubtitleLayer />
    </div></MotionConfig>
  );
};
