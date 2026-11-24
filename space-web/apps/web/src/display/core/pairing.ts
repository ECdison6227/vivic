import { coreUrl } from "./coreUrl";

export const DISPLAY_TOKEN_KEY = "vivic.display.token";
const POLL_MS = 2_000;
const START_RETRY_MS = 15_000;
const REQUEST_TIMEOUT_MS = 10_000;

export type PairCode = { code: string; expiresAt: number; qrSecret?: string };
const HOSTED_ORIGIN = "https://vivic.edsionc.top";
const TV_PATH = "/tv/";
export const TV_PAGE = HOSTED_ORIGIN + TV_PATH;
const RDV_BASE = HOSTED_ORIGIN + "/rdv";
const DISPLAY_RELAY_SESSION = "vivic.display.relaySession";
const RELAY_PATH = "/core";
const hostedPaths = ["/space/", TV_PATH];
const publicPairingHosts = ["edsionc.top", "vivic.edsionc.top"];

function isPublicPairingHost(url: URL) {
  return publicPairingHosts.includes(url.hostname.replace(/\.$/, ""));
}

function relayBase(value: unknown): string | undefined {
  if (typeof value !== "string") return;
  try {
    const url = new URL(value);
    if (url.protocol === "https:" && url.origin === HOSTED_ORIGIN && url.pathname === RELAY_PATH && !url.username && !url.password) {
      return url.origin + url.pathname;
    }
  } catch { /* Invalid Core URL. */ }
}

function withTrailingSlash(path: string) {
  return path.endsWith("/") ? path : path + "/";
}

export function pairingEntry(href: string, development = import.meta.env.DEV) {
  const url = new URL(href);
  const hosted = url.origin === HOSTED_ORIGIN && hostedPaths.includes(withTrailingSlash(url.pathname));
  const invite = url.searchParams.get("invite");
  if (hosted) {
    const coreBase = relayBase(url.searchParams.get("core"));
    if (invite && coreBase) return { kind: "invite", invite, coreBase, rdvBase: RDV_BASE } as const;
  }
  if (hosted || (development && url.searchParams.get("rdv") === "1")) {
    return { kind: "rdv", base: ((development && url.searchParams.get("rdvBase")) || RDV_BASE).replace(/\/+$/, "") } as const;
  }
  if (invite !== null) return { kind: "invite", invite } as const;
  return { kind: "core" } as const;
}

function validDestination(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 512 || !value.startsWith("https://")) return false;
  try {
    const url = new URL(value);
    if (url.username || url.password || !url.searchParams.get("invite")) return false;
    if (url.origin !== HOSTED_ORIGIN) {
      return !isPublicPairingHost(url) && url.pathname === "/display";
    }
    return hostedPaths.includes(url.pathname) && !!relayBase(url.searchParams.get("core"));
  } catch { return false; }
}

// Old WebViews can fetch without implementing AbortController. The deadline still ends the UI wait.
async function pairingJson(fetchImpl: typeof fetch, url: string, init: RequestInit, controller?: AbortController, expireOn404 = false) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => { controller?.abort(); reject(new Error("Pairing timed out")); }, REQUEST_TIMEOUT_MS);
  });
  try {
    return await Promise.race([deadline, (async () => {
      const response = await fetchImpl(url, { cache: "no-store", redirect: "error", credentials: "omit", signal: controller?.signal, ...init });
      if (expireOn404 && response.status === 404) return { status: "expired" };
      if (!response.ok) throw new Error("Pairing request failed");
      return response.json();
    })()]);
  } finally { clearTimeout(timer); }
}

export async function redeemInvite(invite: string, { base = "" } = {}) {
  const controller = typeof AbortController === "undefined" ? undefined : new AbortController();
  const data = await pairingJson(fetch, coreUrl(base, "/api/display/pair/redeem"), {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ invite }),
  }, controller);
  if (data?.status !== "approved" || typeof data.token !== "string" || !data.token) throw new Error("Invalid invite");
  return data.token as string;
}

type PairOffer = PairCode & { pollToken: string };

export function readDisplayToken(): string | null {
  try { return localStorage.getItem(DISPLAY_TOKEN_KEY) || null; } catch { return null; }
}

export function storeDisplayToken(token: string | null): boolean {
  try {
    if (token) localStorage.setItem(DISPLAY_TOKEN_KEY, token);
    else localStorage.removeItem(DISPLAY_TOKEN_KEY);
    return true;
  } catch { return false; }
}

export function readRelayDisplaySession(href: string): { base: string; token: string } | null {
  const url = new URL(href);
  if (url.origin !== HOSTED_ORIGIN || !hostedPaths.includes(withTrailingSlash(url.pathname))) return null;
  try {
    const session = JSON.parse(localStorage.getItem(DISPLAY_RELAY_SESSION) ?? "null");
    const base = relayBase(session?.base);
    if (base && typeof session.token === "string" && session.token) return { base, token: session.token };
  } catch { /* Storage is optional. */ }
  return null;
}

export function storeRelayDisplaySession(session: { base: string; token: string } | null): boolean {
  try {
    if (session) localStorage.setItem(DISPLAY_RELAY_SESSION, JSON.stringify(session));
    else localStorage.removeItem(DISPLAY_RELAY_SESSION);
    return true;
  } catch { return false; }
}

export function startDisplayPairing({
  fetchImpl = fetch, mode = "manual", onOffer, onConnectionError, onPaired, onDestination, rdvBase, replace = url => location.replace(url),
}: {
  fetchImpl?: typeof fetch;
  rdvBase?: string;
  mode?: "qr" | "manual";
  replace?: (url: string) => void;
  onDestination?: (host: string, cancel: () => void, confirm: () => void) => void;
  onOffer: (offer: PairCode | null) => void;
  onConnectionError: (error: boolean) => void;
  onPaired: (token: string) => void;
}): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let request: AbortController | undefined;

  function send(url: string, init: RequestInit, expireOn404 = false) {
    request = typeof AbortController === "undefined" ? undefined : new AbortController();
    return pairingJson(fetchImpl, url, init, request, expireOn404);
  }

  const schedule = (next: () => Promise<void>, delay: number) => {
    if (!stopped) timer = setTimeout(() => void next(), delay);
  };
  const schedulePoll = (offer: PairOffer) =>
    schedule(() => poll(offer), Math.max(0, Math.min(POLL_MS, offer.expiresAt - Date.now())));

  async function start() {
    onOffer(null);
    try {
      const data = await send(rdvBase !== undefined ? rdvBase + "/tv" : "/api/display/pair/start", {
        method: "POST",
        ...(rdvBase !== undefined && { headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ kind: "display", mode }) }),
      });
      const offer = { code: data?.code, expiresAt: data?.expiresAt, pollToken: rdvBase !== undefined ? data?.secret : data?.pollToken };
      if (stopped) return;
      if (typeof offer?.code !== "string" || !(rdvBase !== undefined ? /^\d{8}$/ : /^\d{6}$/).test(offer.code) || typeof offer.pollToken !== "string"
        || !offer.pollToken || !Number.isFinite(offer.expiresAt) || offer.expiresAt <= Date.now()) {
        throw new Error("Invalid pairing code");
      }
      const qr = rdvBase !== undefined && mode === "qr";
      if (qr && (typeof data.qrSecret !== "string" || !/^[\w-]{43}$/.test(data.qrSecret))) throw new Error("Missing QR credential");
      onConnectionError(false);
      onOffer({ code: offer.code, expiresAt: offer.expiresAt, ...(qr && { qrSecret: data.qrSecret }) });
      schedulePoll(offer);
    } catch {
      if (stopped) return;
      onConnectionError(true);
      schedule(start, START_RETRY_MS);
    }
  }

  async function poll(offer: PairOffer) {
    if (Date.now() >= offer.expiresAt) return start();
    try {
      const result = rdvBase !== undefined
        ? await send(rdvBase + "/tv/" + offer.code + "?secret=" + encodeURIComponent(offer.pollToken), { method: "GET" }, true)
        : await send("/api/display/pair/poll", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ pollToken: offer.pollToken }) });

      if (stopped) return;
      if (rdvBase !== undefined && result?.status === "ready" && validDestination(result.url)) {
        const destination = new URL(result.url);
        const hostedRelay = destination.origin === HOSTED_ORIGIN && hostedPaths.includes(destination.pathname);
        if (hostedRelay) {
          const current = new URL(location.href);
          if (current.origin === destination.origin && withTrailingSlash(current.pathname) === TV_PATH) {
            destination.pathname = TV_PATH;
          }
          if (current.searchParams.get("mode") === "card") destination.searchParams.set("mode", "card");
        }
        onConnectionError(false);
        // The phone already confirmed. A validated hosted destination on this very origin cannot send the
        // browser anywhere else, so it opens directly; any other host still asks the person to compare.
        if (hostedRelay && typeof location !== "undefined" && destination.origin === location.origin) {
          replace(destination.href);
          return;
        }
        let pending = true;
        onDestination?.(destination.host, () => {
          if (stopped || !pending) return;
          pending = false;
          void start();
        }, () => {
          if (stopped || !pending) return;
          pending = false;
          replace(destination.href);
        });
        return;
      }
      if (rdvBase === undefined && result?.status === "approved" && typeof result.token === "string" && result.token) {
        storeDisplayToken(result.token);
        onPaired(result.token);
        return;
      }
      if (result?.status === "expired") return start();
      if (result?.status !== (rdvBase !== undefined ? "waiting" : "pending")) throw new Error("Invalid pairing status");
      onConnectionError(false);
    } catch {
      if (!stopped) onConnectionError(true);
    }
    schedulePoll(offer);
  }

  void start();
  return () => {
    stopped = true;
    clearTimeout(timer);
    request?.abort();
  };
}
