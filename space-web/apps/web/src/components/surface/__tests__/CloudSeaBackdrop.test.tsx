// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CloudSeaBackdrop } from "../CloudSeaBackdrop";
import {
  CLOUD_SEA_CROSSFADE_MS,
  resolveCloudSeaAppearance,
  resolveCloudSeaEffectiveTheme,
  resolveCloudSeaPeriod,
  resolveCloudSeaScene,
  type CloudSeaPeriod,
} from "../cloudSeaSchedule";

const localTime = (hour: number, minute: number, second = 0) => new Date(2026, 10, 24, hour, minute, second, 0);

describe("resolveCloudSeaPeriod (pure boundary schedule)", () => {
  it.each<Array<{ time: string; hour: number; minute: number; expected: CloudSeaPeriod }>[number]>([
    { time: "00:00", hour: 0, minute: 0, expected: "night" },
    { time: "04:59", hour: 4, minute: 59, expected: "night" },
    { time: "05:00", hour: 5, minute: 0, expected: "dawn" },
    { time: "07:59", hour: 7, minute: 59, expected: "dawn" },
    { time: "08:00", hour: 8, minute: 0, expected: "day" },
    { time: "12:30", hour: 12, minute: 30, expected: "day" },
    { time: "16:59", hour: 16, minute: 59, expected: "day" },
    { time: "17:00", hour: 17, minute: 0, expected: "dusk" },
    { time: "19:29", hour: 19, minute: 29, expected: "dusk" },
    { time: "19:30", hour: 19, minute: 30, expected: "night" },
    { time: "23:59", hour: 23, minute: 59, expected: "night" },
  ])("maps $time to $expected", ({ hour, minute, expected }) => {
    expect(resolveCloudSeaPeriod(localTime(hour, minute))).toBe(expected);
  });
});

describe("resolveCloudSeaScene & appearance helpers", () => {
  it("always selects the scene strictly by local time regardless of manual light/dark/system theme", () => {
    for (const theme of ["light", "dark", "system"] as const) {
      expect(resolveCloudSeaScene(theme, localTime(6, 30), false)).toBe("dawn");
      expect(resolveCloudSeaScene(theme, localTime(12, 0), true)).toBe("day");
      expect(resolveCloudSeaScene(theme, localTime(18, 0), false)).toBe("dusk");
      expect(resolveCloudSeaScene(theme, localTime(23, 0), false)).toBe("night");
    }
  });

  it("maps day to light appearance (dark text) and dawn/dusk/night to dark appearance (light text)", () => {
    expect(resolveCloudSeaAppearance("day")).toBe("light");
    expect(resolveCloudSeaAppearance("dawn")).toBe("dark");
    expect(resolveCloudSeaAppearance("dusk")).toBe("dark");
    expect(resolveCloudSeaAppearance("night")).toBe("dark");
  });

  it("resolves effective scrim theme for light, dark, and system", () => {
    expect(resolveCloudSeaEffectiveTheme("light", true)).toBe("light");
    expect(resolveCloudSeaEffectiveTheme("dark", false)).toBe("dark");
    expect(resolveCloudSeaEffectiveTheme("system", false)).toBe("light");
    expect(resolveCloudSeaEffectiveTheme("system", true)).toBe("dark");
  });
});

describe("CloudSeaBackdrop component", () => {
  let root: Root;
  let host: HTMLDivElement;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    const timers = vi.getTimerCount();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    expect(timers).toBe(0);
  });

  it("renders dawn, day, dusk, and night with seamless 3-tile cloud drift, horizon glow, scrim, and night-only stars", async () => {
    const cases: Array<{ hour: number; minute: number; theme: "light" | "dark"; expected: CloudSeaPeriod; hasStars: boolean }> = [
      { hour: 6, minute: 30, theme: "dark", expected: "dawn", hasStars: false },
      { hour: 12, minute: 0, theme: "light", expected: "day", hasStars: false },
      { hour: 18, minute: 0, theme: "dark", expected: "dusk", hasStars: false },
      { hour: 23, minute: 0, theme: "dark", expected: "night", hasStars: true },
    ];

    for (const c of cases) {
      vi.setSystemTime(localTime(c.hour, c.minute));
      await act(async () => root.render(<CloudSeaBackdrop key={c.expected} theme={c.theme} />));
      const el = host.querySelector<HTMLElement>('[data-cloud-sea="true"]')!;
      expect(el.dataset.cloudScene).toBe(c.expected);
      expect(el.dataset.cloudTheme).toBe(c.theme);
      expect(el.querySelectorAll(".cloud-sea-cloud-tile").length).toBe(3);
      expect(el.querySelector('[data-cloud-part="horizon-glow"]')).not.toBeNull();
      const scrim = el.querySelector<HTMLElement>('[data-cloud-part="scrim"]');
      expect(scrim?.dataset.scene).toBe(c.expected);
      expect(scrim?.dataset.theme).toBe(c.theme);
      expect(el.querySelector('[data-cloud-part="stars"]') !== null).toBe(c.hasStars);
    }
  });

  it("keeps time-of-day scene under manual light/dark override and adjusts scrim theme for readability", async () => {
    vi.setSystemTime(localTime(18, 0));
    await act(async () => root.render(<CloudSeaBackdrop theme="light" />));
    const el = host.querySelector<HTMLElement>('[data-cloud-sea="true"]')!;
    expect(el.dataset.cloudScene).toBe("dusk");
    expect(el.dataset.cloudTheme).toBe("light");
    expect(el.querySelector<HTMLElement>('[data-cloud-part="scrim"]')?.dataset.theme).toBe("light");

    vi.setSystemTime(localTime(12, 0));
    await act(async () => root.render(<CloudSeaBackdrop key="noon-dark" theme="dark" />));
    const el2 = host.querySelector<HTMLElement>('[data-cloud-sea="true"]')!;
    expect(el2.dataset.cloudScene).toBe("day");
    expect(el2.dataset.cloudTheme).toBe("dark");
    expect(el2.querySelector<HTMLElement>('[data-cloud-part="scrim"]')?.dataset.theme).toBe("dark");
  });

  it("crossfades smoothly over 60 seconds when crossing a time boundary without remounting the incoming scene", async () => {
    vi.setSystemTime(localTime(19, 29, 30));
    await act(async () => root.render(<CloudSeaBackdrop theme="dark" />));
    const el = host.querySelector<HTMLElement>('[data-cloud-sea="true"]')!;
    expect(el.dataset.cloudScene).toBe("dusk");
    expect(el.dataset.cloudTransitioning).toBeUndefined();

    // Advance 30s to 19:30:00 -> dusk -> night transition begins.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(el.dataset.cloudScene).toBe("night");
    expect(el.dataset.cloudPrev).toBe("dusk");
    expect(el.dataset.cloudTransitioning).toBe("true");
    expect(el.style.getPropertyValue("--cloud-crossfade-duration")).toBe(`${CLOUD_SEA_CROSSFADE_MS}ms`);
    expect(host.querySelector('[data-cloud-layer="dusk"][data-cloud-layer-state="leaving"]')).not.toBeNull();
    const enteringNight = host.querySelector('[data-cloud-layer="night"][data-cloud-layer-state="entering"]');
    expect(enteringNight).not.toBeNull();

    // Still crossfading just before 60s.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CLOUD_SEA_CROSSFADE_MS - 1);
    });
    expect(el.dataset.cloudTransitioning).toBe("true");
    expect(host.querySelector('[data-cloud-layer="dusk"]')).not.toBeNull();

    // At 60s, previous layer is removed and active layer stays mounted without jumping.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(el.dataset.cloudTransitioning).toBeUndefined();
    expect(host.querySelector('[data-cloud-layer="dusk"]')).toBeNull();
    expect(host.querySelector('[data-cloud-layer="night"][data-cloud-layer-state="active"]')).toBe(enteringNight);
  });

  it.each([{ motionMode: "off" as const }, { intensity: 0 }, { paused: true }])(
    "switches immediately at the period boundary with motion disabled (%j)", async props => {
      vi.setSystemTime(localTime(19, 29, 59));
      await act(async () => root.render(<CloudSeaBackdrop {...props} />));
      expect(host.querySelector('[data-cloud-layer="dusk"]')).not.toBeNull();
      await act(async () => vi.advanceTimersByTimeAsync(1000));
      expect(host.querySelector('[data-cloud-layer="dusk"]')).toBeNull();
      expect(host.querySelector('[data-cloud-layer="night"][data-cloud-layer-state="active"]')).not.toBeNull();
    },
  );

  it("finishes an in-progress crossfade immediately when ambient motion is disabled", async () => {
    await act(async () => root.render(<CloudSeaBackdrop scene="day" />));
    await act(async () => root.render(<CloudSeaBackdrop scene="dusk" />));
    expect(host.querySelector('[data-cloud-transitioning="true"]')).not.toBeNull();
    await act(async () => root.render(<CloudSeaBackdrop scene="dusk" motionMode="off" />));
    expect(host.querySelector('[data-cloud-layer="day"]')).toBeNull();
    expect(host.querySelector('[data-cloud-layer="dusk"][data-cloud-layer-state="active"]')).not.toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stays still and skips crossfade when prefers-reduced-motion is enabled", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query.includes("prefers-reduced-motion"),
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    vi.setSystemTime(localTime(4, 59, 30));
    await act(async () => root.render(<CloudSeaBackdrop theme="dark" />));
    const el = host.querySelector<HTMLElement>('[data-cloud-sea="true"]')!;
    expect(el.dataset.reducedMotion).toBe("true");
    expect(el.dataset.cloudRunning).toBe("false");
    expect(el.dataset.cloudScene).toBe("night");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(el.dataset.cloudScene).toBe("dawn");
    expect(el.dataset.cloudTransitioning).toBeUndefined();
    expect(host.querySelector('[data-cloud-layer="night"]')).toBeNull();
  });

  it("updates scrim theme live when theme='system' while keeping the time-of-day scene", async () => {
    const schemeListeners = new Set<() => void>();
    const schemeQuery = {
      matches: false,
      addEventListener: (_: string, fn: () => void) => schemeListeners.add(fn),
      removeEventListener: (_: string, fn: () => void) => schemeListeners.delete(fn),
    };
    vi.stubGlobal("matchMedia", (query: string) =>
      query.includes("prefers-color-scheme")
        ? schemeQuery
        : { matches: false, addEventListener: () => {}, removeEventListener: () => {} },
    );
    vi.setSystemTime(localTime(22, 0));
    await act(async () => root.render(<CloudSeaBackdrop theme="system" />));
    const el = host.querySelector<HTMLElement>('[data-cloud-sea="true"]')!;
    expect(el.dataset.cloudScene).toBe("night");
    expect(el.dataset.cloudTheme).toBe("light");

    await act(async () => {
      schemeQuery.matches = true;
      schemeListeners.forEach(fn => fn());
    });
    expect(el.dataset.cloudScene).toBe("night");
    expect(el.dataset.cloudTheme).toBe("dark");
    expect(el.querySelector<HTMLElement>('[data-cloud-part="scrim"]')?.dataset.theme).toBe("dark");
  });

  it("retries a failed image on each return to the scene, even during a crossfade", async () => {
    const render = (scene: CloudSeaPeriod) => act(async () => root.render(<CloudSeaBackdrop scene={scene} />));
    const dawn = () => host.querySelector<HTMLElement>('[data-cloud-layer="dawn"]')!;

    await render("dawn");
    for (let visit = 0; visit < 2; visit++) {
      const image = dawn().querySelector("img")!;
      await act(async () => { image.dispatchEvent(new Event("error")); });
      await render("dawn");
      expect(dawn().dataset.cloudFallback).toBe("true");
      expect(dawn().querySelector("img")).toBeNull();
      await render("day");
      expect(dawn().dataset.cloudFallback).toBe("true");
      await render("dawn");
      expect(dawn().dataset.cloudFallback).toBeUndefined();
      expect(dawn().querySelector("img")?.getAttribute("src")).toBe(image.getAttribute("src"));
    }
  });

  it("falls back cleanly to same-palette CSS gradient on image error", async () => {
    vi.setSystemTime(localTime(6, 30));
    await act(async () => root.render(<CloudSeaBackdrop theme="dark" />));
    const el = host.querySelector<HTMLElement>('[data-cloud-sea="true"]')!;
    expect(el.dataset.cloudScene).toBe("dawn");
    expect(el.dataset.cloudFallback).toBeUndefined();

    const img = el.querySelector<HTMLImageElement>('[data-cloud-part="sky"] img')!;
    await act(async () => {
      img.dispatchEvent(new Event("error"));
    });
    expect(el.dataset.cloudFallback).toBe("true");
    expect(el.querySelectorAll("img").length).toBe(0);
    const layer = el.querySelector<HTMLElement>('[data-cloud-layer="dawn"]')!;
    expect(layer.dataset.cloudFallback).toBe("true");
    expect(layer.style.getPropertyValue("--cloud-fallback-gradient")).toContain("linear-gradient");
  });
});
