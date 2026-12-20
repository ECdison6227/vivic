import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { HomeError, invalid, unavailable } from './protocol.js';

const MAX_TOTAL_BYTES = 64 * 1024;
const MAX_FILES = 10;
const MAX_PREVIEW_CHARS = 200;
const MAX_PROMOTE_CHARS = 8_000;
const MEMORY_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}\.md$/;

function expandHome(pathValue) {
  if (typeof pathValue !== 'string' || !pathValue.trim()) return undefined;
  const trimmed = pathValue.trim();
  if (trimmed === '~') return homedir();
  if (trimmed.startsWith('~/')) return join(homedir(), trimmed.slice(2));
  return trimmed;
}

function hashMemory(content) {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

function normalizeForDedup(text) {
  return String(text ?? '').replace(/[\s\p{P}\p{S}]+/gu, '').toLowerCase();
}

export class MobileMemory {
  constructor({ workspaceDir }) {
    this.rootDir = expandHome(workspaceDir);
  }

  // 严格限制在 agent workspace 内，防路径穿越；符号链接解析后也必须落在 workspace 内。
  // 根目录做一次 realpath 规范化，兼容 macOS 上 /var -> /private/var 等符号链接前缀。
  canonicalRoot(rootDir) {
    const rootResolved = resolve(rootDir);
    try {
      return existsSync(rootResolved) ? realpathSync(rootResolved) : rootResolved;
    } catch {
      return rootResolved;
    }
  }

  assertContained(rootDir, targetPath) {
    const rootResolved = this.canonicalRoot(rootDir);
    const targetResolved = resolve(targetPath);
    if (targetResolved !== rootResolved && !targetResolved.startsWith(rootResolved + sep)) {
      throw new HomeError('INVALID_REQUEST', '记忆文件路径越界');
    }
    if (existsSync(targetResolved)) {
      const real = realpathSync(targetResolved);
      if (real !== rootResolved && !real.startsWith(rootResolved + sep)) {
        throw new HomeError('INVALID_REQUEST', '记忆文件路径越界');
      }
    }
    return targetResolved;
  }

  safeFileEntry(rootDir, fullPath, { allowTruncate = false } = {}) {
    const rootResolved = this.canonicalRoot(rootDir);
    const stat = lstatSync(fullPath, { throwIfNoEntry: false });
    if (!stat?.isFile()) return undefined;
    if (!allowTruncate && stat.size > MAX_TOTAL_BYTES) return undefined;
    const real = realpathSync(fullPath);
    if (real !== rootResolved && !real.startsWith(rootResolved + sep)) return undefined;
    return { real, stat, truncated: stat.size > MAX_TOTAL_BYTES };
  }

  readMemoryFile(rootDir, fullPath, name, options = {}) {
    const entry = this.safeFileEntry(rootDir, fullPath, options);
    if (!entry) return undefined;
    let raw;
    if (entry.truncated) {
      const buf = readFileSync(entry.real);
      raw = buf.subarray(Math.max(0, buf.length - MAX_TOTAL_BYTES)).toString('utf8').replace(/^\uFFFD+/, '');
    } else {
      raw = readFileSync(entry.real, 'utf8');
    }
    const content = raw.replace(/\r\n/g, '\n');
    const preview = content.replace(/\s+/g, ' ').trim().slice(0, MAX_PREVIEW_CHARS);
    return {
      name,
      date: new Date(entry.stat.mtimeMs).toISOString(),
      preview,
      content,
      updatedAtMs: Math.round(entry.stat.mtimeMs),
      ...(entry.truncated ? { truncated: true } : {}),
    };
  }

  recent() {
    if (!this.rootDir) {
      return { ok: true, userMarkdown: '', memoryMarkdown: '', recentFiles: [] };
    }
    const rootResolved = this.canonicalRoot(this.rootDir);
    if (existsSync(rootResolved) && !lstatSync(rootResolved).isDirectory()) {
      throw new HomeError('INVALID_REQUEST', '记忆工作区不是目录');
    }
    const readTop = name => {
      if (!existsSync(rootResolved)) return undefined;
      const full = this.assertContained(rootResolved, join(rootResolved, name));
      return this.readMemoryFile(rootResolved, full, name, { allowTruncate: true });
    };
    const userEntry = readTop('USER.md');
    const memoryEntry = readTop('MEMORY.md');

    const files = [];
    const memoryDir = join(rootResolved, 'memory');
    if (existsSync(memoryDir)) {
      this.assertContained(rootResolved, memoryDir);
      const resolvedMemoryDir = this.canonicalRoot(memoryDir);
      for (const name of readdirSync(resolvedMemoryDir)) {
        if (files.length >= MAX_FILES) break;
        if (!MEMORY_NAME_RE.test(name)) continue;
        // 文件名来自 readdir，无穿越可能；越界符号链接由 readMemoryFile 静默过滤。
        const full = resolve(resolvedMemoryDir, name);
        const entry = this.readMemoryFile(rootResolved, full, name);
        if (entry) files.push(entry);
      }
    }
    files.sort((a, b) => b.updatedAtMs - a.updatedAtMs);

    // 总计 <= 64 KiB：按时间倒序截断到预算内。
    let budget = MAX_TOTAL_BYTES;
    const recentFiles = [];
    for (const file of files) {
      const bytes = Buffer.byteLength(file.content, 'utf8');
      if (bytes > budget) break;
      budget -= bytes;
      recentFiles.push(file);
    }

    return {
      ok: true,
      userMarkdown: userEntry?.content ?? '',
      memoryMarkdown: memoryEntry?.content ?? '',
      recentFiles,
    };
  }

  promote({ text, sourceFile } = {}) {
    if (typeof text !== 'string' || !text.trim()) invalid();
    const cleaned = text.replace(/[\r\n\u0000-\u001F\u007F]+/g, ' ').trim();
    if (!cleaned) invalid();
    if (Buffer.byteLength(cleaned, 'utf8') > MAX_PROMOTE_CHARS) {
      throw new HomeError('INVALID_REQUEST', '单条长期记忆过长');
    }
    if (sourceFile !== undefined && (typeof sourceFile !== 'string' || sourceFile.length > 200 ||
        /[\r\n\u0000-\u001F\u007F]/.test(sourceFile))) invalid();

    if (!this.rootDir) unavailable();
    const rootResolved = this.canonicalRoot(this.rootDir);
    mkdirSync(rootResolved, { recursive: true, mode: 0o700 });

    const targetPath = this.assertContained(rootResolved, join(rootResolved, 'MEMORY.md'));
    const existing = existsSync(targetPath) ? readFileSync(targetPath, 'utf8') : '';
    const key = normalizeForDedup(cleaned);
    if (normalizeForDedup(existing).includes(key)) {
      return { ok: true, content: cleaned, hash: hashMemory(existing), deduplicated: true };
    }

    const stamp = new Date().toISOString();
    const line = `- ${cleaned}（${stamp}）${sourceFile ? ` · 来源：${sourceFile}` : ''}`;
    const content = `${existing.replace(/\s*$/, existing ? '\n' : '')}${line}\n`;
    if (Buffer.byteLength(content, 'utf8') > MAX_TOTAL_BYTES) {
      throw new HomeError('MEMORY_FULL', '长期记忆已达 64 KB 上限，请先在电脑上精简 MEMORY.md');
    }

    const tmpPath = this.assertContained(rootResolved, join(rootResolved, `.tmp-memory-${randomUUID()}.md`));
    let renamed = false;
    try {
      writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
      renameSync(tmpPath, targetPath);
      renamed = true;
    } finally {
      if (!renamed && existsSync(tmpPath)) {
        try { unlinkSync(tmpPath); } catch { /* ignore */ }
      }
    }
    return { ok: true, content: cleaned, hash: hashMemory(content) };
  }
}
