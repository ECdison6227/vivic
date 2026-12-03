// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { CoreApi } from "../coreApi";
import { WebSettings } from "./WebSettings";

it("advanced settings no longer directs users to phone dictation", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({})));
  const dialog = HTMLDialogElement.prototype;
  const original = { showModal: dialog.showModal, close: dialog.close, scrollTo: dialog.scrollTo };
  Object.assign(dialog, { showModal() {}, close() {}, scrollTo() {} });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await act(async () => root.render(<WebSettings api={new CoreApi("", "fixture", vi.fn())} theme="light"
      setTheme={vi.fn()} onProfile={vi.fn()} onClose={vi.fn()} cards={null} schedulesVersion={0} />));
    const advanced = Array.from(host.querySelectorAll("button")).find(button => button.textContent?.includes("高级"));
    await act(async () => advanced!.click());
    expect(host.textContent).toContain("聊天模型");
    expect(host.textContent).not.toContain("语音识别");
  } finally {
    await act(async () => root.unmount());
    Object.assign(dialog, original);
    host.remove();
    vi.unstubAllGlobals();
  }
});
