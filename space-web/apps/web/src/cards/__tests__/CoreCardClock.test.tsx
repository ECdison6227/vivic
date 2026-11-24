// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { CoreBlock } from "@/contracts";
import { CoreCardView } from "../CoreCardView";
import { testCards } from "./fixtures";

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it.each(["countdown", "list"] as const)("ticks a %s every 30 seconds and clears its clock", async type => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 10, 18, 12, 0, 30));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const date = "2026-11-18 12:01";
  const div = document.createElement("div"), root = createRoot(div);
  const draw = (blocks: CoreBlock[]) => act(async () => root.render(<CoreCardView card={{
    ...testCards.CoreCard, displayProps: { ...testCards.CoreCard.displayProps, blocks },
  }} />));
  const timed: CoreBlock = type === "countdown" ? { type, items: [{ label: "交付", date }] } : { type, items: [{ title: "交付", date }] };
  try {
    await draw([{ type: "list", items: [{ title: "静态" }] }]);
    expect(vi.getTimerCount()).toBe(0);
    await draw([timed]);
    expect(div.textContent).toContain("还剩 1 分钟");
    await act(async () => vi.advanceTimersByTime(29_999));
    expect(div.textContent).toContain("还剩 1 分钟");
    await act(async () => vi.advanceTimersByTime(1));
    expect(div.textContent).toContain("已到");
    await draw([{ type: "text", text: "静态" }]);
    expect(vi.getTimerCount()).toBe(0);
    await draw([timed]);
  } finally { await act(async () => root.unmount()); }
  expect(vi.getTimerCount()).toBe(0);
});
