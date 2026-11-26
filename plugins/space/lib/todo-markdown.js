import { Lexer, Marked, walkTokens } from 'marked';
import { decodeHTMLStrict } from 'entities';
import { Parser } from 'htmlparser2';
import { SpaceError } from './errors.js';

// Let Marked recognize inline constructs before treating a literal pipe as a cell
// boundary. Pipes inside HTML attributes, code, links and escapes stay in their tokens.
const tableInline = new Marked({ extensions: [{
    name: 'tableSeparator', level: 'inline',
    start(source) { return source.search(/[|\n]/u); },
    tokenizer(source) {
        const text = source[0];
        if (text === '|' || text === '\n') return { type: 'tableSeparator', raw: text, text };
    },
}] });

const rowBreak = token => token.type === 'br' || (token.type === 'tableSeparator' && token.text === '\n');
const hiddenCellContent = { type: 'hidden' };

function splitTokens(tokens, isBoundary) {
    const groups = [[]];
    for (const token of tokens) {
        if (isBoundary(token)) groups.push([]);
        else groups.at(-1).push(token);
    }
    return groups;
}

function tableCells(tokens) {
    const cells = splitTokens(tokens, token => token.type === 'tableSeparator' && token.text === '|');
    const blank = cell => cell.every(token => token.type === 'text' && !token.text.trim());
    if (cells.length > 1 && blank(cells[0])) cells.shift();
    if (cells.length > 1 && blank(cells.at(-1))) cells.pop();
    return cells.map(tokens => ({ tokens }));
}

const markdown = new Marked({ gfm: true, tokenizer: {
    table(source) {
        // Use Marked's GFM block grammar, retaining whole rows until the document's
        // link definitions are known. Its default splitter would cut HTML tags in two.
        const match = this.rules.block.table.exec(source);
        if (!match || !this.rules.other.tableDelimiter.test(match[2])) return;
        const columns = match[2].replace(this.rules.other.tableAlignChars, '').split('|').length;
        const header = Lexer.lexInline(match[1], tableInline.defaults);
        if (tableCells(visibleTree(header, true)).length !== columns) return;
        return { type: 'table', raw: match[0].trimEnd(), columns,
            heading: match[1], body: match[3]?.trimEnd() ?? '' };
    },
} });

// Marked splits inline HTML into opening tags, Markdown children and closing tags.
// Track the HTML element across token and block boundaries before collecting tasks.
function visibleTree(tokens, tableLayout = false) {
    let depth = 0;
    const rowLexer = new Lexer(tableInline.defaults);
    rowLexer.tokens.links = tokens.links ?? Object.create(null);
    const html = new Parser({
        onopentag() { depth++; },
        onclosetag() { depth--; },
    });
    // An HTML-only cell is still a cell; a pipe inside it is never a separator.
    function tableTokens(tokens) {
        return tokens.map(token => keep(token) || rowBreak(token) ? token : hiddenCellContent);
    }
    function keep(token) {
        if (token.type === 'html') {
            html.write(token.raw);
            return false;
        }
        const visible = depth === 0;
        if (token.type === 'list') {
            token.items = token.items.filter(keep);
            return token.items.length > 0;
        }
        if (token.type === 'table') {
            token.header = tableCells(tableTokens(rowLexer.inlineTokens(token.heading)));
            const body = tableTokens(rowLexer.inlineTokens(token.body));
            token.rows = body.length ? splitTokens(body, rowBreak).map(row => tableCells(row).slice(0, token.columns)) : [];
            return [token.header, ...token.rows].some(row => row.some(cell => cell.tokens.some(part => inlineText(part).trim())));
        }
        if (token.tokens) {
            if (!visible && token.type === 'list_item') delete token.checked;
            token.tokens = token.tokens.filter(keep);
            return visible || token.tokens.length > 0;
        }
        if (visible && token.type === 'text' && token.raw.includes('<!--'))
            throw new SpaceError(400, '来源的 HTML 注释不完整');
        return visible;
    }
    const blocks = tableLayout ? tableTokens(tokens) : tokens.filter(keep);
    html.end();
    return blocks;
}

function inlineText(token) {
    if (token.tokens) return token.tokens.map(inlineText).join('');
    if (token.type === 'text') return decodeHTMLStrict(token.text);
    if (['escape', 'codespan', 'code', 'tableSeparator'].includes(token.type)) return token.text;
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
            row.map(cell => cell.tokens.map(inlineText).join('').trim()).join(' | ')).join('\n');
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

function checklistItems(blocks) {
    const items = [];
    walkTokens(blocks, token => {
        if (token.type !== 'list_item' || typeof token.checked !== 'boolean') return;
        const text = visibleBlocks(token.tokens, true);
        if (text) items.push({ text, done: token.checked });
    });
    return items;
}

export function splitChecklistSource(source) {
    const blocks = visibleTree(markdown.lexer(source));
    return { items: checklistItems(blocks), content: visibleBlocks(blocks, true) };
}

export function parsePanelSource(source, todo, wasChecklist) {
    const blocks = visibleTree(markdown.lexer(source));
    if (todo) {
        const items = checklistItems(blocks);
        if (items.length || (wasChecklist && emptyChecklist(blocks))) return { items };
    }
    const content = visibleBlocks(blocks, false);
    if (!content.trim()) throw new SpaceError(400, '来源没有可用正文');
    return { content };
}
