import { isInstallTrialEndpoint, isLoopbackSocket } from './trial-endpoint.js';
import { randomUUID } from 'node:crypto';
import { WebSocket } from 'openclaw/plugin-sdk/websocket-runtime';
import { resolveStateDir } from 'openclaw/plugin-sdk/state-paths';
import {
  createRealtimeVoiceAudioQueue, createStreamingPcmResampler, mulawToPcm,
  REALTIME_VOICE_AUDIO_FORMAT_G711_ULAW_8KHZ,
} from 'openclaw/plugin-sdk/realtime-voice-provider';
import { readPanelBlocks } from './panel.js';
import { readDeviceContext, shortReplies } from './device-context.js';
import { VivicOutput } from './output.js';
import { VivicTools } from './tools.js';

export const VOICE_URL_CONFLICT_MESSAGE = '语音密钥与语音服务地址配置不一致，请运行 npm run voice-key 或统一语音地址设置。';

const FRAME_BYTES = 640; // 20 ms of mono 16 kHz PCM16
const connectionError = () => new Error('语音服务连接失败');
const nonEmptyString = value => typeof value === 'string' && value.trim().length > 0;

function panelFence({ title, icon, blocks: raw }) {
  if (icon !== undefined && typeof icon !== 'string') return;
  const { blocks } = readPanelBlocks(raw);
  if (!blocks.length) return;
  const clean = title.replace(/[\r\n\u2028\u2029]/g, '').replaceAll('"', '”').replaceAll('`', "'").trim();
  const heading = [...clean].slice(0, 40).join('') || '卡片';
  const fence = '```card panel title="' + heading + '"\n' + JSON.stringify({ title, icon, blocks }) + '\n```';
  if (fence.length <= 8000) return fence;
}

const exhausted = '免费语音已用完。在电脑重跑安装填密钥，或去 vivic.example.com 开通。';
const invalid = '语音试用凭证已失效。在电脑重跑安装填密钥，或去 vivic.example.com 开通。';
const trialMessages = [
  ['trial_exhausted', exhausted],
  ['trial_expired', '免费语音已过期。在电脑重跑安装填密钥，或去 vivic.example.com 开通。'],
  ['trial_invalid', invalid],
  ['trial_site_exhausted', '今天免费试用名额已满，明天再试，或在电脑填密钥。'],
];
const rejectionMessages = new Map([...trialMessages,
  ['trial_concurrent_limit', '另一台设备正在语音通话，挂断后再拨。'],
  ['trial_busy', '现在试用的人较多，稍后再拨。'],
  ['trial_rate_limited', '现在试用的人较多，稍后再拨。'],
]);
const closingMessages = new Map([...trialMessages,
  ['trial_session_limit', '试用单次最长 5 分钟，已挂断。重新拨打可继续用。'],
  ['trial_limit', '本次语音体验时长已到。'],
  ['max_duration', '单次语音通话已达 1 小时上限。'],
]);

function rejectionMessage(res, trial) {
  const code = String(res.headers?.['x-vivic-error-code'] ?? '').trim();
  if (rejectionMessages.has(code)) return rejectionMessages.get(code);
  if (res.statusCode === 402) return trial ? exhausted : '语音服务额度不足';
  if (res.statusCode === 429) return '语音服务请求过于频繁';
  if (res.statusCode === 401 && trial) return invalid;
  return '语音服务拒绝了连接';
}

// The voice service sends snapshots; the SDK sends partial deltas and replaces them with
// the full final transcript. A non-prefix rewrite must wait for that final.
function transcript(request, role, owner, text, final) {
  if (typeof text !== 'string') return;
  const previous = owner.partialText ?? '';
  if (final) {
    owner.partialText = '';
    request.onTranscript?.(role, text, true);
  } else if (text.startsWith(previous) && text.length > previous.length) {
    owner.partialText = text;
    request.onTranscript?.(role, text.slice(previous.length), false);
  }
}

function playedText(run, serviceCut) {
  if (!run?.playedBytes) return '';
  const text = run.finalTranscript ?? run.partialText ?? '';
  let end = 0;
  for (const cue of run.cues) {
    if (cue.bytes <= run.playedBytes && cue.offset <= text.length) end = Math.max(end, cue.offset);
  }
  const prefix = text.slice(0, end);
  return serviceCut !== undefined && prefix.startsWith(serviceCut) ? serviceCut : prefix;
}

export class VivicVoiceBridge {
  constructor(request, config, Socket = WebSocket) {
    this.request = request;
    this.config = config;
    this.Socket = Socket;
    this.awaitingSpeakerChange = false;
    this.format = request.audioFormat ?? REALTIME_VOICE_AUDIO_FORMAT_G711_ULAW_8KHZ;
    this.input = createStreamingPcmResampler(this.format.sampleRateHz, 16_000);
    this.remainder = Buffer.alloc(0);
    this.pendingAudio = createRealtimeVoiceAudioQueue('reject-newest', () => this.finish(new Error('语音服务待发送音频过多')));
    this.cardIds = new Set();
    this.pendingHistory = new Map();
    this.readyRuns = new Set();
    this.output = new VivicOutput(request, this.format, event => this.send(event), run => {
      this.rememberSpeech(run);
      this.flushHistory();
    }, run => this.releasePlayedSpeech(run));
    this.tools = new VivicTools(request, event => this.send(event), () => this.output.start());
    this.supportsToolResultContinuation = true;
    // The voice service has no silent completion for a native delegation's commentary.
    this.supportsToolResultSuppression = false;
    this.state = 'idle';
    this.pings = [];
    this.userTranscript = {};
  }

  connect() {
    if (this.state === 'closed') return Promise.reject(new Error('语音服务会话已关闭'));
    if (this.connection) return this.connection.promise;
    this.connection = Promise.withResolvers();
    this.state = 'attaching';
    if (this.config.urlConflict) {
      this.finish(new Error(VOICE_URL_CONFLICT_MESSAGE));
      return this.connection.promise;
    }
    try {
      const url = URL.parse(this.config.url);
      if (this.config.apiKey?.startsWith('vt_') && !isInstallTrialEndpoint(url)) {
        this.finish(new Error('免费语音试用只能连接官方语音服务'));
        return this.connection.promise;
      }
      if (url?.protocol !== 'wss:' && !isLoopbackSocket(url)) {
        throw new Error('语音服务地址必须使用加密连接，本机回环地址除外');
      }
      url.searchParams.set('model', this.config.model);
      url.searchParams.set('user', 'vivic-core');
      const socket = this.socket = new this.Socket(url, {
        headers: { Authorization: 'Bearer ' + this.config.apiKey },
        maxPayload: 2 ** 21, perMessageDeflate: false,
      });
      this.deadline = setTimeout(() => this.finish(new Error('语音服务会话握手超时')), 15_000);
      socket.on('open', () => this.send({ action: 'attach_session', delegation: { type: 'client' } }));
      socket.on('message', (raw, binary) => {
        if (this.state === 'closed') return;
        try {
          if (binary) {
            if (this.isConnected()) this.output.audio(raw);
          } else {
            this.receive(JSON.parse(raw.toString()));
          }
        } catch {
          this.finish(new Error('语音服务会话事件处理失败'));
        }
      });
      socket.on('unexpected-response', (req, res) => {
        this.finish(new Error(rejectionMessage(res, this.config.apiKey?.startsWith('vt_'))));
        res.destroy();
        req.destroy();
      });
      socket.on('error', () => this.finish(connectionError()));
      socket.on('close', (code) => this.finish(code === 1000 && this.isConnected() ? undefined : connectionError()));
    } catch {
      // A WebSocket constructor can include the URL or a header value in its error.
      this.finish(connectionError());
    }
    return this.connection.promise;
  }

  isConnected() { return this.state === 'ready'; }

  write(payload) {
    if (this.state === 'closed') return;
    try {
      if (this.socket.bufferedAmount + Buffer.byteLength(payload) > 512_000) {
        this.finish(new Error('语音服务发送积压'));
        return;
      }
      this.socket.send(payload);
    } catch {
      this.finish(connectionError());
    }
  }

  send(event) { this.write(JSON.stringify(event)); }

  historyFor(runId) {
    let pending = this.pendingHistory.get(runId);
    if (!pending) {
      pending = { fences: [] };
      this.pendingHistory.set(runId, pending);
    }
    return pending;
  }

  rememberSpeech(run) {
    // The SDK can retire a response before the service cut-off or last playback receipt.
    const runId = run.runId ?? run.id;
    if (!this.readyRuns.has(runId)) this.historyFor(runId).speech = run;
  }

  releasePlayedSpeech(run) {
    if (run.finalTranscript !== undefined || run.serviceEnded) {
      // The phone has confirmed the entire output, including for older services without sentence offsets.
      this.releaseHistory(run.runId ?? run.id, run.finalTranscript ?? playedText(run));
    }
  }

  releaseHistory(runId, text) {
    if (!runId || this.readyRuns.has(runId)) return;
    this.readyRuns.add(runId);
    if (text) this.historyFor(runId).text = text;
    this.flushHistory();
  }

  flushHistory({ closing = false, hostClosing = false } = {}) {
    for (const [runId, pending] of this.pendingHistory) {
      const ready = this.readyRuns.has(runId);
      const stoppedAfterEnd = pending.speech?.serviceEnded && pending.speech.stopped;
      if (!closing && !ready && !stoppedAfterEnd) continue;
      const active = this.output.active;
      if (!closing && active && (active.runId ?? active.id) !== runId) continue;
      this.pendingHistory.delete(runId);
      if (stoppedAfterEnd) this.readyRuns.add(runId);
      const text = ready ? pending.text : playedText(pending.speech);
      if (!text && !pending.fences.length) continue;
      // A cancelled or late card has no live speech response to carry it. Give the
      // cards a text-only response of their own after the previous owner finishes.
      let responseId;
      if (!active && !hostClosing) {
        responseId = this.output.finished.has(runId) ? randomUUID() : runId;
        this.request.onEvent?.({ direction: 'server', type: 'response.created', responseId });
      }
      if (text) this.request.onTranscript?.('assistant', text, true);
      for (const fence of pending.fences) this.request.onTranscript?.('assistant', fence, true);
      if (responseId) this.request.onResponseDone?.({ responseId, status: 'completed' });
    }
  }

  sendAudio(audio) {
    if (!audio.length || this.state === 'closed') return;
    if (!this.isConnected()) {
      this.pendingAudio.enqueue(audio);
      return;
    }
    const pcm = this.format.encoding === 'g711_ulaw' ? mulawToPcm(audio) : audio;
    const samples = this.input.process(pcm);
    const bytes = this.remainder.length ? Buffer.concat([this.remainder, samples]) : samples;
    let offset = 0;
    for (; offset + FRAME_BYTES <= bytes.length; offset += FRAME_BYTES) {
      this.write(bytes.subarray(offset, offset + FRAME_BYTES));
    }
    this.remainder = Buffer.from(bytes.subarray(offset));
  }

  receive({ action, data = {} }) {
    if (action === 'session.closing') {
      this.finish(new Error(closingMessages.get(data?.code) ?? '语音服务已结束通话'));
      return;
    }
    if (action === 'error' || (action === 'session.updated' && data?.error)) {
      const code = data?.error?.code ?? data?.code ?? '';
      if (action === 'error' && this.state === 'configuring' && code === 'unsupported_action' &&
          (data?.error?.message ?? data?.message ?? '').includes('media.configure')) return;
      if (action === 'error' && this.awaitingSpeakerChange && code === 'invalid_public_request') {
        this.awaitingSpeakerChange = false;
        return;
      }
      this.finish(new Error(/limit|capacity/i.test(code) ?
        '语音服务请求过于频繁' : '语音服务出错'));
      return;
    }
    if (action === 'session_attached' && this.state === 'attaching') {
      this.state = 'configuring';
      const rate = this.format.sampleRateHz === 16_000 ? 16_000 : 24_000;
      this.send({ action: 'media.configure', output_audio: { format: 'pcm16', sample_rate: rate } });
      if (nonEmptyString(this.config.speaker)) {
        this.awaitingSpeakerChange = true;
        this.send({ action: 'change_voice', voice_name: this.config.speaker });
      }
      const prompt = [this.request.instructions, this.config.voice && ('声音偏好：' + this.config.voice),
        readDeviceContext(resolveStateDir()), shortReplies]
        .filter(Boolean).join('\n');
      this.send({ action: 'session.update', session: {
        persona: { name: 'Vivic', prompt }, tools: this.tools.definitions, cards: Boolean(this.config.cards),
      } });
      return;
    }
    if (action === 'media.configured') {
      const rate = data?.output_audio?.sample_rate;
      if ([16_000, 24_000, 48_000].includes(rate)) this.output.sampleRate = rate;
      return;
    }
    if (action === 'session.updated' && this.state === 'configuring') {
      clearTimeout(this.deadline);
      this.state = 'ready';
      this.heartbeat = setInterval(() => {
        if (this.pings.length >= 2) return this.finish(new Error('语音服务心跳超时'));
        const timestamp = Date.now();
        this.pings.push(timestamp);
        this.send({ action: 'ping', timestamp });
      }, 15_000);
      for (const audio of this.pendingAudio.drain()) this.sendAudio(audio);
      if (!this.isConnected()) return;
      this.connection.resolve();
      this.request.onReady?.();
      return;
    }
    // The configured speaker can be acknowledged before session.updated.
    if (action === 'voice_changed' && (this.awaitingSpeakerChange || this.isConnected())) {
      this.awaitingSpeakerChange = false;
      if (typeof data?.name !== 'string') return;
      this.request.onEvent?.({
        direction: 'server', type: 'voice_changed', ...(nonEmptyString(data.name) && { detail: data.name }),
      });
      return;
    }
    if (!this.isConnected()) return;
    switch (action) {
      case 'pong': {
        const index = this.pings.indexOf(data.client_timestamp);
        if (index >= 0) this.pings.splice(0, index + 1);
        break;
      }
      case 'input.speech.started':
        this.userTranscript.partialText = '';
        this.request.onEvent?.({ direction: 'server', type: 'input_audio_buffer.speech_started' });
        break;
      case 'input.speech.stopped':
        this.request.onEvent?.({ direction: 'server', type: 'input_audio_buffer.speech_stopped' });
        break;
      case 'input.transcript.updated':
      case 'input.transcript.done':
        transcript(this.request, 'user', this.userTranscript, data.text, action !== 'input.transcript.updated');
        break;
      case 'input.transcript.revised':
        // A correction can belong to an older utterance while the next one is partial.
        if (typeof data.text === 'string') this.request.onTranscript?.('user', data.text, true);
        break;
      case 'output.transcript.updated':
      case 'output.transcript.done': {
        const final = action === 'output.transcript.done';
        // Synthesis may finish while audio for the same text is still queued.
        const run = this.output.start(data);
        if (run && !run.stopped && !this.readyRuns.has(run.runId ?? run.id) && typeof data.text === 'string') {
          if (final) {
            run.finalTranscript = data.text;
            if (run.playbackComplete) this.releasePlayedSpeech(run);
          } else {
            transcript(this.request, 'assistant', run, data.text, false);
          }
        }
        break;
      }
      case 'response.audio.started':
        if (this.output.start(data)) this.tools.speaking.add(data.run_id);
        break;
      case 'response.audio.context':
        this.output.context(data);
        break;
      case 'output.transcript.checkpoint':
        this.output.checkpoint(data, this.pendingHistory.get(data.run_id)?.speech);
        break;
      case 'response.cue':
        this.output.cue(data);
        break;
      case 'response.audio.done':
        this.output.audioDone(data);
        break;
      case 'response.audio.stop':
        this.output.interrupt(data.run_id);
        this.flushHistory();
        break;
      case 'response.card': {
        const card = data?.card;
        if (!card || typeof card !== 'object' || Array.isArray(card) || typeof card.title !== 'string' ||
            !Array.isArray(card.blocks) || card.blocks.length === 0) break;
        this.request.onEvent?.({
          direction: 'server', type: 'response.card',
          ...(nonEmptyString(data.run_id) && { responseId: data.run_id }),
          ...(nonEmptyString(data.card_id) && { itemId: data.card_id }),
        });
        if (this.config.cards === false || !nonEmptyString(data.run_id) ||
            !nonEmptyString(data.card_id) || this.cardIds.has(data.card_id)) break;
        const fence = panelFence(card);
        if (!fence) break;
        this.cardIds.add(data.card_id);
        const runId = data.run_id;
        this.historyFor(runId).fences.push(fence);
        this.flushHistory();
        break;
      }
      case 'response.interrupted':
      case 'response.ended': {
        const interrupted = action === 'response.interrupted';
        const run = this.output.active;
        const runId = data.run_id ?? run?.runId ?? run?.id;
        if (run && !run.runId && runId && !this.output.finished.has(runId)) this.output.start(data);
        const ownsSpeech = run && (run.runId ?? run.id) === runId;
        const speech = ownsSpeech ? run : this.pendingHistory.get(runId)?.speech;
        // response.ended can be a service-side drain timeout before the client's last mark.
        const completed = !interrupted && (!data.status || data.status === 'completed');
        if (!completed || speech?.stopped || !speech?.audioDone || !speech.unplayed.length) {
          const cut = interrupted && typeof data.text === 'string' ? data.text : undefined;
          this.releaseHistory(runId, playedText(speech, cut));
        }
        this.output.end(data, interrupted);
        this.tools.endSpeech(data.run_id);
        break;
      }
      case 'response.function_call_arguments.done':
      case 'session.delegation.created':
        this.tools.receive(data, action === 'session.delegation.created');
        break;
      case 'response.done':
        for (const item of data.response?.output ?? []) {
          if (item?.type === 'function_call') this.tools.receive(item, false);
        }
        break;
      case 'conversation.item.created':
        this.tools.acknowledge(data.item);
        break;
      case 'response.function_call.cancel_requested':
        this.tools.cancel(data.call_id, false);
        break;
      case 'session.delegation.cancelled':
        this.tools.cancel(data.delegation?.id ?? data.delegation_id, true);
        break;
    }
  }

  // The voice service owns VAD and accepts PCM frames without media timestamps.
  setMediaTimestamp() {}
  acknowledgeMark(mark) { this.output.acknowledge(mark); }

  handleBargeIn() {
    if (!this.isConnected()) return;
    this.output.interrupt();
    // Acknowledge cancellation now. Its queued cards still wait for the service's
    // final transcript/terminal event, or for hangup if the service sends neither.
    if (this.output.active) this.output.end({}, true);
    else {
      this.request.onEvent?.({ direction: 'server', type: 'response.cancelled' });
      this.flushHistory();
    }
  }

  submitToolResult(callId, result, options) {
    if (this.isConnected()) this.tools.submit(callId, result, options);
  }

  sendUserMessage(text, options) {
    if (options?.toolChoice) throw new Error('语音服务无法强制指定下一次工具调用');
    if (this.isConnected() && text?.trim()) this.send({
      action: 'session.commentary.append', event_id: randomUUID(), status: 'completed', content: text,
    });
  }

  triggerGreeting(instructions) { this.sendUserMessage(instructions ?? '请简短问候用户。'); }

  close() { this.finish(undefined, true); }

  finish(error, hostClosing = false) {
    if (this.state === 'closed') return;
    this.state = 'closed';
    clearTimeout(this.deadline);
    clearInterval(this.heartbeat);
    this.pendingAudio.clear();
    this.tools.close();
    if (this.output.active) this.rememberSpeech(this.output.active);
    this.flushHistory({ closing: true, hostClosing });
    this.readyRuns.clear();
    this.cardIds.clear();
    this.output.close();
    this.connection?.reject(error ?? new Error('语音服务会话已关闭'));
    this.socket?.terminate();
    try {
      if (error) this.request.onError?.(error);
    } finally {
      this.request.onClose?.(error ? 'error' : 'completed');
    }
  }
}
