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

export type LlmEvent =
  | { type: 'text'; delta: string }
  /** Emitted once at the end. `complete` is false when the stream was cut (length limit / no terminator). */
  | { type: 'tool_calls'; calls: ToolCall[]; complete: boolean }
  | { type: 'usage'; promptTokens: number; cachedTokens: number; completionTokens: number }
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

export async function* chat(options: LlmOptions, messages: ChatMessage[], tools: ToolSpec[], signal: AbortSignal, maxTokens = 800): AsyncGenerator<LlmEvent> {
  const response = await fetch(options.baseUrl + '/chat/completions', {
    method: 'POST',
    signal,
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + options.apiKey },
    body: JSON.stringify({
      model: options.model,
      stream: true,
      stream_options: { include_usage: true },
      temperature: 0.7,
      max_tokens: maxTokens, // short for voice turns; the background agent asks for more
      messages,
      ...(tools.length ? { tools } : {}),
      ...options.extraBody,
    }),
  });
  if (!response.ok || !response.body) {
    const body = await response.text().catch(() => '');
    throw new Error(`llm_http_${response.status}: ${body.slice(0, 300)}`);
  }
  const decoder = new TextDecoder();
  const calls: { id: string; name: string; arguments: string }[] = [];
  let buffer = '';
  let finish: string | null = null;
  let terminated = false;
  read: for await (const chunk of withIdleTimeout(response.body, 20_000, signal)) {
    buffer += decoder.decode(chunk, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop()!;
    for (const line of lines) {
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (!data) continue;
      if (data === '[DONE]') { terminated = true; break read; }
      const event = JSON.parse(data);
      if (event.usage) {
        yield {
          type: 'usage',
          promptTokens: event.usage.prompt_tokens ?? 0,
          cachedTokens: event.usage.prompt_cache_hit_tokens ?? event.usage.prompt_tokens_details?.cached_tokens ?? 0,
          completionTokens: event.usage.completion_tokens ?? 0,
        };
      }
      const choice = event.choices?.[0];
      if (choice?.finish_reason) finish = choice.finish_reason;
      const delta = choice?.delta;
      if (!delta) continue;
      if (typeof delta.content === 'string' && delta.content) yield { type: 'text', delta: delta.content };
      for (const tc of delta.tool_calls ?? []) {
        const slot = (calls[tc.index ?? 0] ??= { id: '', name: '', arguments: '' });
        if (tc.id) slot.id = tc.id;
        if (tc.function?.name) slot.name += tc.function.name;
        if (tc.function?.arguments) slot.arguments += tc.function.arguments;
      }
    }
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
