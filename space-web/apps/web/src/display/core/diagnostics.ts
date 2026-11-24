import { coreUrl } from "./coreUrl";

export type DisplayDiagnostic = (message: string, status?: number) => void;
type NativeError = { type: "webview"; message: string; at: number; id?: number };
declare global {
  interface Window { __vivicReport?: (event: NativeError) => boolean }
}

/** Install only for the lifetime of the paired Core page. Never include an invite, ticket or URL query. */
export function installDisplayDiagnostics(token: string, fetchImpl: typeof fetch = fetch, base = "") {
  let active = true;
  const sent: number[] = [];
  const ua = navigator.userAgent.slice(0, 512);
  const webview = (/\b(?:Chrome|Chromium)\/([\d.]+)/.exec(ua)?.[1] ?? "unknown");
  function send(message: string, status?: number, timestamp = Date.now(), nativeId?: string, settled?: (ok: boolean) => void): boolean {
    const now = Date.now();
    while (sent.length && sent[0] <= now - 60_000) sent.shift();
    if (!active || !token || sent.length >= 5) return false;
    sent.push(now);
    const safeMessage = message.split(token).join("[redacted]")
      .replace(/Bearer\s+[\w.-]+/gi, "Bearer [redacted]")
      .replace(/([?&](?:token|invite|ticket|secret|code)=)[^\s&#)]+/gi, "$1[redacted]")
      .slice(0, 2048);
    const body = { kind: "display", id: nativeId ?? now.toString(36) + "-" + Math.random().toString(36).slice(2),
      timestamp, version: "1.2.0", route: "/display", isFatal: false,
      message: safeMessage, ua, webview, status };
    void fetchImpl(coreUrl(base, "/api/display/diagnostics"), {
      method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      redirect: "error", cache: "no-store", body: JSON.stringify(body),
    }).then(response => settled?.(response.ok), () => settled?.(false));
    return true;
  }
  const error = (event: ErrorEvent) => send("JavaScript: " + event.message);
  const rejection = (event: PromiseRejectionEvent) => {
    const reason: unknown = event.reason;
    send("Unhandled rejection: " + (reason instanceof Error ? reason.message : typeof reason === "string" ? reason : "unknown"));
  };
  // evaluateJavascript needs a synchronous boolean. Android retries the oldest
  // journal entry until a subsequent call observes the Core's acknowledgement.
  let inFlight: string | undefined;
  let acknowledged: string | undefined;
  const native = (event: NativeError) => {
    if (!active || !event || event.type !== "webview" || typeof event.message !== "string"
      || !Number.isSafeInteger(event.at) || event.at < 0) return false;
    if (event.id === undefined) return send("WebView: " + event.message, undefined, event.at);
    if (!Number.isSafeInteger(event.id) || event.id < 1) return false;
    const id = "webview-" + event.at + "-" + event.id;
    if (acknowledged === id) return true;
    if (!inFlight && send("WebView: " + event.message, undefined, event.at, id, ok => {
      inFlight = undefined;
      if (ok) acknowledged = id;
    })) inFlight = id;
    return false;
  };
  window.__vivicReport = native;
  window.addEventListener("error", error);
  window.addEventListener("unhandledrejection", rejection);
  return { report: send, stop() {
    active = false;
    window.removeEventListener("error", error);
    window.removeEventListener("unhandledrejection", rejection);
    if (window.__vivicReport === native) delete window.__vivicReport;
  } };
}
