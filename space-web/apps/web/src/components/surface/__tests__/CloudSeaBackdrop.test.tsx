// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CloudSeaBackdrop } from "../CloudSeaBackdrop";
import {
  CLOUD_SEA_CROSSFADE_MS,
  CLOUD_SEA_SCENES,
  resolveCloudSeaAppearance,
  resolveCloudSeaEffectiveTheme,
  resolveCloudSeaPeriod,
  resolveCloudSeaScene,
  type CloudSeaPeriod,
} from "../cloudSeaSchedule";

const localTime = (hour: number, minute: number, second = 0) => new Date(2026, 10, 24, hour, minute, second, 0);

describe("resolveCloudSeaPeriod (all-day sunny sky default)", () => {
  it.each<Array<{ time: string; hour: number; minute: number }>[number]>([
    { time: "00:00", hour: 0, minute: 0 },
    { time: "04:59", hour: 4, minute: 59 },
    { time: "05:00", hour: 5, minute: 0 },
    { time: "07:59", hour: 7, minute: 59 },
    { time: "08:00", hour: 8, minute: 0 },
    { time: "12:30", hour: 12, minute: 30 },
    { time: "17:00", hour: 17, minute: 0 },
    { time: "19:30", hour: 19, minute: 30 },
    { time: "23:59", hour: 23, minute: 59 },
  ])("defaults $time to sunny day", ({ hour, minute }) => {
    expect(resolveCloudSeaPeriod(localTime(hour, minute))).toBe("day");
  });

  it("uses sunny sky-blue base color and clear daytime gradient", () => {
    expect(CLOUD_SEA_SCENES.day.baseColor).toBe("#dfecf8");
    expect(CLOUD_SEA_SCENES.day.fallbackGradient).toContain("#dfecf8");
  });
});

describe("resolveCloudSeaScene & appearance helpers", () => {
  it("always selects daytime scene by default regardless of theme and hour", () => {
    for (const theme of ["light", "dark", "system"] as const) {
      expect(resolveCloudSeaScene(theme, localTime(6, 30), false)).toBe("day");
      expect(resolveCloudSeaScene(theme, localTime(12, 0), true)).toBe("day");
      expect(resolveCloudSeaScene(theme, localTime(18, 0), false)).toBe("day");
      expect(resolveCloudSeaScene(theme, localTime(23, 0), false)).toBe("day");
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

  it("defaults to daytime scene and light theme at any hour with zero idle timers", async () => {
    vi.setSystemTime(localTime(23, 0));
    await act(async () => root.render(<CloudSeaBackdrop />));
    const el = host.querySelector<HTMLElement>('[data-cloud-sea="true"]')!;
    expect(el.dataset.cloudScene).toBe("day");
    expect(el.dataset.cloudTheme).toBe("light");
    expect(el.querySelectorAll(".cloud-sea-cloud-tile").length).toBe(3);
    expect(el.querySelector('[data-cloud-part="horizon-glow"]')).not.toBeNull();
    expect(el.querySelector('[data-cloud-part="stars"]')).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("renders explicit dawn, day, dusk, and night scenes with seamless 3-tile cloud drift, horizon glow, scrim, and night-only stars", async () => {
    const cases: Array<{ scene: CloudSeaPeriod; theme: "light" | "dark"; hasStars: boolean }> = [
      { scene: "dawn", theme: "dark", hasStars: false },
      { scene: "day", theme: "light", hasStars: false },
      { scene: "dusk", theme: "dark", hasStars: false },
      { scene: "night", theme: "dark", hasStars: true },
    ];

    for (const c of cases) {
      await act(async () => root.render(<CloudSeaBackdrop key={c.scene} scene={c.scene} theme={c.theme} />));
      const el = host.querySelector<HTMLElement>('[data-cloud-sea="true"]')!;
      expect(el.dataset.cloudScene).toBe(c.scene);
      expect(el.dataset.cloudTheme).toBe(c.theme);
      expect(el.querySelectorAll(".cloud-sea-cloud-tile").length).toBe(3);
      expect(el.querySelector('[data-cloud-part="horizon-glow"]')).not.toBeNull();
      const scrim = el.querySelector<HTMLElement>('[data-cloud-part="scrim"]');
      expect(scrim?.dataset.scene).toBe(c.scene);
      expect(scrim?.dataset.theme).toBe(c.theme);
      expect(el.querySelector('[data-cloud-part="stars"]') !== null).toBe(c.hasStars);
    }
  });

  it("adjusts scrim theme for manual light/dark overrides while keeping the active scene", async () => {
    await act(async () => root.render(<CloudSeaBackdrop scene="dusk" theme="light" />));
    const el = host.querySelector<HTMLElement>('[data-cloud-sea="true"]')!;
    expect(el.dataset.cloudScene).toBe("dusk");
    expect(el.dataset.cloudTheme).toBe("light");
    expect(el.querySelector<HTMLElement>('[data-cloud-part="scrim"]')?.dataset.theme).toBe("light");

    await act(async () => root.render(<CloudSeaBackdrop key="day-dark" theme="dark" />));
    const el2 = host.querySelector<HTMLElement>('[data-cloud-sea="true"]')!;
    expect(el2.dataset.cloudScene).toBe("day");
    expect(el2.dataset.cloudTheme).toBe("dark");
    expect(el2.querySelector<HTMLElement>('[data-cloud-part="scrim"]')?.dataset.theme).toBe("dark");
  });

  it("crossfades smoothly over 60 seconds when scene changes without remounting the incoming scene", async () => {
    await act(async () => root.render(<CloudSeaBackdrop scene="dusk" theme="dark" />));
    const el = host.querySelector<HTMLElement>('[data-cloud-sea="true"]')!;
    expect(el.dataset.cloudScene).toBe("dusk");
    expect(el.dataset.cloudTransitioning).toBeUndefined();

    await act(async () => root.render(<CloudSeaBackdrop scene="night" theme="dark" />));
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
    "switches immediately when scene changes with motion disabled (%j)", async props => {
      await act(async () => root.render(<CloudSeaBackdrop scene="dusk" {...props} />));
      expect(host.querySelector('[data-cloud-layer="dusk"]')).not.toBeNull();
      await act(async () => root.render(<CloudSeaBackdrop scene="night" {...props} />));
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
    await act(async () => root.render(<CloudSeaBackdrop scene="night" theme="dark" />));
    const el = host.querySelector<HTMLElement>('[data-cloud-sea="true"]')!;
    expect(el.dataset.reducedMotion).toBe("true");
    expect(el.dataset.cloudRunning).toBe("false");
    expect(el.dataset.cloudScene).toBe("night");

    await act(async () => root.render(<CloudSeaBackdrop scene="dawn" theme="dark" />));
    expect(el.dataset.cloudScene).toBe("dawn");
    expect(el.dataset.cloudTransitioning).toBeUndefined();
    expect(host.querySelector('[data-cloud-layer="night"]')).toBeNull();
  });

  it("updates scrim theme live when theme='system' while keeping the daytime scene", async () => {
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
    expect(el.dataset.cloudScene).toBe("day");
    expect(el.dataset.cloudTheme).toBe("light");

    await act(async () => {
      schemeQuery.matches = true;
      schemeListeners.forEach(fn => fn());
    });
    expect(el.dataset.cloudScene).toBe("day");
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
    await act(async () => root.render(<CloudSeaBackdrop />));
    const el = host.querySelector<HTMLElement>('[data-cloud-sea="true"]')!;
    expect(el.dataset.cloudScene).toBe("day");
    expect(el.dataset.cloudFallback).toBeUndefined();

    const img = el.querySelector<HTMLImageElement>('[data-cloud-part="sky"] img')!;
    await act(async () => {
      img.dispatchEvent(new Event("error"));
    });
    expect(el.dataset.cloudFallback).toBe("true");
    expect(el.querySelectorAll("img").length).toBe(0);
    const layer = el.querySelector<HTMLElement>('[data-cloud-layer="day"]')!;
    expect(layer.dataset.cloudFallback).toBe("true");
    expect(layer.style.getPropertyValue("--cloud-fallback-gradient")).toContain("linear-gradient");
  });
});
