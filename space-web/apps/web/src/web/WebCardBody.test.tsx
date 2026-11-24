// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { toDisplayCard } from "@/display/core/board";
import { CoreApi } from "./coreApi";
import { WebCardBody } from "./WebCardBody";

it("sends the displayed checklist revision, refreshes a 409, and requires a fresh tap", async () => {
  const base = { id: "panel:12345678", title: "准备", status: "active", kind: "pinned", version: 80 };
  const legacy = { ...base, contentVersion: 3, blocks: [{ type: "list", items: [{ title: "甲", done: false }] }] };
  const fresh = { ...base, contentVersion: 4, blocks: [{ type: "list", items: [
    { id: "b", title: "乙", done: false }, { id: "a", title: "甲", done: false },
  ] }] };
  const checked = { ...fresh, contentVersion: 5, blocks: [{ type: "list", items: [
    { id: "b", title: "乙", done: false }, { id: "a", title: "甲", done: true },
  ] }] };
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ error: "清单已更新" }, { status: 409 }))
    .mockResolvedValueOnce(Response.json({ cards: [fresh] }))
    .mockResolvedValueOnce(Response.json({ card: checked }));
  vi.stubGlobal("fetch", fetcher);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const parent = document.body.appendChild(document.createElement("div"));
  const root = createRoot(parent);
  const api = new CoreApi("", "fixture", vi.fn());
  function Checklist() {
    const [card, setCard] = useState(() => toDisplayCard(legacy)!);
    return <WebCardBody card={card} api={api} onUpdate={setCard} />;
  }
  const checkbox = (title: string) => parent.querySelector<HTMLButtonElement>(`[role="checkbox"][aria-label="${title}"]`)!;
  try {
    await act(async () => root.render(<Checklist />));
    await act(async () => checkbox("甲").click());
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(fetcher.mock.calls[0][1]?.body))).toEqual({ block: 0, item: 0, done: true, expectedVersion: 3 });
    expect(fetcher.mock.calls[1][0]).toBe("/api/cards?ids=panel%3A12345678");
    expect(parent.querySelector("[role=alert]")?.textContent).toContain("已刷新清单");
    expect([...parent.querySelectorAll('[role="checkbox"]')].map(el => el.getAttribute("aria-label"))).toEqual(["乙", "甲"]);
    expect(checkbox("甲").getAttribute("aria-checked")).toBe("false");
    await act(async () => checkbox("甲").click());
    expect(JSON.parse(String(fetcher.mock.calls[2][1]?.body))).toEqual({ block: 0, itemId: "a", done: true, expectedVersion: 4 });
    expect(checkbox("甲").getAttribute("aria-checked")).toBe("true");
  } finally {
    await act(async () => root.unmount());
    parent.remove();
    vi.unstubAllGlobals();
  }
});
