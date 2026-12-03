// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://vivic.edsionc.top/"}
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import QRCode from "qrcode";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Display } from "../Display";
import { DISPLAY_TOKEN_KEY } from "../pairing";

const epoch = new Date(2026, 10, 18, 12, 0, 50).getTime();
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(epoch);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.setItem(DISPLAY_TOKEN_KEY, "test-device-token");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const press = (key: string) => act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key })); });
const shown = () => [...host.querySelectorAll("[data-vivic-core-card]")].map(card => card.getAttribute("data-vivic-core-card"));
const legacyState = () => new Response(null, { status: 404 });
const frames = () => new Response(new ReadableStream({
  start(controller) { controller.enqueue(new TextEncoder().encode("event: ready\ndata: {}\n\n")); },
}));

it("clears the token and returns to a fresh pairing code on 401", async () => {
  const fetchImpl = vi.fn<typeof fetch>(async input => {
    if (input === "/api/display/state") return new Response(null, { status: 401 });
    if (input === "/api/display/stream") return frames();
    if (input === "/api/display/pair/start") {
      return Response.json({ code: "041578", pollToken: "new-ticket", expiresAt: Date.now() + 600_000 });
    }
    throw new Error(`Unexpected request: ${String(input)}`);
  });
  vi.stubGlobal("fetch", fetchImpl);
  await act(async () => root.render(<Display glasses={false} />));
  expect(host.textContent).toContain("041 578");
  expect(host.textContent).toContain("10:00");
  const qr = await QRCode.toString("vivicloud://tv?code=041578", { type: "svg", margin: 4 });
  expect(host.querySelector<HTMLImageElement>(".core-display-pair-qr")?.src).toBe("data:image/svg+xml," + encodeURIComponent(qr));
  expect(localStorage.getItem(DISPLAY_TOKEN_KEY)).toBeNull();
  const pair = fetchImpl.mock.calls.find(([url]) => url === "/api/display/pair/start");
  expect(new Headers(pair?.[1]?.headers).has("Authorization")).toBe(false);
  expect(host.querySelector(".core-display-board")).toBeNull();
  const cloudSea = host.querySelector<HTMLElement>('[data-cloud-sea="true"]');
  expect(cloudSea).not.toBeNull();
  expect(cloudSea?.dataset.cloudScene).toBe("day");
  expect(cloudSea?.dataset.cloudTheme).toBe("light");
});

it("renders a credentialed QR and creates an independent offer for manual entry", async () => {
  history.replaceState(null, "", "/display?rdv=1&rdvBase=https://rdv.example");
  const qrSecret = "a".repeat(43);
  vi.stubGlobal("fetch", vi.fn<typeof fetch>(async (url, init) => {
    if (url !== "https://rdv.example/tv") return Response.json({ status: "waiting" });
    const qr = JSON.parse(String(init?.body)).mode === "qr";
    return Response.json({ code: qr ? "00000021" : "04157890", ...(qr && { qrSecret }), secret: "ticket", expiresAt: Date.now() + 30000 });
  }));
  try {
    await act(async () => root.render(<Display glasses={false} />));
    const src = host.querySelector(".core-display-pair-qr")?.getAttribute("src");
    const svg = await QRCode.toString("vivicloud://tv?code=00000021&qrSecret=" + qrSecret, { type: "svg", margin: 4 });
    expect(src).toBe("data:image/svg+xml," + encodeURIComponent(svg));
    expect(host.textContent).not.toContain("0000 0021");
    await act(async () => host.querySelector("button")!.click());
    expect(host.querySelector(".core-display-pair-qr")).toBeNull();
    expect(host.textContent).toContain("0415 7890");
  } finally { history.replaceState(null, "", "/"); }
});

it("shows three readable pinned cards in ambient mode and scrolls its selection with the TV remote", async () => {
  vi.stubGlobal("fetch", vi.fn<typeof fetch>(async input => input === "/api/display/state" ? legacyState() : input === "/api/cards" ?
    Response.json({ version: 1, cards: Array.from({ length: 8 }, (_, index) => ({
      id: `pin-${index}`, title: `Pin ${index}`, status: "active", pinned: true,
      updatedAt: epoch - index, blocks: [{ type: "text", text: "Body" }],
    })) }) : frames()));
  await act(async () => root.render(<Display glasses={false} />));
  expect(shown()).toEqual(["pin-0", "pin-1", "pin-2"]);
  expect(host.querySelector(".screen-clock.large time")?.textContent).toBe("12:00");
  await advance(12_000);
  expect(host.querySelector(".screen-clock.large time")?.textContent).toBe("12:01");
  expect(shown()).toHaveLength(3);
  for (let index = 0; index < 7; index++) press("ArrowDown");
  expect(shown()).toEqual(["pin-5", "pin-6", "pin-7"]);
  press("Enter");
  expect(shown()).toEqual(["pin-7"]);
  press("ArrowLeft");
  expect(shown()).toEqual(["pin-6"]);
  press("BrowserBack");
  expect(shown()).toContain("pin-6");
  expect(shown()).toHaveLength(3);
});

it("replays relative commands after snapshot, accepts absolute state and casts off-board cards", async () => {
  let resolveSnapshot!: (res: Response) => void;
  let commands!: ReadableStreamDefaultController<Uint8Array>;
  vi.stubGlobal("fetch", vi.fn<typeof fetch>(async input => {
    if (input === "/api/display/state") return legacyState();
    if (input === "/api/cards") return new Promise(resolve => { resolveSnapshot = resolve; });
    if (input === "/api/display/stream") return new Response(new ReadableStream({ start(c) { commands = c; } }));
    return frames();
  }));
  const send = (event: string, data: unknown) => act(async () => {
    commands.enqueue(new TextEncoder().encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
  });
  await act(async () => root.render(<Display glasses={false} />));
  await send("command", { type: "prev" });
  await act(async () => resolveSnapshot(Response.json({ version: 1, cards: ["a", "b", "reply"].map(id => ({
    id, status: "active", pinned: id !== "reply", updatedAt: epoch, blocks: [{ type: "text", text: id }],
  })) })));
  expect(shown()).toEqual(["b"]);
  await send("state", { mode: "card", focus: "reply", zoom: 2 });
  expect(shown()).toEqual(["reply"]);
  await send("command", { type: "board" });
  expect(shown()).toEqual(["a", "b"]);
});

it("focuses an unpinned active reply and restores the filtered board", async () => {
  let commands!: ReadableStreamDefaultController<Uint8Array>;
  vi.stubGlobal("fetch", vi.fn<typeof fetch>(async input => {
    if (input === "/api/display/stream") return new Response(new ReadableStream({ start(c) { commands = c; } }));
    if (input === "/api/display/state") return legacyState();
    if (input === "/api/cards") return Response.json({ version: 1, cards: ["pin", "reply"].map(id => ({
      id, status: "active", pinned: id === "pin", blocks: [{ type: "text", text: id }],
    })) });
    return frames();
  }));
  await act(async () => root.render(<Display glasses={false} />));
  expect(shown()).toEqual(["pin"]);
  await act(async () => commands.enqueue(new TextEncoder().encode('event: command\ndata: {"type":"focus","cardId":"reply"}\n\n')));
  expect(shown()).toEqual(["reply"]);
  press("Escape");
  expect(shown()).toEqual(["pin"]);
});

it("redeems an invite before using any cached device, removes only the invite and opens the board", async () => {
  history.replaceState(null, "", "/display?mode=card&invite=fixture#page");
  const calls = vi.fn<typeof fetch>(async (url, init) => {
    if (url === "/api/display/pair/redeem") {
      expect(init?.body).toBe(JSON.stringify({ invite: "fixture" }));
      return Response.json({ status: "approved", token: "new-device" });
    }
    expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer new-device");
    if (url === "/api/display/state") return legacyState();
    return url === "/api/cards" ? Response.json({ cards: [], version: 0 }) : frames();
  });
  vi.stubGlobal("fetch", calls);
  try {
    await act(async () => root.render(<Display glasses={false} />));
    expect(calls.mock.calls[0][0]).toBe("/api/display/pair/redeem");
    expect(location.pathname + location.search + location.hash).toBe("/display?mode=card#vivic-paired");
    expect(localStorage.getItem(DISPLAY_TOKEN_KEY)).toBe("new-device");
    expect(host.querySelector(".core-display-board")).toBeTruthy();
  } finally { history.replaceState(null, "", "/"); }
});

it("shows an expired invitation without opening the cached board", async () => {
  history.replaceState(null, "", "/display?invite=old");
  const calls = vi.fn<typeof fetch>().mockResolvedValue(Response.json({}, { status: 404 }));
  vi.stubGlobal("fetch", calls);
  try {
    await act(async () => root.render(<Display glasses={false} />));
    expect(host.textContent).toContain("邀请已过期，请在手机上重新扫码");
    expect(location.search).toBe("");
    expect(calls).toHaveBeenCalledTimes(1);
  } finally { history.replaceState(null, "", "/"); }
});


it("handles the remote Back key during rendezvous confirmation", async () => {
  history.replaceState(null, "", "/display?rdv=1&rdvBase=/rdv");
  const codes = ["11112222", "33334444"];
  vi.stubGlobal("fetch", vi.fn<typeof fetch>(async url => url === "/rdv/tv"
    ? Response.json({ code: codes.shift(), secret: "ticket", qrSecret: "a".repeat(43), expiresAt: Date.now() + 60000 })
    : Response.json({ status: "ready", url: "https://core.example/display?invite=fixture" })));
  try {
    await act(async () => root.render(<Display glasses={false} />));
    await advance(2000);
    expect(host.textContent).toContain("连接到 core.example？");
    expect(document.activeElement?.id).toBe("vivic-cancel-connect");
    press("BrowserBack");
    await advance(0);
    expect(host.querySelector(".core-display-pair-qr")).toBeTruthy();
  } finally { history.replaceState(null, "", "/"); }
});

it("pairs, renders the first card and receives a remote command without streaming APIs", async () => {
  localStorage.clear();
  vi.stubGlobal("AbortController", undefined);
  vi.stubGlobal("EventSource", undefined);
  vi.stubGlobal("TransformStream", undefined);
  vi.stubGlobal("ReadableStream", undefined);
  const card = (id: string, pinned: boolean) => ({ id, title: id, pinned, status: "active",
    blocks: [{ type: "text", text: id }] });
  let seq = 0;
  // A legacy fetch implementation only needs status, ok and json().
  const json = (value: unknown) => ({ ok: true, status: 200, json: async () => value } as Response);
  const fetchImpl = vi.fn<typeof fetch>(async (path, init) => {
    if (path === "/api/display/pair/start") return json({ code: "041578", pollToken: "ticket", expiresAt: epoch + 600000 });
    if (path === "/api/display/pair/poll") return json({ status: "approved", token: "display-fixture" });
    expect(path).toBe("/api/display/state");
    expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer display-fixture");
    return json({ epoch: "core", seq, version: 1, cards: [card("board-card", true), card("focused-card", false)],
      state: { mode: seq ? "card" : "board", focus: seq ? "focused-card" : null, zoom: 1 },
      commands: seq ? [{ seq, command: { type: "focus", cardId: "focused-card" } }] : [] });
  });
  vi.stubGlobal("fetch", fetchImpl);
  await act(async () => root.render(<Display glasses={false} />));
  expect(host.textContent).toContain("041 578");
  await advance(2000);
  expect(shown()).toEqual(["board-card"]);
  seq = 1;
  await advance(5000);
  expect(shown()).toEqual(["focused-card"]);
  press("Escape");
  await advance(5000);
  expect(shown()).toEqual(["board-card"]);
});

it("opens a session without marking it persistently paired when storage refuses the token", async () => {
  history.replaceState(null, "", "/display?invite=fixture");
  const refused = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("Storage unavailable"); });
  vi.stubGlobal("fetch", vi.fn<typeof fetch>(async url => url === "/api/display/pair/redeem"
    ? Response.json({ status: "approved", token: "new-device" })
    : Response.json({ cards: [], commands: [], epoch: "core", seq: 0, version: 0,
      state: { focus: null, mode: "board", zoom: 1 } })));
  try {
    await act(async () => root.render(<Display glasses={false} />));
    expect(host.querySelector(".core-display-board")).toBeTruthy();
    expect(location.search + location.hash).toBe("");
  } finally { refused.mockRestore(); history.replaceState(null, "", "/"); }
});

it("keeps the rail while a stale polled subtitle expires at its original deadline", async () => {
  const raw = { id: "panel:weekend", status: "active", title: "周末", blocks: [{ type: "text", text: "杭州" }] };
  const say = { text: "行程已经准备好了。", at: epoch - 3000 };
  let seq = 0;
  vi.stubGlobal("EventSource", undefined);
  vi.stubGlobal("fetch", vi.fn<typeof fetch>(async path => path === "/api/display/state" ? Response.json({
    epoch: "core", seq, version: 1, cards: [raw], say,
    commands: seq ? [{ seq, command: { type: "focus", cardId: raw.id } }] : [],
    state: { focus: null, mode: "board", zoom: 1 },
  }) : Response.json({ ok: true })));
  await act(async () => root.render(<Display glasses={false} />));
  expect(host.querySelector("[data-vivic-subtitle]")?.textContent).toBe(say.text);
  await advance(4999);
  expect(host.querySelector("[data-vivic-subtitle]")?.textContent).toBe(say.text);
  await advance(1000);
  // SubtitleLayer starts its exit transition when the store expires it.
  const { canvasStore } = await import("@/state/canvasStore");
  expect(canvasStore.getState().subtitle).toBeNull();
  await advance(54_000);
  expect(shown()).toEqual([raw.id]);
  await advance(1);
  expect(shown()).toEqual([raw.id]);
  expect(host.querySelector(".screen-clock.large")).toBeTruthy();
  seq = 1;
  await advance(5000);
  expect(host.querySelector("[data-screen-expanded]")?.getAttribute("data-screen-id")).toBe(raw.id);
  press("Escape");
  expect(shown()).toEqual([raw.id]);
});

it("replaces the reply stage, navigates between layers and expires only the stage after ten minutes", async () => {
  const card = (id: string, pinned = false) => ({ id, title: id, status: "active", pinned,
    blocks: [{ type: "text", text: id }] });
  const base = { epoch: "core", version: 1, seq: 0, commands: [], state: { mode: "board", focus: null, zoom: 1 },
    cards: [card("panel:today"), card("pin", true), card("a"), card("b"), card("c")], persistent: ["panel:today", "pin"] };
  let stage = { cards: ["a", "b"], messageId: "first", at: epoch, say: "第一条" };
  let say = { text: stage.say, at: epoch };
  vi.stubGlobal("EventSource", undefined);
  vi.stubGlobal("fetch", vi.fn<typeof fetch>(async path => path === "/api/display/state"
    ? Response.json({ ...base, stage, say }) : Response.json({ ok: true })));
  await act(async () => root.render(<Display glasses={false} />));
  expect(shown()).toEqual(["panel:today", "pin", "a", "b"]);
  press("ArrowRight");
  expect(host.querySelector("[data-focused]")?.getAttribute("data-screen-id")).toBe("a");
  press("ArrowRight");
  press("Enter");
  expect(shown()).toEqual(["b"]);
  press("Escape");
  press("ArrowLeft");
  press("ArrowLeft");
  expect(host.querySelector("[data-screen-layer=persistent] [data-focused]")).toBeTruthy();

  stage = { cards: ["c"], messageId: "second", at: epoch + 5000 - 590_000, say: "下一条" };
  say = { text: stage.say, at: stage.at };
  await advance(5000);
  expect(shown()).toEqual(["panel:today", "pin", "c"]);
  // The reconnect snapshot carries the original timestamp. The final ten seconds
  // elapse locally even when the polled snapshot keeps returning the same stage.
  await advance(9999);
  expect(shown()).toContain("c");
  await advance(1);
  expect(shown()).toEqual(["panel:today", "pin"]);
  expect(host.querySelector(".screen-clock.large")).toBeTruthy();
});

it.each(["/space/", "/tv/"])("keeps the display session on %s across reload", async path => {
  const base = "https://vivic.edsionc.top/core";
  history.replaceState(null, "", path + "?invite=relay&core=" + encodeURIComponent(base));
  vi.stubGlobal("EventSource", undefined);
  const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
    if (url === base + "/api/display/pair/redeem") {
      expect(JSON.parse(String(init?.body))).toEqual({ invite: "relay" });
      return Response.json({ status: "approved", token: "relay-device" });
    }
    expect(String(url)).toMatch(/^https:\/\/vivic\.edsionc\.top\/core\/api\/display\//);
    expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer relay-device");
    return Response.json({ cards: [], commands: [], epoch: "core", seq: 0, version: 0,
      state: { focus: null, mode: "board", zoom: 1 } });
  });
  vi.stubGlobal("fetch", fetchImpl);
  try {
    await act(async () => root.render(<Display glasses={false} />));
    expect(host.querySelector(".core-display-board")).toBeTruthy();
    expect(location.pathname + location.search + location.hash).toBe(path + "#vivic-paired");
    expect(localStorage.getItem(DISPLAY_TOKEN_KEY)).toBe("test-device-token");
    expect(fetchImpl.mock.calls.map(([url]) => url)).toContain(base + "/api/display/view");
    act(() => root.unmount());
    root = createRoot(host);
    fetchImpl.mockClear();

    await act(async () => root.render(<Display glasses={false} />));
    expect(host.querySelector(".core-display-board")).toBeTruthy();
    expect(fetchImpl.mock.calls.map(([url]) => url)).toContain(base + "/api/display/state");
    expect(fetchImpl.mock.calls.map(([url]) => url)).not.toContain(base + "/api/display/pair/redeem");
  } finally { history.replaceState(null, "", "/"); }
});
