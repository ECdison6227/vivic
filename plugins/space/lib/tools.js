import { isRefreshSession } from './refresh.js';

const string = description => ({ type: 'string', description });
const nullableString = description => ({ anyOf: [{ type: 'string' }, { type: 'null' }], description });
const choice = (values, description) => ({ type: 'string', enum: values, description });
const object = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const blocks = {
    type: 'array', minItems: 1, maxItems: 6,
    description: '内容组件。倒计时写目标日期，剩余天数由显示端现算。日期填写 YYYY-MM-DD 或 YYYY-MM-DD HH:mm。',
    items: {
        type: 'object', required: ['type'], additionalProperties: false,
        properties: {
            type: choice(['text', 'sentence', 'stats', 'countdown', 'progress', 'stages', 'list', 'table', 'links', 'mindmap'], '组件类型'),
            id: string('list 块的稳定编号，在同一卡片内唯一。刷新时沿用原块和勾选项编号。'),
            title: string('可选的组件标题'), text: string('text 的正文'), ordered: { type: 'boolean' },
            runs: { type: 'array', minItems: 1, items: object({ text: string('片段文字'), secondary: { type: 'boolean', description: '次要文字淡显' } }, ['text']) },
            aside: string('sentence 底部的小字备注'), empty: string('list 没有条目时显示的文字，此时 items 传 []'),
            items: {
                type: 'array', items: { type: 'object', additionalProperties: true },
                description: 'stats 用 label/value，可加 suffix（如「当前」）。countdown 用 label/date，progress 用 label/value（0～100），stages 用 label/state（done/current/todo/blocked）。list 用 title，勾选项用稳定的 id 和布尔值 done，可加 value（右侧状态或数值）、lines（灰色副行文字数组）、day（YYYY-MM-DD）、url（点击打开）。links 用 title/url。',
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

export function registerSpaceTools(api, getSpace) {
    function tool(name, label, description, parameters, run) {
        return {
            name, label, description, parameters,
            async execute(_callId, input) {
                const details = await run(getSpace(), input);
                return { content: [{ type: 'text', text: JSON.stringify(details) }], details };
            },
        };
    }
    const card = context => tool('vivic_card', '大屏卡片', '新建、更新或软删除 Vivic 卡片。建首页面板前，先从对话确认 subject（看什么、读哪份数据）、use（怎么用）、rhythm（多久更新），缺哪项就先问，不要猜。确认后先单独回复「在建」，再用 kind=pinned、title 和 blocks 创建；工具成功后另发回执，说明已上首页和何时、怎样更新。更新、关闭需 id，关闭用 delete。改完面板所读的数据后，用 vivic_panel_refresh 立即刷新。',
        object({
            action: choice(['create', 'update', 'delete'], '操作'), id: string('要更新或删除的卡片 id'),
            kind: choice(['reply', 'task', 'pinned', 'doc'], '新建卡片的种类，默认 reply'), title: string('卡片标题'), blocks,
            pinned: { type: 'boolean', description: '钉在大屏上' }, saved: { type: 'boolean', description: '保留此卡片' },
            sources: { type: 'array', description: '标题旁的数据来源', items: object({ brand: string('来源品牌'), label: string('显示名称') }, ['brand']) },
            buttons: { type: 'array', maxItems: 2, items: { anyOf: [
                object({ label: string('按钮文字'), kind: choice(['prompt'], '提示词按钮'), prompt: string('提示词'),
                    compose: { type: 'boolean', description: 'true 填入输入框，只有所有者可以设 false 直接发送，其他人写入时一律存成草稿' } }, ['label', 'kind', 'prompt', 'compose']),
                object({ label: string('按钮文字'), kind: choice(['url'], '链接按钮'), url: string('要打开的 HTTP(S) 网址') }, ['label', 'kind', 'url']),
            ] } },
            refresh: { anyOf: [object({
                rhythm: choice(['none', 'hourly', 'daily'], '不自动更新、每小时或每天更新'),
                at: string('HH:mm，每天默认 00:00，每小时使用分钟部分，默认整点'),
                timezone: string('用户指定的时区，如 Asia/Shanghai'),
                source: object({ type: choice(['memory_file', 'url'], '助手记忆文件或网页'), ref: string('助手工作区 memory/ 下的相对路径，如 memory/todos.md，或完整 HTTP(S) 网址') }, ['type', 'ref']),
                use: string('用户怎样使用面板，例如「只看一眼」'),
            }), { type: 'null' }], description: '首次设置须提供 rhythm、timezone、source、use。已有设定只传要改的字段。只有所有者能设置来源、用途或传 null 移除设定，其他人只能改 rhythm、at、timezone。' },
            icon: nullableString('图标名称，传 null 可清除'), type: nullableString('富卡片类型，例如 TodoCard，传 null 可清除'),
            data: { description: '普通创建或修改时原样保存的富卡片 JSON，与 type 一起使用。自动刷新只能提交 blocks 和可选 title。task 完成时传 status: done，可用 updated_at 指定完成时间（毫秒）、run_id 标识本次执行。每次新完成后一天归档。', anyOf: [
                { type: 'object', additionalProperties: true }, { type: 'array', items: {} },
                { type: 'string' }, { type: 'number' }, { type: 'boolean' }, { type: 'null' },
            ] },
            ref: string('新建时可传稳定的来源标识，必须含非空白字符，最长 100 个 UTF-16 码元。重复创建返回同一 id'),
            expectedVersion: { type: 'integer', minimum: 0, description: '更新或删除时可校验版本号' },
            status: choice(['active', 'archived'], '更新卡片状态'),
        }, ['action']), (service, input) => service.editCard(input, context));
    api.registerTool(card, { name: 'vivic_card' });
    api.registerTool(tool('vivic_panel_refresh', '立即刷新面板', '改完待办等来源数据后，立即检查指定面板的数据源。内容未变会跳过助手更新。',
        object({ id: string('要刷新的固定卡片 id') }, ['id']), (service, { id }) => service.refreshPanel(id)));
    // toolsAlsoAllow grants access to our tool; the host hook limits this worker to it.
    api.on('before_tool_call', (event, context) => {
        if (isRefreshSession(context.sessionKey) && event.toolName !== 'vivic_card')
            return { block: true, blockReason: '面板刷新只允许使用 vivic_card' };
    });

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
}
