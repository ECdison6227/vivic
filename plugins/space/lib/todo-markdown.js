import { Lexer, walkTokens } from 'marked';
import { SpaceError } from './errors.js';

function inlineText(token) {
    if (token.type === 'html' || token.type === 'checkbox') return '';
    if (!token.tokens) return token.raw;
    const visible = token.tokens.map(inlineText).join('');
    if (token.type === 'text' || token.type === 'paragraph') return visible;
    // Keep link destinations and emphasis delimiters around their visible children.
    const original = token.tokens.map(child => child.raw).join('');
    if (visible === original) return token.raw;
    return token.raw.includes(original) ? token.raw.replace(original, () => visible) : visible;
}

function blockText(token) {
    if (!['blockquote', 'list', 'table'].includes(token.type)) return inlineText(token);
    // Preserve the source formatting of ordinary notes, including lists, quotes and tables.
    let needsFiltering = false;
    walkTokens([token], child => {
        if (child.type === 'html' || child.type === 'checkbox') needsFiltering = true;
    });
    if (!needsFiltering) return token.raw.trimEnd();
    if (token.type === 'blockquote') return visibleBlocks(token.tokens);
    if (token.type === 'list') {
        return token.items.flatMap((item, index) => {
            if (typeof item.checked === 'boolean') return []; // The nested task gets its own row.
            const body = visibleBlocks(item.tokens);
            return body ? [(token.ordered ? (token.start + index) + '. ' : '- ') + body] : [];
        }).join('\n');
    }
    return [token.header, ...token.rows].map(row =>
        row.map(cell => cell.tokens.map(inlineText).join('')).join(' | ')).join('\n');
}

function visibleBlocks(tokens) {
    let text = '', separator = '\n', previousVisible = false;
    for (const token of tokens) {
        if (token.type === 'space') {
            if (previousVisible) separator = token.raw;
            continue;
        }
        const part = blockText(token);
        if (part) text += (text ? separator : '') + part;
        previousVisible = Boolean(part);
        separator = '\n';
    }
    return text.trim();
}

function emptyChecklist(tokens) {
    const blocks = tokens.filter(token => token.type !== 'space' && token.type !== 'html');
    return blocks.length > 0 && blocks.every(token => {
        if (token.type === 'heading') return true;
        if (token.type === 'blockquote') return emptyChecklist(token.tokens);
        return token.type === 'list' && token.items.every(item => !item.text.trim());
    });
}

export function parseTodoSource(source, wasChecklist) {
    const markdown = source.replace(/^\uFEFF/u, '');
    const tokens = Lexer.lex(markdown, { gfm: true });
    const items = [];
    let hasHtml = false;
    walkTokens(tokens, token => {
        if (token.type === 'html') hasHtml = true;
        // A block boundary can interrupt an inline comment. Its opening then remains literal text.
        if (token.type === 'text' && !token.tokens && token.raw.includes('<!--'))
            throw new SpaceError(400, '待办来源的 HTML 注释不完整');
        if (token.type === 'list_item' && typeof token.checked === 'boolean')
            items.push({ text: visibleBlocks(token.tokens), done: token.checked });
    });
    if (items.length || (wasChecklist && emptyChecklist(tokens))) return { items };
    // A prose source can still require the model. Keep hidden HTML out of that input too.
    const content = hasHtml ? visibleBlocks(tokens) : markdown;
    if (!content.trim()) throw new SpaceError(400, '待办来源没有可用正文');
    return { content };
}
