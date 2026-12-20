import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { registerReplies } from '../lib/hooks.js';

const server = 'server-chat-Bijvulib.mjs';
const modulePaths = createRequire(import.meta.url).resolve.paths('openclaw');
const dist = [...modulePaths, join(homedir(), '.vivic-lab/openclaw/lib/node_modules')]
    .map(path => join(path, 'openclaw/dist')).find(path => existsSync(join(path, server)));

test('原版 OpenClaw 2026.11.7 的实时终态可含草稿，本轮历史与频道终稿均已整理', {
    skip: !dist && '本机没有 OpenClaw 2026.11.7 测试发行包',
}, async t => {
    const dir = await mkdtemp(join(await realpath(tmpdir()), 'vivic-stock-chat-'));
    const previousStateDir = process.env.OPENCLAW_STATE_DIR;
    process.env.OPENCLAW_STATE_DIR = dir;
    t.after(async () => {
        try {
            const { s: closeAgentDatabases } = await import(join(dist, 'openclaw-agent-db-lifecycle-Be0V7Qo1.mjs'));
            const { closeOpenClawStateDatabaseByPathAsync } = await import(join(dist, 'openclaw-state-db-l1xiBeHW.mjs'));
            await closeAgentDatabases(dir);
            await closeOpenClawStateDatabaseByPathAsync(join(dir, 'state/openclaw.sqlite'));
        } finally {
            if (previousStateDir === undefined) delete process.env.OPENCLAW_STATE_DIR;
            else process.env.OPENCLAW_STATE_DIR = previousStateDir;
            await rm(dir, { recursive: true, force: true });
        }
    });
    const gateway = await import(join(dist, server));
    const { initializeGlobalHookRunner, resetGlobalHookRunner } = await import(join(dist, 'plugin-sdk/hook-runtime.js'));
    const { SessionManager } = await import(join(dist, 'plugin-sdk/agent-sessions.js'));
    const { t: replaceSessionEntrySync } = await import(join(dist, 'session-accessor.sqlite-entry-replace-CDxmGWBP.mjs'));
    const { t: guardSessionManager } = await import(join(dist, 'session-tool-result-guard-wrapper-DhsCjFVy.mjs'));
    const { n: readChatHistoryPage } = await import(join(dist, 'chat-history-pages-MvIurjv5.mjs'));
    const { O: setRuntimeConfigSnapshot, t: clearRuntimeConfigSnapshot } = await import(join(dist, 'runtime-snapshot-DfXb8H21.mjs'));
    setRuntimeConfigSnapshot({});
    t.after(clearRuntimeConfigSnapshot);
    const typedHooks = [];
    registerReplies({ on: (hookName, handler, options) => typedHooks.push({ pluginId: 'vivic-replies', hookName, handler, ...options }) });
    initializeGlobalHookRunner({ plugins: [{ id: 'vivic-replies' }], hooks: [], typedHooks, trustedToolPolicies: [] });
    t.after(resetGlobalHookRunner);

    const agentId = 'main', sessionId = 'test-session', sessionKey = 'agent:main:explicit:test-session', runId = 'test-run';
    const scope = { agentId, sessionId, sessionKey, storePath: join(dir, 'transcript.sqlite') };
    const entry = { sessionId, updatedAt: Date.now() };
    replaceSessionEntrySync(scope, entry);
    const session = guardSessionManager(await SessionManager.openAsync(scope), { agentId, sessionKey, runId });
    const raw = '```card links\nhttp://127.0.0.1:18789/tools/invoke?tenant=测试，&token=DEMO\nhttps://example.org/docs\n```';
    const clean = '```card links\nhttps://example.org/docs\n```';
    const state = gateway.createChatRunState();
    const events = [];
    const send = (name, payload) => { if (name === 'chat') events.push(payload); };
    const handle = gateway.createAgentEventHandler({
        broadcast: send, broadcastToConnIds: send, nodeHasSessionSubscribers: () => false,
        nodeSendToSession: (_session, name, payload) => send(name, payload), agentRunSeq: new Map(), chatRunState: state,
        resolveSessionKeyForRun: () => sessionKey, clearAgentRunContext() {}, toolEventRecipients: state.toolEventRecipients,
        sessionEventSubscribers: gateway.createSessionEventSubscriberRegistry(),
        sessionMessageSubscribers: gateway.createSessionMessageSubscriberRegistry(),
        persistGatewaySessionLifecycleEventForEvent: async () => {},
    });
    t.after(() => handle.dispose());
    const event = (stream, seq, data) => ({ stream, seq, data, sessionKey, runId, agentId, ts: Date.now() });
    handle(event('assistant', 1, { text: raw, delta: raw }));
    assert.equal(events.find(e => e.state === 'delta')?.message?.content[0].text, raw);

    const messageId = await session.appendMessageAsync({
        role: 'assistant', content: [{ type: 'text', text: raw }], timestamp: Date.now(), stopReason: 'stop',
    });
    const stored = (await SessionManager.openAsync(scope)).getEntry(messageId).message;
    assert.equal(stored.content[0].text, clean);
    assert.doesNotMatch(JSON.stringify(stored), /DEMO|tools\/invoke/);
    handle(event('lifecycle', 2, { phase: 'end', terminalReply: { disposition: 'visible', text: raw } }));
    assert.equal(events.find(e => e.state === 'final' && e.runId === runId)?.message?.content[0].text, raw);

    const history = await readChatHistoryPage({
        sessionId, sessionAgentId: agentId, canonicalKey: sessionKey, storePath: scope.storePath, entry,
        max: 10, maxHistoryBytes: 65536, effectiveMaxChars: 8000, messageId,
    });
    const reply = history.messages.find(m => m.__openclaw?.id === messageId);
    assert.equal(reply?.__openclaw.runId, runId);
    assert.equal(reply?.content[0].text, clean);
    assert.doesNotMatch(JSON.stringify(history.messages), /DEMO|tools\/invoke/);
    const sendHook = typedHooks.find(h => h.hookName === 'reply_payload_sending');
    assert.equal(sendHook.handler({ kind: 'final', payload: { text: raw } }).payload.text, reply.content[0].text);
    const json = '{"timezone":"Asia/Shanghai"}';
    const jsonId = await session.appendMessageAsync({
        role: 'assistant', content: [{ type: 'text', text: json }], timestamp: Date.now(), stopReason: 'stop',
    });
    assert.equal((await SessionManager.openAsync(scope)).getEntry(jsonId).message.content[0].text, json);
});
