const DEFAULT_TIMEOUT_MS = 2500;

export function fastModelParameters() {
  return {
    reasoning_effort: 'none',
    enable_thinking: false,
    thinking: { type: 'disabled' },
    extra_body: { enable_thinking: false, thinking: { type: 'disabled' } },
  };
}

export async function requestMeetingFastModel({
  llmConfig,
  systemPrompt,
  userPrompt,
  temperature = 0,
  maxTokens = 1024,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  signal,
  fetchImpl = globalThis.fetch,
}) {
  if (!llmConfig?.baseUrl || !llmConfig?.model || typeof fetchImpl !== 'function') return undefined;
  const headers = { 'Content-Type': 'application/json' };
  if (llmConfig.apiKey) headers.Authorization = `Bearer ${llmConfig.apiKey}`;
  const signals = [AbortSignal.timeout(Math.max(1, timeoutMs))];
  if (signal) signals.push(signal);
  const response = await fetchImpl(`${llmConfig.baseUrl}/chat/completions`, {
    method: 'POST',
    headers,
    signal: typeof AbortSignal.any === 'function' ? AbortSignal.any(signals) : signals[0],
    body: JSON.stringify({
      model: llmConfig.model,
      temperature,
      max_tokens: maxTokens,
      ...fastModelParameters(),
      messages: [{ role: 'system', content: systemPrompt }, { role: 'user', content: userPrompt }],
    }),
  });
  if (!response.ok) throw new Error(`HTTP_${response.status}`);
  const body = await response.json();
  const content = body?.choices?.[0]?.message?.content;
  return typeof content === 'string' && content.trim() ? content.trim() : undefined;
}

export async function reviseMeetingUtterance({
  text,
  context = [],
  llmConfig,
  timeoutMs = 2500,
  signal,
  fetchImpl,
}) {
  const result = await requestMeetingFastModel({
    llmConfig, timeoutMs, signal, fetchImpl, maxTokens: 512,
    systemPrompt: [
      '你是实时字幕句尾微调器。只修正同音错字、明显口误和标点，绝不扩写、删减事实、总结或改变意思。',
      '保留原有语言、专名、数字、代码与说话人口吻。无法确定时原样返回。只输出修订后的单句正文，不要解释或引号。',
    ].join('\n'),
    userPrompt: [
      context.length ? `前两句仅供消歧，不要输出：\n${context.slice(-2).join('\n')}` : '',
      `待修订句：${text}`,
    ].filter(Boolean).join('\n\n'),
  });
  if (!result) return undefined;
  const cleaned = result.replace(/^```[^\n]*\n|```$/g, '').trim();
  if (!cleaned || cleaned === text || cleaned.length > Math.max(100, text.length * 2) || /[\r\n]/.test(cleaned)) return undefined;
  return cleaned;
}
