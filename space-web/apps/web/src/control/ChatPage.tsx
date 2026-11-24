import { useEffect, useState, type ReactNode } from "react";
import { SurfaceIcon } from "@/components/surface/SurfacePrimitives";
import type { ResolvedCard } from "@/commands/references";
import type { Attachment } from "@/ai/attachments";
import type { ControlHost } from "@/sync/controlHost";
import { ChatComposer, type ClarifyState } from "./ChatComposer";
import { ChatStatusLine } from "./ChatStatusLine";
import { UserCardLayer, useUserPageDrop } from "./UserCardLayer";
import { UserCanvasControls } from "./UserCanvasControls";
import { ConnectedSources } from "@/connections/ConnectedSources";
import { FileUploadButton } from "@/files/FileUploadButton";
import { ReminderCenter } from "./ReminderCenter";
import { RealtimeVoiceControl } from "./RealtimeVoiceControl";
import { useRealtimeActive } from "@/ai/realtimeSession";
import { useSpaceMode } from "./spaceMode";

interface ChatPageProps {
  hidden: boolean;
  host: ControlHost;
  theme: "light" | "dark";
  feedback: string | null;
  notice?: ReactNode;
  disabled: boolean;
  ownerKey: string;
  clarify: ClarifyState | null;
  suggestions: string[];
  backendOnline: boolean | null;
  busy: boolean;
  onSubmit: (text: string, attachments?: Attachment[], options?: { cancelRunning?: boolean }) => void;
  onPickClarify: (candidate: ResolvedCard) => void;
  onPreviewClarify: (candidate: ResolvedCard) => void;
  onCancelClarify: () => void;
  onCancel: () => void;
  onOpenSettings: () => void;
  onOpenServices: () => void;
  onOpenDisplay: (canvasId?: string) => void;
}

const STATUS_VISIBLE_MS = 6000;
const QUIET_SUCCESS_FEEDBACK = new Set(["已保存", "已完成。", "已完成并保存。"]);

/**
 * 用户使用页: the shared background, settings and Space controls
 * and one text/voice input. No conversation is kept — results appear on the
 * Display. Cards the user drags in from the Display float where they land.
 */
export const ChatPage = ({ hidden, host, theme, feedback, notice, onOpenSettings, onOpenServices, onOpenDisplay, ...composer }: ChatPageProps) => {
  const drop = useUserPageDrop(host);
  const voiceMode = useRealtimeActive();
  const [spaceMode, setSpaceMode] = useSpaceMode();
  const single = spaceMode === "single" && !hidden;
  const [fileMessage, setFileMessage] = useState("");
  useEffect(() => {
    if (!fileMessage.startsWith("已保存")) return;
    const timer = setTimeout(() => setFileMessage(""), STATUS_VISIBLE_MS);
    return () => clearTimeout(timer);
  }, [fileMessage]);
  // One transient status line (progress, a question, an error), never a log.
  const displayFeedback = feedback && !QUIET_SUCCESS_FEEDBACK.has(feedback.trim()) ? feedback : null;
  const [fresh, setFresh] = useState(false);
  const sticky = composer.busy || Boolean(composer.clarify);
  useEffect(() => {
    // Reveal each new status, then let it fade; the text stays for assistive tech.
    // oxlint-disable-next-line react/set-state-in-effect
    setFresh(Boolean(displayFeedback));
    if (!displayFeedback) return;
    const timer = setTimeout(() => setFresh(false), STATUS_VISIBLE_MS);
    return () => clearTimeout(timer);
  }, [displayFeedback]);

  return (
    <div className="vivic-chat" hidden={hidden} data-vivic-chat data-space-mode={spaceMode} {...drop.handlers}>
      {single && <iframe className="vivic-single-space" src="/display?embedded=1" title="Vivic Space" data-vivic-single-space />}
      <UserCardLayer host={host} theme={theme} layerRef={drop.layerRef} receiving={drop.receiving} notice={drop.notice} onNotice={drop.setNotice} />
      <header className="vivic-chat-header">
        <div className="vivic-header-start">
          <button type="button" className="vivic-round-button" onClick={onOpenSettings}
            aria-label="设置" title="设置" data-vivic-open-settings>
            <SurfaceIcon name="gear" size={20} aria-hidden="true" />
          </button>
          <button type="button" className="vivic-round-button" onClick={onOpenServices}
            aria-label="应用与生活服务" title="应用与生活服务" data-vivic-open-services>
            <SurfaceIcon name="apps" size={20} aria-hidden="true" />
          </button>
          <ReminderCenter host={host} disabled={composer.disabled} theme={theme} />
          <button type="button" className="vivic-round-button" aria-pressed={spaceMode === "single"}
            onClick={() => setSpaceMode(spaceMode === "single" ? "dual" : "single")}
            aria-label={spaceMode === "single" ? "切换到双屏：画布在另一块屏幕" : "切换到单屏：在这里显示画布"}
            title={spaceMode === "single" ? "单屏模式（点击切换到双屏）" : "双屏模式（点击切换到单屏）"} data-vivic-space-mode>
            {spaceMode === "single"
              ? <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" aria-hidden="true"><rect x="3" y="5" width="18" height="13" rx="3" /><path d="M9 21h6" strokeLinecap="round" /></svg>
              : <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" aria-hidden="true"><rect x="2" y="7" width="11" height="9" rx="2" /><rect x="15" y="4" width="7" height="13" rx="2" /><path d="M5 20h5" strokeLinecap="round" /></svg>}
          </button>
        </div>
        <UserCanvasControls host={host} theme={theme} onOpenDisplay={onOpenDisplay} />
        {notice}
      </header>
      <div className="vivic-chat-space" />
      <div className="vivic-chat-footer">
        <RealtimeVoiceControl host={host} />
        {fileMessage && <p className="vivic-file-message vivic-upload-status" role="status">{fileMessage}</p>}
        <ChatStatusLine text={displayFeedback} visible={fresh || sticky} busy={composer.busy} onCancel={composer.onCancel} />
        <div hidden={voiceMode} className="vivic-composer-slot">
        <ChatComposer {...composer} onOpenConnectionSettings={() => {
          if (window.location.hash !== "#settings-connections") window.location.hash = "settings-connections";
          onOpenSettings();
        }} menuActions={close => <>
          <FileUploadButton host={host} disabled={composer.disabled || composer.busy} compact onPick={close} onStatus={setFileMessage} />
          <ConnectedSources host={host} disabled={composer.disabled} onConfigure={onOpenServices} />
        </>} />
        </div>
      </div>
    </div>
  );
};








