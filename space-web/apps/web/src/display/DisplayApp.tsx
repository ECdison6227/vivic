import type { ReactNode } from "react";
import { StageRoot, type StageOptions } from "@/stage/StageRoot";
import { useResolvedTheme } from "@/stage/useResolvedTheme";
import { useSystemReducedMotion } from "@/motion/useMotionVisibility";
import { useDisplayPreferences } from "@/state/canvasStore";
import "@/components/surface/surface.css";
import "./display.css";

/** Shared visual entry for a desktop replica and a directly paired Core screen. */
export function DisplayApp({ children, coreBoard, embedded, screen, ...stage }: StageOptions & {
  children?: ReactNode; coreBoard?: boolean; embedded?: boolean; screen?: boolean;
}) {
  const theme = useResolvedTheme();
  const preferences = useDisplayPreferences();
  const reduced = useSystemReducedMotion() || preferences.reducedMotion;
  return <div className={`vh-surface vivic-display-root${screen ? " space-screen" : ""}`}
    data-appearance={theme} data-reduced-motion={reduced || undefined}
    data-embedded={embedded || undefined} data-core-board={coreBoard || undefined}>
    <StageRoot {...stage} />
    {children}
  </div>;
}
