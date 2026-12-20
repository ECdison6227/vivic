// Shared with clients: this module has no Node or OpenClaw imports.
import { Lexer } from 'marked';
import { cleanProse, containerEnd, inlineSpans, isJsonText, literalBlockEnd, safeTitle, summaryLead, summaryTitle, tableTitle } from './prose.js';

import { bareEndpoint, bareRowUrls, endpoint, parseLinkUrl, readPanelBlocks } from './panel.js';
export { isApiUrl } from './panel.js';

const cardInfo = /^card\b/i;
const cardHeader = /^card (summary|template|table|confirm|panel) (title|label)="([^"\r\n]+)"$/;
const mediaDirectiveLine = /^[ \t]*MEDIA:\s*\S/i;
const cardMediaLine = /^\s*MEDIA:/;
const AUTO_SUMMARY_THRESHOLD = 400;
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

function linkUrl(line) {
    const fields = fieldsOf(line);
    const url = fields.at(-1);
    if (fields.length > 2 || !fields.every(Boolean) || /[\s\\<>|]/u.test(url)) return;
    return parseLinkUrl(url, false);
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
    const { display, blocks } = readPanelBlocks(card.blocks);
    card.blocks = display;
    if (body.length > 8000 || !blocks.length) return { card };
    const normalized = JSON.stringify({ title: card.title, icon: card.icon, blocks });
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

// Distinguish actual attachment/path directives from normal prose like "MEDIA: Facebook 100 元".
function looksLikeMediaDirectivePayload(text) {
    const payload = text.slice('MEDIA:'.length).trim();
    if (!payload) return false;
    // Any URL scheme, Unix/Windows/home/relative path, or bare filename with extension (e.g. openclaw.json, .env)
    return /^(?:\/|~\/|\.\.?\/|[a-z]:\\|(?:https?|file|javascript|data):)/i.test(payload) ||
        /^[^\s]+\.[a-z0-9]{1,10}(?:\s|$)/i.test(payload) ||
        /^\.env(?:\b|$)/i.test(payload);
}

// Hoisting turns inert card text into an attachment request. Accept one source
// only, and leave the actual file access checks to the host.
function safeCardMedia(text) {
    const path = text.slice('MEDIA:'.length).trim();
    if (!path || path.length > 4096 || /[\s\p{Cc}\\<>"'|`]/u.test(path) ||
        /(?:^|\/)\.\.(?:\/|$)|%(?:2e|2f|5c|25)/i.test(path)) return false;
    if (/^https:\/\//i.test(path)) {
        const url = parseLinkUrl(path, false);
        return url && !url.username && !url.password && !endpoint(path) && !url.hostname.endsWith('.internal');
    }
    // Only the host's media tree, sandbox/agent workspace, temporary exports and relative attachments.
    // Exclude hidden components, other home paths and encoded or compound paths.
    const relative = path.replace(/^(?:(?:\/(?:Users|home)\/[\w.-]+|\/root|~)\/\.openclaw\/(?:media|workspace)\/|\/workspace\/|\/(?:private\/)?tmp\/|\.\/)/, '');
    if (!relative.split('/').every(part => /^[\p{L}\p{N}_-][\p{L}\p{N}\p{M}._()@+-]*$/u.test(part))) return false;
    if (/(?:^|\/)(?:credentials?|secrets?|tokens?|auth-profiles|memory|id_(?:rsa|ed25519))(?:[./]|$)/i.test(relative)) return false;
    if (/(?:^|\/)(?:(?:openclaw|config|models)\.json5?|(?:agents|soul|user|identity|tools|heartbeat|bootstrap)\.md)$/i.test(relative)) return false;
    return /\.[a-z0-9]{1,10}$/i.test(relative) && !/\.(?:key|pem|p12|pfx|kdbx)$/i.test(relative);
}

function extractCardMedia(lines, skipHoist = false) {
    const media = [];
    if (skipHoist || !lines.some(line => cardMediaLine.test(line))) return { body: lines, media };
    const spans = inlineSpans(lines.join('\n'));
    let literalEnd = -1, offset = 0, span = 0;
    const body = lines.filter((line, i) => {
        const start = offset;
        offset += line.length + 1;
        if (i <= literalEnd) return true;
        literalEnd = literalBlockEnd(lines, i);
        if (literalEnd >= i || !cardMediaLine.test(line)) return true;
        // Preserve structured table/confirm rows like "MEDIA: item | 100元".
        if (line.includes('|')) return true;
        // A multiline code span or link label can contain a directive on its own line.
        while (spans[span]?.end <= start) span++;
        if (spans[span]?.start < start) return true;
        const text = line.trim();
        if (safeCardMedia(text)) {
            media.push({ type: 'media', text });
            return false;
        }
        // Keep ordinary prose lines (e.g. "MEDIA: Facebook 100 元") intact; strip only unsafe path directives.
        return !looksLikeMediaDirectivePayload(text);
    });
    if (body.length === lines.length) return { body: lines, media };
    // A blank separating the attachment from a table or link must not invalidate the card.
    const first = body.findIndex(line => line.trim());
    return { body: first < 0 ? [] : body.slice(first, body.findLastIndex(line => line.trim()) + 1), media };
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
        let text = readable.split('\n').map(line => bareInfo(line) ? '\\' + line :
            line.replace(/^( {0,3})(?=`{3,}|~{3,})/, '$1\\')).join('\n');
        // Titles, panel display fields and literal examples must stay inert on downgrade.
        if (/MEDIA:/i.test(text)) text = cleanProse(text).replace(/^([^\S\n]*)(?=MEDIA:)/gim, '$1\\');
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
        if (fenceLine.test(lines[end]) || bareInfo(lines[end]) || mediaDirectiveLine.test(lines[end])) break;
        if (lines[end].trim()) { end++; continue; }
        if (!freeform) break;
        let next = end + 1;
        while (next < lines.length && !lines[next].trim()) next++;
        if (next === lines.length || fenceLine.test(lines[next]) || bareInfo(lines[next]) || mediaDirectiveLine.test(lines[next])) break;
        // A short ordinary paragraph after a blank belongs to the conversation.
        // Lists and headings are evidence that the Markdown body continues.
        let tail = next + 1;
        while (tail < lines.length && lines[tail].trim() && !fenceLine.test(lines[tail]) && !bareInfo(lines[tail]) && !mediaDirectiveLine.test(lines[tail])) tail++;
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

const asciiAutoUrl = /^https?:\/\/[\x21-\x7E]+$/i;
const mdAutoUrlUnsafe = /[()<>|[\]"'`\\]/;
const bareAutoUrlUnsafe = /[,;!"'<>()[\]`|\\]/;
const htmlEntityRe = /&(?:#\d+|#x[0-9a-f]+|[a-z][a-z0-9]+);/i;

function cleanAutoLinkUrl(url, markdown) {
    if (!url || !asciiAutoUrl.test(url)) return;
    if (markdown) {
        if (mdAutoUrlUnsafe.test(url)) return;
        url = url.replace(/&(?:amp|AMP);/g, '&');
        if (htmlEntityRe.test(url)) return;
    } else {
        if (bareAutoUrlUnsafe.test(url) || url.endsWith('.') || url.endsWith(':') || htmlEntityRe.test(url)) return;
    }
    const parsed = parseLinkUrl(url, false);
    if (!parsed || containsEndpoint(url)) return;
    if (parsed.pathname.split('/').some(seg => seg.toLowerCase() === 'api')) return;
    return url;
}

function parseAutoLinkRow(line) {
    if (!line || tableIndent(line) || fenceLine.test(line)) return;
    const stripped = line.trim().replace(/^(?:[-*+]\s+|\d+[.)]\s+)/, '').trim();
    if (!stripped || stripped.includes('`') || containsEndpoint(stripped)) return;
    if (stripped.startsWith('[') && stripped.endsWith(')')) {
        const tokens = Lexer.lexInline(stripped);
        if (tokens.length === 1 && tokens[0].type === 'link' && tokens[0].raw === stripped && !tokens[0].title) {
            const title = (tokens[0].text ?? '').trim();
            const rawHref = (tokens[0].href ?? '').trim();
            const url = cleanAutoLinkUrl(rawHref, true);
            if (title && !/[|`\r\n]/.test(title) && !containsEndpoint(title) && url) {
                const row = title + ' | ' + url;
                if (linkUrl(row)) return row;
            }
        }
        return;
    }
    const bare = /^(https?:\/\/[\x21-\x7E]+)$/i.exec(stripped);
    if (bare) {
        const url = cleanAutoLinkUrl(bare[1], false);
        if (url && linkUrl(url)) return url;
    }
}

function hasUnclosedInlineCode(lines) {
    let opener = 0;
    for (const line of lines) {
        let i = 0;
        while (i < line.length) {
            if (!opener && line[i] === '\\' && i + 1 < line.length) {
                i += 2;
                continue;
            }
            if (line[i] === '`') {
                let j = i;
                while (j < line.length && line[j] === '`') j++;
                const len = j - i;
                if (!opener) opener = len;
                else if (len === opener) opener = 0;
                i = j;
                continue;
            }
            i++;
        }
    }
    return opener > 0;
}

function startsAutoLinks(lines, index, prose) {
    if (hasUnclosedInlineCode(prose)) return false;
    if (startsTable(lines, index) || startsTable(lines, index + 1)) return false;
    return Boolean(parseAutoLinkRow(lines[index]) && parseAutoLinkRow(lines[index + 1]));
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
            const literalEnd = literalBlockEnd(lines, i);
            if (literalEnd >= 0) {
                for (let j = i; j <= literalEnd; j++) prose.push(lines[j]);
                i = literalEnd;
                continue;
            }
            const blockEnd = containerEnd(lines, i);
            if (blockEnd >= 0) {
                for (let j = i; j <= blockEnd; j++) {
                    const innerLiteral = literalBlockEnd(lines, j);
                    if (innerLiteral >= j) {
                        const stop = Math.min(innerLiteral, blockEnd);
                        for (let k = j; k <= stop; k++) prose.push(lines[k]);
                        j = stop;
                        continue;
                    }
                    if (mediaDirectiveLine.test(lines[j])) {
                        flush();
                        messages.push({ type: 'media', text: lines[j].trim() });
                    } else {
                        prose.push(lines[j]);
                    }
                }
                i = blockEnd;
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
            if (startsAutoLinks(lines, i, prose)) {
                flush();
                const linkRows = [];
                let end = i;
                while (end < lines.length && !startsTable(lines, end)) {
                    const row = parseAutoLinkRow(lines[end]);
                    if (!row) break;
                    linkRows.push(row);
                    end++;
                }
                messages.push(cardMessage('card links', 'links', undefined, linkRows.join('\n')));
                hasCard = true;
                i = end - 1;
                continue;
            }
            if (mediaDirectiveLine.test(line)) {
                flush();
                messages.push({ type: 'media', text: line.trim() });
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
        const source = lines.slice(i + 1, end);
        // Some replies place just "card" on the fence and the header on the next line.
        const rawFirst = source[0] ?? '';
        const rawInner = info.toLowerCase() === 'card' && (bareInfo(rawFirst) || linksInfo(rawFirst));
        const effectiveHeader = rawInner || info;
        // Verbatim copy templates must keep literal MEDIA: instructions intact.
        const isTemplate = /^card\s+template\b/i.test(effectiveHeader);
        const { body, media } = extractCardMedia(source, isTemplate);
        const first = body[0] ?? '';
        const innerInfo = info.toLowerCase() === 'card' && (bareInfo(first) || linksInfo(first));
        const content = innerInfo ? body.slice(1) : body;
        if (body.length === source.length || content.some(line => line.trim()))
            messages.push(readCard(innerInfo || info, content, end < lines.length));
        messages.push(...media);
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
    for (const message of raw) {
        if (message.type !== 'text') { messages.push(message); continue; }
        const cleaned = cleanProse(message.text);
        if (cleaned !== message.text) changed = true;
        if (!cleaned.trim()) continue;
        messages.push({ ...message, text: cleaned });
    }
    if (messages.every(m => m.type === 'text' || m.type === 'media')) {
        // Group prose runs around media directives so image-text ordering stays intact
        // and only a contiguous prose run exceeding the threshold folds into a summary card.
        const segments = [];
        let run = [];
        const pushRun = () => {
            if (run.length) {
                segments.push({ type: 'run', entries: run });
                run = [];
            }
        };
        for (const entry of raw) {
            if (entry.type === 'media') {
                pushRun();
                segments.push({ type: 'media', message: entry });
            } else if (entry.type === 'text') {
                run.push(entry);
            }
        }
        pushRun();
        let folded = false;
        const grouped = [];
        for (const segment of segments) {
            if (segment.type === 'media') {
                grouped.push(segment.message);
                continue;
            }
            let runTotal = 0;
            let runFirst = -1;
            const cleanedRun = [];
            for (const [idx, entry] of segment.entries.entries()) {
                const cleaned = cleanProse(entry.text);
                if (!cleaned.trim()) continue;
                if (runFirst < 0) runFirst = idx;
                runTotal += chars(cleaned.replaceAll('\n', ''));
                cleanedRun.push({ ...entry, text: cleaned });
            }
            if (runTotal > AUTO_SUMMARY_THRESHOLD) {
                folded = true;
                const paragraphs = segment.entries.slice(runFirst).map(m => m.text);
                const title = summaryTitle(paragraphs);
                const { lead, rest } = summaryLead(paragraphs[0]);
                const body = [rest, ...paragraphs.slice(1)].filter(Boolean).join('\n\n');
                const summary = cardMessage(`card summary title="${title}"`, 'summary', title, body);
                const issue = segment.entries.find(m => m.issue)?.issue;
                if (issue) summary.issue = issue;
                grouped.push({ type: 'text', text: lead || (chars(title) <= 120 ? title : '详情') }, summary);
            } else {
                grouped.push(...cleanedRun);
            }
        }
        if (folded) {
            const limited = limitText(grouped);
            return { messages: limited, changed: true };
        }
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
