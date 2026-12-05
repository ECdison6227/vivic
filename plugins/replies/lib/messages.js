// Shared with clients: this module has no Node or OpenClaw imports.
import { Lexer } from 'marked';
import { cleanProse, containerEnd, inlineSpans, isJsonText, literalBlockEnd, safeTitle, summaryLead, summaryTitle, tableTitle } from './prose.js';

const cardInfo = /^card\b/i;
const cardHeader = /^card (summary|template|table|confirm|panel) (title|label)="([^"\r\n]+)"$/;
const panelTypes = new Set(['text', 'sentence', 'stats', 'countdown', 'progress', 'stages', 'list', 'table', 'links']);
const missingFence = '卡片缺少结束围栏';

// Explicit Vivic card headers and closers are part of the wire protocol.
const fenceLine = /^ {0,3}(`{3,}|~{3,})(.*)$/;
function fenceEnd(lines, start, marker) {
    let end = start + 1;
    for (; end < lines.length; end++) {
        const close = fenceLine.exec(lines[end]);
        if (close && close[1][0] === marker[0] && close[1].length >= marker.length && !close[2].trim()) break;
    }
    return end;
}

// Only a complete, unindented header can start an inferred fence.
function bareInfo(line) {
    if (line.startsWith('card ')) line = line.slice(5);
    if (line === 'links') return 'card links';
    if (/^(?:(?:summary|table|confirm) title|template label)="[^"`\r\n]+"$/.test(line)) return 'card ' + line;
    const bare = /^(table|confirm) title=([\p{L}\p{N}][^\s"'`=<>]*)$/u.exec(line);
    return bare && `card ${bare[1]} title="${bare[2]}"`;
}

function linksInfo(line) {
    const header = line.replace(/^card\s+/i, '');
    if (/^links\b/i.test(header)) return 'card ' + header;
}

const fieldsOf = line => line.split('|').map(field => field.trim());

function parseLinkUrl(url, allowRelative) {
    try {
        if (/^https?:\/\//i.test(url)) return new URL(url);
        if (allowRelative && url.startsWith('/')) return new URL(url, 'https://example.invalid');
        if (allowRelative && /^(?:api\.|localhost(?:[/:?#]|$)|(?:\d+\.){3}\d+\b|\[[\da-f:]+\]|[\w.-]+\.(?:local|lan|home\.arpa)\b|[\w-]+:\d+\b)/i.test(url))
            return new URL('https://' + url);
    } catch { /* Invalid link row. */ }
}

function linkUrl(line) {
    const fields = fieldsOf(line);
    const url = fields.at(-1);
    if (fields.length > 2 || !fields.every(Boolean) || /[\s\\<>|]/u.test(url)) return;
    return parseLinkUrl(url, false);
}

// URL normalizes alternate IPv4 spellings and compresses IPv6 before classification.
function localHost(hostname) {
    const host = hostname.toLowerCase().replace(/\.$/, '');
    if (host.startsWith('[')) {
        const ip = host.slice(1, -1);
        const mapped = /^::ffff:([\da-f]+):([\da-f]+)$/.exec(ip);
        if (mapped) {
            const word = parseInt(mapped[1], 16);
            return localHost(`${word >> 8}.${word & 255}.0.0`);
        }
        return ip === '::' || ip === '::1' || /^(?:f[cd][\da-f]{2}|fe[89ab][\da-f]):/.test(ip);
    }
    if (!host.includes('.') || /\.(?:localhost|local|lan|home\.arpa)$/.test(host)) return true;
    if (!/^\d+\.\d+\.\d+\.\d+$/.test(host)) return false;
    const [a, b] = host.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) ||
        (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
}

const gatewayRoute = /^\/(?:tools\/invoke|sessions\/[^/]+\/(?:kill|history)|oauth\/(?:provider|mcp)\/callback|__openclaw__|hooks|mcp|healthz?|readyz?|startupz?|api\/(?:nodes\/watch|chat\/media|artifacts\/download)|\.well-known\/oauth-(?:authorization-server|protected-resource))(?:\/|$)/i;

export function isApiUrl(url) {
    if (!url) return false;
    const path = url.pathname;
    if (localHost(url.hostname) || gatewayRoute.test(path) || /^\/j(?:\/|$)/.test(path) ||
        /\/j\/[\w-]{22}$/.test(path)) return true;
    // Documentation and interactive authorization can live on a versioned API host.
    if (/^\/(?:v\d+\/)?(?:docs?|documentation|guides?|reference)(?:\/|$)/i.test(path) ||
        /\/(?:auth|authorize|authorise|consent|login)\/?$/i.test(path) ||
        /^\/(?:v\d+\/)?(?:auth|oauth2?)(?:\/v\d+)?\/?$/i.test(path)) return false;
    return /^api\./i.test(url.hostname) || /\/api(?:\/|$)/i.test(path) ||
        /^\/(?:v\d+|(?:data|weather)\/v\d+)\/[^/]/i.test(path);
}

// Link rows may also refer to an endpoint by its root-relative path or API host.
const bareRowUrls = /(?:https?:\/\/|(?<![^\s|`\[｜(（，「：、])\/|\bapi\.|(?<![\w.-])(?=(?:localhost\b|(?:\d+\.){3}\d+\b|\[[\da-f:]+\]|[\w.-]+\.(?:local|lan|home\.arpa)\b|[\w-]+:\d+\b)))(?:(?!https?:\/\/)[^\s<>"`|｜（），。！？；、])+/gi;
const endpoint = address => isApiUrl(parseLinkUrl(address, true));
function bareEndpoint(address) {
    // An unmatched closing bracket terminates a parenthesized URL in prose.
    // These bounds are for classification only. Removal always uses the enclosing field or line.
    let depth = 0;
    for (const match of address.matchAll(/[()]/g)) {
        depth += match[0] === '(' ? 1 : -1;
        if (depth < 0) return endpoint(address.slice(0, match.index)) ||
            (!/^\)+$/.test(address.slice(match.index)) && endpoint(address));
    }
    return endpoint(address);
}
export function containsEndpoint(field) {
    return inlineSpans(field, bareRowUrls).some(({ start, end, url, labelEnd }) => {
        if (url && labelEnd === undefined)
            return field[start] === '<' ? endpoint(url) : bareEndpoint(url);
        if (url && endpoint(url)) return true;
        // Also inspect visible labels and inline examples. A parsed destination is checked only once.
        const visible = field.slice(start, labelEnd ?? end);
        return [...visible.matchAll(bareRowUrls)].some(([address]) => bareEndpoint(address));
    });
}

function filterLinkLine(line) {
    // Pipes inside a Markdown label, destination or code span belong to that span.
    const spans = inlineSpans(line, bareRowUrls);
    const fields = [];
    let start = 0, span = 0;
    for (const separator of line.matchAll(/(?<!\\)[|｜]/gu)) {
        while (span < spans.length && spans[span].end <= separator.index) span++;
        if (spans[span]?.start <= separator.index) continue;
        fields.push(line.slice(start, separator.index));
        start = separator.index + 1;
    }
    fields.push(line.slice(start));
    const kept = fields.map(field => containsEndpoint(field) ? undefined : field);
    if (kept.every((field, i) => field === fields[i])) return line;
    const rows = [];
    for (let i = 0; i < fields.length; i++) {
        const field = kept[i]?.trim();
        if (!field) continue;
        // A plain label belongs to the following link, including when that link is removed.
        if (i + 1 < fields.length && !inlineSpans(field, bareRowUrls).some(s => s.url) &&
            inlineSpans(fields[i + 1], bareRowUrls).some(s => s.url)) {
            const target = kept[++i]?.trim();
            if (target) rows.push(field + ' | ' + target);
        } else rows.push(field);
    }
    return rows.length ? rows.join('\n') : undefined;
}

function validConfirm(lines) {
    return lines.every((line, index) => {
        const fields = fieldsOf(line);
        return fields.length === 2 && fields.every(Boolean) && (fields[0] !== '合计' || index === lines.length - 1);
    });
}

function cells(line) {
    // An escaped pipe is cell content. Outer pipes are optional in GFM.
    const columns = line.trim().replace(/\\./g, 'x').split('|');
    if (columns[0] === '') columns.shift();
    if (columns.at(-1) === '') columns.pop();
    return columns;
}

function validTable(lines) {
    if (lines.length < 2 || lines.some(line => !line.trim())) return false;
    const header = cells(lines[0]);
    const divider = cells(lines[1]);
    return lines.slice(0, 2).some(line => line.replace(/\\./g, '').includes('|')) &&
        header.length > 0 && divider.length === header.length && divider.every(s => /^:?-+:?$/.test(s.trim()));
}

function readPanel(body) {
    let card;
    try { card = JSON.parse(body.trim()); }
    catch { return; }
    if (!Array.isArray(card?.blocks)) return { card };
    const blocks = card.blocks;
    const valid = body.length <= 8000 && blocks.length >= 1 && blocks.length <= 4 &&
        blocks.every(block => panelTypes.has(block?.type));
    const hasEndpoint = url => typeof url === 'string' && (endpoint(url) || containsEndpoint(url));
    card.blocks = blocks.filter(block => {
        if (block?.type === 'links') {
            if (!Array.isArray(block.items)) return false;
            block.items = block.items.filter(item => !hasEndpoint(item?.url));
            return block.items.length > 0;
        }
        if (block?.type === 'list' && Array.isArray(block.items)) {
            for (const item of block.items) if (hasEndpoint(item?.url)) delete item.url;
        }
        return true;
    });
    if (!valid || !card.blocks.length) return { card };
    const normalized = JSON.stringify({ title: card.title, icon: card.icon, blocks: card.blocks });
    return { card, body: normalized.length <= 8000 ? normalized : undefined };
}

// Only render display fields from a rejected panel. URLs, metadata and JSON syntax stay out of prose.
function panelBlockText(block) {
    const words = values => values.filter(v => typeof v === 'string' || typeof v === 'number').join(' ');
    const array = value => Array.isArray(value) ? value : [];
    return [
        block?.title, block?.text, array(block?.runs).map(run => typeof run?.text === 'string' ? run.text : '').join(''),
        block?.aside, block?.empty,
        ...array(block?.items).map(item => words([item?.title, item?.label, item?.value, item?.unit, item?.suffix,
            item?.day, item?.date, item?.tag, item?.note, ...array(item?.lines)])),
        words(array(block?.columns)), ...array(block?.rows).map(row => words(array(row?.cells ?? row))),
    ].filter(v => typeof v === 'string' && v.trim()).join('\n');
}

function cardMessage(info, type, title, body) {
    // A Markdown example in a summary can itself end with three backticks.
    let width = 3;
    for (const closer of body.matchAll(/^ {0,3}(`{3,})[ \t]*$/gm)) width = Math.max(width, closer[1].length + 1);
    const marker = '`'.repeat(width);
    return { type, title, body, text: marker + info + '\n' + body + '\n' + marker };
}

function nestedCard(lines) {
    return Lexer.lex(lines.join('\n')).some(token => token.type === 'code' && cardInfo.test(token.lang ?? ''));
}

function readCard(info, lines, closed, inferred = false) {
    const sourceLines = lines;
    const linksHeader = /^card\s+links\b/i.test(info);
    const header = cardHeader.exec(info);
    const type = info === 'card links' ? 'links' : header?.[1];
    const title = header?.[3].trim();
    let filtered = false;
    if (type === 'links') {
        const kept = lines.map(filterLinkLine);
        filtered = kept.some((line, index) => line !== lines[index]);
        lines = kept.flatMap(line => line === undefined ? [] : line.split('\n'));
        if (filtered && !lines.some(line => line.trim()))
            return closed ? { type: 'empty-links' } : { type: 'empty-links', issue: missingFence };
    }
    const body = lines.join('\n');
    const panelHeader = /^card\s+panel\b/i.test(info);
    const panel = panelHeader && readPanel(body);
    let issue;
    if (!closed) issue = missingFence;
    else if (!type || info.includes('`')) issue = '卡片类型或标题格式无效';
    else if (header && (!title || header[2] !== (type === 'template' ? 'label' : 'title'))) issue = '卡片缺少正确的 title 或 label';
    else if (!body.trim()) issue = '卡片正文为空';
    else if (type === 'panel' && !panel?.body) issue = '面板正文或组件无效';
    else if (type === 'summary' ? nestedCard(lines) : lines.some(line => /^ {0,3}(`{3,}|~{3,})\s*card\b/i.test(line))) issue = '卡片中出现另一张卡片';
    else if (type === 'links' && !lines.every(line => linkUrl(line))) issue = '链接行需要网址或「标题 | 网址」';
    else if (type === 'confirm' && !validConfirm(lines)) issue = '核对行需要「项目 | 值」，合计只能放在末行';
    else if (type === 'table' && !validTable(lines)) issue = '表格缺少有效的 GFM 表头或分隔行';
    else if (type !== 'summary' && lines.some(line => /^ {0,3}`{3,}[\t ]*$/.test(line))) issue = '正文含有卡片结束围栏';
    if (issue) {
        if (linksHeader) {
            // Downgraded prose has no field boundaries. Only complete original lines survive.
            lines = sourceLines.filter(line => !containsEndpoint(line));
            filtered = lines.length !== sourceLines.length || containsEndpoint(info);
            if (filtered && !lines.some(line => line.trim())) return { type: 'empty-links', issue };
        }
        // An ambiguous bare header stays prose unless we removed an endpoint from its body.
        if (inferred && !filtered) return;
        let name = title;
        if (panelHeader) {
            if (typeof panel?.card?.title === 'string') name = panel.card.title.trim() || title;
            name ||= '卡片';
            lines = Array.isArray(panel?.card?.blocks) ? panel.card.blocks.map(panelBlockText).filter(Boolean) : [];
        }
        const readable = [name, lines.join('\n')].filter(Boolean).join('\n') || (linksHeader ? 'links' : info);
        // After removing the outer fence, its literal contents must not open another fence.
        const text = readable.split('\n').map(line => bareInfo(line) ? '\\' + line :
            line.replace(/^( {0,3})(?=`{3,}|~{3,})/, '$1\\')).join('\n');
        return { type: 'text', text, issue };
    }
    if (type === 'panel') {
        const original = typeof panel.card.title === 'string' ? panel.card.title : title;
        const clean = original.replace(/[\r\n\u2028\u2029]/g, '').replaceAll('"', '”').replaceAll('`', "'").trim();
        const name = [...clean].slice(0, 40).join('') || '卡片';
        return cardMessage(`card panel title="${name}"`, type, name, panel.body);
    }
    const content = type === 'links' || type === 'confirm' ? lines.map(line => fieldsOf(line).join(' | ')).join('\n') : body;
    return cardMessage(info, type, title, content);
}

function inferCard(lines, start, info) {
    const bodyStart = start + 1;
    if (!lines[bodyStart]?.trim()) return;
    const freeform = /^card (summary|template) /.test(info);
    let end = bodyStart;
    while (end < lines.length) {
        if (fenceLine.test(lines[end]) || bareInfo(lines[end])) break;
        if (lines[end].trim()) { end++; continue; }
        if (!freeform) break;
        let next = end + 1;
        while (next < lines.length && !lines[next].trim()) next++;
        if (next === lines.length || fenceLine.test(lines[next]) || bareInfo(lines[next])) break;
        // A short ordinary paragraph after a blank belongs to the conversation.
        // Lists and headings are evidence that the Markdown body continues.
        let tail = next + 1;
        while (tail < lines.length && lines[tail].trim() && !fenceLine.test(lines[tail]) && !bareInfo(lines[tail])) tail++;
        const structured = /^(?:#{1,6}\s|[-*+]\s|\d+[.)]\s|>\s|\|)/.test(lines[next]);
        if (!structured && [...lines.slice(next, tail).join('\n')].length <= 120) break;
        end = tail;
    }
    if (info.startsWith('card table ')) {
        let row = bodyStart + 2;
        while (row < end && tableRow(lines[row]) && !startsTable(lines, row)) row++;
        end = Math.min(end, row);
    }
    const body = lines.slice(bodyStart, end);
    const message = readCard(info, body, true, true);
    if (!message) return;
    // Keep a possible opening fence (and its example) intact if a matching closer follows.
    if (/^```[ \t]*$/.test(lines[end] ?? '') && !lines[end + 1]?.trim() &&
        !lines.slice(end + 1).some(line => /^ {0,3}`{3,}[ \t]*$/.test(line))) end++;
    return { message, end };
}

const tableIndent = line => /^(?: {4}| {0,3}[\t>])/.test(line);
const tableRow = line => !tableIndent(line) && line.replace(/\\./g, '').includes('|');
function startsTable(lines, index) {
    const divider = lines[index + 1];
    return Boolean(divider && /-/.test(divider) && !tableIndent(lines[index]) &&
        !tableIndent(divider) && validTable([lines[index], divider]));
}

function parseReply(text) {
    const lines = text.replace(/\r\n?/g, '\n').split('\n');
    const messages = [];
    let hasCard = false;
    let prose = [];
    function flush() {
        if (prose.length) messages.push({ type: 'text', text: prose.join('\n') });
        prose = [];
    }
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const open = fenceLine.exec(line);
        if (!open || !cardInfo.test(open[2].trim())) {
            const end = Math.max(literalBlockEnd(lines, i), containerEnd(lines, i));
            if (end >= 0) {
                for (let j = i; j <= end; j++) prose.push(lines[j]);
                i = end;
                continue;
            }
            if (open) { // Backticks in the info string make this an ordinary line.
                prose.push(line);
                continue;
            }
        }
        if (!open) {
            const info = !prose.length && (bareInfo(line) || (/^(?:card\s+|links\s+\w+=)/i.test(line) && linksInfo(line)));
            const inferred = info && inferCard(lines, i, info);
            if (inferred) {
                flush();
                hasCard = true;
                messages.push(inferred.message);
                i = inferred.end - 1;
                continue;
            }
            if (startsTable(lines, i)) {
                // A standalone title may be separated from the table by a Markdown blank line.
                const previous = messages.at(-1);
                const titleLines = prose.length ? prose : previous?.type === 'text' ? previous.text.split('\n') : [];
                const title = tableTitle(titleLines.at(-1) ?? '');
                if (title) {
                    titleLines.pop();
                    if (titleLines !== prose) {
                        if (titleLines.length) previous.text = titleLines.join('\n');
                        else messages.pop();
                    }
                }
                flush();
                let end = i + 2;
                while (end < lines.length && tableRow(lines[end]) && !fenceLine.test(lines[end]) && !startsTable(lines, end)) end++;
                const name = safeTitle(title ?? '') || '表格';
                messages.push(cardMessage(`card table title="${name}"`, 'table', name, lines.slice(i, end).join('\n')));
                hasCard = true;
                i = end - 1;
                continue;
            }
            if (line.trim()) prose.push(line);
            else flush();
            continue;
        }
        const [, marker, rawInfo] = open;
        const info = rawInfo.trim();
        const end = fenceEnd(lines, i, marker);
        flush();
        hasCard = true;
        const body = lines.slice(i + 1, end);
        // Some replies place just "card" on the fence and the header on the next line.
        const first = body[0] ?? '';
        const innerInfo = info.toLowerCase() === 'card' && (bareInfo(first) || linksInfo(first));
        const message = readCard(innerInfo || info, innerInfo ? body.slice(1) : body, end < lines.length);
        messages.push(message);
        i = end;
    }
    flush();
    return { messages, hasCard };
}

const chars = text => [...text].length;

// Recover only a complete payment review. Preserve the request and transcribe the supplied rows verbatim.
function paymentReview(text) {
    const lines = text.split(/\r?\n/).filter(line => line.trim());
    if (lines.length < 3) return;
    const request = /^请(?:核对后再)?确认(?:是否)?(?:付款|支付)[。？！?!]?$/u;
    const first = request.test(lines[0]);
    if (!first && !request.test(lines.at(-1))) return;
    const rows = (first ? lines.slice(1) : lines.slice(0, -1)).map(line =>
        /^(项目|商品|票种|票数|数量|单价|日期|时间|合计)\s*[|：:]\s*([^|`\r\n]+)$/u.exec(line));
    if (rows.some(row => !row) || rows.at(-1)[1] !== '合计') return;
    const amount = rows.at(-1)[2].trim();
    if (!/^(?:[¥￥]\s*\d+(?:\.\d{1,2})?(?:\s*元)?|\d+(?:\.\d{1,2})?\s*元)$/u.test(amount)) return;
    const body = rows.map(([, label, value]) => label + ' | ' + value.trim());
    if (!validConfirm(body)) return;
    const card = cardMessage('card confirm title="付款核对"', 'confirm', '付款核对', body.join('\n'));
    const prompt = { type: 'text', text: first ? lines[0] : lines.at(-1) };
    return first ? [prompt, card] : [card, prompt];
}

function mergeText(target, source) {
    target.text += '\n' + source.text;
    if (source.issue) target.issue ??= source.issue;
}

function limitText(messages) {
    let count = messages.filter(m => m.type === 'text').length;
    if (count <= 3) return messages;
    // First pack consecutive paragraphs into short bubbles on the same side of a card.
    const packed = [];
    for (const message of messages) {
        const last = packed.at(-1);
        if (message.type === 'text' && last?.type === 'text' && chars(last.text) + 1 + chars(message.text) <= 120) {
            mergeText(last, message);
            count--;
        } else packed.push(message);
    }
    // When 120 characters and the count cap conflict, preserve the content.
    const result = [];
    for (const message of packed) {
        const last = result.at(-1);
        if (count > 3 && message.type === 'text' && last?.type === 'text') {
            mergeText(last, message);
            count--;
        } else result.push(message);
    }
    // A card is a hard boundary, even when more than three text runs remain.
    return result;
}

const missingLink = '这里没有可打开的网页链接。';
// Remove a card-directed clause, preserving other facts in the same paragraph.
// If the direction is ambiguous between two cards, keep it for the surviving card.
const cardDirection = /(?:^|(?<=[\n。！？；，：]))[ \t]*(\*\*|__|)(?:详情|说明)?(?:请|可以|可)?(?:点(?:击|开)?|打开|查看|参见|见)(上方|上面|下方|下面|这张|该)?的?(?:链接卡片?|卡片)(?:中|里)?(?:查看|看|阅读|了解|获取|完成)?(?:更多|详细|报名|授权|活动)?(?:详情|说明|链接|内容)?[ \t]*(?:[。！：，]\1|\1(?:[。！：，]|(?=\n|$)))/gu;

function resolveEmptyLinks(messages) {
    if (!messages.some(m => m.type === 'empty-links')) return messages;
    return messages.flatMap((message, i) => {
        if (message.type === 'empty-links') return [{ ...message, type: 'text', text: missingLink }];
        const before = messages[i - 1]?.type, after = messages[i + 1]?.type;
        if (message.type !== 'text' || message.issue || (before !== 'empty-links' && after !== 'empty-links')) return [message];
        const text = cleanProse(message.text, prose => prose.replace(cardDirection, (clause, _emphasis, where) => {
            if (where === '上方' || where === '上面') return before === 'empty-links' ? '' : clause;
            if (where === '下方' || where === '下面') return after === 'empty-links' ? '' : clause;
            return [before, after].some(type => type && type !== 'text' && type !== 'empty-links') ? clause : '';
        }));
        return text.trim() ? [{ ...message, text }] : [];
    });
}

function organize(text) {
    const parsed = parseReply(text);
    if (!parsed.hasCard) {
        const review = paymentReview(text);
        if (review) return { messages: review, changed: true };
    }
    const raw = resolveEmptyLinks(parsed.messages.flatMap(message => message.type === 'text' && message.issue
        ? parseReply(message.text).messages.map(part => ({ ...part, issue: message.issue }))
        : [message]));
    let changed = parsed.hasCard;
    const messages = [];
    let total = 0, first = -1;
    for (const [index, message] of raw.entries()) {
        if (message.type !== 'text') { messages.push(message); continue; }
        const cleaned = cleanProse(message.text);
        if (cleaned !== message.text) changed = true;
        if (!cleaned.trim()) continue;
        if (first < 0) first = index;
        // Paragraph separators are layout, including after two paragraphs merge.
        total += chars(cleaned.replaceAll('\n', ''));
        messages.push({ ...message, text: cleaned });
    }
    if (total > 240 && messages.every(m => m.type === 'text')) {
        const paragraphs = raw.slice(first).map(m => m.text);
        const title = summaryTitle(paragraphs);
        const { lead, rest } = summaryLead(paragraphs[0]);
        const body = [rest, ...paragraphs.slice(1)].filter(Boolean).join('\n\n');
        const summary = cardMessage(`card summary title="${title}"`, 'summary', title, body);
        const issue = raw.find(m => m.issue)?.issue;
        if (issue) summary.issue = issue;
        return { messages: [{ type: 'text', text: lead || (chars(title) <= 120 ? title : '详情') }, summary], changed: true };
    }
    const limited = limitText(messages);
    return { messages: limited, changed: changed || limited !== messages };
}

const serialize = messages => messages.map(m => m.text).join('\n\n');

function normalizeReply(text) {
    if (isJsonText(text)) return { messages: [{ type: 'text', text }], changed: false };
    let result = organize(text);
    if (!result.changed) return result;
    // Removing decoration or joining lines can expose a bare card header or a
    // table. Resolve it here so reading a guarded payload produces the same cards.
    let wire = serialize(result.messages);
    while (wire !== text) {
        text = wire;
        const next = organize(text);
        if (!next.changed) break;
        wire = serialize(next.messages);
        if (wire === text) break;
        const issue = result.messages.find(m => m.issue)?.issue;
        if (issue && next.messages.length) next.messages[0].issue ??= issue;
        result = next;
    }
    return result;
}

export function splitReply(text) {
    return normalizeReply(text).messages;
}

export function guardReply(text) {
    const { messages, changed } = normalizeReply(text);
    return changed ? serialize(messages) : text;
}
