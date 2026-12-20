import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const HIDDEN = new Set(['a2a']);

const definitions = [
  {
    id: 'home', name: '家庭设备', description: '已配对手机、电视和家庭局域网设备', iconKey: 'home',
    enabled: true, isChannel: true, requiresConfirm: false,
    ready: ({ config }) => {
      const pairedDeviceId = config?.pairedDeviceId || config?.plugins?.entries?.['vivic-home']?.config?.pairedDeviceId;
      return typeof pairedDeviceId === 'string' && pairedDeviceId.length > 0;
    },
  },
  {
    id: 'maps', name: '地图与出行', description: '地点搜索、天气和出行路线', iconKey: 'map',
    enabled: true, isChannel: false, requiresConfirm: false,
    ready: ({ pluginEntries }) => pluginEntries?.['vivic-maps']?.enabled !== false,
  },
  {
    id: 'space', name: '空间与卡片', description: '会话卡片、首页面板和大屏空间', iconKey: 'layout-grid',
    enabled: true, isChannel: true, requiresConfirm: false,
    ready: ({ pluginEntries }) => pluginEntries?.['vivic-space']?.enabled !== false,
  },
  {
    id: 'voice', name: '实时语音', description: '实时语音通话和音色偏好', iconKey: 'audio-lines',
    enabled: true, isChannel: true, requiresConfirm: false,
    ready: ({ pluginEntries }) => pluginEntries?.['vivic-voice']?.enabled !== false,
  },
  {
    id: '1password', name: '1Password', description: '经主人确认后使用本机 1Password CLI', iconKey: 'key-round',
    enabled: true, isChannel: false, requiresConfirm: true, sensitive: true,
    ready: ({ pluginEntries }) => pluginEntries?.['1password']?.enabled === true,
    probe: async ({ commandProbe }) => commandProbe('op'),
  },
];

export function createConnectorCatalog({ config = {}, commandProbe } = {}) {
  const probe = commandProbe ?? (async command => {
    try {
      await execFileAsync('/usr/bin/which', [command], { timeout: 1000, windowsHide: true });
      return true;
    } catch { return false; }
  });
  const pluginEntries = config.plugins?.entries;
  return { config, pluginEntries, commandProbe: probe };
}

export async function listConnectors(context = {}) {
  const resolved = createConnectorCatalog(context);
  const connectors = [];
  for (const definition of definitions) {
    if (HIDDEN.has(definition.id)) continue;
    let ready = false;
    try {
      ready = definition.ready ? definition.ready(resolved) === true : await definition.probe(resolved) === true;
    } catch { ready = false; }
    // 探针未通过则彻底隐藏（仅当系统存在 op CLI 才显示 1password）。
    if (ready && definition.probe) {
      try { ready = await definition.probe(resolved) === true; } catch { ready = false; }
    }
    if (!ready || definition.enabled === false) continue;
    connectors.push({
      id: definition.id,
      name: definition.name,
      description: definition.description,
      iconKey: definition.iconKey,
      enabled: true,
      status: 'ready',
      requiresConfirm: definition.requiresConfirm,
      isChannel: definition.isChannel,
      ...(definition.sensitive ? { sensitive: true } : {}),
    });
  }
  return { ok: true, connectors };
}
