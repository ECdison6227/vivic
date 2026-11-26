import { lstat, mkdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gradingReasons, optionalCard } from './score.mjs';

const typeName = type => type === 'text' ? '文字' : type;
const sequence = entries => entries.length ? entries.join(' → ') : '无';

const hidden = '[已隐藏]';
// Match hierarchical URLs, bare hosts and relative request/Markdown targets in any report field.
const addresses = /(?:(?<![a-z\d+.-])[a-z][a-z\d+.-]*:\/\/|\b((?:[a-z\d-]+\.)+(?:[a-z]{2,}|\d+)|[a-z\d-]+:\d+)(?=[:/?#])|(?<![\w./])\.{0,2}\/|(?<=\]\()(?=[^\s()<>"`]))[^\s<>"`]*/giu;
const closingDelimiter = new Map([['(', ')'], ['（', '）'], ['“', '”'], ['‘', '’'], ["'", "'"]]);

function redactAddress(raw, bareHost) {
    // Keep the spelling of the public address, including escaped paths and the port.
    const [base, query, fragment] = /^([^?#]*)(\?[^#]*)?(#.*)?$/u.exec(raw).slice(1);
    const origin = bareHost ? base.split('/', 1)[0] : /^(?:[a-z][a-z\d+.-]*:)?\/\/[^/]*/i.exec(base)?.[0] ?? '';
    const host = origin.replace(/^((?:[a-z][a-z\d+.-]*:)?\/\/)[^/]*@/i, '$1');
    const path = base.slice(origin.length).replace(/[^/]+/gu, segment => {
        const decoded = segment.replace(/%([\da-f]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
        return /[a-z\d_-]{16}/i.test(decoded) ? hidden : segment;
    });
    return host + path + (query ? '?' + hidden : '') + (fragment ? '#' + hidden : '');
}

export function redactEnvironment(text) {
    let result = '', copied = 0;
    for (let match; (match = addresses.exec(text)); ) {
        const start = match.index, opener = text[start - 1];
        let raw = match[0];
        if (opener === '<') {
            // Markdown angle destinations may contain literal spaces.
            const enclosed = /^[^<>\r\n]*>/.exec(text.slice(start));
            if (enclosed) raw = enclosed[0].slice(0, -1);
        }
        // Reports also join diagnostics with Chinese punctuation, sometimes with no space.
        const next = raw.search(/[。；，、](?=[a-z][a-z\d+.-]*:\/\/)/i);
        let size = next > 0 ? next : raw.length;
        const closer = closingDelimiter.get(opener);
        if (closer) {
            let depth = 1;
            for (let i = 0; i < size; i++) {
                if (raw[i] === '\\') i++;
                else if (raw[i] === opener && opener !== closer) depth++;
                else if (raw[i] === closer && --depth === 0) { size = i; break; }
            }
        }
        result += text.slice(copied, start) + redactAddress(raw.slice(0, size), match[1]);
        copied = addresses.lastIndex = start + size;
    }
    return (result + text.slice(copied)).replace(/\b(?:10\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])|192\.168)(?:\.\d{1,3}){2}\b/g, '192.0.2.10')
        .replace(/(?<![\w./-])(file:\/\/)?\/(?:Users|home)\/[^/\s"'\x60<>，。；：、（）()]+/gu, '$1/home/user');
}

export function detailedReport(rows, total) {
    const passed = rows.filter(row => row.observed && !row.unmeasured && !row.reasons.length && !row.cleanup.length);
    const bonuses = rows.flatMap(({ item, observed, unmeasured }) => {
        if (!observed || unmeasured) return [];
        const type = optionalCard(item.expect, observed.messages);
        return type ? [`第 ${item.id} 题（${type}）`] : [];
    });
    const lines = ['# Hark 卡片式回复测评', '',
        `已测 ${rows.filter(r => !r.unmeasured).length}/${total} 题，自动检查通过 ${passed.length} 题。`, '',
        `**可选卡加分**　${bonuses.length} 题${bonuses.length ? '：' + bonuses.join('、') : ''}。每题最多计一次，与硬性检查分开统计。`, '',
        '宿主条数取本次 agent 返回的可见 payloads，不含推理。命令行无法观测手机送达数或进度消息的到达时刻。字数按脱敏前的 Unicode 码点计数，宿主字数含围栏，客户端卡片字数计标题和正文。报告中的内网地址和个人主目录使用示例值。所有网址隐藏查询和片段，路径中的长随机串也显示为 [已隐藏]。', '',
        '检查成品草稿、多方案表格、付款确认、纯文字回执、一次性查询的首页提议和内部信息泄露。面板与提醒读回实际状态。可选卡、文字长度和消息顺序不决定通过与否。请结合原文复核内容、来源和用户要的效果。'];
    for (const { item, context, reasons, cleanup, notes, observed, sessionId, source, unmeasured, seconds } of rows) {
        const failures = [...reasons, ...cleanup];
        lines.push('', `## ${item.id}. ${item.tests}`, '', `**会话**　${sessionId}`, '');
        if (seconds !== undefined) lines.push(`**耗时**　${seconds} 秒`, '');
        if (context) lines.push(`**测试上下文**　${context.trim()}`, '');
        if (item.previousReply) lines.push('**上一轮助手回答**', '', item.previousReply, '');
        lines.push(`**输入**　${item.say}`, '', `**期待**　${item.expect}`, '');
        if (observed) {
            const { payloads, messages } = observed;
            lines.push(source ? `已从${source}恢复回答，宿主原始载荷数未知。` :
                `**宿主 ${payloads.length} 条**　${sequence(payloads.map(p => `${p.types.map(typeName).join('＋') || '附件'}（${p.length} 字）`))}。`, '',
                `**客户端 ${messages.length} 条**　${sequence(messages.map(m => `${typeName(m.type)}（${m.length} 字）`))}。`, '');
            for (const [index, msg] of messages.entries()) {
                lines.push(`第 ${index + 1} 条`, '', ...msg.text.split('\n').map(line => '> ' + line), '');
            }
        } else lines.push('没有取得可判定的宿主回复。', '');
        if (notes?.length) lines.push(`**并发记录**　${notes.join('。')}`, '');
        if (unmeasured) lines.push(`**未测得**　${[unmeasured, ...failures].join('。')}`);
        else lines.push(failures.length ? `**不通过**　${failures.join('。')}` : '**通过**　本题自动检查通过。');
    }
    return redactEnvironment(lines.join('\n') + '\n');
}

// Only program-owned verdicts may cross into a shareable score report.
export const publicReasons = Object.freeze([...Object.values(gradingReasons),
    '条数、顺序或类型未通过当时的检查', '卡片格式无效', '文字长度超限',
    '分组表格内容未通过检查', '查询进度或价格结果缺失', '末句未按要求提议面板']);

export function report(rows, total) {
    if (!Number.isSafeInteger(total) || total < 0) throw new Error('测评总题数无效');
    let measured = 0, passed = 0;
    const entries = [];
    for (const { item, observed, reasons, cleanup, unmeasured } of rows) {
        if (!Number.isSafeInteger(item.id) || item.id < 1) throw new Error('测评题号无效');
        let verdict;
        if (unmeasured) verdict = '未测得，未能完成测量或核验';
        else {
            measured++;
            if (observed && !reasons.length && !cleanup.length) {
                passed++;
                verdict = '通过，自动检查通过';
            } else {
                const labels = publicReasons.filter(label => reasons.includes(label));
                if (!observed) labels.push('未取得可判定的回答');
                else if (reasons.some(reason => !publicReasons.includes(reason))) labels.push('回答或宿主检查未通过');
                if (cleanup.length) labels.push('测试对象状态或清理核验失败');
                verdict = '不通过，' + labels.join('。');
            }
        }
        const bonus = !unmeasured && observed && optionalCard(item.expect, observed.messages);
        entries.push(`- 第 ${item.id} 题　${verdict}${bonus ? '。指定可选卡加分' : ''}`);
    }
    return ['# Hark 卡片式回复测评', '', `已测 ${measured}/${total} 题，自动检查通过 ${passed} 题。`, '', ...entries, ''].join('\n');
}

async function replaceReport(path, text, mode) {
    const temporary = join(dirname(path), '.' + randomUUID() + '.tmp');
    try {
        await writeFile(temporary, text, { flag: 'wx', mode });
        await rename(temporary, path);
    } finally { await rm(temporary, { force: true }); }
}

export function writeReport(output, rows, total) {
    const path = output instanceof URL ? fileURLToPath(output) : resolve(output);
    return replaceReport(path, report(rows, total), 0o644);
}

const repository = fileURLToPath(new URL('../', import.meta.url));

async function checkDirectory(directory) {
    const root = await realpath(repository);
    for (let dir = directory; ; dir = dirname(dir)) {
        if (dir === root || await lstat(join(dir, '.git')).then(() => true, err => {
            if (err.code === 'ENOENT') return false;
            throw err;
        })) throw new Error('详细测评报告必须写在仓库外');
        if (dir === dirname(dir)) break;
    }
}

async function resolveDirectory(directory) {
    try { return await realpath(directory); }
    catch (err) {
        if (err.code !== 'ENOENT') throw err;
        return join(await resolveDirectory(dirname(directory)), basename(directory));
    }
}

export async function prepareDetailDirectory(directory) {
    const requested = resolve(directory);
    await checkDirectory(requested);
    // Resolve even a missing subdirectory against its nearest existing parent before creating it.
    const actual = await resolveDirectory(requested);
    await checkDirectory(actual);
    await mkdir(actual, { recursive: true, mode: 0o700 });
    return actual;
}

export async function writeDetailedReport(output, rows, total) {
    const actual = await prepareDetailDirectory(dirname(output));
    // A fresh inode and rename avoid following a pre-existing file link into a checkout.
    return replaceReport(join(actual, basename(output)), detailedReport(rows, total), 0o600);
}
