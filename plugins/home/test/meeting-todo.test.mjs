import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { HomeGateway, registerMethods } from '../lib/gateway.js';
import { MeetingService } from '../lib/meetings.js';
import { HomeStore } from '../lib/store.js';
import { registerSpaceGateway } from '../../space/lib/gateway.js';
import { localStores } from '../../space/lib/storage.js';

const phone = 'a'.repeat(64);
const meetingId = 'meeting_002';
const op = 'vivic.meeting.todo.toggle';
const client = {
  connId: 'phone', connect: { device: { id: phone }, role: 'operator', scopes: ['operator.write'] },
  internal: { authenticatedOperator: true, operatorDeviceTokenIdentity: { deviceId: phone } },
};
const todo = text => ({ text, owner: '', due: '', atMs: 0, done: false });

async function fixture(t, space = false) {
  const root = mkdtempSync(join(import.meta.dirname, '.test-meeting-todo-'));
  const store = new HomeStore(root, phone);
  const home = new HomeGateway({ pairedDeviceId: phone, tvs: [] }, store, null, null, null, root);
  const meetings = home.meetings = new MeetingService({ store, stateDir: root });
  home.bindMeetingCards();
  const { memoryFile } = meetings.saveMeeting({
    id: meetingId, title: '发布', summaryMd: '## 待办\n- [ ] 确认交付\n- [ ] 检查发票\n\n## 附录\n- [ ] 检查发票',
    transcript: '原始记录', brief: '发布摘要', minutes: { brief: '发布', decisions: [], todos: [todo('确认交付'), todo('检查发票')] },
  });
  const methods = new Map();
  let service, stores;
  t.after(async () => {
    await home.close();
    await service?.stop();
    stores?.close();
    rmSync(root, { recursive: true, force: true });
  });
  const api = {
    registerGatewayMethod(name, fn) { methods.set(name, fn); }, registerHttpRoute() {},
    registerService(s) { service = s; },
    runtime: { state: { resolveStateDir: () => root, openKeyedStoreV2: ({ namespace }) => stores[namespace] } },
  };
  if (space) {
    stores = await localStores(root);
    registerSpaceGateway(api, undefined, () => ({}), async () => ({}));
    await service.start({});
  }
  async function request(name, params, who = client) {
    let result;
    if (!methods.has(name)) return { ok: false };
    await methods.get(name)({ client: who, params, respond(ok, payload, error) { result = { ok, payload, error }; } });
    return result;
  }
  registerMethods(api, () => home, request);
  const read = () => {
    const db = new DatabaseSync(join(root, 'owner.sqlite'), { readOnly: true });
    try {
      return JSON.parse(db.prepare('SELECT minutes_json FROM meetings WHERE id=?').get(meetingId).minutes_json).todos;
    } finally { db.close(); }
  };
  return { request, home, store, read, memory: () => readFileSync(join(meetings.meetingsMemoryDir, memoryFile), 'utf8'),
    card: async (method, p, who) => {
      const response = await request('vivic.space.cards.' + method, p, who);
      assert.equal(response.ok, true, response.error?.message);
      return structuredClone(response.payload);
    } };
}

test('勾选和撤销同步 SQLite、会议 Markdown、记忆文件和剩余数，不要求安装简报插件', async t => {
  const f = await fixture(t);
  for (const done of [true, true, false]) {
    const result = await f.request(op, { meetingId, index: 1, done });
    assert.deepEqual(result.payload, { ok: true, todoCount: 2, openTodoCount: done ? 1 : 2, done });
    assert.deepEqual(f.read().map(v => v.done), [false, done]);
    assert.equal(f.store.listMeetings()[0].openTodoCount, done ? 1 : 2);
    const meeting = f.store.getMeeting(meetingId);
    assert.equal(meeting.brief, '发布摘要');
    assert.equal(meeting.transcript, '原始记录');
    assert.equal(meeting.summaryMd, '## 待办\n- [ ] 确认交付\n- [' + (done ? 'x' : ' ') + '] 检查发票\n\n## 附录\n- [ ] 检查发票');
    assert.ok(f.memory().includes(meeting.summaryMd));
    assert.match(f.memory(), /原始记录/);
  }
});

test('待办索引、类型和会议归属严格校验，数据库失败时恢复原文件并释放事务', async t => {
  const f = await fixture(t);
  const before = f.memory();
  const p = { meetingId, index: 0, done: true };
  for (const extra of [{ index: -1 }, { index: 0.5 }, { index: 2 }, { done: 'true' }, { meetingId: '../a' }]) {
    assert.equal((await f.request(op, { ...p, ...extra })).error.code, 'INVALID_REQUEST');
  }
  assert.equal((await f.request(op, { ...p, meetingId: 'missing' })).error.code, 'NOT_FOUND');
  f.store.db.exec("CREATE TRIGGER refuse BEFORE UPDATE ON meetings BEGIN SELECT RAISE(ABORT,'fail'); END");
  assert.equal((await f.request(op, p)).error.code, 'UNAVAILABLE');
  assert.equal(f.memory(), before);
  assert.equal(f.read()[0].done, false);
  assert.equal(f.store.db.isTransaction, false);
});

test('两插件实测：只更新同场可编辑卡片、按全文匹配重排条目、保留额外属性，卡片反向更新限主人', async t => {
  const f = await fixture(t, true);
  const make = async id => (await f.card('create', { kind: 'task', type: 'TodoCard', title: '交付待办', data: {
    meetingId: id, record: { displayProps: { items: [
      { id: 'b', text: '检查发票', done: false, note: '保留备注' }, { id: 'a', text: '确认交付', done: false },
    ] } },
  } })).card;
  const target = await make(meetingId);
  const other = await make('other_meeting');
  const read = async id => (await f.card('list', {})).cards.find(row => row.id === id);
  const toggle = async (who, done) => {
    const { id, version: expectedVersion, data } = await read(target.id);
    data.record.displayProps.items[0].done = done;
    await f.card('patch', { id, expectedVersion, data }, who);
  };
  assert.equal((await f.request(op, { meetingId, index: 1, done: true })).payload.openTodoCount, 1);
  const updated = await read(target.id);
  assert.deepEqual(updated.blocks[0].items.map(row => row.done), [true, false]);
  assert.equal(updated.data.record.displayProps.items[0].note, '保留备注');
  assert.deepEqual(await read(other.id), other);
  await toggle(client, false);
  assert.equal(f.read()[1].done, false);
  assert.match(f.memory(), /- \[ \] 检查发票/);
  const stranger = structuredClone(client);
  stranger.connect.device.id = stranger.internal.operatorDeviceTokenIdentity.deviceId = 'guest';
  await toggle(stranger, true);
  assert.equal(f.read()[1].done, false);
  await toggle(client, false);
  await toggle(client, true);
  assert.equal(f.read()[1].done, true);
  assert.match(f.memory(), /- \[x\] 检查发票/);
  await Promise.all([false, true, false].map(done => f.request(op, { meetingId, index: 1, done })));
  assert.equal(f.read()[1].done, false);
  assert.equal((await read(target.id)).blocks[0].items[0].done, false);
  const { data } = await read(target.id);
  data.record.displayProps.items[1].done = true;
  await f.card('patch', { id: target.id, data });
  assert.deepEqual(f.read().map(item => item.done), [true, false]);
});

const makeCard = async (f, items) => (await f.card('create', { kind: 'task', type: 'TodoCard', title: '待办',
  data: { meetingId, record: { displayProps: { items } } } })).card;
const readCard = async (f, id) => (await f.card('list', {})).cards.find(c => c.id === id);
const checked = card => card.data.record.displayProps.items.map(item => item.done);
const save = (f, minutes, summaryMd = '## 待办\n- [ ] 确认交付\n- [ ] 检查发票', expectedUpdatedAt) =>
  f.request('vivic.meeting.save', { id: meetingId, title: '修订稿', summaryMd, minutes,
    ...(expectedUpdatedAt === undefined ? {} : { expectedUpdatedAt }) });
const refresh = async f => (await f.request('vivic.meeting.get', { id: meetingId })).payload.meeting;

async function checkFirstTodo(f, card, done) {
  const meeting = await refresh(f);
  const line = '- [' + (done ? 'x' : ' ') + '] 确认交付';
  assert.deepEqual(f.read().map(row => row.done), [done, false]);
  assert.equal(meeting.summaryMd.split('\n')[1], line);
  assert.ok(f.memory().includes(meeting.summaryMd));
  const linked = await readCard(f, card.id);
  assert.deepEqual(checked(linked), [done]);
  assert.equal(linked.blocks[0].items[0].done, done);
  return meeting;
}

test('手机按最新版本勾选再取消，以提交的 done 为准，同毫秒保存也递增版本并同步卡片', async t => {
  const f = await fixture(t, true);
  const card = await makeCard(f, [{ id: 'row', text: '确认交付', done: false }]);
  let draft = await refresh(f);
  const now = draft.updatedAt;
  f.home.meetings.now = () => now;
  for (const done of [true, false]) {
    draft.minutes.todos[0].done = done;
    const summaryMd = draft.summaryMd.replace('[x] 确认交付', '[ ] 确认交付');
    const saved = await save(f, draft.minutes, summaryMd, draft.updatedAt);
    assert.equal(saved.ok, true, saved.error?.message);
    assert.ok(saved.payload.meeting.updatedAt > draft.updatedAt);
    draft = await checkFirstTodo(f, card, done);
    assert.equal(saved.payload.meeting.updatedAt, draft.updatedAt);
  }
});

test('卡片取消后手机刷新再勾选，最新版本覆盖卡片先前的操作和正文复选框', async t => {
  const f = await fixture(t, true);
  const card = await makeCard(f, [{ id: 'row', text: '确认交付', done: false }]);
  const initial = await refresh(f);
  f.home.meetings.now = () => initial.updatedAt;
  await f.request(op, { meetingId, index: 0, done: true });
  const completed = await checkFirstTodo(f, card, true);
  assert.ok(completed.updatedAt > initial.updatedAt);
  const current = await readCard(f, card.id);
  current.data.record.displayProps.items[0].done = false;
  await f.card('patch', { id: card.id, expectedVersion: current.version, data: current.data });
  const draft = await checkFirstTodo(f, card, false);
  assert.ok(draft.updatedAt > completed.updatedAt);
  const stale = await save(f, completed.minutes, completed.summaryMd, completed.updatedAt);
  assert.equal(stale.error?.code, 'CONFLICT');
  assert.deepEqual(await refresh(f), draft);
  draft.minutes.todos[0].done = true;
  const result = await save(f, draft.minutes, draft.summaryMd, draft.updatedAt);
  assert.equal(result.ok, true, result.error?.message);
  await checkFirstTodo(f, card, true);
});

test('旧版本改标题遇到卡片已勾选则冲突且不落盘，未改待办可安全合并', async t => {
  const f = await fixture(t, true);
  const draft = await refresh(f);
  const card = await makeCard(f, [{ id: 'row', text: '确认交付', done: false }]);
  card.data.record.displayProps.items[0].done = true;
  await f.card('patch', { id: card.id, expectedVersion: card.version, data: card.data });
  const latest = await checkFirstTodo(f, card, true);
  const before = f.memory();
  for (const minutes of [draft.minutes, undefined, { ...draft.minutes, todos: [] }]) {
    const result = await save(f, minutes, draft.summaryMd, draft.updatedAt);
    assert.equal(result.error?.code, 'CONFLICT');
  }
  assert.deepEqual(await refresh(f), latest);
  assert.equal(f.memory(), before);
  assert.equal(f.store.db.isTransaction, false);
  await checkFirstTodo(f, card, true);
  const merged = await save(f, latest.minutes, draft.summaryMd, draft.updatedAt);
  assert.equal(merged.ok, true, merged.error?.message);
  assert.equal(merged.payload.meeting.title, '修订稿');
  assert.ok(merged.payload.meeting.updatedAt > latest.updatedAt);
  await checkFirstTodo(f, card, true);
});

test('保存拒绝非法时间戳和未来版本，不写入不存在的版本', async t => {
  const f = await fixture(t);
  const first = await refresh(f);
  for (const version of [null, '1', -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal((await save(f, first.minutes, first.summaryMd, version)).error?.code, 'INVALID_REQUEST');
  }
  assert.equal((await save(f, first.minutes, first.summaryMd, first.updatedAt + 1)).error?.code, 'CONFLICT');
  assert.deepEqual(await refresh(f), first);
  const missing = await f.request('vivic.meeting.save', {
    id: 'missing', title: '旧草稿', summaryMd: first.summaryMd, expectedUpdatedAt: first.updatedAt,
  });
  assert.equal(missing.error?.code, 'CONFLICT');
  assert.equal(f.store.getMeeting('missing'), undefined);
});

test('未传版本仍可在勾选操作后编辑单个复选框，正文无清单也能取消', async t => {
  const f = await fixture(t);
  for (const done of [true, false]) {
    await f.request(op, { meetingId, index: 0, done });
    const draft = await refresh(f);
    draft.minutes.todos[0].done = !done;
    const saved = await save(f, draft.minutes, draft.summaryMd);
    assert.equal(saved.ok, true, saved.error?.message);
    assert.equal(f.read()[0].done, !done);
    assert.ok(saved.payload.meeting.updatedAt > draft.updatedAt);
  }
  const draft = await refresh(f);
  draft.minutes.todos[0].done = false;
  assert.equal((await save(f, draft.minutes, '只写结论')).ok, true);
  assert.equal(f.read()[0].done, false);
});

test('expectedText 防止重排后勾错条目，冲突不写库和文件，旧调用仍可用', async t => {
  const f = await fixture(t);
  const p = { meetingId, index: 1, done: true };
  const before = f.memory();
  for (const expectedText of ['确认交付', '检查发票 ', '']) {
    assert.equal((await f.request(op, { ...p, expectedText })).error.code, 'CONFLICT');
  }
  assert.equal((await f.request(op, { ...p, expectedText: null })).error.code, 'INVALID_REQUEST');
  assert.equal(f.memory(), before);
  assert.equal(f.store.db.isTransaction, false);
  assert.equal(f.read()[1].done, false);
  assert.equal((await f.request(op, { ...p, expectedText: '检查发票' })).payload.done, true);
  assert.equal((await f.request(op, { ...p, done: false })).payload.done, false);
});

test('同名待办重排后，缺少编号、编号不匹配或正文过期都拒绝勾选', async t => {
  const f = await fixture(t, true);
  const text = '交周报';
  const minutes = { brief: '', decisions: [], todos: [
    { ...todo(text), id: 'wang', owner: '小王' }, { ...todo(text), id: 'li', owner: '小李' },
  ] };
  const summary = '## 待办\n- [ ] 交周报（负责人：小王；期限：期限待确认）\n- [ ] 交周报（负责人：小李；期限：期限待确认）';
  assert.equal((await save(f, minutes, summary)).ok, true);
  const card = await makeCard(f, minutes.todos.map(({ id, text, done }) => ({ id, text, done })));
  minutes.todos.reverse();
  assert.equal((await save(f, minutes, summary)).ok, true);
  const before = await refresh(f);
  const p = { meetingId, index: 0, done: true, expectedText: text };
  for (const extra of [{}, { expectedText: undefined }, { todoId: 'missing' }, { todoId: 'wang' },
    { todoId: 'li', expectedText: '交日报' }]) {
    assert.equal((await f.request(op, { ...p, ...extra })).error?.code, 'CONFLICT');
  }
  for (const todoId of [null, 42, '', 'a'.repeat(65)]) {
    assert.equal((await f.request(op, { ...p, todoId })).error?.code, 'INVALID_REQUEST');
  }
  assert.deepEqual(await refresh(f), before);
  assert.deepEqual(await readCard(f, card.id), card);
  assert.equal((await f.request(op, { ...p, todoId: 'li' })).ok, true);
  assert.deepEqual(f.read().map(row => [row.owner, row.done]), [['小李', true], ['小王', false]]);
  assert.deepEqual(checked(await readCard(f, card.id)), [false, true]);
  assert.match(f.memory(), /\[x\] 交周报（负责人：小李/);
});

test('同名只按稳定编号或明确元数据关联，拒绝歧义、错人、错期限和篡改绑定', async t => {
  const f = await fixture(t, true);
  const text = '交周报';
  const minutes = { brief: '', decisions: [], todos: [
    { ...todo(text), id: 'wang', owner: '小王', due: '2026-12-18', atMs: 20 },
    { ...todo(text), id: 'li', owner: '小李', due: '2026-12-17', atMs: 10 },
    { ...todo('提测'), owner: '小王', due: '2026-12-16' },
  ] };
  const summary = '## 待办\n- [ ] 交周报（负责人：小李；期限：2026-12-17）\n- [ ] 交周报（负责人：小王；期限：2026-12-18）';
  assert.equal((await save(f, minutes, summary)).ok, true);
  const byId = await makeCard(f, [
    { id: 'li', text, done: false }, { id: 'local', meetingTodoId: 'wang', text, done: false },
    { id: 'test', text: '提测', owner: '小王', due: '2026-12-16', done: false },
  ]);
  const ambiguous = await makeCard(f, [
    { id: 'a', text, done: false }, { id: 'b', text, done: false },
    { id: 'c', text: '提测', owner: '小李', due: '2026-12-16', done: false },
    { id: 'd', text: '提测', owner: '小王', due: '2026-12-17', done: false },
    { id: 'e', text: '提测', done: false },
    { id: 'f', text: '提测', todoId: 'missing', owner: '小王', due: '2026-12-16', done: false },
  ]);
  const byTime = await makeCard(f, [{ id: 'g', text, atMs: 20, owner: '小王', due: '2026-12-18', done: false }]);
  assert.equal((await f.request(op, { meetingId, index: 0, todoId: 'wang', done: true })).ok, true);
  assert.equal((await f.request(op, { meetingId, index: 2, done: true })).ok, true);
  assert.deepEqual(checked(await readCard(f, byId.id)), [false, true, true]);
  assert.deepEqual(checked(await readCard(f, byTime.id)), [true]);
  assert.deepEqual(await readCard(f, ambiguous.id), ambiguous);
  assert.match(f.memory(), /\[x\] 交周报（负责人：小王/);
  assert.match(f.memory(), /\[ \] 交周报（负责人：小李/);
  for (const row of ambiguous.data.record.displayProps.items) row.done = true;
  await f.card('patch', { id: ambiguous.id, data: ambiguous.data });
  assert.deepEqual(f.read().map(item => item.done), [true, false, true]);
  const current = await readCard(f, byId.id);
  const row = current.data.record.displayProps.items[1];
  row.meetingTodoId = 'li';
  row.done = false;
  await f.card('patch', { id: current.id, data: current.data });
  assert.deepEqual(f.read().map(item => item.done), [true, false, true]);
});

test('反向多项勾选只写来源卡一次，保存重排旧草稿和纯正文仍保留最新状态并同步其余卡', async t => {
  const f = await fixture(t, true);
  const minutes = f.store.getMeeting(meetingId).minutes;
  const items = minutes.todos.map(({ text }, i) => ({ id: 'row' + i, text, done: false }));
  const source = await makeCard(f, items);
  const sibling = await makeCard(f, items);
  const third = await makeCard(f, items);
  for (const row of source.data.record.displayProps.items) row.done = true;
  const { card } = await f.card('patch', { id: source.id, expectedVersion: source.version, data: source.data });
  assert.equal((await readCard(f, source.id)).version, card.version);
  for (const { id } of [sibling, third]) assert.deepEqual(checked(await readCard(f, id)), [true, true]);
  const late = await makeCard(f, items);
  minutes.todos.reverse();
  const result = await save(f, minutes);
  assert.equal(result.ok, true);
  assert.deepEqual(result.payload.meeting.minutes.todos.map(row => [row.text, row.done]), [['检查发票', true], ['确认交付', true]]);
  assert.equal(Object.hasOwn(result.payload.meeting.minutes, 'toggledIndexes'), false);
  assert.deepEqual(checked(await readCard(f, late.id)), [true, true]);
  assert.equal((await save(f, undefined)).ok, true);
  assert.deepEqual(f.read().map(item => item.done), [true, true]);
  assert.match(f.memory(), /\[x\] 确认交付\n- \[x\] 检查发票/);
  const stale = f.store.getMeeting(meetingId);
  await f.request(op, { meetingId, index: 1, done: false });
  assert.equal((await save(f, stale.minutes, stale.summaryMd)).error?.code, 'CONFLICT');
  assert.deepEqual(f.read().map(item => item.done), [true, false]);
  assert.deepEqual(checked(await readCard(f, third.id)), [false, true]);
  const conflict = await save(f, { ...minutes, todos: [] });
  assert.equal(conflict.error.code, 'CONFLICT');
  assert.deepEqual(f.read().map(item => item.done), [true, false]);
});

test('同步途中一项已过期仍处理后续卡片，重复行不按顺序猜', async t => {
  const f = await fixture(t, true);
  const items = f.read().map(({ text }, i) => ({ id: 'row' + i, text, done: false }));
  const duplicate = await makeCard(f, [items[1], { ...items[1], id: 'other' }]);
  const first = await makeCard(f, [items[0]]);
  const second = await makeCard(f, [items[1]]);
  const snapshot = f.read();
  snapshot.forEach(item => { item.done = true; });
  const patches = [];
  const call = async (method, p) => method === 'vivic.space.cards.list' ?
    { cards: [first, second, duplicate] } : patches.push(p);
  await f.request(op, { meetingId, index: 1, done: true });
  await f.home.syncMeetingCards(call, meetingId, snapshot);
  assert.deepEqual(patches.map(p => p.id), [second.id]);
  assert.deepEqual(checked(await readCard(f, duplicate.id)), [false, false]);
});

test('同文同负责人待办按编号跨重排保存，旧手机漏传编号时用时间定位，歧义拒写', async t => {
  const f = await fixture(t, true);
  const first = { ...todo('发版'), id: 'first', atMs: 100 };
  const second = { ...todo('发版'), id: 'second', atMs: 200 };
  const minutes = { brief: '', decisions: [], todos: [first, second] };
  const summary = '## 待办\n- [ ] 发版\n- [ ] 发版';
  assert.equal((await save(f, minutes, summary)).ok, true);
  const linked = await makeCard(f, [second, first].map(({ id, text, done }) => ({ id, text, done })));
  assert.equal((await f.request(op, { meetingId, index: 0, todoId: 'first', expectedText: '发版', done: true })).ok, true);
  assert.deepEqual(checked(await readCard(f, linked.id)), [false, true]);
  const legacy = { ...minutes, todos: [second, first].map(({ id, ...row }) => row) };
  assert.equal((await save(f, legacy, summary)).ok, true);
  assert.deepEqual(f.read().map(row => [row.id, row.done]), [['second', false], ['first', true]]);
  const ambiguous = { ...minutes, todos: [todo('发版'), todo('发版')] };
  assert.equal((await save(f, ambiguous, summary)).error.code, 'CONFLICT');
  assert.deepEqual(f.read().map(row => row.done), [false, true]);
});

test('已保存的完成状态遇到整份过期草稿保持完成，保存新勾选时卡片同时更新', async t => {
  const f = await fixture(t, true);
  const minutes = f.store.getMeeting(meetingId).minutes;
  const linked = await makeCard(f, minutes.todos.map((row, index) => ({ id: 'r' + index, text: row.text, done: false })));
  const edited = structuredClone(minutes);
  edited.todos[0].done = true;
  assert.equal((await save(f, edited)).ok, true);
  assert.deepEqual(checked(await readCard(f, linked.id)), [true, false]);
  assert.equal((await save(f, minutes)).ok, true);
  assert.deepEqual(f.read().map(row => row.done), [true, false]);
  assert.deepEqual(checked(await readCard(f, linked.id)), [true, false]);
  assert.match(f.memory(), /\[x\] 确认交付/);
});
