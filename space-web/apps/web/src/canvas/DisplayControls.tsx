import { SurfaceIcon } from "@/components/surface/SurfacePrimitives";
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { CardPortal } from "@/cards/CardPortal";
import { Button } from "@/components/ui/button";
import { useVivicState } from "@/state/canvasStore";
import type { CardRecord } from "@/contracts";
import { useCoreFlags } from "./coreActions";
import {
  getDisplayStatus, subscribeDisplayStatus, requestCardSurface, requestCardFocus, requestCanvasFit, requestFocusRestore,
} from "@/sync/browserRuntime";

const InteractionContext = createContext(false);

/** Owner status is event driven and shared by every card action. */
export function DisplayInteractionProvider({ children }: { children: ReactNode }) {
  const [enabled, setEnabled] = useState(() => Boolean(getDisplayStatus()?.canInteract));
  useEffect(() => {
    const update = () => setEnabled(Boolean(getDisplayStatus()?.canInteract));
    update();
    return subscribeDisplayStatus(update);
  }, []);
  return <InteractionContext.Provider value={enabled}>{children}</InteractionContext.Provider>;
}

export function DisplayCardActions({ card, title, focused }: { card: CardRecord; title: string; focused: boolean }) {
  const enabled = useContext(InteractionContext);
  const cardId = card.id;
  const core = useCoreFlags(getDisplayStatus()?.canvasId ?? "", card);
  return <div className="vivic-display-card-actions nodrag nopan" role="group" aria-label={`${title}的操作`}>
    <button type="button" disabled={!enabled} aria-label={`${focused ? "取消聚焦" : "聚焦"}：${title}`} title={focused ? "恢复之前视图" : "聚焦这张卡片"}
      onClick={() => focused ? requestFocusRestore() : requestCardFocus(cardId)}><SurfaceIcon name="point" size={13} aria-hidden />{focused ? "取消聚焦" : "聚焦"}</button>
    <button type="button" disabled={!enabled} aria-label={`传送到用户页：${title}`} title="传送到用户页编辑，无需跨标签页拖拽" onClick={() => requestCardSurface(cardId, "user")}><SurfaceIcon name="share" size={13} aria-hidden />传送</button>
    {core.enabled && <>
      <span className="vivic-display-card-actions-sep" aria-hidden />
      <button type="button" aria-pressed={core.pinned} data-on={core.pinned || undefined} aria-label={`${core.pinned ? "取消固定到手机" : "固定到手机首页"}：${title}`}
        title={core.pinned ? "已固定在手机首页，点一下取消" : "固定到手机首页，一直显示"} onClick={() => void core.togglePinned()}><SurfaceIcon name="pin" size={13} aria-hidden />{core.pinned ? "已固定" : "固定"}</button>
      <button type="button" aria-pressed={core.saved} data-on={core.saved || undefined} aria-label={`${core.saved ? "取消保存" : "保存"}：${title}`}
        title={core.saved ? "已保存，不会自动归档" : "保存，不会过一天自动归档"} onClick={() => void core.toggleSaved()}><SurfaceIcon name="heart" size={13} aria-hidden />{core.saved ? "已保存" : "保存"}</button>
      {card.type === "CoreCard" && <button type="button" aria-label={`收起：${title}`} title={card.sourceData.coreId.startsWith("panel:") ? "只从这块画布收起，手机首页不受影响" : "从画布收起，在手机历史里还能找到"}
        onClick={() => void core.archive()}><SurfaceIcon name="minimize" size={13} aria-hidden />收起</button>}
    </>}
  </div>;
}

export function DisplayControls({ theme }: { theme: "light" | "dark" }) {
  const enabled = useContext(InteractionContext);
  const focus = useVivicState(state => state.focus);
  const canvasId = getDisplayStatus()?.canvasId ?? "";
  return <nav className={`vivic-canvas-controls${theme === "dark" ? " dark" : ""}`} aria-label="展示画布操作">
    <CardPortal key={canvasId} surface="display" canvasId={canvasId} disabled={!enabled} theme={theme} onTransfer={requestCardSurface}
      onFocus={requestCardFocus} onFit={requestCanvasFit} onRestore={requestFocusRestore} />
    <div>{!enabled && <p className="vivic-canvas-connection" role="status">保持用户页打开，即可操作画布</p>}
      <div className="vivic-view-buttons">
        <Button variant="ghost" size="sm" disabled={!enabled} onClick={requestCanvasFit}><SurfaceIcon name="expand" size={15} aria-hidden />显示全部</Button>
        <Button variant="ghost" size="sm" disabled={!enabled || !focus} onClick={requestFocusRestore}><SurfaceIcon name="refresh" size={15} aria-hidden />恢复视图</Button>
      </div>
    </div>
  </nav>;
}
