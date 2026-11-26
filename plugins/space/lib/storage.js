// Gateway stores are scoped to the plugin. The offline test uses the same
// interface over SQLite, including one atomic write per card and its version.
export function pluginStores(state) {
    return {
        cards: state.openKeyedStoreV2({ namespace: 'cards', retention: 'retained' }),
        evalCards: state.openKeyedStoreV2({ namespace: 'evalCards', retention: 'retained' }),
        devices: state.openKeyedStoreV2({ namespace: 'devices', retention: 'retained' }),
        diagnostics: state.openKeyedStoreV2({ namespace: 'diagnostics', maxEntries: 512 }),
    };
}

export async function localStores(directory) {
    const { DatabaseSync } = await import('node:sqlite');
    const { mkdirSync } = await import('node:fs');
    const { join } = await import('node:path');
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const db = new DatabaseSync(join(directory, 'space.sqlite'));
    db.exec('CREATE TABLE IF NOT EXISTS records (ns TEXT, key TEXT, value TEXT NOT NULL, PRIMARY KEY (ns, key))');
    const select = db.prepare('SELECT key, value FROM records WHERE ns = ?');
    const put = db.prepare('INSERT INTO records VALUES (?, ?, ?) ON CONFLICT (ns, key) DO UPDATE SET value = excluded.value');
    const insert = db.prepare('INSERT OR IGNORE INTO records VALUES (?, ?, ?)');
    function store(namespace) {
        return {
            entries: () => select.all(namespace).map(({ key, value }) => ({ key, value: JSON.parse(value) })),
            lookup: key => {
                const row = db.prepare('SELECT value FROM records WHERE ns = ? AND key = ?').get(namespace, key);
                return row && JSON.parse(row.value);
            },
            observe(key) {
                const value = this.lookup(key);
                return { value, comparison: JSON.stringify(value) };
            },
            compareAndApply(key, comparison, intent) {
                let change;
                if (intent.action === 'delete') {
                    change = db.prepare('DELETE FROM records WHERE ns = ? AND key = ? AND value = ?').run(namespace, key, comparison);
                } else if (comparison === undefined) {
                    change = insert.run(namespace, key, JSON.stringify(intent.value));
                } else {
                    change = db.prepare('UPDATE records SET value = ? WHERE ns = ? AND key = ? AND value = ?')
                        .run(JSON.stringify(intent.value), namespace, key, comparison);
                }
                return { status: change.changes ? 'applied' : 'conflict' };
            },
            register(key, value, options) {
                options?.assertCurrent();
                return put.run(namespace, key, JSON.stringify(value));
            },
            registerIfAbsent(key, value) {
                const added = insert.run(namespace, key, JSON.stringify(value)).changes > 0;
                if (added && namespace === 'diagnostics')
                    db.prepare('DELETE FROM records WHERE ns = ? AND rowid < (SELECT rowid FROM records WHERE ns = ? ORDER BY rowid DESC LIMIT 1 OFFSET 511)').run(namespace, namespace);
                return added;
            },
        };
    }
    return { cards: store('cards'), evalCards: store('evalCards'), devices: store('devices'), diagnostics: store('diagnostics'), close: () => db.close() };
}

// Keep read-modify-write and publication in commit order across async SDK calls.
export function writeQueue() {
    let tail = Promise.resolve();
    return {
        run(work) {
            const result = tail.then(work);
            tail = result.catch(() => {});
            return result;
        },
        drain: () => tail,
    };
}
