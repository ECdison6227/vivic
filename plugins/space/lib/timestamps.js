import { SpaceError } from './errors.js';

const first = Date.UTC(2000, 0, 1);
const last = Date.UTC(2100, 0, 1);
export const isTimestamp = value => Number.isSafeInteger(value) && value >= first && value <= last;

export class TimestampError extends SpaceError {
    constructor(field) { super(400, field + ' 的时间戳必须在 2000-01-01 至 2100-01-01 UTC 之间（毫秒）'); }
}

export function timestamp(value, field) {
    if (!isTimestamp(value)) throw new TimestampError(field);
    return value;
}

// These are protocol paths. Other rich-card data belongs to the producer.
const cardTimes = ['created_at', 'updated_at', 'due', 'remind', 'createdAt', 'updatedAt', 'expiresAt',
    'refreshSince', 'refreshedAt', 'refreshCheckedAt'];
const todoTimes = ['due', 'remind'];
const isoFields = new Set(['createdAt', 'updatedAt', 'refreshedAt', 'refreshCheckedAt', 'due', 'remind']);

function checkFields(record, fields, repair) {
    for (const field of fields) {
        const value = record?.[field];
        if (value == null) continue;
        const iso = isoFields.has(field) && typeof value === 'string' && /^\d{4}-\d{2}-\d{2}(?:$|T)/u.test(value);
        if (isTimestamp(iso ? Date.parse(value) : value)) continue;
        if (!repair) throw new TimestampError(field);
        record[field] = null;
    }
}

export function checkCardTimes(card, repair = false) {
    checkFields(card, cardTimes, repair);
    if (card.kind === 'task') checkFields(card.data, ['updated_at'], repair);
    const items = card.data?.record?.displayProps?.items;
    if (card.type === 'TodoCard' && Array.isArray(items))
        for (const item of items) checkFields(item, todoTimes, repair);
}
