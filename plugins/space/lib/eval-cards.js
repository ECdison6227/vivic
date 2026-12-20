import { openCards } from './cards.js';
import { createPanelRefresh } from './refresh.js';
import { evalRun } from './eval-session.js';
import { SpaceError } from './errors.js';
import { writeQueue } from './storage.js';

function isLastRunWrite(card, run) {
    return card.origin?.app === run && Number.isSafeInteger(card.evalWriteVersion) && card.evalWriteVersion === card.version;
}

// Evaluation has its own retained namespace and no feed publisher. Each run sees
// only its own rows, so refs and target IDs cannot resolve to another run's data.
export function openEvalCards(store, now, panelHost, logger, resolveMainSessionTarget) {
    const queue = writeQueue();
    async function scoped(run) {
        if (typeof run !== 'string' || !evalRun.test(run)) throw new SpaceError(400, '无效的测评运行编号');
        const prefix = run + '/';
        return (await store.entries()).filter(row => row.key.startsWith(prefix))
            .map(({ key, value }) => ({ key: key.slice(prefix.length), value }));
    }
    async function forRun(run, assertCurrent) {
        const entries = await scoped(run);
        const prior = new Map(entries.map(({ key, value }) => [key, value.version]));
        return openCards({
            entries: () => entries,
            async register(id, card, options) {
                const key = run + '/' + id;
                const { value, comparison } = await store.observe(key);
                if (value?.version !== prior.get(id) || (value && !isLastRunWrite(value, run)))
                    throw new SpaceError(409, '测评卡片版本已变更');
                assertCurrent?.();
                options?.assertCurrent?.();
                const result = await store.compareAndApply(key, comparison, { operation: 'update', action: 'set',
                    value: { ...card, evalWriteVersion: card.version } });
                if (result.status !== 'applied') throw new SpaceError(409, '测评卡片版本已变更');
                prior.set(id, card.version);
            },
        }, () => {}, now, panelHost, logger, resolveMainSessionTarget);
    }
    async function write(run, action, fields, options) {
        if (!fields || typeof fields !== 'object' || Array.isArray(fields)) throw new SpaceError(400, '卡片参数需要是对象');
        const cards = await forRun(run, options?.assertCurrent);
        return cards.write(action, fields, { ...options, app: run });
    }
    return {
        drain: queue.drain,
        write: (run, action, fields, options) => queue.run(() => write(run, action, fields, options)),
        refresh: (run, id, assertCurrent) => queue.run(async () => {
            assertCurrent?.();
            const cards = await forRun(run, assertCurrent);
            return createPanelRefresh(cards, panelHost, now).refreshNow(id);
        }),
        request({ run, action, fields }, assertCurrent) {
            return queue.run(async () => {
                assertCurrent();
                if (action === 'create') return { card: await write(run, 'create', fields, { assertCurrent }) };
                if (action === 'list') return (await forRun(run, assertCurrent)).list(0);
                if (action !== 'clean') throw new SpaceError(400, '无效的测评卡片操作');
                const conflicts = [];
                for (const { key: id } of await scoped(run)) {
                    const key = run + '/' + id;
                    const { value, comparison } = await store.observe(key);
                    if (!value) continue;
                    if (isLastRunWrite(value, run)) {
                        assertCurrent();
                        const result = await store.compareAndApply(key, comparison, { operation: 'delete', action: 'delete' });
                        if (result.status === 'applied') continue;
                    }
                    conflicts.push(id);
                }
                return { conflicts };
            });
        },
    };
}
