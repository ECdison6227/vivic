type Context = { run_id: string; turn_id: string; chunk_id: string };
type Scheduled = { meta: Context; source: AudioBufferSourceNode; start: number; end: number; bytes: number };
type Run = { turnId: string; done: boolean; seen: Set<string>; queued: { meta: Context; pcm: ArrayBuffer }[]; bytes: number };

const OUTPUT_RATE = 48_000;
const BYTES_PER_MS = OUTPUT_RATE * 2 / 1000;

export class VoicePlayback {
  private readonly runs = new Map<string, Run>();
  private readonly contexts: Context[] = [];
  private scheduled: Scheduled[] = [];
  private owner?: string;
  private timer?: ReturnType<typeof setInterval>;
  private underruns = 0;
  private bufferMs = 180;
  private queuedBytes = 0;
  private readonly audio: AudioContext;
  private readonly send: (event: object) => void;
  private readonly playing: (active: boolean) => void;

  constructor(audio: AudioContext, send: (event: object) => void, playing: (active: boolean) => void) {
    this.audio = audio;
    this.send = send;
    this.playing = playing;
  }

  start(id: string, turnId: string) {
    if (!this.runs.has(id)) this.runs.set(id, { turnId, done: false, seen: new Set(), queued: [], bytes: 0 });
  }

  context(meta: Context) {
    if (this.contexts.length >= 256) throw new Error("播放上下文过多");
    this.contexts.push(meta);
  }

  chunk(pcm: ArrayBuffer) {
    const meta = this.contexts.shift();
    const run = meta && this.runs.get(meta.run_id);
    if (!meta || !run || run.turnId !== meta.turn_id || run.seen.has(meta.chunk_id) || !pcm.byteLength || pcm.byteLength % 2) return;
    this.queuedBytes += pcm.byteLength;
    if (this.queuedBytes > 60 * 1000 * BYTES_PER_MS) throw new Error("播放缓冲已满");
    run.seen.add(meta.chunk_id);
    run.queued.push({ meta, pcm });
    run.bytes += pcm.byteLength;
    this.drain();
  }

  done(id: string) {
    const run = this.runs.get(id);
    if (!run) return;
    run.done = true;
    if (this.owner !== id && !run.queued.length) this.complete(id, run);
    else this.drain();
  }

  private complete(id: string, run: Run) {
    this.runs.delete(id);
    this.send({ action: "playback.completed", run_id: id, turn_id: run.turnId });
  }

  private drain() {
    if (!this.owner) {
      const ready = [...this.runs].find(([, run]) => run.bytes && (run.done || run.bytes >= this.bufferMs * BYTES_PER_MS));
      if (!ready) return;
      [this.owner] = ready;
      this.playing(true);
    }
    const run = this.runs.get(this.owner)!;
    let start = Math.max(this.audio.currentTime + 0.008, this.scheduled.at(-1)?.end ?? 0);
    for (const { meta, pcm } of run.queued) {
      const samples = new Int16Array(pcm);
      const buffer = this.audio.createBuffer(1, samples.length, OUTPUT_RATE);
      const channel = buffer.getChannelData(0);
      for (let i = 0; i < samples.length; i++) channel[i] = samples[i] / 0x8000;
      const source = this.audio.createBufferSource();
      source.buffer = buffer;
      source.connect(this.audio.destination);
      source.start(start);
      const end = start + buffer.duration;
      this.scheduled.push({ meta, source, start, end, bytes: pcm.byteLength });
      start = end;
    }
    run.queued = [];
    run.bytes = 0;
    this.timer ??= setInterval(() => this.tick(), 16);
  }

  private outputTime() {
    // The render clock runs ahead of the speaker. Output timestamps represent frames
    // that reached the device, unlike AudioBufferSourceNode's ended event.
    const timestamp = this.audio.getOutputTimestamp?.();
    if (timestamp && Number.isFinite(timestamp.contextTime)) return timestamp.contextTime!;
    return Math.max(0, this.audio.currentTime - (this.audio.baseLatency || 0) - (this.audio.outputLatency || 0));
  }

  private acknowledge(at: number) {
    while (this.scheduled.length && this.scheduled[0].end <= at) {
      const { meta, source, bytes } = this.scheduled.shift()!;
      this.queuedBytes -= bytes;
      source.disconnect();
      this.send({ action: "playback.chunk.completed", ...meta });
    }
  }

  private tick() {
    if (!this.owner) return;
    this.acknowledge(this.outputTime());
    if (this.scheduled.length) return;
    const id = this.owner, run = this.runs.get(id)!;
    this.release();
    if (run.done) this.complete(id, run);
    else {
      this.underruns++;
      this.bufferMs = Math.min(400, this.bufferMs + 40);
    }
    this.drain();
  }

  private release() {
    clearInterval(this.timer);
    this.timer = undefined;
    this.owner = undefined;
    this.playing(false);
  }

  stop(id?: string) {
    for (const [runId, run] of this.runs) {
      if (id && id !== runId) continue;
      let played = 0;
      if (runId === this.owner) {
        const at = this.outputTime();
        this.acknowledge(at);
        const first = this.scheduled[0];
        if (first) played = Math.floor(Math.max(0, Math.min(first.end, at) - first.start) * 1000);
        for (const { source, bytes } of this.scheduled) {
          source.stop();
          source.disconnect();
          this.queuedBytes -= bytes;
        }
        this.scheduled = [];
        this.release();
      }
      this.queuedBytes -= run.bytes;
      this.runs.delete(runId);
      this.send({ action: "playback.stopped", run_id: runId, turn_id: run.turnId, played_audio_ms: played });
    }
    if (id) this.drain();
  }

  stats() { return { underruns: this.underruns, playbackBufferMs: this.bufferMs }; }
}
