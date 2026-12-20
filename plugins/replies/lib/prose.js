import { Lexer } from 'marked';

// Marked strips quote prefixes and list indentation in child tokens. Their
// physical line numbers stay aligned with the original source, including tabs.
const blockCache = new WeakMap();
function markdownBlocks(lines) {
    if (blockCache.has(lines)) return blockCache.get(lines);
    const literals = new Map(), containers = new Map(), prose = new Set();
    function visit(tokens, line) {
        let hasCode = false;
        for (const token of tokens) {
            const breaks = token.raw.split('\n').length - 1;
            const end = line + breaks - Number(token.raw.endsWith('\n'));
            if (token.type === 'code' || token.type === 'html' || token.type === 'def') {
                literals.set(line, end);
                hasCode = true;
            } else if (['list', 'list_item', 'blockquote'].includes(token.type)) {
                if (visit(token.items ?? token.tokens, line)) {
                    containers.set(line, end);
                    hasCode = true;
                }
            } else if (token.type !== 'space') {
                prose.add(line);
                if (token.tokens && hasInlineLiteral(token.tokens)) hasCode = true;
            }
            line += breaks;
        }
        return hasCode;
    }
    visit(Lexer.lex(lines.join('\n')), 0);
    const blocks = { literals, containers, prose };
    blockCache.set(lines, blocks);
    return blocks;
}

function hasInlineLiteral(tokens) {
    return tokens.some(token => token.type === 'codespan' || token.type === 'html' ||
        (token.tokens && hasInlineLiteral(token.tokens)));
}

export function containerEnd(lines, start) {
    return markdownBlocks(lines).containers.get(start) ?? -1;
}

function inlineLiterals(text) {
    const spans = [];
    function visit(tokens, offset) {
        let rawHtml = false;
        for (const token of tokens) {
            if (token.type === 'codespan' || token.type === 'html' || rawHtml)
                spans.push({ start: offset, end: offset + token.raw.length });
            else if (token.tokens && hasInlineLiteral(token.tokens)) {
                const inner = token.tokens.map(child => child.raw).join('');
                const start = token.raw.indexOf(inner);
                if (start >= 0) visit(token.tokens, offset + start);
            }
            offset += token.raw.length;
            if (token.type === 'html') rawHtml = token.inRawBlock;
        }
    }
    visit(Lexer.lexInline(text), 0);
    return spans;
}

const timezones = new Map([
    ['Asia/Shanghai', '北京时间'], ['Asia/Hong_Kong', '香港时间'], ['Asia/Taipei', '台北时间'],
    ['Asia/Tokyo', '东京时间'], ['Asia/Seoul', '首尔时间'], ['Asia/Singapore', '新加坡时间'],
    ['Europe/London', '伦敦时间'], ['Europe/Paris', '巴黎时间'], ['Europe/Berlin', '柏林时间'],
    ['America/New_York', '纽约时间'], ['America/Chicago', '芝加哥时间'], ['America/Los_Angeles', '洛杉矶时间'],
    ['Australia/Sydney', '悉尼时间'], ['Etc/UTC', '协调世界时'],
]);
const heading = /^ {0,3}#{1,6}[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/;
const separator = /^\s*(?:-{3,}|\*{3,})\s*$/;
// An inline link destination may contain balanced parentheses, escaped
// punctuation, an angle-bracketed URL, or a quoted title after whitespace.
function linkEnd(text, open) {
    if (text[open] !== '(') return;
    let depth = 1, quote = '';
    for (let i = open + 1; i < text.length; i++) {
        const c = text[i];
        if (c === '\\') { i++; continue; }
        if (quote) {
            if (c === quote) quote = '';
        } else if (c === '<' && depth === 1) quote = '>';
        else if ((c === '"' || c === "'") && /\s/.test(text[i - 1])) quote = c;
        else if (c === '(') depth++;
        else if (c === ')' && --depth === 0) return i + 1;
    }
}

const bareWebUrls = /https?:\/\/[^\s<>"`，。！？；、]+/gi;
export function inlineSpans(text, bareUrls = bareWebUrls) {
    const markup = [], brackets = [];
    const literals = inlineLiterals(text);
    const searchable = masked(text, literals);
    const syntax = /<(?:https?:\/\/|\/|api\.)[^<>\s]+>|\\[\\`[\]]|!?\[|\]/gi;
    let m;
    while ((m = syntax.exec(searchable))) {
        if (m[0].startsWith('<')) markup.push({ start: m.index, end: syntax.lastIndex, url: text.slice(m.index + 1, syntax.lastIndex - 1) });
        else if (m[0].endsWith('[') && !m[0].startsWith('\\')) brackets.push(m.index);
        else if (m[0] === ']' && brackets.length) {
            const start = brackets.pop();
            const end = linkEnd(text, m.index + 1);
            if (end === undefined) continue;
            while (markup.length && markup.at(-1).start >= start) markup.pop();
            // Only the destination, before any optional title, identifies the linked resource.
            const target = text.slice(m.index + 2, end - 1).trimStart();
            const match = /^(?:<((?:\\.|[^>\\])*)>|((?:\\.|[^\s\\])+))/.exec(target);
            const url = match && (match[1] ?? match[2]).replace(/\\([!-\/:-@\[-`{-~])/g, '$1');
            markup.push({ start, end, url, labelEnd: m.index });
            syntax.lastIndex = end;
        }
    }

    // Find bare URLs only outside the Markdown spans. Paired emphasis around
    // a URL is prose, while markers in its path, query or fragment are data.
    const spans = [];
    let pos = 0;
    function urlsTo(stop) {
        const plain = text.slice(pos, stop);
        for (const m of plain.matchAll(bareUrls)) {
            const start = pos + m.index;
            let end = start + m[0].length;
            const marker = m[0].slice(-2);
            if ((marker === '**' || marker === '__') && plain.slice(m.index - 2, m.index) === marker &&
                m[0].split(marker).length % 2 === 0) end -= 2;
            spans.push({ start, end, url: text.slice(start, end) });
        }
    }
    for (const span of [...markup, ...literals].sort((a, b) => a.start - b.start || b.end - a.end)) {
        if (span.start < pos) continue;
        urlsTo(span.start);
        spans.push(span);
        pos = span.end;
    }
    urlsTo(text.length);
    return spans;
}

function mapSpans(text, spans, replace) {
    let result = '', pos = 0;
    for (const span of spans) {
        result += text.slice(pos, span.start) + replace(span);
        pos = span.end;
    }
    return result + text.slice(pos);
}

const masked = (text, spans) => mapSpans(text, spans, s => 'x'.repeat(s.end - s.start));

function boldSpans(mask) {
    // An exponent is literal, even inside a genuinely bold phrase. Keep source offsets intact.
    mask = mask.replace(/(?<=\p{Nd})\*\*(?=\p{Nd})/gu, 'xx');
    const spans = [];
    for (const pattern of [/(?<!\\)\*\*(?!\s).+?(?<![\s\\])\*\*/gs, /(?<![\\\w])__(?!\s).+?(?<![\s\\])__(?!\w)/gs]) {
        for (const m of mask.matchAll(pattern)) spans.push({ start: m.index, end: m.index + m[0].length });
    }
    return spans.sort((a, b) => a.start - b.start);
}

function unbold(text, mask = text) {
    if (!text.includes('**') && !text.includes('__')) return text;
    const markers = boldSpans(mask).flatMap(({ start, end }) => [start, end - 2]).sort((a, b) => a - b);
    let result = '', pos = 0;
    for (const index of markers) {
        result += text.slice(pos, index);
        pos = index + 2;
    }
    return result + text.slice(pos);
}

function cleanFormat(text) {
    const prose = text.split('\n').filter(line => !separator.test(line)).join('\n');
    return unbold(prose).split('\n').flatMap(line => {
        while (heading.test(line)) line = unbold(heading.exec(line)[1]);
        if (separator.test(line)) return [];
        return line.replace(/(?<![\w/+.-])[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+)+(?![\w/+-])/g,
            token => timezones.get(token) ?? token);
    }).join('\n');
}

function cleanBlock(text, editProse = cleanFormat) {
    // Use a delimiter absent from the source. Keep Markdown out of all prose
    // passes, including heading removal and zone replacement across soft wraps.
    const spans = inlineSpans(text);
    if (!spans.length) return editProse(text);
    let delimiter = '\u0000';
    for (let code = 0xe000; text.includes(delimiter); code++) delimiter = String.fromCodePoint(code);
    let index = 0;
    const protectedText = mapSpans(text, spans, () => delimiter + index++ + delimiter);
    const edited = editProse(protectedText);
    return edited.replace(new RegExp(delimiter + '(\\d+)' + delimiter, 'g'), (_, key) => {
        const span = spans[key];
        return text.slice(span.start, span.end);
    });
}

export function isJsonText(text) {
    if (!/^\s*(?:\{|\[|")/.test(text)) return false;
    try { JSON.parse(text); return true; }
    catch { return false; }
}

// Recognize a complete JSON value on its own lines, even next to human prose.
// Only return a boundary after the JSON parser confirms the entire value.
export function literalBlockEnd(lines, start) {
    const literal = markdownBlocks(lines).literals.get(start);
    if (literal !== undefined) return literal;
    const first = lines[start];
    if (/^\s*[\[{]/.test(first)) {
        if (isJsonText(first)) return start;
        let depth = 0, quoted = false;
        for (let i = start; i < lines.length; i++) {
            for (let j = 0; j < lines[i].length; j++) {
                const ch = lines[i][j];
                if (quoted && ch === '\\') j++;
                else if (ch === '"') quoted = !quoted;
                else if (!quoted && (ch === '{' || ch === '[')) depth++;
                else if (!quoted && (ch === '}' || ch === ']') && --depth === 0)
                    return isJsonText(lines.slice(start, i + 1).join('\n')) ? i : -1;
            }
            if (quoted) break; // JSON strings cannot span a literal newline.
        }
    }
    return -1;
}

export function cleanProse(text, editProse) {
    if (isJsonText(text)) return text;
    const lines = text.split('\n');
    const out = [];
    const { prose } = markdownBlocks(lines);
    let start = 0;
    function flush(end) {
        if (start === end) return;
        const source = lines.slice(start, end).join('\n');
        const cleaned = cleanBlock(source, editProse);
        if (cleaned || source === '') out.push(cleaned);
    }
    for (let i = 0; i < lines.length; i++) {
        const end = literalBlockEnd(lines, i);
        // Inline syntax belongs to its Markdown block. A stray backtick in a
        // sibling paragraph or list item cannot consume this one's code span.
        if (end < i && !prose.has(i)) continue;
        flush(i);
        start = i;
        if (end >= i) {
            out.push(lines.slice(i, end + 1).join('\n'));
            start = end + 1;
            i = end;
        }
    }
    flush(lines.length);
    return out.join('\n');
}

export function tableTitle(line) {
    if (markdownBlocks([line]).literals.has(0)) return;
    const title = heading.exec(line)?.[1];
    if (title) return title;
    const trimmed = line.trim();
    const [span] = boldSpans(masked(trimmed, inlineSpans(trimmed)));
    if (span?.start === 0 && span.end === trimmed.length) return trimmed.slice(2, -2);
}

export function safeTitle(title) {
    // The protocol uses a double-quoted attribute inside a backtick fence.
    return unbold(title, masked(title, inlineSpans(title))).replaceAll('"', '＂').replaceAll('`', '').trim();
}

export function summaryTitle(paragraphs) {
    for (const paragraph of paragraphs) {
        const lines = paragraph.split('\n');
        for (let i = 0; i < lines.length; i++) {
            const end = literalBlockEnd(lines, i);
            if (end >= 0) { i = end; continue; }
            const title = heading.exec(lines[i])?.[1];
            if (title) return safeTitle(title) || '详情';
        }
    }
    const [line] = paragraphs[0].split('\n', 1);
    if (literalBlockEnd([line], 0) >= 0) return '详情';
    const [bold] = boldSpans(masked(line, inlineSpans(line)));
    return bold && safeTitle(line.slice(bold.start + 2, bold.end - 2)) || '详情';
}

const sentenceEnd = /[。！？]+(?:[”’」』）)]+(?=\s|$))?|[.!?]+[”’」』）)]*(?=\s|$)/u;

function foldBoundary(mask, limit) {
    // Blanks touching digits can join numeric values to units or other parts of a date.
    const visible = mask.replace(/(?<=\p{Nd})[^\S\n]+|[^\S\n]+(?=\p{Nd})/gu, spaces => 'x'.repeat(spaces.length));
    if (limit === visible.length || /\s/u.test(visible.charAt(limit))) return limit;
    while (limit > 0 && !/[\s。！？；，、]/u.test(visible[limit - 1])) limit--;
    return limit;
}
export function summaryLead(paragraph) {
    // A line break also ends the introduction. Keep all later lines in their original Markdown.
    const lines = paragraph.split('\n');
    const start = lines.findIndex((line, i) => literalBlockEnd(lines, i) >= 0 || cleanBlock(line).trim());
    const raw = lines[start];
    if (start < 0 || literalBlockEnd(lines, start) >= 0 || containerEnd(lines, start) >= 0) return { lead: '', rest: paragraph };
    const nextBlock = lines.findIndex((_, i) => i > start && literalBlockEnd(lines, i) >= 0);
    const source = lines.slice(start, nextBlock < 0 ? lines.length : nextBlock).join('\n');
    const atoms = inlineSpans(source);
    const mask = masked(source, atoms);
    const ending = sentenceEnd.exec(mask.slice(0, raw.length));
    let cut = ending ? ending.index + ending[0].length : raw.length;
    const spans = boldSpans(mask);
    function leadAt(index) {
        // Close a bold span temporarily if the sentence or character limit splits it.
        const close = spans.filter(s => s.start + 2 <= index && index <= s.end - 2)
            .map(s => raw.slice(s.start, s.start + 2)).reverse().join('');
        return cleanBlock(raw.slice(0, index) + close).trim();
    }
    if ([...leadAt(cut)].length > 120) cut = [...raw].slice(0, 120).join('').length;
    cut = foldBoundary(mask, cut);
    for (const span of spans) {
        if (cut >= span.end - 2 && cut < span.end) cut = span.end;
        if (cut > span.start && cut < span.start + 2) cut = span.start;
    }
    const lead = leadAt(cut);
    const reopen = spans.filter(s => s.start + 2 <= cut && cut < s.end - 2)
        .map(s => raw.slice(s.start, s.start + 2)).join('');
    const remaining = lines.slice(start + 1);
    const tail = raw.slice(cut).trimStart();
    if (tail) remaining.unshift(tail);
    return { lead, rest: reopen + remaining.join('\n') };
}
