import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { registerHome } from '../index.js';
import { readDeviceContext as voice } from '../../voice/src/device-context.js';
import { readDeviceContext as replies } from '../../replies/lib/device-context.js';

const precise = { precision: 'precise', city: '杭州', district: '西湖区', street: '测试路一号',
  lat: 30.26533, lon: 120.15371, accuracyM: 8, localTime: '周六 14:15', timeZone: 'Asia/Shanghai',
  todaySchedule: ['15:00 见面'], topTodos: ['取件'] };
const phone = 'a'.repeat(64);

function fixture(t) {
  const root = mkdtempSync(join(import.meta.dirname, '.context-'));
  const file = join(root, 'vivic-device-context.json');
  const logs = [];
  const logger = Object.fromEntries(['info', 'warn', 'debug', 'trace', 'error', 'log'].map(key => {
    const log = (...args) => logs.push(args);
    t.mock.method(console, key, log);
    return [key, log];
  }));
  let service, handler;
  registerHome({
    config: {}, logger, pluginConfig: { pairedDeviceId: phone, push: { fcm: { serviceAccountPath: join(root, 'none') } } },
    runtime: { state: { resolveStateDir: () => root } },
    on() {}, registerNodeInvokePolicy() {},
    registerService(s) { service = s; },
    registerGatewayMethod(name, fn, options) {
      if (name === 'vivic.context.update') {
        assert.equal(options.scope, 'operator.write');
        handler = fn;
      }
    },
  });
  service.start({});
  t.after(async () => { await service.stop(); rmSync(root, { recursive: true, force: true }); });
  async function update(params, id = phone) {
    const client = { connId: 'connection', connect: { role: 'operator', device: { id } },
      internal: { authenticatedOperator: true } };
    let response;
    await handler({ params, client, respond(ok, value, error) { response = ok ? value : { error }; } });
    return response;
  }
  return { update, logs, root, file, read: () => JSON.parse(readFileSync(file, 'utf8')) };
}

test('仅主人能写实况，原子替换为 0600，静默去除多余位置，不进日志', async t => {
  const { update, logs, root, file, read } = fixture(t);
  assert.equal((await update(precise, 'b'.repeat(64))).error.code, 'FORBIDDEN');
  assert.equal(existsSync(file), false);
  const first = await update(precise);
  assert.deepEqual(first, { ok: true, updatedAtMs: read().updatedAtMs });
  assert.ok(Number.isSafeInteger(first.updatedAtMs));
  assert.deepEqual(read(), { ...precise, updatedAtMs: first.updatedAtMs });
  const stat = statSync(file);
  assert.equal(stat.mode & 0o777, 0o600);
  assert.equal(voice(root), replies(root));
  for (const item of ['当前手机实况', '杭州', '测试路一号', '30.26533', '120.15371', '15:00 见面', '取件'])
    assert.ok(voice(root).includes(item));
  await update({ ...precise, precision: 'city' });
  assert.notEqual(statSync(file).ino, stat.ino);
  assert.equal(read().city, precise.city);
  for (const key of ['lat', 'lon', 'street', 'accuracyM']) assert.ok(!(key in read()));
  const { updatedAtMs } = await update({ ...precise, precision: 'off' });
  const { localTime, timeZone, todaySchedule, topTodos } = precise;
  assert.deepEqual(read(), { updatedAtMs, precision: 'off', localTime, timeZone, todaySchedule, topTodos });
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(root).filter(name => name.startsWith('vivic-device-context')), ['vivic-device-context.json']);
  assert.doesNotMatch(voice(root) + replies(root) + JSON.stringify(logs), /杭州|西湖区|测试路一号|30\.26533|120\.15371/);
});

test('非法字段、类型、范围或长度不覆盖上次实况', async t => {
  const { update, read } = fixture(t);
  await update(precise);
  const saved = read();
  for (const p of [{}, null, [], { precision: 'gps' }, ...[
    { updatedAtMs: 1 }, { url: 'x' }, { city: 12 }, { district: '字'.repeat(61) }, { street: '字'.repeat(121) },
    { localTime: '字'.repeat(65) }, { timeZone: null }, { lat: -91 }, { lon: 181 }, { lat: '30.5' }, { lat: NaN },
    { accuracyM: 50001 }, { accuracyM: -1 }, { todaySchedule: [1] }, { topTodos: '取件' },
    { topTodos: ['字'.repeat(81)] }, { todaySchedule: Array(6).fill('事') },
  ].map(extra => ({ ...precise, ...extra }))]) {
    assert.equal((await update(p)).error.code, 'INVALID_REQUEST');
    assert.deepEqual(read(), saved);
  }
});

test('语音与对话独立读取，忽略过期、未来时间、越权位置、损坏和缺失文件', t => {
  const { root, file } = fixture(t);
  for (const read of [voice, replies]) assert.equal(read(root), '');
  for (const value of ['{', JSON.stringify({ ...precise, updatedAtMs: Date.now() - 21600000 }),
    JSON.stringify({ ...precise, updatedAtMs: Date.now() + 60000 }), JSON.stringify(precise)]) {
    writeFileSync(file, value);
    assert.equal(replies(root), '');
    assert.equal(voice(root), '');
  }
  writeFileSync(file, JSON.stringify({ ...precise, updatedAtMs: Date.now(), precision: 'off' }));
  for (const read of [voice, replies]) {
    assert.doesNotMatch(read(root), /杭州|西湖区|测试路一号|30\.26533|120\.15371/);
    assert.match(read(root), /周六 14:15/);
  }
});
