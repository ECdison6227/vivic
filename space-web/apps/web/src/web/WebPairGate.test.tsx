// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://vivic.edsionc.top/"}
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { webcrypto } from "node:crypto";
import QRCode from "qrcode";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CoreApi } from "./coreApi";
import { WebPairGate } from "./WebPairGate";
import { DISPLAY_TOKEN_KEY, pairingEntry } from "../display/core/pairing";

let host: HTMLDivElement, root: Root;
const render = () => act(async () => root.render(<WebPairGate>{({ base, onUnauthorized, token }) =>
  <button onClick={onUnauthorized} data-core={base} data-session={token}>工作台</button>}</WebPairGate>));
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  history.replaceState(null, "", "/");
  localStorage.clear();
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("requests a web offer, shows its eight digits and web QR, and keeps device auth out of JS storage", async () => {
  localStorage.setItem(DISPLAY_TOKEN_KEY, "tv-only");
  const fetch = vi.fn<typeof globalThis.fetch>(async (url, init) => {
    if (url === "/api/display/web-session") {
      expect(init).toMatchObject({ credentials: "same-origin", headers: { "X-Vivic-Web": "1" } });
      return new Response(null, { status: 401 });
    }
    if (url === "/api/display/pair/start") {
      expect(JSON.parse(String(init?.body))).toEqual({ kind: "web" });
      return Response.json({ code: "00001234", kind: "web", pollToken: "test", expiresAt: Date.now() + 600000 });
    }
    expect(url).toBe("/api/display/pair/poll");
    expect(init?.credentials).toBe("same-origin");
    expect(JSON.parse(String(init?.body))).toEqual({ kind: "web", pollToken: "test" });
    return Response.json({ status: "approved", kind: "web", token: "browser-only" });
  });
  vi.stubGlobal("fetch", fetch);
  await render();
  expect(host.textContent).toContain("0000 1234");
  const qr = await QRCode.toString("vivicloud://tv?code=00001234&kind=web", { type: "svg", margin: 4 });
  expect(host.querySelector("img")?.src).toBe("data:image/svg+xml," + encodeURIComponent(qr));
  await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
  expect(host.querySelector("[data-session]")?.getAttribute("data-session")).toBe("browser-only");
  expect(localStorage.length).toBe(1);
  expect(localStorage.getItem(DISPLAY_TOKEN_KEY)).toBe("tv-only");
  await act(async () => { host.querySelector("button")!.click(); });
  expect(host.textContent).toContain("0000 1234");
});

it("redeems a web invitation, cleans the URL, and uses only the web cookie after refresh", async () => {
  history.replaceState(null, "", "/?invite=test#browserVerifier=proof");
  let paired = false;
  const fetch = vi.fn<typeof globalThis.fetch>(async (url, init) => {
    if (url === "/api/display/web-session/redeem") {
      expect(location.search + location.hash).toBe("");
      expect(init?.credentials).toBe("same-origin");
      expect(JSON.parse(String(init?.body))).toEqual({ invite: "test", kind: "web", browserVerifier: "proof" });
      paired = true;
      return Response.json({ status: "approved", kind: "web", token: "new" });
    }
    expect(url).toBe("/api/display/web-session");
    return paired ? Response.json({ token: "restored", kind: "web" }) : new Response(null, { status: 401 });
  });
  vi.stubGlobal("fetch", fetch);
  await render();
  expect(host.querySelector("[data-session]")?.getAttribute("data-session")).toBe("new");
  act(() => root.unmount());
  root = createRoot(host);
  await render();
  expect(host.querySelector("[data-session]")?.getAttribute("data-session")).toBe("restored");
  expect(localStorage.length).toBe(0);
});

it("uses only the public web rendezvous path in the web production build", () => {
  expect(pairingEntry("https://vivic.edsionc.top/web/?rdvBase=/untrusted", false, "web"))
    .toEqual({ kind: "rdv", base: "https://vivic.edsionc.top/rdv" });
  expect(pairingEntry("https://core.example/?rdv=1", false, "web")).toEqual({ kind: "core" });
  expect(pairingEntry("https://edsionc.top/vivic/web/", false, "web")).toEqual({ kind: "core" });
});


it.each([true, false])("checks the existing web session before switching, confirm=%s", async confirm => {
  history.replaceState(null, "", "/?invite=external");
  const fetch = vi.fn<typeof globalThis.fetch>(async (path, init) => {
    if (path === "/api/display/web-session") return Response.json({ kind: "web", token: "old" });
    expect(path).toBe("/api/display/web-session/redeem");
    expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer old");
    expect(new Headers(init?.headers).get("X-Vivic-Web")).toBe("1");
    return Response.json({ kind: "web", status: "approved", token: "new" });
  });
  vi.stubGlobal("fetch", fetch);
  await render();
  expect(location.search).toBe("");
  expect(host.textContent).toContain("切换到另一台电脑？");
  expect(fetch).toHaveBeenCalledTimes(1);
  await act(async () => host.querySelectorAll("button")[confirm ? 0 : 1].click());
  expect(fetch).toHaveBeenCalledTimes(confirm ? 2 : 1);
  expect(host.querySelector("[data-session]")?.getAttribute("data-session")).toBe(confirm ? "new" : "old");
});

it("keeps the invitation unredeemed if the current session check fails", async () => {
  history.replaceState(null, "", "/?invite=external");
  const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 503 }));
  vi.stubGlobal("fetch", fetch);
  await render();
  expect(fetch.mock.calls.map(args => args[0])).toEqual(["/api/display/web-session"]);
  expect(host.textContent).toContain("重新连接");
});

it("keeps a pending invite after a transient session check failure and asks before redeeming", async () => {
  history.replaceState(null, "", "/?invite=external");
  const fetch = vi.fn()
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ kind: "web", token: "old" }))
    .mockResolvedValueOnce(Response.json({ status: "approved", kind: "web", token: "new" }));
  vi.stubGlobal("fetch", fetch);
  await render();
  await act(async () => host.querySelector("button")!.click());
  expect(host.textContent).toContain("切换到另一台电脑？");
  expect(fetch.mock.calls.map(args => args[0])).toEqual(["/api/display/web-session", "/api/display/web-session"]);
  await act(async () => host.querySelector("button")!.click());
  expect(fetch.mock.calls[2][0]).toBe("/api/display/web-session/redeem");
  expect(host.querySelector("[data-session]")?.getAttribute("data-session")).toBe("new");
});

it("recovers an ambiguous redemption via its cookie without submitting the invitation twice", async () => {
  history.replaceState(null, "", "/?invite=external");
  const fetch = vi.fn()
    .mockResolvedValueOnce(new Response(null, { status: 401 }))
    .mockRejectedValueOnce(new TypeError("network error"))
    .mockResolvedValueOnce(Response.json({ kind: "web", token: "restored" }));
  vi.stubGlobal("fetch", fetch);
  await render();
  await act(async () => host.querySelector("button")!.click());
  expect(fetch.mock.calls.map(args => args[0])).toEqual(["/api/display/web-session", "/api/display/web-session/redeem", "/api/display/web-session"]);
  expect(host.querySelector("[data-session]")?.getAttribute("data-session")).toBe("restored");
});

it("shows the transport requirement when Core declines LAN HTTP", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ error: "网页登录需要 HTTPS" }, { status: 403 })));
  await render();
  expect(host.textContent).toContain("HTTPS 地址");
});

it("returns a revoked browser to the QR and identifies replacement after refresh", async () => {
  let replaced = false;
  vi.stubGlobal("fetch", vi.fn<typeof fetch>(async path => {
    if (path === "/api/display/web-session") {
      return replaced ? Response.json({ code: "web_session_replaced" }, { status: 401 }) : Response.json({ kind: "web", token: "old" });
    }
    expect(path).toBe("/api/display/pair/start");
    return Response.json({ kind: "web", code: "01234567", pollToken: "stub", expiresAt: Date.now() + 60_000 });
  }));
  await render();
  expect(host.querySelector("[data-session]")?.getAttribute("data-session")).toBe("old");
  replaced = true;
  await act(async () => { host.querySelector("button")!.click(); });
  expect(host.querySelector("[data-session]")).toBeNull();
  expect(host.textContent).toContain("已在其他浏览器登录");
  expect(host.textContent).toContain("0123 4567");
  act(() => root.unmount());
  root = createRoot(host);
  await render();
  expect(host.textContent).toContain("已在其他浏览器登录");
});

it("redeems a hosted invite through the relay and restores its cookie session on reload", async () => {
  const base = "https://vivic.edsionc.top/core";
  const session = base + "/api/display/web-session";
  history.replaceState(null, "", "/web/?invite=relay&core=" + encodeURIComponent(base) + "#browserVerifier=proof");
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(new Response(null, { status: 401 }))
    .mockResolvedValueOnce(Response.json({ status: "approved", kind: "web", token: "new" }))
    .mockResolvedValueOnce(Response.json({ kind: "web", token: "restored" }));
  vi.stubGlobal("fetch", fetch);
  await render();
  expect(location.pathname + location.search + location.hash).toBe("/web/");
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([session, session + "/redeem"]);
  expect(fetch.mock.calls[1][1]).toMatchObject({ credentials: "same-origin", body: JSON.stringify({
    invite: "relay", kind: "web", browserVerifier: "proof",
  }) });
  expect(host.querySelector("[data-session]")?.getAttribute("data-session")).toBe("new");
  expect(host.querySelector("[data-core]")?.getAttribute("data-core")).toBe(base);
  expect(Object.entries(localStorage)).toEqual([["vivic.web.core", base]]);

  act(() => root.unmount());
  root = createRoot(host);
  await render();
  expect(fetch.mock.calls[2][0]).toBe(session);
  expect(host.querySelector("[data-session]")?.getAttribute("data-session")).toBe("restored");
  expect(host.querySelector("[data-core]")?.getAttribute("data-core")).toBe(base);
});

it("retries an unavailable remembered relay and can forget it to pair another computer", async () => {
  const base = "https://vivic.edsionc.top/core";
  const session = base + "/api/display/web-session";
  const rendezvous = "https://vivic.edsionc.top/rdv/tv";
  history.replaceState(null, "", "/web/");
  localStorage.setItem("vivic.web.core", base);
  let receive!: () => void;
  const requested = new Promise<void>(resolve => { receive = resolve; });
  const fetch = vi.fn<typeof globalThis.fetch>(async url => {
    if (url === session) return new Response(null, { status: 502 });
    expect(url).toBe(rendezvous);
    receive();
    return Response.json({ kind: "web", code: "00123456", secret: "poll", qrSecret: "q".repeat(43), expiresAt: Date.now() + 60_000 });
  });
  vi.stubGlobal("crypto", webcrypto);
  vi.stubGlobal("fetch", fetch);
  const click = (text: string) => act(async () => Array.from(host.querySelectorAll("button"))
    .find(button => button.textContent === text)!.click());
  await render();
  await click("重新连接");
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([session, session]);
  expect(localStorage.getItem("vivic.web.core")).toBe(base);
  await click("连接另一台电脑");
  await act(async () => { await requested; });
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([session, session, rendezvous]);
  expect(localStorage.getItem("vivic.web.core")).toBeNull();
  expect(host.textContent).toContain("改用数字码");
  expect(host.textContent).not.toContain("重新连接");
});

it("uses the relay base for authenticated requests and for cookie logout", async () => {
  const base = "https://vivic.edsionc.top/core";
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => Response.json({ ok: true }));
  vi.stubGlobal("fetch", fetch);
  const unauthorized = vi.fn();
  const api = new CoreApi(base + "/", "web-session", unauthorized);
  const signal = new AbortController().signal;
  await api.get("/api/projects/files/a%2Fb", signal);
  await api.logout(signal);
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([base + "/api/projects/files/a%2Fb", base + "/api/display/web-session/logout"]);
  expect(fetch.mock.calls.map(([, init]) => init?.credentials)).toEqual(["omit", "same-origin"]);
  expect(unauthorized).toHaveBeenCalledOnce();
});
