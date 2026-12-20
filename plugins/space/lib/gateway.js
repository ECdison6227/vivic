import { join } from 'node:path';
import { createSpace } from './server.js';
import { isMainCard } from './cards.js';
import { loadSourceParser } from './refresh.js';
import { createRefreshHost } from './refresh-host.js';
import { pluginStores } from './storage.js';
import { SpaceError } from './errors.js';
import { spacePath } from './display.js';
import manifest from '../openclaw.plugin.json' with { type: 'json' };

export function registerSpaceGateway(api, clock, refreshHost = createRefreshHost,
    loadSessionRuntime = () => import('openclaw/plugin-sdk/system-event-runtime')) {
    let space;
    api.registerService({
        id: manifest.id,
        async start(ctx) {
            await loadSourceParser().catch(error => (ctx.logger ?? console).warn(error.message));
            const { resolveMainSessionKeyFromConfig } = await loadSessionRuntime().catch(() => ({}));
            const { resolveSessionAgentId } = await import('openclaw/plugin-sdk/agent-scope-runtime').catch(() => ({}));
            space = await createSpace({
                stores: pluginStores(api.runtime.state), logger: ctx.logger, clock,
                panelHost: refreshHost(api),
                resolveMainSessionTarget() {
                    const targetSessionKey = resolveMainSessionKeyFromConfig?.();
                    if (targetSessionKey !== 'global' && !(typeof targetSessionKey === 'string' && /^agent:[^:\s]+:[^\s]+$/u.test(targetSessionKey))) return;
                    const agentId = resolveSessionAgentId?.({ config: api.runtime.config.current(), sessionKey: targetSessionKey });
                    if (agentId) return { targetSessionKey, agentId };
                },
                staticRoot: api.rootDir && join(api.rootDir, 'space'),
                onCardChange(row) {
                    if (isMainCard(row))
                        ctx.gatewayEvents?.emit('cards-changed', { id: row.id, version: row.version }, { scope: 'operator.read' });
                },
            });
        },
        async stop() {
            const previous = space;
            space = undefined;
            await previous?.close();
        },
    });
    api.registerHttpRoute({
        path: spacePath, match: 'prefix', auth: 'plugin',
        async handler(req, res) {
            if (!space) {
                res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
                res.end(JSON.stringify({ error: '大屏服务尚未启动' }));
            } else await space.handle(req, res);
            return true;
        },
    });

    function method(name, write, run, scope = write ? 'operator.write' : 'operator.read') {
        api.registerGatewayMethod('vivic.space.cards.' + name, async ({ client, params, respond, hasCurrentClientAuthority }) => {
            // The Gateway checks the registered scope. Only the admitted connection
            // can attest owner or paired-device identity, never the RPC parameters.
            function assertWriter() {
                const identity = client?.internal;
                if (client?.connect?.role !== 'operator' || !identity?.authenticatedOperator ||
                    !(identity.operatorRoleActor?.kind === 'system' || identity.operatorDeviceTokenIdentity) ||
                    hasCurrentClientAuthority?.() === false)
                    throw new SpaceError(403, '需要所有者或已配对的操作者');
                return identity.operatorRoleActor?.kind === 'system';
            }
            if (!space) return respond(false, undefined, { code: 'UNAVAILABLE', message: '大屏服务尚未启动', retryable: true });
            try {
                if (!params || typeof params !== 'object' || Array.isArray(params))
                    throw new SpaceError(400, '参数需要是对象');
                if (write) assertWriter();
                const result = await run(space, params, assertWriter, client);
                respond(true, result);
            } catch (error) {
                if (!(error instanceof SpaceError)) throw error;
                respond(false, undefined, {
                    code: error.status === 403 ? 'FORBIDDEN' : 'INVALID_REQUEST', message: error.message,
                    details: { status: error.status, ...(error.card && { card: error.card }) },
                });
            }
        }, { scope });
    }
    method('list', false, (s, { since }) => s.listMainCards(since));
    method('create', true, async (s, params, assertWriter) => ({ card: await s.writeMainCard('create', params, assertWriter) }));
    method('patch', true, async (s, params, assertWriter, client) => {
        // Only user checkbox changes on an already linked card may update a meeting.
        const root = params.data?.meetingId && api.runtime.state.resolveStateDir?.();
        const hook = root && globalThis[Symbol.for('vivic.meeting.todo:' + root)];
        const before = hook && s.listMainCards().cards.find(row => row.id === params.id);
        const card = await s.writeMainCard('update', params, assertWriter);
        if (before && card?.type === 'TodoCard' && (params.expectedVersion === undefined || before.version === params.expectedVersion)) {
            try {
                assertWriter();
                // Keep the original writer's authority. Space has no contract for
                // dispatching gateway methods, and sibling patches must not re-enter this hook.
                await hook(client, before, card, {
                    async list() { assertWriter(); return s.listMainCards(); },
                    async patch(input) { return s.writeMainCard('update', input, assertWriter); },
                });
            } catch { /* The optional meeting service may be absent or deny this device. */ }
        }
        return { card };
    });
    method('delete', true, async (s, params, assertWriter) => ({ removed: Boolean(await s.writeMainCard('delete', params, assertWriter)) }));
    method('evalCards', true, (s, params, assertWriter) => s.evalCards(params, assertWriter), 'operator.admin');

    return () => {
        if (!space) throw new Error('Vivic Space 大屏服务尚未启动');
        return space;
    };
}
