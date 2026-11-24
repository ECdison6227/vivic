import type { SyncChannel } from "./channel";
import type { SyncMessage } from "./protocol";
import { OWNER_ONLINE_BUILD } from "@/online/mode";
import { ownerScope } from "@/hosted/ownerScope";

/**
 * Single CONTROL_OWNER election. Primary: Web Locks API (exclusive lock
 * `vivic:control-owner:lock`, steal for takeover). Fallback when navigator.locks
 * is unavailable: BroadcastChannel heartbeat — the oldest live heartbeat wins.
 * A second control tab runs read-only with a visible takeover option; on
 * takeover the old owner demotes itself via the `takeover` broadcast.
 */

export type OwnerMode = "owner" | "readonly";

export interface LockHandle {
  release: () => void;
  onRevoked: (cb: () => void) => void;
}

export interface LockProvider {
  /**
   * Resolve with a handle once granted, `null` when ifAvailable and busy.
   * With `steal`, a held lock is revoked (holder notified via onRevoked).
   */
  request: (
    name: string,
    opts: { ifAvailable?: boolean; steal?: boolean },
  ) => Promise<LockHandle | null>;
}

const LOCK_NAME = "vivic:control-owner:lock";
const HEARTBEAT_MS = 1200;
const ELECT_WAIT_MS = 700;
const STALE_MS = 3600;
const RETRY_MS = 2000;

/** Browser Web Locks adapter. */
export const webLockProvider: LockProvider | null =
  typeof navigator !== "undefined" && "locks" in navigator
    ? {
        request: (name, opts) =>
          new Promise((resolveOuter) => {
            let releaseFn: (() => void) | undefined;
            let revokedCb: (() => void) | undefined;
            const p = navigator.locks.request(
              name,
              { ifAvailable: opts.ifAvailable, steal: opts.steal },
              (lock) => {
                if (lock === null) {
                  resolveOuter(null);
                  return;
                }
                return new Promise<void>((release) => {
                  releaseFn = release;
                  resolveOuter({
                    release: () => releaseFn?.(),
                    onRevoked: (cb) => {
                      revokedCb = cb;
                    },
                  });
                });
              },
            );
            // Safari never revokes on steal; Chrome resolves p after release.
            void p.catch(() => { resolveOuter(null); revokedCb?.(); });
          }),
      }
    : null;

export interface OwnerManagerDeps {
  channel: SyncChannel;
  instanceId: string;
  lockProvider?: LockProvider | null;
  onModeChange?: (mode: OwnerMode) => void;
  heartbeatMs?: number;
  electWaitMs?: number;
  staleMs?: number;
}

export interface OwnerManager {
  mode: () => OwnerMode;
  start: () => Promise<void>;
  takeover: () => void;
  stop: () => void;
}

export const createOwnerManager = (
  deps: OwnerManagerDeps,
): OwnerManager => {
  const heartbeatMs = deps.heartbeatMs ?? HEARTBEAT_MS;
  const electWaitMs = deps.electWaitMs ?? ELECT_WAIT_MS;
  const staleMs = deps.staleMs ?? STALE_MS;

  let mode: OwnerMode = "readonly";
  let handle: LockHandle | null = null;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let lastOwnerSeenAt = 0;
  let currentOwnerId = "";
  let stopped = false;

  const setMode = (next: OwnerMode) => {
    if (mode !== next) {
      mode = next;
      deps.onModeChange?.(next);
    }
  };

  const ownerMsg = (status: "on" | "off" | "takeover"): SyncMessage => ({
    type: "owner",
    canvasId: "",
    epoch: deps.instanceId,
    version: 0,
    seq: 0,
    requestId: `owner-${status}-${deps.instanceId}-${Date.now()}`,
    payload: { status, ownerId: deps.instanceId },
  });

  const provider = deps.lockProvider === undefined ? webLockProvider : deps.lockProvider;

  // ---- heartbeat fallback ----
  const startHeartbeat = () => {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    heartbeatTimer = setInterval(() => {
      if (stopped || mode !== "owner") return;
      deps.channel.post(ownerMsg("on"));
    }, heartbeatMs);
    deps.channel.post(ownerMsg("on"));
  };

  // Read-only fallback tabs re-elect when the heartbeats go stale (owner
  // closed without an `off` message).
  const watcherTimer = setInterval(() => {
    if (stopped || provider || mode === "owner") return;
    if (currentOwnerId && Date.now() - lastOwnerSeenAt > staleMs) {
      currentOwnerId = "";
      void elect();
    }
  }, heartbeatMs);

  const becomeOwnerFallback = () => {
    setMode("owner");
    currentOwnerId = deps.instanceId;
    startHeartbeat();
  };

  const tryElectFallback = async () => {
    lastOwnerSeenAt = 0;
    await new Promise((r) => setTimeout(r, electWaitMs));
    if (stopped || mode === "owner") return;
    const now = Date.now();
    if (
      currentOwnerId &&
      lastOwnerSeenAt > 0 &&
      now - lastOwnerSeenAt < staleMs
    ) {
      setMode("readonly");
      return;
    }
    becomeOwnerFallback();
  };

  let generation = 0;
  let acquiring = false;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  const demote = () => {
    generation++;
    acquiring = false;
    clearTimeout(retryTimer);
    handle?.release();
    handle = null;
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    heartbeatTimer = null;
    setMode("readonly");
    if (provider && !stopped) retryTimer = setTimeout(() => void elect(), RETRY_MS);
  };

  const unsubscribe = deps.channel.subscribe((msg) => {
    if (stopped || msg.type !== "owner") return;
    const { status, ownerId } = msg.payload;
    if (ownerId === deps.instanceId) return;
    if (status === "takeover") {
      demote();
      currentOwnerId = ownerId;
      lastOwnerSeenAt = Date.now();
      return;
    }
    if (status === "on") {
      currentOwnerId = ownerId;
      lastOwnerSeenAt = Date.now();
      if (!provider && mode === "owner") demote();
      return;
    }
    if (status === "off") {
      if (ownerId === currentOwnerId) {
        currentOwnerId = "";
        lastOwnerSeenAt = 0;
      }
      // Slot freed: any read-only control tab claims it (a tab that joined
      // after the previous owner's announce never saw the `on`).
      if (mode === "readonly") void elect();
    }
  });

  const acquire = async (steal: boolean) => {
    if (!provider || stopped || (!steal && (acquiring || mode === "owner"))) return;
    const attempt = ++generation;
    clearTimeout(retryTimer);
    acquiring = true;
    const got = await provider.request(LOCK_NAME + (OWNER_ONLINE_BUILD ? ownerScope() : ""), {
      ifAvailable: !steal, steal,
    }).catch(() => null);
    if (stopped || generation !== attempt) {
      got?.release();
      return;
    }
    acquiring = false;
    if (!got) { demote(); return; }
    handle = got;
    handle.onRevoked(() => { if (handle === got) demote(); });
    setMode("owner");
    deps.channel.post(ownerMsg(steal ? "takeover" : "on"));
  };

  const elect = () => provider ? acquire(false) : tryElectFallback();

  return {
    mode: () => mode,
    start: async () => {
      stopped = false;
      await elect();
    },
    takeover: () => {
      if (stopped || mode === "owner") return;
      if (provider) void acquire(true);
      else {
        setMode("owner");
        deps.channel.post(ownerMsg("takeover"));
        startHeartbeat();
      }
    },
    stop: () => {
      stopped = true;
      clearInterval(watcherTimer);
      clearTimeout(retryTimer);
      if (mode === "owner") deps.channel.post(ownerMsg("off"));
      demote();
      unsubscribe();
    },
  };
};
