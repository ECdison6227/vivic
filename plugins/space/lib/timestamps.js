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

// Rich records may nest deadlines and reminders inside items. Some rich-card
// contracts use ISO date strings; validate those dates without changing their representation.
const isoFields = new Set(['createdAt', 'updatedAt', 'fetchedAt', 'refreshedAt', 'refreshCheckedAt', 'due', 'remind']);
const timeField = /^(?:(?:created|updated|completed|latest|expires|received|fetched|refreshed|refreshChecked|checked|due|remind)(?:At|_at)|due|remind|timestamp|refreshSince)$/u;

export function checkTimeFields(object, repair = false) {
    if (!object || typeof object !== 'object') return;
    for (const [key, value] of Object.entries(object)) {
        if (value == null) continue;
        const numericTime = typeof value === 'number' && (key === 'at' || /(?:_at|At)$/u.test(key));
        if (!numericTime && !timeField.test(key)) {
            checkTimeFields(value, repair);
            continue;
        }
        const iso = isoFields.has(key) && typeof value === 'string' && /^\d{4}-\d{2}-\d{2}(?:$|T)/u.test(value);
        if (isTimestamp(iso ? Date.parse(value) : value)) continue;
        if (!repair) throw new TimestampError(key);
        object[key] = null;
    }
}
