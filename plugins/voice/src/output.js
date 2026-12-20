import { randomUUID } from 'node:crypto';
import { pcmToMulaw, resamplePcm } from 'openclaw/plugin-sdk/realtime-voice-provider';

// A packet can end mid-sample. Forward only groups that produce whole output samples.
function inputGroupBytes(inputRate, outputRate) {
  let divisor = inputRate;
  let remainder = outputRate;
  while (remainder) {
    [divisor, remainder] = [remainder, divisor % remainder];
  }
  return 2 * inputRate / divisor;
}

function recordTranscriptOffset(run, offset, bytes) {
  if (Number.isSafeInteger(offset) && offset > 0 && bytes !== undefined) run.cues.push({ offset, bytes });
}

export class VivicOutput {
  constructor(request, format, send, afterEnd, onPlaybackComplete) {
    this.request = request;
    this.format = format;
    this.sampleRate = 48_000; // Legacy service default until media.configured reports the actual rate.
    this.send = send;
    this.afterEnd = afterEnd;
    this.onPlaybackComplete = onPlaybackComplete;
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
        id: runId || randomUUID(), runId, turnId: data.turn_id, unplayed: [],
        sampleRate: this.sampleRate, groupBytes: inputGroupBytes(this.sampleRate, this.format.sampleRateHz),
        forwardedBytes: 0, playedBytes: 0, cues: [], chunkCues: new Map(), chunkEnds: new Map(),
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

  checkpoint({ run_id, chunk_id, char_offset, audio_ms }, run = this.active) {
    if (!run_id || run?.runId !== run_id) return;
    let bytes = run.chunkEnds.get(chunk_id);
    if (bytes === undefined && Number.isFinite(audio_ms) && audio_ms >= 0) {
      bytes = Math.round(audio_ms * run.sampleRate * 2 / 1000);
    }
    recordTranscriptOffset(run, char_offset, bytes);
  }

  cue({ run_id, chunk_id, char_offset, audio_ms }) {
    const run = this.active;
    if (!run || run.stopped || !run_id || run.runId !== run_id || !Number.isSafeInteger(char_offset) || char_offset <= 0) return;
    if (chunk_id) {
      // The service emits these cues before the matching context/binary pair.
      run.chunkCues.set(chunk_id, Math.max(run.chunkCues.get(chunk_id) ?? 0, char_offset));
    } else if (chunk_id === null && Number.isFinite(audio_ms) && audio_ms >= 0) {
      // A cue for a segment already sent has a playhead time instead of a chunk ID.
      run.cues.push({ offset: char_offset, bytes: audio_ms * run.sampleRate * 2 / 1000 });
    }
  }

  audio(raw) {
    const data = this.contexts.shift() ?? {};
    if (!raw.length) return;
    if (!data.run_id && !this.active && this.stoppedRunId) return;
    const run = this.start(data);
    if (!run || run.stopped || run.audioDone) return;
    // Carry incomplete sample groups across packets, including odd byte splits.
    const bytes = run.remainder.length ? Buffer.concat([run.remainder, raw]) : raw;
    const group = run.groupBytes;
    const end = bytes.length - bytes.length % group;
    run.remainder = Buffer.from(bytes.subarray(end));
    // Marks count the aligned bytes actually forwarded. A packet consisting only
    // of a remainder must wait for the next complete group to reach the phone.
    const chunkEnd = run.forwardedBytes + (end || group);
    if (data.chunk_id) run.chunkEnds.set(data.chunk_id, chunkEnd);
    recordTranscriptOffset(run, data.char_offset, chunkEnd);
    const offset = run.chunkCues.get(data.chunk_id);
    if (offset !== undefined) {
      run.cues.push({ offset, bytes: run.forwardedBytes + bytes.length });
      run.chunkCues.delete(data.chunk_id);
    }
    if (!end) return;
    const aligned = end === bytes.length ? bytes : bytes.subarray(0, end);
    const pcm = run.sampleRate === this.format.sampleRateHz ? aligned :
      resamplePcm(aligned, run.sampleRate, this.format.sampleRateHz);
    const audio = this.format.encoding === 'pcm16' ? pcm : pcmToMulaw(pcm);
    const itemId = run.runId || run.id;
    this.event('response.audio.delta', run, itemId);
    this.playing.add(run);
    this.request.onAudio(audio, { itemId });
    run.forwardedBytes += end;
    if (!this.request.onMark) {
      run.playedBytes = run.forwardedBytes;
      return;
    }
    if (run.stopped) return;
    const block = { run, chunk: data.chunk_id, end: run.forwardedBytes };
    run.unplayed.push(block);
    const mark = randomUUID();
    this.marks.set(mark, block);
    this.request.onMark(mark, () => this.acknowledge(mark));
  }

  acknowledge(mark = this.marks.keys().next().value) {
    const entry = this.marks.get(mark);
    if (!entry) return;
    this.marks.delete(mark);
    const { run, chunk } = entry;
    entry.played = true;
    // A later receipt cannot confirm text across a gap in playback.
    while (run.unplayed[0]?.played) run.playedBytes = run.unplayed.shift().end;
    if (chunk && run.runId && run.turnId) this.send({
      action: 'playback.chunk.completed', run_id: run.runId, turn_id: run.turnId, chunk_id: chunk,
    });
    this.completePlayback(run);
  }

  completePlayback(run) {
    if (!(run.audioDone || run.serviceEnded) || run.unplayed.length || !this.playing.delete(run)) return;
    if (run.audioDone) {
      run.playbackComplete = true;
      this.onPlaybackComplete(run);
    }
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
    run.unplayed.length = 0;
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
    run.serviceEnded = !interrupted;
    this.completePlayback(run);
    this.active = undefined;
    this.stoppedRunId = run.stopped ? run.runId ?? run.id : undefined;
    const cancelled = interrupted || run.stopped;
    this.request.onResponseDone?.({ responseId: run.id, status: cancelled ? 'cancelled' : 'completed' });
    // A Gateway-initiated cancellation drains on this event even after the host
    // has closed its turn and can no longer adopt a typed response outcome.
    if (cancelled) this.event('response.cancelled', run);
    this.afterEnd(run);
  }

  close() {
    this.marks.clear();
    this.contexts.length = 0;
    this.playing.clear();
    this.finished.clear();
    this.active = undefined;
  }
}
