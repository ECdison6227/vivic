import { useEffect, useSyncExternalStore } from "react";
import type { PendingCard, RealtimeSnapshot } from "@/ai/realtimeVoice";
import { isRealtimeActive as isActive, realtimeVoice, setRealtimeEnvelopeHandler, useRealtimeSnapshot } from "@/ai/realtimeSession";
import { buildCanvasContext } from "@/ai/api";
import { focusResponseActions } from "@/commands/responseFocus";
import { canvasStore } from "@/state/canvasStore";
import type { ControlHost } from "@/sync/controlHost";
import "./realtimeVoice.css";

const FADE_SETTLED_MS = 2600;


/** Coarse clock so settled chips fade out without reading time during render. */
const clockListeners = new Set<() => void>();
let clockNow = Date.now();
let clockTimer: ReturnType<typeof setInterval> | undefined;
const subscribeClock = (listener: () => void) => {
  clockListeners.add(listener);
  clockTimer ??= setInterval(() => { clockNow = Date.now(); clockListeners.forEach((l) => l()); }, 500);
  return () => { clockListeners.delete(listener); if (!clockListeners.size) { clearInterval(clockTimer); clockTimer = undefined; } };
};
const getClock = () => clockNow;

/**
 * Wires voice into the canvas: cards land through the same host.dispatch as typed
 * requests, and the relay always knows the current canvas so voice can say “这张卡”.
 */
const useRealtimeCanvas = (host: ControlHost, active: boolean) => {
  useEffect(() => {
    setRealtimeEnvelopeHandler((raw) => {
      const envelope = raw as Parameters<ControlHost["dispatch"]>[0] & { actions: Parameters<typeof focusResponseActions>[0] };
      if (!envelope || !Array.isArray(envelope.actions)) return false;
      const result = host.dispatch({ ...envelope, actions: focusResponseActions(envelope.actions, canvasStore.getState()) });
      if (!result.ok) console.warn("[realtime] card dispatch rejected:", result.error);
      return result.ok;
    });
    return () => setRealtimeEnvelopeHandler(null);
  }, [host]);

  useEffect(() => {
    if (!active) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const push = () => {
      const canvasId = host.getSnapshot().activeCanvasId;
      if (canvasId) realtimeVoice.setCanvasContext(buildCanvasContext(canvasStore.getState(), canvasId));
    };
    push();
    const unsubscribe = canvasStore.subscribe(() => { clearTimeout(timer); timer = setTimeout(push, 300); });
    return () => { clearTimeout(timer); unsubscribe(); };
  }, [host, active]);

  useEffect(() => () => realtimeVoice.stop(), []);
};

const statusLabel: Record<RealtimeSnapshot["status"], string> = {
  idle: "",
  connecting: "正在连接…",
  listening: "在听，直接说就行",
  "user-speaking": "在听",
  "assistant-speaking": "Vivic",
  error: "",
};

const Orb = () => <><span className="vivic-rt-orb-core" aria-hidden="true" /><span className="vivic-rt-orb-ring" aria-hidden="true" /></>;

/** Composer button: the one voice entry on the page. */
export const RealtimeVoiceButton = ({ disabled }: { disabled?: boolean }) => {
  const snapshot = useRealtimeSnapshot();
  return (
    <span className="vivic-rt vivic-rt-inline" data-status={snapshot.status}>
      <button type="button" className="vivic-rt-orb vivic-rt-orb-small" disabled={disabled || snapshot.status === "connecting"}
        aria-label="开始实时语音" title="和 Vivic 说话" data-vivic-realtime-start
        onClick={() => { void realtimeVoice.start(); }}>
        <Orb />
      </button>
    </span>
  );
};

const CardChip = ({ card }: { card: PendingCard }) => (
  <li className="vivic-rt-card" data-state={card.state}>
    <span className="vivic-rt-card-dot" aria-hidden="true" />
    <span className="vivic-rt-card-text">
      {card.state === "confirm" ? "确认执行卡包操作？" : card.state === "pending" ? "正在生成" : card.state === "ready" ? "已放到画布" : card.state === "cancelled" ? "已取消" : card.state === "question" ? "还差一点信息" : card.state === "info" ? "查好了" : "没成功"}
      <em>{(card.state === "failed" || card.state === "info") && card.reason ? card.reason : card.objective}</em>
    </span>
    {card.state === "confirm" && <>
      <button type="button" onClick={() => realtimeVoice.decideConnect(card.callId, true)}>确认执行</button>
      <button type="button" onClick={() => realtimeVoice.decideConnect(card.callId, false)}>取消</button>
    </>}
  </li>
);

/** Voice mode: replaces the composer while a realtime session is open. */
export const RealtimeVoiceControl = ({ host }: { host: ControlHost }) => {
  const snapshot = useRealtimeSnapshot();
  const active = isActive(snapshot);
  useRealtimeCanvas(host, active);
  const now = useSyncExternalStore(subscribeClock, getClock);
  const recent = snapshot.cards.filter((c) => c.state !== "confirm" && (c.state === "pending" || now - (c.settledAt ?? now) < FADE_SETTLED_MS)).slice(-3);

  const visibleCards = [...recent, ...snapshot.cards.filter(c => c.state === "confirm")];

  if (!active && snapshot.status !== "error" && visibleCards.length === 0) return null;
  const line = snapshot.status === "assistant-speaking" ? snapshot.assistantText
    : snapshot.status === "user-speaking" ? snapshot.userText : (snapshot.assistantText || snapshot.userText);

  return (
    <div className="vivic-rt" data-status={snapshot.status} data-vivic-realtime>
      {visibleCards.length > 0 && <ul className="vivic-rt-cards" aria-live="polite">{visibleCards.map((c) => <CardChip key={c.callId} card={c} />)}</ul>}
      {(active || snapshot.status === "error") && <div className="vivic-rt-bar">
        <span className="vivic-rt-orb" aria-hidden="true"><Orb /></span>
        <p className="vivic-rt-line" aria-live="polite">
          <span className="vivic-rt-status">{snapshot.status === "error" ? snapshot.error : statusLabel[snapshot.status]}</span>
          {active && line && <span className="vivic-rt-text" data-speaker={snapshot.status === "assistant-speaking" ? "vivic" : "user"}>{line}</span>}
        </p>
        <button type="button" className="vivic-rt-end" onClick={() => realtimeVoice.stop()}
          aria-label={active ? "结束语音，回到打字" : "关闭"} title={active ? "结束语音" : "关闭"} data-vivic-realtime-stop>
          <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" stroke="currentColor" strokeWidth="2" strokeLinecap="round" /></svg>
        </button>
      </div>}
    </div>
  );
};

