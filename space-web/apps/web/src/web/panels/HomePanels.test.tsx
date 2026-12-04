// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { HomePanels } from "./HomePanels";
import { CoreApi } from "../coreApi";
import { toDisplayCard } from "@/display/core/board";

it("moves from the card body or keyboard grip, ignoring other controls and cancelled drags", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const originalShow = HTMLDialogElement.prototype.showModal, originalClose = HTMLDialogElement.prototype.close;
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
  const originalScroll = HTMLElement.prototype.scrollIntoView;
  HTMLElement.prototype.scrollIntoView = vi.fn();
  const originalHit = document.elementFromPoint;
  const host = document.body.appendChild(document.createElement("div")), root = createRoot(host);
  const cards = ["a", "b"].map(id => toDisplayCard({ id, title: id, status: "active", pinned: true, blocks: [{ type: "text", text: id }] })!);
  const api = new CoreApi("", "test", vi.fn());
  vi.spyOn(api, "get").mockResolvedValue({ panels: [], order: ["a", "b"] });
  const patch = vi.spyOn(api, "json").mockResolvedValueOnce({ order: ["b", "a"] }).mockResolvedValueOnce({ order: ["a", "b"] });
  try {
    await act(async () => root.render(<HomePanels api={api} cards={cards} version={0} onBuilt={vi.fn()} open={vi.fn()} reply={vi.fn()} create={vi.fn()} onUpdate={vi.fn()} />));
    const row = host.querySelector<HTMLElement>('[data-home-card="a"]')!;
    const body = row.querySelector(".vivic-core-title")!, expand = row.querySelector("button")!;
    document.elementFromPoint = () => host.querySelector('[data-home-card="b"] .vivic-core-title');
    row.setPointerCapture = vi.fn();
    function pointer(el: Element, type: string, x: number) {
      const event = new MouseEvent(type, { button: 0, clientX: x, clientY: 100, bubbles: true, cancelable: true });
      Object.assign(event, { pointerId: 7, pointerType: "mouse" });
      el.dispatchEvent(event);
    }
    await act(async () => {
      pointer(expand, "pointerdown", 1); pointer(row, "pointerup", 80);
      pointer(body, "pointerdown", 1); pointer(row, "pointercancel", 12); pointer(row, "pointerup", 80);
      pointer(body, "pointerdown", 1); pointer(row, "pointerup", 1);
    });
    expect(patch).not.toHaveBeenCalled();
    await act(async () => { pointer(body, "pointerdown", 1); pointer(row, "pointerup", 80); });
    expect(patch).toHaveBeenCalledWith("/api/panels/order", "PATCH", { id: "a", relativeTo: "b", after: true }, expect.any(AbortSignal));
    const order = () => [...host.querySelectorAll<HTMLElement>("[data-home-card]")].map(el => el.dataset.homeCard);
    expect(order()).toEqual(["b", "a"]);
    await act(async () => row.querySelector<HTMLButtonElement>('[aria-label="面板操作 a"]')!.click());
    await act(async () => [...host.querySelectorAll("dialog button")].find(el => el.textContent === "移动")!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    const grip = row.querySelector<HTMLElement>(".web-panel-grip")!;
    await act(async () => grip.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true })));
    expect(patch).toHaveBeenLastCalledWith("/api/panels/order", "PATCH", { id: "a", relativeTo: "b", after: false }, expect.any(AbortSignal));
    expect(order()).toEqual(["a", "b"]);
  } finally {
    act(() => root.unmount());
    host.remove();
    document.elementFromPoint = originalHit;
    HTMLElement.prototype.scrollIntoView = originalScroll;
    HTMLDialogElement.prototype.showModal = originalShow;
    HTMLDialogElement.prototype.close = originalClose;
    vi.unstubAllGlobals();
  }
});
