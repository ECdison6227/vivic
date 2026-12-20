import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerHome } from '../index.js';
import {
  applySpeakerNamesToRecord,
  buildMeetingDraft,
  extractMeetingSpeakers,
  filterWhisperSegments,
  formatMeetingTranscriptLine,
  outlineMeetingWithLlm,
  summarizeMeetingWithLlm,
} from '../lib/meetings.js';
import { hostFunction } from '../test-support/host.mjs';

const createGatewayEvents = await hostFunction('gateway-events', 'createPluginServiceGatewayEvents');

const phone = 'a'.repeat(64);
const other = 'b'.repeat(64);
const tv = '1'.repeat(64);
const directory = fileURLToPath(new URL('.', import.meta.url));

function meetingFixture(t, meetingOptions = {}) {
  const root = mkdtempSync(join(directory, '.test-meetings-'));
  const workspaceDir = join(root, 'workspace');
  const methods = new Map();
  const tools = new Map();
  let service;
  const logs = [];
  const logger = Object.fromEntries(['debug', 'info', 'warn', 'error', 'trace'].map(l => [l, (...a) => logs.push(a)]));
  const controller = new AbortController();

  const api = {
    pluginConfig: {
      pairedDeviceId: phone,
      tvDeviceIds: [tv],
      push: { fcm: { serviceAccountPath: join(root, 'missing-fcm.json') } },
    },
    config: {
      gateway: { bind: 'lan', port: 18789, tls: { enabled: true } },
      agents: { defaults: { workspace: workspaceDir } },
    },
    runtime: { state: { resolveStateDir: () => root } },
    logger,
    on() {},
    registerGatewayMethod(name, handler, { scope }) { methods.set(name, { handler, scope }); },
    registerTool(factory, options = {}) { tools.set(options.name ?? factory.name, factory); },
    registerNodeInvokePolicy() {},
    registerService(record) { service = record; },
  };

  registerHome(
    api,
    async () => ({ ok: true }),
    () => new Set(['wss://192.168.1.10:18789']),
    async () => ({ ok: true, payload: true }),
    meetingOptions,
  );

  const gatewayEvents = createGatewayEvents({
    pluginId: service.id,
    lease: { assertActive() {} },
    broadcast() {},
  });
  service.start({ config: api.config, logger, gatewayEvents });
  t.after(async () => {
    await service.stop();
    rmSync(root, { recursive: true, force: true });
  });

  async function request(device, name, params = {}, extra = {}) {
    const method = methods.get('vivic.' + name);
    assert.ok(method, `missing method vivic.${name}`);
    const scopes = extra.connect?.scopes ?? ['operator.read', 'operator.write'];
    if (!scopes.includes(method.scope)) return { error: { code: 'FORBIDDEN' } };
    const client = {
      connId: 'conn-phone',
      clientIp: '192.168.1.8',
      connectionSignal: controller.signal,
      connect: { role: 'operator', scopes, device: { id: device } },
      internal: { authenticatedOperator: true },
      ...extra,
    };
    let response;
    await method.handler({
      client,
      context: { nodeRegistry: new Map() },
      params,
      respond(ok, value, error) { response = ok ? value : { error }; },
    });
    return response;
  }

  return { root, workspaceDir, methods, tools, request };
}

test('Whisper 静音幻觉过滤与结构化草稿生成', () => {
  const cleaned = filterWhisperSegments([
    { start: 0, end: 2, text: '优优独播剧场 — YoYo Television Series Exclusive', no_speech_prob: 0.1 },
    { start: 2, end: 5, text: '嗯嗯', no_speech_prob: 0.85, avg_logprob: -0.9 },
    { start: 5, end: 11, text: '今天我们先确认下周三上线 Vivic 会议模式。', no_speech_prob: 0.05, avg_logprob: -0.2 },
    { start: 11, end: 16, text: '张明负责明天下午前完成压测报告。', no_speech_prob: 0.04, avg_logprob: -0.2 },
    { start: 16, end: 18, text: '好的没问题', no_speech_prob: 0.1, avg_logprob: -0.3 },
    { start: 18, end: 20, text: '好的没问题', no_speech_prob: 0.1, avg_logprob: -0.3 },
    { start: 20, end: 22, text: '好的没问题', no_speech_prob: 0.1, avg_logprob: -0.3 },
    { start: 22, end: 24, text: 'Thank you for watching!', no_speech_prob: 0.2, avg_logprob: -0.5 },
    { start: 24, end: 28, text: '不不不不不不不不不不不不不不不不不不不不', no_speech_prob: 0.05, avg_logprob: -0.2 },
    { start: 28, end: 32, text: '就是就是就是就是就是就是', no_speech_prob: 0.05, avg_logprob: -0.2 },
    { start: 32, end: 36, text: '预算定为1,000,000元，周五前签合同。', no_speech_prob: 0.04, avg_logprob: -0.2 },
    { start: 36, end: 40, text: '编号是二零二六零零零零零零零零一。', no_speech_prob: 0.04, avg_logprob: -0.2 },
    { start: 40, end: 43, text: '明天交付。', no_speech_prob: 0.45, avg_logprob: -0.2, compression_ratio: 2.61 },
  ]);
  assert.equal(cleaned.length, 7);
  assert.equal(cleaned[0].text, '今天我们先确认下周三上线 Vivic 会议模式。');
  assert.equal(cleaned[4].text, '预算定为1,000,000元，周五前签合同。');
  assert.equal(cleaned[5].text, '编号是二零二六零零零零零零零零一。');
  assert.equal(cleaned[6].text, '明天交付。');

  const draft = buildMeetingDraft({
    title: '产品评审例会',
    durationMs: 92_000,
    createdAt: Date.UTC(2026, 11, 11, 2, 30, 0),
    segments: cleaned,
  });
  assert.equal(draft.speechDetected, true);
  assert.equal(draft.title, '产品评审例会');
  assert.match(draft.summaryMd, /# 产品评审例会/);
  assert.match(draft.summaryMd, /2026-12-11 10:30（北京时间）/);
  assert.match(draft.summaryMd, /## 讨论要点/);
  assert.match(draft.summaryMd, /## 待办与跟进/);
  assert.match(draft.summaryMd, /- \[ \] 张明负责明天下午前完成压测报告。（00:11）/);
  assert.match(draft.transcript, /\[00:05\] 今天我们先确认下周三上线 Vivic 会议模式。/);
});

test('Whisper 过滤中文提示词回声，且不因窗口共享高压缩比误删正常口述', () => {
  const prompt = '以下是普通话中文会议或日常口述记录，请准确转写并加上简体中文标点。';
  const segments = filterWhisperSegments([
    { text: '明天交付。', no_speech_prob: 0.62, avg_logprob: -0.2, compression_ratio: 3.07 },
    { text: prompt },
    { text: prompt.replace('，', ', ').slice(0, -1) },
    { text: '确认下周一验收。' },
  ]);
  assert.deepEqual(segments.map(seg => seg.text), ['明天交付。', '确认下周一验收。']);
});

test('所有会议接口和工具都严格校验主人身份，并拒绝路径穿越与非法分片', async t => {
  const f = meetingFixture(t, {
    transcriber: async () => ({ text: '', segments: [] }),
  });

  for (const device of [other, tv]) {
    for (const [name, params] of [
      ['meeting.uploadChunk', { uploadId: 'up_1234', index: 0, total: 1, dataBase64: Buffer.from('abc').toString('base64') }],
      ['meeting.transcribe', { uploadId: 'up_1234' }],
      ['meeting.resummarize', { transcript: '今天开会' }],
      ['meeting.save', { id: 'mtg_1234', title: 't', summaryMd: 's' }],
      ['meeting.list', {}],
      ['meeting.get', { id: 'mtg_1234' }],
      ['meeting.delete', { id: 'mtg_1234' }],
    ]) {
      const res = await f.request(device, name, params);
      assert.equal(res.error?.code, 'FORBIDDEN', `${device} should be forbidden on ${name}`);
    }
  }

  for (const toolName of ['vivic_search_meetings', 'vivic_get_meeting']) {
    const factory = f.tools.get(toolName);
    assert.equal(factory({ senderIsOwner: false }), null);
    assert.equal(factory({}), null);
    assert.ok(factory({ senderIsOwner: true }));
  }

  const badIds = ['../etc', 'a/b', 'ab', 'x'.repeat(65), 'bad.id'];
  for (const badId of badIds) {
    const up = await f.request(phone, 'meeting.uploadChunk', {
      uploadId: badId, index: 0, total: 1, dataBase64: Buffer.from('hi').toString('base64'),
    });
    assert.equal(up.error?.code, 'INVALID_REQUEST');
    const sv = await f.request(phone, 'meeting.save', { id: badId, title: 'T', summaryMd: 'Body' });
    assert.equal(sv.error?.code, 'INVALID_REQUEST');
  }

  const badBase64 = await f.request(phone, 'meeting.uploadChunk', {
    uploadId: 'up_bad_b64', index: 0, total: 1, dataBase64: 'not-valid-base64!!!',
  });
  assert.equal(badBase64.error?.code, 'INVALID_REQUEST');
});

test('分片上传、本地转写只产草稿不入库，确认后写入独立会议记忆并可被检索与删除', async t => {
  let receivedBytes = Buffer.alloc(0);
  let nowMs = Date.UTC(2026, 11, 11, 3, 15, 0);
  const f = meetingFixture(t, {
    now: () => nowMs,
    transcriber: async ({ audioPath }) => {
      receivedBytes = readFileSync(audioPath);
      return {
        text: '下周二上午十点评审电视端遥控交互。',
        segments: [
          { start: 0.4, end: 5.2, text: '下周二上午十点评审电视端遥控交互。', no_speech_prob: 0.02, avg_logprob: -0.15 },
          { start: 5.5, end: 10.1, text: '测试用户确认先跑通手机会议模式再改主壳。', no_speech_prob: 0.03, avg_logprob: -0.18 },
        ],
      };
    },
  });

  const chunk0 = Buffer.from('FAKE-M4A-HEADER-');
  const chunk1 = Buffer.from('FAKE-M4A-PAYLOAD');

  const r0 = await f.request(phone, 'meeting.uploadChunk', {
    uploadId: 'up_demo_01',
    index: 0,
    total: 2,
    mimeType: 'audio/mp4',
    dataBase64: chunk0.toString('base64'),
  });
  assert.equal(r0.ok, true);
  assert.equal(r0.complete, false);

  // Incomplete transcribe must fail cleanly
  const premature = await f.request(phone, 'meeting.transcribe', { uploadId: 'up_demo_01' });
  assert.equal(premature.error?.code, 'INVALID_REQUEST');

  // Re-uploading chunk 0 (retry) is idempotent
  const r0Retry = await f.request(phone, 'meeting.uploadChunk', {
    uploadId: 'up_demo_01',
    index: 0,
    total: 2,
    mimeType: 'audio/mp4',
    dataBase64: chunk0.toString('base64'),
  });
  assert.equal(r0Retry.receivedCount, 1);

  const r1 = await f.request(phone, 'meeting.uploadChunk', {
    uploadId: 'up_demo_01',
    index: 1,
    total: 2,
    mimeType: 'audio/mp4',
    dataBase64: chunk1.toString('base64'),
  });
  assert.equal(r1.complete, true);

  const transcribed = await f.request(phone, 'meeting.transcribe', {
    uploadId: 'up_demo_01',
    title: '架构同步会',
    durationMs: 65_000,
    language: 'zh',
  });
  assert.equal(transcribed.ok, true);
  assert.deepEqual(receivedBytes, Buffer.concat([chunk0, chunk1]));
  assert.equal(transcribed.speechDetected, true);
  assert.match(transcribed.summaryMd, /# 架构同步会/);

  // Temp upload directory must be cleaned up immediately after transcribe
  const uploadsRoot = join(f.root, 'vivic-meeting-uploads');
  assert.deepEqual(readdirSync(uploadsRoot), []);

  // Draft MUST NOT appear in dedicated meeting memory before explicit confirm save!
  const beforeSave = await f.request(phone, 'meeting.list', {});
  assert.deepEqual(beforeSave.meetings, []);
  assert.equal(existsSync(join(f.workspaceDir, 'meetings')), false);
  assert.equal(existsSync(join(f.workspaceDir, 'memory')), false);

  // User confirms via slide-to-confirm -> save to dedicated meeting memory
  const saved = await f.request(phone, 'meeting.save', {
    id: 'mtg_20261211_01',
    title: '架构同步会（已核对）',
    summaryMd: `${transcribed.summaryMd}\n- 补充结论：使用本地 mlx_whisper 转写`,
    transcript: transcribed.transcript,
    durationMs: 65_000,
  });
  assert.equal(saved.ok, true);
  assert.equal(saved.memoryFile, '2026-12-11-mtg_20261211_01.md');

  // Stored strictly under workspace/meetings/ (never polluting workspace/memory/)
  const meetingFile = join(f.workspaceDir, 'meetings', '2026-12-11-mtg_20261211_01.md');
  assert.equal(existsSync(meetingFile), true);
  assert.equal(existsSync(join(f.workspaceDir, 'memory')), false);
  const fileText = readFileSync(meetingFile, 'utf8');
  assert.match(fileText, /使用本地 mlx_whisper 转写/);

  // Update on a later day preserves original createdAt and overwrites the same file without orphan duplicates
  nowMs += 36 * 60 * 60 * 1000;
  const updated = await f.request(phone, 'meeting.save', {
    id: 'mtg_20261211_01',
    title: '架构同步会（终稿）',
    summaryMd: '# 架构同步会（终稿）\n\n## 讨论要点\n- 已确认支持 100% 本地转写与独立记忆库',
    transcript: transcribed.transcript,
    durationMs: 65_000,
  });
  assert.equal(updated.ok, true);
  assert.equal(updated.meeting.createdAt, saved.meeting.createdAt);
  assert.equal(updated.memoryFile, '2026-12-11-mtg_20261211_01.md');
  assert.deepEqual(readdirSync(join(f.workspaceDir, 'meetings')), ['2026-12-11-mtg_20261211_01.md']);

  // Owner-only tools search & read meeting memory
  const searchTool = f.tools.get('vivic_search_meetings')({ senderIsOwner: true });
  const getTool = f.tools.get('vivic_get_meeting')({ senderIsOwner: true });

  const searchRes = await searchTool.execute('call-1', { query: '100% 本地转写' });
  assert.equal(searchRes.details.ok, true);
  assert.equal(searchRes.details.count, 1);
  assert.equal(searchRes.details.meetings[0].id, 'mtg_20261211_01');

  // SQL LIKE wildcard '%' must be escaped, not match everything
  const wildcardRes = await searchTool.execute('call-2', { query: '___nonexistent___' });
  assert.equal(wildcardRes.details.count, 0);

  const detailRes = await getTool.execute('call-3', { id: 'mtg_20261211_01', includeTranscript: true });
  assert.equal(detailRes.details.ok, true);
  assert.equal(detailRes.details.meeting.title, '架构同步会（终稿）');
  assert.match(detailRes.details.meeting.transcript, /电视端遥控交互/);

  // Delete removes both SQLite row and dedicated Markdown memory file
  const delRes = await f.request(phone, 'meeting.delete', { id: 'mtg_20261211_01' });
  assert.equal(delRes.ok, true);
  assert.equal(delRes.deleted, true);
  assert.equal(existsSync(meetingFile), false);

  const afterDel = await f.request(phone, 'meeting.get', { id: 'mtg_20261211_01' });
  assert.equal(afterDel.error?.code, 'NOT_FOUND');
});

test('回归测试：静音幻觉不兜底、失败保留分片可重试、精确匹配删除不误删兄弟文件、超长转写显式标记截断', async t => {
  let attempt = 0;
  const f = meetingFixture(t, {
    transcriber: async () => {
      attempt += 1;
      if (attempt === 1) throw new Error('transient whisper failure');
      if (attempt === 2) {
        return {
          text: '未在黑名单里的静音乱码文本',
          segments: [
            { start: 0, end: 3, text: '未在黑名单里的静音乱码文本', no_speech_prob: 0.92, avg_logprob: -1.4 },
          ],
        };
      }
      return { text: '', segments: [] };
    },
  });

  // MIME mismatch on subsequent chunk must fail
  const up0 = await f.request(phone, 'meeting.uploadChunk', {
    uploadId: 'up_mime_01',
    index: 0,
    total: 2,
    mimeType: 'audio/mp4',
    dataBase64: Buffer.from('chunk0').toString('base64'),
  });
  assert.equal(up0.ok, true);
  const upBadMime = await f.request(phone, 'meeting.uploadChunk', {
    uploadId: 'up_mime_01',
    index: 1,
    total: 2,
    mimeType: 'audio/wav',
    dataBase64: Buffer.from('chunk1').toString('base64'),
  });
  assert.equal(upBadMime.error?.code, 'INVALID_REQUEST');
  const up1 = await f.request(phone, 'meeting.uploadChunk', {
    uploadId: 'up_mime_01',
    index: 1,
    total: 2,
    mimeType: 'audio/mp4',
    dataBase64: Buffer.from('chunk1').toString('base64'),
  });
  assert.equal(up1.complete, true);

  // First transcribe fails transiently -> chunks retained for retry without re-uploading!
  const firstTry = await f.request(phone, 'meeting.transcribe', { uploadId: 'up_mime_01', durationMs: 10_000 });
  assert.ok(firstTry.error);

  // Second transcribe succeeds using retained chunks; all-silence segments MUST NOT fall back to unfiltered text!
  const secondTry = await f.request(phone, 'meeting.transcribe', { uploadId: 'up_mime_01', durationMs: 10_000 });
  assert.equal(secondTry.ok, true);
  assert.equal(secondTry.speechDetected, false);
  assert.equal(secondTry.transcript, '');

  // Deleting hyphenated ID 'b-01' must NOT touch sibling 'a-b-01'
  const longTranscript = '甲'.repeat(25_000);
  await f.request(phone, 'meeting.save', {
    id: 'a-b-01',
    title: '兄弟会议 A',
    summaryMd: '# 兄弟会议 A\n- 保留',
    transcript: longTranscript,
    durationMs: 30_000,
  });
  await f.request(phone, 'meeting.save', {
    id: 'b-01',
    title: '短编号会议 B',
    summaryMd: '# 短编号会议 B\n- 删除',
    durationMs: 15_000,
  });
  const delB = await f.request(phone, 'meeting.delete', { id: 'b-01' });
  assert.equal(delB.ok, true);
  const remainingFiles = readdirSync(join(f.workspaceDir, 'meetings'));
  assert.equal(remainingFiles.length, 1);
  assert.match(remainingFiles[0], /^\d{4}-\d{2}-\d{2}-a-b-01\.md$/);

  // Tool transcript truncation must explicitly flag truncated output
  const getTool = f.tools.get('vivic_get_meeting')({ senderIsOwner: true });
  const detail = await getTool.execute('call-trunc', { id: 'a-b-01', includeTranscript: true });
  assert.equal(detail.details.meeting.transcriptTruncated, true);
  assert.match(detail.details.meeting.transcript, /此处已截断/);
});

test('飞书妙记结构化：转写输出精确时间戳分段、智能章节与摘要并可完整持久化回读', async t => {
  const f = meetingFixture(t, {
    transcriber: async () => ({
      segments: [
        { start: 2.4, end: 18.0, text: '先确认启动页保留纯黑底和居中的白色 VIVIC 字标，去掉 OpenClaw 残留。', no_speech_prob: 0.02, avg_logprob: -0.15 },
        { start: 19.0, end: 42.5, text: '同时修复设置里的地址输入框隐身问题，隐藏无意义的上下文选项。', no_speech_prob: 0.03, avg_logprob: -0.18 },
        { start: 65.0, end: 98.0, text: '第二部分讨论飞书妙记式会议页，需要支持智能章节和音字同步跳转回放。', no_speech_prob: 0.02, avg_logprob: -0.14 },
        { start: 100.0, end: 120.0, text: '明天上午十点前需要完成全端纸墨极简改版并过两轮多模型审查。', no_speech_prob: 0.02, avg_logprob: -0.16 },
      ],
    }),
  });

  await f.request(phone, 'meeting.uploadChunk', {
    uploadId: 'up_feishu_01',
    index: 0,
    total: 1,
    mimeType: 'audio/mp4',
    dataBase64: Buffer.from('fake-m4a-data').toString('base64'),
  });
  const tr = await f.request(phone, 'meeting.transcribe', {
    uploadId: 'up_feishu_01',
    title: '纸墨极简改版评审',
    durationMs: 125_000,
    language: 'zh',
  });
  assert.equal(tr.ok, true);
  assert.equal(tr.segments.length, 4);
  assert.equal(tr.segments[0].startMs, 2400);
  assert.equal(tr.segments[2].startMs, 65000);
  assert.ok(tr.chapters.length >= 2, `expected >= 2 chapters on >8s pause, got ${tr.chapters.length}`);
  assert.equal(tr.chapters[0].startMs, 2400);
  assert.equal(tr.chapters[1].startMs, 65000);
  assert.ok(tr.brief.length > 10);

  // Invalid segment timestamps must be rejected
  const badSave = await f.request(phone, 'meeting.save', {
    id: 'mtg_bad_seg',
    title: '异常分段测试',
    summaryMd: '# 测试',
    segments: [{ startMs: 5000, endMs: 1000, text: '倒挂时间' }],
  });
  assert.equal(badSave.error?.code, 'INVALID_REQUEST');

  // Persist structured segments/chapters/brief and read back cleanly
  const saved = await f.request(phone, 'meeting.save', {
    id: 'mtg_feishu_01',
    title: tr.title,
    summaryMd: tr.summaryMd,
    transcript: tr.transcript,
    brief: tr.brief,
    segments: tr.segments,
    chapters: tr.chapters,
    durationMs: tr.durationMs,
  });
  assert.equal(saved.ok, true);
  assert.equal(saved.meeting.segments.length, 4);
  assert.equal(saved.meeting.chapters.length, tr.chapters.length);
  assert.equal(saved.meeting.brief, tr.brief);

  const fetched = await f.request(phone, 'meeting.get', { id: 'mtg_feishu_01' });
  assert.equal(fetched.ok, true);
  assert.equal(fetched.meeting.segments[2].startMs, 65000);
  assert.equal(fetched.meeting.chapters[1].startMs, 65000);

  const listed = await f.request(phone, 'meeting.list', { limit: 10 });
  assert.equal(listed.ok, true);
  assert.equal(listed.meetings[0].brief, tr.brief);

  // Regression: filler-prefix stripping must preserve words like "那天开会", and empty/out-of-range segments are sanitized
  const { buildMeetingDraft } = await import('../lib/meetings.js');
  const draft = buildMeetingDraft({
    title: '回归测试',
    durationMs: 60_000,
    createdAt: Date.now(),
    segments: [
      { start: 0, end: 5, text: '   ' },
      { start: 2, end: 99, text: '那天开会我们敲定了新版视觉方向。' },
    ],
  });
  assert.equal(draft.segments.length, 1);
  assert.equal(draft.segmentCount, 1);
  assert.equal(draft.segments[0].endMs, 60_000);
  assert.equal(draft.chapters[0].title, '那天开会我们敲定了新版视觉方向');
  assert.doesNotMatch(draft.summaryMd, /核对以上要点/);
});

test('大模型智能纪要提炼：替换默认时间标题、保留自定义标题、校验章节时间并在失败时安全回退', async t => {
  const { resolveMeetingLlmConfig, summarizeMeetingWithLlm, applyLlmMeetingSummary } = await import('../lib/meetings.js');

  const resolved = resolveMeetingLlmConfig({
    agents: {
      defaults: {
        model: { primary: 'custom/DeepSeek-V4.1-Flash-max', fallbacks: ['custom/qwen4-max-max'] },
      },
    },
    models: {
      providers: {
        custom: { baseUrl: 'http://127.0.0.1:7870/v1/', api: 'openai-completions', apiKey: 'test-token' },
      },
    },
  });
  assert.deepEqual(resolved, {
    baseUrl: 'http://127.0.0.1:7870/v1',
    apiKey: 'test-token',
    model: 'DeepSeek-V4.1-Flash-max',
  });

  // Invalid scheme must be ignored
  assert.equal(
    resolveMeetingLlmConfig({
      agents: { defaults: { model: { primary: 'bad/m1' } } },
      models: { providers: { bad: { baseUrl: 'file:///etc/passwd', api: 'openai-completions' } } },
    }),
    undefined,
  );

  // Mock fetch returning markdown-fenced JSON
  const llmOut = await summarizeMeetingWithLlm({
    transcript: '[00:02] 今天定一下安卓界面统一组件库。\n[00:45] 下周三前完成样稿评审。',
    durationMs: 90_000,
    title: '会议记录 12月12日 01:23',
    llmConfig: resolved,
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({
        choices: [{
          message: {
            content: '```json\n{"title":"安卓统一组件库评审","brief":"确定建立统一原生组件库，下周三前完成样稿评审。","decisions":["统一原生组件库与排版规范"],"keyPoints":["消除不同页面组件不统一的问题"],"actionItems":["下周三前完成两版样稿并评审"],"chapters":[{"title":"组件库定调","summary":"讨论原生组件复用原则","startMs":2000,"endMs":150000}]}\n```',
          },
        }],
      }),
    }),
  });
  assert.equal(llmOut.title, '安卓统一组件库评审');

  const f = meetingFixture(t, {
    transcriber: async () => ({
      text: '今天定一下安卓界面统一组件库。下周三前完成样稿评审。',
      segments: [
        { start: 2, end: 18, text: '今天定一下安卓界面统一组件库。' },
        { start: 45, end: 68, text: '下周三前完成样稿评审。' },
      ],
    }),
    summarizer: async () => llmOut,
  });
  await f.request(phone, 'meeting.uploadChunk', {
    uploadId: 'up_llm_ok_01',
    index: 0,
    total: 1,
    dataBase64: Buffer.from('audio-bytes').toString('base64'),
  });
  const res = await f.request(phone, 'meeting.transcribe', {
    uploadId: 'up_llm_ok_01',
    title: '会议记录 12月12日 01:23',
    durationMs: 90_000,
    language: 'zh',
  });
  assert.equal(res.ok, true);
  assert.equal(res.summarySource, 'llm');
  assert.equal(res.title, '安卓统一组件库评审');
  assert.equal(res.brief, '确定建立统一原生组件库，下周三前完成样稿评审。');
  assert.equal(res.chapters[0].endMs, 90_000);
  assert.match(res.summaryMd, /## 关键结论/);
  assert.match(res.summaryMd, /下周三前完成两版样稿并评审/);

  // Custom user title must be preserved instead of overwritten by AI title
  const customMerged = applyLlmMeetingSummary(res, { ...llmOut, actionItems: [] }, {
    requestedTitle: '老板一对一沟通',
    durationMs: 90_000,
    createdAt: Date.now(),
  });
  assert.equal(customMerged.title, '安卓统一组件库评审'); // draft.title preserved because applyLlmMeetingSummary uses draft.title
  const customDraft = applyLlmMeetingSummary({ ...res, title: '老板一对一沟通' }, { ...llmOut, actionItems: [] }, {
    requestedTitle: '老板一对一沟通',
    durationMs: 90_000,
    createdAt: Date.now(),
  });
  assert.equal(customDraft.title, '老板一对一沟通');
  assert.match(customDraft.summaryMd, /本次未提及明确待办/);
  assert.doesNotMatch(customDraft.summaryMd, /核对以上要点/);

  // LLM failure must fall back cleanly without failing transcription
  let failedCalls = 0;
  const fFail = meetingFixture(t, {
    transcriber: async () => ({
      text: '今天聊了会议纪要稳定性和后续优化计划。',
      segments: [{ start: 1, end: 12, text: '今天聊了会议纪要稳定性和后续优化计划。' }],
    }),
    summarizer: async () => { failedCalls++; throw new Error('upstream timeout'); },
  });
  await fFail.request(phone, 'meeting.uploadChunk', {
    uploadId: 'up_llm_fail_01',
    index: 0,
    total: 1,
    dataBase64: Buffer.from('audio-bytes').toString('base64'),
  });
  const fallbackRes = await fFail.request(phone, 'meeting.transcribe', {
    uploadId: 'up_llm_fail_01',
    title: '稳定性复盘',
    durationMs: 20_000,
    language: 'zh',
  });
  assert.equal(fallbackRes.ok, true);
  assert.equal(failedCalls, 1);
  assert.equal(fallbackRes.summarySource, 'fallback');
  assert.equal(fallbackRes.title, '稳定性复盘');
  assert.match(fallbackRes.summaryMd, /今天聊了会议纪要稳定性/);
});

test('会议列表预览：跳过所有标题、时间戳行与占位待办，去掉 Markdown 装饰并限长 80 字', async t => {
  const f = meetingFixture(t, { transcriber: async () => ({ text: '', segments: [] }) });
  const summaryMd = [
    '# 产品评审例会',
    '',
    '- 记录时间：2026-12-11 10:30（北京时间）',
    '- 录音时长：15 分钟',
    '',
    '## 核心摘要',
    '确定建立**统一组件库**，详见 [评审文档](https://example.com/doc)，用 `npm test` 验证。',
    '',
    '## 关键结论',
    '- 统一原生组件库与排版规范',
    '',
    '## 待办与跟进',
    '- [ ] 补充负责人与截止时间',
    '- 核对以上要点',
    '',
    '## 完整转写',
    '',
    '[00:00] 今天我们先确认组件库方向。',
  ].join('\n');
  await f.request(phone, 'meeting.save', {
    id: 'mtg_excerpt_01',
    title: '产品评审例会',
    summaryMd,
    durationMs: 900_000,
  });
  const listed = await f.request(phone, 'meeting.list', {});
  const item = listed.meetings[0];
  assert.equal(item.excerpt, '确定建立统一组件库，详见 评审文档，用 npm test 验证。');
  // brief 为空时用清洗后的预览兜底
  assert.equal(item.brief, item.excerpt);

  // 所有标题、时间戳行、占位待办在前时，取第一段有意义正文
  const noisyMd = [
    '# 标题',
    '## 核心摘要',
    '### 关键结论',
    '[00:00] 转写第一行',
    '00:12 无括号时间戳行',
    '- [ ] 补充负责人与截止时间',
    '- 核对以上要点',
    '- 本次未提及明确待办。',
    '这一段才是真正的会议正文结论。',
  ].join('\n');
  await f.request(phone, 'meeting.save', {
    id: 'mtg_excerpt_02',
    title: '噪声预览',
    summaryMd: noisyMd,
  });
  const listed2 = await f.request(phone, 'meeting.list', {});
  const item2 = listed2.meetings.find(m => m.id === 'mtg_excerpt_02');
  assert.equal(item2.excerpt, '这一段才是真正的会议正文结论。');

  // 超长正文截断到 80 字并带省略号
  const longMd = `# 长会\n\n${'很长的会议正文内容'.repeat(20)}`;
  await f.request(phone, 'meeting.save', { id: 'mtg_excerpt_03', title: '长会', summaryMd: longMd });
  const listed3 = await f.request(phone, 'meeting.list', {});
  const item3 = listed3.meetings.find(m => m.id === 'mtg_excerpt_03');
  assert.equal(item3.excerpt.length, 80);
  assert.ok(item3.excerpt.endsWith('…'));

  // 显式 brief 优先于兜底预览
  await f.request(phone, 'meeting.save', {
    id: 'mtg_excerpt_04', title: '带摘要', summaryMd: '# 带摘要\n\n正文第一段。', brief: '用户确认过的摘要',
  });
  const listed4 = await f.request(phone, 'meeting.list', {});
  assert.equal(listed4.meetings.find(m => m.id === 'mtg_excerpt_04').brief, '用户确认过的摘要');
});

test('繁体转简体：转写分段与大模型纪要统一简体，英文与代码不受影响', async t => {
  const { applyLlmMeetingSummary, toSimplifiedChinese } = await import('../lib/meetings.js');

  const zhSegments = filterWhisperSegments([
    { start: 0, end: 5, text: '我們確認下週三上線會議模式，資料庫遷移由張明負責。', no_speech_prob: 0.02, avg_logprob: -0.2 },
  ], { language: 'zh' });
  assert.equal(zhSegments[0].text, '我们确认下周三上线会议模式，资料库迁移由张明负责。');

  const autoSegments = filterWhisperSegments([
    { start: 0, end: 5, text: '軟體開發流程需要優化。', no_speech_prob: 0.02, avg_logprob: -0.2 },
  ], { language: 'auto' });
  assert.equal(autoSegments[0].text, '软体开发流程需要优化。');

  const enSegments = filterWhisperSegments([
    { start: 0, end: 5, text: 'Ship the release on Wednesday and run `npm test`.', no_speech_prob: 0.02, avg_logprob: -0.2 },
  ], { language: 'en' });
  assert.equal(enSegments[0].text, 'Ship the release on Wednesday and run `npm test`.');

  assert.equal(toSimplifiedChinese('console.log("開發")'), 'console.log("开发")');
  assert.equal(toSimplifiedChinese('plain english only'), 'plain english only');

  // 大模型纪要写入前统一简体
  const draft = buildMeetingDraft({
    title: '會議記錄 12月11日',
    durationMs: 60_000,
    createdAt: Date.UTC(2026, 11, 11, 2, 30, 0),
    segments: zhSegments,
  });
  const merged = applyLlmMeetingSummary(draft, {
    title: '會議模式上線評審',
    brief: '確認下週三上線，資料庫遷移由張明負責。',
    decisions: ['統一簡體輸出'],
    keyPoints: ['討論了轉寫品質優化'],
    actionItems: ['張明下週三前完成遷移'],
    chapters: [{ title: '上線定調', summary: '確認時間與負責人', startMs: 0, endMs: 60_000 }],
  }, { requestedTitle: undefined, durationMs: 60_000, createdAt: Date.UTC(2026, 11, 11, 2, 30, 0), language: 'zh' });
  assert.equal(merged.title, '会议模式上线评审');
  assert.equal(merged.brief, '确认下周三上线，资料库迁移由张明负责。');
  assert.match(merged.summaryMd, /统一简体输出/);
  assert.match(merged.summaryMd, /张明下周三前完成迁移/);
  assert.equal(merged.chapters[0].title, '上线定调');
  assert.doesNotMatch(merged.summaryMd, /[確認週數據庫張遷優討論]/);

  // 端到端：转写出繁体 → 转写接口返回简体
  const f = meetingFixture(t, {
    transcriber: async () => ({
      segments: [
        { start: 1, end: 9, text: '今天討論會議紀要的穩定性問題，需要盡快修復。', no_speech_prob: 0.02, avg_logprob: -0.2 },
      ],
    }),
  });
  await f.request(phone, 'meeting.uploadChunk', {
    uploadId: 'up_trad_01', index: 0, total: 1, dataBase64: Buffer.from('audio').toString('base64'),
  });
  const res = await f.request(phone, 'meeting.transcribe', { uploadId: 'up_trad_01', durationMs: 10_000, language: 'zh' });
  assert.equal(res.ok, true);
  assert.match(res.transcript, /今天讨论会议纪要的稳定性问题，需要尽快修复。/);
  assert.doesNotMatch(res.summaryMd, /[討論紀穩盡復]/);
});

test('上传可靠性：服务关闭不删分片、冷启动只清过期孤儿目录、并发写同一分片结果完整', async t => {
  const { MeetingService } = await import('../lib/meetings.js');
  const root = mkdtempSync(join(directory, '.test-uploads-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const uploadsDir = join(root, 'uploads');
  const fakeStore = {};
  let nowMs = Date.UTC(2026, 11, 11, 3, 0, 0);

  // 冷启动：新目录保留，超过 24 小时的目录清理
  mkdirSync(join(uploadsDir, 'up_recent_01'), { recursive: true });
  writeFileSync(join(uploadsDir, 'up_recent_01', 'chunk-0000.bin'), 'recent');
  mkdirSync(join(uploadsDir, 'up_stale_01'), { recursive: true });
  const staleFile = join(uploadsDir, 'up_stale_01', 'chunk-0000.bin');
  writeFileSync(staleFile, 'stale');
  const staleTime = new Date(nowMs - 25 * 60 * 60 * 1000);
  utimesSync(staleFile, staleTime, staleTime);
  utimesSync(join(uploadsDir, 'up_stale_01'), staleTime, staleTime);

  let transcribeGate;
  const service = new MeetingService({
    store: fakeStore,
    uploadsDir,
    workspaceDir: join(root, 'workspace'),
    now: () => nowMs,
    transcriber: async ({ signal }) => {
      if (transcribeGate) return transcribeGate({ signal });
      return { text: '', segments: [] };
    },
  });
  assert.deepEqual(readdirSync(uploadsDir), ['up_recent_01']);

  // abort 视同失败：关闭服务时正在转写的分片保留在磁盘
  const chunkData = Buffer.from('abort-test-chunk');
  await service.uploadChunk({ uploadId: 'up_abort_01', index: 0, total: 1, dataBase64: chunkData.toString('base64') });
  let started;
  const startedPromise = new Promise(resolve => { started = resolve; });
  transcribeGate = ({ signal }) => new Promise((_, reject) => {
    started();
    signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
  });
  const pending = service.transcribe({ uploadId: 'up_abort_01', durationMs: 5_000 });
  await startedPromise;
  service.close();
  await assert.rejects(pending);
  assert.equal(existsSync(join(uploadsDir, 'up_abort_01', 'chunk-0000.bin')), true);
  assert.deepEqual(readFileSync(join(uploadsDir, 'up_abort_01', 'chunk-0000.bin')), chunkData);
  transcribeGate = undefined;

  // 重启后新目录仍在；再次冷启动不清理 24 小时内的目录
  const service2 = new MeetingService({
    store: fakeStore, uploadsDir, workspaceDir: join(root, 'workspace'), now: () => nowMs,
    transcriber: async () => ({ text: '', segments: [] }),
  });
  assert.equal(existsSync(join(uploadsDir, 'up_abort_01', 'chunk-0000.bin')), true);

  // 并发写同一分片：结果必须是其中一次写入的完整内容，转写读到完整拼接
  const payloadA = Buffer.alloc(200_000, 0x41);
  const payloadB = Buffer.alloc(200_000, 0x42);
  await Promise.all([
    service2.uploadChunk({ uploadId: 'up_race_01', index: 0, total: 2, dataBase64: payloadA.toString('base64') }),
    service2.uploadChunk({ uploadId: 'up_race_01', index: 0, total: 2, dataBase64: payloadB.toString('base64') }),
    service2.uploadChunk({ uploadId: 'up_race_01', index: 1, total: 2, dataBase64: Buffer.from('tail').toString('base64') }),
  ]);
  const onDisk = readFileSync(join(uploadsDir, 'up_race_01', 'chunk-0000.bin'));
  assert.ok(onDisk.equals(payloadA) || onDisk.equals(payloadB), 'chunk must be one complete write, never interleaved');
  let assembled;
  service2.transcriber = async ({ audioPath }) => {
    assembled = readFileSync(audioPath);
    return { text: '', segments: [] };
  };
  const raced = await service2.transcribe({ uploadId: 'up_race_01', durationMs: 5_000 });
  assert.equal(raced.ok, true);
  assert.deepEqual(assembled, Buffer.concat([onDisk, Buffer.from('tail')]));
  service2.close();
});

test('旧会议只重新生成纪要：用已有逐字稿重整，录音和逐字稿不变', async t => {
  let seen;
  const f = meetingFixture(t, {
    transcriber: async () => { throw new Error('不应重新转写'); },
    summarizer: async (args) => {
      seen = args;
      return {
        title: '組件庫評審',
        brief: '確定統一組件庫，下週三前出樣稿。',
        decisions: ['统一组件库'],
        keyPoints: ['页面组件不统一'],
        actionItems: ['张明下周三前出两版样稿'],
        chapters: [{ title: '定调', summary: '讨论复用原则', startMs: 0, endMs: 60000 }],
      };
    },
  });
  const res = await f.request(phone, 'meeting.resummarize', {
    title: '会议记录 12月10日 14:02',
    durationMs: 120_000,
    createdAt: Date.UTC(2026, 11, 10, 6, 2, 0),
    segments: [
      { startMs: 2000, endMs: 18000, text: '今天定一下安卓统一组件库。' },
      { startMs: 45000, endMs: 68000, text: '张明下周三前出两版样稿。' },
    ],
  });
  assert.equal(res.ok, true);
  assert.equal(res.summarySource, 'llm');
  assert.equal(res.title, '组件库评审');
  assert.match(res.brief, /确定统一组件库/);
  assert.match(res.summaryMd, /张明下周三前出两版样稿/);
  assert.doesNotMatch(res.summaryMd, /核对以上要点|压缩录音已保存在本机/);
  assert.match(seen.transcript, /\[00:45\] 张明下周三前出两版样稿。/);
  assert.equal(res.transcript, undefined);
  assert.equal(res.segments, undefined);

  const fromText = await f.request(phone, 'meeting.resummarize', {
    durationMs: 60_000,
    transcript: '[00:01] 今天讨论上线时间。\n[00:20] 李华周五前提交测试报告。',
  });
  assert.equal(fromText.ok, true);
  assert.match(seen.transcript, /李华周五前提交测试报告/);

  const empty = await f.request(phone, 'meeting.resummarize', { segments: [] });
  assert.equal(empty.error?.code, 'INVALID_REQUEST');
});

test('formatMeetingTranscriptLine：无说话人保持旧格式，有说话人按“时间 显示名：正文”输出', () => {
  assert.equal(formatMeetingTranscriptLine({ start: 5, text: '旧格式' }), '[00:05] 旧格式');
  assert.equal(formatMeetingTranscriptLine({ start: 3661, text: '小时格式' }), '[1:01:01] 小时格式');
  assert.equal(
    formatMeetingTranscriptLine({ start: 1, text: '你好', speakerLabel: '说话人 A' }),
    '[00:01] 说话人 A：你好',
  );
  assert.equal(
    formatMeetingTranscriptLine({ start: 1, text: '你好', speakerId: 'spk_A' }, { spk_A: '小王' }),
    '[00:01] 小王：你好',
  );
  // 用户改名优先于转写侧默认标签。
  assert.equal(
    formatMeetingTranscriptLine({ start: 1, text: '你好', speakerId: 'spk_A', speakerLabel: '说话人 A' }, { spk_A: '小王' }),
    '[00:01] 小王：你好',
  );
  // 映射里没有该 id 时回退到 label。
  assert.equal(
    formatMeetingTranscriptLine({ start: 1, text: '你好', speakerId: 'spk_B', speakerLabel: '说话人 B' }, { spk_A: '小王' }),
    '[00:01] 说话人 B：你好',
  );
  // 标签里的换行被清掉，避免破坏逐字稿行结构。
  assert.equal(
    formatMeetingTranscriptLine({ start: 1, text: '你好', speakerLabel: '说话人\nA' }),
    '[00:01] 说话人 A：你好',
  );
  assert.equal(formatMeetingTranscriptLine(null), '');
});

test('extractMeetingSpeakers：按 id/label 去重并统计段数，只含展示字段不含声纹数据', () => {
  assert.deepEqual(extractMeetingSpeakers([]), []);
  assert.deepEqual(extractMeetingSpeakers(undefined), []);
  const speakers = extractMeetingSpeakers([
    { speakerId: 'spk_A', speakerLabel: '说话人 A', text: '一' },
    { speakerId: 'spk_A', speakerLabel: '说话人 A', text: '二' },
    { speakerId: 'spk_B', speakerLabel: '说话人 B', text: '三' },
    { speakerId: 'spk_B', text: '四' },
    { text: '无说话人段' },
    { speakerLabel: '访客', text: '五' },
    { speakerLabel: '访客', text: '六' },
  ], { spk_A: '小王' });
  assert.deepEqual(speakers, [
    { speakerId: 'spk_A', label: '说话人 A', customName: '小王', segmentCount: 2 },
    { speakerId: 'spk_B', label: '说话人 B', segmentCount: 2 },
    { label: '访客', segmentCount: 2 },
  ]);
  for (const speaker of speakers) {
    assert.equal('embedding' in speaker, false);
    assert.equal('vector' in speaker, false);
    assert.equal('voiceprint' in speaker, false);
  }
  // 非字符串/空白标识不计入说话人。
  assert.deepEqual(
    extractMeetingSpeakers([
      { speakerId: 123 }, { speakerId: '   ' }, { speakerLabel: null }, { speakerId: 'spk_x' },
    ]),
    [{ speakerId: 'spk_x', segmentCount: 1 }],
  );
});

test('buildMeetingDraft：说话人标识安全透传，多说话人附带 speakers 且 transcript 带显示名', () => {
  const segments = [
    { start: 0, end: 2, text: '大家好', speakerId: 'spk_A', speakerLabel: '说话人 A' },
    { start: 2, end: 5, text: '我补充两点', speakerId: 'spk_A', speakerLabel: '说话人 A' },
    { start: 5, end: 8, text: '我是小李', speakerId: 'spk_B', speakerLabel: '说话人 B' },
    { start: 8, end: 9, text: '无说话人段' },
  ];
  const draft = buildMeetingDraft({ title: '多方沟通会', durationMs: 60_000, createdAt: Date.now(), segments });
  assert.equal(draft.segments.length, 4);
  assert.deepEqual(
    draft.segments[0],
    { startMs: 0, endMs: 2000, text: '大家好', speakerId: 'spk_A', speakerLabel: '说话人 A' },
  );
  assert.deepEqual(
    draft.segments[2],
    { startMs: 5000, endMs: 8000, text: '我是小李', speakerId: 'spk_B', speakerLabel: '说话人 B' },
  );
  assert.deepEqual(draft.speakers, [
    { speakerId: 'spk_A', label: '说话人 A', segmentCount: 2 },
    { speakerId: 'spk_B', label: '说话人 B', segmentCount: 1 },
  ]);
  assert.match(draft.transcript, /^\[00:00\] 说话人 A：大家好$/m);
  assert.match(draft.transcript, /\[00:05\] 说话人 B：我是小李/);
  assert.match(draft.transcript, /\[00:08\] 无说话人段/);
  assert.match(draft.summaryMd, /\[00:00\] 说话人 A：大家好/);

  // 传入 speakerNames 时 transcript 与 speakers.customName 使用用户改名。
  const renamed = buildMeetingDraft({
    title: '改名版', durationMs: 60_000, createdAt: Date.now(), segments, speakerNames: { spk_A: '小王' },
  });
  assert.match(renamed.transcript, /\[00:00\] 小王：大家好/);
  assert.equal(renamed.speakers[0].customName, '小王');
});

test('buildMeetingDraft：单人或无说话人保持旧结构，旧输入行为完全不变', () => {
  const noSpeaker = buildMeetingDraft({
    title: '旧输入', durationMs: 60_000, createdAt: Date.now(),
    segments: [{ start: 0, end: 2, text: '只有一个人说话。' }],
  });
  assert.equal('speakers' in noSpeaker, false);
  assert.equal(noSpeaker.transcript, '[00:00] 只有一个人说话。');
  assert.deepEqual(noSpeaker.segments[0], { startMs: 0, endMs: 2000, text: '只有一个人说话。' });

  const singleSpeaker = buildMeetingDraft({
    title: '单人', durationMs: 60_000, createdAt: Date.now(),
    segments: [
      { start: 0, end: 1, text: '第一段', speakerId: 'spk_A', speakerLabel: '说话人 A' },
      { start: 1, end: 2, text: '第二段', speakerId: 'spk_A', speakerLabel: '说话人 A' },
    ],
  });
  assert.equal('speakers' in singleSpeaker, false);
  assert.match(singleSpeaker.transcript, /^\[00:00\] 说话人 A：第一段$/m);

  const empty = buildMeetingDraft({ segments: [] });
  assert.equal('speakers' in empty, false);
});

test('buildMeetingDraft：说话人字段做字符串、换行与长度安全校验，拒绝声纹等非字符串载荷', () => {
  const draft = buildMeetingDraft({
    title: '安全校验', durationMs: 60_000, createdAt: Date.now(),
    segments: [
      { start: 0, end: 1, text: '第一段', speakerId: 'spk_A\n换行', speakerLabel: '标签\nB', embedding: [0.1, 0.2, 0.3] },
      { start: 1, end: 2, text: '第二段', speakerId: 42, speakerLabel: { nested: true } },
      { start: 2, end: 3, text: '第三段', speakerId: 'i'.repeat(40), speakerLabel: 'l'.repeat(50) },
    ],
  });
  assert.equal(draft.segments[0].speakerId, 'spk_A 换行');
  assert.equal(draft.segments[0].speakerLabel, '标签 B');
  assert.equal('embedding' in draft.segments[0], false);
  assert.equal('speakerId' in draft.segments[1], false);
  assert.equal('speakerLabel' in draft.segments[1], false);
  assert.equal(draft.segments[2].speakerId.length, 32);
  assert.equal(draft.segments[2].speakerLabel.length, 40);
});

test('applySpeakerNamesToRecord：改名映射应用到 segments、transcript 与 summaryMd 且不改原对象', () => {
  const record = {
    title: '评审会',
    transcript: [
      '[00:00] 说话人 A：先确认上线时间。',
      '[00:02] 说话人 B：我来准备发布。',
      '[00:04] spk_A：我再补充风险点。',
      '正文里提到说话人 A 的字样不应被替换。',
    ].join('\n'),
    summaryMd: '# 评审会\n\n## 完整转写\n\n[00:00] 说话人 A：先确认上线时间。',
    segments: [
      { startMs: 0, endMs: 2000, text: '先确认上线时间。', speakerId: 'spk_A', speakerLabel: '说话人 A' },
      { startMs: 2000, endMs: 4000, text: '我来准备发布。', speakerId: 'spk_B', speakerLabel: '说话人 B' },
      { startMs: 4000, endMs: 5000, text: '我再补充风险点。', speakerId: 'spk_A' },
    ],
  };
  const snapshot = JSON.stringify(record);
  const applied = applySpeakerNamesToRecord(record, { spk_A: '小王', spk_B: '小李' });

  // 原对象完全不被修改。
  assert.equal(JSON.stringify(record), snapshot);
  assert.notEqual(applied, record);
  assert.notEqual(applied.segments, record.segments);

  assert.equal(applied.segments[0].speakerLabel, '小王');
  assert.equal(applied.segments[1].speakerLabel, '小李');
  // speakerId 保留，作为稳定标识不被改名覆盖。
  assert.equal(applied.segments[0].speakerId, 'spk_A');
  assert.equal(applied.segments[2].speakerLabel, '小王');

  assert.match(applied.transcript, /^\[00:00\] 小王：先确认上线时间。$/m);
  assert.match(applied.transcript, /^\[00:02\] 小李：我来准备发布。$/m);
  assert.match(applied.transcript, /^\[00:04\] 小王：我再补充风险点。$/m);
  // 只替换行首时间戳后的说话人标识，正文同名内容不动。
  assert.match(applied.transcript, /正文里提到说话人 A 的字样不应被替换/);
  assert.match(applied.summaryMd, /\[00:00\] 小王：先确认上线时间/);

  // 空映射/非法条目：返回浅拷贝但内容不变，不抛错。
  const noop = applySpeakerNamesToRecord(record, {});
  assert.notEqual(noop, record);
  assert.equal(noop.transcript, record.transcript);
  const filtered = applySpeakerNamesToRecord(record, { spk_A: '   ', bad: '名字' });
  assert.equal(filtered.transcript, record.transcript);
  assert.equal(applySpeakerNamesToRecord(null, { spk_A: '小王' }), null);
});

test('LLM 纪要与实时大纲提示词要求忠实沿用发言人标识', async () => {
  const llmConfig = { baseUrl: 'https://llm.invalid/v1', model: 'fake-model', apiKey: 'test-key' };
  let summaryBody;
  await summarizeMeetingWithLlm({
    transcript: '[00:00] 说话人 A：确定下周上线，请大家提前准备验收材料。',
    durationMs: 10_000,
    llmConfig,
    fetchImpl: async (_url, options) => {
      summaryBody = JSON.parse(options.body);
      return { ok: true, json: async () => ({ choices: [{ message: { content: '{"brief":"确定上线","decisions":[],"actionItems":[]}' } }] }) };
    },
  });
  const summarySystem = summaryBody.messages[0].content;
  assert.match(summarySystem, /发言人标识/);
  assert.match(summarySystem, /不要编造未出现的姓名/);
  // 原有编号规则保持 1-6 连续，未插入新编号项。
  assert.deepEqual([...summarySystem.matchAll(/^(\d+)\. /gm)].map(match => Number(match[1])), [1, 2, 3, 4, 5, 6]);

  let outlineBody;
  await outlineMeetingWithLlm({
    transcript: '[00:00] 说话人 A：确定发布计划',
    elapsedMs: 10_000,
    llmConfig,
    fetchImpl: async (_url, options) => {
      outlineBody = JSON.parse(options.body);
      return { ok: true, json: async () => ({ choices: [{ message: { content: '{"topic":"发布","branches":[]}' } }] }) };
    },
  });
  assert.match(outlineBody.messages[0].content, /发言人标识/);
  assert.match(outlineBody.messages[0].content, /不要编造未出现的姓名/);
});

test('说话人标识端到端：resummarize 透传到模型转写行，save/get 原样往返且拒绝声纹载荷', async t => {
  let seen;
  const f = meetingFixture(t, {
    transcriber: async () => { throw new Error('不应重新转写'); },
    summarizer: async args => {
      seen = args;
      return { brief: '确认分工', decisions: [], actionItems: [], keyPoints: [] };
    },
  });

  const segments = [
    { startMs: 0, endMs: 2000, text: '今天确认上线安排。', speakerId: 'spk_A', speakerLabel: '说话人 A' },
    { startMs: 2000, endMs: 4000, text: '小王负责发布。', speakerId: 'spk_B', speakerLabel: '说话人 B' },
  ];
  const res = await f.request(phone, 'meeting.resummarize', { durationMs: 5000, segments });
  assert.equal(res.ok, true);
  assert.match(seen.transcript, /\[00:00\] 说话人 A：今天确认上线安排。/);
  assert.match(seen.transcript, /\[00:02\] 说话人 B：小王负责发布。/);

  const saved = await f.request(phone, 'meeting.save', {
    id: 'mtg_speaker_01',
    title: '说话人往返',
    summaryMd: '# 说话人往返',
    transcript: seen.transcript,
    durationMs: 5000,
    segments,
  });
  assert.equal(saved.ok, true);
  assert.deepEqual(saved.meeting.segments, [
    { startMs: 0, endMs: 2000, text: '今天确认上线安排。', speakerId: 'spk_A', speakerLabel: '说话人 A' },
    { startMs: 2000, endMs: 4000, text: '小王负责发布。', speakerId: 'spk_B', speakerLabel: '说话人 B' },
  ]);
  const fetched = await f.request(phone, 'meeting.get', { id: 'mtg_speaker_01' });
  assert.deepEqual(fetched.meeting.segments, saved.meeting.segments);

  // 非字符串标识被清洗、声纹向量等额外字段不会落盘。
  const dirty = await f.request(phone, 'meeting.save', {
    id: 'mtg_speaker_02',
    title: '脏数据',
    summaryMd: '# 脏数据',
    segments: [
      { startMs: 0, endMs: 1000, text: 'a', speakerId: 'id\nx', speakerLabel: 42, embedding: [0.1, 0.2] },
    ],
  });
  assert.equal(dirty.ok, true);
  assert.deepEqual(dirty.meeting.segments, [
    { startMs: 0, endMs: 1000, text: 'a', speakerId: 'id x' },
  ]);
});
