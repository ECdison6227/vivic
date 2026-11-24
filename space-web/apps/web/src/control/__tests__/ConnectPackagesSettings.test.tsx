// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectPackStatus } from "@vivic/contracts/connect-pack";
import { ConnectPackagesSettings } from "../ConnectPackagesSettings";

const shipped: ConnectPackStatus = { id: "shipped", name: "产品卡", version: "1.0.0", sourceDir: "/product", file: "shipped.json", effect: "write", userImported: false, status: "skipped", reason: "没装 CLI" };
const user: ConnectPackStatus = { id: "demo.weather-now", name: "天气样例", version: "1.0.0", sourceDir: "/user", file: "demo.weather-now.json", effect: "read", userImported: true, status: "ok" };
let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("Connect package settings", () => {
  it("loads statuses only while active, then uploads JSON and offers deletion only for user packs", async () => {
    let packs: ConnectPackStatus[] = [shipped];
    const fetch = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === "POST") { packs = [shipped, user]; return Response.json({ ok: true }); }
      if (init?.method === "DELETE") { packs = [shipped]; return Response.json({ ok: true }); }
      return Response.json({ packs });
    });
    vi.stubGlobal("fetch", fetch);
    await act(async () => root.render(<ConnectPackagesSettings active={false} disabled={false} />));
    expect(fetch).not.toHaveBeenCalled();
    await act(async () => root.render(<ConnectPackagesSettings active disabled={false} />));
    expect(container.textContent).toContain("已跳过 · 没装 CLI");
    expect(container.querySelector("[aria-label^=删除]")).toBeNull();
    const input = container.querySelector<HTMLInputElement>("input")!;
    const file = new File(["{}"], "pack.json", { type: "application/json" });
    Object.defineProperty(input, "files", { value: [file] });
    await act(async () => input.dispatchEvent(new Event("change", { bubbles: true })));
    expect(fetch).toHaveBeenCalledWith("/api/connect/packs", expect.objectContaining({ method: "POST", body: file }));
    expect(container.textContent).toContain("卡包已导入");
    expect(container.textContent).toContain("只读声明由作者提供");
    expect(container.textContent).toContain("read");
    expect(container.textContent).toContain("write");
    expect(container.textContent).toContain("已加载");
    const remove = container.querySelector<HTMLButtonElement>("[aria-label='删除 天气样例']")!;
    await act(async () => remove.click());
    expect(fetch).toHaveBeenCalledWith("/api/connect/packs/demo.weather-now", { method: "DELETE" });
    expect(container.textContent).not.toContain("天气样例");
    expect(container.textContent).toContain("卡包已删除");
  });

  it("shows the feature flag message and disables import when unavailable", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "卡包管理未开启" }, { status: 503 })));
    await act(async () => root.render(<ConnectPackagesSettings active disabled={false} />));
    expect(container.querySelector("[role=status]")?.textContent).toBe("卡包管理未开启");
    expect(container.querySelector("button")?.disabled).toBe(true);
  });
});
