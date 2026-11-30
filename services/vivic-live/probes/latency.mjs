// Measure first-byte latency of Volcengine TTS (48k PCM) and DeepSeek streaming.
const t0 = performance.now();
const tts = await fetch('https://openspeech.bytedance.com/api/v3/tts/unidirectional/sse', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'X-Api-Key': process.env.VOLC_TTS_API_KEY, 'X-Api-Resource-Id': 'seed-tts-2.0' },
  body: JSON.stringify({ req_params: { text: '好的，我这就帮你查一下明天上海的天气。', speaker: 'zh_female_vv_uranus_bigtts', audio_params: { format: 'pcm', sample_rate: 48000 } } }),
});
let first = 0, bytes = 0, buf = '';
const dec = new TextDecoder();
for await (const chunk of tts.body) {
  buf += dec.decode(chunk, { stream: true });
  const lines = buf.split('\n'); buf = lines.pop();
  for (const l of lines) {
    if (!l.startsWith('data:')) continue;
    const e = JSON.parse(l.slice(5));
    if (e.code && e.code !== 20000000) { console.log('TTS error', e.code, e.message); }
    if (e.data) { if (!first) first = performance.now() - t0; bytes += Buffer.from(e.data, 'base64').length; }
  }
}
console.log(`TTS status=${tts.status} firstAudio=${first.toFixed(0)}ms total=${(performance.now()-t0).toFixed(0)}ms audio=${(bytes/96).toFixed(0)}ms@48k`);

for (const model of ['deepseek-flash']) {
  const t1 = performance.now();
  const r = await fetch('https://api.deepseek.com/chat/completions', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + process.env.DEEPSEEK_API_KEY },
    body: JSON.stringify({ model, stream: true, max_tokens: 60, messages: [{ role: 'system', content: '你是语音助手，回答简短口语化。' }, { role: 'user', content: '明天适合去爬山吗？' }] }),
  });
  let ft = 0, text = '';
  for await (const chunk of r.body) {
    for (const l of dec.decode(chunk).split('\n')) {
      if (!l.startsWith('data:') || l.includes('[DONE]')) continue;
      try { const d = JSON.parse(l.slice(5)).choices?.[0]?.delta?.content; if (d) { if (!ft) ft = performance.now() - t1; text += d; } } catch {}
    }
  }
  console.log(`LLM ${model} status=${r.status} firstToken=${ft.toFixed(0)}ms total=${(performance.now()-t1).toFixed(0)}ms text=${text.slice(0,40)}`);
}
