// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CoreCard } from "@vivic/contracts";
import { CoreCardView } from "@/cards/CoreCardView";
import { computeScrollEdgeFade } from "../useScrollEdgeFade";

function makeCard(): CoreCard {
  return {
    id: "core_fade_test",
    type: "CoreCard",
    variant: "standard",
    sources: [],
    layout: { x: 0, y: 0, width: 600, height: 320, pinned: true },
    metadata: { createdAt: "2026-11-26T00:00:00.000Z", updatedAt: "2026-11-26T00:00:00.000Z", aliases: ["测试"] },
    displayProps: {
      title: "今日清单",
      kind: "pinned",
      blocks: [{ type: "list", items: [{ title: "第一项" }, { title: "第二项" }, { title: "第三项" }] }],
    },
    sourceData: { coreId: "panel:fade", version: 1 },
  };
}

let parent: HTMLDivElement | undefined;
let root: Root | undefined;

afterEach(async () => {
  if (root) {
    await act(async () => root!.unmount());
    root = undefined;
  }
  parent?.remove();
  parent = undefined;
  vi.unstubAllGlobals();
});

describe("computeScrollEdgeFade", () => {
  it("returns undefined when content does not overflow or has zero clientHeight", () => {
    expect(computeScrollEdgeFade({ scrollTop: 0, clientHeight: 0, scrollHeight: 0 })).toBeUndefined();
    expect(computeScrollEdgeFade({ scrollTop: 0, clientHeight: 260, scrollHeight: 260 })).toBeUndefined();
    expect(computeScrollEdgeFade({ scrollTop: 0, clientHeight: 260, scrollHeight: 261 })).toBeUndefined();
  });

  it("shows only the clipped edge(s) and clears each edge at its boundary", () => {
    // At top -> bottom only
    expect(computeScrollEdgeFade({ scrollTop: 0, clientHeight: 260, scrollHeight: 420 })).toBe("bottom");
    expect(computeScrollEdgeFade({ scrollTop: 1, clientHeight: 260, scrollHeight: 420 })).toBe("bottom");
    // Rubber-band overscroll above top -> still bottom only
    expect(computeScrollEdgeFade({ scrollTop: -8, clientHeight: 260, scrollHeight: 420 })).toBe("bottom");
    // Scrolled into middle -> both edges
    expect(computeScrollEdgeFade({ scrollTop: 60, clientHeight: 260, scrollHeight: 420 })).toBe("both");
    // At bottom (exact and within 1px epsilon) -> top only
    expect(computeScrollEdgeFade({ scrollTop: 160, clientHeight: 260, scrollHeight: 420 })).toBe("top");
    expect(computeScrollEdgeFade({ scrollTop: 159.5, clientHeight: 260, scrollHeight: 420 })).toBe("top");
    // Rubber-band overscroll past bottom -> still top only
    expect(computeScrollEdgeFade({ scrollTop: 172, clientHeight: 260, scrollHeight: 420 })).toBe("top");
  });
});

describe("CoreCardView scroll edge fade integration", () => {
  it("toggles data-scroll-fade on resize and scroll transitions and clears when not overflowing", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const resizeCallbacks: Array<() => void> = [];
    vi.stubGlobal("ResizeObserver", class {
      constructor(cb: () => void) { resizeCallbacks.push(cb); }
      observe() {}
      disconnect() {}
    });

    parent = document.body.appendChild(document.createElement("div"));
    root = createRoot(parent);
    await act(async () => root!.render(<CoreCardView card={makeCard()} />));
    const card = parent.querySelector<HTMLElement>(".vivic-core-card")!;

    let clientHeight = 260;
    let scrollHeight = 260;
    let scrollTop = 0;
    Object.defineProperty(card, "clientHeight", { configurable: true, get: () => clientHeight });
    Object.defineProperty(card, "scrollHeight", { configurable: true, get: () => scrollHeight });
    Object.defineProperty(card, "scrollTop", { configurable: true, get: () => scrollTop, set: v => { scrollTop = v; } });

    const fireResize = async () => {
      await act(async () => { for (const cb of resizeCallbacks) cb(); });
    };
    const fireScroll = async (nextTop: number) => {
      scrollTop = nextTop;
      await act(async () => { card.dispatchEvent(new Event("scroll")); });
    };

    // Not overflowing -> no fade
    await fireResize();
    expect(card.dataset.scrollFade).toBeUndefined();

    // Overflows at top -> bottom fade only
    scrollHeight = 420;
    await fireResize();
    expect(card.dataset.scrollFade).toBe("bottom");

    // Scrolled to middle -> both fades
    await fireScroll(60);
    expect(card.dataset.scrollFade).toBe("both");

    // Scrolled to bottom -> top fade only
    await fireScroll(160);
    expect(card.dataset.scrollFade).toBe("top");

    // Scrolled back to top -> bottom fade only
    await fireScroll(0);
    expect(card.dataset.scrollFade).toBe("bottom");

    // Shrinks back so it fits -> fade completely removed
    scrollHeight = 260;
    await fireResize();
    expect(card.dataset.scrollFade).toBeUndefined();
  });
});

describe("concentric nested border-radius tokens", () => {
  it("defines concentric inner radius formulas via CSS custom properties across surface, card, screen, and pair styles", () => {
    const surfaceCss = readFileSync(resolve(import.meta.dirname, "../surface.css"), "utf8");
    const coreCardCss = readFileSync(resolve(import.meta.dirname, "../../../cards/coreCard.css"), "utf8");
    const screenCss = readFileSync(resolve(import.meta.dirname, "../../../display/screen/screen.css"), "utf8");
    const pairCss = readFileSync(resolve(import.meta.dirname, "../../../display/core/pair.css"), "utf8");

    expect(surfaceCss).toContain("--surface-inner-radius:max(0px,calc(var(--surface-radius) - var(--surface-inset)))");
    expect(coreCardCss).toContain("border-radius: var(--surface-inner-radius, 0px)");
    expect(coreCardCss).toContain("--track-inner-radius: max(0px, calc(var(--track-radius) - var(--track-padding)))");
    expect(screenCss).toContain("padding: var(--surface-pad-y) var(--surface-pad-x)");
    expect(pairCss).toContain("--surface-inner-radius: max(0px, calc(var(--surface-radius) - var(--surface-inset)))");
    expect(pairCss).toContain("border-radius: var(--surface-inner-radius)");
  });
});
