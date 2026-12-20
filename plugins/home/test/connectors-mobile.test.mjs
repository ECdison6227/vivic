import test from 'node:test';
import assert from 'node:assert/strict';
import { listConnectors } from '../lib/connectors-mobile.js';

test('connectors.list：服务端白名单，a2a 彻底隐藏，1password 仅 op CLI 就绪才显示', async () => {
  const commandProbe = async command => command === 'op';
  const result = await listConnectors({
    config: { pairedDeviceId: 'd'.repeat(64), plugins: { entries: { '1password': { enabled: true } } } },
    commandProbe,
  });
  assert.equal(result.ok, true);
  const ids = result.connectors.map(c => c.id);
  assert.ok(!ids.includes('a2a'));
  // 1password 探针通过，显示为敏感 + 需确认。
  const op = result.connectors.find(c => c.id === '1password');
  assert.ok(op);
  assert.equal(op.requiresConfirm, true);
  assert.equal(op.sensitive, true);
  assert.equal(op.status, 'ready');
  // 字段契约。
  for (const c of result.connectors) {
    for (const key of ['id', 'name', 'description', 'iconKey', 'enabled', 'status', 'requiresConfirm', 'isChannel']) {
      assert.ok(key in c, key);
    }
  }
});

test('connectors.list：op CLI 缺失时 1password 与 a2a 均不显示', async () => {
  const result = await listConnectors({
    config: { pairedDeviceId: 'd'.repeat(64), plugins: { entries: { '1password': { enabled: true } } } },
    commandProbe: async () => false,
  });
  const ids = result.connectors.map(c => c.id);
  assert.ok(!ids.includes('1password'));
  assert.ok(!ids.includes('a2a'));
});

test('connectors.list：无命令探针时回退 which，1password 隐藏、其余插件项按 entries 就绪', async () => {
  const result = await listConnectors({ config: { plugins: { entries: { 'vivic-maps': { enabled: true } } } } });
  const ids = result.connectors.map(c => c.id);
  // 家庭设备需要 pairedDeviceId，这里未配置故隐藏；maps 默认就绪。
  assert.ok(!ids.includes('1password'));
  assert.ok(!ids.includes('a2a'));
  assert.ok(ids.includes('maps'));
});
