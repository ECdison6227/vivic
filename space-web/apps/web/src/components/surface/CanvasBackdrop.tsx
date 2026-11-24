import type { PaletteId } from "@/components/atmosphere/palettes";
import { useEffect, useState, type CSSProperties } from "react";
import { ambientMode, ambientStrength, SPACE_FEEDBACK_EVENT, type AmbientMotion, type SpaceFeedback, type SpacePhase } from "@/motion/spaceMotion";
import { useMotionVisibility, useSystemReducedMotion } from "@/motion/useMotionVisibility";
import { CloudSeaBackdrop, type CloudSeaPeriod, type CloudSeaTheme } from "./CloudSeaBackdrop";
import "./space-light.css";

/** Vivic cloud-sea backdrop with spaceMotion phase and operation feedback layers. */
export function CanvasBackdrop({
  theme,
  palette,
  paused = false,
  staticBackdrop = false,
  className = "absolute inset-0",
  layer,
  motionMode = "subtle",
  intensity = 0.55,
  phase = "idle",
  now,
  scene,
}: {
  theme: CloudSeaTheme;
  palette: PaletteId;
  paused?: boolean;
  staticBackdrop?: boolean;
  className?: string;
  layer?: string;
  motionMode?: AmbientMotion;
  intensity?: number;
  phase?: SpacePhase;
  now?: Date;
  scene?: CloudSeaPeriod;
}) {
  const { ref, visible } = useMotionVisibility<HTMLDivElement>();
  const systemReduced = useSystemReducedMotion();
  const reduced = paused || Boolean(systemReduced) || staticBackdrop;
  const mode = ambientMode(motionMode);
  const strength = ambientStrength(intensity);
  const running = !reduced && visible && mode !== "off" && strength > 0;
  const [feedback, setFeedback] = useState<(SpaceFeedback & { sequence: number }) | null>(null);

  useEffect(() => {
    if (!running) { setFeedback(null); return; }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onFeedback = (event: Event) => {
      const detail = (event as CustomEvent<SpaceFeedback>).detail;
      if (!detail || !["saved", "transfer", "arrange", "undo", "redo"].includes(detail.kind)) return;
      clearTimeout(timer);
      setFeedback(previous => ({ ...detail, sequence: (previous?.sequence ?? 0) + 1 }));
      timer = setTimeout(() => setFeedback(null), 1400);
    };
    window.addEventListener(SPACE_FEEDBACK_EVENT, onFeedback);
    return () => { clearTimeout(timer); window.removeEventListener(SPACE_FEEDBACK_EVENT, onFeedback); };
  }, [running]);

  const style = {
    "--space-light-strength": strength,
  } as CSSProperties;

  return (
    <div
      ref={ref}
      className={`surface-canvas-backdrop pointer-events-none overflow-hidden ${className}`}
      aria-hidden="true"
      style={style}
      data-vivic-layer={layer}
      data-vivic-atmosphere={palette}
      data-vivic-atmosphere-theme={theme}
      data-reduced-motion={reduced || undefined}
      data-space-motion={mode}
      data-space-phase={phase}
      data-space-running={running}
    >
      <CloudSeaBackdrop
        theme={theme}
        paused={paused}
        staticBackdrop={staticBackdrop}
        motionMode={mode}
        intensity={strength}
        now={now}
        scene={scene}
      />
      <div className="surface-space-focus" />
      <div className="surface-space-activity" />
      {feedback && running && <div key={feedback.sequence} className="surface-space-receipt" data-space-receipt={feedback.kind} />}
    </div>
  );
}
