import { buildJsonPluginConfigSchema, definePluginEntry } from 'openclaw/plugin-sdk/plugin-entry';
import { join } from 'node:path';
import manifest from './openclaw.plugin.json' with { type: 'json' };
import { createSpace } from './lib/server.js';
import { pluginStores } from './lib/storage.js';

const string = description => ({ type: 'string', description });
const choice = (values, description) => ({ type: 'string', enum: values, description });
const object = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const blocks = {
    type: 'array', minItems: 1, maxItems: 6,
    description: '内容组件。例如 [{"type":"text","text":"欢迎"}] 或 [{"type":"list","items":[{"title":"检查设备","done":false}]}]。日期填写 YYYY-MM-DD 或 YYYY-MM-DD HH:mm。',
    items: {
        type: 'object', required: ['type'], additionalProperties: false,
        properties: {
            type: choice(['text', 'stats', 'countdown', 'progress', 'stages', 'list', 'table', 'links', 'mindmap'], '组件类型'),
            title: string('可选的组件标题'), text: string('text 的正文'), ordered: { type: 'boolean' },
            items: {
                type: 'array', items: { type: 'object', additionalProperties: true },
                description: 'stats 用 label/value，countdown 用 label/date，progress 用 label/value（0～100），stages 用 label/state（done/current/todo/blocked），list 用 title，links 用 title/url。',
            },
            columns: { type: 'array', items: { type: 'string' } },
            rows: { type: 'array', items: { anyOf: [
                { type: 'array', items: { type: 'string' } },
                object({ cells: { type: 'array', items: { type: 'string' } }, tone: string('颜色') }, ['cells']),
            ] } },
            root: { type: 'object', additionalProperties: true, description: '思维导图根节点，含 label 和可选的 children 节点数组。' },
        },
    },
};

export default definePluginEntry({
    id: manifest.id, name: manifest.name, description: manifest.description,
    configSchema: () => buildJsonPluginConfigSchema(manifest.configSchema, { cacheKey: manifest.id }),
    register(api) {
        let space;
        api.registerService({
            id: manifest.id,
            async start(ctx) {
                const next = await createSpace({
                    ...api.pluginConfig, stores: pluginStores(api.runtime.state), logger: ctx.logger,
                    staticRoot: api.rootDir && join(api.rootDir, 'space'),
                });
                try {
                    await next.listen();
                    space = next;
                } catch (error) {
                    await next.close();
                    throw error;
                }
            },
            async stop() {
                const previous = space;
                space = undefined;
                await previous?.close();
            },
        });

        function tool(name, label, description, parameters, run) {
            return {
                name, label, description, parameters,
                async execute(_callId, input) {
                    if (!space) throw new Error('Vivic Space 大屏服务尚未启动');
                    const details = await run(space, input);
                    return { content: [{ type: 'text', text: JSON.stringify(details) }], details };
                },
            };
        }
        api.registerTool(tool('vivic_card', '大屏卡片', '新建、更新或删除 Vivic 卡片，返回 id。新建需 title 和 blocks。要显示在大屏上请设 pinned 为 true。更新和删除需 id。',
            object({
                action: choice(['create', 'update', 'delete'], '操作'), id: string('要更新或删除的卡片 id'),
                kind: choice(['reply', 'task', 'pinned', 'doc'], '新建卡片的种类，默认 reply'), title: string('卡片标题'), blocks,
                pinned: { type: 'boolean', description: '钉在大屏上' }, saved: { type: 'boolean', description: '保留此卡片' },
                icon: string('图标名称'), type: string('可选的富卡片类型，例如 TodoCard'),
                data: { description: '富卡片的 JSON 数据，与 type 一起使用', anyOf: [
                    { type: 'object', additionalProperties: true }, { type: 'array', items: {} },
                    { type: 'string' }, { type: 'number' }, { type: 'boolean' }, { type: 'null' },
                ] },
                ref: string('新建时可传稳定的来源标识，重复创建返回同一 id'),
                expectedVersion: { type: 'integer', minimum: 0, description: '更新或删除时可校验版本号' },
                status: choice(['active', 'archived'], '更新卡片状态'),
            }, ['action']), (service, input) => service.editCard(input)));

        const pair = tool('vivic_space_pair', '批准大屏配对', '用大屏上正在显示的配对码批准这块屏。需要通过邀请链接配对时，可签发一次性邀请。',
            object({
                action: choice(['approve', 'invite'], '默认 approve，传入 code 即可批准。invite 用于签发邀请'),
                code: string('屏幕显示的数字，保留前导零'), name: string('屏幕名称'),
                kind: choice(['display', 'web'], '默认为大屏 display，网页登录用 web'),
                mode: choice(['board', 'card'], '通过邀请连接时的初始视图'),
                browserChallenge: string('网页配对发起端提供的校验值'),
            }), (service, input) => input.action === 'invite' ? service.createInvite(input) : service.approve(input));
        api.registerTool(context => context.senderIsOwner === true ? pair : null, { name: pair.name });

        api.registerTool(tool('vivic_space_say', '大屏字幕', '在当前在线的已配对大屏上显示一句字幕，返回收到字幕的屏幕数。',
            object({ text: string('字幕文字，最多 120 字') }, ['text']), (service, { text }) => service.say(text)));
    },
});
