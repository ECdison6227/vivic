/** OpenAI-compatible streaming chat completions with tool calls (DeepSeek by default). */
export interface LlmOptions {
  apiKey: string;
  baseUrl: string;
  model: string;
  extraBody: Record<string, unknown>;
}

export type ChatMessage =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string | null; tool_calls?: ToolCall[] }
  | { role: 'tool'; content: string; tool_call_id: string };

export interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export interface ToolSpec {
  type: 'function';
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

export type LlmUsage = { promptTokens: number; cachedTokens: number; completionTokens: number };

export type LlmEvent =
  | { type: 'text'; delta: string }
  /** Emitted once at the end. `complete` is false when the stream was cut (length limit / no terminator). */
  | { type: 'tool_calls'; calls: ToolCall[]; complete: boolean }
  | ({ type: 'usage' } & LlmUsage)
  /** Emitted once at the very end of every stream. */
  | { type: 'end'; truncated: boolean };

/** Iterate a byte stream, aborting if no data arrives for `idleMs`. */
export async function* withIdleTimeout(body: ReadableStream<Uint8Array>, idleMs: number, signal?: AbortSignal): AsyncGenerator<Uint8Array> {
  const reader = body.getReader();
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    if (!signal) return;
    if (signal.aborted) return reject(signal.reason ?? new Error('aborted'));
    onAbort = () => reject(signal.reason ?? new Error('aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
  });
  aborted.catch(() => {});
  try {
    for (;;) {
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('upstream_idle_timeout')), idleMs); });
      try {
        const { value, done } = await Promise.race([reader.read(), timeout, aborted]);
        if (done) return;
        if (value) yield value;
      } finally { clearTimeout(timer); }
    }
  } finally {
    if (onAbort) signal?.removeEventListener('abort', onAbort);
    reader.cancel().catch(() => {});
  }
}

// Preserve each network read as a batch: a final usage row can follow an
// expensive text delta in the same read. Flush the final line even without LF.
async function* dataLines(body: ReadableStream<Uint8Array>, signal: AbortSignal, jsonEnvelope: boolean) {
  const decoder = new TextDecoder();
  let tail = '';
  for await (const chunk of withIdleTimeout(body, 20_000, signal)) {
    tail += decoder.decode(chunk, { stream: true });
    if (jsonEnvelope) continue;
    const lines = tail.split('\n');
    tail = lines.pop()!;
    // A complete trailing JSON object may be awaiting only its line ending.
    // Include it now so a cutoff cannot discard an already received report.
    if (tail.startsWith('data:') && tail.trimEnd().endsWith('}')) {
      const data = tail.slice(5).trim();
      try { JSON.parse(data); lines.push(tail); tail = ''; }
      catch { /* a nested object can end before the outer SSE payload */ }
    }
    if (lines.length) yield lines;
  }
  tail += decoder.decode();
  if (tail) yield [jsonEnvelope ? 'data: ' + tail : tail];
}

export async function* chat(options: LlmOptions, messages: ChatMessage[], tools: ToolSpec[], signal: AbortSignal, maxTokens = 800,
  onUsage?: (usage: LlmUsage) => void): AsyncGenerator<LlmEvent> {
  signal.throwIfAborted();
  const body = JSON.stringify({
    model: options.model, stream: true, stream_options: { include_usage: true }, temperature: 0.7,
    max_tokens: maxTokens, messages, ...(tools.length ? { tools } : {}), ...options.extraBody,
  });
  const response = await fetch(options.baseUrl + '/chat/completions', {
    method: 'POST', signal,
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + options.apiKey },
    body,
  });
  if (!response.ok || !response.body) {
    const detail = await response.text().catch(() => '');
    throw new Error(`llm_http_${response.status}: ${detail.slice(0, 300)}`);
  }
  const estimate = { promptTokens: Buffer.byteLength(body), cachedTokens: 0, completionTokens: 0 };
  let actual: LlmUsage | undefined;
  const jsonEnvelope = /\b(?:application\/json|[\w.-]+\+json)\b/i.test(response.headers.get('content-type') ?? '');
  const calls: { id: string; name: string; arguments: string }[] = [];
  let finish: string | null = null;
  let terminated = false;
  for await (const lines of dataLines(response.body, signal, jsonEnvelope)) {
    signal.throwIfAborted();
    const events: LlmEvent[] = [];
    let invalid: unknown;
    let rejected = false;
    let modelProgress = false;
    for (const line of lines) {
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (!data) continue;
      if (data === '[DONE]') { terminated = true; continue; }
      let event;
      try { event = JSON.parse(data); } catch (err) { invalid = err; continue; }
      if (event?.error) rejected = true;
      if (Number.isSafeInteger(event?.usage?.prompt_tokens) && event.usage.prompt_tokens >= 0 &&
          Number.isSafeInteger(event.usage.completion_tokens) && event.usage.completion_tokens >= 0) {
        const cached = event.usage.prompt_cache_hit_tokens ?? event.usage.prompt_tokens_details?.cached_tokens;
        actual = { promptTokens: event.usage.prompt_tokens,
          cachedTokens: Number.isSafeInteger(cached) ? Math.max(0, Math.min(event.usage.prompt_tokens, cached)) : 0,
          completionTokens: event.usage.completion_tokens };
        events.push({ type: 'usage', ...actual });
        modelProgress = true;
      }
      const choice = event?.choices?.[0];
      if (choice && typeof choice === 'object' && !Array.isArray(choice)) modelProgress = true;
      if (choice?.finish_reason) finish = choice.finish_reason;
      const delta = choice?.delta;
      if (!delta) continue;
      if (onUsage && !actual) {
        const parts = [delta.content, delta.reasoning_content];
        for (const call of delta.tool_calls ?? []) parts.push(call.function?.name, call.function?.arguments);
        for (const part of parts) if (typeof part === 'string') estimate.completionTokens += Buffer.byteLength(part);
      }
      if (typeof delta.content === 'string' && delta.content) events.push({ type: 'text', delta: delta.content });
      for (const tc of delta.tool_calls ?? []) {
        const slot = (calls[tc.index ?? 0] ??= { id: '', name: '', arguments: '' });
        if (tc.id) slot.id = tc.id;
        if (tc.function?.name) slot.name += tc.function.name;
        if (tc.function?.arguments) slot.arguments += tc.function.arguments;
      }
    }
    // Queued requests can receive headers and keep-alives before inference.
    // From the first choice, meter request/output bytes until actual usage arrives.
    if (modelProgress) onUsage?.(actual ?? estimate);
    signal.throwIfAborted();
    if (rejected) throw new Error('llm_request_rejected');
    if (invalid) throw invalid;
    yield* events;
    if (terminated) break;
  }
  const complete = (terminated || finish !== null) && finish !== 'length';
  const named = calls.filter(c => c && c.name);
  if (named.length) {
    yield {
      type: 'tool_calls',
      complete,
      calls: named.map((c, i) => ({ id: c.id || `call_${Date.now()}_${i}`, type: 'function', function: { name: c.name, arguments: c.arguments || '{}' } })),
    };
  }
  yield { type: 'end', truncated: finish === 'length' };
}
