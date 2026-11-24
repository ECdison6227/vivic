// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { toDisplayCard } from "@/display/core/board";
import { AllCards } from "./ProjectNavigation";
import { ProjectEditor, ProjectRecovery } from "./ProjectDrawer";
import { ProjectApi, type Project } from "./projectApi";

const project: Project = { id: "garden", name: "花园", emoji: "🌱", color: "", instructions: "按季节安排",
  archived: false, deletedAt: null, updatedAt: 1, lastMessage: "", lastMessageAt: null };
const api = new ProjectApi("", "paired", () => { throw new Error("unexpected 401"); });
let host: HTMLDivElement, root: Root;
const click = (name: string) => act(async () => {
  const item = Array.from(host.querySelectorAll("button")).find(node => node.textContent === name || node.getAttribute("aria-label") === name);
  expect(item).toBeTruthy();
  item!.click();
});
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("loads scoped files and reminders, previews extracted contents, and asks before trashing the project", async () => {
  const requests: string[] = [];
  vi.stubGlobal("fetch", vi.fn<typeof fetch>(async (url, init) => {
    const path = String(url);
    requests.push((init?.method ?? "GET") + " " + path);
    if (path === "/api/projects/garden/files") return Response.json({ files: [{ id: "f", name: "种子.xlsx", mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }] });
    if (path === "/api/schedules?projectId=garden") return Response.json({ schedules: [{ id: "r", title: "给苗浇水", when: "明天", enabled: true }] });
    if (path === "/api/projects/garden/files/f?text=1") return new Response("番茄 3 株");
    if (path === "/api/projects/garden" && init?.method === "DELETE") return Response.json({ ok: true });
    throw new Error(path);
  }));
  const removed = vi.fn();
  await act(async () => root.render(<ProjectEditor project={project} api={api} saved={vi.fn()} removed={removed} />));
  expect(host.textContent).toContain("给苗浇水");
  await click("种子.xlsx");
  expect(host.textContent).toContain("番茄 3 株");
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  await click("删除项目");
  expect(requests).not.toContain("DELETE /api/projects/garden");
  confirm.mockReturnValue(true);
  await click("删除项目");
  expect(confirm.mock.lastCall?.[0]).toContain("30 天");
  expect(removed).toHaveBeenCalledOnce();
});

it("filters the recycle bin and restores a deleted project through its restore endpoint", async () => {
  let restored = false;
  vi.stubGlobal("fetch", vi.fn<typeof fetch>(async (url, init) => {
    if (url === "/api/projects?status=archived") return Response.json({ projects: [] });
    if (url === "/api/projects?status=deleted") return Response.json({ projects: restored ? [] : [project] });
    expect(url).toBe("/api/projects/garden/restore");
    expect(init?.method).toBe("POST");
    restored = true;
    return Response.json({ project });
  }));
  const changed = vi.fn();
  await act(async () => root.render(<ProjectRecovery api={api} changed={changed} />));
  expect(host.textContent).toContain("这里没有项目");
  await act(async () => {
    const select = host.querySelector("select")!;
    select.value = "deleted"; select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(host.textContent).toContain("花园");
  await click("恢复");
  expect(changed).toHaveBeenCalledOnce();
  expect(host.textContent).not.toContain("花园");
});


it("shows only main cards in All Cards even when a stale project card arrives", async () => {
  const open = vi.fn();
  const main = toDisplayCard({ id: "main", title: "主卡", status: "active", blocks: [{ type: "text", text: "主对话" }] })!;
  const old = toDisplayCard({ id: "old", title: "旧项目卡", projectId: "archived", status: "active", blocks: [{ type: "text", text: "旧项目" }] })!;
  await act(async () => root.render(<AllCards cards={[main, old]} open={open} />));
  expect(host.textContent).toContain("主卡");
  expect(host.textContent).not.toMatch(/已归档项目|旧项目卡/);
  await act(async () => host.querySelector("button")!.click());
  expect(open).toHaveBeenCalledWith("main");
});
