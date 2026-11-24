// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { useCoreFlags } from "../coreActions";
import { testCards } from "@/cards/__tests__/fixtures";

it("uses the Space ref cache and button path for each local pack card", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
    if (init?.method === "PATCH") { calls.push(path); return Response.json({ card: { saved: true, pinned: true } }); }
    if (path.endsWith("/status")) return Response.json({ cards: true });
    return Response.json({ cards: [{ id: "c1", origin: { ref: "space:canvas:one" }, pinned: true }] });
  });
  const div = document.createElement("div"), root = createRoot(div);
  function Button({ id }: { id: string }) {
    const flags = useCoreFlags("canvas", { ...testCards.CoreCard, id, sourceData: { coreId: "local:feishu.tasks" },
      displayProps: { ...testCards.CoreCard.displayProps, kind: "reply" } });
    return <button data-id={id} onClick={() => void flags.toggleSaved()}>{String(flags.pinned)} {String(flags.saved)}</button>;
  }
  try {
    await act(async () => root.render(<><Button id="one" /><Button id="two" /></>));
    const [one, two] = div.querySelectorAll("button");
    expect(one.textContent).toBe("true false");
    expect(two.textContent).toBe("false false");
    await act(async () => one.click());
    expect(calls).toEqual(["/api/core/space-cards/canvas/one"]);
    expect(one.textContent).toBe("true true");
    expect(two.textContent).toBe("false false");
  } finally { await act(async () => root.unmount()); vi.unstubAllGlobals(); }
});
