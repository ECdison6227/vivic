const dec = new TextDecoder();
async function once(text, res = 'seed-tts-2.0', speaker = 'zh_female_vv_uranus_bigtts') {
  const t0 = performance.now();
  const r = await fetch('https://openspeech.bytedance.com/api/v3/tts/unidirectional/sse', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Api-Key': process.env.VOLC_TTS_API_KEY, 'X-Api-Resource-Id': res },
    body: JSON.stringify({ req_params: { text, speaker, audio_params: { format: 'pcm', sample_rate: 48000 } } }),
  });
  const hdr = performance.now() - t0;
  let first = 0, bytes = 0, buf = '', err = '';
  for await (const c of r.body) { buf += dec.decode(c, { stream: true }); const ls = buf.split('\n'); buf = ls.pop();
    for (const l of ls) { if (!l.startsWith('data:')) continue; const e = JSON.parse(l.slice(5)); if (e.code && e.code !== 20000000) err = e.code + ' ' + e.message; if (e.data) { if (!first) first = performance.now() - t0; bytes += Buffer.from(e.data, 'base64').length; } } }
  console.log(`${res} len=${text.length} status=${r.status} headers=${hdr.toFixed(0)} firstAudio=${first.toFixed(0)}ms total=${(performance.now()-t0).toFixed(0)}ms audio=${(bytes/96).toFixed(0)}ms ${err}`);
}
await once('好的。');
await once('好的，我这就帮你查一下。');
await once('明天上海多云转晴，最高二十度，适合出门。');
await once('好的，我这就帮你查一下。');
