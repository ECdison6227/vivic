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
    baseColor: "#4d596e",
    fallbackGradient:
      "linear-gradient(180deg, #98b2c2 0%, #c2c3c9 23%, #e0c1bc 36%, #9b96a6 52%, #687388 78%, #475468 100%)",
  },
  day: {
    period: "day",
    src: skyDayUrl,
    baseColor: "#c5d6e6",
    fallbackGradient:
      "linear-gradient(180deg, #b8d7eb 0%, #d8e6f0 24%, #eef2f5 38%, #dce3ea 60%, #c5d0dc 84%, #b2c0cf 100%)",
  },
  dusk: {
    period: "dusk",
    src: skyDuskUrl,
    baseColor: "#242b47",
    fallbackGradient:
      "linear-gradient(180deg, #2b2944 0%, #4e425e 24%, #9c7978 37%, #4b4f6e 50%, #2c3554 76%, #1c243d 100%)",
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
 * Resolve the cloud-sea scene strictly from local wall-clock time:
 * - 05:00–08:00 dawn
 * - 08:00–17:00 day
 * - 17:00–19:30 dusk
 * - 19:30–05:00 night
 */
export function resolveCloudSeaPeriod(at: Date = new Date()): CloudSeaPeriod {
  const minutes = at.getHours() * 60 + at.getMinutes();
  if (minutes >= CLOUD_SEA_BOUNDARIES.dawnStart && minutes < CLOUD_SEA_BOUNDARIES.dayStart) {
    return "dawn";
  }
  if (minutes >= CLOUD_SEA_BOUNDARIES.dayStart && minutes < CLOUD_SEA_BOUNDARIES.duskStart) {
    return "day";
  }
  if (minutes >= CLOUD_SEA_BOUNDARIES.duskStart && minutes < CLOUD_SEA_BOUNDARIES.nightStart) {
    return "dusk";
  }
  return "night";
}

/**
 * Resolve the natural UI appearance for a cloud-sea period in Auto mode:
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
 * Cloud-sea artwork always follows local time; manual light/dark themes adjust
 * the readability scrim instead of replacing the time-of-day scene.
 */
export function resolveCloudSeaScene(
  _theme?: CloudSeaTheme,
  at: Date = new Date(),
  _systemDark = false,
): CloudSeaPeriod {
  return resolveCloudSeaPeriod(at);
}
