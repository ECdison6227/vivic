import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseArgs, promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { grade, gradingReasons, observe } from './score.mjs';
import { cleanCase, inspectCase, readCardRecords, readPanelSchedule, readReminderSource, seedPreviousTurn, setupCase, snapshot } from './state.mjs';
import { reconnectGateway } from './gateway.mjs';
import { prepareDetailDirectory, writeDetailedReport, writeReport } from './report.mjs';
export { redactEnvironment, report } from './report.mjs';

const exec = promisify(execFile);
const bin = join(homedir(), '.vivic-lab/openclaw/bin/openclaw');
async function cli(args) {
    let stdout;
    try {
        ({ stdout } = await exec(bin, ['--profile', 'vivic', ...args, '--json'], { maxBuffer: 16 * 1024 * 1024 }));
    } catch (err) {
        let failure;
        try {
            const result = JSON.parse(err.stdout);
            failure = new Error(result.error?.message || result.summary || '宿主执行失败');
            failure.type = result.error?.type;
            if (result.origin === 'gateway') failure.runId = result.runId;
        } catch { /* Diagnostics without a JSON envelope are on stderr. */ }
        throw failure ?? new Error(err.stderr?.trim() || `无法执行 OpenClaw（${err.code}）`);
    }
    return JSON.parse(stdout);
}
const rpc = (method, params) => cli(['gateway', 'call', method, '--params', JSON.stringify(params),
    ...(method === 'agent.wait' ? ['--timeout', String(params.timeoutMs + 10000)] : [])]);
const agent = (id, prompt, key) => cli(['agent', '--agent', 'main', '--session-id', id, '--session-key', key, '-m', prompt]);

export async function runCase(item, host, now = new Date(), reconnectOptions) {
    const { rpc, turn } = reconnectGateway(host, reconnectOptions);
    const sessionId = randomUUID();
    const ctx = { caseId: item.id, now, sessionId, tag: `hark-${sessionId}`, key: `agent:main:vivic-eval:case:${sessionId}` };
    const row = { item, sessionId, reasons: [], cleanup: [], observed: null };
    const scopedCards = item.id === 13 || item.id === 17;
    let before;
    try {
        const audit = scopedCards ? host.readCardRecords : undefined;
        before = await snapshot(rpc, { run: ctx.tag, readCardRecords: audit });
        const context = await setupCase(rpc, item, ctx, host.seedTurn, before);
        if (audit) {
            for (const [id, card] of await audit())
                if (!before.cardRecords.has(id)) before.cardRecords.set(id, structuredClone(card));
        }
        row.context = context;
        const started = Date.now();
        const { response, source, unavailableResult } = await turn(ctx.sessionId, row.context + item.say, ctx.key, ctx.originalMessageId);
        row.seconds = Math.round((Date.now() - started) / 100) / 10;
        if (unavailableResult) row.unmeasured = unavailableResult;
        else {
            row.observed = observe(response);
            row.source = source;
        }
    } catch (err) {
        if (reconnectOptions?.signal?.aborted) row.unmeasured = '测评已中断';
        else if (row.context === undefined) row.unmeasured = `未能准备测试上下文（${err.message}）`;
        else row.reasons.push(err.message);
    }
    finally {
        row.sessionId = ctx.sessionId;
        if (before) {
            try {
                const after = await snapshot(rpc, { run: ctx.tag, readCardRecords: scopedCards && host.readCardRecords, deliveryPreviews: item.id === 18 });
                const { owned, state, issues, notes } = await inspectCase(rpc, before, after, ctx);
                row.notes = notes;
                row.cleanup.push(...issues);
                if (!row.observed && state.priorCardsIntact === false) {
                    // The state violation is conclusive even when the reply was lost.
                    if (row.unmeasured) row.notes.push(row.unmeasured);
                    delete row.unmeasured;
                    row.reasons.push(gradingReasons.priorCards);
                }
                try {
                    if (row.observed) {
                        const [card] = state.cards;
                        if (item.id === 16 && state.cards.length === 1 && card.readonlyChecklist && card.refresh === undefined)
                            state.cards = [{ ...card, refresh: await host.readPanelSchedule(card, ctx.tag) }];
                        if (item.id === 18 && state.jobs.length === 1) {
                            const [job] = state.jobs;
                            state.jobs = [{ ...job, sourceConversation: await host.readReminderSource(job.id) }];
                        }
                        row.reasons.push(...grade(item, row.observed, state));
                    }
                } catch (err) { row.unmeasured = `无法核实判分结果（${err.message}）`; }
                finally { row.cleanup.push(...await cleanCase(rpc, owned)); }
            } catch (err) { row.cleanup.push(`未能核实测试对象 ${ctx.fixtureId ?? ctx.tag} 的状态及清理结果（${err.message}）`); }
            try {
                const { conflicts } = await rpc('vivic.space.cards.evalCards', { run: ctx.tag, action: 'clean' });
                for (const id of conflicts) row.cleanup.push(`测评卡片 ${id} 的版本已被他人推进，已保留`);
            } catch (error) { row.cleanup.push(`未能清理本轮隔离卡片（${ctx.tag}）：${error.message}`); }
        }
    }
    return row;
}

export function selectCases(items, args) {
    const { values: { only } } = parseArgs({ args, options: { only: { type: 'string' } } });
    if (only === undefined) return items;
    const ids = only.split(',').map(token => {
        if (!/^\d+$/.test(token) || !items.some(item => item.id === Number(token)))
            throw new Error(`--only 中的题号无效（${token || '空'}）`);
        return Number(token);
    });
    return items.filter(item => ids.includes(item.id));
}

async function main() {
    const items = selectCases(JSON.parse(await readFile(new URL('./hark-20.json', import.meta.url), 'utf8')), process.argv.slice(2));
    const output = process.env.VIVIC_EVAL_REPORT ? pathToFileURL(process.env.VIVIC_EVAL_REPORT) : new URL('./report.md', import.meta.url);
    const directory = await prepareDetailDirectory(process.env.VIVIC_EVAL_DETAIL_DIR || join(homedir(), '.agent-runs/vivic/evals'));
    const detail = join(directory, `report-${randomUUID()}.md`);
    console.log(`详细报告写入 ${detail}`);
    const rows = [];
    const controller = new AbortController();
    function finishCurrent() { controller.abort(); }
    process.on('SIGINT', finishCurrent);
    process.on('SIGTERM', finishCurrent);
    // The in-process transcript SDK and the profiled CLI must resolve the same local state.
    const stateDir = process.env.OPENCLAW_STATE_DIR ||= join(homedir(), '.openclaw-vivic');
    const database = join(stateDir, 'state/openclaw.sqlite');
    const host = { rpc, agent, seedTurn: (ctx, reply) => seedPreviousTurn(stateDir, ctx, reply),
        readCardRecords: () => readCardRecords(database), readReminderSource: id => readReminderSource(database, id),
        readPanelSchedule: (card, run) => readPanelSchedule(database, card, run) };
    try {
        for (const item of items) {
            if (controller.signal.aborted) break;
            const row = await runCase(item, host, new Date(), { signal: controller.signal });
            rows.push(row);
            await writeReport(output, rows, items.length);
            await writeDetailedReport(detail, rows, items.length);
            console.log(`第 ${item.id} 题${row.unmeasured ? '未测得' : row.reasons.length || row.cleanup.length ? '不通过' : '通过'}`);
        }
    } finally {
        process.off('SIGINT', finishCurrent);
        process.off('SIGTERM', finishCurrent);
    }
    if (rows.length !== items.length || rows.some(row => row.unmeasured || row.reasons.length || row.cleanup.length)) process.exitCode = 1;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) await main();
