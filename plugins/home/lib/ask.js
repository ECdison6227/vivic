import { randomUUID } from 'node:crypto';
import { answer } from './node-policy.js';
import { unavailable } from './protocol.js';

// Schedule in the host service context. The read-only request ends at acceptance.
export class TvQuestions {
  active = new Map();

  constructor(llm, scheduler) {
    this.llm = llm;
    this.scheduler = scheduler;
  }

  accept(home, tvId, binding, {askId, text}) {
    const receipt = {askId, accepted:true};
    const entry = JSON.stringify([tvId,askId]);
    const previous = this.active.get(entry);
    if (previous?.binding === binding) {
      if (previous.text !== text) unavailable();
      return receipt;
    }
    const task = { binding, text };
    const current = () => this.active.get(entry) === task && !!home.audience(tvId,binding) && !this.scheduler.signal.aborted;
    const send = payload => home.enqueue(tvId, () => home.nodes.deliver(home.call, tvId, answer, { askId, ...payload }, current));
    const runId = randomUUID(); // Independent of caller-chosen askId, even across TVs.
    this.active.set(entry, task);
    try {
      this.scheduler.schedule({ id:runId, delayMs:0, run: async () => {
        try {
          if (!current()) return;
          const {userId} = binding;
          const messages = home.store.tvMessages(userId, home.now());
          messages.push({role:'user', content:text});
          // The SDK's direct provider path takes only these messages and system prompt.
          // It has no agent bootstrap, memory tools, chat session or transcript.
          const signal = AbortSignal.any([this.scheduler.signal, AbortSignal.timeout(300000)]);
          const result = await this.llm.complete({
            purpose:'vivic-tv-ask', systemPrompt:'你是家庭电视上的 Vivic 助手。请用适合电视阅读的简洁文字回答。',
            messages, signal,
          });
          if (!current()) return;
          if (typeof result.text !== 'string' || !result.text.trim() ||
              !['stop','length'].includes(result.stopReason)) unavailable();
          await send({delta:result.text});
          if (!current()) return;
          home.store.saveTvTurn(userId, text, result.text, home.now());
          await send({done:true});
        } catch { if (current()) await send({done:true,error:'UNAVAILABLE'}).catch(() => {}); }
        finally { if (this.active.get(entry) === task) this.active.delete(entry); }
      } });
    } catch { this.active.delete(entry); unavailable(); }
    return receipt;
  }
}
