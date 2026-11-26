import { fail } from './files.js';
import { validZone } from './workspace.js';

const labels = {
  name: '手机配对时显示的名称',
  host: '旧服务监听地址',
  port: '旧服务端口',
  rdvUrl: '旧配对服务',
  connections: '手机连接方式',
  grokBin: 'Grok 程序位置',
  moss: '语音服务',
  stt: '语音识别',
  tts: '语音合成',
  images: '图像生成服务',
  proxy: '旧程序代理',
  connectors: '外部连接及其凭据',
  notify: '外部通知',
  agent: '浏览器助手设置',
  push: '手机推送',
};

function serviceName(model) {
  if (model.provider === 'codex-cli') return 'Codex CLI';
  if (model.provider === 'grok-cli') return 'Grok CLI';
  // Endpoint paths, user information and query parameters can contain credentials.
  if (typeof model.baseUrl === 'string' && URL.canParse(model.baseUrl)) {
    const url = new URL(model.baseUrl);
    if (['http:', 'https:'].includes(url.protocol)) return url.host;
  }
  return model.provider === 'openai-compatible' ? 'OpenAI 兼容服务' : '未知服务';
}

export function configJobs(add, { config }, ctx) {
  const services = new Set();
  for (const model of Object.values(config.models ?? {})) {
    if (!model || typeof model !== 'object') continue;
    const name = typeof model.model === 'string' ? model.model.trim() : '';
    services.add(serviceName(model) + '（' + (name || '未指定型号') + '）');
  }
  add('manual-models', 'manual',
    '模型设置不搬，请在安装向导里重新选择模型；旧版的服务地址和型号如下：' +
      ([...services].join('、') || '未配置'), [...services], 0, undefined,
    { details: { requiresSourceBackup: Boolean(config.models || config.pricing) } });

  const pending = Object.keys(config)
    .filter((key) => !['timezone', 'models', 'pricing'].includes(key))
    .map((key) => Object.hasOwn(labels, key) ? labels[key] : key);
  const zone = config.timezone;
  if (validZone(zone)) {
    const conflicts = (current) => !ctx.overwrite && current !== undefined && current !== zone;
    const reason = '新系统已有不同的时区，请核对后选择是否覆盖。';
    add('config-timezone', 'config', '用户时区：' + zone, zone, 1, async () => {
      const api = ctx.configRuntime ?? ctx.runtime?.config;
      if (!api?.mutateConfigFile) fail('无法打开 OpenClaw 配置。');
      await api.mutateConfigFile({ base: 'source', afterWrite: { mode: 'auto' }, mutate(draft) {
        draft.agents ??= {};
        const defaults = (draft.agents.defaults ??= {});
        if (conflicts(defaults.userTimezone)) fail(reason);
        defaults.userTimezone = zone;
      } });
      return true;
    }, conflicts(ctx.config.agents?.defaults?.userTimezone) ? { status: 'conflict', reason } : {});
  } else if (zone) pending.push('无法识别的时区');
  if (pending.length) add('manual-config', 'manual', '未迁移的设置：' + pending.join('、'), null, 0);
}
