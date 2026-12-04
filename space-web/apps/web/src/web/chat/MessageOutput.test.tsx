// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ComposerMenu } from "./ComposerMenu";
import { MessageText, messageOutput } from "./MessageOutput";

it("preserves source lines and horizontal rules inside fenced code blocks while extracting top-level sources", () => {
  const raw = [
    "先看配置示例：",
    "```yaml",
    "---",
    "来源：https://example.com/version",
    "---",
    "```",
    "---",
    "第二段正文",
    "来源：[官方文档](https://example.com/docs)",
  ].join("\n");
  const parsed = messageOutput(raw);
  expect(parsed.sources).toEqual([{ url: "https://example.com/docs", title: "官方文档" }]);
  expect(parsed.chunks).toHaveLength(2);
  expect(parsed.chunks[0]).toContain("来源：https://example.com/version");
  expect(parsed.chunks[1]).toBe("第二段正文");
});

it("renders safe markdown blocks and strips unsafe or credentialed links", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const sample = [
    "## 今日安排",
    "",
    "> **重要**提醒与 *备注*、~~取消项~~、`inline`",
    "",
    "- 第一项 [官网](https://example.com/docs)",
    "- 危险 [点我](javascript:alert(1)) 与 [凭据](https://user:pass@example.com/)",
    "",
    "1. 第一步",
    "2. 第二步",
    "",
    "```ts",
    "const x = '<img src=x onerror=alert(1)>';",
    "```",
  ].join("\n");
  try {
    await act(async () => root.render(<MessageText text={sample} />));
    expect(host.querySelector("h2")?.textContent).toBe("今日安排");
    expect(host.querySelector("blockquote strong")?.textContent).toBe("重要");
    expect(host.querySelector("blockquote em")?.textContent).toBe("备注");
    expect(host.querySelector("blockquote del")?.textContent).toBe("取消项");
    expect(host.querySelector("blockquote code")?.textContent).toBe("inline");
    const links = [...host.querySelectorAll("a")];
    expect(links).toHaveLength(1);
    expect(links[0].getAttribute("href")).toBe("https://example.com/docs");
    expect(links[0].getAttribute("target")).toBe("_blank");
    expect(links[0].getAttribute("rel")).toBe("noopener noreferrer");
    expect(host.querySelectorAll("ul li")).toHaveLength(2);
    expect(host.querySelectorAll("ol li")).toHaveLength(2);
    expect(host.querySelector("pre code")?.textContent).toBe("const x = '<img src=x onerror=alert(1)>';");
    expect(host.querySelector("img")).toBeNull();
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it("keeps ComposerMenu children mounted with inert when closed, ignores dialog clicks, and restores focus on Escape", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await act(async () => root.render(<>
      <ComposerMenu>{() => <input type="file" data-testid="upload" />}</ComposerMenu>
      <div role="dialog"><button type="button" id="inside-dialog">弹窗按钮</button></div>
      <button type="button" id="outside">外部按钮</button>
    </>));
    const menu = host.querySelector<HTMLElement>(".vivic-composer-menu")!;
    const trigger = host.querySelector<HTMLButtonElement>("[data-vivic-add]")!;
    expect(menu.dataset.state).toBe("closed");
    expect(menu.hasAttribute("inert")).toBe(true);
    expect(host.querySelector('[data-testid="upload"]')).toBeTruthy();

    await act(async () => trigger.click());
    expect(menu.dataset.state).toBe("open");
    expect(menu.hasAttribute("inert")).toBe(false);

    // Click inside dialog keeps menu open.
    await act(async () => host.querySelector("#inside-dialog")!.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true })));
    expect(menu.dataset.state).toBe("open");

    // Escape closes and returns focus to trigger.
    await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(menu.dataset.state).toBe("closed");
    expect(menu.hasAttribute("inert")).toBe(true);
    expect(document.activeElement).toBe(trigger);

    // Reopen and click outside closes menu.
    await act(async () => trigger.click());
    expect(menu.dataset.state).toBe("open");
    await act(async () => host.querySelector("#outside")!.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true })));
    expect(menu.dataset.state).toBe("closed");
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
