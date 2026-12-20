import { describe, expect, it } from "vitest";
import { toDisplayCard } from "@/display/core/board";
import { screenView } from "@/display/screen/layers";
import { initialWorkspace, workspaceReducer, type WorkspaceEvent } from "./workspaceState";

describe("web reply stage", () => {
  it("keeps the rail through replies, unpins without dropping the reply card, and retains the stage after a text-only reply", () => {
    let state = initialWorkspace;
    const put = (id: string, pinned = false) => {
      const card = toDisplayCard({ id, pinned, title: id, status: "active", blocks: [{ type: "text", text: id }] })!;
      state = workspaceReducer(state, { type: "card", card });
    };
    for (const id of ["panel:today", "budget", "schedule"]) put(id, id === "budget");
    const show = (id: string, at: number) => {
      state = workspaceReducer(state, { type: "show", source: "reply", stage: { cards: [id], messageId: id, at, say: "" } });
    };
    show("schedule", 1);
    show("budget", 2);
    state = workspaceReducer(state, { type: "show", source: "reply", stage: { cards: [], messageId: "plain", at: 3, say: "" } });
    expect(screenView(state, false).stage.map(c => c.id)).toEqual(["budget"]);
    expect(state.persistent).toEqual(["panel:today", "budget"]);
    put("budget");
    expect(state.persistent).toEqual(["panel:today"]);
    expect(state.stage?.cards).toEqual(["budget"]);
  });
  it("shows the selected inline card when returning from full-page reading", () => {
    const stage = { cards: ["a"], messageId: "message-a", at: 10, say: "" };
    const onStage = workspaceReducer(initialWorkspace, { type: "show", source: "reply", stage });
    const reading = workspaceReducer(onStage, { type: "open", selection: { layer: "persistent", id: "panel:day" } });
    expect(workspaceReducer(reading, { type: "show", source: "click", stage }).reading).toBeNull();
  });
  it("keeps a cast over stale history and a user's selection over a replayed snapshot", () => {
    const stage = { cards: ["a"], messageId: "cast:1", at: 20, say: "" };
    let state = workspaceReducer(initialWorkspace, { type: "show", source: "screen", stage });
    const older = { cards: ["b"], messageId: "reply:1", at: 10, say: "" };
    expect(workspaceReducer(state, { type: "show", source: "history", stage: older })).toBe(state);
    state = workspaceReducer(state, { type: "show", source: "click", stage: older });
    expect(workspaceReducer(state, { type: "show", source: "screen", stage }).stage).toEqual(older);
    expect(workspaceReducer(state, { type: "show", source: "reply", stage: { ...stage, at: 30 } }).stage?.cards).toEqual(["a"]);
  });
});

it("keeps project identity and pinned cards, and clears the previous thread's reply stage on switch", () => {
  const card = toDisplayCard({ id: "card-1", projectId: "garden", pinned: true, title: "种植记录", status: "active", blocks: [{ type: "text", text: "周六" }] })!;
  expect(card.projectId).toBe("garden");
  const loaded = workspaceReducer(initialWorkspace, { type: "card", card });
  const shown = workspaceReducer(loaded, { type: "show", source: "reply", stage: { cards: [card.id], messageId: "m", at: 42, say: "" } });
  const switched = workspaceReducer(shown, { type: "switch-thread" });
  expect(switched.stage).toBeNull();
  expect(switched.persistent).toEqual(["card-1"]);
  expect(switched.latestAt).toBe(0);
  const backgroundStage: WorkspaceEvent = { type: "show", source: "screen", stage: { cards: [card.id], messageId: "background", at: 70, say: "" } };
  expect(workspaceReducer(switched, backgroundStage)).toBe(switched);
  const garden = workspaceReducer(switched, { type: "switch-thread", projectId: "garden" });
  expect(workspaceReducer(garden, backgroundStage).stage?.messageId).toBe("background");
});

it("places successive versions of one call and ignores replay of an older stage", () => {
  const first = { cards: ["a"], messageId: "same-call", at: 10, say: "", version: "v1" };
  const second = { ...first, cards: ["b"], at: 11, version: "v2" };
  const a = workspaceReducer(initialWorkspace, { type: "show", source: "screen", stage: first });
  const b = workspaceReducer(a, { type: "show", source: "screen", stage: second });
  expect(b.stage).toEqual(second);
  expect(workspaceReducer(b, { type: "show", source: "screen", stage: first })).toBe(b);
  expect(workspaceReducer(b, { type: "show", source: "screen", stage: second })).toBe(b);
});
