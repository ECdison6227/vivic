import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { backup, DatabaseSync } from 'node:sqlite';

export const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const json = (value) => JSON.stringify(value, null, 2) + '\n';
export const stat = (file) =>
  fs.lstat(file).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
  });
export async function fileHash(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

export class MigrationError extends Error {}
class SourceChanged extends MigrationError {}
export function fail(message) {
  throw new MigrationError(message);
}

export function contains(root, file) {
  const rel = path.relative(root, file);
  return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
}

// Resolve configured roots separately. All paths below them must stay inside, even
// when a workspace already has a linked memory, skills or attachments directory.
export async function safePath(root, relative = '') {
  const file = path.resolve(root, relative);
  if (!contains(root, file)) fail('目标路径超出了选定的目录。');
  let current = root;
  for (const part of path.relative(root, file).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    if ((await stat(current))?.isSymbolicLink()) fail('资料路径中有符号链接，请检查后再迁移。');
  }
  return file;
}
export async function canonical(file) {
  try {
    return await fs.realpath(file);
  } catch (error) {
    if (error.code !== 'ENOENT' || (await stat(file))?.isSymbolicLink()) throw error;
    return path.join(await canonical(path.dirname(file)), path.basename(file));
  }
}
export async function atomicFile(file, write, replace = false) {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = path.join(path.dirname(file), '.vivic-' + randomUUID());
  try {
    await write(temp);
    await fs.chmod(temp, 0o600);
    if (replace) await fs.rename(temp, file);
    else await fs.link(temp, file);
  } finally {
    await fs.rm(temp, { force: true });
  }
}
export async function putText(file, content) {
  if (await stat(file)) {
    if ((await fs.readFile(file, 'utf8')) === content) return false;
    fail('目标已有不同内容，已保留原文件。');
  }
  await atomicFile(file, (temp) => fs.writeFile(temp, content, { mode: 0o600 }));
  return true;
}
export async function readJson(file, fallback) {
  if (!(await stat(file))) return fallback;
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch {
    fail('资料文件无法读取或格式不正确，请检查后再试。');
  }
}

export async function readDatabase(file, consume) {
  if (!(await stat(file))?.isFile()) throw new SourceChanged('没有找到可读取的旧数据库。');
  const wal = await stat(file + '-wal');
  const shm = await stat(file + '-shm');
  if ((wal && !wal.isFile()) || (shm && !shm.isFile())) fail('旧数据库的日志文件类型异常。');
  // A sealed WAL-mode snapshot has no sidecars. An ordinary ro connection
  // would create them. A live DB must use the WAL index and SQLite read locks.
  const live = Boolean(wal?.size);
  if (live && !shm) throw new SourceChanged('旧数据库带有写入日志，但缺少对应索引，请使用完整的在线快照。');
  const journal = await stat(file + '-journal');
  if (journal && !journal.isFile()) fail('旧数据库的回滚日志文件类型异常。');
  // A rollback journal may contain recovery data. Let SQLite take its normal
  // shared reader lock and refuse a hot journal that needs write recovery.
  const uri =
    pathToFileURL(file).href + (live || journal?.size ? '?mode=ro&readonly_shm=1' : '?mode=ro&immutable=1');
  const before = await fs.stat(file, { bigint: true });
  const db = new DatabaseSync(uri, { readOnly: true });
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=5000; BEGIN');
    const value = await consume(db);
    if (!live) {
      const after = await fs.stat(file, { bigint: true });
      if (
        (await stat(file + '-wal'))?.size ||
        after.ino !== before.ino ||
        after.size !== before.size ||
        after.mtimeNs !== before.mtimeNs
      )
        throw new SourceChanged('旧资料正在变化，请重新预览。');
    }
    return value;
  } finally {
    db.close();
  }
}

export async function walk(root) {
  const files = [];
  async function visit(relative) {
    for (const name of (await fs.readdir(path.join(root, relative))).sort()) {
      const rel = path.join(relative, name);
      const info = await fs.lstat(path.join(root, rel));
      files.push({ rel, info });
      if (info.isDirectory()) await visit(rel);
    }
  }
  await visit('');
  return files;
}

async function sqliteFile(file, info) {
  if (!info.isFile() || info.size < 16) return false;
  const handle = await fs.open(file, 'r');
  try {
    const header = Buffer.alloc(16);
    await handle.read(header, 0, 16, 0);
    return header.toString('latin1') === 'SQLite format 3\0';
  } finally {
    await handle.close();
  }
}

const runtimeFile = (info) => info.isSocket() || info.isFIFO();

async function backupManifest(source, files) {
  // Only SQLite's shared-memory index changes as a side effect of reading.
  // Keep unrelated and attachment files even if their names end in "-shm".
  const indexed = new Map(files.map(({ rel, info }) => [rel, info]));
  const entries = [];
  for (const { rel, info } of files) {
    if (rel.endsWith('-shm') && !rel.startsWith('attachments' + path.sep)) {
      const base = rel.slice(0, -4);
      if (indexed.has(base) && await sqliteFile(path.join(source, base), indexed.get(base))) continue;
    }
    entries.push([rel, info.ino, info.mode, info.size, info.mtimeMs, info.ctimeMs]);
  }
  return {
    revision: digest(['verified-attachments-v1', entries]),
    skippedRuntimeFiles: files.filter(({ info }) => runtimeFile(info)).map(({ rel }) => rel),
  };
}

export async function backupInventory(source) {
  return backupManifest(source, await walk(source));
}

async function copySnapshot(source, temp, files) {
  const databases = new Set();
  for (const { rel, info } of files) {
    if (!rel.startsWith('attachments' + path.sep) && await sqliteFile(path.join(source, rel), info)) databases.add(rel);
  }
  for (const { rel, info } of files) {
    const from = path.join(source, rel),
      to = path.join(temp, rel);
    const base = rel.replace(/-(wal|shm|journal)$/, '');
    if (base !== rel && databases.has(base)) continue;
    if (runtimeFile(info)) continue;
    if (info.isDirectory()) await fs.mkdir(to, { mode: 0o700 });
    else if (info.isSymbolicLink()) await fs.symlink(await fs.readlink(from), to);
    else if (databases.has(rel)) {
      await readDatabase(from, (db) => backup(db, to));
      // A sealed backup should also open on a read-only volume without
      // asking the next SQLite reader to create an empty WAL and index.
      const sealed = new DatabaseSync(to);
      try {
        sealed.exec('PRAGMA journal_mode=DELETE');
      } finally {
        sealed.close();
      }
      await fs.chmod(to, 0o600);
    } else if (info.isFile()) {
      await fs.copyFile(from, to);
      await fs.chmod(to, 0o600 | (info.mode & 0o100));
    } else fail('旧目录含有不能备份的特殊文件，迁移尚未开始。');
  }
}

async function verifyAttachmentOriginals(temp, source) {
  const rows = await readDatabase(path.join(temp, 'vivicloud.db'), (db) => {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='attachments'").get()) return [];
    const columns = db.prepare('PRAGMA table_info(attachments)').all().map((c) => c.name);
    const fields = ['id', ...['size', 'sha256'].filter((key) => columns.includes(key))];
    return db.prepare('SELECT ' + fields.join(', ') + ' FROM attachments ORDER BY id').all();
  });
  if (!rows.length) return;
  const copyDir = path.join(temp, 'attachments');
  const sourceDir = path.join(source, 'attachments');
  if (!(await stat(copyDir))?.isDirectory())
    throw new SourceChanged('附件登记与原件不一致，备份中缺少附件目录。');
  for (const { id, size, sha256 } of rows) {
    if (typeof id !== 'string' || !/^[\w-]+$/.test(id))
      fail('完整备份失败，数据库含有无法对应到原件的附件编号。');
    const mismatch = new SourceChanged('附件登记与原件不一致（旧编号：' + id + '）。');
    const copy = path.join(copyDir, id);
    const info = await stat(copy);
    if (!info?.isFile() || (size != null && info.size !== size)) throw mismatch;
    // Older schemas lack a checksum. Compare against the original inside
    // the same before/after inventory boundary, without following links.
    let expected = sha256;
    if (expected == null) {
      const original = path.join(sourceDir, id);
      if (!(await stat(sourceDir))?.isDirectory() || !(await stat(original))?.isFile()) throw mismatch;
      expected = await fileHash(original);
    }
    if (await fileHash(copy) !== expected) throw mismatch;
  }
}

export async function backupSource(source, stateDir) {
  const root = await safePath(stateDir, 'backups');
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  const attempts = 3;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const temp = await fs.mkdtemp(path.join(root, '.vivicloud-'));
    try {
      const files = await walk(source);
      const details = await backupManifest(source, files);
      await copySnapshot(source, temp, files);
      await verifyAttachmentOriginals(temp, source);
      if ((await backupInventory(source)).revision !== details.revision)
        throw new SourceChanged('复制期间旧资料有变动。');
      const dest = path.join(root, 'vivicloud-' + new Date().toISOString().replaceAll(':', '-') + '-' + randomUUID().slice(0, 8));
      await fs.rename(temp, dest);
      return { path: dest, ...details };
    } catch (error) {
      await fs.rm(temp, { recursive: true, force: true });
      if (!(error instanceof SourceChanged) && error.code !== 'ENOENT' &&
          !(error.code === 'ERR_SQLITE_ERROR' && [5, 6].includes(error.errcode & 255))) throw error;
      if (attempt === attempts) {
        const reason = error instanceof SourceChanged ? error.message : '旧资料正在变化或被占用。';
        fail('完整备份失败，连续 ' + attempts + ' 次未能取得一致副本。' + reason + '请核对原件并暂停旧版写入后重试。');
      }
    }
  }
}
