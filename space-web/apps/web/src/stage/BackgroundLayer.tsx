import { CanvasBackdrop } from "@/components/surface/CanvasBackdrop";
import { paletteFor } from "@/components/atmosphere/palettes";
import { useDisplayPreferences, useVivicState } from "@/state/canvasStore";
import type { SpacePhase } from "@/motion/spaceMotion";
import { useSystemReducedMotion } from "@/motion/useMotionVisibility";

/** Original Vivic cloud-sea backdrop stays outside React Flow and follows display preferences. */
export const BackgroundLayer = ({ theme, staticBackdrop }: { theme: "light" | "dark"; staticBackdrop?: boolean }) => {
  const preferences = useDisplayPreferences();
  const stage = useVivicState(state => state.stage);
  const activity = useVivicState(state => state.activity);
  const focused = useVivicState(state => !!state.focus);
  const reduced = useSystemReducedMotion() || preferences.reducedMotion;
  const phase: SpacePhase = stage === "AWAKENING" ? "awakening"
    : activity ? activity.phase === "listening" ? "listening" : activity.phase === "speaking" ? "speaking" : "thinking"
    : focused ? "focus" : "idle";
  return <CanvasBackdrop theme={theme} palette={paletteFor(theme, preferences)} staticBackdrop={staticBackdrop} paused={reduced || staticBackdrop} layer="background"
    motionMode={preferences.ambientMotion} intensity={preferences.ambientIntensity} phase={phase} />;
};
