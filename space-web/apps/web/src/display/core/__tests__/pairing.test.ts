import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DISPLAY_TOKEN_KEY, pairingEntry, startDisplayPairing } from "../pairing";

const epoch = new Date(2026, 10, 18).getTime();
let stop: (() => void) | undefined;
const storage = { setItem: vi.fn() };

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(epoch);
  vi.stubGlobal("localStorage", storage);
  vi.clearAllMocks();
});
afterEach(() => {
  stop?.();
  stop = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("polls every two seconds without device auth and stores the approved token once", async () => {
  const fetchImpl = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ code: "004987", pollToken: "ticket", expiresAt: epoch + 600_000 }))
    .mockResolvedValueOnce(Response.json({ status: "pending" }))
    .mockResolvedValueOnce(Response.json({ status: "approved", token: "test-device-token", display: { id: "tv", name: "电视" } }));
  const onOffer = vi.fn();
  const onPaired = vi.fn();
  stop = startDisplayPairing({ fetchImpl, onOffer, onPaired, onConnectionError: vi.fn() });
  await vi.advanceTimersByTimeAsync(1_999);
  expect(onOffer).toHaveBeenLastCalledWith({ code: "004987", expiresAt: epoch + 600_000 });
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(fetchImpl.mock.calls[1]).toMatchObject(["/api/display/pair/poll", {
    method: "POST", body: JSON.stringify({ pollToken: "ticket" }),
  }]);
  expect(onPaired).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(2_000);
  expect(onPaired).toHaveBeenCalledExactlyOnceWith("test-device-token");
  expect(storage.setItem).toHaveBeenCalledExactlyOnceWith(DISPLAY_TOKEN_KEY, "test-device-token");
  expect(fetchImpl.mock.calls.every(([, init]) => !new Headers(init?.headers).has("Authorization"))).toBe(true);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(fetchImpl).toHaveBeenCalledTimes(3);
});

it.each(["local expiry", "server expiry"])("requests a replacement code after %s", async expiry => {
  const codeA = { code: "111111", pollToken: "first", expiresAt: epoch + (expiry === "local expiry" ? 3_000 : 600_000) };
  const codeB = { code: "222222", pollToken: "second", expiresAt: epoch + 600_000 };
  const fetchImpl = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json(codeA))
    .mockResolvedValueOnce(Response.json({ status: expiry === "local expiry" ? "pending" : "expired" }))
    .mockResolvedValueOnce(Response.json(codeB));
  const onOffer = vi.fn();
  stop = startDisplayPairing({ fetchImpl, onOffer, onPaired: vi.fn(), onConnectionError: vi.fn() });
  await vi.advanceTimersByTimeAsync(3_000);
  expect(onOffer).toHaveBeenLastCalledWith({ code: codeB.code, expiresAt: codeB.expiresAt });
  expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([
    "/api/display/pair/start", "/api/display/pair/poll", "/api/display/pair/start",
  ]);
});

it("retries a failed start and ignores an approval that arrives after cancellation", async () => {
  let approve!: (response: Response) => void;
  const fetchImpl = vi.fn<typeof fetch>()
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce(Response.json({ code: "456789", pollToken: "ticket", expiresAt: epoch + 600_000 }))
    .mockImplementationOnce(() => new Promise(resolve => { approve = resolve; }));
  const onConnectionError = vi.fn();
  const onPaired = vi.fn();
  stop = startDisplayPairing({ fetchImpl, onOffer: vi.fn(), onConnectionError, onPaired });
  await vi.advanceTimersByTimeAsync(0);
  expect(onConnectionError).toHaveBeenLastCalledWith(true);
  await vi.advanceTimersByTimeAsync(17_000);
  expect(onConnectionError).toHaveBeenLastCalledWith(false);
  stop();
  expect(fetchImpl.mock.calls.at(-1)?.[1]?.signal?.aborted).toBe(true);
  approve(Response.json({ status: "approved", token: "late" }));
  await vi.advanceTimersByTimeAsync(60_000);
  expect(onPaired).not.toHaveBeenCalled();
  expect(storage.setItem).not.toHaveBeenCalled();
  expect(fetchImpl).toHaveBeenCalledTimes(3);
});

it("uses only rendezvous routes, renews missing codes and replaces the page exactly once", async () => {
  const offer = { code: "00000001", secret: "abc", expiresAt: epoch + 600000 };
  const url = "https://core.example/display?invite=t";
  const fetchImpl = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json(offer))
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(Response.json({ ...offer, code: "00000002" }))
    .mockResolvedValueOnce(Response.json({ status: "waiting" }))
    .mockResolvedValueOnce(Response.json({ status: "ready", url }));
  const replace = vi.fn();
  const onDestination = vi.fn();
  stop = startDisplayPairing({ rdvBase: "/local", replace, fetchImpl, onDestination, onOffer: vi.fn(), onConnectionError: vi.fn(), onPaired: vi.fn() });
  await vi.advanceTimersByTimeAsync(15000);
  expect(fetchImpl.mock.calls.map(([url, init]) => [url, init?.method])).toEqual([
    ["/local/tv", "POST"], ["/local/tv/00000001?secret=abc", "GET"], ["/local/tv", "POST"],
    ["/local/tv/00000002?secret=abc", "GET"], ["/local/tv/00000002?secret=abc", "GET"],
  ]);
  expect(replace).not.toHaveBeenCalled();
  onDestination.mock.calls[0][2]();
  onDestination.mock.calls[0][2]();
  expect(replace).toHaveBeenCalledExactlyOnceWith(url);
  expect(storage.setItem).not.toHaveBeenCalled();
});

it("selects rendezvous only for the public page or explicit test switch", () => {
  expect(pairingEntry("https://vivic.edsionc.top/space/")).toEqual({ kind: "rdv", base: "https://vivic.edsionc.top/rdv" });
  expect(pairingEntry("https://vivic.edsionc.top/tv/")).toEqual({ kind: "rdv", base: "https://vivic.edsionc.top/rdv" });
  expect(pairingEntry("http://localhost/display?rdv=1&rdvBase=/service/")).toEqual({ kind: "rdv", base: "/service" });
  expect(pairingEntry("https://core.example/display?invite=abc")).toEqual({ kind: "invite", invite: "abc" });
  expect(pairingEntry("https://vivic.edsionc.top.example/tv/")).toEqual({ kind: "core" });
  expect(pairingEntry("https://edsionc.top/vivic/tv/")).toEqual({ kind: "core" });
});


it("waits for an explicit confirmation and cancellation obtains a fresh code", async () => {
  const offer = { code: "12345678", secret: "poll", expiresAt: epoch + 600000 };
  const url = "https://tv-core.example/display?invite=t";
  const fetchImpl = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json(offer))
    .mockResolvedValueOnce(Response.json({ status: "ready", url }))
    .mockResolvedValueOnce(Response.json({ ...offer, code: "87654321" }))
    .mockResolvedValueOnce(Response.json({ status: "ready", url }));
  const onDestination = vi.fn();
  const onOffer = vi.fn();
  const replace = vi.fn();
  stop = startDisplayPairing({ rdvBase: "/local", fetchImpl, replace, onDestination, onOffer,
    onConnectionError: vi.fn(), onPaired: vi.fn() });
  await vi.advanceTimersByTimeAsync(4999);
  expect(onDestination.mock.calls[0][0]).toBe("tv-core.example");
  expect(replace).not.toHaveBeenCalled();
  onDestination.mock.calls[0][1]();
  await vi.advanceTimersByTimeAsync(4999);
  expect(onOffer).toHaveBeenLastCalledWith({ code: "87654321", expiresAt: offer.expiresAt });
  expect(replace).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(10000);
  expect(replace).not.toHaveBeenCalled();
  onDestination.mock.calls[1][2]();
  expect(replace).toHaveBeenCalledExactlyOnceWith(url);
});

it("fixes the production rendezvous origin and ignores the debug entry switch", () => {
  expect(pairingEntry("https://vivic.edsionc.top/tv/?rdvBase=https://wrong.invalid", false))
    .toEqual({ kind: "rdv", base: "https://vivic.edsionc.top/rdv" });
  expect(pairingEntry("https://core.example/display?rdv=1&rdvBase=/other", false)).toEqual({ kind: "core" });
});

it("uses the TV alias for a hosted Space claim and preserves the display mode", async () => {
  const base = "https://vivic.edsionc.top/core";
  const destination = "https://vivic.edsionc.top/space/?invite=one&core=" + encodeURIComponent(base);
  const offer = { code: "00000001", secret: "abc", expiresAt: epoch + 600000 };
  const fetchImpl = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json(offer))
    .mockResolvedValueOnce(Response.json({ status: "ready", url: destination }));
  vi.stubGlobal("location", { href: "https://vivic.edsionc.top/tv/?mode=card" });
  const replace = vi.fn();
  const onDestination = vi.fn();
  stop = startDisplayPairing({ rdvBase: "/rdv", replace, fetchImpl, onDestination,
    onOffer: vi.fn(), onConnectionError: vi.fn(), onPaired: vi.fn() });
  await vi.advanceTimersByTimeAsync(2000);
  expect(onDestination.mock.calls[0][0]).toBe("vivic.edsionc.top");
  onDestination.mock.calls[0][2]();
  expect(replace).toHaveBeenCalledExactlyOnceWith(destination.replace("/space/", "/tv/") + "&mode=card");
});

it.each([
  ["https://vivic.edsionc.top/display", "https://vivic.edsionc.top/core"],
  ["https://edsionc.top/display", "https://edsionc.top/vivic/core"],
  ["https://edsionc.top.:8443/display", "https://edsionc.top/vivic/core"],
  ["https://edsionc.top/vivic/space/", "https://edsionc.top/vivic/core"],
  ["https://edsionc.top/vivic/tv/", "https://edsionc.top/vivic/core"],
  ["https://vivic.edsionc.top/space/", "https://edsionc.top/vivic/core"],
  ["https://vivic.edsionc.top/space/", "https://wrong.test/core"],
  ["https://vivic.edsionc.top/space/", "http://vivic.edsionc.top/core"],
  ["https://vivic.edsionc.top/space/", "https://name:password@vivic.edsionc.top/core"],
  ["https://vivic.edsionc.top/space/", "https://vivic.edsionc.top/other"],
  ["https://vivic.edsionc.top/web/", "https://vivic.edsionc.top/core"],
  ["https://wrong.test/space/", "https://wrong.test/core"],
])("rejects hosted display destination %s with Core %s", async (page, base) => {
  const url = page + "?invite=one&core=" + encodeURIComponent(base);
  const offer = { code: "00000001", secret: "abc", expiresAt: epoch + 600000 };
  const fetchImpl = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json(offer))
    .mockResolvedValueOnce(Response.json({ status: "ready", url }));
  const onDestination = vi.fn();
  const onConnectionError = vi.fn();
  stop = startDisplayPairing({ rdvBase: "/rdv", fetchImpl, onDestination, onConnectionError,
    onOffer: vi.fn(), onPaired: vi.fn() });
  await vi.advanceTimersByTimeAsync(2000);
  expect(onConnectionError).toHaveBeenLastCalledWith(true);
  expect(onDestination).not.toHaveBeenCalled();
});
