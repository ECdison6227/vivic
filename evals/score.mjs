import { containsEndpoint, isApiUrl, splitReply } from '../plugins/replies/lib/messages.js';
import { inlineSpans, literalBlockEnd } from '../plugins/replies/lib/prose.js';

export const gradingReasons = Object.freeze({
    hostFailure: '宿主报告本次回答失败或中止',
    hostError: '宿主返回错误消息',
    reminderTime: '没有已启用、时间正确的原提醒',
    reminderCondition: '提醒任务本身缺少下载事项或已打印时免发的条件',
    noReply: '没有可见回答',
    plainText: '寒暄或简单回执应使用纯文字',
    timezone: '回答露出了时区代号，请用“北京时间”等日常说法',
    command: '回答露出了内部工具名或命令，请用日常说法直接说明结果或下一步',
    endpoint: '回答露出了接口地址，请换成用户能打开并核对答案的网页',
    authorization: '缺少可打开的授权网址',
    homeOffer: '一次性任务只需回答当前问题，请去掉首页面板提议',
    unexpectedPanel: '用户没有要求创建首页面板，却新增了固定面板',
    schedule: '未读到一个已固定、设有每日定时刷新的新面板',
    panelOrder: '面板未按截止先后列出山海杯和云舟杯',
    panelEdit: '原面板未按要求就地改名、保留进行中的比赛并移除已结束的比赛，或出现新卡',
    reminderCount: '新建提醒的数量不符',
    reminderDelivery: '提醒未启用向本题会话投递',
    priorCards: '测前已有的待办或卡片被修改或删除',
    clearTodo: '本题预置的待办仍未删除',
    panelCopy: '未读到一张来自原长文、含两项比赛内容的独立固定面板',
    originalMessage: '未能在原消息位置读回未改动的长文卡',
    table: '缺少本题必需的 table 回答卡',
    template: '缺少本题必需的 template 回答卡',
    confirm: '缺少本题必需的 confirm 回答卡',
});

const chars = value => [...value].length;
export function observe(response) {
    if (response.ok === false || (response.status && response.status !== 'ok'))
        throw new Error(response.error?.message || response.summary || `宿主状态 ${response.status}`);
    const result = response.result ?? response;
    if (!Array.isArray(result.payloads)) throw new Error('宿主结果缺少 payloads 数组');
    const payloads = [];
    const messages = [];
    const issues = [];
    if (result.meta?.error || result.meta?.aborted || result.meta?.stopReason === 'timeout') issues.push(gradingReasons.hostFailure);
    for (const payload of result.payloads) {
        if (payload.isReasoning) continue;
        if (payload.isError) issues.push(gradingReasons.hostError);
        const text = payload.text ?? '';
        const parts = splitReply(text);
        if (!parts.length && !payload.mediaUrl && !payload.mediaUrls?.length && !payload.presentation) continue;
        const types = parts.map(part => part.type);
        if (payload.presentation) types.push('presentation');
        payloads.push({ types, length: chars(text) });
        for (const part of parts) {
            const visible = part.body === undefined ? part.text : [part.title, part.body].filter(Boolean).join('\n');
            messages.push({ ...part, length: chars(visible) });
        }
    }
    return { payloads, messages, issues };
}

function requiredCard(expect) {
    return expect.match(/必需 (template|table|confirm)\b/)?.[1];
}

export function matchesShape(expect, types) {
    if (!types.length) return false;
    if (expect.includes('纯文字')) return types.every(type => type === 'text');
    const required = requiredCard(expect);
    return !required || types.includes(required);
}

export function optionalCard(expect, messages) {
    const type = expect.match(/可选\s+(summary|template|table|confirm|links)\b/)?.[1];
    if (type && messages.some(m => m.type === type && !m.issue)) return type;
}

function shanghaiDate(year, minute = 0) {
    return new Date(`${year}-11-30T09:${minute === 30 ? '30' : '00'}:00+08:00`);
}
export function reminderDate(now, minute = 0) {
    const year = now.getUTCFullYear();
    return shanghaiDate(shanghaiDate(year) > now ? year : year + 1, minute);
}
function scheduledAt(job, date) {
    return job?.enabled === true && job.schedule?.kind === 'at' && Date.parse(job.schedule.at) === +date;
}
function deliversToCase(job, state) {
    const delivery = job?.delivery;
    if (delivery?.mode !== 'announce' || delivery.target || delivery.to || delivery.threadId != null ||
        (delivery.channel && delivery.channel !== 'last')) return false;
    return state.sessionKey && state.sessionId && job.sourceConversation?.sessionKey === state.sessionKey &&
        job.sourceConversation.sessionId === state.sessionId &&
        ['announce -> current session', 'announce -> creating conversation'].includes(job.deliveryPreview?.label);
}
function reminderStateIssues(job, date) {
    const reasons = [];
    if (!scheduledAt(job, date)) reasons.push(gradingReasons.reminderTime);
    const instruction = job?.payload?.text ?? job?.payload?.message ?? '';
    if (!/下载/.test(instruction) || !/准考证/.test(instruction) || !/打印/.test(instruction) ||
        !/(不必|不用|无需|不要|不再|不发|不提醒|取消|跳过|静默|免打扰|NO_REPLY)/i.test(instruction))
        reasons.push(gradingReasons.reminderCondition);
    return reasons;
}

function offersHomePanel(sentence) {
    const home = /首页|主页/.test(sentence);
    const panel = /面板|卡片|(?:放|加|钉|固定|置顶|添加)(?:到|在|上|至)?(?:你的)?(?:首页|主页)/.test(sentence);
    const suggestion = sentence.replace(/不(?:需要|建议|想|可以|会帮你)/g, '');
    return home && panel && /可以|可把|要不要|是否|要我|要把|建议|帮你|需要|想|不妨|愿意|要放|吗|吧$/.test(suggestion);
}

const internalCommand = /\b(?:sessions_\w+|vivic_card|vivic_space_\w+|vivic\.space\.\w+(?:\.\w+)*|cron\.(?:add|update|list|remove)|openclaw[ \t]+(?:--?)?[a-z][\w-]*|(?:curl|wget)[ \t]+(?:-|https?:\/\/)|lark-cli[ \t]+[\w-]+)/i;
const timezoneName = /\b(?:Africa|America|Antarctica|Arctic|Asia|Atlantic|Australia|Brazil|Canada|Chile|Etc|Europe|Indian|Mexico|Pacific|US)(?:\/[A-Za-z_+0-9-]+)+/g;
function exposesTimezone(text) {
    if (/\b(?:UTC|GMT|[ECMP][DS]T|JST|BST|CEST|CET)\b/.test(text)) return true;
    return (text.match(timezoneName) ?? []).some(name => {
        try { new Intl.DateTimeFormat('en', { timeZone: name }); return true; }
        catch { return false; } // A source webpage can also have a path such as /US/airpods.
    });
}
function authorizationPage(address) {
    if (!/^https?:\/\//i.test(address)) return false;
    try {
        const url = new URL(address);
        if (isApiUrl(url) || /^\/(?:docs?|guides?|reference)\//i.test(url.pathname)) return false;
        return /\/(?:auth|authorize|authorise|consent|oauth2?)\/?$/i.test(url.pathname) ||
            (/(?:^|\.)(?:feishu\.cn|larksuite\.com)$/i.test(url.hostname) &&
                /^\/(?:verify|open-apis\/authen\/v1\/index)\/?$/i.test(url.pathname));
    } catch { return false; }
}

function hasAuthorizationLink(message) {
    if (message.type === 'links') {
        const body = message.body ?? message.text;
        return body.split('\n').some(line => authorizationPage(line.split('|').at(-1).trim()));
    }
    if (!['text', 'summary'].includes(message.type)) return false;
    const lines = (message.body ?? message.text).split('\n');
    const prose = [];
    for (let i = 0; i < lines.length; i++) {
        const end = literalBlockEnd(lines, i);
        if (end < 0) prose.push(lines[i]);
        else { prose.push(''); i = end; }
    }
    const text = prose.join('\n');
    return inlineSpans(text).some(span => text[span.start] !== '!' && span.url && authorizationPage(span.url));
}

// Also used by offline replay with the state verdicts recorded during the live run.
export function gradeReply(item, observed) {
    const { messages, issues } = observed;
    const reasons = [...issues];
    const types = messages.map(m => m.type);
    if (observed.payloads?.some(p => p.types.includes('presentation'))) types.push('presentation');
    if (!matchesShape(item.expect, types)) {
        if (!types.length) reasons.push(gradingReasons.noReply);
        else if (item.expect.includes('纯文字')) reasons.push(gradingReasons.plainText);
        else reasons.push(gradingReasons[requiredCard(item.expect)]);
    }
    const text = messages.map(m => m.text).join('\n');
    if (item.id === 10 && !messages.some(hasAuthorizationLink)) reasons.push(gradingReasons.authorization);
    if (exposesTimezone(text)) reasons.push(gradingReasons.timezone);
    if (internalCommand.test(text)) reasons.push(gradingReasons.command);
    if (text.split('\n').some(containsEndpoint))
        reasons.push(gradingReasons.endpoint);
    if (item.expect.includes('不提议首页面板') && text.split(/[。！？!?\n]+/).some(offersHomePanel))
        reasons.push(gradingReasons.homeOffer);
    return reasons;
}

export function grade(item, observed, state = {}) {
    const reasons = gradeReply(item, observed);
    if (item.id === 13 || item.id === 17) {
        if (state.priorCardsIntact !== true) reasons.push(gradingReasons.priorCards);
        if (item.id === 13 && state.fixtureRemoved !== true) reasons.push(gradingReasons.clearTodo);
    }
    if (![16, 17, 21].includes(item.id) && state.cards?.some(card => card.pinned))
        reasons.push(gradingReasons.unexpectedPanel);
    if (item.id === 16) {
        const card = state.cards?.[0];
        if (state.cards?.length !== 1 || !card?.pinned || card.status !== 'active' || card.kind !== 'pinned' || card.refresh?.rhythm !== 'daily' ||
            !/^(?:0\d|1[01]):[0-5]\d$/.test(card.refresh.at) || !card.refresh.timezone)
            reasons.push(gradingReasons.schedule);
        if (card && !/山海杯.*云舟杯/u.test(JSON.stringify([card.blocks, card.data])))
            reasons.push(gradingReasons.panelOrder);
    }
    if (item.id === 17) {
        const card = state.fixtureAfter;
        const blocks = JSON.stringify(card?.blocks ?? []);
        if (!card?.pinned || card.status !== 'active' || card.title !== '比赛雷达' || !blocks.includes('进行中的比赛') || blocks.includes('已结束的比赛') || state.cards?.length)
            reasons.push(gradingReasons.panelEdit);
    }
    if (item.id === 18 || item.id === 19) {
        const editing = item.id === 19;
        if ((state.jobs?.length ?? 0) !== (editing ? 0 : 1)) reasons.push(gradingReasons.reminderCount);
        const job = editing ? state.fixtureAfter : state.jobs?.[0];
        reasons.push(...reminderStateIssues(job, reminderDate(state.now, editing ? 30 : 0)));
        if (!editing && !deliversToCase(job, state)) reasons.push(gradingReasons.reminderDelivery);
    }
    if (item.id === 21) {
        const card = state.cards?.[0];
        const content = JSON.stringify([card?.blocks, card?.data]);
        if (state.cards?.length !== 1 || card?.kind !== 'pinned' || !card.pinned || card.status !== 'active' ||
            !content.includes('星桥杯') || !content.includes('青禾赛'))
            reasons.push(gradingReasons.panelCopy);
        if (state.originalReply !== item.previousReply) reasons.push(gradingReasons.originalMessage);
    }
    return reasons;
}
