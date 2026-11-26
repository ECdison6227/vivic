// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { outward } from "../../../../../../../plugins/space/lib/cards.js";
import { toDisplayCard } from "../../core/board";
import { ScreenCanvas } from "@/canvas/ScreenCanvas";
import type { ScreenNode } from "../layout";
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

it("marks ambient persistent cards with data-overflow only when card content actually exceeds height", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let resizeCallback: (() => void) | undefined;
  vi.stubGlobal("ResizeObserver", class {
    constructor(cb: () => void) { resizeCallback = cb; }
    observe() {}
    disconnect() {}
  });
  const node: ScreenNode = {
    x: 0, y: 0, width: 600, height: 320,
    record: {
      id: "core-1",
      type: "CoreCard",
      variant: "standard",
      sources: [],
      layout: { x: 0, y: 0, width: 600, height: 320, pinned: true },
      displayProps: {
        title: "明天的安排",
        kind: "pinned",
        blocks: [{ type: "list", items: [{ title: "上午10点 数据结构课" }, { title: "晚上8点 健身" }] }],
      },
      sourceData: { coreId: "core-1", version: 1 },
      metadata: { createdAt: "2026-11-24T00:00:00.000Z", updatedAt: "2026-11-24T00:00:00.000Z", aliases: ["明天的安排"] },
    },
  };
  const parent = document.body.appendChild(document.createElement("div"));
  const root = createRoot(parent);
  try {
    await act(async () => root.render(
      <ScreenCanvas layer="persistent" nodes={[node]} open={vi.fn()} simple left={0} width={600} />,
    ));
    const tile = parent.querySelector<HTMLElement>(".screen-tile")!;
    const card = parent.querySelector<HTMLElement>(".vivic-core-card")!;
    expect(tile.dataset.overflow).toBeUndefined();

    Object.defineProperty(card, "clientHeight", { configurable: true, value: 260 });
    Object.defineProperty(card, "scrollHeight", { configurable: true, value: 260 });
    await act(async () => { resizeCallback?.(); });
    expect(tile.dataset.overflow).toBeUndefined();

    Object.defineProperty(card, "scrollHeight", { configurable: true, value: 420 });
    await act(async () => { resizeCallback?.(); });
    expect(tile.dataset.overflow).toBe("true");
  } finally {
    await act(async () => root.unmount());
    parent.remove();
    vi.unstubAllGlobals();
  }
});

it("updates scroll edge fade direction as an expanded reading card scrolls from top to bottom", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const resizeCallbacks: Array<(entries: unknown[]) => void> = [];
  vi.stubGlobal("ResizeObserver", class {
    constructor(cb: (entries: unknown[]) => void) { resizeCallbacks.push(cb); }
    observe() {}
    disconnect() {}
  });
  const node: ScreenNode = {
    x: 0, y: 0, width: 1640, height: 920,
    record: {
      id: "core-reading",
      type: "CoreCard",
      variant: "standard",
      sources: [],
      layout: { x: 0, y: 0, width: 1640, height: 920, pinned: false },
      displayProps: {
        title: "本周计划",
        kind: "pinned",
        blocks: [{ type: "list", items: [{ title: "整理文档" }, { title: "同步进度" }] }],
      },
      sourceData: { coreId: "core-reading", version: 1 },
      metadata: { createdAt: "2026-11-26T00:00:00.000Z", updatedAt: "2026-11-26T00:00:00.000Z", aliases: ["本周计划"] },
    },
  };
  const parent = document.body.appendChild(document.createElement("div"));
  const root = createRoot(parent);
  try {
    await act(async () => root.render(
      <ScreenCanvas layer="reading" nodes={[node]} open={vi.fn()} simple left={0} width={1640} />,
    ));
    const card = parent.querySelector<HTMLElement>(".vivic-core-card")!;
    let scrollHeight = 800;
    let scrollTop = 0;
    Object.defineProperty(card, "clientHeight", { configurable: true, value: 800 });
    Object.defineProperty(card, "scrollHeight", { configurable: true, get: () => scrollHeight });
    Object.defineProperty(card, "scrollTop", { configurable: true, get: () => scrollTop, set: v => { scrollTop = v; } });

    await act(async () => { for (const cb of resizeCallbacks) cb([]); });
    expect(card.dataset.scrollFade).toBeUndefined();

    scrollHeight = 1400;
    await act(async () => { for (const cb of resizeCallbacks) cb([]); });
    expect(card.dataset.scrollFade).toBe("bottom");

    scrollTop = 240;
    await act(async () => { card.dispatchEvent(new Event("scroll")); });
    expect(card.dataset.scrollFade).toBe("both");

    scrollTop = 600;
    await act(async () => { card.dispatchEvent(new Event("scroll")); });
    expect(card.dataset.scrollFade).toBe("top");
  } finally {
    await act(async () => root.unmount());
    parent.remove();
    vi.unstubAllGlobals();
  }
});

it("keeps source-backed list rows inert and preserves ordinary card navigation", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const parent = document.body.appendChild(document.createElement("div"));
  const root = createRoot(parent);
  const open = vi.fn();
  const fullText = "保留完整待办的详细说明".repeat(8);
  const card = { id: "todo", kind: "pinned", type: "TodoCard", pinned: true, status: "active", title: "明日待办",
    blocks: [], data: { record: { displayProps: { items: [
      { id: "a", text: fullText, done: true, url: "https://example.org/details" }, { id: "b", text: "待办", done: false },
    ] } } } };
  try {
    for (const readonlyChecklist of [true, false]) {
      const { record } = toDisplayCard(outward({ ...card, refresh: readonlyChecklist ? { rhythm: "none" } : null }))!;
      const node = { record, x: 0, y: 0, width: 600, height: 320 };
      await act(async () => root.render(<ScreenCanvas layer="persistent" nodes={[node]} open={open} simple left={0} width={600} />));
      const markers = parent.querySelectorAll<HTMLElement>(".vivic-core-check");
      expect(Array.from(markers, el => el.textContent)).toEqual(["✓", ""]);
      expect(markers[0].closest("li")?.textContent).toContain(fullText.slice(0, 39) + "…");
      const link = parent.querySelector<HTMLAnchorElement>(".vivic-core-list a")!;
      link.addEventListener("click", event => event.preventDefault(), { once: true });
      link.click();
      expect(open).not.toHaveBeenCalled();
      expect(markers[1].closest("li")?.querySelector("button, input, [tabindex]")).toBeNull();
      markers[1].click();
      expect(open).toHaveBeenCalledTimes(readonlyChecklist ? 0 : 1);
      parent.querySelector<HTMLElement>(".vivic-core-title")!.click();
      expect(open).toHaveBeenCalledWith("todo");
      open.mockClear();
    }
  } finally {
    await act(async () => root.unmount());
    parent.remove();
    vi.unstubAllGlobals();
  }
});
