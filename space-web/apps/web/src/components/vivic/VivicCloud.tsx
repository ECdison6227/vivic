import { useCallback, useEffect, useId, useRef, type AnimationEvent, type CSSProperties } from "react";
import { useSystemReducedMotion } from "@/motion/useMotionVisibility";
import "./vivic-cloud.css";

export type CloudState = "idle" | "thinking" | "listening" | "speaking";

/**
 * Vivic, the little iridescent cloud — the same mark as the phone app and its icon (brand/kit/mark.svg).
 * One element for every surface: avatar, loading, pairing and the Space presence.
 * Motion is CSS only (float, blink, breathe, smile, boop), with optional soft halo and pointer gaze tracking.
 */
export function VivicCloud({
  size = 96,
  state = "idle",
  disc = false,
  amplitude = 0,
  still = false,
  halo = false,
  interactive = false,
  className,
  style,
}: {
  size?: number;
  state?: CloudState;
  disc?: boolean;
  amplitude?: number;
  still?: boolean;
  halo?: boolean;
  interactive?: boolean;
  className?: string;
  style?: CSSProperties;
}) {
  const id = useId().replace(/:/g, "");
  const hostRef = useRef<HTMLSpanElement>(null);
  const systemReduced = useSystemReducedMotion();
  const canInteract = interactive && !still && !systemReduced;

  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    if (!canInteract) {
      el.style.setProperty("--gaze-x", "0px");
      el.style.setProperty("--gaze-y", "0px");
      el.classList.remove("is-booped");
      return;
    }

    let mx = window.innerWidth * 0.5;
    let my = window.innerHeight * 0.4;
    let raf = 0;

    const updateGaze = () => {
      raf = 0;
      const node = hostRef.current;
      if (!node) return;
      const rect = node.getBoundingClientRect();
      if (rect.bottom < 0 || rect.top > window.innerHeight) return;
      const cx = rect.left + rect.width * 0.5;
      const cy = rect.top + rect.height * 0.5;
      const dx = Math.max(-1, Math.min(1, (mx - cx) / 320));
      const dy = Math.max(-1, Math.min(1, (my - cy) / 260));
      node.style.setProperty("--gaze-x", `${(dx * 4.2).toFixed(2)}px`);
      node.style.setProperty("--gaze-y", `${(dy * 3.2).toFixed(2)}px`);
    };

    const onPointerMove = (e: PointerEvent) => {
      if (e.pointerType === "touch") return;
      mx = e.clientX;
      my = e.clientY;
      if (!raf) raf = requestAnimationFrame(updateGaze);
    };

    window.addEventListener("pointermove", onPointerMove, { passive: true });
    return () => {
      window.removeEventListener("pointermove", onPointerMove);
      if (raf) cancelAnimationFrame(raf);
    };
  }, [canInteract]);

  const onPointerDown = useCallback(() => {
    if (!canInteract) return;
    const el = hostRef.current;
    if (!el) return;
    el.classList.remove("is-booped");
    void el.offsetWidth;
    el.classList.add("is-booped");
  }, [canInteract]);

  const onAnimationEnd = useCallback((e: AnimationEvent<HTMLSpanElement>) => {
    if (e.animationName.includes("boop")) {
      hostRef.current?.classList.remove("is-booped");
    }
  }, []);

  const viewBox = disc ? "0 0 256 256" : "36 58 184 146";
  const height = disc ? size : Math.round(size * 146 / 184);
  return <span
    ref={hostRef}
    className={["vivic-cloud", className].filter(Boolean).join(" ")}
    data-state={state}
    data-still={still || undefined}
    data-interactive={canInteract ? "true" : undefined}
    onPointerDown={canInteract ? onPointerDown : undefined}
    onAnimationEnd={canInteract ? onAnimationEnd : undefined}
    style={{ width: size, height, "--cloud-amp": Math.min(1, Math.max(0, amplitude)).toFixed(3), ...style } as CSSProperties}
    aria-hidden="true"
  >
    {halo && <span className="vivic-cloud-aura" />}
    <svg viewBox={viewBox} width={size} height={height}>
      <defs>
        <linearGradient id={`${id}e`} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#ffffff" /><stop offset="1" stopColor="#e3f1fc" />
        </linearGradient>
        <linearGradient id={`${id}o`} x1=".1" y1=".9" x2=".9" y2=".1">
          <stop offset="0" stopColor="#12d8cf" /><stop offset=".32" stopColor="#4fb6f4" /><stop offset=".6" stopColor="#e58cfb" /><stop offset="1" stopColor="#8b68d4" />
        </linearGradient>
        <linearGradient id={`${id}s`} x1=".15" y1=".25" x2=".75" y2=".85">
          <stop offset=".3" stopColor="#fff" stopOpacity="0" /><stop offset=".46" stopColor="#fff" stopOpacity=".75" /><stop offset=".6" stopColor="#fff" stopOpacity="0" />
        </linearGradient>
        <radialGradient id={`${id}f`} cx=".45" cy=".35" r=".55"><stop offset="0" stopColor="#ffe6ff" stopOpacity=".55" /><stop offset="1" stopColor="#ffe6ff" stopOpacity="0" /></radialGradient>
        <clipPath id={`${id}c`}><path d="M81 192 L175 192 A33 33 0 0 0 195.88 133.45 A48 48 0 0 0 110.98 89.08 A38 38 0 0 0 64.27 130.55 A33 33 0 0 0 81 192 Z" /></clipPath>
      </defs>
      {disc && <circle cx="128" cy="128" r="128" fill={`url(#${id}e)`} />}
      <g transform={disc ? "translate(128 132) scale(0.8) translate(-128 -125)" : undefined}>
        <g className="vivic-cloud-body">
          <g clipPath={`url(#${id}c)`}>
            <rect width="256" height="256" fill={`url(#${id}o)`} />
            <rect width="256" height="256" fill={`url(#${id}f)`} />
            <rect className="vivic-cloud-sheen" width="256" height="256" fill={`url(#${id}s)`} />
          </g>
          <g className="vivic-cloud-gaze">
            <g className="vivic-cloud-eyes vivic-cloud-eyes--open" fill="#231f3d">
              <ellipse cx="114" cy="140" rx="8" ry="12" /><ellipse cx="146" cy="140" rx="8" ry="12" />
            </g>
            <g className="vivic-cloud-eyes vivic-cloud-eyes--smile" fill="none" stroke="#231f3d" strokeWidth="7.2" strokeLinecap="round">
              <path d="M105 142 Q114 132 123 142" />
              <path d="M137 142 Q146 132 155 142" />
            </g>
          </g>
        </g>
      </g>
    </svg>
  </span>;
}

/** Three soft dots breathing out of phase — the shared "Vivic is working" signal (same rhythm as the phone). */
export function BreathingDots({ label = "加载中", className }: { label?: string; className?: string }) {
  return <span className={["vivic-dots", className].filter(Boolean).join(" ")} role="status" aria-label={label}>
    <i /><i /><i />
  </span>;
}
