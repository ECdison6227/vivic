/**
 * Original superellipse (Lamé curve) continuous-corner SVG path generator.
 *
 * Uses |x/a|^n + |y/b|^n = 1 with exponent n > 2 so curvature vanishes smoothly
 * where each corner meets the straight edges (G2-like transition).
 */
const CORNER_EXPONENT = 3.2;
const CORNER_SPREAD = 1.35;
const CORNER_STEPS = 14;

function fmt(value: number): string {
  return String(Math.round(value * 1000) / 1000);
}

function appendCorner(
  segments: string[],
  vx: number,
  vy: number,
  ux: number,
  uy: number,
  wx: number,
  wy: number,
  s: number,
  t: number,
  inset: number,
): void {
  const power = 2 / CORNER_EXPONENT;
  for (let step = 1; step <= CORNER_STEPS; step++) {
    const angle = (Math.PI / 2) * (step / CORNER_STEPS);
    const du = s * (1 - Math.sin(angle) ** power);
    const dw = t * (1 - Math.cos(angle) ** power);
    const x = vx + ux * du + wx * dw + inset;
    const y = vy + uy * du + wy * dw + inset;
    segments.push(`L${fmt(x)} ${fmt(y)}`);
  }
}

export function continuousPath(
  width: number,
  height: number,
  radius: number,
  inset = 0,
): string {
  if (width <= 0 || height <= 0 || radius <= 0) return "";
  const r = Math.min(radius, width / 2, height / 2);
  const s = Math.min(CORNER_SPREAD * r, width / 2);
  const t = Math.min(CORNER_SPREAD * r, height / 2);

  const segments: string[] = [
    `M${fmt(s + inset)} ${fmt(inset)}`,
    `L${fmt(width - s + inset)} ${fmt(inset)}`,
  ];
  // Top-right corner
  appendCorner(segments, width, 0, -1, 0, 0, 1, s, t, inset);
  segments.push(`L${fmt(width + inset)} ${fmt(height - t + inset)}`);
  // Bottom-right corner
  appendCorner(segments, width, height, 0, -1, -1, 0, t, s, inset);
  segments.push(`L${fmt(s + inset)} ${fmt(height + inset)}`);
  // Bottom-left corner
  appendCorner(segments, 0, height, 1, 0, 0, -1, s, t, inset);
  segments.push(`L${fmt(inset)} ${fmt(t + inset)}`);
  // Top-left corner
  appendCorner(segments, 0, 0, 0, 1, 1, 0, t, s, inset);
  segments.push("Z");

  return segments.join(" ");
}
