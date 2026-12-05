import { randomUUID } from 'node:crypto';
import { pcmToMulaw, resamplePcm } from 'openclaw/plugin-sdk/realtime-voice-provider';

// The relay's diagnostics count 96 bytes/ms downstream: mono PCM16 at 48 kHz.
const sampleRate = 48_000;

export class VivicOutput {
  constructor(request, format, send, beforeEnd) {
    this.request = request;
    this.format = format;
    this.send = send;
    this.beforeEnd = beforeEnd;
    this.contexts = [];
    this.marks = new Map();
    this.playing = new Set();
    this.finished = new Set();
  }

  start(data = {}) {
    const runId = data.run_id;
    if (runId && this.finished.has(runId)) return;
    if (runId && this.active?.runId && runId !== this.active.runId) {
      this.end({ run_id: this.active.runId }, true);
    }
    if (!this.active) {
      this.active = {
        id: runId || randomUUID(), runId, turnId: data.turn_id, pending: 0,
        remainder: Buffer.alloc(0), stopped: false, audioDone: false,
      };
      this.event('response.created', this.active);
    } else {
      this.active.runId ??= runId;
      this.active.turnId ??= data.turn_id;
    }
    return this.active;
  }

  event(type, run, itemId) {
    this.request.onEvent?.({ direction: 'server', type, responseId: run.id, ...(itemId && { itemId }) });
  }

  context(data) {
    if (this.contexts.length >= 256) throw new Error('语音服务音频上下文过多');
    this.contexts.push(data);
  }

  audio(raw) {
    const data = this.contexts.shift() ?? {};
    if (!raw.length || (!data.run_id && !this.active && this.dropUnscopedAudio)) return;
    const run = this.start(data);
    if (!run || run.stopped || run.audioDone) return;
    // Carry incomplete sample groups across packets, including odd byte splits.
    const bytes = run.remainder.length ? Buffer.concat([run.remainder, raw]) : raw;
    const group = 2 * sampleRate / this.format.sampleRateHz;
    const end = bytes.length - bytes.length % group;
    run.remainder = Buffer.from(bytes.subarray(end));
    if (!end) return;
    const pcm = resamplePcm(bytes.subarray(0, end), sampleRate, this.format.sampleRateHz);
    const audio = this.format.encoding === 'pcm16' ? pcm : pcmToMulaw(pcm);
    const itemId = run.runId || run.id;
    this.event('response.audio.delta', run, itemId);
    this.playing.add(run);
    this.request.onAudio(audio, { itemId });
    if (!this.request.onMark || run.stopped) return;
    const mark = randomUUID();
    this.marks.set(mark, { run, chunk: data.chunk_id });
    run.pending++;
    this.request.onMark(mark, () => this.acknowledge(mark));
  }

  acknowledge(mark = this.marks.keys().next().value) {
    const entry = this.marks.get(mark);
    if (!entry) return;
    this.marks.delete(mark);
    const { run, chunk } = entry;
    run.pending--;
    if (chunk && run.runId && run.turnId) this.send({
      action: 'playback.chunk.completed', run_id: run.runId, turn_id: run.turnId, chunk_id: chunk,
    });
    this.completePlayback(run);
  }

  completePlayback(run) {
    if (!run.audioDone || run.pending || !this.playing.delete(run)) return;
    if (this.request.onMark && run.runId && run.turnId) this.send({
      action: 'playback.completed', run_id: run.runId, turn_id: run.turnId,
    });
  }

  stop(run) {
    if (!run || run.stopped) return false;
    run.stopped = true;
    this.playing.delete(run);
    for (const [mark, entry] of this.marks) {
      if (entry.run === run) this.marks.delete(mark);
    }
    run.pending = 0;
    if (run.runId && run.turnId) this.send({
      action: 'playback.stopped', run_id: run.runId, turn_id: run.turnId,
    });
    return true;
  }

  interrupt(runId) {
    const runs = new Set(this.playing);
    if (this.active) runs.add(this.active);
    // The SDK has a single playback queue. A late stop for an earlier run
    // must not empty the sink after it has already accepted newer audio.
    const latest = [...this.playing].at(-1) ?? this.active;
    let stopped = false;
    for (const run of runs) {
      if ((!runId || run.runId === runId) && this.stop(run)) stopped = true;
    }
    if (stopped && (!runId || latest?.runId === runId)) this.request.onClearAudio('barge-in');
  }

  audioDone(data) {
    const run = this.active;
    if (!run || (data.run_id && run.runId && data.run_id !== run.runId)) return;
    run.audioDone = true;
    this.completePlayback(run);
  }

  end(data, interrupted) {
    const run = this.active;
    const runId = data.run_id ?? run?.runId;
    if (interrupted) this.interrupt(runId);
    if (runId) this.finished.add(runId);
    if (!run || (data.run_id && run.runId && data.run_id !== run.runId)) return;
    this.beforeEnd(run, data.text);
    this.audioDone(data);
    this.active = undefined;
    this.dropUnscopedAudio = run.stopped;
    const cancelled = interrupted || run.stopped;
    this.request.onResponseDone?.({ responseId: run.id, status: cancelled ? 'cancelled' : 'completed' });
    // A Gateway-initiated cancellation drains on this event even after the host
    // has closed its turn and can no longer adopt a typed response outcome.
    if (cancelled) this.event('response.cancelled', run);
  }

  close() {
    this.marks.clear();
    this.contexts.length = 0;
    this.playing.clear();
    this.finished.clear();
    this.active = undefined;
  }
}
