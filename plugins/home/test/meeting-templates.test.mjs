import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { HomeStore } from '../lib/store.js';
import {
  MeetingService, MEETING_TEMPLATES, normalizeMeetingTemplate, outlineMeetingWithLlm,
  mapMeetingOutlineChunk, summarizeMeetingWithLlm,
} from '../lib/meetings.js';

const llmConfig = { baseUrl: 'https://example.invalid', model: 'offline' };
const transcript = '[00:00] 这次客户要求提前验收，请李明周五前确认时间。';
const meetingId = 'template_001';

function fixture(t, options = {}) {
  const root = mkdtempSync(join(import.meta.dirname, '.test-template-'));
  const store = new HomeStore(root);
  const service = new MeetingService({ stateDir: root, store, llmConfig, ...options });
  t.after(() => { service.close(); store.close(); rmSync(root, { recursive: true, force: true }); });
  return service;
}

test('五种模板只更换整理重点，摘要、大纲和分块提示中的 JSON 结构与用户输入一致', async () => {
  assert.deepEqual(Object.keys(MEETING_TEMPLATES), ['general', 'standup', 'client', 'review', 'interview']);
  assert.deepEqual(Object.values(MEETING_TEMPLATES).map(t => t.name),
    ['通用纪要', '例会周会', '客户沟通', '项目评审', '访谈面试']);
  for (const raw of [null, undefined, 1, {}, ['standup'], '__proto__', 'constructor', 'not-a-template'])
    assert.equal(normalizeMeetingTemplate(raw), 'general');
  let reference;
  for (const template of [...Object.keys(MEETING_TEMPLATES), 'unknown']) {
    const prompts = [];
    const fetchImpl = async (_, init) => {
      const { messages } = JSON.parse(init.body);
      prompts.push(messages);
      return { ok: true, json: async () => ({ choices: [{ message: { content: '{}' } }] }) };
    };
    const args = { llmConfig, template, transcript, durationMs: 5000, elapsedMs: 5000, fetchImpl };
    await summarizeMeetingWithLlm(args);
    await outlineMeetingWithLlm(args);
    await mapMeetingOutlineChunk({ ...args, chunk: { text: transcript, hash: 'hash' } });
    const expected = MEETING_TEMPLATES[normalizeMeetingTemplate(template)];
    for (const [system, user] of prompts) {
      assert.ok(system.content.includes(expected.name));
      assert.ok(system.content.includes(expected.focus));
      assert.ok(user.content.includes(transcript));
      system.content = system.content.replace(/^整理重点.*\n/m, '');
    }
    const schema = JSON.parse(prompts[0][0].content.match(/\n(\{[\s\S]+?\n\})\n/)[1]);
    assert.deepEqual(Object.keys(schema), ['title', 'brief', 'decisions', 'keyPoints', 'actionItems', 'chapters', 'outline']);
    assert.deepEqual(Object.keys(schema.actionItems[0]), ['text', 'atMs', 'owner', 'due']);
    assert.deepEqual(Object.keys(schema.decisions[0]), ['text', 'atMs', 'quote']);
    assert.deepEqual(Object.keys(schema.outline.branches[0]), ['title', 'items']);
    reference ??= prompts;
    assert.deepEqual(prompts, reference);
  }
});

test('转写、重新整理、增量大纲使用模板，切换模板会重新整理同一段文字', async t => {
  const summaries = [], maps = [], reductions = [];
  const service = fixture(t, {
    transcriber: async () => ({ text: transcript }),
    summarizer: async args => { summaries.push(args.template); return { brief: '报告', keyPoints: ['验收'] }; },
    outlineMapper: async ({ chunk, template }) => { maps.push(template); return { text: chunk.text }; },
    outliner: async ({ template }) => {
      reductions.push(template);
      return { topic: '验收', branches: [{ title: '计划', items: [{ text: '确认时间', atMs: 0 }] }] };
    },
  });
  const uploadId = 'upload_01';
  await service.uploadChunk({ uploadId, dataBase64: 'AQI=', index: 0, total: 1 });
  assert.equal((await service.transcribe({ uploadId, durationMs: 5000, template: 'client' })).template, 'client');
  assert.equal((await service.resummarize({ transcript, template: 'interview' })).template, 'interview');
  assert.equal((await service.resummarize({ transcript, template: 'unknown' })).template, 'general');
  assert.deepEqual(summaries, ['client', 'interview', 'general']);
  for (const template of ['standup', 'standup', 'review', 'constructor']) {
    const reply = await service.liveOutline({ meetingId, transcript, elapsedMs: 5000, template });
    assert.deepEqual(Object.keys(reply), ['ok', 'outline']);
  }
  assert.deepEqual(maps, ['standup', 'review', 'general']);
  assert.deepEqual(reductions, ['standup', 'standup', 'review', 'general']);
});

test('旧库迁移、记录与记忆文件保存模板，旧手机编辑不覆盖，未知模板回退通用', t => {
  const root = mkdtempSync(join(import.meta.dirname, '.test-legacy-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const db = new DatabaseSync(join(root, 'owner.sqlite'));
  db.exec(`CREATE TABLE meetings(id TEXT PRIMARY KEY, title TEXT, summary_md TEXT,
    transcript TEXT, duration_ms INTEGER, created_at INTEGER, updated_at INTEGER);
    INSERT INTO meetings VALUES('template_001','旧标题','正文','',1000,1000,1000)`);
  db.close();
  const store = new HomeStore(root);
  const service = new MeetingService({ store, stateDir: root });
  try {
    const base = { id: meetingId, title: '新标题', summaryMd: '正文' };
    assert.equal(service.getMeeting({ id: meetingId }).meeting.template, 'general');
    const saved = service.saveMeeting({ ...base, template: 'standup' });
    assert.equal(saved.meeting.template, 'standup');
    assert.match(readFileSync(join(service.meetingsMemoryDir, saved.memoryFile), 'utf8'), /<!-- template: standup -->/);
    assert.equal(service.saveMeeting(base).meeting.template, 'standup');
    assert.equal(service.listMeetings().meetings[0].template, 'standup');
    assert.equal(service.searchMeetingsForTool({ query: '正文' }).meetings[0].template, 'standup');
    assert.equal(service.getMeetingForTool({ id: meetingId }).meeting.template, 'standup');
    assert.equal(service.saveMeeting({ ...base, template: 'invalid' }).meeting.template, 'general');
  } finally { service.close(); store.close(); }
});
