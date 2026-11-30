/**
 * Persistent state on SQLite (node:sqlite): tenant API keys, usage metering,
 * long-term user memory, and uploaded / generated files.
 * Each tenant (API key) only ever sees its own rows.
 */
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';

export interface Tenant { id: string; name: string }
export interface FileRecord { id: string; tenant: string; filename: string; bytes: number; purpose: string; created_at: number; session_id: string | null }

const hash = (key: string) => createHash('sha256').update(key).digest('hex');

export class Store {
  readonly db: DatabaseSync;
  readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
    mkdirSync(join(dir, 'files'), { recursive: true });
    this.db = new DatabaseSync(join(dir, 'duplex-live.db'));
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS api_keys (id TEXT PRIMARY KEY, key_hash TEXT UNIQUE NOT NULL, name TEXT NOT NULL, created_at INTEGER NOT NULL, disabled INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS usage (session_id TEXT PRIMARY KEY, tenant TEXT NOT NULL, model TEXT, started_at INTEGER, ended_at INTEGER, minutes REAL,
        asr_ms INTEGER, tts_chars INTEGER, llm_prompt INTEGER, llm_cached INTEGER, llm_completion INTEGER, search_calls INTEGER, cost_yuan REAL);
      CREATE TABLE IF NOT EXISTS memories (tenant TEXT NOT NULL, user TEXT NOT NULL, facts TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (tenant, user));
      CREATE TABLE IF NOT EXISTS files (id TEXT PRIMARY KEY, tenant TEXT NOT NULL, filename TEXT NOT NULL, bytes INTEGER NOT NULL, purpose TEXT NOT NULL,
        created_at INTEGER NOT NULL, session_id TEXT);
    `);
  }

  // ---------------------------------------------------------------- tenants

  createKey(name: string) {
    const key = 'dl_' + randomBytes(24).toString('hex');
    const id = 'ten_' + randomUUID().replace(/-/g, '').slice(0, 16);
    this.db.prepare('INSERT INTO api_keys (id, key_hash, name, created_at) VALUES (?, ?, ?, ?)').run(id, hash(key), name, Date.now());
    return { id, key, name };
  }

  /** Resolve a bearer key to its tenant; env keys map to the built-in "default" tenant. */
  tenantFor(key: string | undefined, envKeys: string[]): Tenant | null {
    if (!key) return null;
    if (envKeys.includes(key)) return { id: 'default', name: 'default' };
    const row = this.db.prepare('SELECT id, name FROM api_keys WHERE key_hash = ? AND disabled = 0').get(hash(key)) as Tenant | undefined;
    return row ?? null;
  }

  listKeys() { return this.db.prepare('SELECT id, name, created_at, disabled FROM api_keys ORDER BY created_at').all(); }
  disableKey(id: string) { return this.db.prepare('UPDATE api_keys SET disabled = 1 WHERE id = ?').run(id).changes > 0; }

  // ---------------------------------------------------------------- usage

  recordUsage(row: { session_id: string; tenant: string; model: string; started_at: number; ended_at: number; minutes: number; asr_ms: number; tts_chars: number;
    llm_prompt: number; llm_cached: number; llm_completion: number; search_calls: number; cost_yuan: number }) {
    this.db.prepare(`INSERT OR REPLACE INTO usage VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      row.session_id, row.tenant, row.model, row.started_at, row.ended_at, row.minutes, row.asr_ms, row.tts_chars,
      row.llm_prompt, row.llm_cached, row.llm_completion, row.search_calls, row.cost_yuan);
  }

  usageSummary(tenant?: string) {
    const where = tenant ? 'WHERE tenant = ?' : '';
    const args = tenant ? [tenant] : [];
    return this.db.prepare(`SELECT tenant, COUNT(*) sessions, ROUND(SUM(minutes),2) minutes, SUM(search_calls) searches, ROUND(SUM(cost_yuan),4) cost_yuan FROM usage ${where} GROUP BY tenant`).all(...args);
  }

  // ---------------------------------------------------------------- memory

  getMemory(tenant: string, user: string): string[] {
    const row = this.db.prepare('SELECT facts FROM memories WHERE tenant = ? AND user = ?').get(tenant, user) as { facts: string } | undefined;
    try { return row ? JSON.parse(row.facts) : []; } catch { return []; }
  }

  setMemory(tenant: string, user: string, facts: string[]) {
    this.db.prepare('INSERT OR REPLACE INTO memories VALUES (?, ?, ?, ?)').run(tenant, user, JSON.stringify(facts.slice(0, 100)), Date.now());
  }

  // ---------------------------------------------------------------- files

  private filePath(id: string) { return join(this.dir, 'files', id); }

  putFile(tenant: string, filename: string, data: Buffer, purpose: string, sessionId: string | null = null): FileRecord {
    const id = 'file_' + randomUUID().replace(/-/g, '').slice(0, 24);
    writeFileSync(this.filePath(id), data);
    const rec: FileRecord = { id, tenant, filename: filename.slice(0, 200), bytes: data.length, purpose, created_at: Date.now(), session_id: sessionId };
    this.db.prepare('INSERT INTO files VALUES (?, ?, ?, ?, ?, ?, ?)').run(rec.id, rec.tenant, rec.filename, rec.bytes, rec.purpose, rec.created_at, rec.session_id);
    return rec;
  }

  getFile(tenant: string, id: string) {
    return (this.db.prepare('SELECT * FROM files WHERE id = ? AND tenant = ?').get(id, tenant) as FileRecord | undefined) ?? null;
  }

  readFile(tenant: string, id: string) {
    const rec = this.getFile(tenant, id);
    if (!rec || !existsSync(this.filePath(id))) return null;
    return { rec, data: readFileSync(this.filePath(id)) };
  }

  listFiles(tenant: string) {
    return this.db.prepare('SELECT * FROM files WHERE tenant = ? ORDER BY created_at DESC LIMIT 100').all(tenant) as unknown as FileRecord[];
  }

  deleteFile(tenant: string, id: string) {
    const ok = this.db.prepare('DELETE FROM files WHERE id = ? AND tenant = ?').run(id, tenant).changes > 0;
    if (ok) rmSync(this.filePath(id), { force: true });
    return ok;
  }
}
