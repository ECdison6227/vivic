// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ScreenBoard } from "../ScreenBoard";

vi.mock("../../core/displaySession", () => ({ startDisplaySession: () => () => {} }));
vi.mock("../../core/diagnostics", () => ({ installDisplayDiagnostics: () => ({ report() {}, stop() {} }) }));
vi.mock("../useViewReceipt", () => ({ useViewReceipt() {} }));
vi.mock("@/stage/BackgroundLayer", () => ({ BackgroundLayer: () => null }));
vi.mock("@/stage/OrbLayer", () => ({ OrbLayer: () => null }));
vi.mock("@/stage/SubtitleLayer", () => ({ SubtitleLayer: () => null }));

it("updates the idle clock and greeting together at 11:00 without a display event", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 10, 20, 10, 59, 58));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
  const parent = document.body.appendChild(document.createElement("div"));
  const root = createRoot(parent);
  try {
    await act(async () => root.render(<ScreenBoard token="fixture" glasses={false} onUnauthorized={vi.fn()} />));
    expect(parent.querySelector(".screen-clock time")?.textContent).toBe("10:59");
    expect(parent.querySelector(".screen-greeting")?.textContent).toContain("早上好");
    await act(async () => vi.advanceTimersByTime(2_000));
    expect(parent.querySelector(".screen-clock time")?.textContent).toBe("11:00");
    expect(parent.querySelector(".screen-greeting")?.textContent).toContain("中午好");
  } finally {
    await act(async () => root.unmount());
    parent.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
