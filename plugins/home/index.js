import { join } from 'node:path';
import { definePluginEntry, buildJsonPluginConfigSchema } from 'openclaw/plugin-sdk/plugin-entry';
import { resolveGatewayPort } from 'openclaw/plugin-sdk/gateway-config-runtime';
import { callGatewayFromCli } from 'openclaw/plugin-sdk/gateway-runtime';
import { dispatchGatewayMethod } from 'openclaw/plugin-sdk/gateway-method-runtime';
import manifest from './openclaw.plugin.json' with { type: 'json' };
import { BrowserVisionGuide, createOpenAiVisionProvider, resolveVisionLlmConfig } from './lib/browser-vision-guide.js';
import { readConfig } from './lib/config.js';
import { TvPairing, lanEndpoints } from './lib/devices.js';
import { openFcm } from './lib/fcm.js';
import { HomeGateway, registerMethods } from './lib/gateway.js';
import { meetingAsrKey } from './lib/live-bailian-asr.js';
import { MeetingService, resolveMeetingLlmConfig } from './lib/meetings.js';
import { HomeNodes } from './lib/node-policy.js';
import { HomeError } from './lib/protocol.js';
import { PhonePush } from './lib/push.js';
import { registerPushTurnHooks } from './lib/push-turn.js';
import { HomeStore } from './lib/store.js';

export function registerHome(api, rpc = callGatewayFromCli, endpoints = lanEndpoints, dispatch = dispatchGatewayMethod, meetingOptions = {}) {
  let home, cleaned = false;
  const cleanupStaleOnce = () => {
    if (cleaned || !home) return;
    cleaned = true;
    return home.files.cleanupStale();
  };
  const nodes = new HomeNodes();
  nodes.register(api);
  registerPushTurnHooks(api,() => home?.push);
  api.on('gateway_start', cleanupStaleOnce);
  registerMethods(api, () => home, dispatch);
  const timerTool = {
    name: 'vivic_set_timer',
    label: '手机系统倒计时',
    description: '在主人手机上直接启动系统时钟倒计时（到点由手机系统闹钟响铃，息屏和杀后台也能响）。适合“3分钟后提醒我”“定一个10分钟倒计时”等短时倒计时；不要用 shell/exec 或 sleep。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['seconds'],
      properties: {
        seconds: { type: 'integer', minimum: 1, maximum: 86400, description: '倒计时时长（秒），1 到 86400 之间的整数，例如 3 分钟传 180' },
        label: { type: 'string', maxLength: 60, description: '可选的倒计时名称，例如「煮面」「拿快递」' },
      },
    },
    async execute(_callId, input) {
      try {
        if (!home) throw new HomeError('UNAVAILABLE', '家庭设备服务尚未启动，暂时无法设置手机倒计时');
        const details = await home.setPhoneTimer(input);
        return { content: [{ type: 'text', text: JSON.stringify(details) }], details };
      } catch (err) {
        if (!(err instanceof HomeError)) api.logger?.warn('手机倒计时工具调用异常');
        const error = err instanceof HomeError ? err : new HomeError('UNAVAILABLE', '暂时无法在手机上启动系统倒计时');
        const details = { ok: false, code: error.code, error: error.message };
        return { isError: true, content: [{ type: 'text', text: error.message }], details };
      }
    },
  };
  api.registerTool?.(context => context.senderIsOwner === true ? timerTool : null, { name: timerTool.name });
  const alarmTool = {
    name: 'vivic_set_alarm',
    label: '手机系统闹钟',
    description: '在主人手机上直接创建系统时钟闹钟（按 24 小时制小时和分钟，到点由手机系统闹钟响铃，息屏和杀后台也能响）。适合“明早 7:30 叫我起床”“定一个下午 3 点开会闹钟”或用户确认要加系统闹钟的重要事项；不要用 shell/exec。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['hour', 'minutes'],
      properties: {
        hour: { type: 'integer', minimum: 0, maximum: 23, description: '闹钟小时（24 小时制，0 到 23）' },
        minutes: { type: 'integer', minimum: 0, maximum: 59, description: '闹钟分钟（0 到 59）' },
        label: { type: 'string', maxLength: 60, description: '可选的闹钟名称，例如「开会」「吃药」「赶高铁」' },
        days: {
          type: 'array',
          minItems: 1,
          maxItems: 7,
          uniqueItems: true,
          items: { type: 'integer', minimum: 1, maximum: 7 },
          description: '可选的重复星期（1=周一 … 7=周日）；单次闹钟不要传',
        },
      },
    },
    async execute(_callId, input) {
      try {
        if (!home) throw new HomeError('UNAVAILABLE', '家庭设备服务尚未启动，暂时无法设置手机闹钟');
        const details = await home.setPhoneAlarm(input);
        return { content: [{ type: 'text', text: JSON.stringify(details) }], details };
      } catch (err) {
        if (!(err instanceof HomeError)) api.logger?.warn('手机闹钟工具调用异常');
        const error = err instanceof HomeError ? err : new HomeError('UNAVAILABLE', '暂时无法在手机上创建系统闹钟');
        const details = { ok: false, code: error.code, error: error.message };
        return { isError: true, content: [{ type: 'text', text: error.message }], details };
      }
    },
  };
  api.registerTool?.(context => context.senderIsOwner === true ? alarmTool : null, { name: alarmTool.name });
  const searchMeetingsTool = {
    name: 'vivic_search_meetings',
    label: '检索会议记忆',
    description: '在主人已确认入库的独立会议记忆里按关键词搜索或列出最近的会议纪要（不混入日常闲聊记忆，也不会读到未确认草稿）。用户问到「上次开会定了什么」「找一下某次会议的待办或结论」时调用。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: { type: 'string', maxLength: 200, description: '可选搜索词（留空则按时间倒序列出最近的会议纪要）' },
        limit: { type: 'integer', minimum: 1, maximum: 20, description: '最多返回条数，默认 8' },
      },
    },
    async execute(_callId, input = {}) {
      try {
        if (!home) throw new HomeError('UNAVAILABLE', '会议记忆服务尚未启动');
        const details = home.searchMeetingsTool(input);
        return { content: [{ type: 'text', text: JSON.stringify(details) }], details };
      } catch (err) {
        if (!(err instanceof HomeError)) api.logger?.warn('检索会议记忆工具调用异常');
        const error = err instanceof HomeError ? err : new HomeError('UNAVAILABLE', '暂时无法检索会议记忆');
        const details = { ok: false, code: error.code, error: error.message };
        return { isError: true, content: [{ type: 'text', text: error.message }], details };
      }
    },
  };
  api.registerTool?.(context => context.senderIsOwner === true ? searchMeetingsTool : null, { name: searchMeetingsTool.name });
  const getMeetingTool = {
    name: 'vivic_get_meeting',
    label: '读取会议纪要详情',
    description: '按会议编号读取一条已确认入库的会议纪要全文（可选附带完整逐字转写）。先用 vivic_search_meetings 找到编号，再用本工具读取细节。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['id'],
      properties: {
        id: { type: 'string', minLength: 4, maxLength: 64, description: '会议编号（来自 vivic_search_meetings 返回结果）' },
        includeTranscript: { type: 'boolean', description: '是否附带原始逐字转写文本，默认 false' },
      },
    },
    async execute(_callId, input = {}) {
      try {
        if (!home) throw new HomeError('UNAVAILABLE', '会议记忆服务尚未启动');
        const details = home.getMeetingTool(input);
        return { content: [{ type: 'text', text: JSON.stringify(details) }], details };
      } catch (err) {
        if (!(err instanceof HomeError)) api.logger?.warn('读取会议纪要工具调用异常');
        const error = err instanceof HomeError ? err : new HomeError('UNAVAILABLE', '暂时无法读取该条会议纪要');
        const details = { ok: false, code: error.code, error: error.message };
        return { isError: true, content: [{ type: 'text', text: error.message }], details };
      }
    },
  };
  api.registerTool?.(context => context.senderIsOwner === true ? getMeetingTool : null, { name: getMeetingTool.name });

  const registerTvOwnerTool = (spec, invoke) => {
    const tool = {
      ...spec,
      async execute(_callId, input = {}) {
        try {
          if (!home) throw new HomeError('UNAVAILABLE', '家庭电视服务尚未启动');
          const details = await invoke(home, input);
          return { content: [{ type: 'text', text: JSON.stringify(details) }], details };
        } catch (err) {
          if (!(err instanceof HomeError)) api.logger?.warn(`${spec.name} 调用异常`);
          const error = err instanceof HomeError ? err : new HomeError('UNAVAILABLE', '暂时无法操作电视或机顶盒');
          const details = { ok: false, code: error.code, error: error.message };
          return { isError: true, content: [{ type: 'text', text: error.message }], details };
        }
      },
    };
    api.registerTool?.(context => context.senderIsOwner === true ? tool : null, { name: tool.name });
  };

  registerTvOwnerTool({
    name: 'vivic_tv_apps',
    label: '电视应用列表与启动',
    description: '查看主人电视/机顶盒已安装的普通应用列表（action="list"），或直接打开指定应用（action="launch"，先 list 核对 packageName 再启动；禁止打开系统设置、应用商店或支付类应用）。支持手机说话直接操控电视。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['list', 'launch'], description: 'list 列出应用，launch 打开指定包名应用，默认 list' },
        packageName: { type: 'string', maxLength: 128, description: 'action=launch 时必填的应用包名' },
        tvId: { type: 'string', minLength: 64, maxLength: 64, description: '可选目标电视 64 位设备 ID，默认选已配对电视' },
      },
    },
  }, (h, input) => h.tvAppsTool(input));

  registerTvOwnerTool({
    name: 'vivic_tv_control',
    label: '电视原生操控',
    description: '直接控制主人电视/机顶盒：按键导航（up/down/left/right/select/back/home/playpause/menu）、媒体播放暂停快进、调节音量、设置/取消睡眠定时（15/30/60/90/120 分钟），或在当前非密码搜索框输入文字。支持在手机语音中直接下达指令操控无麦机顶盒。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['key', 'media', 'volume', 'sleep', 'type'], description: '控制动作类型' },
        key: { type: 'string', enum: ['up', 'down', 'left', 'right', 'select', 'back', 'home', 'playpause', 'menu'] },
        mediaOp: { type: 'string', enum: ['play', 'pause', 'seek'] },
        positionMs: { type: 'integer', minimum: 0 },
        volumeAction: { type: 'string', enum: ['set', 'up', 'down'] },
        percent: { type: 'integer', minimum: 0, maximum: 100 },
        minutes: { type: 'integer', enum: [15, 30, 60, 90, 120] },
        cancelSleep: { type: 'boolean' },
        text: { type: 'string', minLength: 1, maxLength: 100, description: 'action=type 时要输入到非密码搜索框的关键词' },
        tvId: { type: 'string', minLength: 64, maxLength: 64 },
      },
    },
  }, (h, input) => h.tvControlTool(input));

  registerTvOwnerTool({
    name: 'vivic_tv_screen',
    label: '查看电视当前画面控件',
    description: '读取电视/机顶盒当前前台应用名与可见界面控件树（自动屏蔽密码、验证码、系统设置和支付界面，遇到敏感页只返回 sensitive=true 且不返回节点）。在点击电视界面或搜片选集前先调用。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        tvId: { type: 'string', minLength: 64, maxLength: 64 },
      },
    },
  }, (h, input) => h.tvScreenTool(input));

  registerTvOwnerTool({
    name: 'vivic_tv_click',
    label: '点击电视界面控件',
    description: '按控件 ID（nodeId）或可见文字（text）点击电视/机顶盒当前画面上的普通按钮（如搜索框、播放按钮、剧集卡片）。严禁且自动拦截付款、购买、开通会员、授权、删除、卸载和退出登录等高危按钮。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        nodeId: { type: 'string', minLength: 1, maxLength: 160, description: '来自 vivic_tv_screen 的控件 id' },
        text: { type: 'string', minLength: 1, maxLength: 80, description: '按钮上的可见文字' },
        tvId: { type: 'string', minLength: 64, maxLength: 64 },
      },
    },
  }, (h, input) => h.tvClickTool(input));
  api.registerService({
    id: manifest.id, apiVersion: 2,
    start(ctx) {
      const config = ctx.config ?? api.config;
      const port = resolveGatewayPort(config);
      const url = (config.gateway?.tls?.enabled ? 'wss' : 'ws') + '://127.0.0.1:' + port;
      const scopes = {
        'node.invoke':['operator.write'],
        // With a device-authenticated CLI, pairing alone can only see/manage the CLI itself.
        'device.pair.list':['operator.admin','operator.pairing'],
        'device.pair.setupCode':['operator.admin'],
      };
      const local = (method, params) => {
        if (!Object.hasOwn(scopes,method)) throw Error('不支持的本机网关方法');
        return rpc(method, { port:String(port), expectUrl:url, json:true }, params,
          { scopes:scopes[method], sharedStateMode:'read-only', progress:false, expectFinal:false, timeoutMs:10000 });
      };
      const call = request => local('node.invoke',request);
      const settings = readConfig(api.pluginConfig);
      const rootStateDir = api.runtime.state.resolveStateDir();
      const stateDir = join(rootStateDir, manifest.id);
      const store = new HomeStore(stateDir, settings.pairedDeviceId);
      home = new HomeGateway(settings, store, nodes, call, ctx.gatewayEvents, rootStateDir);
      home.logger = api.logger;
      home.visionGuide = new BrowserVisionGuide({
        handoff: home.browser,
        visionProvider: createOpenAiVisionProvider({
          llmConfig: () => resolveVisionLlmConfig(api.runtime.config?.current?.() ?? config),
        }),
        timeoutMs: 8000,
        minIntervalMs: 2000,
        maxPerMinute: 10,
      });
      void cleanupStaleOnce();
      home.workspaceDir = config.agents?.defaults?.workspace;
      home.runtimeConfig = config;
      home.connectorProbe = meetingOptions.connectorProbe;
      home.meetings = new MeetingService({
        store,
        uploadsDir: join(rootStateDir, 'vivic-meeting-uploads'),
        workspaceDir: config.agents?.defaults?.workspace,
        llmConfig: resolveMeetingLlmConfig(config),
        localAsrUrl: config.localAsrUrl,
        meetingAsrMode: config.meetingAsrMode ?? 'local-first',
        fastLlmConfig: resolveMeetingLlmConfig(config),
        asrKey: () => meetingAsrKey(api.runtime.config?.current?.() ?? config),
        logger: api.logger,
        ...meetingOptions,
      });
      home.devices = new TvPairing(local,() => endpoints(config,port));
      home.bindMeetingCards();
      const fcm = openFcm(home.config.serviceAccountPath,api.logger);
      if (fcm) {
        if (config.plugins?.entries?.[manifest.id]?.hooks?.allowConversationAccess !== true)
          api.logger.warn('回合推送需要开启 plugins.entries.vivic-home.hooks.allowConversationAccess');
        home.push = new PhonePush(home,fcm,api.logger);
        home.push.start(config);
      }
    },
    stop() {
      home?.push?.close();
      const closing = home?.close();
      home = undefined;
      cleaned = false;
      return closing;
    },
  });
}

export default definePluginEntry({
  id: manifest.id, name: manifest.name, description: manifest.description,
  configSchema: () => buildJsonPluginConfigSchema(manifest.configSchema, { cacheKey: manifest.id }),
  register: registerHome,
});
