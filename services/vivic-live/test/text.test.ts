import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clean, SentenceChunker } from '../src/text.ts';

test('speech cleanup strips list markers and preserves negative amounts and percentages', () => {
  assert.equal(clean('-860元'), '-860元');
  assert.equal(clean('-3.5%'), '-3.5%');
  assert.equal(clean('- -860元'), '-860元');
  assert.equal(clean('- 苹果'), '苹果');
  assert.equal(clean('- 860元'), '860元');
  assert.equal(clean('  - 苹果\n  -3.5%\n•梨'), '苹果 -3.5% 梨');
});

test('character-by-character speech keeps numeric commas and time colons in the same segment', () => {
  for (const [input, segments] of [
    ['-123,456元，请核对。', ['-123,456元，', '请核对。']],
    ['-123，456元，请核对。', ['-123，456元，', '请核对。']],
    ['金额-1，234,567元。', ['金额-1，234,567元。']],
    ['14:30，出发。', ['14:30，', '出发。']],
    ['今天14:30，出发。', ['今天14:30，', '出发。']],
    ['14：30，出发。', ['14：30，', '出发。']],
    ['今天14：30，出发。', ['今天14：30，', '出发。']],
    ['今年2026，我们出发。', ['今年2026，', '我们出发。']],
    ['今年2026，2027年再见。', ['今年2026，', '2027年再见。']],
    ['数字1234,12元。', ['数字1234,12元。']],
    ['应退-1.234,56欧元。', ['应退-1.234,56欧元。']],
    ['金额为3,50欧元。', ['金额为3,50欧元。']],
    ['应退-1.234，56欧元。', ['应退-1.234，56欧元。']],
    ['应退-1.234，5欧元。', ['应退-1.234，5欧元。']],
    ['今年2026，12月出发。', ['今年2026，', '12月出发。']],
    ['数字1234：123人。', ['数字1234：', '123人。']],
  ] as const) {
    const chunker = new SentenceChunker();
    const emitted = [...input].flatMap(ch => chunker.push(ch));
    assert.deepEqual(emitted, segments);
    assert.deepEqual(chunker.flush(), []);
  }
});

test('a trailing numeric separator waits for the next character or flush', () => {
  for (const separator of [',', '，', ':', '：']) {
    const chunker = new SentenceChunker();
    assert.deepEqual(chunker.push('1234' + separator), []);
    assert.deepEqual(chunker.push('好'), ['1234' + separator]);
    assert.deepEqual(chunker.flush(), ['好']);
    const final = new SentenceChunker();
    assert.deepEqual(final.push('1234' + separator), []);
    assert.deepEqual(final.flush(), ['1234' + separator]);
  }
});
