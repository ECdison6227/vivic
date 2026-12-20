import { randomUUID } from 'node:crypto';
import { REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME as consult } from 'openclaw/plugin-sdk/realtime-voice-provider';

const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function functionArgs(value) {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return undefined; }
}

function resultText(result) {
  const text = typeof result === 'string' ? result : JSON.stringify(result);
  return Array.from(text || '没有结果').slice(0, 1900).join('');
}

function commentaryText(result) {
  if (record(result)) {
    for (const key of ['text', 'result', 'output', 'error', 'message']) {
      if (typeof result[key] === 'string' && result[key].trim()) return resultText(result[key]);
    }
  }
  return resultText(result);
}

export class VivicTools {
  constructor(request, send, startResponse) {
    this.request = request;
    this.send = send;
    this.startResponse = startResponse;
    this.definitions = (request.tools ?? []).map(tool => ({
      ...tool, execution_mode: tool.name === consult ? 'async_effect' : 'sync', read_only: false,
    }));
    // The voice service can repeat a function call in response.done after its arguments.done.
    this.seen = new Set();
    this.calls = new Map();
    this.pendingAck = new Map();
    this.continuations = new Map();
    this.speaking = new Set();
  }

  receive(data, delegated) {
    const id = delegated ? data.delegation?.id : data.call_id;
    if (typeof id !== 'string' || !id) return;
    const callId = (delegated ? 'delegate:' : 'tool:') + id;
    if (this.seen.has(callId)) return;
    this.seen.add(callId);
    const name = delegated ? consult : data.name;
    const args = delegated ? { question: data.objective } : functionArgs(data.arguments);
    this.calls.set(callId, { id, name, delegated });
    if (!this.definitions.some(tool => tool.name === name) || !this.request.onToolCall ||
        !record(args) || (delegated && !(typeof args.question === 'string' && args.question.trim()))) {
      this.submit(callId, '本次请求未能完成', {}, true);
      return;
    }
    if (delegated && this.request.handleDelegationInput?.(args.question, message => {
      this.submit(callId, message);
    }) === 'control') return;
    this.startResponse();
    this.request.onToolCall({ itemId: callId, callId, name, args });
  }

  submit(callId, result, options = {}, failed = false) {
    const call = this.calls.get(callId);
    if (!call) {
      if (this.seen.has(callId)) return; // cancelled or already submitted
      throw new Error('找不到对应的语音服务工具调用');
    }
    if (call.delegated) {
      if (options.suppressResponse) throw new Error('语音服务原生委派不支持静默提交结果');
      this.send({
        action: 'session.commentary.append', delegation_id: call.id, event_id: randomUUID(),
        content: commentaryText(result),
        status: failed || result?.error || result?.ok === false || ['error', 'failed'].includes(result?.status) ? 'failed' :
          options.willContinue ? 'in_progress' : 'completed',
      });
    } else if (!options.willContinue) {
      // An ordinary voice service function call has one output. Its async acknowledgement
      // is spoken by the model; keep the call open for OpenClaw's final result.
      if (!options.suppressResponse) this.pendingAck.set(call.id, call.name === consult);
      this.send({ action: 'conversation.item.create', item: {
        type: 'function_call_output', call_id: call.id, output: resultText(result),
      } });
    }
    if (!options.willContinue) this.calls.delete(callId);
  }

  acknowledge(item) {
    const id = item?.call_id;
    if (!this.pendingAck.has(id) || (item.type && item.type !== 'function_call_output')) return;
    const asyncTool = this.pendingAck.get(id);
    this.pendingAck.delete(id);
    if (asyncTool && this.speaking.size) {
      this.continuations.set(id, setTimeout(() => this.resume(id), 10_000));
    } else {
      this.resume(id);
    }
  }

  resume(id) {
    clearTimeout(this.continuations.get(id));
    this.continuations.delete(id);
    this.send({ action: 'response.create', response: { call_ids: [id] } });
  }

  endSpeech(runId) {
    this.speaking.delete(runId);
    if (!this.speaking.size) {
      for (const id of this.continuations.keys()) this.resume(id);
    }
  }

  cancel(id, delegated) {
    if (typeof id !== 'string' || !id) return;
    const callId = (delegated ? 'delegate:' : 'tool:') + id;
    this.seen.add(callId);
    if (!delegated) {
      this.pendingAck.delete(id);
      clearTimeout(this.continuations.get(id));
      this.continuations.delete(id);
    }
    if (this.calls.delete(callId)) {
      this.request.onEvent?.({ direction: 'server', type: 'tool.call.cancelled', itemId: callId });
    }
  }

  close() {
    for (const timer of this.continuations.values()) clearTimeout(timer);
    this.continuations.clear();
    this.pendingAck.clear();
    this.speaking.clear();
    this.calls.clear();
    this.seen.clear();
  }
}
