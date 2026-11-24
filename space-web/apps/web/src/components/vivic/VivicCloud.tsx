import { useId, type CSSProperties } from "react";
import "./vivic-cloud.css";

export type CloudState = "idle" | "thinking" | "listening" | "speaking";

/**
 * Vivic, the little iridescent cloud — the same mark as the phone app and its icon (brand/kit/mark.svg).
 * One element for every surface: avatar, loading, pairing and the Space presence.
 * Motion is CSS only (float, blink, breathe), so it costs nothing on a TV.
 */
export function VivicCloud({ size = 96, state = "idle", disc = false, amplitude = 0, still = false, className, style }: {
  size?: number; state?: CloudState; disc?: boolean; amplitude?: number; still?: boolean; className?: string; style?: CSSProperties;
}) {
  const id = useId().replace(/:/g, "");
  const viewBox = disc ? "0 0 256 256" : "36 58 184 146";
  const height = disc ? size : Math.round(size * 146 / 184);
  return <span className={["vivic-cloud", className].filter(Boolean).join(" ")} data-state={state} data-still={still || undefined}
    style={{ width: size, height, "--cloud-amp": Math.min(1, Math.max(0, amplitude)).toFixed(3), ...style } as CSSProperties} aria-hidden="true">
    <svg viewBox={viewBox} width={size} height={height}>
      <defs>
        <linearGradient id={`${id}e`} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#262b48" /><stop offset=".55" stopColor="#433f6b" /><stop offset="1" stopColor="#5f4f7c" />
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
          <g className="vivic-cloud-eyes" fill="#231f3d">
            <ellipse cx="114" cy="140" rx="8" ry="12" /><ellipse cx="146" cy="140" rx="8" ry="12" />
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
