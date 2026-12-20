import skyDawnUrl from "./assets/sky-dawn.webp";
import skyDayUrl from "./assets/sky-day.webp";
import skyDuskUrl from "./assets/sky-dusk.webp";
import skyNightUrl from "./assets/sky-night.webp";

export type CloudSeaPeriod = "dawn" | "day" | "dusk" | "night";
export type CloudSeaTheme = "light" | "dark" | "system";
export type ResolvedCloudSeaTheme = "light" | "dark";

/** Crossfade duration when transitioning between time-of-day cloud sea scenes. */
export const CLOUD_SEA_CROSSFADE_MS = 60_000;

/** Period boundary minutes in local wall-clock time (half-open intervals [start, end)). */
export const CLOUD_SEA_BOUNDARIES = {
  dawnStart: 5 * 60,        // 05:00
  dayStart: 8 * 60,         // 08:00
  duskStart: 17 * 60,       // 17:00
  nightStart: 19 * 60 + 30, // 19:30
} as const;

export interface CloudSeaSceneMeta {
  period: CloudSeaPeriod;
  src: string;
  /** Same-palette CSS gradient shown if the WebP image fails to load. */
  fallbackGradient: string;
  /** Base solid color behind the gradient. */
  baseColor: string;
}

export const CLOUD_SEA_SCENES: Record<CloudSeaPeriod, CloudSeaSceneMeta> = {
  dawn: {
    period: "dawn",
    src: skyDawnUrl,
    baseColor: "#587088",
    fallbackGradient:
      "linear-gradient(180deg, #8fb4cf 0%, #bfd4e4 24%, #dfeaf2 38%, #9cb2c6 56%, #6a8299 80%, #4b6178 100%)",
  },
  day: {
    period: "day",
    src: skyDayUrl,
    baseColor: "#dfecf8",
    fallbackGradient:
      "linear-gradient(180deg, #c6dff5 0%, #dfecf8 28%, #f1f7fd 46%, #e1edf9 72%, #cfe1f4 100%)",
  },
  dusk: {
    period: "dusk",
    src: skyDuskUrl,
    baseColor: "#243449",
    fallbackGradient:
      "linear-gradient(180deg, #1d2d42 0%, #344a66 24%, #6a829c 38%, #3c536e 56%, #24374f 78%, #162438 100%)",
  },
  night: {
    period: "night",
    src: skyNightUrl,
    baseColor: "#0e1628",
    fallbackGradient:
      "linear-gradient(180deg, #0d1628 0%, #17233a 25%, #26344c 37%, #1c283e 54%, #141e32 78%, #0c1322 100%)",
  },
};

/**
 * Default cloud-sea scene stays in bright sunny daytime all day long.
 * Callers may still pass an explicit `scene` prop to CloudSeaBackdrop when needed.
 */
export function resolveCloudSeaPeriod(_at: Date = new Date()): CloudSeaPeriod {
  return "day";
}

/**
 * Resolve the natural UI appearance for a cloud-sea period:
 * - "day" uses light appearance (dark text)
 * - "dawn", "dusk", and "night" use dark appearance (light text)
 */
export function resolveCloudSeaAppearance(period: CloudSeaPeriod): ResolvedCloudSeaTheme {
  return period === "day" ? "light" : "dark";
}

/**
 * Resolve the effective light/dark text theme used to choose the readability scrim.
 */
export function resolveCloudSeaEffectiveTheme(
  theme: CloudSeaTheme,
  systemDark = false,
): ResolvedCloudSeaTheme {
  return theme === "system" ? (systemDark ? "dark" : "light") : theme;
}

/**
 * Default cloud-sea scene stays on sunny daytime sky across all themes and hours.
 */
export function resolveCloudSeaScene(
  _theme?: CloudSeaTheme,
  at: Date = new Date(),
  _systemDark = false,
): CloudSeaPeriod {
  return resolveCloudSeaPeriod(at);
}
