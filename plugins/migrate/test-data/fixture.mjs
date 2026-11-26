import { DatabaseSync } from 'node:sqlite';
import * as fs from 'node:fs/promises';
import path from 'node:path';

export const ignored = [
  'devices',
  'pair_codes',
  'pair_challenges',
  'push_tokens',
  'pending_display_grants',
  'approvals',
  'private_requests',
  'phone_actions',
  'schedule_runs',
  'panel_refreshes',
  'notifications',
  'actions',
  'attachment_deletions',
  'card_changes',
  'memory_migration_originals',
  'reminder_delivery',
  'schedule_retime_selections',
  'settings',
];
export async function fixture(source) {
  await fs.mkdir(path.join(source, 'attachments'), { recursive: true });
  const now = Date.now(),
    later = now + 86400000,
    earlier = now - 86400000;
  const db = new DatabaseSync(path.join(source, 'vivicloud.db'));
  db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0');
  function table(name, schema, rows) {
    db.exec('CREATE TABLE ' + name + '(' + schema + ')');
    for (const row of rows)
      db.prepare('INSERT INTO ' + name + ' VALUES (' + row.map(() => '?').join(',') + ')').run(...row);
  }
  for (const name of ignored) {
    if (name === 'settings') table(name, 'key TEXT PRIMARY KEY, value TEXT NOT NULL', [['其他旧设置', 'true']]);
    else table(name, 'id TEXT PRIMARY KEY', [['不应迁入新系统']]);
  }
  table('memories', 'id TEXT PRIMARY KEY, content TEXT, valid_until INTEGER, kind TEXT, updated_at INTEGER', [
    ['permanent', '永久记忆', null, 'fact', now],
    ['future', '限时记忆', later, 'fact', now],
    ['past', '过期资料', earlier, 'fact', earlier],
  ]);
  table('projects', 'id TEXT PRIMARY KEY, archived INTEGER, deleted_at INTEGER', [['project', 1, null]]);
  table(
    'schedules',
    'id TEXT PRIMARY KEY, kind TEXT, title TEXT, prompt TEXT, cron TEXT, run_at INTEGER, urgent INTEGER, enabled INTEGER, next_run_at INTEGER, last_run_at INTEGER, created_at INTEGER, updated_at INTEGER, project_id TEXT',
    [
      ['daily', 'remind', '每天提醒', '提醒内容', '0 8 * * *', null, 1, 1, later, null, earlier, now, null],
      ['once', 'task', '一次任务', '任务内容', null, later, 0, 1, later, null, earlier, now, null],
      ['past', 'remind', '过期提醒', '不要提醒', null, earlier, 1, 1, earlier, null, earlier, now, null],
      ['off', 'task', '停用任务', '不要运行', '0 7 * * *', null, 0, 0, null, null, earlier, now, null],
      [
        'archived',
        'task',
        '已归档项目',
        '不要运行',
        '0 7 * * *',
        null,
        0,
        1,
        later,
        null,
        earlier,
        now,
        'project',
      ],
    ],
  );
  const blocks = JSON.stringify([
    { type: 'text', text: '第一个组件' },
    { type: 'text', text: '第二个组件' },
  ]);
  const longTodoText =
    '核对季度财务报表并整理异常项目的详细原因说明与下一步处理方案，确保周五前发给团队审阅';
  const todoBlocksOld = JSON.stringify([
    {
      type: 'list',
      title: '本周清单',
      items: [
        { id: 'todo_1', title: longTodoText.slice(0, 39) + '…', done: false, note: '重点' },
        { id: 'todo_2', title: '寄出签名合同原件', done: true },
      ],
    },
    { type: 'text', text: '周五前汇总' },
  ]);
  const todoDataOld = JSON.stringify({
    record: {
      displayProps: {
        title: '本周待办',
        items: [
          {
            id: 'todo_1',
            text: longTodoText,
            done: false,
            note: '重点',
            due: later,
            remind: now,
            assignee: '小张',
          },
          { id: 'todo_2', text: '寄出签名合同原件', done: true, day: '2026-12-01' },
        ],
        blocks: [{ type: 'list', items: [{ id: 'todo_1', title: '旧详情副本', done: false }] }],
      },
    },
  });
  const legacyTodoBlocks = JSON.stringify([
    {
      type: 'list',
      items: [
        { title: '买牛奶', done: false },
        { title: '交水电费', done: true, note: '自动扣款' },
      ],
    },
  ]);
  const checklistPanelBlocks = JSON.stringify([
    {
      type: 'list',
      items: [
        { title: '晨跑', done: true },
        { title: '背单词', done: false, note: '30分钟' },
      ],
    },
  ]);
  table(
    'cards',
    'id TEXT PRIMARY KEY, kind TEXT, title TEXT, blocks TEXT, icon TEXT, type TEXT, data TEXT, pinned INTEGER, saved INTEGER, status TEXT, origin_app TEXT, origin_ref TEXT, created_at INTEGER, updated_at INTEGER, expires_at INTEGER',
    [
      [
        'c_1',
        'doc',
        '原卡片',
        blocks,
        'book',
        'ExampleCard',
        '{"hello":true}',
        0,
        1,
        'archived',
        'old',
        'card',
        earlier,
        now,
        null,
      ],
      [
        'c_todo',
        'pinned',
        '本周待办',
        todoBlocksOld,
        'check-square',
        'TodoCard',
        todoDataOld,
        1,
        1,
        'active',
        'old',
        'todo',
        earlier,
        now,
        null,
      ],
      [
        'c_todo_blocks',
        'doc',
        '旧清单待办',
        legacyTodoBlocks,
        null,
        'TodoCard',
        null,
        0,
        1,
        'active',
        'old',
        'todo-blocks',
        earlier,
        now,
        null,
      ],
    ],
  );
  table(
    'panels',
    'id TEXT PRIMARY KEY, title TEXT, icon TEXT, blocks TEXT, position REAL, created_at INTEGER, updated_at INTEGER',
    [
      ['z', '前面', 'list', blocks, -1, earlier, earlier],
      ['a', '后面', 'list', blocks, 1, now, now],
      ['checklist', '每日清单', 'list', checklistPanelBlocks, 2, now, now],
    ],
  );
  table('tasks', 'id TEXT PRIMARY KEY, status TEXT, card TEXT, created_at INTEGER, updated_at INTEGER', [
    ['result', 'done', JSON.stringify({ title: '任务结果', blocks: JSON.parse(blocks) }), earlier, now],
  ]);
  table(
    'card_meta',
    'id TEXT PRIMARY KEY, hash TEXT, version INTEGER, pinned INTEGER, saved INTEGER, status TEXT',
    [
      ['task:result', 'abc', 5, 1, 1, 'archived'],
      ['panel:z', 'abc2', 6, null, null, null],
    ],
  );
  table('recipes', 'id TEXT PRIMARY KEY, site TEXT, title TEXT, content TEXT', [
    ['r', 'example.org', '示例网站', '原来的步骤'],
  ]);
  table('specialties', 'id TEXT PRIMARY KEY, data TEXT, learned INTEGER', [
    [
      'r',
      JSON.stringify({ name: '示例', trigger: '访问网站', steps: ['第一步'], tools: ['example.org'] }),
      1,
    ],
    ['other', JSON.stringify({ name: '整理账本', trigger: '整理资料', steps: ['核对金额'], tools: [] }), 0],
  ]);
  table('threads', 'id TEXT PRIMARY KEY, title TEXT, summary TEXT, created_at INTEGER', [
    ['main', '主要对话', '已聊的事情', earlier],
    ['empty', '空对话', '没有消息', now],
  ]);
  table(
    'messages',
    'id TEXT PRIMARY KEY, thread_id TEXT, role TEXT, content TEXT, meta TEXT, created_at INTEGER',
    [
      ['m', 'main', 'user', '聊天内容', '{}', now],
      ['n', 'main', 'assistant', '回复内容', '{"cards":["c_1"]}', earlier],
    ],
  );
  table('meetings', 'id TEXT PRIMARY KEY, segments TEXT', [['meet', '[{"text":"会议正文"}]']]);
  table('model_usage', 'request_id TEXT PRIMARY KEY, input INTEGER, output INTEGER', [['req', 123, 42]]);
  table(
    'vault_entries',
    'id TEXT PRIMARY KEY, origin TEXT, username TEXT, password TEXT, totp_seed TEXT, label TEXT',
    [['vault', 'https://example.org', '合成用户', 'v1:synthetic:ciphertext', 'encrypted-totp', '合成标签']],
  );
  table('attachments', 'id TEXT PRIMARY KEY, name TEXT, message_id TEXT', [['att', '一张图.png', 'm']]);
  await fs.writeFile(path.join(source, 'attachments/att'), Buffer.from([0, 2, 255]));
  await fs.writeFile(path.join(source, 'attachments/att.thumb'), '缩略图');
  await fs.writeFile(path.join(source, 'vault.key'), Buffer.alloc(32, 127), { mode: 0o600 });
  await fs.writeFile(path.join(source, 'extra-file'), '也要备份');
  await fs.writeFile(
    path.join(source, 'config.json'),
    JSON.stringify({
      timezone: 'Pacific/Honolulu',
      port: 8787,
      connections: { lan: true },
      models: {
        chat: {
          provider: 'openai-compatible',
          model: 'test-chat',
          baseUrl: 'https://example.invalid/v1',
          apiKey: 'synthetic-only',
          vision: true,
        },
        background: { provider: 'codex-cli', model: 'gpt-6-astra' },
      },
    }),
  );
  return db;
}

// Keep an actual legacy writer in a separate process so SQLite's per-process
// shared-memory mappings cannot be shared with the migration's read-only handle.
if (process.send) {
  const db = await fixture(process.argv[2]);
  process.send('ready');
  process.once('disconnect', () => db.close());
}
