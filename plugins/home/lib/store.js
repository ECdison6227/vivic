import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { normalizeMeetingTemplate, countMeaningfulMeetingChars, MIN_LLM_SUMMARY_SPEECH_CHARS } from './meeting-text.js';

function readLegacyPush(path, deviceId) {
  if (!existsSync(path)) return;
  const source = new DatabaseSync(path,{readOnly:true});
  try {
    if (source.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='push_devices'").get()) {
      return source.prepare('SELECT token, approvals FROM push_devices WHERE device_id=?').get(deviceId);
    }
  } finally { source.close(); }
}

export class HomeStore {
  constructor(dir, pairedDeviceId) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(dir,'owner.sqlite'));
    try {
      this.db.exec(`
        PRAGMA secure_delete=ON;
        BEGIN IMMEDIATE;
        CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS push_devices (
          device_id TEXT PRIMARY KEY, token TEXT NOT NULL UNIQUE, approvals INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS push_times (kind TEXT PRIMARY KEY, sent_at INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS registered_tvs (device_id TEXT PRIMARY KEY, registered_at INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS meetings (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          summary_md TEXT NOT NULL,
          transcript TEXT NOT NULL,
          duration_ms INTEGER NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          brief TEXT NOT NULL DEFAULT '',
          segments_json TEXT NOT NULL DEFAULT '[]',
          chapters_json TEXT NOT NULL DEFAULT '[]',
          minutes_json TEXT,
          outline_json TEXT,
          marks_json TEXT NOT NULL DEFAULT '[]',
          template TEXT NOT NULL DEFAULT 'general'
        );
        CREATE INDEX IF NOT EXISTS idx_meetings_created_at ON meetings(created_at DESC, id DESC);
      `);
      const meetingCols = new Set(
        this.db.prepare('PRAGMA table_info(meetings)').all().map(col => col.name)
      );
      if (!meetingCols.has('template')) {
        this.db.exec("ALTER TABLE meetings ADD COLUMN template TEXT NOT NULL DEFAULT 'general'");
      }
      if (!meetingCols.has('brief')) {
        this.db.exec("ALTER TABLE meetings ADD COLUMN brief TEXT NOT NULL DEFAULT ''");
      }
      if (!meetingCols.has('segments_json')) {
        this.db.exec("ALTER TABLE meetings ADD COLUMN segments_json TEXT NOT NULL DEFAULT '[]'");
      }
      if (!meetingCols.has('chapters_json')) {
        this.db.exec("ALTER TABLE meetings ADD COLUMN chapters_json TEXT NOT NULL DEFAULT '[]'");
      }
      if (!meetingCols.has('minutes_json')) {
        this.db.exec('ALTER TABLE meetings ADD COLUMN minutes_json TEXT');
      }
      if (!meetingCols.has('outline_json')) {
        this.db.exec('ALTER TABLE meetings ADD COLUMN outline_json TEXT');
      }
      if (!meetingCols.has('marks_json')) {
        this.db.exec("ALTER TABLE meetings ADD COLUMN marks_json TEXT NOT NULL DEFAULT '[]'");
      }
      this.db.prepare('DELETE FROM push_devices WHERE device_id IS NOT ?').run(pairedDeviceId ?? null);
      this.db.prepare('DELETE FROM registered_tvs WHERE device_id=?').run(pairedDeviceId ?? null);
      // The check and any imported registration commit together, even on a later owner change.
      if (pairedDeviceId && this.markLegacyPushChecked(pairedDeviceId)) {
        const current = this.db.prepare('SELECT 1 FROM push_devices WHERE device_id=?').get(pairedDeviceId);
        if (!current) {
          const legacy = readLegacyPush(join(dir,'inbox.sqlite'),pairedDeviceId);
          if (legacy) this.db.prepare('INSERT INTO push_devices(device_id,token,approvals) VALUES(?,?,?)')
            .run(pairedDeviceId,legacy.token,legacy.approvals);
        }
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.close();
      throw err;
    }
  }

  registeredTvs() {
    return this.db.prepare('SELECT device_id FROM registered_tvs ORDER BY registered_at,device_id').all().map(row => row.device_id);
  }
  registerTv(id) {
    this.db.prepare('INSERT OR IGNORE INTO registered_tvs(device_id,registered_at) VALUES(?,?)').run(id, Date.now());
  }
  revokeTv(id) {
    this.db.prepare('DELETE FROM registered_tvs WHERE device_id=?').run(id);
  }

  registerPush(deviceId, token, approvals) {
    this.db.prepare(`
      INSERT INTO push_devices(device_id,token,approvals) VALUES(?,?,?)
      ON CONFLICT(device_id) DO UPDATE SET token=excluded.token, approvals=excluded.approvals
    `).run(deviceId,token,approvals ? 1 : 0);
  }
  pushToken(deviceId, approval = false) {
    return this.db.prepare('SELECT token FROM push_devices WHERE device_id=? AND approvals>=?').get(deviceId,approval ? 1 : 0)?.token;
  }
  markLegacyPushChecked(deviceId) {
    return this.db.prepare("INSERT OR IGNORE INTO meta(key,value) VALUES(?,'1')").run('legacy_push_checked:'+deviceId).changes === 1;
  }
  unregisterPush(deviceId) {
    this.markLegacyPushChecked(deviceId);
    this.db.prepare('DELETE FROM push_devices WHERE device_id=?').run(deviceId);
  }
  clearInvalidPush(deviceId, token) {
    this.markLegacyPushChecked(deviceId);
    this.db.prepare('DELETE FROM push_devices WHERE device_id=? AND token=?').run(deviceId,token);
  }
  claimPush(kind, now) {
    return this.db.prepare(`
      INSERT INTO push_times VALUES(?,?)
      ON CONFLICT(kind) DO UPDATE SET sent_at=excluded.sent_at
      WHERE sent_at <= excluded.sent_at - 60000
    `).run(kind,now).changes === 1;
  }

  saveMeeting({ id, title, summaryMd, transcript, durationMs, createdAt, updatedAt, brief = '', segments = [], chapters = [], minutes, outline, marks = [], template }) {
    const segmentsJson = JSON.stringify(Array.isArray(segments) ? segments : []);
    const chaptersJson = JSON.stringify(Array.isArray(chapters) ? chapters : []);
    const minutesJson = minutes === undefined ? null : JSON.stringify(minutes);
    const outlineJson = outline === undefined ? null : JSON.stringify(outline);
    const marksJson = JSON.stringify(Array.isArray(marks) ? marks : []);
    this.db.prepare(`
      INSERT INTO meetings(id,title,summary_md,transcript,duration_ms,created_at,updated_at,brief,segments_json,chapters_json,minutes_json,outline_json,marks_json,template)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET
        title=excluded.title,
        summary_md=excluded.summary_md,
        transcript=excluded.transcript,
        duration_ms=excluded.duration_ms,
        updated_at=excluded.updated_at,
        brief=excluded.brief,
        segments_json=excluded.segments_json,
        chapters_json=excluded.chapters_json,
        minutes_json=excluded.minutes_json,
        outline_json=excluded.outline_json,
        marks_json=excluded.marks_json,
        template=excluded.template
    `).run(id, title, summaryMd, transcript, durationMs, createdAt, updatedAt, String(brief ?? ''), segmentsJson, chaptersJson, minutesJson, outlineJson, marksJson, normalizeMeetingTemplate(template));
    return this.getMeeting(id);
  }

  getMeeting(id, { forUpdate = false } = {}) {
    const row = this.db.prepare(
      'SELECT id, title, summary_md, transcript, duration_ms, created_at, updated_at, brief, segments_json, chapters_json, minutes_json, outline_json, marks_json, template FROM meetings WHERE id=?'
    ).get(id);
    if (!row) return undefined;
    const minutes = safeParseJsonObject(row.minutes_json);
    // Explicit checkbox writes take precedence over later draft uploads. This
    // bookkeeping is local to the stored snapshot, never supplied by a client.
    if (minutes && !forUpdate) delete minutes.toggledIndexes;
    return {
      id: row.id,
      title: row.title,
      template: normalizeMeetingTemplate(row.template),
      summaryMd: row.summary_md,
      transcript: row.transcript,
      durationMs: row.duration_ms,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      brief: row.brief || '',
      segments: safeParseJsonArray(row.segments_json),
      chapters: safeParseJsonArray(row.chapters_json),
      minutes,
      outline: safeParseJsonObject(row.outline_json),
      marks: safeParseJsonArray(row.marks_json),
    };
  }

  listMeetings(limit = 50) {
    const bounded = Math.max(1, Math.min(100, Number.isSafeInteger(limit) ? limit : 50));
    const rows = this.db.prepare(`
      SELECT id, title, summary_md, brief, transcript, length(transcript) AS transcript_chars,
             minutes_json, marks_json, template, duration_ms, created_at, updated_at
      FROM meetings ORDER BY created_at DESC, id DESC LIMIT ?
    `).all(bounded);
    return rows.map(row => {
      const minutes = safeParseJsonObject(row.minutes_json);
      const todos = Array.isArray(minutes?.todos) ? minutes.todos : [];
      const excerpt = meetingExcerpt(row.summary_md);
      const rawTranscript = typeof row.transcript === 'string' ? row.transcript : '';
      const meaningfulChars = countMeaningfulMeetingChars(rawTranscript);
      const hasTranscript = rawTranscript.trim().length > 0;
      return {
        id: row.id,
        title: row.title,
        template: normalizeMeetingTemplate(row.template),
        brief: row.brief || excerpt,
        excerpt,
        durationMs: row.duration_ms,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        transcriptChars: Number(row.transcript_chars ?? 0),
        meaningfulChars,
        lowInfo: hasTranscript && meaningfulChars < MIN_LLM_SUMMARY_SPEECH_CHARS,
        decisionCount: Array.isArray(minutes?.decisions) ? minutes.decisions.length : 0,
        todoCount: todos.length,
        openTodoCount: todos.filter(todo => !todo?.done).length,
        markCount: safeParseJsonArray(row.marks_json).length,
      };
    });
  }

  deleteMeeting(id) {
    return this.db.prepare('DELETE FROM meetings WHERE id=?').run(id).changes > 0;
  }

  searchMeetings(query, limit = 10) {
    const bounded = Math.max(1, Math.min(20, Number.isSafeInteger(limit) ? limit : 10));
    const trimmed = typeof query === 'string' ? query.trim() : '';
    if (!trimmed) {
      return this.listMeetings(bounded).map(item => ({ ...item, matchedSnippet: item.excerpt }));
    }
    const tokens = [...new Set(trimmed.toLowerCase().split(/\s+/).filter(Boolean))].slice(0, 6);
    const escapeLike = s => s.replace(/[\\%_]/g, '\\$&');
    const expr = "LOWER(title || ' ' || summary_md || ' ' || transcript)";
    const andWhere = tokens.map(() => `${expr} LIKE ? ESCAPE '\\'`).join(' AND ');
    const andParams = tokens.map(tok => `%${escapeLike(tok)}%`);
    let rows = this.db.prepare(
      `SELECT id, title, summary_md, transcript, duration_ms, created_at, updated_at, template FROM meetings WHERE ${andWhere} ORDER BY created_at DESC, id DESC LIMIT ?`
    ).all(...andParams, bounded);
    if (rows.length === 0 && tokens.length > 1) {
      const orWhere = tokens.map(() => `${expr} LIKE ? ESCAPE '\\'`).join(' OR ');
      const candidateLimit = Math.max(bounded * 4, 40);
      const candidates = this.db.prepare(
        `SELECT id, title, summary_md, transcript, duration_ms, created_at, updated_at, template FROM meetings WHERE ${orWhere} ORDER BY created_at DESC, id DESC LIMIT ?`
      ).all(...andParams, candidateLimit);
      rows = candidates
        .map(row => {
          const titleLower = row.title.toLowerCase();
          const bodyLower = `${row.summary_md}\n${row.transcript}`.toLowerCase();
          let score = 0;
          for (const tok of tokens) {
            if (titleLower.includes(tok)) score += 2;
            else if (bodyLower.includes(tok)) score += 1;
          }
          return { row, score };
        })
        .sort((a, b) => (b.score - a.score) || (b.row.created_at - a.row.created_at) || b.row.id.localeCompare(a.row.id))
        .slice(0, bounded)
        .map(item => item.row);
    }
    return rows.map(row => ({
      id: row.id,
      title: row.title,
      template: normalizeMeetingTemplate(row.template),
      excerpt: meetingExcerpt(row.summary_md),
      matchedSnippet: extractMatchedSnippet(row.summary_md, row.transcript, tokens),
      durationMs: row.duration_ms,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      transcriptChars: row.transcript.length,
    }));
  }

  close() { this.db.close(); }
}

function safeParseJsonArray(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function safeParseJsonObject(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function stripMarkdownLine(line) {
  return line
    .replace(/^#{1,6}\s+/, '')
    .replace(/^[-*+]\s+\[[ xX]\]\s+/, '')
    .replace(/^[-*+]\s+/, '')
    .replace(/^\d+\.\s+/, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[*_`~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function meetingExcerpt(summaryMd, maxChars = 80) {
  const lines = String(summaryMd ?? '').split(/\r?\n/);
  for (const raw of lines) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (/^#{1,6}(\s|$)/.test(trimmed)) continue;
    if (/^\[?\d{1,2}:\d{2}(?::\d{2})?\]?/.test(trimmed)) continue;
    if (/^[-*+]\s*(记录时间|录音时长|会议编号|日期|时长)[：:]/.test(trimmed)) continue;
    if (/^[-*+]\s*(\[[ xX]\]\s*)?(补充负责人与截止时间|核对以上要点)/.test(trimmed)) continue;
    if (/^[-*+]?\s*(暂未识别到清晰人声|本次录音中暂未识别到明确待办|本次未提及明确待办|…（)/.test(trimmed)) continue;
    const cleaned = stripMarkdownLine(trimmed);
    if (!cleaned) continue;
    if (cleaned.length <= maxChars) return cleaned;
    return `${cleaned.slice(0, maxChars - 1).trimEnd()}…`;
  }
  return '';
}

function extractMatchedSnippet(summaryMd, transcript, tokens, maxChars = 240) {
  for (const source of [summaryMd, transcript]) {
    const text = String(source ?? '');
    const lower = text.toLowerCase();
    for (const tok of tokens) {
      const idx = lower.indexOf(tok);
      if (idx >= 0) {
        const start = Math.max(0, idx - 60);
        const end = Math.min(text.length, idx + tok.length + 140);
        const slice = text.slice(start, end).replace(/\s+/g, ' ').trim();
        const prefix = start > 0 ? '…' : '';
        const suffix = end < text.length ? '…' : '';
        const full = `${prefix}${slice}${suffix}`;
        return full.length <= maxChars ? full : `${full.slice(0, maxChars - 1)}…`;
      }
    }
  }
  return meetingExcerpt(summaryMd, maxChars);
}
