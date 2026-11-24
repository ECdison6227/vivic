import { useEffect, useState, useSyncExternalStore } from "react";
import { DevPanel } from "@/dev/DevPanel";
import { applyUrlTheme } from "@/lib/urlTheme";
import { DisplayApp } from "./DisplayApp";
import { CanvasView } from "@/canvas/CanvasView";
import { canvasStore } from "@/state/canvasStore";
import { startCoreBoard } from "@/sync/coreMirror";
import { getDisplayRuntime, getDisplayStatus, subscribeDisplayStatus, type DisplayRuntime } from "@/sync/browserRuntime";
import { FileScopeContext } from "@/files/FileScopeContext";
import { FullscreenHint } from "./FullscreenHint";
import "@/components/surface/surface.css";
import "@/control/surface-control.css";
import "./display.css";

declare global {
  interface Window {
    __vivic?: {
      dispatch: (raw: unknown) => unknown;
      internal: (action: unknown) => unknown;
      getState: () => unknown;
      status?: () => unknown;
    };
  }
}

const params = new URLSearchParams(window.location.search);
const isDevPanel = import.meta.env.DEV && params.get("dev") === "1";
const pinnedCanvasId = params.get("canvasId") ?? undefined;
/** Single-screen mode: the user page hosts this stage underneath its own controls. */
const embedded = params.get("embedded") === "1";
/** Vivic Display without the computer page: a read-only board straight from Vivic Core. */
const coreBoard = params.get("source") === "core";

/**
 * /display — full-window stage with a dismissible browser-fullscreen hint.
 * No persistent nav/settings chrome. ?dev=1 is restricted to development builds.
 */
export const DesktopDisplayApp = () => {
  const fileCanvasId = useSyncExternalStore(subscribeDisplayStatus, () => getDisplayStatus()?.canvasId ?? null);
  const requestedCanvasReady = useSyncExternalStore(subscribeDisplayStatus, () => {
    const status = getDisplayStatus();
    return Boolean(status?.hydrated && (!pinnedCanvasId || status.canvasId === pinnedCanvasId));
  }, () => false);
  const [hasHydratedRequestedCanvas, setHasHydratedRequestedCanvas] = useState(false);
  const [minimumLoadingTimeElapsed, setMinimumLoadingTimeElapsed] = useState(false);
  const loadingLeaving = hasHydratedRequestedCanvas && minimumLoadingTimeElapsed;

  useEffect(() => {
    if (requestedCanvasReady || coreBoard) setHasHydratedRequestedCanvas(true);
  }, [requestedCanvasReady]);

  useEffect(() => {
    const timer = window.setTimeout(() => setMinimumLoadingTimeElapsed(true), 1200);
    return () => window.clearTimeout(timer);
  }, []);

  useEffect(() => {
    let runtime: DisplayRuntime | undefined;
    applyUrlTheme();
    if (coreBoard) return startCoreBoard(canvasStore);
    void getDisplayRuntime(pinnedCanvasId).then((r) => {
      runtime = r;
      if (import.meta.env.DEV && window.__vivic) {
        window.__vivic.status = () => r.getStatus();
      }
    });
    if (import.meta.env.DEV) {
      window.__vivic = {
        dispatch: (raw) => canvasStore.dispatch(raw),
        internal: (action) =>
          canvasStore.internal(
            action as Parameters<typeof canvasStore.internal>[0],
          ),
        getState: () => canvasStore.getState(),
        status: () => runtime?.getStatus(),
      };
    }
  }, []);

  return (
    <FileScopeContext value={fileCanvasId}><DisplayApp coreBoard={coreBoard} embedded={embedded} renderCanvas={theme => <CanvasView resolvedTheme={theme} />}>
      {!embedded && <FullscreenHint />}
      {isDevPanel && <DevPanel />}
      <div
        className="vivic-space-loading"
        data-state={loadingLeaving ? "leaving" : "loading"}
        role="status"
        aria-live="polite"
        aria-hidden={loadingLeaving || undefined}
      >
        <div className="vivic-space-loading-content">
          <span>正在加载</span>
        </div>
      </div>
    </DisplayApp></FileScopeContext>
  );
};
