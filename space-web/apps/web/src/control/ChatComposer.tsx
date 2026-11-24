import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { ComposerMenu } from "./ComposerMenu";
import { ComposerBar } from "./ComposerBar";
import { SurfaceIcon } from "@/components/surface/SurfacePrimitives";
import { getSpeechSnapshot, subscribeSpeech } from "@/ai/speech";
import type { ResolvedCard } from "@/commands/references";
import type { CommandClarifyAction } from "@/commands/parse";
import { RealtimeVoiceButton } from "./RealtimeVoiceControl";
import { ImageAttachment } from "./ImageAttachment";
import type { Attachment } from "@/ai/attachments";
import { getProvidersStatus } from "@/ai/api";
import { consumeTemplateDraft, readTemplateDraft } from "./draftTransfer";

export interface ClarifyState {
  action: CommandClarifyAction;
  canvasId?: string;
  candidates: ResolvedCard[];
  prompt: string;
  choiceId?: string;
  expiresAt?: number;
  taskId?: string;
  numbers?: number[];
}

interface ChatComposerProps {
  menuActions?: (close: () => void) => ReactNode;
  disabled: boolean;
  clarify: ClarifyState | null;
  suggestions?: string[];
  backendOnline: boolean | null;
  onSubmit: (text: string, attachments?: Attachment[]) => void;
  ownerKey?: string;
  onPickClarify: (candidate: ResolvedCard) => void;
  onPreviewClarify?: (candidate: ResolvedCard) => void;
  onCancelClarify: () => void;
  busy: boolean;
  onCancel: () => void;
  /** Opens settings → 连接, for service / model status pills. */
  onOpenConnectionSettings?: () => void;
}

/**
 * The user page's only input: text, the + image draft and the press-to-talk
 * mic share one bar (图一). Choices, suggestions and progress sit above it.
 */
export const ChatComposer = ({
  disabled,
  clarify,
  suggestions = [],
  backendOnline,
  onSubmit,
  onPickClarify,
  onPreviewClarify,
  onCancelClarify,
  busy,
  ownerKey = "control",
  menuActions,
  onOpenConnectionSettings,
}: ChatComposerProps) => {
  const templateDraft = useMemo(readTemplateDraft, []);
  const [text, setText] = useState(templateDraft);
  useEffect(() => { if (templateDraft) consumeTemplateDraft(templateDraft); }, [templateDraft]);
  const composing = useRef(false);
  const latestDraft = useRef(text); latestDraft.current = text;
  const [templateNotice, setTemplateNotice] = useState("");
  useEffect(() => {
    const receive = (event: Event) => {
      const draft: unknown = (event as CustomEvent).detail;
      if (typeof draft !== "string" || draft.length > 2000) return;
      if (latestDraft.current.trim()) setTemplateNotice("已有草稿已保留。发送或清空后，可再次从新手引导选择示例。");
      else { setText(draft); setTemplateNotice(""); }
      consumeTemplateDraft(draft);
    };
    window.addEventListener("vivic:template-draft", receive);
    return () => window.removeEventListener("vivic:template-draft", receive);
  }, []);
  const [attachment, setAttachment] = useState<Attachment | null>(null);
  const [imageProcessing, setImageProcessing] = useState(false);
  const [imageReset, setImageReset] = useState(0);
  const [visionAvailable, setVisionAvailable] = useState(false);
  const [modelConnection, setModelConnection] = useState<{ connected: boolean; name: string } | null>(null);
  const speech = useSyncExternalStore(subscribeSpeech, getSpeechSnapshot);
  useEffect(() => {
    let active = true;
    const clear = () => { setAttachment(null); setImageReset(value => value + 1); };
    const refresh = async () => {
      try { const data = await getProvidersStatus(); const provider = data.providers.find(item => item.name === (data.activeProvider ?? "stepfun"));
        if (active) {
          setVisionAvailable(Boolean(provider?.connected && provider.capabilities.includes("vision")));
          setModelConnection({ connected: Boolean(provider?.connected), name: provider?.defaultModel ?? (data.activeProvider === "gpt" ? "GPT" : "StepFun") });
        }
      } catch { if (active) { setVisionAvailable(false); setModelConnection(null); } }
    };
    void refresh(); const timer = setInterval(() => void refresh(), 3000);
    window.addEventListener("vivic:provider-change", clear);
    return () => { active = false; clearInterval(timer); window.removeEventListener("vivic:provider-change", clear); };
  }, []);

  const submit = () => {
    const value = text.trim();
    if (!value || imageProcessing || (attachment && !visionAvailable)) return;
    const images = attachment ? [attachment] : undefined;
    setAttachment(null); setImageReset(value => value + 1);
    setText("");
    onSubmit(value, images);
  };

  const modePill = backendOnline === false
    ? { text: "服务暂不可用 · 可用内置指令", tone: "warning", action: "打开连接设置" as const }
    : backendOnline && modelConnection?.connected === false
      ? { text: "模型未连接 · 请在设置中连接", tone: "warning", action: "打开连接设置" as const }
      : null;
  const sendDisabled = disabled || !text.trim() || imageProcessing || Boolean(attachment && !visionAvailable);

  return (
    <ImageAttachment disabled={disabled} ownerKey={ownerKey} resetKey={imageReset} visionAvailable={visionAvailable} menuTrigger
      onChange={setAttachment} onProcessingChange={setImageProcessing}>{parts => <div className="vivic-composer" data-vivic-composer>
      <div className="vivic-composer-stack">
        {templateNotice && <p className="vivic-composer-card-hint" role="status">{templateNotice}</p>}
        {clarify && <div className="vivic-chip-row" data-vivic-clarify>
          {clarify.candidates.map((c, index) => (
            <button key={c.card.id} type="button" className="vivic-chip"
              onClick={() => onPickClarify(c)}
              onPointerEnter={() => onPreviewClarify?.(c)}
              onFocus={() => onPreviewClarify?.(c)}
              data-vivic-clarify-candidate
            >
              {clarify.numbers?.[index] ?? index + 1}号 · {c.label}
            </button>
          ))}
          <button type="button" className="vivic-chip vivic-chip-quiet" onClick={onCancelClarify}>取消</button>
        </div>}
        {suggestions.length > 0 && <div className="vivic-chip-row" data-vivic-data-suggestions>
          {suggestions.map(suggestion => <button key={suggestion} type="button" className="vivic-chip"
            disabled={disabled || busy} onClick={() => { setText(""); onSubmit(suggestion); }}>{suggestion}</button>)}
        </div>}
        {(speech.status === "loading" || speech.status === "playing") && <div className="vivic-composer-progress" data-vivic-command-progress>
          {speech.status === "playing" ? <SurfaceIcon name="volume" size={16} aria-hidden="true" /> : <SurfaceIcon name="refresh" className="h-4 w-4 animate-spin motion-reduce:animate-none" aria-hidden="true" />}
          <span>{speech.status === "loading" ? "正在准备语音" : "正在说话"}</span>
        </div>}
        <div hidden={!parts.active}>
          {(parts.preview || parts.remove) && <div className="vivic-attachment-row">{parts.preview}{parts.remove}</div>}
          {parts.status}
        </div>
      </div>
      <ComposerBar
        onSubmit={(e) => {
          e.preventDefault();
          if (composing.current) return;
          submit();
        }}
      >
        <input
          className="vivic-composer-input"
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder="给 Vivic 发消息"
          disabled={disabled}
          aria-label="指令输入"
          enterKeyHint="send"
          data-vivic-command-input
          onCompositionStart={() => { composing.current = true; }}
          onCompositionEnd={() => { composing.current = false; }}
          onKeyDown={event => {
            if (composing.current || event.nativeEvent.isComposing || event.keyCode === 229) {
              if (event.key === "Enter") event.preventDefault();
              return;
            }
            if (event.key === "Escape" && clarify) { event.preventDefault(); onCancelClarify(); }
          }}
        />
        <ComposerMenu>{close => <>
          {parts.trigger}
          {menuActions?.(close)}
        </>}</ComposerMenu>
        <div hidden={Boolean(text.trim())}>
          <RealtimeVoiceButton disabled={disabled} />
        </div>
        <button type="submit" className="vivic-composer-send" disabled={sendDisabled}
          hidden={!text.trim()}
          aria-label={busy ? "发送新指令" : "发送"} title={busy ? "发送新指令" : "发送"} data-vivic-command-send>
          <SurfaceIcon name="up" size={16} aria-hidden="true" />
        </button>
      </ComposerBar>
      <div className="vivic-composer-meta">
        {modePill && (onOpenConnectionSettings
          ? <button type="button" className="vivic-mode-pill vivic-mode-pill-action" data-tone={modePill.tone} data-vivic-intent-mode
              aria-label={modePill.action} title={modePill.action} onClick={onOpenConnectionSettings}>{modePill.text}</button>
          : <span className="vivic-mode-pill" role="status" data-tone={modePill.tone} data-vivic-intent-mode>{modePill.text}</span>)}
      </div>
    </div>}</ImageAttachment>
  );
};
