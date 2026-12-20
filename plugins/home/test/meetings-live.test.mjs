import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { registerHome } from '../index.js';
import {
  applyLlmMeetingSummary,
  buildMeetingDraft,
  cleanMeetingOutline,
  countMeaningfulMeetingChars,
  LiveWhisperPool,
  MeetingService,
  normalizeLiveChinesePunctuation,
  outlineMeetingWithLlm,
  summarizeMeetingWithLlm,
} from '../lib/meetings.js';
import { hostFunction } from '../test-support/host.mjs';

const createGatewayEvents = await hostFunction('gateway-events', 'createPluginServiceGatewayEvents');
const phone = 'a'.repeat(64);
const directory = fileURLToPath(new URL('.', import.meta.url));

function fixture(t, meetingOptions = {}) {
  const root = mkdtempSync(join(directory, '.test-live-meetings-'));
  const methods = new Map();
  const tools = new Map();
  let service;
  const api = {
    pluginConfig: { pairedDeviceId: phone, tvDeviceIds: [], push: { fcm: { serviceAccountPath: join(root, 'missing.json') } } },
    config: {
      gateway: { bind: 'lan', port: 18789, tls: { enabled: true } },
      agents: { defaults: { workspace: join(root, 'workspace') } },
    },
    runtime: { state: { resolveStateDir: () => root } },
    logger: { warn() {}, info() {}, debug() {}, error() {} },
    on() {},
    registerGatewayMethod(name, handler, { scope }) { methods.set(name, { handler, scope }); },
    registerTool(factory, { name }) { tools.set(name, factory); },
    registerNodeInvokePolicy() {},
    registerService(record) { service = record; },
  };
  registerHome(api, async () => ({ ok: true }), () => new Set(), async () => ({ ok: true }), meetingOptions);
  const gatewayEvents = createGatewayEvents({ pluginId: service.id, lease: { assertActive() {} }, broadcast() {} });
  service.start({ config: api.config, logger: api.logger, gatewayEvents });
  t.after(async () => {
    await service.stop();
    rmSync(root, { recursive: true, force: true });
  });
  async function request(name, params = {}) {
    const method = methods.get(`vivic.${name}`);
    assert.ok(method, `missing ${name}`);
    let response;
    await method.handler({
      client: {
        connId: 'phone-live', clientIp: '127.0.0.1',
        connect: { role: 'operator', scopes: ['operator.read', 'operator.write'], device: { id: phone } },
        internal: { authenticatedOperator: true },
      },
      context: { nodeRegistry: new Map() }, params,
      respond(ok, value, error) { response = ok ? value : { error }; },
    });
    return response;
  }
  return { root, request, tools };
}

function wavBase64() {
  const wav = Buffer.alloc(44 + 1600);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(16_000, 24);
  wav.writeUInt32LE(32_000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(1600, 40);
  return wav.toString('base64');
}

const llmConfig = { baseUrl: 'https://llm.invalid/v1', model: 'fake-model', apiKey: 'test-key' };

test('会议有效字数只去行首时间戳，保留正文数字、字母和生僻字，忽略标点与表情', () => {
  assert.equal(countMeaningfulMeetingChars(null), 0);
  assert.equal(countMeaningfulMeetingChars(' [00:00] ...！\n 1:02:03 ￥❤️👩‍💻'), 0);
  assert.equal(countMeaningfulMeetingChars('\t[0:12] 嗯！\r\n 10:20:30 A2，𠮷。\n[01:00:01] ９'), 5);
  assert.equal(countMeaningfulMeetingChars('[00:00] 约 12:30'), 5);
  const silent = buildMeetingDraft({ segments: [] });
  assert.equal(silent.speechDetected, false);
  assert.equal(silent.meaningfulChars, 0);
  assert.equal(silent.lowInfo, true);
  assert.match(silent.brief, /暂未识别到清晰人声/);
  const short = buildMeetingDraft({ segments: [{ start: 0, end: 1, text: '嗯。' }] });
  assert.equal(short.speechDetected, true);
  assert.equal(short.meaningfulChars, 1);
  assert.equal(short.lowInfo, true);
  assert.equal(short.brief, '嗯。');
});

test('转写和重新整理保留短语音原文，7 字跳过模型，8 字和 11 字正常整理', async t => {
  let text;
  let calls = 0;
  const f = fixture(t, {
    transcriber: async () => ({ segments: [{ start: 0, end: 5, text }] }),
    summarizer: async () => { calls++; return { brief: '确认发布计划' }; },
  });
  for (const [input, count, lowInfo] of [
    ['嗯。', 1, true], ['嗯，测试一下声音。', 7, true],
    ['今天确认发布计划。', 8, false], ['下周三前把合同发给王总。', 11, false],
  ]) {
    calls = 0;
    text = input;
    const uploadId = 'summary_limit_' + count;
    await f.request('meeting.uploadChunk', { uploadId, index: 0, total: 1, dataBase64: wavBase64() });
    const result = await f.request('meeting.transcribe', { uploadId, durationMs: 5_000 });
    assert.equal(result.speechDetected, true);
    assert.equal(calls, lowInfo ? 0 : 1);
    const refreshed = await f.request('meeting.resummarize', { transcript: result.transcript });
    assert.equal(calls, lowInfo ? 0 : 2);
    for (const draft of [result, refreshed]) {
      assert.equal(draft.meaningfulChars, count);
      assert.equal(draft.lowInfo, lowInfo);
      assert.equal(draft.summarySource, lowInfo ? 'fallback' : 'llm');
      assert.equal(draft.brief, lowInfo ? input : '确认发布计划');
      if (lowInfo) assert.ok(!('minutes' in draft) && !('outline' in draft));
    }
    const saved = await f.request('meeting.save', { id: uploadId, title: '测试', summaryMd: result.summaryMd, transcript: result.transcript });
    assert.equal(saved.ok, true);
    const item = (await f.request('meeting.list')).meetings.find(row => row.id === uploadId);
    assert.equal(item.meaningfulChars, count);
    assert.equal(item.lowInfo, lowInfo);
  }
});

test('直接生成纪要也不把时间戳和长稿采样的省略提示计入门槛', async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls++;
    return { ok: true, json: async () => ({ choices: [{ message: { content: '{}' } }] }) };
  };
  for (const transcript of ['[00:00] 嗯', '[00:00] 1234\n[1:20:14] 567！', '[00:00] …\n'.repeat(7000)]) {
    assert.equal(await summarizeMeetingWithLlm({ transcript, llmConfig, fetchImpl }), null);
  }
  assert.equal(calls, 0);
  await summarizeMeetingWithLlm({ transcript: '[00:00] 1234\n[01:20:14] 5678。', llmConfig, fetchImpl });
  assert.equal(calls, 1);
});

test('实时分段：绝对时间与段尾截断、相邻中文全角标点、0600 临时 WAV 清理及同段缓存', async t => {
  let calls = 0;
  let seenTask;
  let seenMode;
  const f = fixture(t, {
    liveTranscriber: async task => {
      calls += 1;
      seenTask = task;
      seenMode = statSync(task.audioPath).mode & 0o777;
      assert.equal(existsSync(task.audioPath), true);
      return { segments: [
        { start: 1.25, end: 9.8, text: '中文,标点?保留!英文,ok?是;继续:好' },
        { start: -2, end: -1, text: '负时间截到段首' },
      ] };
    },
  });
  const params = { meetingId: 'live_0001', seq: 3, startMs: 12_000, durationMs: 8_000, dataBase64: wavBase64(), prompt: '上一句' };
  const first = await f.request('meeting.live.segment', params);
  assert.equal(first.ok, true);
  assert.deepEqual(first.segments, [
    { startMs: 13_250, endMs: 20_000, text: '中文，标点？保留！英文，ok？是；继续：好' },
    { startMs: 12_000, endMs: 12_000, text: '负时间截到段首' },
  ]);
  assert.equal(first.speechDetected, true);
  assert.equal(seenMode, 0o600);
  assert.equal(seenTask.timeoutMs, 40_000);
  assert.ok(seenTask.prompt.startsWith('以下是普通话中文会议或日常口述记录'));
  assert.ok(seenTask.prompt.endsWith('上一句'));
  assert.equal(existsSync(seenTask.audioPath), false);
  assert.deepEqual(readdirSync(join(f.root, 'vivic-meeting-uploads', 'live')), []);

  const cached = await f.request('meeting.live.segment', params);
  assert.deepEqual(cached, first);
  assert.deepEqual(cached.segments, first.segments);
  assert.equal(calls, 1);

  const bad = await f.request('meeting.live.segment', { ...params, seq: 4, durationMs: 20_001 });
  assert.equal(bad.error?.code, 'INVALID_REQUEST');
});

test('实时分段：BUSY 和逐段清理都不删除同会议排队的 WAV', async t => {
  let release;
  let started;
  const startedPromise = new Promise(resolve => { started = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  let calls = 0;
  const f = fixture(t, { liveTranscriber: async task => {
    calls += 1;
    started();
    await gate;
    assert.equal(readFileSync(task.audioPath, 'base64'), wavBase64());
    return { segments: [] };
  } });
  const liveDir = join(f.root, 'vivic-meeting-uploads', 'live', 'live_busy');
  const makeParams = seq => ({ meetingId: 'live_busy', seq, startMs: seq * 8_000, durationMs: 8_000, dataBase64: wavBase64() });
  const pending = Array.from({ length: 6 }, (_, seq) => f.request('meeting.live.segment', makeParams(seq)));
  let results;
  try {
    await startedPromise;
    await t.waitFor(() => assert.equal(readdirSync(liveDir).length, 6));
    const busy = await f.request('meeting.live.segment', makeParams(6));
    assert.equal(busy.error?.code, 'BUSY');
    assert.deepEqual(readdirSync(liveDir).sort(), pending.map((_, seq) => `${seq}.wav`));
  } finally {
    release();
    results = await Promise.all(pending);
  }
  assert.ok(results.every(result => result.ok));
  assert.equal(calls, 6);
  assert.equal(existsSync(liveDir), false);
  const after = await f.request('meeting.live.segment', makeParams(7));
  assert.equal(after.ok, true);
});

test('单段清理遇到非空目录时保留其他录音', async t => {
  let otherFile;
  const f = fixture(t, {
    liveTranscriber: async ({ audioPath }) => {
      otherFile = join(dirname(audioPath), '99.wav');
      writeFileSync(otherFile, wavBase64(), 'base64');
      return { segments: [] };
    },
  });
  const result = await f.request('meeting.live.segment', {
    meetingId: 'live_sibling', seq: 1, startMs: 0, durationMs: 500, dataBase64: wavBase64(),
  });
  assert.equal(result.ok, true);
  assert.equal(readFileSync(otherFile, 'base64'), wavBase64());
  assert.deepEqual(readdirSync(join(f.root, 'vivic-meeting-uploads', 'live', 'live_sibling')), ['99.wav']);
});

test('同会议三路连续上传：目录清理不打断下一段创建文件', async t => {
  const dataBase64 = wavBase64();
  const f = fixture(t, {
    liveTranscriber: async ({ audioPath }) => {
      assert.equal(readFileSync(audioPath, 'base64'), dataBase64);
      return { segments: [] };
    },
  });
  const upload = async lane => {
    for (let i = 0; i < 50; i++) {
      const seq = i * 3 + lane;
      const result = await f.request('meeting.live.segment', {
        meetingId: 'live_overlap', seq, startMs: seq * 500, durationMs: 500, dataBase64,
      });
      assert.equal(result.ok, true, result.error?.code);
    }
  };
  await Promise.all([upload(0), upload(1), upload(2)]);
  assert.deepEqual(readdirSync(join(f.root, 'vivic-meeting-uploads', 'live')), []);
});

test('旧格式模型输出兼容，结构化纪要补齐默认字段并生成待确认 Markdown', async t => {
  const draft = buildMeetingDraft({
    title: '旧格式', durationMs: 60_000, createdAt: Date.now(),
    segments: [{ start: 0.76, end: 5, text: '决定下周上线。' }],
  });
  const merged = applyLlmMeetingSummary(draft, {
    brief: '确定上线', decisions: ['旧格式结论'],
    actionItems: ['旧格式待办'], keyPoints: ['旧格式要点'],
    outline: { topic: '上线', branches: [{ title: '发布', items: [{ text: '确认时间', atMs: 5_000 }] }] },
  }, { durationMs: 60_000, createdAt: Date.now() });
  assert.deepEqual(merged.minutes.decisions, [{ text: '旧格式结论', atMs: 0, quote: '' }]);
  assert.deepEqual(merged.minutes.todos, [{ text: '旧格式待办', atMs: 0, owner: '', due: '' }]);
  assert.match(merged.summaryMd, /- 旧格式结论/);
  assert.match(merged.summaryMd, /负责人：负责人待确认；期限：期限待确认/);
  const timed = applyLlmMeetingSummary(draft, {
    decisions: [{ text: '确定上线', atMs: 0 }],
    todos: [{ text: '跟进', atMs: 0 }, { text: '同秒内跟进', atMs: 810 }, { text: '没有对应原句', atMs: 1_810 }],
  });
  assert.equal(timed.minutes.decisions[0].atMs, 760);
  assert.deepEqual(timed.minutes.todos.map(item => item.atMs), [760, 760, 1_810]);

  let seen;
  const f = fixture(t, {
    transcriber: async () => ({ segments: [{ start: 0, end: 4, text: '决定下周上线，张明负责周五前准备发布。' }] }),
    summarizer: async args => {
      seen = args;
      return {
        brief: '确定下周上线',
        decisions: [{ text: '下周上线', atMs: 2_000, quote: '决定下周上线' }],
        actionItems: [{ text: '准备发布', atMs: 2_000, owner: '张明', due: '周五' }],
        outline: { topic: '发布评审', branches: [] },
      };
    },
  });
  await f.request('meeting.uploadChunk', { uploadId: 'up_live_minutes', index: 0, total: 1, dataBase64: Buffer.from('audio').toString('base64') });
  const result = await f.request('meeting.transcribe', { uploadId: 'up_live_minutes', durationMs: 5_000 });
  assert.deepEqual(result.minutes.todos, [{ text: '准备发布', atMs: 2_000, owner: '张明', due: '周五' }]);
  assert.deepEqual(result.outline, { topic: '发布评审', branches: [] });

  const resummary = await f.request('meeting.resummarize', {
    transcript: '[00:00] 决定下周上线，张明负责周五前准备发布。', durationMs: 5_000,
    marks: [{ kind: 'star', atMs: 1_000 }, { kind: 'note', atMs: 2_000, text: '这里最重要' }],
  });
  assert.equal(resummary.ok, true);
  assert.ok(resummary.minutes);
  assert.deepEqual(seen.marks[1], { kind: 'note', atMs: 2_000, text: '这里最重要' });
});

test('整段转写先校验用户标记，重试时将重点和笔记传给纪要模型', async t => {
  let calls = 0;
  let prompt;
  const f = fixture(t, {
    llmConfig,
    transcriber: async () => {
      calls++;
      return { segments: [{ start: 1, end: 5, text: '小张明天负责验收，完成后请把报告发给我。' }] };
    },
    summarizer: args => summarizeMeetingWithLlm({
      ...args,
      fetchImpl: async (_url, options) => {
        prompt = JSON.parse(options.body).messages[1].content;
        return { ok: true, json: async () => ({ choices: [{ message: { content: '{"brief":"明天验收"}' } }] }) };
      },
    }),
  });
  const uploadId = 'marked_recording';
  await f.request('meeting.uploadChunk', { uploadId, index: 0, total: 1, dataBase64: wavBase64() });
  const bad = await f.request('meeting.transcribe', { uploadId, marks: [{ kind: 'note', atMs: -1 }] });
  assert.equal(bad.error?.code, 'INVALID_REQUEST');
  assert.equal(calls, 0);
  const marks = [{ kind: 'star', atMs: 1_650 }, { kind: 'note', atMs: 2_800, text: '核对验收人' }];
  const result = await f.request('meeting.transcribe', { uploadId, marks });
  assert.equal(result.summarySource, 'llm');
  assert.equal(calls, 1);
  assert.ok(prompt.includes('[00:01] 标记重点\n[00:02] 用户笔记：核对验收人'));
});

test('大纲严格清洗：数量长度、时间边界、真实时间戳和空分支', () => {
  const outline = cleanMeetingOutline({
    topic: '发布计划',
    branches: [
      { title: '这是一个远远超过十二个字的分支标题', items: [
        ...Array.from({ length: 10 }, (_, i) => ({ text: `第${i}条${'内容'.repeat(30)}`, atMs: i === 0 ? 90_000 : i === 1 ? 3_000 : 6_000 })),
      ] },
      { title: '空分支', items: [{ text: ' ', atMs: 1_000 }] },
      ...Array.from({ length: 7 }, (_, i) => ({ title: `分支${i}`, items: [{ text: '真实要点', atMs: 6_000 }] })),
    ],
  }, {
    elapsedMs: 10_000,
    transcript: '[00:02] 开场\n[00:06] 讨论发布计划\n[00:10] 结束',
    requireTranscriptTimes: true,
  });
  assert.equal(outline.branches.length, 6);
  assert.equal(outline.branches[0].items.length, 8);
  assert.equal(outline.branches[0].title.length, 12);
  assert.ok(outline.branches.every(branch => branch.title !== '空分支'));
  assert.deepEqual(outline.branches[0].items.map(item => item.atMs), [2_000, ...Array(7).fill(6_000)]);
  assert.ok(outline.branches[0].items[0].text.startsWith('第1条'));
  assert.ok(outline.branches[0].items.every(item => !item.text.startsWith('第0条')));
  assert.equal(outline.branches[0].items[0].text.length, 40);
});

test('live.outline 注入假 fetch：稳定分支提示、清洗返回；无模型返回 SUMMARY_UNAVAILABLE', async t => {
  let seenBody;
  const raw = await outlineMeetingWithLlm({
    transcript: '[00:02] 确定发布计划\n[00:06] 张明负责验收',
    elapsedMs: 10_000, title: '发布会',
    marks: [{ kind: 'note', atMs: 6_000, text: '关注验收' }],
    previous: { topic: '旧主题', branches: [{ title: '发布', items: [{ text: '旧要点', atMs: 2_000 }] }] },
    llmConfig,
    fetchImpl: async (_url, options) => {
      seenBody = JSON.parse(options.body);
      return { ok: true, json: async () => ({ choices: [{ message: { content: '{"topic":"发布","branches":[{"title":"发布","items":[{"text":"确定计划","atMs":2000}]}]}' } }] }) };
    },
  });
  assert.equal(raw.topic, '发布');
  assert.match(seenBody.messages[0].content, /分支名尽量原样沿用/);
  assert.match(seenBody.messages[1].content, /上一版大纲/);
  assert.match(seenBody.messages[1].content, /关注验收/);

  const f = fixture(t, { llmConfig, outliner: async () => raw });
  const result = await f.request('meeting.live.outline', { meetingId: 'live_outline', elapsedMs: 10_000, transcript: '[00:02] 确定发布计划' });
  assert.deepEqual(result, { ok: true, outline: raw });

  const noModel = fixture(t);
  const unavailable = await noModel.request('meeting.live.outline', { meetingId: 'live_outline', elapsedMs: 10_000, transcript: '[00:02] 确定发布计划' });
  assert.deepEqual(unavailable.error, { code: 'SUMMARY_UNAVAILABLE', message: '电脑上还没设置整理用的模型' });
});

test('实时大纲：仅未配置返回 SUMMARY_UNAVAILABLE，调用失败或空大纲返回 OUTLINE_FAILED', async t => {
  const params = { meetingId: 'outline_failure', elapsedMs: 8_000, transcript: '[00:02] 确定期限' };
  const missing = await fixture(t).request('meeting.live.outline', params);
  assert.equal(missing.error.code, 'SUMMARY_UNAVAILABLE');
  let output;
  const f = fixture(t, { llmConfig, outliner: async () => {
    if (output instanceof Error) throw output;
    return output;
  } });
  for (output of [new Error('HTTP_500'), null, {}, { topic: '仅标题', branches: [] },
    { topic: '无有效要点', branches: [{ title: '进度', items: [{ text: '超差', atMs: 8_000 }] }] }]) {
    const result = await f.request('meeting.live.outline', params);
    assert.equal(result.error?.code, 'OUTLINE_FAILED');
  }
  const invalid = await f.request('meeting.live.outline', { ...params, elapsedMs: -1 });
  assert.equal(invalid.error.code, 'INVALID_REQUEST');
});

test('实时大纲：最近时间吸附含正负 1500 毫秒，拒绝超差和缺失时间', async t => {
  const times = [500, 499, 3_200, 5_750, 5_751, 3_605_000, 3_610_500, null, undefined, '无效'];
  const f = fixture(t, {
    llmConfig,
    outliner: async () => ({
      topic: '计划',
      branches: [{ title: '进度', items: times.map((atMs, i) => ({ text: `要点${i}`, atMs })) }],
    }),
  });
  const result = await f.request('meeting.live.outline', {
    meetingId: 'snap_times', elapsedMs: 3_610_000,
    transcript: '[00:02] 开场\n[00:04.250] 讨论\n[1:00:05] 确认\n[1:00:11] 未来',
  });
  assert.deepEqual(result.outline.branches[0].items, [
    { text: '要点0', atMs: 2_000 }, { text: '要点2', atMs: 4_250 },
    { text: '要点3', atMs: 4_250 }, { text: '要点5', atMs: 3_605_000 },
  ]);
});

test('长会议实时大纲：最近六万字和上一版有效时间均可引用', async t => {
  const previous = { topic: '进度', branches: [{ title: '上线', items: [
    { text: '开始评审', atMs: 2_400 }, { text: '未来时间', atMs: 4_000_000 },
  ] }] };
  let seen;
  const f = fixture(t, {
    llmConfig,
    outliner: async args => {
      seen = args;
      return { topic: '进度', branches: [{ title: '上线', items: [
        { text: '原有结论', atMs: 2_400 }, { text: '未核实', atMs: 20_000 },
        { text: '最新决定', atMs: 3_600_800 }, { text: '未来时间', atMs: 4_000_000 },
      ] }] };
    },
  });
  const tail = '[01:00:01] 最新决定';
  const long = '[00:02] 开始评审\n[00:20] 未核实\n' + '[15:00] 继续讨论\n'.repeat(5_000) + tail;
  assert.ok(long.length > 60_000);
  for (const transcript of [long, tail]) {
    const result = await f.request('meeting.live.outline', {
      meetingId: 'long_outline', elapsedMs: 3_700_000, transcript, previous,
    });
    assert.equal(result.ok, true);
    assert.ok(seen.transcript.length <= 60_000);
    assert.ok(seen.transcript.endsWith(tail));
    assert.ok(!seen.transcript.includes('[00:02]'));
    assert.deepEqual(seen.previous, previous);
    assert.deepEqual(result.outline.branches[0].items, [
      { text: '原有结论', atMs: 2_400 }, { text: '最新决定', atMs: 3_601_000 },
    ]);
  }
});

test('转写和重新整理：结论、待办和大纲按显示秒还原原句毫秒起点', async t => {
  const segments = [
    { start: 1.98, end: 2.5, text: '这是上一句。' },
    { start: 2.87, end: 3.5, text: '周五发布。' },
    { start: 3.95, end: 4.1, text: '下面讨论测试。' },
    { start: 4.75, end: 4.89, text: '小张准备验收单。' },
    { start: 4.9, end: 5, text: '预算已确认。' },
  ];
  const f = fixture(t, {
    transcriber: async () => ({ segments }),
    summarizer: async () => ({
      brief: '周五发布',
      decisions: [
        { text: '确认发布日期', quote: '周五发布', atMs: 2_000 },
        { text: '预算通过', quote: '预算已确认', atMs: 4_123 },
      ],
      actionItems: [{ text: '准备验收单', owner: '小张', due: '', atMs: 4_999 }],
      outline: { topic: '上线', branches: [{ title: '要点', items: [{ text: '发布', atMs: 2_625 }] }] },
    }),
  });
  const uploadId = 'accurate_segments';
  await f.request('meeting.uploadChunk', { uploadId, index: 0, total: 1, dataBase64: wavBase64() });
  const result = await f.request('meeting.transcribe', { uploadId, durationMs: 5_000 });
  assert.match(result.transcript, /\[00:02\] 周五发布/);
  const refreshed = await f.request('meeting.resummarize', { segments: result.segments, durationMs: 5_000 });
  for (const draft of [result, refreshed]) {
    assert.deepEqual(draft.minutes.decisions.map(d => d.atMs), [2_870, 4_900]);
    assert.equal(draft.minutes.todos[0].atMs, 4_750);
    assert.equal(draft.outline.branches[0].items[0].atMs, 2_870);
  }
});

test('中文标点重复调用稳定，纪要按语言简化并限制时间上界', () => {
  for (let i = 0; i < 3; i++) {
    assert.equal(normalizeLiveChinesePunctuation('中,文?好!A,B?'), '中，文？好！A,B?');
  }
  const draft = buildMeetingDraft({ segments: [], durationMs: 5_000, createdAt: 1 });
  const raw = {
    brief: '會議', decisions: [{ text: '確認發佈', atMs: 9_000, quote: '確認' }],
    outline: { topic: '會議', branches: [{ title: '會議', items: [{ text: '確認', atMs: 9_000 }] }] },
  };
  for (const [language, text] of [['zh', '会议'], ['auto', '会议'], ['en', '會議']]) {
    const result = applyLlmMeetingSummary(draft, raw, { language, durationMs: 5_000, createdAt: 1 });
    assert.equal(result.minutes.brief, text);
    assert.equal(result.outline.topic, text);
    assert.equal(result.minutes.decisions[0].atMs, 5_000);
    assert.equal(result.outline.branches[0].items[0].atMs, 5_000);
  }
});

test('save/get 三字段原样往返、缺省沿用旧值，非法结构 INVALID_REQUEST', async t => {
  const f = fixture(t);
  const minutes = {
    brief: '简要', decisions: [{ text: '按期发布', atMs: 2_000, quote: '按期发布' }],
    todos: [{ text: '准备验收', atMs: 6_000, owner: '', due: '' }],
  };
  const outline = { topic: '发布', branches: [{ title: '验收', items: [{ text: '张明验收', atMs: 6_000 }] }] };
  const marks = [{ kind: 'star', atMs: 2_000 }, { kind: 'note', atMs: 6_000, text: '记住这里' }];
  const saved = await f.request('meeting.save', { id: 'live_saved', title: '发布', summaryMd: '# 发布', minutes, outline, marks });
  assert.equal(saved.ok, true);
  assert.deepEqual(saved.meeting.minutes, minutes);
  assert.deepEqual(saved.meeting.outline, outline);
  assert.deepEqual(saved.meeting.marks, marks);
  const fetched = await f.request('meeting.get', { id: 'live_saved' });
  assert.deepEqual(fetched.meeting.minutes, minutes);
  assert.deepEqual(fetched.meeting.outline, outline);
  assert.deepEqual(fetched.meeting.marks, marks);

  const updated = await f.request('meeting.save', { id: 'live_saved', title: '发布终稿', summaryMd: '# 发布终稿' });
  assert.deepEqual(updated.meeting.minutes, minutes);
  assert.deepEqual(updated.meeting.outline, outline);
  assert.deepEqual(updated.meeting.marks, marks);

  for (const extra of [
    { minutes: { brief: '', decisions: 'wrong', todos: [] } },
    { outline: { topic: 'x', branches: [{ title: 'x', items: [] }] } },
    { marks: [{ kind: 'photo', atMs: 0 }] },
  ]) {
    const bad = await f.request('meeting.save', { id: 'live_saved', title: '发布', summaryMd: '正文', ...extra });
    assert.equal(bad.error?.code, 'INVALID_REQUEST');
  }
});

test('会议列表只下发计数，待办缺少完成标记算未完成，缺失和损坏的旧字段归零', async t => {
  const f = fixture(t);
  const transcript = '[00:02] 发布 A2！\n[1:02:03] 𠮷。' + '逐字稿'.repeat(1000);
  const todo = { atMs: 0, owner: '', due: '' };
  const record = {
    id: 'list_counts', title: '发布会', summaryMd: '# 发布会\n会议摘要', transcript,
    minutes: {
      brief: '摘要', decisions: [{ text: '通过', quote: '', atMs: 0 }],
      todos: [{ ...todo, text: '已办', done: true }, { ...todo, text: '未办', done: false }, { ...todo, text: '旧待办' }],
    },
    marks: [{ kind: 'star', atMs: 0 }, { kind: 'note', atMs: 1, text: '用户笔记' }],
  };
  assert.equal((await f.request('meeting.save', record)).ok, true);
  const { meetings: [item] } = await f.request('meeting.list', { limit: 1 });
  assert.equal(item.transcriptChars, [...transcript].length);
  assert.equal(item.meaningfulChars, 3005);
  assert.equal(item.lowInfo, false);
  assert.equal(item.decisionCount, 1);
  assert.equal(item.todoCount, 3);
  assert.equal(item.openTodoCount, 2);
  assert.equal(item.markCount, 2);
  for (const key of ['transcript', 'minutes', 'marks', 'minutes_json', 'marks_json']) assert.ok(!(key in item));
  assert.doesNotMatch(JSON.stringify(item), /逐字稿|用户笔记|旧待办/);

  const db = new DatabaseSync(join(f.root, 'vivic-home', 'owner.sqlite'));
  try {
    const insert = db.prepare("INSERT INTO meetings(id,title,summary_md,transcript,duration_ms,created_at,updated_at,minutes_json,marks_json) VALUES (?,'旧记录','正文','',0,1,1,?,?)");
    insert.run('legacy', null, '[]');
    insert.run('broken', '{', 'bad');
    insert.run('wrong_types', '{"todos":"错","decisions":{"length":-1}}', '{}');
    db.prepare("INSERT INTO meetings(id,title,summary_md,transcript,duration_ms,created_at,updated_at,minutes_json,marks_json) VALUES ('short_noise','短录音','正文','[00:00] 嗯。',3000,1,1,null,'[]')").run();
  } finally { db.close(); }
  const { meetings } = await f.request('meeting.list');
  assert.equal(meetings.length, 5);
  for (const row of meetings.filter(m => ['legacy', 'broken', 'wrong_types'].includes(m.id))) {
    assert.equal(row.lowInfo, false, row.id + ' without transcript stays formal');
    for (const key of ['decisionCount', 'todoCount', 'openTodoCount', 'markCount', 'meaningfulChars']) {
      assert.equal(row[key], 0, row.id + ' ' + key);
    }
  }
  const shortNoise = meetings.find(m => m.id === 'short_noise');
  assert.equal(shortNoise.meaningfulChars, 1);
  assert.equal(shortNoise.lowInfo, true);
});

test('待办勾选和取消：数据库、记忆文件和两个助手工具一致，保留手改正文', async t => {
  const f = fixture(t);
  const id = 'live_checked';
  const get = f.tools.get('vivic_get_meeting')({ senderIsOwner: true });
  const search = f.tools.get('vivic_search_meetings')({ senderIsOwner: true });
  const db = new DatabaseSync(join(f.root, 'vivic-home', 'owner.sqlite'), { readOnly: true });
  try {
    const minutes = {
      brief: '核对进度', decisions: [],
      todos: [
        { text: '发验收单', atMs: 6_000, owner: '小张', due: '周五', done: true },
        { text: '核对预算', atMs: 8_000, owner: '', due: '', done: false },
      ],
    };
    const body = (checked, budget) => [
      '# 项目会', '', '手改的**结论**，保留两处  空格。', '- [ ] 私人提醒',
      '## 待办与跟进', `* [${budget}] 核对预算`, '- [ ] 另加的一项', '- [ ] 发验收单',
      `- [${checked}] 发验收单（负责人：小张；期限：周五）`,
      '## 附录', '- [ ] 发验收单',
    ].join('\r\n');
    const initial = body(' ', 'X');
    for (const checked of [true, false, true]) {
      minutes.todos[0].done = checked;
      minutes.todos[1].done = !checked;
      const expected = body(checked ? 'x' : ' ', checked ? ' ' : 'x');
      const saved = await f.request('meeting.save', { id, title: '项目会', summaryMd: checked ? initial : body('x', ' '), minutes });
      assert.equal(saved.ok, true);
      assert.equal(saved.meeting.summaryMd, expected);
      const row = db.prepare('SELECT minutes_json, summary_md FROM meetings WHERE id=?').get(id);
      assert.deepEqual(JSON.parse(row.minutes_json), minutes);
      assert.equal(row.summary_md, expected);
      const file = readFileSync(join(f.root, 'workspace', 'meetings', saved.memoryFile), 'utf8');
      assert.ok(file.endsWith(expected + '\n'));
      const fetched = (await get.execute('get', { id })).details.meeting;
      assert.equal(fetched.summaryMd, expected);
      const found = (await search.execute('search', { query: '发验收单' })).details.meetings;
      assert.equal(found.length, 1);
      assert.ok(found[0].matchedSnippet.includes(`- [${checked ? 'x' : ' '}] 发验收单（负责人：小张`));
    }
    const renamed = await f.request('meeting.save', { id, title: '改名', summaryMd: body('x', ' ') });
    assert.equal(renamed.meeting.summaryMd, body('x', ' '));
    assert.deepEqual(renamed.meeting.minutes, minutes);

    // 手动在正文编辑器里修改复选框，即使带着旧 minutes 一起入库，也应以用户正文修改为准并同步到数据库、文件和检索。
    const editedBody = body(' ', 'x');
    const edited = await f.request('meeting.save', { id, title: '改名', summaryMd: editedBody, minutes });
    assert.equal(edited.ok, true);
    assert.equal(edited.meeting.summaryMd, editedBody);
    assert.equal(edited.meeting.minutes.todos[0].done, false);
    assert.equal(edited.meeting.minutes.todos[1].done, true);
    const editedRow = db.prepare('SELECT minutes_json, summary_md FROM meetings WHERE id=?').get(id);
    assert.equal(editedRow.summary_md, editedBody);
    assert.equal(JSON.parse(editedRow.minutes_json).todos[0].done, false);
    assert.equal(JSON.parse(editedRow.minutes_json).todos[1].done, true);
    const editedFile = readFileSync(join(f.root, 'workspace', 'meetings', edited.memoryFile), 'utf8');
    assert.ok(editedFile.endsWith(editedBody + '\n'));
    const editedFetched = (await get.execute('get', { id })).details.meeting;
    assert.equal(editedFetched.summaryMd, editedBody);
    const editedFound = (await search.execute('search', { query: '发验收单' })).details.meetings;
    assert.ok(editedFound[0].matchedSnippet.includes('- [ ] 发验收单（负责人：小张'));

    // 省略 minutes 时直接通过正文改回已完成，也同步更新 minutes.todos。
    const editedNoMinutes = await f.request('meeting.save', { id, title: '改名', summaryMd: body('x', ' ') });
    assert.equal(editedNoMinutes.meeting.summaryMd, body('x', ' '));
    assert.equal(editedNoMinutes.meeting.minutes.todos[0].done, true);
    assert.equal(editedNoMinutes.meeting.minutes.todos[1].done, false);
  } finally {
    db.close();
  }
});

test('待办匹配：同名不同负责人、替换为新待办不继承完成状态、代码块和无标题清单', async t => {
  const f = fixture(t);
  const todos = [
    { text: '验收', owner: '甲', due: '明天', atMs: 10, done: true },
    { text: '验收', owner: '乙', due: '明天', atMs: 20, done: false },
    { text: '发总结', owner: '', due: '', atMs: 30, done: true },
  ];
  const summaryMd = [
    '## 待办与跟进', '~~~', '- [ ] 验收', '~~~',
    '- [x] 验收（负责人：乙；期限：明天）', '- [ ] 验收（负责人：甲；期限：明天）', '- [ ] 订机票',
  ].join('\n');
  const record = { id: 'edited_tasks', title: '验收', minutes: { brief: '', decisions: [], todos } };
  const saved = await f.request('meeting.save', { ...record, summaryMd });
  assert.equal(saved.meeting.summaryMd, summaryMd
    .replace('[x] 验收（负责人：乙', '[ ] 验收（负责人：乙')
    .replace('[ ] 验收（负责人：甲', '[x] 验收（负责人：甲'));
  // “发总结”已被替换为未完成的“订机票”，严禁按行号把“订机票”误标为已完成。
  assert.ok(saved.meeting.summaryMd.includes('- [ ] 订机票'));

  // 复现：将“发报告”勾为已完成并入库，再把该行改为未完成的“订机票”再次入库，必须保持未完成。
  const replaceId = 'replace_todo_case';
  const replaceMinutes = {
    brief: '差旅与汇报',
    decisions: [],
    todos: [{ text: '发报告', owner: '', due: '', atMs: 1000, done: true }],
  };
  const firstSave = await f.request('meeting.save', {
    id: replaceId,
    title: '周会',
    summaryMd: '## 待办与跟进\n- [x] 发报告',
    minutes: replaceMinutes,
  });
  assert.equal(firstSave.meeting.summaryMd, '## 待办与跟进\n- [x] 发报告');
  const secondSave = await f.request('meeting.save', {
    id: replaceId,
    title: '周会',
    summaryMd: '## 待办与跟进\n- [ ] 订机票',
    minutes: replaceMinutes,
  });
  assert.equal(secondSave.meeting.summaryMd, '## 待办与跟进\n- [ ] 订机票');

  const simple = await f.request('meeting.save', { ...record, id: 'simple_tasks', summaryMd: '# 总结\n- [ ] 手写项\n- [ ] 发总结' });
  assert.equal(simple.meeting.summaryMd, '# 总结\n- [ ] 手写项\n- [x] 发总结');
});

test('纪要和大纲只保留白名单字段，done 只接受可选布尔值', async t => {
  const f = fixture(t);
  const decision = { text: '明天上线', atMs: 500, quote: '明天上线' };
  const todo = { text: '提测', atMs: 800, owner: '甲', due: '', done: false };
  const item = { text: '提测', atMs: 800 };
  const params = {
    id: 'clean_fields', title: '字段', summaryMd: '# 字段',
    minutes: { brief: '概要', extra: true, decisions: [{ ...decision, done: true }], todos: [{ ...todo, extra: 1 }] },
    outline: { topic: '主题', extra: 2, branches: [{ title: '分支', extra: 3, items: [{ ...item, extra: 4 }] }] },
  };
  const saved = await f.request('meeting.save', params);
  assert.deepEqual(saved.meeting.minutes, { brief: '概要', decisions: [decision], todos: [todo] });
  assert.deepEqual(saved.meeting.outline, { topic: '主题', branches: [{ title: '分支', items: [item] }] });
  for (const done of ['false', 1, null, {}]) {
    const res = await f.request('meeting.save', { ...params, minutes: { ...params.minutes, todos: [{ ...todo, done }] } });
    assert.equal(res.error?.code, 'INVALID_REQUEST');
  }
});

test('整理缺失字段的纪要时安全转简体，不产生 undefined 或 null 文本', () => {
  const draft = buildMeetingDraft({ segments: [], durationMs: 1000, createdAt: 1 });
  const result = applyLlmMeetingSummary(draft, {
    decisions: [null, { text: '會議結論' }],
    actionItems: [{ text: '確認', owner: null }],
    outline: { branches: [null, { items: [{}] }, { title: '結論', items: [null, { text: '確認', atMs: 0 }] }] },
    chapters: [{ title: '會議', startMs: 0 }],
  }, { language: 'zh' });
  assert.deepEqual(result.minutes.decisions, [{ text: '会议结论', quote: '', atMs: 0 }]);
  assert.deepEqual(result.minutes.todos, [{ text: '确认', owner: '', due: '', atMs: 0 }]);
  assert.deepEqual(result.outline, { topic: '', branches: [{ title: '结论', items: [{ text: '确认', atMs: 0 }] }] });
  assert.equal(result.chapters[0].summary, '');
  assert.doesNotMatch(result.summaryMd, /undefined|null/);
});

test('超长中文、生僻字与代理对按 UTF-16 限长，整理后可直接 save', async t => {
  const long = max => '𠮷' + '中'.repeat(max - 3) + '😀' + '会议'.repeat(300);
  const f = fixture(t, { summarizer: async () => ({
    brief: '确认计划',
    decisions: [{ text: long(240), atMs: 0, quote: long(60) }],
    actionItems: [{ text: long(240), atMs: 0, owner: long(80), due: long(120) }],
    outline: { topic: long(120), branches: [{ title: long(12), items: [{ text: long(40), atMs: 0 }] }] },
  }) });
  const result = await f.request('meeting.resummarize', { transcript: '[00:00] 确认下周的工作安排以及每项任务的负责人。', durationMs: 5000 });
  assert.equal(result.summarySource, 'llm');
  const { title, summaryMd, minutes, outline } = result;
  const branch = outline.branches[0];
  for (const [value, max] of [[branch.title, 12], [branch.items[0].text, 40], [minutes.todos[0].text, 240],
    [minutes.decisions[0].quote, 60], [minutes.decisions[0].text, 240], [minutes.todos[0].owner, 80],
    [minutes.todos[0].due, 120], [outline.topic, 120]]) {
    assert.equal(value.length, max - 1);
    assert.ok(value.isWellFormed());
    assert.ok(value.startsWith('𠮷'));
  }
  const saved = await f.request('meeting.save', { id: 'utf16_save', title, summaryMd, minutes, outline });
  assert.equal(saved.ok, true, saved.error?.message);
  assert.deepEqual(saved.meeting.minutes, minutes);
  assert.deepEqual(saved.meeting.outline, outline);
});

test('纪要提示词：JSON 示例可解析、规则连续且保留用户标记', async () => {
  let seenBody;
  const result = await summarizeMeetingWithLlm({
    transcript: '[00:02] 确定下周上线，请大家提前准备验收材料。', durationMs: 10_000, llmConfig,
    marks: [{ kind: 'note', atMs: 2_000, text: '重点跟进' }],
    fetchImpl: async (_url, options) => {
      seenBody = JSON.parse(options.body);
      return { ok: true, json: async () => ({ choices: [{ message: { content: '{"brief":"确定上线","decisions":[],"actionItems":[]}' } }] }) };
    },
  });
  assert.equal(result.brief, '确定上线');
  const system = seenBody.messages[0].content;
  const example = JSON.parse(system.slice(system.indexOf('{'), system.lastIndexOf('}') + 1));
  assert.deepEqual(Object.keys(example), ['title', 'brief', 'decisions', 'keyPoints', 'actionItems', 'chapters', 'outline']);
  assert.deepEqual([...system.matchAll(/^(\d+)\. /gm)].map(match => Number(match[1])), [1, 2, 3, 4, 5, 6]);
  assert.match(seenBody.messages[0].content, /"quote"/);
  assert.match(seenBody.messages[0].content, /"owner"/);
  assert.match(seenBody.messages[0].content, /"outline"/);
  assert.match(seenBody.messages[1].content, /用户认为重要的标记和笔记/);
  assert.match(seenBody.messages[1].content, /重点跟进/);
});

test('最终纪要保留六万字以内的原文，超长时按时间顺序采样并保留会议结尾', async () => {
  async function submittedTranscript(transcript) {
    let prompt;
    await summarizeMeetingWithLlm({
      transcript, durationMs: 7_200_000, llmConfig,
      fetchImpl: async (_url, options) => {
        prompt = JSON.parse(options.body).messages[1].content;
        return { ok: true, json: async () => ({ choices: [{ message: { content: '{}' } }] }) };
      },
    });
    return prompt.slice(prompt.indexOf('：\n\n') + 3);
  }
  const exact = '[00:00] 开场'.padEnd(60_000, '甲');
  assert.equal(await submittedTranscript(exact), exact);
  const row = '[20:00] 讨论验收标准。\n';
  const middle = '[55:00] 修改方案';
  const tail = '[1:59:59] 最终决定周五上线，小张负责通知。';
  const long = ['[00:00] 开场', row.repeat(5_000), middle, row.repeat(5_000), tail].join('\n');
  const sampled = await submittedTranscript(long);
  assert.ok(sampled.length <= 60_000);
  assert.ok(sampled.startsWith('[00:00] 开场\n'));
  assert.ok(sampled.includes(middle));
  assert.ok(sampled.endsWith(tail));
  assert.ok(sampled.split('\n').every(line => !line || line.startsWith('[') || line.includes('省略')));
  const unbroken = await submittedTranscript('开场' + '𠮷'.repeat(45_000) + middle + '𠮷'.repeat(45_000) + tail);
  assert.ok(unbroken.length <= 60_000 && unbroken.isWellFormed());
  assert.ok(unbroken.startsWith('开场') && unbroken.includes(middle) && unbroken.endsWith(tail));
});

test('Python 常驻协议：auto 和 zh 隔离日志，异常后继续出帧，NaN 和 Infinity 转零', t => {
  const root = mkdtempSync(join(directory, '.test-live-protocol-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'mlx_whisper.py'), `
print("import noise")
def transcribe(path, **kwargs):
    assert kwargs["verbose"] is None
    print("language:", kwargs["language"])
    if path == "bad.wav":
        raise ValueError("bad wav")
    if path == "nonfinite.wav":
        return {"segments": [{"text": "保留原文", "start": float("nan"), "end": float("inf"),
                              "no_speech_prob": float("-inf"), "avg_logprob": float("nan")}]}
    return {"segments": [{"text": "正常出字", "start": 0, "end": 1}]}
`);
  const script = fileURLToPath(new URL('../lib/live-whisper-worker.py', import.meta.url));
  const result = spawnSync('python3', ['-B', '-S', script, 'fake'], {
    encoding: 'utf8', env: { ...process.env, PYTHONPATH: root, PYTHONIOENCODING: 'utf-8' },
    input: [
      { id: 1, path: 'first.wav', language: 'auto' },
      { id: 2, path: 'bad.wav', language: 'auto' },
      { id: 3, path: 'last.wav', language: 'zh' },
      { id: 4, path: 'nonfinite.wav', language: 'zh' },
    ].map(task => JSON.stringify(task) + '\n').join(''),
  });
  assert.equal(result.status, 0, result.stderr);
  const frames = result.stdout.trimEnd().split('\n').map(line => JSON.parse(line));
  const segments = [{ text: '正常出字', start: 0, end: 1, no_speech_prob: 0, avg_logprob: 0, compression_ratio: 0 }];
  assert.deepEqual(frames, [
    { ready: true }, { id: 1, ok: true, segments },
    { id: 2, ok: false, error: 'ValueError: bad wav' }, { id: 3, ok: true, segments },
    { id: 4, ok: true, segments: [{ text: '保留原文', start: 0, end: 0, no_speech_prob: 0, avg_logprob: 0, compression_ratio: 0 }] },
  ]);
  assert.deepEqual(result.stderr.trimEnd().split('\n'), ['import noise', 'language: None', 'language: None', 'language: zh', 'language: zh']);
});

function controlledPool(t) {
  const root = mkdtempSync(join(directory, '.test-live-controlled-'));
  const bin = join(root, 'mlx_whisper');
  writeFileSync(bin, `#!${process.execPath}\n`, { mode: 0o700 });
  const children = [];
  const warnings = [];
  const pool = new LiveWhisperPool({
    whisperBin: bin, whisperModel: 'fake',
    logger: { warn: message => warnings.push(message) },
    spawnImpl(_bin, _args, { env }) {
      const child = Object.assign(new EventEmitter(), {
        env, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
        send(frame) { this.stdout.write(JSON.stringify(frame) + '\n'); },
      });
      children.push(child);
      return child;
    },
    fallbackTranscriber: async () => ({ segments: [{ text: '单次转写' }] }),
  });
  t.after(() => {
    pool.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { root, pool, children, warnings };
}

test('单段转写 40 秒超时并释放队列，整段录音仍为 300 秒', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { root, pool, children } = controlledPool(t);
  const service = new MeetingService({ store: {}, stateDir: root });
  t.after(() => service.close());
  assert.equal(service.transcribeTimeoutMs, 300_000);
  assert.equal(service.liveTranscribeTimeoutMs, 40_000);
  const first = pool.transcribe({ path: join(root, 'slow.wav') });
  children[0].send({ ready: true });
  t.mock.timers.tick(39_999);
  assert.equal(pool.child, children[0]);
  t.mock.timers.tick(1);
  await assert.rejects(first, { code: 'TRANSCRIBE_FAILED', message: /超时/ });
  const next = pool.transcribe({ path: join(root, 'next.wav') });
  children[1].send({ ready: true });
  children[1].send({ id: 2, ok: true, segments: [] });
  assert.deepEqual(await next, { segments: [] });
});

test('常驻进程：精简 PATH 下也能搜索本地 ffmpeg 和转写程序目录', async t => {
  const { root, pool, children } = controlledPool(t);
  const original = process.env.PATH;
  let task;
  try {
    process.env.PATH = '/usr/bin:/bin:/custom/bin';
    task = pool.transcribe({ path: join(root, 'first.wav') });
  } finally {
    process.env.PATH = original;
  }
  const [child] = children;
  const paths = child.env.PATH.split(':');
  assert.deepEqual(paths.slice(0, 4), [root, join(homedir(), '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin']);
  assert.ok(paths.includes('/custom/bin'));
  assert.equal(child.env.PYTHONIOENCODING, 'utf-8');
  assert.equal(child.env.PYTHONUNBUFFERED, '1');
  child.send({ ready: true });
  child.send({ id: 1, ok: true, segments: [] });
  await task;
});

test('常驻重启：旧进程迟到的错号帧和非 JSON 行不影响新任务', async t => {
  const { root, pool, children } = controlledPool(t);
  const failed = pool.transcribe({ path: join(root, 'first.wav') });
  const [old] = children;
  old.send({ ready: true });
  old.emit('close', 1);
  await assert.rejects(failed, { code: 'TRANSCRIBE_FAILED' });
  const current = pool.transcribe({ path: join(root, 'second.wav') });
  const next = children[1];
  next.send({ ready: true });
  old.send({ id: 1, ok: true, segments: [] });
  old.stdout.write('late output\n');
  old.emit('error', new Error('late failure'));
  next.send({ id: 2, ok: true, segments: [{ text: '重启成功' }] });
  assert.deepEqual(await current, { segments: [{ text: '重启成功' }] });
  assert.equal(pool.child, next);
});

test('常驻冷启动：20 秒超时、失败日志末 20 行、冷却 5 分钟后重连', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  const { root, pool, children, warnings } = controlledPool(t);
  const transcribe = () => pool.transcribe({ path: join(root, 'sample.wav') });
  const first = transcribe();
  const logs = Array.from({ length: 25 }, (_, i) => `line-${i}`);
  children[0].stderr.write(logs.join('\n') + '\n');
  t.mock.timers.tick(19_999);
  assert.equal(pool.child, children[0]);
  t.mock.timers.tick(1);
  assert.equal((await first).segments[0].text, '单次转写');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /启动超时/);
  assert.deepEqual(warnings[0].split('\n').slice(1), logs.slice(-20));
  t.mock.timers.tick(299_999);
  assert.equal((await transcribe()).segments[0].text, '单次转写');
  assert.equal(children.length, 1);
  t.mock.timers.tick(1);
  const last = transcribe();
  assert.equal(children.length, 2);
  t.mock.timers.tick(6_000);
  children[1].send({ ready: true });
  children[1].send({ id: 1, ok: true, segments: [{ text: '已重连' }] });
  assert.equal((await last).segments[0].text, '已重连');
  children[0].stderr.write('旧日志\n');
  children[1].stderr.write('新日志\n');
  children[1].emit('close', 1);
  assert.deepEqual(warnings.at(-1).split('\n').slice(1), ['新日志']);
});

test('LiveWhisperPool 假子进程：先进先出、崩溃拒绝队列并在下次重启', async t => {
  const root = mkdtempSync(join(directory, '.test-live-pool-'));
  const bin = join(root, 'mlx_whisper');
  writeFileSync(bin, `#!${process.execPath}\n`, { mode: 0o700 });
  const worker = fileURLToPath(new URL('./fixtures/fake-live-worker.py', import.meta.url));
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const exits = [];
  const pool = new LiveWhisperPool({
    whisperBin: bin, whisperModel: 'fake', timeoutMs: 5_000, idleMs: 30_000,
    spawnImpl: (_bin, _args, options) => {
      const child = spawn('python3', [worker], { ...options, env });
      exits.push(once(child, 'close'));
      return child;
    },
  });
  t.after(async () => {
    pool.close();
    await Promise.all(exits);
    rmSync(root, { recursive: true, force: true });
  });
  const [first, second] = await Promise.all([
    pool.transcribe({ path: join(root, 'first.wav'), language: 'zh', prompt: '初始上一句' }),
    pool.transcribe({ path: join(root, 'second.wav'), language: 'en', prompt: '' }),
  ]);
  assert.equal(first.segments[0].text, 'first');
  assert.equal(second.segments[0].text, 'second');
  assert.equal(exits.length, 1);
  const crashed = pool.transcribe({ path: join(root, 'crash.wav') });
  const queued = pool.transcribe({ path: join(root, 'also-rejected.wav') });
  await assert.rejects(crashed, err => err.code === 'TRANSCRIBE_FAILED');
  await assert.rejects(queued, err => err.code === 'TRANSCRIBE_FAILED');
  const restarted = await pool.transcribe({ path: join(root, 'restarted.wav') });
  assert.equal(restarted.segments[0].text, 'restarted');
  assert.equal(exits.length, 2);
});

test('LiveWhisperPool 常驻进程起不来时退回 runMlxWhisper 形式的单次识别', async t => {
  const root = mkdtempSync(join(directory, '.test-live-fallback-'));
  const bin = join(root, 'mlx_whisper');
  writeFileSync(bin, '#!/definitely/missing/python\n', { mode: 0o700 });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const worker = fileURLToPath(new URL('./fixtures/fake-live-worker.py', import.meta.url));
  let fallbackCalls = 0;
  const pool = new LiveWhisperPool({
    whisperBin: bin, whisperModel: 'fake', timeoutMs: 5_000,
    spawnImpl: () => spawn('/definitely/missing/python', [worker]),
    fallbackTranscriber: async ({ audioPath, language, prompt }) => {
      fallbackCalls += 1;
      return { segments: [{ start: 0, end: 1, text: `${audioPath}:${language}:${prompt}` }] };
    },
  });
  t.after(() => pool.close());
  const result = await pool.transcribe({ path: join(root, 'fallback.wav'), language: 'zh', prompt: '提示' });
  assert.match(result.segments[0].text, /fallback.wav:zh:提示/);
  assert.equal(fallbackCalls, 1);
  const again = await pool.transcribe({ path: join(root, 'fallback-2.wav'), language: 'zh', prompt: '' });
  assert.equal(again.ok, undefined);
  assert.equal(fallbackCalls, 2);
});

test('模型失败时 transcribe/resummarize 不返回 minutes 与 outline', async t => {
  let calls = 0;
  const f = fixture(t, {
    transcriber: async () => ({ segments: [{ start: 0, end: 3, text: '讨论模型失败时的兼容输出和重试流程。' }] }),
    summarizer: async () => { calls++; throw new Error('fake model failure'); },
  });
  await f.request('meeting.uploadChunk', { uploadId: 'up_no_minutes', index: 0, total: 1, dataBase64: Buffer.from('audio').toString('base64') });
  const transcribed = await f.request('meeting.transcribe', { uploadId: 'up_no_minutes', durationMs: 5_000 });
  assert.equal(transcribed.ok, true);
  assert.equal(transcribed.summarySource, 'fallback');
  assert.equal('minutes' in transcribed, false);
  assert.equal('outline' in transcribed, false);
  const resummarized = await f.request('meeting.resummarize', { transcript: transcribed.transcript, durationMs: 5_000 });
  assert.equal(calls, 2);
  assert.equal(resummarized.ok, true);
  assert.equal('minutes' in resummarized, false);
  assert.equal('outline' in resummarized, false);
});

test('实时结果缓存最多 200 条，进行中的请求不受容量淘汰影响', async t => {
  const root = mkdtempSync(join(directory, '.test-live-cache-'));
  let now = 1_000;
  const service = new MeetingService({
    store: {}, uploadsDir: join(root, 'uploads'), workspaceDir: join(root, 'workspace'), now: () => now,
    liveTranscriber: async () => ({ segments: [] }),
  });
  t.after(() => {
    service.close();
    rmSync(root, { recursive: true, force: true });
  });
  for (let seq = 0; seq < 200; seq += 1) {
    await service.liveSegment({ meetingId: 'cache_limit', seq, startMs: 0, durationMs: 500, dataBase64: wavBase64() });
    now += 1;
  }
  assert.equal(service.liveResults.size, 200);
  assert.equal(service.liveResults.has('cache_limit:0'), true);
  await service.liveSegment({ meetingId: 'cache_limit', seq: 200, startMs: 0, durationMs: 500, dataBase64: wavBase64() });
  assert.equal(service.liveResults.size, 200);
  assert.equal(service.liveResults.has('cache_limit:0'), false);
  assert.equal(service.liveResults.has('cache_limit:200'), true);
});
