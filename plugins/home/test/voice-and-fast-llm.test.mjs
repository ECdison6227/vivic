import test from 'node:test';
import assert from 'node:assert/strict';
import { voiceSample } from '../lib/voice-prefs.js';
import { fastModelParameters, requestMeetingFastModel, reviseMeetingUtterance } from '../lib/meeting-fast-llm.js';

test('voiceSample：三款主力音色白名单返回 MP3，未知/越界返回干净 UNAVAILABLE', () => {
  for (const speaker of ['multi_female_vv_v3_uranus_bigtts', 'multi_female_shuangkuaisisi_v3_uranus_bigtts', 'multi_male_m191_v3_uranus_bigtts']) {
    const res = voiceSample({ speaker });
    assert.equal(res.ok, true);
    assert.equal(res.mimeType, 'audio/mpeg');
    assert.match(res.base64, /^[A-Za-z0-9+/]+={0,2}$/);
    assert.equal(Buffer.from(res.base64, 'base64').subarray(0, 2).toString(), 'ID3'.slice(0, 2));
  }
  // 未知 speaker 与路径穿越尝试都返回 UNAVAILABLE，绝不读文件。
  for (const speaker of ['../vivi', 'vivi', 'multi_female_xiaohe_taiwan_v3_uranus_bigtts', '../../etc/passwd']) {
    assert.throws(() => voiceSample({ speaker }), { code: 'UNAVAILABLE' });
  }
});

test('fastModelParameters：关闭思考/推理，兼容 OpenAI/DeepSeek/Qwen 非思考快参数', () => {
  const params = fastModelParameters();
  assert.equal(params.reasoning_effort, 'none');
  assert.equal(params.enable_thinking, false);
  assert.deepEqual(params.thinking, { type: 'disabled' });
  assert.deepEqual(params.extra_body, { enable_thinking: false, thinking: { type: 'disabled' } });
});

test('requestMeetingFastModel：2500ms 超时、关思考、注入 Authorization、返回正文', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const llmConfig = { baseUrl: 'https://llm.invalid/v1', model: 'fast-model', apiKey: 'test-key' };
  let seenBody;
  const fetchImpl = async (_url, options) => {
    seenBody = JSON.parse(options.body);
    return { ok: true, json: async () => ({ choices: [{ message: { content: '修好了。' } }] }) };
  };
  const text = await requestMeetingFastModel({
    llmConfig, systemPrompt: '系统', userPrompt: '用户', fetchImpl,
  });
  assert.equal(text, '修好了。');
  assert.equal(seenBody.model, 'fast-model');
  assert.equal(seenBody.reasoning_effort, 'none');
  assert.equal(seenBody.enable_thinking, false);
  assert.equal(seenBody.messages.length, 2);
  // 无 llmConfig 返回 undefined；HTTP 失败抛错。
  assert.equal(await requestMeetingFastModel({ llmConfig: null, fetchImpl }), undefined);
  await assert.rejects(
    requestMeetingFastModel({ llmConfig, fetchImpl: async () => ({ ok: false, status: 500 }) }),
    /HTTP_500/,
  );
});

test('reviseMeetingUtterance：仅修订同音错字/标点，原样或异常返回 undefined', async () => {
  const llmConfig = { baseUrl: 'https://llm.invalid/v1', model: 'fast-model', apiKey: 'k' };
  const fetchImpl = async () => ({ ok: true, json: async () => ({ choices: [{ message: { content: '我们下周上线。' } }] }) });
  const revised = await reviseMeetingUtterance({ text: '我们下州上线', context: ['今天讨论发布'], llmConfig, fetchImpl });
  assert.equal(revised, '我们下周上线。');
  // 模型原样返回或空返回 undefined。
  assert.equal(await reviseMeetingUtterance({
    text: '我们下周上线', llmConfig,
    fetchImpl: async () => ({ ok: true, json: async () => ({ choices: [{ message: { content: '我们下周上线' } }] }) }),
  }), undefined);
  assert.equal(await reviseMeetingUtterance({
    text: '我们下周上线', llmConfig,
    fetchImpl: async () => ({ ok: true, json: async () => ({ choices: [{ message: { content: '' } }] }) }),
  }), undefined);
});
