import { Lexer, walkTokens } from 'marked';
import { Parser } from 'htmlparser2';
import { SpaceError } from './errors.js';

// Marked splits inline HTML into opening tags, Markdown children and closing tags.
// Track the HTML element across token and block boundaries before collecting tasks.
function visibleTree(tokens) {
    let depth = 0, hasHtml = false;
    const html = new Parser({
        onopentag() { depth++; },
        onclosetag() { depth--; },
    });
    function keep(token) {
        if (token.type === 'html') {
            hasHtml = true;
            html.write(token.raw);
            return false;
        }
        const visible = depth === 0;
        if (token.type === 'list') {
            token.items = token.items.filter(keep);
            return token.items.length > 0;
        }
        if (token.type === 'table') {
            let hasText = false;
            for (const cell of [...token.header, ...token.rows.flat()]) {
                cell.tokens = cell.tokens.filter(keep);
                if (cell.tokens.length) hasText = true;
            }
            return hasText;
        }
        if (token.tokens) {
            if (!visible && token.type === 'list_item') delete token.checked;
            token.tokens = token.tokens.filter(keep);
            return visible || token.tokens.length > 0;
        }
        if (visible && token.type === 'text' && token.text.includes('<!--'))
            throw new SpaceError(400, '来源的 HTML 注释不完整');
        return visible;
    }
    const blocks = tokens.filter(keep);
    html.end();
    return { blocks, hasHtml };
}

function inlineText(token) {
    if (token.tokens) return token.tokens.map(inlineText).join('');
    if (['text', 'escape', 'codespan', 'code'].includes(token.type)) return token.text;
    return token.type === 'br' ? '\n' : '';
}

function blockText(token, omitTasks) {
    if (token.type === 'blockquote') return visibleBlocks(token.tokens, omitTasks);
    if (token.type === 'list') {
        const lines = [];
        for (const [index, item] of token.items.entries()) {
            const task = typeof item.checked === 'boolean';
            if (task && omitTasks) continue;
            const body = visibleBlocks(item.tokens, omitTasks);
            const prefix = token.ordered ? (token.start + index) + '. ' : '- ';
            if (body) lines.push(prefix + (task ? (item.checked ? '[x] ' : '[ ] ') : '') + body);
        }
        return lines.join('\n');
    }
    if (token.type === 'table') {
        return [token.header, ...token.rows].map(row =>
            row.map(cell => cell.tokens.map(inlineText).join('')).join(' | ')).join('\n');
    }
    return inlineText(token);
}

function visibleBlocks(tokens, omitTasks) {
    let text = '', separator = '\n', previousVisible = false;
    for (const token of tokens) {
        if (token.type === 'space') {
            if (previousVisible) separator = token.raw;
            continue;
        }
        const part = blockText(token, omitTasks);
        if (part) text += (text ? separator : '') + part;
        previousVisible = Boolean(part);
        separator = '\n';
    }
    return text.trim();
}

function emptyChecklist(tokens) {
    const blocks = tokens.filter(token => token.type !== 'space');
    return blocks.length > 0 && blocks.every(token => {
        if (token.type === 'heading') return Boolean(inlineText(token).trim());
        if (token.type === 'blockquote') return emptyChecklist(token.tokens);
        return token.type === 'list' && token.items.every(item => !item.text.trim());
    });
}

export function parsePanelSource(source, todo, wasChecklist) {
    const { blocks, hasHtml } = visibleTree(Lexer.lex(source, { gfm: true }));
    if (todo) {
        const items = [];
        walkTokens(blocks, token => {
            if (token.type !== 'list_item' || typeof token.checked !== 'boolean') return;
            const text = visibleBlocks(token.tokens, true);
            if (text) items.push({ text, done: token.checked });
        });
        if (items.length || (wasChecklist && emptyChecklist(blocks))) return { items };
    }
    const content = hasHtml ? visibleBlocks(blocks, false) : source;
    if (!content.trim()) throw new SpaceError(400, '来源没有可用正文');
    return { content };
}
