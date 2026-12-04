/** Runtime configuration. Secrets come from the environment only and are never logged. */
import { DEFAULT_VOICE } from './tools/voice.ts';

export interface Config {
  port: number;
  host: string;
  /** Accepted API keys for our own /v1/realtime endpoint. Empty = auth disabled (dev only, localhost bind). */
  apiKeys: string[];
  /** Speech providers. "deepseek" = DeepSeek tool APIs (same key as the LLM). */
  asr: {
    provider: 'volc' | 'deepseek' | 'local';
    /** local provider: ws URL of local/asr_server.py */
    localUrl: string;
    apiKey: string;
    resourceId: string;
    url: string;
    /** Silence (ms) after which Volcengine finalises an utterance. Lower = snappier turns, more mid-sentence cuts. */
    endWindowMs: number;
  };
  tts: {
    provider: 'volc' | 'deepseek' | 'local';
    /** local provider: http URL of local/tts_server.py */
    localUrl: string;
    apiKey: string;
    resourceId: string;
    url: string;
    defaultSpeaker: string;
  };
  /** DeepSeek tool APIs (ASR / TTS / Search / Fetch); empty key = unavailable. */
  deepseek: { apiKey: string; baseUrl: string };
  llm: {
    apiKey: string;
    baseUrl: string;
    model: string;
    /** Extra JSON merged into every chat request, e.g. {"thinking":{"type":"disabled"}}. */
    extraBody: Record<string, unknown>;
  };
  usageLog: string;
  /** Web search for the realtime model and the background agent. */
  search: { provider: 'deepseek' | 'bing' | 'bocha' | 'tavily'; key?: string };
  /** Directory for the SQLite database and stored files. */
  dataDir: string;
  /** Debug only: append conversation events (with text) to this file. Off unless LIVE_TRANSCRIPT_LOG is set. */
  transcriptLog?: string;
}

function pickSearch(env: NodeJS.ProcessEnv, dsKey: string): Config['search'] {
  const want = env.LIVE_SEARCH_PROVIDER;
  if ((want === 'bocha' || (!want && !dsKey)) && env.BOCHA_API_KEY) return { provider: 'bocha', key: env.BOCHA_API_KEY };
  if ((want === 'tavily' || (!want && !dsKey)) && env.TAVILY_API_KEY) return { provider: 'tavily', key: env.TAVILY_API_KEY };
  if (want !== 'bing' && dsKey) return { provider: 'deepseek', key: dsKey };
  return { provider: 'bing' };
}

export function list(value: string | undefined) {
  return (value ?? '').split(',').map(s => s.trim()).filter(Boolean);
}

export function isLoopbackUrl(urlStr: string): boolean {
  const hostname = URL.parse(urlStr)?.hostname ?? '';
  return ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(hostname);
}

function json(value: string | undefined, fallback: Record<string, unknown>) {
  if (!value) return fallback;
  try { return JSON.parse(value) as Record<string, unknown>; } catch { throw new Error('LIVE_LLM_EXTRA_BODY must be JSON'); }
}

export function loadConfig(env = process.env): Config {
  const volcKey = env.VOLC_API_KEY || env.VOLC_TTS_API_KEY || '';
  const llmBase = (env.LIVE_LLM_BASE_URL || env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com').replace(/\/+$/, '');
  const isDeepSeek = /deepseek/i.test(llmBase);
  const dsKey = env.DEEPSEEK_API_KEY || (isDeepSeek ? env.LIVE_LLM_API_KEY || '' : '');
  const ttsProvider = env.LIVE_TTS_PROVIDER === 'deepseek' ? 'deepseek' : env.LIVE_TTS_PROVIDER === 'local' ? 'local' : 'volc';
  return {
    port: Number(env.PORT || 18790),
    host: env.HOST || '127.0.0.1',
    apiKeys: list(env.LIVE_API_KEYS),
    asr: {
      provider: env.LIVE_ASR_PROVIDER === 'deepseek' ? 'deepseek' : env.LIVE_ASR_PROVIDER === 'local' ? 'local' : 'volc',
      localUrl: env.LOCAL_ASR_URL || 'ws://127.0.0.1:6006',
      apiKey: env.VOLC_ASR_API_KEY || volcKey,
      // volc.seedasr.sauc.duration = 豆包流式语音识别 2.0 (1 元/小时); volc.bigasr.sauc.duration = 上一代 (4.5 元/小时)
      resourceId: env.VOLC_ASR_RESOURCE_ID || 'volc.seedasr.sauc.duration',
      url: env.VOLC_ASR_URL || 'wss://openspeech.bytedance.com/api/v3/sauc/bigmodel_async',
      endWindowMs: Number(env.LIVE_ASR_END_WINDOW_MS || 500),
    },
    tts: {
      provider: ttsProvider,
      localUrl: env.LOCAL_TTS_URL || 'http://127.0.0.1:6007',
      apiKey: env.VOLC_TTS_API_KEY || volcKey,
      resourceId: env.VOLC_TTS_RESOURCE_ID || 'seed-tts-2.0',
      url: env.VOLC_TTS_URL || 'https://openspeech.bytedance.com/api/v3/tts/unidirectional/sse',
      defaultSpeaker: env.LIVE_TTS_SPEAKER || (ttsProvider === 'deepseek' ? 'stella' : ttsProvider === 'local' ? '0' : DEFAULT_VOICE.id),
    },
    deepseek: { apiKey: dsKey, baseUrl: (env.DEEPSEEK_TOOLS_BASE_URL || 'https://api.deepseek.com').replace(/\/+$/, '') },
    llm: {
      apiKey: env.LIVE_LLM_API_KEY || env.DEEPSEEK_API_KEY || '',
      baseUrl: llmBase,
      model: env.LIVE_LLM_MODEL || (isDeepSeek ? 'deepseek-flash' : env.DEEPSEEK_MODEL || ''),
      extraBody: json(env.LIVE_LLM_EXTRA_BODY, isDeepSeek ? { thinking: { type: 'disabled' } } : {}),
    },
    usageLog: env.LIVE_USAGE_LOG || 'logs/usage.jsonl',
    // DeepSeek Search (5 元/千次) when a DeepSeek key exists; LIVE_SEARCH_PROVIDER overrides.
    search: pickSearch(env, dsKey),
    dataDir: env.LIVE_DATA_DIR || 'data',
    transcriptLog: env.LIVE_TRANSCRIPT_LOG || undefined,
  };
}
