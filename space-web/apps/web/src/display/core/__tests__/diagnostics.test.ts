// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { installDisplayDiagnostics } from "../diagnostics";

let stop: (() => void) | undefined;
afterEach(() => { stop?.(); vi.useRealTimers(); });

it("authenticates on the paired Core origin, removes secrets, and shares a rolling minute limit across sources", () => {
  vi.useFakeTimers();
  const fetchImpl = vi.fn<typeof fetch>(async () => new Response());
  const diagnostics = installDisplayDiagnostics("display-token", fetchImpl);
  stop = diagnostics.stop;
  const native = window.__vivicReport!;
  const at = Date.now();
  expect(native({ type: "webview", message: "SSL", at })).toBe(true);
  window.dispatchEvent(new ErrorEvent("error", { message: "GET /display?invite=invite-value Bearer display-token" }));
  diagnostics.report("Snapshot failed", 503);
  const rejection = Object.assign(new Event("unhandledrejection"), { reason: new Error("request failed") });
  window.dispatchEvent(rejection);
  vi.advanceTimersByTime(30_000);
  expect(native({ type: "webview", message: "crash", at })).toBe(true);
  expect(native({ type: "webview", message: "again", at })).toBe(false);
  expect(fetchImpl).toHaveBeenCalledTimes(5);
  const [url, init] = fetchImpl.mock.calls[2];
  expect(url).toBe("/api/display/diagnostics");
  expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer display-token");
  expect(JSON.parse(String(init?.body))).toMatchObject({ route: "/display", kind: "display", status: 503, ua: navigator.userAgent });
  expect(fetchImpl.mock.calls[1][1]?.body).not.toMatch(/invite-value|display-token/);
  vi.advanceTimersByTime(30_000);
  expect(native({ type: "webview", message: "new", at })).toBe(true);
  stop();
  expect(window.__vivicReport).toBeUndefined();
  expect(native({ type: "webview", message: "after logout", at })).toBe(false);
  window.dispatchEvent(rejection);
  expect(fetchImpl).toHaveBeenCalledTimes(6);
});

it("does not send anything without display authentication", () => {
  const fetchImpl = vi.fn();
  const diagnostics = installDisplayDiagnostics("", fetchImpl);
  stop = diagnostics.stop;
  diagnostics.report("test");
  expect(fetchImpl).not.toHaveBeenCalled();
});

it("acknowledges a native journal entry only after Core accepts it and retries with the same id", async () => {
  const fetchImpl = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(new Response());
  stop = installDisplayDiagnostics("display-token", fetchImpl).stop;
  const event = { id: 7, at: 123, type: "webview", message: "renderer restarted" } as const;
  expect(window.__vivicReport!(event)).toBe(false);
  expect(window.__vivicReport!(event)).toBe(false);
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  await Promise.resolve();
  expect(window.__vivicReport!(event)).toBe(false);
  await Promise.resolve();
  expect(window.__vivicReport!(event)).toBe(true);
  const ids = fetchImpl.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).id);
  expect(ids).toEqual(["webview-123-7", "webview-123-7"]);
});
