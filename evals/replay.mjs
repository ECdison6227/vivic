import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { gradeReply, observe, optionalCard } from './score.mjs';

const load = async name => JSON.parse(await readFile(new URL(name, import.meta.url), 'utf8'));

const examples = Object.freeze({
    timezone: ' Asia/Tokyo ', literalZone: ' UTC ', command: ' sessions_fixture ',
    homeOffer: '要不要把示例项目放到首页面板？', endpoint: ' https://api.example.org/sample ',
});

// The fixture retains message shapes and grading features, never recorded response text.
export function replayMessages(row) {
    return row.messages.map(({ type, length, features = [] }) => {
        const featuresText = features.map(feature => {
            if (!Object.hasOwn(examples, feature)) throw new Error('回放样本含有未知特征');
            return examples[feature];
        }).join('');
        let body = '合成样例。' + featuresText;
        if (type === 'text') {
            const filler = '这是一段用于回放的合成说明。';
            const count = Math.max(0, length - [...body].length);
            return { type, length, text: body + filler.repeat(Math.ceil(count / filler.length)).slice(0, count) };
        }
        const header = type === 'links' ? type : type + (type === 'template' ? ' label="样本"' : ' title="样本"');
        if (type === 'links') body = '示例 | ' + (features.includes('endpoint') ? 'https://api.example.org/sample' : 'https://example.org/sample');
        if (type === 'table') body = '一 | 二\n--- | ---\n样本 | ' + body;
        if (type === 'confirm') body = '项目 | ' + body + '\n合计 | 1 元';
        return { type, length, text: '```card ' + header + '\n' + body + '\n```' };
    });
}

export async function replay() {
    const items = await load('./hark-20.json');
    const models = await load('./model-bench-replies.json');
    return Object.entries(models).map(([model, rows]) => {
        const cases = rows.map(row => {
            const item = items.find(item => item.id === row.id);
            const messages = replayMessages(row);
            const text = messages.map(m => m.text).join('\n\n');
            const before = { messages, issues: [] };
            const after = observe({ payloads: [{ text }] });
            const reasons = observation => [...gradeReply(item, observation), ...(row.stateIssues ?? [])];
            return { id: item.id, reportedPass: row.reportedPass, before: reasons(before), after: reasons(after),
                optionalCard: optionalCard(item.expect, after.messages) };
        });
        return { model, cases };
    });
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
    console.log('模型\t原报告通过\t合成回放评分（整理前 → 整理后）\t整理后可选卡加分题号');
    for (const { model, cases } of await replay()) {
        const count = fn => cases.filter(fn).length + '/' + cases.length;
        const bonuses = cases.filter(c => c.optionalCard).map(c => c.id);
        console.log(`${model}\t${count(c => c.reportedPass)}\t${count(c => !c.before.length)} → ${count(c => !c.after.length)}\t${bonuses.join('、') || '无'}`);
    }
}
