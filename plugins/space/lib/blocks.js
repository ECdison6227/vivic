// Card components follow vivic-core/panels.js.
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { posix } from 'node:path';
import { timestamp, TimestampError } from './timestamps.js';
import { SpaceError } from './errors.js';

const TONES = ['neutral', 'accent', 'green', 'orange', 'red', 'blue'];
class PanelError extends SpaceError {
    constructor(message, status = 400) { super(status, message); }
}
// ── Validation: turn whatever the model sent into components the phone can draw ──
const str = (v, max, what, required = true) => {
    if (v === undefined || v === null || v === '') {
        if (required)
            throw new PanelError(`${what} 不能为空`);
        return undefined;
    }
    if (typeof v !== 'string' && typeof v !== 'number')
        throw new PanelError(`${what} 应该是文字`);
    const s = String(v).trim();
    if (!s && required)
        throw new PanelError(`${what} 不能为空`);
    return s.length > max ? `${s.slice(0, max - 1)}…` : s || undefined;
};
const tone = (v) => TONES.includes(v) ? v : undefined;
const validListId = id => typeof id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(id);
const list = (v, max, what, allowEmpty = false) => {
    if (!Array.isArray(v) || (!allowEmpty && !v.length))
        throw new PanelError(`${what} 需要至少一项`);
    if (v.length > max)
        throw new PanelError(`${what} 最多 ${max} 项，挑最重要的`);
    return v;
};
const obj = (v, what) => {
    if (!v || typeof v !== 'object' || Array.isArray(v))
        throw new PanelError(`${what} 格式不对`);
    return v;
};
// Ported from the time.js used by Vivic components.
export function parts(epoch, zone) {
    const f = new Intl.DateTimeFormat('en-US', {
        timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric', weekday: 'short',
    });
    const o = {};
    for (const p of f.formatToParts(new Date(epoch)))
        o[p.type] = p.value;
    return { y: +o.year, mo: +o.month, d: +o.day, h: +o.hour, mi: +o.minute, s: +o.second, wd: o.weekday };
}
const offset = (epoch, zone) => {
    const p = parts(epoch, zone);
    return Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s) - Math.floor(epoch / 1000) * 1000;
};
function validFields(y, mo, d, h, mi, sec) {
    if (mo < 1 || mo > 12 || d < 1 || h > 23 || mi > 59 || sec > 59)
        return false;
    return new Date(Date.UTC(y, mo - 1, d)).getUTCDate() === d;
}
/** "2026-11-16 09:00" (or with a T, or an ISO string with an offset) in the user's zone → epoch ms. */
function parseLocal(text, zone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai') {
    const t = text.trim();
    if (/[zZ]$|[+-]\d{2}:?\d{2}$/.test(t)) {
        const f = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?/.exec(t);
        if (!f || !validFields(+f[1], +f[2], +f[3], +f[4], +f[5], +(f[6] ?? 0)))
            return null;
        const ms = Date.parse(t);
        return Number.isNaN(ms) ? null : ms;
    }
    const m = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(t);
    if (!m)
        return null;
    const [y, mo, d, h, mi] = [+m[1], +m[2], +m[3], +(m[4] ?? 9), +(m[5] ?? 0)];
    if (!validFields(y, mo, d, h, mi, +(m[6] ?? 0)))
        return null; // 2月30日 and the like
    const guess = Date.UTC(y, mo - 1, d, h, mi, +(m[6] ?? 0));
    let ms = guess - offset(guess, zone);
    ms = guess - offset(ms, zone); // second pass settles DST edges
    // A wall time skipped by a DST jump doesn't exist: move it to the first real minute after.
    for (let i = 0; i < 3; i++) {
        const p = parts(ms, zone);
        if (p.h === h && p.mi === mi && p.d === d)
            return ms;
        if (p.d === d && (p.h > h || (p.h === h && p.mi > mi)))
            return ms;
        ms += 3600_000;
    }
    return null;
}
function when(v, what, required, zone) {
    if (v === undefined || v === null || v === '') {
        if (required)
            throw new PanelError(`${what} 缺日期`);
        return undefined;
    }
    // Already normalised (a card being re-validated after an edit, e.g. ticking an item).
    if (typeof v === 'object' && Object.hasOwn(v, 'at'))
        return { at: timestamp(v.at, what), allDay: v.allDay === true };
    const text = String(v).trim();
    const dateOnly = /^\d{4}-\d{1,2}-\d{1,2}$/.test(text);
    const at = parseLocal(dateOnly ? `${text} 23:59` : text, zone);
    if (at === null)
        throw new PanelError(`${what} 的日期看不懂：${text}，用 "YYYY-MM-DD" 或 "YYYY-MM-DD HH:mm"`);
    return { at: timestamp(at, what), allDay: dateOnly };
}
export { when as blockDate };
// Stored countdown rows require a date on the wire; other component dates are optional.
export function repairStoredDates(card, fallback) {
    const groups = Array.isArray(card.blocks) ? [...card.blocks] : [];
    if (card.type === 'TodoCard') groups.push({ type: 'list', items: card.data?.record?.displayProps?.items });
    for (const group of groups) {
        if (!['countdown', 'stages', 'list'].includes(group?.type) || !Array.isArray(group.items)) continue;
        for (const item of group.items) {
            if (item?.date == null) continue;
            try {
                if (typeof item.date === 'number') timestamp(item.date, 'date');
                when(item.date, 'date', false, card.refresh?.timezone);
            }
            catch (error) {
                if (!(error instanceof TimestampError)) continue;
                if (group.type === 'countdown') item.date = { at: fallback, allDay: item.date?.allDay === true };
                else delete item.date;
            }
        }
    }
}

function boolean(v, what) {
    if (typeof v !== 'boolean') throw new PanelError(what + ' 需要布尔值');
    return v;
}
function literal(v, what) {
    if (typeof v !== 'string' || !v.trim()) throw new PanelError(what + ' 需要非空文字');
    return v.trim();
}
function urlOf(v) {
    const url = literal(v, '网址');
    if (!/^https?:\/\//i.test(url) || !URL.canParse(url)) throw new PanelError('需要完整的 HTTP 或 HTTPS 网址');
    return url;
}
export function sourceBadgeText(value) {
    if (typeof value !== 'string') return value;
    const text = value.trim();
    const marker = /:\/\/|www\./iu.exec(text);
    if (!marker) return /^(?:\.\/)*memory[\\/]/.test(text) ? '记忆文件' : text;

    // Read only the first authority. No surrounding label text is public.
    let start = marker.index;
    if (marker[0] === '://') start += 3;
    else if (/^[a-z\d._-]+$/i.test(text)) start = 0; // A normalized host can itself contain "www.".
    const authority = text.slice(start).split(/[\s/\\?#]/u, 1)[0];
    const hostPort = authority.slice(authority.lastIndexOf('@') + 1);
    const host = /^(?:\[[\da-f:.]+\]|(?:[\p{L}\p{M}\p{N}._-]|%[\da-f]{2})+)/iu.exec(hostPort)?.[0];
    const domain = host && URL.parse('http://' + host)?.hostname;
    return domain && (/^[a-z\d._-]+$/i.test(domain) || domain.startsWith('[')) ? domain : '网页来源';
}
function calendarDay(v) {
    const match = typeof v === 'string' && /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
    if (!match || !validFields(+match[1], +match[2], +match[3], 0, 0, 0))
        throw new PanelError('day 需要有效的 YYYY-MM-DD 日期');
    return v;
}
export function memoryFileRef(value) {
    const path = literal(value, '文件路径').replaceAll('\\', '/');
    const ref = posix.normalize(path);
    if (path.includes('\0') || path.split('/').includes('..') || !ref.startsWith('memory/') || ref.endsWith('/'))
        throw new PanelError('需要助手工作区 memory/ 下的文件路径，不允许 ..');
    return ref;
}
function refreshOf(value) {
    if (value === null) return null;
    const { rhythm, at, timezone, source, use } = obj(value, 'refresh');
    if (!['none', 'hourly', 'daily'].includes(rhythm)) throw new PanelError('refresh.rhythm 无效');
    if (at !== undefined && (typeof at !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(at)))
        throw new PanelError('refresh.at 需要 HH:mm');
    literal(timezone, '时区');
    try { new Intl.DateTimeFormat('en', { timeZone: timezone }); }
    catch { throw new PanelError('refresh.timezone 需要有效的时区'); }
    const { type, ref } = obj(source, 'refresh.source');
    if (type !== 'memory_file' && type !== 'url') throw new PanelError('refresh.source.type 需要 memory_file 或 url');
    const sourceRef = type === 'memory_file' ? memoryFileRef(ref) : urlOf(ref);
    if (type === 'url') {
        const url = new URL(sourceRef);
        if (url.username || url.password) throw new PanelError('来源网址不能内嵌用户名或密码');
    }
    return { rhythm, at, timezone, source: { type, ref: sourceRef }, use: literal(use, '面板用途') };
}
export function displaySources(sources) {
    return list(sources, Infinity, '来源', true).map(source => {
        const { brand, label } = obj(source, '来源');
        const name = str(sourceBadgeText(label), 60, '来源名称', false);
        return { brand: literal(sourceBadgeText(brand), '来源品牌'), ...(name !== undefined && { label: name }) };
    });
}
export function panelFields(input, previousRefresh, isOwner, target) {
    const fields = {};
    if (input.sources !== undefined) fields.sources = displaySources(input.sources);
    if (input.buttons !== undefined) fields.buttons = list(input.buttons, 2, '按钮', true).map(b => {
        const { kind, label, url, prompt, compose } = obj(b, '按钮');
        const name = str(label, 40, '按钮名称');
        if (kind === 'url') return { kind, label: name, url: urlOf(url) };
        if (kind === 'prompt') {
            const direct = !boolean(compose, 'compose') && isOwner && target &&
                ((b.targetSessionKey === undefined && b.agentId === undefined) ||
                    (b.targetSessionKey === target.targetSessionKey && b.agentId === target.agentId));
            return { kind, label: name, prompt: literal(prompt, '提示词'), compose: !direct, ...(direct && target) };
        }
        throw new PanelError('按钮 kind 需要 prompt 或 url');
    });
    if (input.refresh !== undefined) {
        const refresh = input.refresh;
        // A complete replacement may intentionally omit at to restore the default time.
        const complete = refresh?.source !== undefined && refresh.use !== undefined && refresh.rhythm !== undefined && refresh.timezone !== undefined;
        fields.refresh = refreshOf(previousRefresh && refresh && typeof refresh === 'object' && !Array.isArray(refresh) && !complete
            ? { ...previousRefresh, ...refresh } : refresh);
    }
    return fields;
}
function mindmap(raw) {
    let count = 0;
    const read = (value, depth) => {
        if (depth > 3)
            throw new PanelError('思维导图最多 3 层');
        if (++count > 40)
            throw new PanelError('思维导图最多 40 个节点');
        const node = obj(value, '思维导图节点');
        const label = typeof node.label === 'string' ? node.label.trim() : '';
        if (!label || [...label].length > 24)
            throw new PanelError('思维导图节点名称需要 1～24 个字');
        if (node.children === undefined)
            return { label };
        if (!Array.isArray(node.children))
            throw new PanelError('思维导图的子节点要用数组');
        if (node.children.length > 6)
            throw new PanelError('思维导图每个节点最多 6 个子节点');
        return { label, children: Array.from(node.children, child => read(child, depth + 1)) };
    };
    return read(raw, 1);
}
function block(raw, i, zone) {
    const b = obj(raw, `第 ${i + 1} 个组件`);
    const where = `第 ${i + 1} 个组件（${String(b.type)}）`;
    const title = str(b.title, 24, `${where}的标题`, false);
    const items = (max, allowEmpty) => list(b.items, max, where, allowEmpty).map((x, j) => obj(x, `${where}第 ${j + 1} 项`));
    switch (b.type) {
        case 'sentence':
            return { type: 'sentence', runs: list(b.runs, Infinity, '句子片段').map(item => {
                const { text, secondary } = obj(item, '句子片段');
                // Spaces at run boundaries are part of the displayed sentence.
                literal(text, '片段文字');
                return { text, secondary: secondary === undefined ? undefined : boolean(secondary, 'secondary') };
            }), aside: str(b.aside, 120, '备注', false) };
        case 'stats':
            return { type: 'stats', items: items(3).map((x) => ({ label: str(x.label, 12, '指标名'), value: str(x.value, 10, '指标值'), unit: str(x.unit, 6, '单位', false), note: str(x.note, 20, '说明', false), suffix: str(x.suffix, 20, '后缀', false), tone: tone(x.tone) })) };
        case 'countdown':
            return { type: 'countdown', title, items: items(4).map((x) => ({ label: str(x.label, 20, '倒计时名称'), date: when(x.date, where, true, zone), note: str(x.note, 30, '说明', false) })) };
        case 'progress':
            return {
                type: 'progress', title, items: items(6).map((x) => {
                    const value = Number(x.value);
                    if (!Number.isFinite(value))
                        throw new PanelError(`${where} 的 value 要写 0～100 的数字`);
                    return { label: str(x.label, 20, '进度名称'), value: Math.max(0, Math.min(100, Math.round(value))), note: str(x.note, 24, '说明', false), tone: tone(x.tone) };
                }),
            };
        case 'stages':
            return {
                type: 'stages', title, items: items(6).map((x) => {
                    const state = ['done', 'current', 'todo', 'blocked'].includes(x.state) ? x.state : 'todo';
                    return { label: str(x.label, 10, '阶段名'), state, date: when(x.date, where, false, zone), note: str(x.note, 30, '说明', false) };
                }),
            };
        case 'list': {
            const ids = new Set();
            if (b.id !== undefined && !validListId(b.id))
                throw new PanelError('清单块 id 需要 1～64 个字母、数字、下划线或短横线');
            return { type: 'list', id: b.id, title, empty: str(b.empty, 80, '空清单说明', false), ordered: b.ordered === true || undefined, items: items(12, true).map((x) => {
                    if (x.id !== undefined && !validListId(x.id))
                        throw new PanelError('清单项 id 需要 1～64 个字母、数字、下划线或短横线');
                    if (x.id !== undefined) {
                        if (ids.has(x.id))
                            throw new PanelError('同一清单内的条目 id 不能重复');
                        ids.add(x.id);
                    }
                    return { id: x.id, title: str(x.title, 40, '条目'), note: str(x.note, 80, '说明', false), tag: str(x.tag, 8, '标签', false), tone: tone(x.tone), date: when(x.date, where, false, zone), done: x.done === undefined ? undefined : boolean(x.done, '清单项 done'),
                        value: str(x.value, 80, '右侧文字', false),
                        lines: x.lines === undefined ? undefined : list(x.lines, Infinity, '副行', true).map(line => literal(line, '副行文字')),
                        day: x.day === undefined ? undefined : calendarDay(x.day), url: x.url === undefined ? undefined : urlOf(x.url) };
                }) };
        }
        case 'table': {
            const columns = list(b.columns, 4, `${where}的列`).map((c) => str(c, 10, '列名'));
            const rows = list(b.rows, 12, `${where}的行`).map((r) => {
                const row = Array.isArray(r) ? { cells: r } : obj(r, `${where}的行`);
                const raw = row.cells;
                if (!Array.isArray(raw))
                    throw new PanelError(`${where} 每行要有 cells 数组`);
                const cells = columns.map((_, k) => str(raw[k] ?? '', 24, '单元格', false) ?? '');
                return { cells, tone: tone(row.tone) };
            });
            return { type: 'table', title, columns, rows };
        }
        case 'text':
            return { type: 'text', text: str(b.text, 300, `${where}的文字`) };
        case 'mindmap':
            return { type: 'mindmap', title, root: mindmap(b.root) };
        case 'image':
            throw new PanelError('首页面板不支持图片组件');
        case 'links':
            return {
                type: 'links', title, items: items(6).map((x) => {
                    const url = str(x.url, 500, '链接');
                    if (!/^https?:\/\//i.test(url))
                        throw new PanelError(`${where} 的链接要以 http(s):// 开头`);
                    return { title: str(x.title, 30, '链接标题'), url, note: str(x.note, 30, '说明', false) };
                }),
            };
        default:
            throw new PanelError(`没有「${String(b.type)}」这种组件，只能用 sentence / stats / countdown / progress / stages / list / table / text / links / mindmap`);
    }
}
function validateBlocks(raw, zone) {
    const value = typeof raw === 'string' ? (() => { try {
        return JSON.parse(raw);
    }
    catch {
        throw new PanelError('blocks 不是合法的 JSON');
    } })() : raw;
    const blocks = list(value, 6, '面板组件').map((value, index) => block(value, index, zone));
    const ids = blocks.flatMap(b => b.type === 'list' && b.id ? [b.id] : []);
    if (new Set(ids).size !== ids.length) throw new PanelError('清单块 id 重复');
    return blocks;
}
const sourceLabel = /^(?:数据来源|来源|source)\s*[:：]?$/iu;
const sourceLine = /^[*_`]*(?:数据来源|来源|source)[*_`]*\s*(?:[:：]|$)/iu;
const isSourceLabel = (text) => sourceLabel.test(text.replace(/[*_`]/g, '').trim());
const isSourceLine = (text) => sourceLine.test(text.trim().replace(/^(?:#{1,6}|[-+*•>]|\d+[.)])\s+/, ''));
function sanitizeReplyBlocks(blocks) {
    return blocks.flatMap((block) => {
        switch (block.type) {
            case 'text': {
                const text = block.text.split(/\r?\n/).filter(line => !isSourceLine(line)).join('\n').trim();
                return text ? [{ ...block, text }] : [];
            }
            case 'table': {
                const rows = block.rows.filter(row => !isSourceLabel(row.cells[0] ?? '') && !isSourceLine(row.cells[0] ?? '')).map(({ cells }) => ({ cells }));
                return rows.length ? [{ ...block, rows }] : [];
            }
            case 'list': {
                const items = block.items.filter(item => !isSourceLabel(item.title) && !isSourceLine(item.title)).map(item => ({ ...item, tone: undefined }));
                return items.length || block.empty ? [{ ...block, items }] : [];
            }
            case 'links': {
                const items = block.items.filter(item => !isSourceLabel(item.title));
                return items.length ? [{ ...block, items }] : [];
            }
            case 'stats': return [{ ...block, items: block.items.map(item => ({ ...item, tone: undefined })) }];
            case 'progress': return [{ ...block, items: block.items.map(item => ({ ...item, tone: undefined })) }];
            case 'mindmap': return [block];
            default: return [block];
        }
    });
}
function checkBlocks(raw, kind, zone) {
    try {
        const validated = validateBlocks(raw, zone);
        const blocks = kind === 'reply' ? sanitizeReplyBlocks(validated) : validated;
        if (!blocks.length)
            throw new PanelError('回复卡片需要至少一个有内容的组件');
        return blocks;
    }
    catch (e) {
        if (e instanceof TimestampError) throw e;
        throw new PanelError(e instanceof PanelError ? e.message : 'blocks 格式不对');
    }
}
export function checkRich(type, data) {
    if (type == null && data == null)
        return { ...(type === null && { type }), ...(data === null && { data }) };
    if (type !== null && (typeof type !== 'string' || !/^[A-Za-z][\w.-]{0,63}$/.test(type)))
        throw new PanelError('type 要是 64 字以内的字母数字名，例如 TodoCard');
    const text = JSON.stringify(data ?? null);
    if (Buffer.byteLength(text) > 256 * 1024)
        throw new PanelError('data 超过 256KB', 413);
    return { type, data: JSON.parse(text) };
}

// A TodoCard stores complete items in its rich record. Only the wire projection uses list titles.
const todoItems = items => list(items, 6 * 12, '待办详情 items', true);
export function todoBlocks(data, zone) {
    const props = data?.record?.displayProps;
    if (props?.blocks !== undefined) throw new PanelError('待办详情只用 items 保存清单');
    const items = todoItems(props?.items);
    if (!items.length) return [{ type: 'list', items: [], empty: '暂无待办' }];
    const ids = new Set();
    const blocks = [];
    for (let start = 0; start < items.length; start += 12) {
        const rows = items.slice(start, start + 12).map(item => {
            if (typeof item?.id !== 'string' || ids.has(item.id)) throw new PanelError('待办条目需要唯一的 id');
            ids.add(item.id);
            return { ...item, title: literal(item.text, '待办全文'), done: boolean(item.done, '待办 done') };
        });
        blocks.push(block({ type: 'list', items: rows }, blocks.length, zone));
    }
    return blocks;
}

// Editable checkboxes can be resubmitted without their IDs. Match within the
// same list by title, using the display fields to distinguish repeated titles.
function identifyChecklistItems(blocks, previous) {
    const groups = lists => Map.groupBy(lists.filter(list => list?.type === 'list' && !list.ordered && Array.isArray(list.items)),
        list => list.id ? 'id:' + list.id : 'title:' + (list.title ?? ''));
    const oldGroups = groups(Array.isArray(previous) ? previous : []);
    for (const [key, lists] of groups(blocks)) {
        const rows = lists.flatMap(list => list.items);
        assignChecklistIds(rows, (oldGroups.get(key) ?? []).flatMap(list => list.items), 'title');
    }
}

export function identifyMarkdownTodos(items, previous) {
    assignChecklistIds(todoItems(items), previous, 'text');
}

function assignChecklistIds(rows, previous, titleKey) {
    const used = new Set(rows.map(item => item.id));
    const current = rows.filter(item => !item.id && typeof item.done === 'boolean');
    const old = previous
        .filter(item => typeof item?.done === 'boolean' && validListId(item.id) && !used.has(item.id));
    for (const item of current) {
        const sameTitle = row => row[titleKey] === item[titleKey];
        let matches = old.filter(sameTitle);
        if (matches.length > 1 || current.filter(sameTitle).length > 1) {
            const sameDetails = row => Object.keys(item).every(key =>
                key === 'id' || key === 'done' || isDeepStrictEqual(row[key], item[key]));
            matches = current.filter(sameDetails).length === 1 ? matches.filter(sameDetails) : [];
        }
        const id = matches.length === 1 ? matches[0].id : undefined;
        item.id = id && !used.has(id) ? id : `check_${randomUUID()}`;
        used.add(item.id);
    }
}

export function cardBlocks(raw, kind, { type, refresh, data }, previous = []) {
    const todo = type === 'TodoCard';
    const blocks = todo && (raw === undefined || (Array.isArray(raw) && !raw.length))
        ? [] : checkBlocks(raw, kind, refresh?.timezone);
    if (todo) {
        if (blocks.some(b => b.type === 'list' && !b.ordered))
            throw new PanelError('待办清单由详情生成，请只在 data.record.displayProps.items 中修改条目');
        if (todoBlocks(data, refresh?.timezone).length + blocks.length > 6)
            throw new PanelError('面板组件最多 6 项，含生成的待办清单');
    }
    if (!refresh && !todo) identifyChecklistItems(blocks, previous);
    return blocks;
}
