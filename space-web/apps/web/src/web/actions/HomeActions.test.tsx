// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { HomeActions } from "./HomeActions";
import { ActionApi, type Action } from "./actionApi";

it("dismiss shows a short undo button and restores the matching action revision", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  const dialog = HTMLDialogElement.prototype;
  const previous = { showModal: dialog.showModal, close: dialog.close };
  Object.assign(dialog, {
    showModal(this: HTMLDialogElement) { this.setAttribute("open", ""); },
    close(this: HTMLDialogElement) { this.removeAttribute("open"); },
  });
  const action: Action = { id: "action-1", title: "查看行程", status: "new", revision: "list-revision",
    running: false, expiresAt: Date.now() + 60_000, source: { kind: "chat", summary: "本周行程" },
    suggestion: { kind: "open_url", params: { url: "https://example.test" } } };
  let dismissed = false;
  const calls: unknown[] = [];
  vi.stubGlobal("fetch", vi.fn<typeof fetch>(async (url, init) => {
    const path = String(url);
    if (path === "/api/actions") return Response.json({ actions: dismissed ? [] : [action] });
    if (path.endsWith("/dismiss")) { dismissed = true; return Response.json({ ok: true, revision: "dismissed-revision" }); }
    if (path.endsWith("/restore")) {
      calls.push(JSON.parse(String(init?.body)));
      dismissed = false;
      return Response.json({ ok: true });
    }
    throw new Error(path);
  }));
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const api = new ActionApi("", "token", vi.fn());
  const byText = (text: string) => [...host.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === text);
  async function dismiss() {
    await act(async () => host.querySelector<HTMLButtonElement>(".web-action-main")!.click());
    await act(async () => byText("忽略")!.click());
  }
  try {
    await act(async () => root.render(<HomeActions api={api} visible reply={vi.fn()} />));
    await dismiss();
    expect(byText("撤销")?.querySelector("svg")).toBeTruthy();
    expect(host.textContent).not.toContain("已忽略行动");
    await act(async () => byText("撤销")!.click());
    expect(calls).toEqual([{ revision: "dismissed-revision" }]);
    expect(host.querySelector(".web-action-main")?.textContent).toContain(action.title);
    expect(byText("撤销")).toBeUndefined();
    await dismiss();
    expect(byText("撤销")).toBeDefined();
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(byText("撤销")).toBeUndefined();
    expect(dismissed).toBe(true);
  } finally {
    act(() => root.unmount());
    host.remove();
    Object.assign(dialog, previous);
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
