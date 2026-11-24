import { useEffect, useRef, useState } from "react";
import { AudioLines, Mic, MicOff, Phone, PhoneOff } from "lucide-react";
import { browserVoice, type CallPhase } from "./browserVoice";
import type { VoiceHistory } from "./coreChat";

type CallState = { phase: CallPhase | "idle"; muted: boolean; user: string; assistant: string; error?: string };
const idle: CallState = { phase: "idle", muted: false, user: "", assistant: "" };
const phases: Record<CallPhase, string> = {
  connecting: "正在连接语音…", "opening-mic": "正在打开麦克风…", listening: "通话中", speaking: "Vivic 正在说话",
};

export function useVoiceCall(base: string, token: string, threadId: string, active: boolean, refresh: () => void) {
  const [state, setState] = useState(idle);
  const session = useRef<ReturnType<typeof browserVoice> | null>(null);
  useEffect(() => {
    const stop = () => session.current?.stop();
    window.addEventListener("pagehide", stop);
    return () => { window.removeEventListener("pagehide", stop); stop(); };
  }, []);
  useEffect(() => { if (!active) session.current?.stop(); }, [active]);
  const toggle = () => {
    if (session.current) { session.current.stop(); return; }
    if (!active) return;
    setState({ ...idle, phase: "connecting" });
    session.current = browserVoice(base, token, threadId, {
      phase: phase => setState(prev => ({ ...prev, phase })),
      caption: (role, text) => setState(prev => ({ ...prev, [role]: text })),
      ended: error => {
        session.current = null;
        setState({ ...idle, error });
        refresh();
      },
    });
  };
  const mute = () => {
    session.current?.mute(!state.muted);
    setState(prev => ({ ...prev, muted: !prev.muted }));
  };
  return { state, toggle, mute };
}

type Call = ReturnType<typeof useVoiceCall>;
export function VoiceInputButton({ call, disabled }: { call: Call; disabled: boolean }) {
  const calling = call.state.phase !== "idle";
  const Icon = calling ? PhoneOff : AudioLines;
  return <button type="button" className="vivic-composer-send web-voice-button" data-calling={calling}
    aria-label={calling ? "结束语音通话" : "语音"} title={calling ? "结束语音通话" : "进入 MOSS 语音通话"} disabled={disabled && !calling}
    onClick={call.toggle}>
    <Icon size={17} aria-hidden="true" />
  </button>;
}

export function VoiceCallStatus({ call }: { call: Call }) {
  const { phase, muted, user, assistant } = call.state;
  if (phase === "idle") return null;
  const MuteIcon = muted ? MicOff : Mic;
  return <div className="web-voice-status">
    <div>
      <span role="status">{phases[phase]}</span>
      {(phase === "listening" || phase === "speaking") && <button type="button" className="web-pill" aria-pressed={muted} onClick={call.mute}>
        <MuteIcon size={14} aria-hidden="true" />{muted ? "取消静音" : "静音"}
      </button>}
    </div>
    {user && <p><strong>你</strong> {user}</p>}
    {assistant && <p><strong>Vivic</strong> {assistant}</p>}
  </div>;
}

function callDuration(seconds: number) {
  return `${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
}

export function VoiceCallHistory({ call, summary }: { call: VoiceHistory; summary: string }) {
  const duration = call.durationMs === undefined ? "" : callDuration(Math.floor(call.durationMs / 1000));
  const rows = [
    ...call.transcript.map(turn => ({ ...turn, label: (turn.role === "user" ? "你" : "Vivic") + (turn.partial ? "（未定稿）" : "") })),
    ...call.results.map(result => ({ ...result, label: "办理结果" })),
  ].sort((a, b) => a.at - b.at);
  return <div className="web-voice-history">
    <div className="web-voice-history-title">
      <Phone size={14} aria-hidden="true" /><strong>语音通话</strong>
      <span>{call.ended ? duration : "通话中"}</span>
    </div>
    {summary && <p>{summary}</p>}
    {call.activities.length > 0 && <p className="web-chat-muted">{call.activities.join(" · ")}</p>}
    {rows.length > 0 && <details>
      <summary>查看转写</summary>
      <ol>{rows.map((row, i) => <li key={i}><strong>{row.label}</strong><p>{row.text}</p></li>)}</ol>
    </details>}
  </div>;
}
