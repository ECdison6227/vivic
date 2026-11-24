import { join } from 'node:path';
import { createSpace } from './server.js';
import { pluginStores } from './storage.js';
import { SpaceError } from './errors.js';
import { spacePath } from './display.js';
import manifest from '../openclaw.plugin.json' with { type: 'json' };

export function registerSpaceGateway(api, clock) {
    let space;
    api.registerService({
        id: manifest.id,
        async start(ctx) {
            space = await createSpace({
                stores: pluginStores(api.runtime.state), logger: ctx.logger, clock,
                gatewayEvents: ctx.gatewayEvents, staticRoot: api.rootDir && join(api.rootDir, 'space'),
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

    function method(name, write, run) {
        const scope = write ? 'operator.write' : 'operator.read';
        api.registerGatewayMethod('vivic.space.cards.' + name, async ({ client, params, respond, hasCurrentClientAuthority }) => {
            // The Gateway checks the registered scope. Only the admitted connection
            // can attest owner or paired-device identity, never the RPC parameters.
            function assertWriter() {
                const identity = client?.internal;
                if (client?.connect?.role !== 'operator' || !identity?.authenticatedOperator ||
                    !(identity.operatorRoleActor?.kind === 'system' || identity.operatorDeviceTokenIdentity) ||
                    hasCurrentClientAuthority?.() === false)
                    throw new SpaceError(403, '需要所有者或已配对的操作者');
            }
            if (!space) return respond(false, undefined, { code: 'UNAVAILABLE', message: '大屏服务尚未启动', retryable: true });
            try {
                if (!params || typeof params !== 'object' || Array.isArray(params))
                    throw new SpaceError(400, '参数需要是对象');
                if (write) assertWriter();
                const result = await run(space, params, assertWriter);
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
    method('list', false, (s, { since }) => s.listCards(since));
    method('create', true, async (s, params, assertWriter) => ({ card: await s.writeCard('create', params, assertWriter) }));
    method('patch', true, async (s, params, assertWriter) => ({ card: await s.writeCard('update', params, assertWriter) }));
    method('delete', true, async (s, params, assertWriter) => ({ removed: Boolean(await s.writeCard('delete', params, assertWriter)) }));

    return () => {
        if (!space) throw new Error('Vivic Space 大屏服务尚未启动');
        return space;
    };
}
