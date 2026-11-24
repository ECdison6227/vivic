// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { Workspace } from "./Workspace";
import { toDisplayCard } from "@/display/core/board";
import { startDisplaySession } from "@/display/core/displaySession";

vi.mock("@/display/core/displaySession", () => ({ startDisplaySession: vi.fn(() => () => {}) }));
vi.mock("@/display/screen/useViewReceipt", () => ({ useViewReceipt: () => {} }));
vi.mock("@/stage/BackgroundLayer", () => ({ BackgroundLayer: () => null }));
it("remotely removing the inline card closes the reader and focuses the usable chat composer", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (run: FrameRequestCallback) => frames.push(run));
  const dialog = HTMLDialogElement.prototype;
  const previous = { showModal: dialog.showModal, close: dialog.close };
  Object.assign(dialog, {
    showModal(this: HTMLDialogElement) { this.setAttribute("open", ""); },
    close(this: HTMLDialogElement) { this.removeAttribute("open"); },
  });
  const card = toDisplayCard({ id: "reply-card", kind: "reply", title: "行程卡", status: "active", blocks: [{ type: "text", text: "出发" }] })!;
  const events = new Response(new ReadableStream(), { headers: { "content-type": "text/event-stream" } });
  vi.stubGlobal("fetch", vi.fn<typeof fetch>(async url => {
    const path = String(url);
    if (path === "/api/me") return Response.json({ device: { id: "web" } });
    if (path === "/api/persona") return Response.json({ persona: { userName: "测试" } });
    if (path === "/api/actions") return Response.json({ actions: [] });
    if (path === "/api/panels") return Response.json({ panels: [], order: [] });
    if (path === "/api/events") return events;
    if (path.startsWith("/api/messages?")) return Response.json({ hasMore: false, messages: [{
      id: "reply", role: "assistant", content: "行程如下", status: "done", created_at: 1, meta: JSON.stringify({ cards: [card.id] }),
    }] });
    throw new Error(path);
  }));
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await act(async () => root.render(<Workspace base="" token="web" onUnauthorized={vi.fn()} />));
    const stream = vi.mocked(startDisplaySession).mock.calls[0][0];
    await act(async () => stream.onCard(card));
    const original = host.querySelector<HTMLButtonElement>('[aria-label="展开 行程卡"]')!;
    await act(async () => original.click());
    expect(host.querySelector("dialog[open]")).toBeTruthy();
    const composer = host.querySelector<HTMLTextAreaElement>("textarea")!;
    const inputButton = () => host.querySelector<HTMLButtonElement>('[aria-label="语音"]');
    expect(inputButton()?.disabled).toBe(true);
    await act(async () => stream.onRemoved("another"));
    expect(host.querySelector("dialog[open]")).toBeTruthy();
    await act(async () => stream.onRemoved(card.id));
    expect(host.querySelector("dialog[open]")).toBeNull();
    expect(original.isConnected).toBe(false);
    await act(async () => { for (const frame of frames.splice(0)) frame(performance.now()); });
    expect(document.activeElement).toBe(composer);
    expect(inputButton()?.disabled).toBe(false);
  } finally {
    act(() => root.unmount());
    host.remove();
    Object.assign(dialog, previous);
    vi.unstubAllGlobals();
  }
});

it("checks a reader checklist by stable ID, falls back to a legacy index and synchronizes the home card", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  const dialog = HTMLDialogElement.prototype;
  const previous = { showModal: dialog.showModal, close: dialog.close };
  Object.assign(dialog, {
    showModal(this: HTMLDialogElement) { this.open = true; },
    close(this: HTMLDialogElement) { this.open = false; },
  });
  const items = [{ id: "stable", title: "订票", done: false }, { title: "打包", done: false }];
  const raw = { id: "pin", kind: "pinned", pinned: true, title: "清单", status: "active", version: 1, blocks: [
    { type: "text", text: "出发前" }, { type: "list", items },
    { type: "links", items: [{ title: "官网", url: "https://example.com/" }] },
  ] };
  const checks: unknown[] = [];
  let fail = false;
  vi.stubGlobal("fetch", vi.fn<typeof fetch>(async (url, init) => {
    const path = String(url);
    if (path === "/api/me") return Response.json({ device: { id: "web" } });
    if (path === "/api/persona") return Response.json({ persona: { userName: "测试" } });
    if (path === "/api/actions") return Response.json({ actions: [] });
    if (path === "/api/panels") return Response.json({ panels: [], order: [raw.id] });
    if (path === "/api/events") return new Response(new ReadableStream(), { headers: { "content-type": "text/event-stream" } });
    if (path.startsWith("/api/messages?")) return Response.json({ hasMore: false, messages: [] });
    if (path === "/api/cards?ids=pin") return Response.json({ cards: [raw] });
    if (path === "/api/cards/pin/check" && init?.method === "POST") {
      const body = JSON.parse(String(init.body));
      checks.push(body);
      if (fail) return Response.json({ error: "暂时无法保存" }, { status: 409 });
      items[body.itemId ? items.findIndex(item => item.id === body.itemId) : body.item].done = body.done;
      raw.version++;
      return Response.json({ card: raw });
    }
    throw new Error(path);
  }));
  const host = document.body.appendChild(document.createElement("div")), root = createRoot(host);
  try {
    await act(async () => root.render(<Workspace base="" token="web" onUnauthorized={vi.fn()} />));
    const stream = vi.mocked(startDisplaySession).mock.calls.at(-1)![0];
    const beforeWrite = toDisplayCard(raw)!;
    await act(async () => stream.onCard(beforeWrite));
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="展开 清单"]')!.click());
    const check = (place: string, title: string) => host.querySelector<HTMLButtonElement>(place + ' [role="checkbox"][aria-label="' + title + '"]')!;
    expect(check("dialog", "订票")).toBeTruthy();
    await act(async () => check("dialog", "订票").click());
    expect(checks[0]).toEqual({ block: 1, itemId: "stable", done: true, expectedVersion: 1 });
    expect(check("dialog", "订票").getAttribute("aria-checked")).toBe("true");
    expect(check("aside", "订票").getAttribute("aria-checked")).toBe("true");
    // A delayed display snapshot must not revert a newer write response.
    await act(async () => stream.onCard(beforeWrite));
    expect(check("dialog", "订票").getAttribute("aria-checked")).toBe("true");
    expect(host.querySelector("dialog a")?.getAttribute("href")).toBe("https://example.com/");
    fail = true;
    await act(async () => check("dialog", "打包").click());
    expect(checks[1]).toEqual({ block: 1, item: 1, done: true, expectedVersion: 2 });
    expect(host.querySelector("dialog [role=alert]")?.textContent).toContain("已刷新清单");
    expect(check("dialog", "打包").getAttribute("aria-checked")).toBe("false");
    fail = false;
    await act(async () => check("dialog", "打包").click());
    expect(check("aside", "打包").getAttribute("aria-checked")).toBe("true");
  } finally {
    act(() => root.unmount());
    host.remove();
    Object.assign(dialog, previous);
    vi.unstubAllGlobals();
  }
});
