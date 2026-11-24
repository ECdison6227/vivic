import type { ReactNode } from "react";
import { StageRoot, type StageOptions } from "@/stage/StageRoot";
import { useResolvedTheme } from "@/stage/useResolvedTheme";
import { useSystemReducedMotion } from "@/motion/useMotionVisibility";
import { useDisplayPreferences } from "@/state/canvasStore";
import "@/components/surface/surface.css";

export function DisplayApp({ children, ...stage }: StageOptions & {
  children?: ReactNode;
}) {
  const theme = useResolvedTheme();
  const preferences = useDisplayPreferences();
  const reduced = useSystemReducedMotion() || preferences.reducedMotion;
  return <div className="vh-surface vivic-display-root space-screen"
    data-appearance={theme} data-reduced-motion={reduced || undefined}>
    <StageRoot {...stage} />
    {children}
  </div>;
}
