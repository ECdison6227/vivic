import { describe, expect, it } from "vitest";
import { STAGE_TTL_MS } from "../../core/connection";
import { toDisplayCard } from "../../core/board";
import { initialScreen, reduceScreen, screenView } from "../layers";

const raw = (id: string, pinned = false) => toDisplayCard({
  id, pinned, title: id, status: "active", blocks: [{ type: "text", text: id }],
})!;
const base = [raw("pin", true), raw("panel:week"), raw("reply1"), raw("reply2")].reduce(
  (state, card) => reduceScreen(state, { type: "card", card }), initialScreen);
const stage = { cards: ["reply1"], messageId: "one", at: 1000, say: "到了。" };

describe("reply and persistent layers", () => {
  it("extends only a live stage on a text-only reply and rejects outdated expiry timers", () => {
    let model = reduceScreen(base, { type: "stage", stage, now: stage.at });
    const renewed = stage.at + STAGE_TTL_MS - 1;
    model = reduceScreen(model, { type: "say", at: renewed });
    model = reduceScreen(model, { type: "expire", at: stage.at });
    expect(model.stage).toEqual({ ...stage, at: renewed });
    expect(model.persistent).toEqual(["panel:week", "pin"]);
    expect(reduceScreen(model, { type: "say", at: renewed + STAGE_TTL_MS }).stage?.at).toBe(renewed);
    model = reduceScreen(model, { type: "expire", at: renewed });
    expect(reduceScreen(model, { type: "say", at: renewed + STAGE_TTL_MS + 1 }).stage).toBeNull();
  });
  it("tracks the two copies of a pinned reply separately and closes reading when a new reply arrives", () => {
    let model = reduceScreen(base, { type: "stage", stage: { ...stage, cards: ["pin"] }, now: stage.at });
    model = reduceScreen(model, { type: "select", selection: { layer: "stage", id: "pin" } });
    const view = screenView(model, false);
    expect(view.selection?.layer).toBe("stage");
    expect(view.rail.map(c => c.id)).toContain("pin");
    expect(view.stage.map(c => c.id)).toEqual(["pin"]);
    model = reduceScreen(model, { type: "open", selection: { layer: "stage", id: "pin" } });
    model = reduceScreen(model, { type: "stage", now: 2000, stage: { cards: ["reply2"], messageId: "two", at: 2000, say: "" } });
    expect(screenView(model, false).reading).toBeUndefined();
    expect(model.persistent).toEqual(["panel:week", "pin"]);
    expect(screenView(model, false).stage.map(c => c.id)).toEqual(["reply2"]);
  });
});
