/**
 * Realtime voice client for the MOSS-Live relay at `/api/realtime`.
 *
 * - Mic: 16 kHz PCM16, 20 ms binary frames, sent continuously (also while the
 *   assistant speaks, so it can be interrupted).
 * - Speaker: 48 kHz PCM16 chunks played in order; every chunk is acknowledged
 *   only after it has actually finished playing (MOSS waits for these).
 * - Cards: `vivic.card.*` events are surfaced so the canvas can show a
 *   placeholder immediately and apply the real envelope when it is ready.
 *
 * Protocol: docs/realtime-moss.md
 */

export type RealtimeStatus = "idle" | "connecting" | "listening" | "user-speaking" | "assistant-speaking" | "error";

export interface PendingCard { callId: string; tool: string; objective: string; state: "confirm" | "pending" | "ready" | "failed" | "cancelled" | "question" | "info"; reason?: string; /** When it left "pending" (ms epoch). */ settledAt?: number }

export interface RealtimeSnapshot {
  status: RealtimeStatus;
  /** What the user is saying right now (snapshot, replaced on every update). */
  userText: string;
  /** What the assistant is saying in the current reply. */
  assistantText: string;
  cards: PendingCard[];
  error: string | null;
}

export interface RealtimeHandlers {
  /** Apply a validated ActionEnvelope to the canvas. Return false if the canvas refused it. */
  onEnvelope?: (envelope: unknown, callId: string) => boolean | void;
}

type Json = Record<string, unknown>;
const OUTPUT_RATE = 48_000;
const MAX_RECONNECTS = 4;

export class RealtimeVoice {
  private snapshot: RealtimeSnapshot = { status: "idle", userText: "", assistantText: "", cards: [], error: null };
  private listeners = new Set<() => void>();
  private ws: WebSocket | null = null;
  private micContext: AudioContext | null = null;
  private micStream: MediaStream | null = null;
  private capture: AudioWorkletNode | null = null;
  private speaker: AudioContext | null = null;
  private nextPlayAt = 0;
  private chunkQueue: { run_id: string; turn_id: string; chunk_id: string }[] = [];
  private playing = new Map<string, { sources: Map<AudioBufferSourceNode, number>; done: boolean; turnId: string }>();
  private generation = 0;
  private lastCanvas: unknown = null;
  private reconnects = 0;
  private fatal = false;

  private readonly handlers: RealtimeHandlers;
  constructor(handlers: RealtimeHandlers = {}) { this.handlers = handlers; }

  getSnapshot = (): RealtimeSnapshot => this.snapshot;
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  private update(patch: Partial<RealtimeSnapshot>) { this.snapshot = { ...this.snapshot, ...patch }; this.listeners.forEach((l) => l()); }
  private setCard(callId: string, patch: Partial<PendingCard>) {
    if (patch.state && patch.state !== "pending" && patch.state !== "confirm") patch = { settledAt: Date.now(), ...patch };
    const cards = this.snapshot.cards.some((c) => c.callId === callId)
      ? this.snapshot.cards.map((c) => (c.callId === callId ? { ...c, ...patch } : c))
      : [...this.snapshot.cards, { callId, tool: "", objective: "", state: "pending", ...patch } as PendingCard];
    this.update({ cards });
  }

  /** Keep the relay's view of the canvas current so voice can refer to cards. */
  setCanvasContext(canvasContext: unknown) { this.lastCanvas = canvasContext; this.send({ action: "vivic.canvas", canvasContext }); }

  async start(): Promise<boolean> {
    if (this.ws) return true;
    const gen = ++this.generation;
    this.update({ status: "connecting", error: null });
    try {
      this.speaker = new AudioContext({ sampleRate: OUTPUT_RATE });
      this.micContext = new AudioContext({ sampleRate: 16_000 });
      await Promise.all([this.speaker.resume(), this.micContext.resume()]);
      this.micStream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false });
      await this.micContext.audioWorklet.addModule("/realtime-capture-worklet.js");
      if (gen !== this.generation) return false;

      this.reconnects = 0; this.fatal = false;
      this.openSocket(gen);

      const source = this.micContext.createMediaStreamSource(this.micStream);
      this.capture = new AudioWorkletNode(this.micContext, "vivic-realtime-capture", { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] });
      this.capture.port.onmessage = (event) => { if (this.ws?.readyState === WebSocket.OPEN && event.data instanceof ArrayBuffer) this.ws.send(event.data); };
      const mute = this.micContext.createGain(); mute.gain.value = 0;
      source.connect(this.capture); this.capture.connect(mute); mute.connect(this.micContext.destination);
      return true;
    } catch (error) {
      const name = error instanceof DOMException ? error.name : "";
      this.stop(name === "NotAllowedError" ? "麦克风权限未开启" : "无法启动实时语音");
      return false;
    }
  }

  /** One socket per attempt; the mic and speaker survive reconnects. */
  private openSocket(gen: number) {
    const protocol = location.protocol === "https:" ? "wss:" : "ws:";
    const ws = new WebSocket(`${protocol}//${location.host}/api/realtime`);
    ws.binaryType = "arraybuffer";
    this.ws = ws;
    ws.onmessage = (event) => { if (this.ws === ws) this.onMessage(event); };
    ws.onclose = () => {
      if (gen !== this.generation || this.ws !== ws) return;
      this.discardConfirmations();
      // Unexpected drop (network blip, server restart, MOSS session closing): reconnect quietly.
      if (!this.fatal && this.reconnects < MAX_RECONNECTS) {
        this.reconnects++;
        this.ws = null;
        this.playing.clear(); this.chunkQueue = []; this.nextPlayAt = 0;
        this.update({ status: "connecting", error: null });
        setTimeout(() => { if (gen === this.generation) this.openSocket(gen); }, 1000 * 2 ** (this.reconnects - 1));
        return;
      }
      this.stop("连接已断开，点一下重新开始");
    };
  }

  stop(error: string | null = null) {
    this.generation++;
    this.discardConfirmations();
    this.capture?.port.postMessage("stop"); this.capture?.disconnect(); this.capture = null;
    this.micStream?.getTracks().forEach((t) => t.stop()); this.micStream = null;
    void this.micContext?.close().catch(() => undefined); this.micContext = null;
    void this.speaker?.close().catch(() => undefined); this.speaker = null;
    this.playing.clear(); this.chunkQueue = []; this.nextPlayAt = 0;
    const ws = this.ws; this.ws = null;
    if (ws && ws.readyState <= WebSocket.OPEN) ws.close();
    this.update({ status: error ? "error" : "idle", error });
  }

  decideConnect(callId: string, approved: boolean) {
    if (this.snapshot.cards.some(card => card.callId === callId && card.state === "confirm")) {
      this.send({ action: "vivic.connect.decision", callId, approved });
      this.setCard(callId, { state: approved ? "pending" : "cancelled" });
    }
  }

  private discardConfirmations() {
    for (const card of this.snapshot.cards) {
      if (card.state === "confirm") this.setCard(card.callId, { state: "cancelled" });
    }
  }

  private send(msg: Json) { if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg)); }

  private onMessage(event: MessageEvent) {
    if (event.data instanceof ArrayBuffer) { this.playChunk(event.data); return; }
    let msg: Json; try { msg = JSON.parse(String(event.data)) as Json; } catch { return; }
    const d = (msg.data ?? {}) as Json;
    switch (msg.action) {
      case "vivic.ready":
        this.reconnects = 0;
        // Anything sent before the socket opened was dropped: resend the current canvas.
        if (this.lastCanvas) this.send({ action: "vivic.canvas", canvasContext: this.lastCanvas });
        this.update({ status: "listening" }); break;
      case "vivic.error":
        // Missing key / rejected credentials will not fix themselves: do not retry.
        if (msg.code === "moss_key_missing" || /^moss_http_4/.test(String(msg.code))) this.fatal = true;
        this.update({ status: "error", error: String(msg.message ?? "实时语音出错") }); break;
      case "input.speech.started": this.update({ status: "user-speaking" }); break;
      case "input.speech.stopped": if (this.snapshot.status === "user-speaking") this.update({ status: "listening" }); break;
      case "input.transcript.updated": case "input.transcript.done": this.update({ userText: String(d.text ?? "") }); break;
      case "output.transcript.updated": case "output.transcript.done": this.update({ assistantText: String(d.text ?? "") }); break;
      case "response.audio.started": this.playing.set(String(d.run_id), { sources: new Map(), done: false, turnId: String(d.turn_id) }); this.update({ status: "assistant-speaking", assistantText: "" }); break;
      case "response.audio.context": this.chunkQueue.push({ run_id: String(d.run_id), turn_id: String(d.turn_id), chunk_id: String(d.chunk_id) }); break;
      case "response.audio.done": { const run = this.playing.get(String(d.run_id)); if (run) { run.done = true; this.maybeComplete(String(d.run_id)); } break; }
      case "response.audio.stop": this.stopRun(String(d.run_id), String(d.turn_id)); break;
      case "response.ended": case "response.interrupted": if (this.playing.size === 0) this.update({ status: "listening" }); break;
      case "vivic.connect.confirm": this.setCard(String(msg.callId), { tool: String(msg.tool), objective: String(msg.objective), state: "confirm" }); break;
      case "vivic.card.pending": this.setCard(String(msg.callId), { tool: String(msg.tool), objective: String(msg.objective), state: "pending" }); break;
      case "vivic.card.ready": {
        const accepted = this.handlers.onEnvelope?.(msg.envelope, String(msg.callId));
        this.setCard(String(msg.callId), accepted === false ? { state: "failed", reason: "画布没有接收这张卡片" } : { state: "ready" });
        break;
      }
      case "vivic.card.failed": this.setCard(String(msg.callId), { state: msg.status === "needs_clarification" ? "question" : msg.status === "empty" ? "info" : "failed", reason: String(msg.reason ?? "") }); break;
      case "vivic.card.progress": if (this.snapshot.cards.some((c) => c.callId === msg.callId && c.state === "pending")) this.setCard(String(msg.callId), { objective: String(msg.text ?? "") }); break;
      case "vivic.card.cancelled": this.setCard(String(msg.callId), { state: "cancelled" }); break;
    }
  }

  private playChunk(data: ArrayBuffer) {
    const ctx = this.speaker; const meta = this.chunkQueue.shift();
    if (!ctx || !meta) return;
    const run = this.playing.get(meta.run_id);
    if (!run) return; // stopped run: drop late audio
    const pcm = new Int16Array(data);
    const buffer = ctx.createBuffer(1, pcm.length, OUTPUT_RATE);
    const channel = buffer.getChannelData(0);
    for (let i = 0; i < pcm.length; i++) channel[i] = pcm[i] / 0x8000;
    const source = ctx.createBufferSource();
    source.buffer = buffer; source.connect(ctx.destination);
    const at = Math.max(ctx.currentTime + 0.02, this.nextPlayAt);
    source.start(at); this.nextPlayAt = at + buffer.duration;
    run.sources.set(source, at);
    source.onended = () => {
      if (!run.sources.delete(source)) return; // removed by stop
      this.send({ action: "playback.chunk.completed", ...meta });
      this.maybeComplete(meta.run_id);
    };
  }

  private maybeComplete(runId: string) {
    const run = this.playing.get(runId);
    if (!run || !run.done || run.sources.size > 0) return;
    this.playing.delete(runId);
    this.send({ action: "playback.completed", run_id: runId, turn_id: run.turnId });
    if (this.playing.size === 0) this.update({ status: "listening" });
  }

  private stopRun(runId: string, turnId: string) {
    const run = this.playing.get(runId); const ctx = this.speaker;
    this.chunkQueue = this.chunkQueue.filter((c) => c.run_id !== runId);
    if (!run || !ctx) { this.send({ action: "playback.stopped", run_id: runId, turn_id: turnId, played_audio_ms: 0 }); return; }
    // Completed chunks were already acknowledged; report only the audible part of the current one.
    const earliest = Math.min(...run.sources.values());
    const playedMs = Number.isFinite(earliest) ? Math.max(0, Math.round((ctx.currentTime - earliest) * 1000)) : 0;
    for (const s of run.sources.keys()) { s.onended = null; try { s.stop(); } catch { /* not started */ } }
    run.sources.clear();
    this.playing.delete(runId);
    this.nextPlayAt = ctx.currentTime;
    this.send({ action: "playback.stopped", run_id: runId, turn_id: turnId, played_audio_ms: Math.min(playedMs, 60_000) });
    this.update({ status: "listening" });
  }
}
