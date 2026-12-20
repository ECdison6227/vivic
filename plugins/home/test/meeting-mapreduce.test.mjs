import test from 'node:test';
import assert from 'node:assert/strict';
import { filterLiveCaptionText, isShortEnglishAsrNoise, mapMeetingOutlineChunk, mapMeetingTranscriptChunks } from '../lib/meetings.js';

test('isShortEnglishAsrNoise：只屏蔽纯 1-4 字母无意义噪词，不伤正常英文单词', () => {
  // 静音期短英文幻觉（纯 1-4 字母无意义噪词，1-2 词）。
  for (const noise of ['um', 'er ah', 'hm', 'sh', 'la la', 'zz', 'ya ya']) {
    assert.equal(isShortEnglishAsrNoise(noise), true, noise);
  }
  // 正常英文单词不受影响。
  for (const word of ['hello', 'thanks', 'okay', 'meeting', 'apple', 'python', 'data', 'schedule']) {
    assert.equal(isShortEnglishAsrNoise(word), false, word);
  }
  // 超过 4 字母、3 词以上、或含中文/数字不算噪词。
  for (const text of ['meeting', 'hello world', '有内容', '123', 'code', 'test plan', '嗯 uh', 'wa wa wa']) {
    assert.equal(isShortEnglishAsrNoise(text), false, text);
  }
});

test('filterLiveCaptionText：清理换行并屏蔽短英文幻觉，正常文本保留', () => {
  assert.equal(filterLiveCaptionText('  um  '), '');
  assert.equal(filterLiveCaptionText(' 你好，\n世界 '), '你好， 世界');
  assert.equal(filterLiveCaptionText('我们下周上线。'), '我们下周上线。');
});

test('mapMeetingTranscriptChunks：按时间切块，首段约 38 秒、后续约 60 秒句子边界', () => {
  const lines = [];
  for (let i = 0; i < 200; i += 1) {
    lines.push(`[${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}] 第${i}句。`);
  }
  const chunks = mapMeetingTranscriptChunks(lines.join('\n'));
  assert.ok(chunks.length >= 1);
  // 首段约 38 秒，后续约 60 秒句子边界；每块带稳定 hash，按 index 递增。
  assert.ok(chunks[0].endMs - chunks[0].startMs <= 60_000);
  assert.deepEqual(chunks.map(c => c.index), chunks.map((_, i) => i));
  for (const chunk of chunks) {
    assert.match(chunk.hash, /^[0-9a-f]{64}$/);
    assert.ok(chunk.text.length > 0);
    assert.ok(chunk.endMs >= chunk.startMs);
  }
  // 空转写返回空数组。
  assert.deepEqual(mapMeetingTranscriptChunks(''), []);
  assert.deepEqual(mapMeetingTranscriptChunks('没有时间戳的一行'), []);
});

test('mapMeetingOutlineChunk：提炼 3-5 条并带时间锚，坏 JSON 回退原文', async () => {
  const llmConfig = { baseUrl: 'https://llm.invalid/v1', model: 'fast', apiKey: 'k' };
  const chunk = { index: 0, text: '[00:10] 确定上线时间。\n[00:15] 张明负责验收。', hash: 'abc' };
  const fetchImpl = async (_url, options) => {
    const body = JSON.parse(options.body);
    // 关闭思考快参数已注入。
    assert.equal(body.enable_thinking, false);
    return { ok: true, json: async () => ({ choices: [{ message: { content:
      '{"items":[{"text":"确定上线时间","atMs":10000},{"text":"张明负责验收","atMs":15000}]}' } }] }) };
  };
  const mapped = await mapMeetingOutlineChunk({ chunk, llmConfig, fetchImpl });
  assert.equal(mapped.hash, 'abc');
  assert.match(mapped.text, /确定上线时间/);
  assert.match(mapped.text, /\[00:10\]/);
  // 坏 JSON 回退到 chunk.text。
  const fallbackFetch = async () => ({ ok: true, json: async () => ({ choices: [{ message: { content: 'not json' } }] }) });
  const fallback = await mapMeetingOutlineChunk({ chunk, llmConfig, fetchImpl: fallbackFetch });
  assert.equal(fallback.text, chunk.text);
});
