/** Voice uses the answer-block inputs from plugins/space/lib/tools.js, with a smaller card budget. */
const blockTypes = ['text', 'sentence', 'stats', 'countdown', 'progress', 'stages', 'list', 'table', 'links'] as const;
const string = { type: 'string' };
const boolean = { type: 'boolean' };
const cells = { type: 'array', maxItems: 4, items: string };

export const cardParameters = {
  type: 'object', additionalProperties: false, required: ['title', 'blocks'],
  properties: {
    title: { type: 'string', minLength: 1, maxLength: 40 },
    icon: { type: 'string', maxLength: 32, description: '图标短名称' },
    blocks: {
      type: 'array', minItems: 1, maxItems: 4,
      items: {
        type: 'object', required: ['type'], additionalProperties: false,
        properties: {
          type: { type: 'string', enum: blockTypes }, title: string, text: { ...string, description: 'text 的正文' },
          runs: { type: 'array', minItems: 1, maxItems: 12, items: {
            type: 'object', required: ['text'], properties: { text: string, secondary: boolean }, additionalProperties: false,
          } },
          aside: { ...string, description: 'sentence 的小字备注' },
          id: { ...string, description: '清单块的稳定编号' }, ordered: boolean, empty: { ...string, description: '空清单的提示文字' },
          items: {
            type: 'array', maxItems: 12, items: { type: 'object' },
            description: 'stats 最多 3 项，填 label/value，可加 unit/suffix。countdown 最多 4 项，填 label/date，日期用 YYYY-MM-DD 或 YYYY-MM-DD HH:mm。progress 最多 6 项，填 label/value（0～100）。stages 最多 6 项，填 label/state（done/current/todo/blocked）。list 最多 12 项，填 title，可加 done、value、lines（副行文字数组）、day（YYYY-MM-DD）、url。links 最多 6 项，填 title/url，网址用完整的 HTTP(S) 链接。',
          },
          columns: cells, rows: { type: 'array', maxItems: 12, items: { anyOf: [
            cells, { type: 'object', required: ['cells'], properties: { cells, tone: string }, additionalProperties: false },
          ] } },
        },
      },
    },
  },
};

type Reader = (value: unknown, path: string) => unknown;
type Fields = Record<string, Reader>;

function object(value: unknown, path: string) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${path} 应为对象`);
  return value as Record<string, unknown>;
}

// Read only named fields, including inside list items and table rows.
function fields(required: Fields, optional: Fields = {}) {
  return (value: unknown, path: string) => {
    const source = object(value, path);
    const result: Record<string, unknown> = {};
    for (const [key, read] of Object.entries(required)) result[key] = read(source[key], `${path}.${key}`);
    for (const [key, read] of Object.entries(optional)) {
      if (source[key] !== undefined) result[key] = read(source[key], `${path}.${key}`);
    }
    return result;
  };
}

function arrayOf<T>(read: (v: unknown, path: string) => T, max: number, min = 1) {
  return (value: unknown, path: string) => {
    if (!Array.isArray(value) || value.length < min || value.length > max) throw new Error(`${path} 需要 ${min}～${max} 项`);
    return value.map((v, i) => read(v, `${path}[${i}]`));
  };
}

function text(max: number, preserveSpaces = false) {
  return (value: unknown, path: string) => {
    const source = typeof value === 'string' ? value : '';
    const content = preserveSpaces ? source : source.trim();
    // Space limits block fields in UTF-16 units. Mark truncation (including numeric labels).
    const clipped = content.length > max;
    const part = clipped ? content.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/u, '') : content;
    if (!part.trim()) throw new Error(`${path} 需要非空文字`);
    return clipped ? part + '…' : part;
  };
}

const flag: Reader = (v, path) => {
  if (typeof v !== 'boolean') throw new Error(`${path} 需要布尔值`);
  return v;
};
const choice = (...values: string[]): Reader => (v, path) => {
  if (typeof v !== 'string' || !values.includes(v)) throw new Error(`${path} 只支持 ${values.join('/')}`);
  return v;
};
const tone = choice('neutral', 'accent', 'green', 'orange', 'red', 'blue');
const id: Reader = (v, path) => {
  if (typeof v !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(v)) throw new Error(`${path} 需要 1～64 个字母、数字、下划线或短横线`);
  return v;
};
const url: Reader = (v, path) => {
  if (typeof v !== 'string' || v.length > 500 || !/^https?:\/\//i.test(v) || !URL.canParse(v)) throw new Error(`${path} 需要 500 字以内的完整 HTTP(S) 网址`);
  return v;
};
function date(allowTime: boolean): Reader {
  return (v, path) => {
    const match = typeof v === 'string' && /^(\d{4}-\d{2}-\d{2})(?: ([01]\d|2[0-3]):[0-5]\d)?$/.exec(v);
    const day = match ? Date.parse(match[1] + 'T00:00:00Z') : NaN;
    if (!match || (!allowTime && match[2]) || !Number.isFinite(day) || new Date(day).toISOString().slice(0, 10) !== match[1]) {
      throw new Error(`${path} 需要有效日期 YYYY-MM-DD${allowTime ? ' 或 YYYY-MM-DD HH:mm' : ''}`);
    }
    return v;
  };
}

const statValue: Reader = (v, path) => text(10)(typeof v === 'number' && Number.isFinite(v) ? String(v) : v, path);
const percent: Reader = (v, path) => {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 100) throw new Error(`${path} 需要 0～100 的数字`);
  return Math.round(v);
};
const heading = { title: text(24) };
const stat = fields({ label: text(12), value: statValue }, { unit: text(6), note: text(20), suffix: text(20), tone });
const stage = fields({ label: text(10), state: choice('done', 'current', 'todo', 'blocked') }, { date: date(true), note: text(30) });
const listItem = fields({ title: text(40) }, {
  id, done: flag, value: text(80), lines: arrayOf(text(120), 6, 0), day: date(false), url,
  note: text(80), tag: text(8), tone, date: date(true),
});

function uniqueIds(items: Record<string, unknown>[], path: string) {
  const ids = items.map(item => item.id).filter(id => id !== undefined);
  if (new Set(ids).size !== ids.length) throw new Error(`${path} 的 id 不能重复`);
}

function table(value: unknown, path: string) {
  const b = object(value, path);
  const columns = arrayOf(text(10), 4)(b.columns, path + '.columns');
  const rows = arrayOf((row, name) => {
    const r = Array.isArray(row) ? { cells: row } : object(row, name);
    const cells = arrayOf((v, key) => v === '' ? '' : text(24)(v, key), 4, 0)(r.cells, name + '.cells');
    return { ...fields({}, { tone })(r, name), cells: columns.map((_, i) => cells[i] ?? '') };
  }, 12)(b.rows, path + '.rows');
  return { columns, rows, ...fields({}, heading)(b, path) };
}

const blockReaders = {
  text: fields({ text: text(300) }),
  sentence: fields({ runs: arrayOf(fields({ text: text(240, true) }, { secondary: flag }), 12) }, { aside: text(120) }),
  stats: fields({ items: arrayOf(stat, 3) }),
  countdown: fields({ items: arrayOf(fields({ label: text(20), date: date(true) }, { note: text(30) }), 4) }, heading),
  progress: fields({ items: arrayOf(fields({ label: text(20), value: percent }, { tone, note: text(24) }), 6) }, heading),
  stages: fields({ items: arrayOf(stage, 6) }, heading),
  list: (value: unknown, path: string) => {
    const b = object(value, path);
    const items = arrayOf(listItem, 12, 0)(b.items, path + '.items');
    uniqueIds(items, path + '.items');
    const options = fields({}, { ...heading, id, ordered: flag, empty: text(80) })(b, path);
    if (options.ordered === false) delete options.ordered;
    return { ...options, items };
  },
  table,
  links: fields({ items: arrayOf(fields({ title: text(30), url }, { note: text(30) }), 6) }, heading),
} satisfies Record<typeof blockTypes[number], Reader>;

export function readCard(args: Record<string, unknown>) {
  if (typeof args.title !== 'string' || !args.title.trim()) throw new Error('title 需要非空标题');
  const title = [...args.title.trim()].slice(0, 40).join('');
  const blocks = arrayOf((raw, path) => {
    const { type } = object(raw, path);
    if (typeof type !== 'string' || !Object.hasOwn(blockReaders, type)) throw new Error(`${path}.type 不支持，只能用 ${blockTypes.join('/')}`);
    return { type, ...blockReaders[type as keyof typeof blockReaders](raw, path) };
  }, 4)(args.blocks, 'blocks');
  uniqueIds(blocks, 'blocks');
  const card = { title, ...fields({}, { icon: text(32) })(args, 'card'), blocks };
  if (Buffer.byteLength(JSON.stringify(card)) > 6 * 1024) throw new Error('整张卡片超过 6 KB，请精简内容');
  return card;
}
