import { useCallback, useEffect, useState, useSyncExternalStore, type CSSProperties } from "react";
import { ambientMode, ambientStrength, type AmbientMotion } from "@/motion/spaceMotion";
import { useMotionVisibility, useSystemReducedMotion } from "@/motion/useMotionVisibility";
import {
  CLOUD_SEA_CROSSFADE_MS,
  CLOUD_SEA_SCENES,
  resolveCloudSeaEffectiveTheme,
  resolveCloudSeaPeriod,
  type CloudSeaPeriod,
  type CloudSeaTheme,
  type ResolvedCloudSeaTheme,
} from "./cloudSeaSchedule";
import "./cloud-sea.css";

export type { CloudSeaPeriod, CloudSeaSceneMeta, CloudSeaTheme, ResolvedCloudSeaTheme } from "./cloudSeaSchedule";

interface NightStar {
  id: string;
  left: string;
  top: string;
  size: number;
  duration: string;
  delay: string;
  peak: number;
}

const NIGHT_STARS: readonly NightStar[] = [
  { id: "s1", left: "11%", top: "24%", size: 2, duration: "6.4s", delay: "-1.2s", peak: 0.52 },
  { id: "s2", left: "19%", top: "52%", size: 1.5, duration: "8.2s", delay: "-4.1s", peak: 0.38 },
  { id: "s3", left: "28%", top: "18%", size: 2.2, duration: "7.1s", delay: "-2.6s", peak: 0.58 },
  { id: "s4", left: "39%", top: "42%", size: 1.5, duration: "9.0s", delay: "-5.3s", peak: 0.36 },
  { id: "s5", left: "51%", top: "20%", size: 2, duration: "6.8s", delay: "-0.8s", peak: 0.48 },
  { id: "s6", left: "63%", top: "36%", size: 2.2, duration: "8.6s", delay: "-3.4s", peak: 0.55 },
  { id: "s7", left: "72%", top: "16%", size: 1.5, duration: "7.5s", delay: "-6.0s", peak: 0.4 },
  { id: "s8", left: "81%", top: "48%", size: 2, duration: "9.4s", delay: "-2.1s", peak: 0.46 },
  { id: "s9", left: "88%", top: "26%", size: 1.5, duration: "6.2s", delay: "-4.7s", peak: 0.42 },
  { id: "s10", left: "45%", top: "64%", size: 1.5, duration: "8.8s", delay: "-1.9s", peak: 0.32 },
];

const darkSchemeQuery = () =>
  typeof window !== "undefined" && typeof window.matchMedia === "function"
    ? window.matchMedia("(prefers-color-scheme: dark)")
    : null;

const subscribeDarkScheme = (notify: () => void) => {
  const query = darkSchemeQuery();
  if (query && !query.addEventListener) {
    query.addListener(notify);
    return () => query.removeListener(notify);
  }
  query?.addEventListener("change", notify);
  return () => query?.removeEventListener("change", notify);
};

const useSystemDarkScheme = () =>
  useSyncExternalStore(subscribeDarkScheme, () => darkSchemeQuery()?.matches ?? false, () => false);

function useLocalMinute(disabled: boolean, fixedNow?: Date): Date {
  const [now, setNow] = useState(() => fixedNow ?? new Date());

  useEffect(() => {
    if (disabled || fixedNow) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = () => {
      if (timer !== undefined) clearTimeout(timer);
      const current = Date.now();
      setNow(prev => (prev.getTime() === current ? prev : new Date(current)));
      const hidden = typeof document !== "undefined" && (document.hidden || document.visibilityState === "hidden");
      if (!hidden) {
        timer = setTimeout(tick, 60_000 - (current % 60_000));
      }
    };
    tick();
    document.addEventListener("visibilitychange", tick);
    window.addEventListener("pageshow", tick);
    return () => {
      if (timer !== undefined) clearTimeout(timer);
      document.removeEventListener("visibilitychange", tick);
      window.removeEventListener("pageshow", tick);
    };
  }, [disabled, fixedNow]);

  return fixedNow ?? now;
}

export interface CloudSeaBackdropProps {
  /** Appearance mode used to tune the readability scrim ("light" | "dark" | "system"). */
  theme?: CloudSeaTheme;
  /** Pause motion (e.g. from spaceMotion / reducedMotion preference). */
  paused?: boolean;
  /** Render static sky only without animated cloud drift, glow breathing, or star twinkle. */
  staticBackdrop?: boolean;
  /** Ambient motion level from spaceMotion. */
  motionMode?: AmbientMotion;
  /** Ambient motion intensity (0..1) from spaceMotion. */
  intensity?: number;
  /** Optional explicit clock time (defaults to live local time). */
  now?: Date;
  /** Optional explicit scene override (bypasses clock schedule). */
  scene?: CloudSeaPeriod;
  /** Optional crossfade duration override in milliseconds (defaults to 60_000ms). */
  crossfadeMs?: number;
  className?: string;
}

interface TransitionState {
  active: CloudSeaPeriod;
  previous: CloudSeaPeriod | null;
  revision: number;
}

function CloudSeaSceneLayer({
  period,
  scrimTheme,
  state,
  staticBackdrop,
  failed,
  onImageError,
}: {
  period: CloudSeaPeriod;
  scrimTheme: ResolvedCloudSeaTheme;
  state: "active" | "entering" | "leaving";
  staticBackdrop: boolean;
  failed: boolean;
  onImageError: (period: CloudSeaPeriod) => void;
}) {
  const meta = CLOUD_SEA_SCENES[period];
  const style = {
    "--cloud-base-color": meta.baseColor,
    "--cloud-fallback-gradient": meta.fallbackGradient,
  } as CSSProperties;

  return (
    <div
      className="cloud-sea-scene"
      style={style}
      data-cloud-layer={period}
      data-cloud-layer-state={state}
      data-cloud-fallback={failed ? "true" : undefined}
    >
      {!failed && (
        <div className="cloud-sea-sky" data-cloud-part="sky">
          <img
            className="cloud-sea-img"
            src={meta.src}
            alt=""
            aria-hidden="true"
            decoding="async"
            draggable={false}
            onError={() => onImageError(period)}
          />
        </div>
      )}
      {!failed && !staticBackdrop && (
        <div className="cloud-sea-clouds" data-cloud-part="clouds">
          <div className="cloud-sea-cloud-track">
            {([0, 1, 2] as const).map(tile => (
              <div key={tile} className="cloud-sea-cloud-tile" data-tile={tile}>
                <img
                  className="cloud-sea-img"
                  src={meta.src}
                  alt=""
                  aria-hidden="true"
                  decoding="async"
                  draggable={false}
                  onError={() => onImageError(period)}
                />
              </div>
            ))}
          </div>
        </div>
      )}
      {!staticBackdrop && <div className="cloud-sea-horizon-glow" data-cloud-part="horizon-glow" data-scene={period} />}
      {!staticBackdrop && period === "night" && (
        <div className="cloud-sea-stars" data-cloud-part="stars">
          {NIGHT_STARS.map(star => (
            <span
              key={star.id}
              className="cloud-sea-star"
              style={
                {
                  left: star.left,
                  top: star.top,
                  width: `${star.size}px`,
                  height: `${star.size}px`,
                  "--star-duration": star.duration,
                  "--star-delay": star.delay,
                  "--star-peak": star.peak,
                } as CSSProperties
              }
            />
          ))}
        </div>
      )}
      <div className="cloud-sea-scrim" data-cloud-part="scrim" data-scene={period} data-theme={scrimTheme} />
    </div>
  );
}

/**
 * Original Vivic animated cloud-sea backdrop.
 * Selects dawn/day/dusk/night artwork strictly by local time and crossfades over 60 seconds.
 * Tunes its readability scrim for the active light/dark text theme, with GPU-only transform/opacity
 * drift, horizon glow breathing, night stars, and automatic CSS gradient fallback on image error.
 */
export function CloudSeaBackdrop({
  theme = "dark",
  paused = false,
  staticBackdrop = false,
  motionMode = "subtle",
  intensity = 0.55,
  now,
  scene,
  crossfadeMs = CLOUD_SEA_CROSSFADE_MS,
  className = "",
}: CloudSeaBackdropProps) {
  const { ref, visible } = useMotionVisibility<HTMLDivElement>();
  const systemReduced = useSystemReducedMotion();
  const systemDark = useSystemDarkScheme();
  const currentTime = useLocalMinute(Boolean(scene), now);

  const reduced = paused || Boolean(systemReduced) || staticBackdrop;
  const mode = ambientMode(motionMode);
  const strength = ambientStrength(intensity);
  const running = !reduced && visible && mode !== "off" && strength > 0;

  const effectiveTheme = resolveCloudSeaEffectiveTheme(theme, systemDark);
  const targetScene = scene ?? resolveCloudSeaPeriod(currentTime);

  const [transition, setTransition] = useState<TransitionState>(() => ({
    active: targetScene,
    previous: null,
    revision: 0,
  }));
  const [failedScenes, setFailedScenes] = useState<Partial<Record<CloudSeaPeriod, boolean>>>({});

  // A failed visit keeps its gradient, including while its layer fades out.
  useEffect(() => {
    setFailedScenes(failed => failed[targetScene] ? { ...failed, [targetScene]: false } : failed);
  }, [targetScene]);

  const onImageError = useCallback((period: CloudSeaPeriod) => {
    setFailedScenes(prev => (prev[period] ? prev : { ...prev, [period]: true }));
  }, []);

  useEffect(() => {
    setTransition(current => {
      if (current.active === targetScene) return current;
      if (!running || crossfadeMs <= 0) {
        return { active: targetScene, previous: null, revision: current.revision + 1 };
      }
      return { active: targetScene, previous: current.active, revision: current.revision + 1 };
    });
  }, [targetScene, running, crossfadeMs]);

  useEffect(() => {
    if (!transition.previous) return;
    if (!running || crossfadeMs <= 0) {
      setTransition(current => (current.previous ? { ...current, previous: null } : current));
      return;
    }
    const timer = setTimeout(() => {
      setTransition(current => (current.revision === transition.revision ? { ...current, previous: null } : current));
    }, crossfadeMs);
    return () => clearTimeout(timer);
  }, [transition.previous, transition.revision, running, crossfadeMs]);

  const activeFailed = Boolean(failedScenes[transition.active]);
  const rootStyle = {
    "--cloud-crossfade-duration": `${crossfadeMs}ms`,
  } as CSSProperties;

  return (
    <div
      ref={ref}
      className={`cloud-sea${className ? ` ${className}` : ""}`}
      style={rootStyle}
      aria-hidden="true"
      data-cloud-sea="true"
      data-cloud-scene={transition.active}
      data-cloud-theme={effectiveTheme}
      data-cloud-prev={transition.previous ?? undefined}
      data-cloud-transitioning={transition.previous ? "true" : undefined}
      data-cloud-running={String(running)}
      data-cloud-motion={mode}
      data-cloud-fallback={activeFailed ? "true" : undefined}
      data-reduced-motion={reduced ? "true" : undefined}
    >
      {transition.previous && (
        <CloudSeaSceneLayer
          key={transition.previous}
          period={transition.previous}
          scrimTheme={effectiveTheme}
          state="leaving"
          staticBackdrop={staticBackdrop}
          failed={Boolean(failedScenes[transition.previous])}
          onImageError={onImageError}
        />
      )}
      <CloudSeaSceneLayer
        key={transition.active}
        period={transition.active}
        scrimTheme={effectiveTheme}
        state={transition.previous ? "entering" : "active"}
        staticBackdrop={staticBackdrop}
        failed={activeFailed}
        onImageError={onImageError}
      />
    </div>
  );
}
