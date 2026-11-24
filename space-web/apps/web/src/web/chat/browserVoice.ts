import { coreUrl } from "../../display/core/coreUrl";
import { VoicePlayback } from "./voicePlayback";
import captureWorkletUrl from "../../../public/realtime-capture-worklet.js?url&no-inline";

export type CallPhase = "connecting" | "opening-mic" | "listening" | "speaking";
type CallHandlers = {
  phase: (phase: CallPhase) => void;
  caption: (role: "user" | "assistant", text: string) => void;
  ended: (error?: string) => void;
};

export function browserVoice(base: string, token: string, threadId: string, handlers: CallHandlers) {
  let socket: WebSocket | undefined, speaker: AudioContext | undefined, mic: AudioContext | undefined;
  let media: MediaStream | undefined, source: MediaStreamAudioSourceNode | undefined;
  let worklet: AudioWorkletNode | undefined, playback: VoicePlayback | undefined;
  let closed = false, ready = false, muted = false, micOpen = false, dropped = 0;
  let assistantRun: string | undefined;
  const retired = new Set<string>();
  const timer = setTimeout(() => stop("实时语音连接超时"), 20_000);

  function send(event: object) {
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(event));
  }

  function stop(error?: string) {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    try { playback?.stop(); } catch { /* The device or connection may already be unavailable. */ }
    const settings = media?.getAudioTracks()[0]?.getSettings();
    try {
      send({ action: "vivic.end", audioStats: {
        ...playback?.stats(), uplinkDroppedFrames: dropped,
        aecEnabled: settings?.echoCancellation, nsEnabled: settings?.noiseSuppression, agcEnabled: settings?.autoGainControl,
      } });
    } catch { /* The socket may have closed. */ }
    if (socket && socket.readyState <= WebSocket.OPEN) socket.close();
    worklet?.port.postMessage("stop");
    worklet?.port.close();
    worklet?.disconnect();
    source?.disconnect();
    media?.getTracks().forEach(track => track.stop());
    void mic?.close().catch(() => {});
    void speaker?.close().catch(() => {});
    handlers.ended(error);
  }

  async function capture(context: AudioContext, running: Promise<unknown>) {
    try {
      handlers.phase("opening-mic");
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      if (closed) { stream.getTracks().forEach(track => track.stop()); return; }
      media = stream;
      await Promise.all([running, context.audioWorklet.addModule(captureWorkletUrl)]);
      if (closed) return;
      source = context.createMediaStreamSource(stream);
      worklet = new AudioWorkletNode(context, "vivic-realtime-capture", {
        numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1], channelCount: 1, channelCountMode: "explicit",
      });
      // Keep the worklet rendering without monitoring the microphone through the speakers.
      const silence = context.createGain();
      silence.gain.value = 0;
      worklet.connect(silence).connect(context.destination);
      worklet.port.onmessage = ({ data }: MessageEvent<ArrayBuffer>) => {
        if (closed || !micOpen || socket?.readyState !== WebSocket.OPEN || data.byteLength !== 640) return;
        if (socket.bufferedAmount + data.byteLength > 10_240) { dropped++; return; }
        try { socket.send(muted ? new ArrayBuffer(640) : data); }
        catch { stop("实时语音连接已断开"); }
      };
      source.connect(worklet);
      for (const track of stream.getAudioTracks()) track.addEventListener("ended", () => stop("麦克风连接已中断"), { once: true });
      micOpen = true;
      clearTimeout(timer);
      send({ action: "mic_state", enabled: !muted });
      handlers.phase("listening");
    } catch (error) {
      stop(error instanceof DOMException && error.name === "NotAllowedError" ? "请允许 Vivic 使用麦克风" : "无法打开麦克风或启动浏览器音频");
    }
  }

  try {
    if (!navigator.mediaDevices?.getUserMedia || !window.AudioContext || !window.AudioWorkletNode) {
      throw new Error("此浏览器环境无法使用实时语音，请使用 HTTPS 打开 Vivic");
    }
    speaker = new AudioContext({ latencyHint: "interactive" });
    mic = new AudioContext({ sampleRate: 16_000, latencyHint: "interactive" });
    if (mic.sampleRate !== 16_000 || !mic.audioWorklet) throw new Error("浏览器不支持 16 kHz 实时语音采集");
    // Both resume calls run in the call button's user activation.
    const running = Promise.all([speaker.resume(), mic.resume()]);
    void running.catch(() => stop("无法启动浏览器音频，请重试"));
    const input = mic;
    playback = new VoicePlayback(speaker, send, active => {
      if (micOpen && !closed) handlers.phase(active ? "speaking" : "listening");
    });
    const output = playback;
    const url = new URL(coreUrl(base, "/api/voice"), location.href);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    socket = new WebSocket(url, ["vivic.voice.v1", "bearer." + token]);
    socket.binaryType = "arraybuffer";
    socket.onopen = () => { if (!closed) send({ action: "vivic.start", threadId }); };
    socket.onerror = () => stop("无法建立实时语音连接，请检查配对和网络");
    socket.onclose = () => stop("实时语音连接已断开");
    socket.onmessage = ({ data }) => {
      if (closed) return;
      try {
        if (data instanceof ArrayBuffer) { if (ready) output.chunk(data); return; }
        const event = JSON.parse(data);
        const d = event.data ?? {};
        if (event.action === "vivic.ready" && !ready) { ready = true; void capture(input, running); return; }
        if (event.action === "vivic.error") { stop(typeof event.message === "string" ? event.message : "实时语音不可用"); return; }
        if (event.action === "vivic.closed") { stop(); return; }
        if (!ready || typeof event.action !== "string") return;
        const run = typeof d.run_id === "string" ? d.run_id : undefined;
        if (event.action.startsWith("input.transcript.") && typeof d.text === "string") handlers.caption("user", d.text);
        if ((event.action.startsWith("output.transcript.") || event.action === "response.interrupted") &&
          typeof d.text === "string" && (!run || run === assistantRun || !retired.has(run))) handlers.caption("assistant", d.text);
        switch (event.action) {
          case "input.speech.started": output.stop(); break;
          case "response.audio.started":
            if (run && typeof d.turn_id === "string") {
              if (assistantRun && assistantRun !== run) retired.add(assistantRun);
              assistantRun = run;
              output.start(run, d.turn_id);
            }
            break;
          case "response.audio.context":
            if (run && typeof d.turn_id === "string" && typeof d.chunk_id === "string") output.context(d);
            break;
          case "response.audio.done": if (run) output.done(run); break;
          case "response.audio.stop":
          case "response.interrupted": output.stop(run); break;
        }
      } catch { stop("实时语音数据无法播放"); }
    };
  } catch (error) {
    // Defer synchronous setup errors until the caller has stored the session handle.
    queueMicrotask(() => stop(error instanceof Error ? error.message : "实时语音不可用"));
  }

  return { stop, mute(value: boolean) {
    muted = value;
    if (micOpen && !closed) send({ action: "mic_state", enabled: !value });
  } };
}
