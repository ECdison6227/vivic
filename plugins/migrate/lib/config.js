import { isDeepStrictEqual } from 'node:util';
import { digest, fail } from './files.js';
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
  pricing: '自定义计价',
  connectors: '外部连接及其凭据',
  notify: '外部通知',
  agent: '浏览器助手设置',
  push: '手机推送',
};

function assign(target, key, value, overwrite) {
  if (isDeepStrictEqual(target[key], value)) return;
  if (target[key] !== undefined && !overwrite) fail('新系统已有不同设置，请核对后选择是否覆盖。');
  target[key] = value;
}

function mutate(ctx, change, base = 'runtime') {
  const api = ctx.configRuntime ?? ctx.runtime?.config;
  if (!api?.mutateConfigFile) fail('无法打开 OpenClaw 配置。');
  return api.mutateConfigFile({ base, afterWrite: { mode: 'auto' }, mutate: change });
}

function conflict(ctx, ...pairs) {
  if (
    !ctx.overwrite &&
    pairs.some(([current, wanted]) => current !== undefined && !isDeepStrictEqual(current, wanted))
  )
    return { status: 'conflict', reason: '新系统已有不同的设置，请核对后选择是否覆盖。' };
  return {};
}
function authorizedEndpoint(model) {
  try {
    const url = new URL(model.baseUrl);
    return (
      ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash
    );
  } catch {
    return false;
  }
}

function primary(setting) {
  return typeof setting === 'string' ? setting : setting?.primary;
}

// The host inherits the primary and the fallback list independently.
function modelSetting(config, agentId, key, explicit) {
  const entries = config.agents?.entries;
  const sameAgent = (id) => id.toLowerCase() === agentId?.toLowerCase();
  const agentKey = Object.keys(entries ?? {}).find(sameAgent);
  const entry = agentKey !== undefined ? entries[agentKey] : config.agents?.list?.find((e) => sameAgent(e.id));
  const agentOwned = explicit || entry?.[key] !== undefined;
  return {
    agentOwned,
    owner: agentOwned ? entry : config.agents?.defaults,
    current: primary(entry?.[key]) ?? primary(config.agents?.defaults?.[key]),
  };
}

function modelOwner(draft, id, setting) {
  if (setting.owner) return setting.owner;
  draft.agents ??= {};
  if (!setting.agentOwned) return (draft.agents.defaults ??= {});
  const owner = {};
  draft.agents.entries = { ...draft.agents.entries, [id]: owner };
  return owner;
}

function chooseModel(draft, ctx, slot, ref, agentSdk, plannedAgentId) {
  const { resolveDefaultAgentId, resolveAgentEffectiveModelPrimary, setAgentEffectiveModelPrimary } =
    agentSdk;
  const id = ctx.targetAgentId ?? plannedAgentId ?? resolveDefaultAgentId(draft);
  if (slot === 'chat') {
    const current = resolveAgentEffectiveModelPrimary(draft, id);
    if (current && current !== ref && !ctx.overwrite)
      fail('新系统已选择其他对话模型。请核对后选择是否覆盖。');
    setAgentEffectiveModelPrimary(draft, id, ref, { forceAgent: Boolean(ctx.targetAgentId) });
  } else {
    const setting = modelSetting(draft, id, 'utilityModel', Boolean(ctx.targetAgentId));
    if (setting.current !== undefined && setting.current !== ref && !ctx.overwrite)
      fail('新系统已选择其他后台模型。请核对后选择是否覆盖。');
    const owner = modelOwner(draft, id, setting);
    if (typeof owner.utilityModel === 'object' && owner.utilityModel !== null)
      assign(owner.utilityModel, 'primary', ref, ctx.overwrite);
    else assign(owner, 'utilityModel', ref, ctx.overwrite);
  }
}

async function storeSecret(ctx, targets, provider, key, expected, slot, ref) {
  const { updateAuthProfileStoreWithLock, applyAuthProfileConfig } =
    await import('openclaw/plugin-sdk/provider-auth');
  const profileId = provider + ':vivicloud';
  const agentSdk = await import('openclaw/plugin-sdk/agent-runtime');
  const api = ctx.configRuntime ?? ctx.runtime?.config;
  function checkTarget(draft) {
    const route = draft.models?.providers?.[provider];
    if (
      !route ||
      route.baseUrl !== expected.baseUrl ||
      !route.models?.some((m) => m.id === expected.models[0].id) ||
      route.models.some((m) => m.baseUrl && m.baseUrl !== expected.baseUrl)
    )
      fail('模型服务地址尚未迁入或已变更，密钥仍保留在备份中。');
    const p = draft.auth?.profiles?.[profileId];
    if (p && (p.provider !== provider || p.mode !== 'api_key')) fail('目标中已有不同的模型凭据设置。');
  }
  checkTarget(api?.current?.() ?? ctx.config);
  const store = await updateAuthProfileStoreWithLock({
    agentDir: targets.agentDir,
    stateDir: ctx.stateDir,
    updater(fresh) {
      const old = fresh.profiles[profileId];
      if (old?.key === key && old.type === 'api_key' && old.provider === provider) return false;
      if (old && !ctx.overwrite) fail('该模型已有不同密钥，已保留现有凭据。');
      fresh.profiles[profileId] = { type: 'api_key', provider, key, displayName: '旧版 Vivic' };
      return true;
    },
  });
  if (store?.profiles[profileId]?.key !== key) fail('模型密钥未写入，请重试。');
  await mutate(ctx, (draft) => {
    checkTarget(draft);
    Object.assign(
      draft,
      applyAuthProfileConfig(draft, { profileId, provider, mode: 'api_key', preferProfileFirst: false }),
    );
    chooseModel(draft, ctx, slot, ref, agentSdk, targets.agentId);
  });
  return true;
}

// A provider can serve several active models. Preserve its connection settings
// and every previously configured model when adding a newly seen model id.
function mergeRoute(route, definition) {
  if (!route) return definition;
  if (route.baseUrl !== definition.baseUrl || (route.api && route.api !== definition.api) || !Array.isArray(route.models))
    fail('目标模型服务的连接设置不同，请在新系统手动核对地址和型号。');
  if (route.models.some((m) => m.id === definition.models[0].id)) return route;
  return { ...route, models: [...route.models, ...definition.models] };
}

export function rememberModel(done, slot, ref, revision) {
  const slots = (done.modelSlots ??= {});
  const record = (slots[slot] ??= { ref, catalog: {} });
  record.catalog[ref] ??= revision;
}

export function configJobs(add, { config }, ctx, targets, done = {}) {
  const unmappedPrices = new Set(Object.keys(config.pricing ?? {}));
  const defaults = ctx.config.agents?.defaults;
  const pending = Object.keys(config)
    .filter((key) => !['timezone', 'models', 'pricing'].includes(key))
    .map((key) => (Object.hasOwn(labels, key) ? labels[key] : key));
  if (validZone(config.timezone))
    add(
      'config-timezone',
      'config',
      '用户时区：' + config.timezone,
      config.timezone,
      1,
      async () => {
        await mutate(ctx, (draft) => {
          draft.agents ??= {};
          assign((draft.agents.defaults ??= {}), 'userTimezone', config.timezone, ctx.overwrite);
        });
        return true;
      },
      conflict(ctx, [defaults?.userTimezone, config.timezone]),
    );
  else if (config.timezone) pending.push('无法识别的时区');
  const slots = new Set([...Object.keys(config.models ?? {}), ...['chat', 'background'].filter((s) =>
    done.modelSlots?.[s] || done['config-' + s] || done['secret-' + s])]);
  for (const slot of slots) {
    const model = config.models?.[slot];
    const prior = done.modelSlots?.[slot];
    const unknown = !prior && Boolean(done['config-' + slot] || done['secret-' + slot]);
    const label = slot === 'chat' ? '对话模型' : '后台模型';
    const changeNote = (change) => `旧版有变动，未同步：${label}（${change}）。请在新系统的模型设置中核对并手动选择。`;
    if ((prior || unknown) && !model) {
      add('config-' + slot, 'config', changeNote((prior?.ref ?? label) + ' 已从旧版移除'), null, 0);
      continue;
    }
    if (!model || !['chat', 'background'].includes(slot)) {
      pending.push('模型设置 ' + slot);
      continue;
    }
    let provider, definition, ref;
    if (
      model.provider === 'openai-compatible' &&
      authorizedEndpoint(model) &&
      typeof model.model === 'string' &&
      model.model.trim()
    ) {
      const baseUrl = model.baseUrl.replace(/\/+$/, '');
      provider = 'vivic-' + slot + '-' + digest(baseUrl).slice(0, 12);
      ref = provider + '/' + model.model;
      definition = {
        api: 'openai-completions',
        baseUrl,
        models: [
          {
            id: model.model,
            name: model.model,
            ...(typeof model.vision === 'boolean' && { input: model.vision ? ['text', 'image'] : ['text'] }),
          },
        ],
      };
      const price = config.pricing?.[model.model];
      if (
        price &&
        (price.currency ?? 'USD') === 'USD' &&
        [price.input, price.output, price.cached_input ?? price.input].every(
          (value) => Number.isFinite(value) && value >= 0,
        )
      ) {
        definition.models[0].cost = {
          input: price.input,
          output: price.output,
          cacheRead: price.cached_input ?? price.input,
        };
        unmappedPrices.delete(model.model);
      }
      for (const field of Object.keys(model).filter(
        (k) => !['provider', 'apiKey', 'preset', 'model', 'baseUrl', 'vision'].includes(k),
      ))
        pending.push(label + '.' + field);
    } else if (model.provider === 'codex-cli') {
      ref = 'openai/' + (model.model || 'gpt-6-astra');
      pending.push(label + '的 Codex 登录状态（请在新系统登录）');
      for (const field of Object.keys(model).filter((k) => !['provider', 'model'].includes(k)))
        pending.push(label + '.' + field);
    } else {
      if (prior || unknown) add('config-' + slot, 'config', changeNote('旧版服务已变更，当前格式仅备份'), null, 0);
      pending.push(
        label +
          (model.provider === 'grok-cli'
            ? '的 Grok 命令行订阅（请在新系统连接 Grok Build）'
            : '的服务和凭据（格式无法直接对应）'),
      );
      continue;
    }
    const key = slot === 'chat' ? 'model' : 'utilityModel';
    const id = ctx.targetAgentId ?? targets.agentId;
    const setting = modelSetting(ctx.config, id, key, Boolean(ctx.targetAgentId));
    const selection = [setting.current, ref];
    const runtimeChoice = [setting.owner?.models?.[ref]?.agentRuntime, { id: 'codex' }];
    const hasKey = typeof model.apiKey === 'string' && Boolean(model.apiKey.trim());
    const route = ctx.config.models?.providers?.[provider];
    const revision = digest([definition, ref]);
    const previous = prior?.catalog[ref];
    const switched = prior && prior.ref !== ref;
    const modified = previous && previous !== revision;
    const note = unknown ? label + '的旧回执无法核实原型号，仅备份。请在新系统核对并手动选择。' :
      switched ? changeNote(prior.ref + ' → ' + ref) : modified ? changeNote(ref + ' 的服务设置已修改') : '';
    const addDefinition = !unknown && !previous && (!switched || definition);
    const routeConflict = definition && route &&
      (route.baseUrl !== definition.baseUrl || (route.api && route.api !== definition.api) || !Array.isArray(route.models));
    const options = routeConflict
      ? { status: 'conflict', reason: '目标模型服务的连接设置不同，请先在新系统手动核对。' + (note ? '\n' + note : '') }
      : !definition ? conflict(ctx, selection, runtimeChoice) : {};
    add(
      'config-' + slot, 'config',
      label + ' 1 个（' + (model.model || 'gpt-6-astra') + '）' +
        (definition ? (ctx.includeSecrets && hasKey && !note ? '，密钥迁入成功后才切换模型' : '，仅导入服务设置，保留当前模型') : '') +
        (note ? '\n' + note : ''),
      [definition, ref], addDefinition,
      async () => {
        // The host's mutation callback is synchronous. Load the SDK beforehand.
        const agentSdk = await import('openclaw/plugin-sdk/agent-runtime');
        await mutate(ctx, (draft) => {
          if (definition) {
            draft.models ??= {};
            const providers = (draft.models.providers ??= {});
            providers[provider] = mergeRoute(providers[provider], definition);
          }
          if (model.provider === 'codex-cli') {
            const owner = modelOwner(draft, id, modelSetting(draft, id, key, Boolean(ctx.targetAgentId)));
            const entry = ((owner.models ??= {})[ref] ??= {});
            assign(entry, 'agentRuntime', { id: 'codex' }, ctx.overwrite);
          }
          if (!definition) chooseModel(draft, ctx, slot, ref, agentSdk, id);
        }, definition ? 'source' : 'runtime');
        rememberModel(done, slot, ref, revision);
        return true;
      },
      { modelRef: ref, details: { modelChange: Boolean(addDefinition && !definition &&
          (selection[0] !== ref || !isDeepStrictEqual(...runtimeChoice))) }, ...(addDefinition && options) },
    );
    const secretId = 'secret-' + slot;
    if (definition && hasKey) {
      const secretData = [provider, definition, model.apiKey, ref];
      const secretChanged = done[secretId] && done[secretId] !== digest(secretData);
      const skip = note || (secretChanged ? changeNote('模型凭据或服务设置已修改') : '');
      const eligible = !skip && !done[secretId] && ctx.includeSecrets;
      add(secretId, 'secret',
        skip || label + '的密钥 1 个，写入成功后切换' + label,
        secretData, eligible,
        async () => {
          await storeSecret(ctx, targets, provider, model.apiKey, definition, slot, ref);
          rememberModel(done, slot, ref, revision);
          return true;
        },
        { modelRef: ref, sensitive: true, details: { modelChange: Boolean(eligible && selection[0] !== ref) },
          ...(eligible && conflict(ctx, selection)),
          ...(!eligible && { reason: skip || (done[secretId] ? '此凭据已导入。' : '模型密钥需要单独确认。') }) },
      );
    } else if (done[secretId]) {
      add(secretId, 'secret', changeNote('旧版凭据已移除或更换服务'), null, 0, undefined, { sensitive: true });
    }
  }
  if (unmappedPrices.size)
    pending.push('未对应到可迁模型的美元价格或其他币种价格 ' + unmappedPrices.size + ' 条');
  if (pending.length) add('manual-config', 'manual', '未迁移的设置：' + pending.join('、'), null, 0);
}
