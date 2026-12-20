import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { replay, replayMessages } from '../../../evals/replay.mjs';
import { guardReply, splitReply } from '../lib/messages.js';

const fixture = JSON.parse(await readFile(new URL('../../../evals/model-bench-replies.json', import.meta.url), 'utf8'));
test('四份报告各 20 题，离线回放保留旧状态判定，整理前后使用同一份回答', async () => {
    const models = await replay();
    assert.equal(models.length, 4);
    for (const { model, cases } of models) {
        assert.deepEqual(cases.map(row => row.id), Array.from({ length: 20 }, (_, i) => i + 1));
        for (const result of cases) {
            const row = fixture[model][result.id - 1];
            for (const message of row.messages)
                assert.ok(Object.keys(message).every(key => ['type', 'length', 'features'].includes(key)));
            const text = replayMessages(row).map(m => m.text).join('\n\n');
            const wire = guardReply(text);
            const parts = splitReply(text);
            assert.deepEqual(parts, splitReply(wire), model + ' 第 ' + row.id + ' 题');
            assert.equal(guardReply(wire), wire);
            if (parts.filter(m => m.type === 'text').length > 3)
                assert.ok(parts.every((m, i) => m.type !== 'text' || parts[i - 1]?.type !== 'text'));
            for (const issue of row.stateIssues ?? []) {
                assert.ok(result.before.includes(issue));
                assert.ok(result.after.includes(issue));
            }
        }
    }
});
