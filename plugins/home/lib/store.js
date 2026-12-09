import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const week = 7 * 24 * 60 * 60 * 1000;

function row(data) {
  if (!data) return;
  return { id: data.id, userId: data.user_id, packageName: data.package_name, postedAt: data.posted_at,
    ...JSON.parse(data.content) };
}

export class Inbox {
  constructor(dir) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(dir, 'inbox.sqlite'));
    this.db.exec('PRAGMA secure_delete=ON; PRAGMA temp_store=MEMORY; PRAGMA journal_mode=DELETE');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS items (
        user_id TEXT NOT NULL, id TEXT NOT NULL, package_name TEXT NOT NULL, posted_at INTEGER NOT NULL,
        source TEXT, content TEXT NOT NULL, PRIMARY KEY(user_id, id), UNIQUE(user_id, package_name, source)
      );
      CREATE INDEX IF NOT EXISTS expiry ON items(posted_at);
      CREATE TABLE IF NOT EXISTS icons (package_name TEXT PRIMARY KEY, png BLOB NOT NULL);
      CREATE TABLE IF NOT EXISTS push_devices (
        device_id TEXT PRIMARY KEY, token TEXT NOT NULL UNIQUE, approvals INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS push_times (
        user_id TEXT NOT NULL, kind TEXT NOT NULL, sent_at INTEGER NOT NULL, PRIMARY KEY(user_id, kind)
      );
      CREATE TABLE IF NOT EXISTS tv_users (tv_id TEXT PRIMARY KEY, user_id TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS tv_turns (
        id INTEGER PRIMARY KEY, user_id TEXT NOT NULL, created_at INTEGER NOT NULL, question TEXT NOT NULL, answer TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS tv_turns_recent ON tv_turns(user_id,id);
    `);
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

  selections() { return this.db.prepare('SELECT tv_id, user_id FROM tv_users').all(); }
  registerPush(deviceId, token, approvals) {
    // One atomic write. A caller can rotate its token but cannot displace another phone.
    const result = this.db.prepare(`
      INSERT INTO push_devices(device_id,token,approvals)
      SELECT ?,?,? WHERE NOT EXISTS (SELECT 1 FROM push_devices WHERE token=? AND device_id<>?)
      ON CONFLICT(device_id) DO UPDATE SET token=excluded.token, approvals=excluded.approvals
    `).run(deviceId,token,approvals ? 1 : 0,token,deviceId);
    return result.changes === 1;
  }
  pushToken(deviceId, approval = false) {
    return this.db.prepare('SELECT token FROM push_devices WHERE device_id=? AND approvals>=?').get(deviceId,approval ? 1 : 0)?.token;
  }
  unregisterPush(deviceId) {
    this.db.prepare('DELETE FROM push_devices WHERE device_id=?').run(deviceId);
  }
  clearInvalidPush(deviceId, token) {
    this.db.prepare('DELETE FROM push_devices WHERE device_id=? AND token=?').run(deviceId,token);
  }
  claimPush(userId, kind, now) {
    return this.db.prepare(`
      INSERT INTO push_times VALUES(?,?,?)
      ON CONFLICT(user_id,kind) DO UPDATE SET sent_at=excluded.sent_at
      WHERE sent_at <= excluded.sent_at - 60000
    `).run(userId,kind,now).changes === 1;
  }
  select(tvId, userId) {
    this.db.prepare('INSERT INTO tv_users VALUES(?,?) ON CONFLICT(tv_id) DO UPDATE SET user_id=excluded.user_id').run(tvId,userId);
  }
  tvMessages(userId, now) {
    const turns = this.db.prepare('SELECT question, answer FROM tv_turns WHERE user_id=? AND created_at>? ORDER BY id')
      .all(userId, now - week);
    return turns.flatMap(turn => [{role:'user',content:turn.question}, {role:'assistant',content:turn.answer}]);
  }
  saveTvTurn(userId, question, answer, now) {
    this.transaction(() => {
      this.db.prepare('INSERT INTO tv_turns(user_id,created_at,question,answer) VALUES(?,?,?,?)').run(userId,now,question,answer);
      this.db.prepare(`DELETE FROM tv_turns WHERE user_id=? AND id NOT IN
        (SELECT id FROM tv_turns WHERE user_id=? ORDER BY id DESC LIMIT 8)`).run(userId,userId);
    });
  }
  list(userId) {
    return this.db.prepare('SELECT * FROM items WHERE user_id=? ORDER BY posted_at DESC,id').all(userId).map(row);
  }
  get(userId, id) {
    return row(this.db.prepare('SELECT * FROM items WHERE user_id=? AND id=?').get(userId, id));
  }
  icon(pkg) {
    return this.db.prepare('SELECT png FROM icons WHERE package_name=?').get(pkg)?.png;
  }
  hasIcon(pkg) {
    return Boolean(this.db.prepare('SELECT 1 FROM icons WHERE package_name=?').get(pkg));
  }
  erase(item) {
    this.db.prepare('DELETE FROM items WHERE user_id=? AND id=?').run(item.userId, item.id);
  }
  prune(now) {
    return this.transaction(() => {
      this.db.prepare('DELETE FROM push_times WHERE sent_at<=?').run(now - 60000);
      this.db.prepare('DELETE FROM tv_turns WHERE created_at<=?').run(now - week);
      const old = this.db.prepare('SELECT * FROM items WHERE posted_at<=?').all(now - week).map(row);
      for (const item of old) this.erase(item);
      return old;
    });
  }
  change(userId, p, classified, png, now) {
    const { key, packageName, appName, postedAt } = p;
    return this.transaction(() => {
      if (png) this.db.prepare('INSERT OR IGNORE INTO icons VALUES(?,?)').run(packageName, png);
      if (classified && (classified.kind === 'ignore' || postedAt <= now - week)) return {};
      // Keep the existing ordinary-item index compatible with the first schema.
      // A masked row is directly addressable by the phone's random UUID.
      const source = createHash('sha256').update(key).digest('hex');
      let before = row(this.db.prepare('SELECT * FROM items WHERE user_id=? AND package_name=? AND source=?')
        .get(userId, packageName, source));
      if (!before) {
        const masked = this.get(userId, key);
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
      this.db.prepare('INSERT INTO items(user_id,id,package_name,posted_at,source,content) VALUES(?,?,?,?,?,?)')
        .run(userId, id, packageName, postedAt, masked ? null : source, JSON.stringify(content));
      return { before, after: this.get(userId, id) };
    });
  }
  close() { this.db.close(); }
}
