import { withIdleTimeout } from './llm.ts';

/**
 * Volcengine (豆包) TTS 2.0, unidirectional SSE streaming. One request per
 * sentence; Node's fetch keeps the TLS connection alive so warm requests
 * return first audio in ~0.5 s (cold ~1.3 s, so call warm() at session start).
 */
export interface TtsOptions {
  url: string;
  apiKey: string;
  resourceId: string;
}

export interface TtsRequest {
  text: string;
  speaker: string;
  sampleRate: number;
  /** -50..100, 0 = normal (Volcengine speech_rate). */
  speechRate?: number;
  /** -50..100, 0 = normal (Volcengine loudness_rate). */
  loudnessRate?: number;
  signal?: AbortSignal;
}

export async function warmTts(options: TtsOptions) {
  try { await fetch(options.url, { method: 'HEAD', signal: AbortSignal.timeout(5000) }).then(r => r.body?.cancel()); } catch { /* best effort */ }
}

/** Yields raw PCM16 mono chunks at the requested sample rate. */
export async function* synthesize(options: TtsOptions, req: TtsRequest): AsyncGenerator<Buffer> {
  const response = await fetch(options.url, {
    method: 'POST',
    signal: req.signal,
    headers: { 'Content-Type': 'application/json', 'X-Api-Key': options.apiKey, 'X-Api-Resource-Id': options.resourceId },
    body: JSON.stringify({
      req_params: {
        text: req.text,
        speaker: req.speaker,
        audio_params: {
          format: 'pcm',
          sample_rate: req.sampleRate,
          ...(req.speechRate ? { speech_rate: req.speechRate } : {}),
          ...(req.loudnessRate ? { loudness_rate: req.loudnessRate } : {}),
        },
      },
    }),
  });
  if (!response.ok || !response.body) {
    const body = await response.text().catch(() => '');
    throw new Error(`tts_http_${response.status}: ${body.slice(0, 200)}`);
  }
  const decoder = new TextDecoder();
  let buffer = '';
  let carry: Buffer | null = null; // keep PCM aligned to 2-byte samples
  for await (const chunk of withIdleTimeout(response.body, 10_000, req.signal)) {
    buffer += decoder.decode(chunk, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop()!;
    for (const line of lines) {
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (!data) continue;
      const event = JSON.parse(data);
      if (event.code === 20000000) return;
      if (event.code && event.code !== 0) throw new Error(`tts_error_${event.code}: ${String(event.message).slice(0, 200)}`);
      if (!event.data) continue;
      let pcm: Buffer = Buffer.from(event.data, 'base64');
      if (carry) { pcm = Buffer.concat([carry, pcm]); carry = null; }
      if (pcm.length % 2) { carry = pcm.subarray(pcm.length - 1); pcm = pcm.subarray(0, pcm.length - 1); }
      if (pcm.length) yield pcm;
    }
  }
}
