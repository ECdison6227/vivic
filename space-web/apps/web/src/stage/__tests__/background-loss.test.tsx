// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BackgroundLayer } from "../BackgroundLayer";

const preferences = vi.hoisted(() => ({ current: { reducedMotion: true } as Record<string, unknown> }));
vi.mock("@/state/canvasStore", () => ({
  useDisplayPreferences: () => preferences.current,
  useVivicState: (selector: (state: unknown) => unknown) => selector({ stage: "WORKSPACE", activity: null, focus: null }),
}));
vi.mock("motion/react", () => ({ useReducedMotion: () => false }));

const localTime = (hour: number, minute: number) => new Date(2026, 10, 24, hour, minute, 0, 0);

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(localTime(12, 0));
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

describe("BackgroundLayer with CloudSeaBackdrop", () => {
  it("renders CloudSeaBackdrop without any graphics context across theme switches and unmount", async () => {
    const getContext = vi.spyOn(HTMLCanvasElement.prototype, "getContext");
    for (const theme of ["dark", "light", "dark"] as const) {
      await act(async () => root.render(<BackgroundLayer theme={theme} />));
      expect(host.querySelector("canvas")).toBeNull();
      expect(host.querySelector('[data-vivic-layer="background"]')).not.toBeNull();
      const cloudSea = host.querySelector<HTMLElement>('[data-cloud-sea="true"]');
      expect(cloudSea).not.toBeNull();
      expect(cloudSea?.dataset.cloudScene).toBe("day");
      expect(cloudSea?.dataset.cloudTheme).toBe(theme);
    }
    await act(async () => root.unmount());
    expect(getContext).not.toHaveBeenCalled();
  });

  it("retains synchronized palette and reduced-motion preferences while pausing cloud motion", async () => {
    preferences.current = { reducedMotion: true };
    await act(async () => root.render(<BackgroundLayer theme="dark" />));
    const background = host.querySelector<HTMLElement>('[data-vivic-layer="background"]')!;
    const cloudSea = host.querySelector<HTMLElement>('[data-cloud-sea="true"]')!;
    expect(background.dataset.vivicAtmosphere).toBe("midnight");
    expect(background.dataset.reducedMotion).toBe("true");
    expect(cloudSea.dataset.cloudRunning).toBe("false");

    preferences.current = { reducedMotion: false, lightPalette: "mint" };
    await act(async () => root.render(<BackgroundLayer theme="light" />));
    expect(background.dataset.vivicAtmosphere).toBe("mint");
    expect(background.hasAttribute("data-reduced-motion")).toBe(false);
    expect(cloudSea.dataset.cloudRunning).toBe("true");
    expect(cloudSea.dataset.cloudScene).toBe("day");
  });

  it("falls back to same-palette CSS gradient when artwork fails to load", async () => {
    preferences.current = { reducedMotion: false };
    vi.setSystemTime(localTime(22, 30));
    await act(async () => root.render(<BackgroundLayer theme="dark" />));
    const img = host.querySelector<HTMLImageElement>(".cloud-sea-img");
    expect(img).not.toBeNull();
    await act(async () => {
      img!.dispatchEvent(new Event("error"));
    });
    const cloudSea = host.querySelector<HTMLElement>('[data-cloud-sea="true"]')!;
    expect(cloudSea.dataset.cloudFallback).toBe("true");
    expect(host.querySelector(".cloud-sea-img")).toBeNull();
    const scene = host.querySelector<HTMLElement>('[data-cloud-layer="night"]')!;
    expect(scene.style.getPropertyValue("--cloud-fallback-gradient")).toContain("linear-gradient");
  });
});
