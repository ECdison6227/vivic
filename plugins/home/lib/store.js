import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const week = 7 * 24 * 60 * 60 * 1000;

function row(data) {
  if (!data) return;
  return { id: data.id, packageName: data.package_name, postedAt: data.posted_at,
    ...JSON.parse(data.content) };
}

export class Inbox {
  constructor(dir, pairedDeviceId, now = Date.now) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    // 旧版的 inbox.sqlite 按用户编号存，首升带过主人推送地址，满一周（从首次升级起算）后由 prune 删除。
    this.priorPath = join(dir, 'inbox.sqlite');
    const path = join(dir, 'owner.sqlite');
    const hasPrior = existsSync(this.priorPath);
    // 手机登记过的地址没变就不会再报，所以首次升级要带过来。
    const push = !existsSync(path) && hasPrior && pairedDeviceId && this.priorPush(pairedDeviceId);
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA secure_delete=ON; PRAGMA temp_store=MEMORY; PRAGMA journal_mode=DELETE');
    this.transaction(() => {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS items (
          id TEXT PRIMARY KEY, package_name TEXT NOT NULL, posted_at INTEGER NOT NULL,
          source TEXT, content TEXT NOT NULL, UNIQUE(package_name, source)
        );
        CREATE INDEX IF NOT EXISTS expiry ON items(posted_at);
        CREATE TABLE IF NOT EXISTS icons (package_name TEXT PRIMARY KEY, png BLOB NOT NULL);
        CREATE TABLE IF NOT EXISTS push_devices (
          device_id TEXT PRIMARY KEY, token TEXT NOT NULL UNIQUE, approvals INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS push_times (kind TEXT PRIMARY KEY, sent_at INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS tv_turns (
          id INTEGER PRIMARY KEY, created_at INTEGER NOT NULL, question TEXT NOT NULL, answer TEXT NOT NULL
        );
      `);
      if (hasPrior) {
        this.db.prepare("INSERT OR IGNORE INTO meta(key,value) VALUES('prior_retained_at',?)").run(String(now()));
      }
      this.db.prepare('DELETE FROM push_devices WHERE device_id IS NOT ?').run(pairedDeviceId ?? null);
      if (push) this.registerPush(pairedDeviceId, push.token, push.approvals, false);
    });
  }

  priorPush(deviceId) {
    const db = new DatabaseSync(this.priorPath, { readOnly: true });
    try {
      return db.prepare("SELECT 1 FROM sqlite_schema WHERE name='push_devices'").get() &&
        db.prepare('SELECT token, approvals FROM push_devices WHERE device_id=?').get(deviceId);
    } finally { db.close(); }
  }

  syncPriorPush(work) {
    if (!existsSync(this.priorPath)) return;
    const db = new DatabaseSync(this.priorPath);
    try {
      db.exec('PRAGMA secure_delete=ON; PRAGMA temp_store=MEMORY; PRAGMA journal_mode=DELETE');
      if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='push_devices'").get()) return;
      db.exec('BEGIN IMMEDIATE');
      try {
        work(db);
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    } finally { db.close(); }
  }

  transaction(work) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  registerPush(deviceId, token, approvals, syncPrior = true) {
    this.db.prepare(`
      INSERT INTO push_devices(device_id,token,approvals) VALUES(?,?,?)
      ON CONFLICT(device_id) DO UPDATE SET token=excluded.token, approvals=excluded.approvals
    `).run(deviceId,token,approvals ? 1 : 0);
    if (syncPrior) {
      this.syncPriorPush(db => {
        if (db.prepare('SELECT 1 FROM push_devices WHERE token=? AND device_id<>?').get(token, deviceId)) return;
        db.prepare('DELETE FROM push_devices WHERE device_id=?').run(deviceId);
        db.prepare('INSERT INTO push_devices(device_id,token,approvals) VALUES(?,?,?)').run(deviceId, token, approvals ? 1 : 0);
      });
    }
  }
  pushToken(deviceId, approval = false) {
    return this.db.prepare('SELECT token FROM push_devices WHERE device_id=? AND approvals>=?').get(deviceId,approval ? 1 : 0)?.token;
  }
  unregisterPush(deviceId) {
    this.db.prepare('DELETE FROM push_devices WHERE device_id=?').run(deviceId);
    this.syncPriorPush(db => {
      db.prepare('DELETE FROM push_devices WHERE device_id=?').run(deviceId);
    });
  }
  clearInvalidPush(deviceId, token) {
    this.db.prepare('DELETE FROM push_devices WHERE device_id=? AND token=?').run(deviceId,token);
    this.syncPriorPush(db => {
      db.prepare('DELETE FROM push_devices WHERE device_id=? AND token=?').run(deviceId, token);
    });
  }
  claimPush(kind, now) {
    return this.db.prepare(`
      INSERT INTO push_times VALUES(?,?)
      ON CONFLICT(kind) DO UPDATE SET sent_at=excluded.sent_at
      WHERE sent_at <= excluded.sent_at - 60000
    `).run(kind,now).changes === 1;
  }
  tvMessages(now) {
    const turns = this.db.prepare('SELECT question, answer FROM tv_turns WHERE created_at>? ORDER BY id').all(now - week);
    return turns.flatMap(turn => [{role:'user',content:turn.question}, {role:'assistant',content:turn.answer}]);
  }
  saveTvTurn(question, answer, now) {
    this.transaction(() => {
      this.db.prepare('INSERT INTO tv_turns(created_at,question,answer) VALUES(?,?,?)').run(now,question,answer);
      this.db.exec('DELETE FROM tv_turns WHERE id NOT IN (SELECT id FROM tv_turns ORDER BY id DESC LIMIT 8)');
    });
  }
  list() {
    return this.db.prepare('SELECT * FROM items ORDER BY posted_at DESC,id').all().map(row);
  }
  get(id) {
    return row(this.db.prepare('SELECT * FROM items WHERE id=?').get(id));
  }
  icon(pkg) {
    return this.db.prepare('SELECT png FROM icons WHERE package_name=?').get(pkg)?.png;
  }
  hasIcon(pkg) {
    return Boolean(this.db.prepare('SELECT 1 FROM icons WHERE package_name=?').get(pkg));
  }
  erase(item) {
    this.db.prepare('DELETE FROM items WHERE id=?').run(item.id);
  }
  prune(now) {
    if (existsSync(this.priorPath)) {
      const retainedAt = Number(this.db.prepare("SELECT value FROM meta WHERE key='prior_retained_at'").get()?.value);
      if (Number.isFinite(retainedAt) && retainedAt <= now - week) {
        for (const suffix of ['', '-wal', '-shm', '-journal']) rmSync(this.priorPath + suffix, { force: true });
        this.db.prepare("DELETE FROM meta WHERE key='prior_retained_at'").run();
      }
    }
    return this.transaction(() => {
      this.db.prepare('DELETE FROM push_times WHERE sent_at<=?').run(now - 60000);
      this.db.prepare('DELETE FROM tv_turns WHERE created_at<=?').run(now - week);
      const old = this.db.prepare('SELECT * FROM items WHERE posted_at<=?').all(now - week).map(row);
      for (const item of old) this.erase(item);
      return old;
    });
  }
  change(p, classified, png, now) {
    const { key, packageName, appName, postedAt } = p;
    return this.transaction(() => {
      if (png) this.db.prepare('INSERT OR IGNORE INTO icons VALUES(?,?)').run(packageName, png);
      if (classified && (classified.kind === 'ignore' || postedAt <= now - week)) return {};
      // A masked row is directly addressable by the phone's random UUID.
      const source = createHash('sha256').update(key).digest('hex');
      let before = row(this.db.prepare('SELECT * FROM items WHERE package_name=? AND source=?')
        .get(packageName, source));
      if (!before) {
        const masked = this.get(key);
        if (masked?.masked && masked.packageName === packageName) before = masked;
      }
      if (before) this.erase(before);
      if (!classified) return { before };
      const masked = classified.masked === true;
      let id = before?.id;
      if (!id || masked !== Boolean(before.masked)) {
        id = masked ? key : randomUUID();
      }
      const content = { appName, ...classified };
      if (classified.kind === 'needsConfirm') {
        content.openKey = key;
        content.phoneDeviceId = p.phoneDeviceId;
      }
      this.db.prepare('INSERT INTO items(id,package_name,posted_at,source,content) VALUES(?,?,?,?,?)')
        .run(id, packageName, postedAt, masked ? null : source, JSON.stringify(content));
      return { before, after: this.get(id) };
    });
  }
  close() { this.db.close(); }
}
