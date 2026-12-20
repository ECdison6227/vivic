import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export interface TunnelRecord {
  secretHash: string;
  createdAt: number;
  lastSeenAt: number;
}

export interface TunnelStoreOptions {
  dataDir?: string;
  maxTunnels?: number;
  staleTtlMs?: number;
  maxRegistrationsPerIpPerHour?: number;
  now?: () => number;
}

const DEFAULT_MAX_TUNNELS = 10_000;
const DEFAULT_STALE_TTL_MS = 180 * 24 * 60 * 60 * 1000;
const DEFAULT_MAX_REG_PER_IP_PER_HOUR = 30;
const RATE_WINDOW_MS = 60 * 60 * 1000;

function hashSecret(secret: string): string {
  return createHash('sha256').update(secret, 'utf8').digest('hex');
}

function safeHashEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export class TunnelStore {
  private readonly filePath?: string;
  private readonly maxTunnels: number;
  private readonly staleTtlMs: number;
  private readonly maxRegPerIpPerHour: number;
  private readonly now: () => number;
  private readonly records = new Map<string, TunnelRecord>();
  private readonly ipRegistrations = new Map<string, number[]>();

  constructor(options: TunnelStoreOptions = {}) {
    this.filePath = options.dataDir ? join(options.dataDir, 'tunnels.json') : undefined;
    this.maxTunnels = options.maxTunnels ?? DEFAULT_MAX_TUNNELS;
    this.staleTtlMs = options.staleTtlMs ?? DEFAULT_STALE_TTL_MS;
    this.maxRegPerIpPerHour = options.maxRegistrationsPerIpPerHour ?? DEFAULT_MAX_REG_PER_IP_PER_HOUR;
    this.now = options.now ?? (() => Date.now());
    this.verifyWritable();
    this.load();
  }

  get size(): number {
    return this.records.size;
  }

  private verifyWritable(): void {
    if (!this.filePath) return;
    const dir = dirname(this.filePath);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const probe = join(dir, `.write-probe-${process.pid}-${randomBytes(4).toString('hex')}`);
    writeFileSync(probe, 'ok\n', { mode: 0o600 });
    unlinkSync(probe);
  }

  private load(): void {
    if (!this.filePath) return;
    try {
      const raw = readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as Record<string, TunnelRecord>;
      if (!parsed || typeof parsed !== 'object') return;
      for (const [id, rec] of Object.entries(parsed)) {
        if (
          typeof rec?.secretHash === 'string' &&
          rec.secretHash.length === 64 &&
          typeof rec.createdAt === 'number' &&
          typeof rec.lastSeenAt === 'number'
        ) {
          this.records.set(id, {
            secretHash: rec.secretHash,
            createdAt: rec.createdAt,
            lastSeenAt: rec.lastSeenAt,
          });
        }
      }
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw err;
      }
    }
  }

  private persist(): void {
    if (!this.filePath) return;
    mkdirSync(dirname(this.filePath), { recursive: true, mode: 0o700 });
    const obj: Record<string, TunnelRecord> = {};
    for (const [id, rec] of this.records.entries()) {
      obj[id] = rec;
    }
    const tmpPath = `${this.filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    writeFileSync(tmpPath, JSON.stringify(obj, null, 2) + '\n', { mode: 0o600 });
    renameSync(tmpPath, this.filePath);
  }

  /**
   * Keep long-lived active tunnels fresh so continuous uptime never drops ownership.
   */
  touchActive(activeIds: Iterable<string>, minPersistIntervalMs = 60 * 60 * 1000): void {
    const nowMs = this.now();
    let changed = false;
    for (const id of activeIds) {
      const rec = this.records.get(id);
      if (!rec) continue;
      if (nowMs - rec.lastSeenAt >= minPersistIntervalMs) {
        rec.lastSeenAt = nowMs;
        changed = true;
      }
    }
    if (changed) {
      this.persist();
    }
  }

  /**
   * Prune only long-offline tunnels that are NOT currently online.
   */
  pruneStale(activeIds: { has(id: string): boolean } = new Set()): boolean {
    const cutoff = this.now() - this.staleTtlMs;
    let removed = false;
    for (const [id, rec] of this.records.entries()) {
      if (activeIds.has(id)) continue;
      if (rec.lastSeenAt < cutoff) {
        this.records.delete(id);
        removed = true;
      }
    }
    if (removed) {
      this.persist();
    }
    return removed;
  }

  private consumeIpQuota(clientIp: string): boolean {
    const nowMs = this.now();
    const cutoff = nowMs - RATE_WINDOW_MS;
    const recent = (this.ipRegistrations.get(clientIp) ?? []).filter((ts) => ts > cutoff);
    if (recent.length >= this.maxRegPerIpPerHour) {
      this.ipRegistrations.set(clientIp, recent);
      return false;
    }
    recent.push(nowMs);
    this.ipRegistrations.set(clientIp, recent);
    if (this.ipRegistrations.size > 5000) {
      for (const [ip, list] of this.ipRegistrations.entries()) {
        if (list.every((ts) => ts <= cutoff)) this.ipRegistrations.delete(ip);
      }
    }
    return true;
  }

  authenticateOrRegister(
    tunnelId: string,
    secret: string,
    clientIp: string,
    activeIds: { has(id: string): boolean } = new Set(),
  ): { ok: true; created: boolean } | { ok: false; code: 'auth_failed' | 'rate_limited' | 'capacity_full' } {
    const candidateHash = hashSecret(secret);
    const existing = this.records.get(tunnelId);
    const nowMs = this.now();

    if (existing) {
      if (!safeHashEqual(existing.secretHash, candidateHash)) {
        return { ok: false, code: 'auth_failed' };
      }
      const shouldPersist = nowMs - existing.lastSeenAt > 60_000;
      existing.lastSeenAt = nowMs;
      if (shouldPersist) this.persist();
      return { ok: true, created: false };
    }

    this.pruneStale(activeIds);
    if (this.records.size >= this.maxTunnels) {
      return { ok: false, code: 'capacity_full' };
    }
    if (!this.consumeIpQuota(clientIp)) {
      return { ok: false, code: 'rate_limited' };
    }

    this.records.set(tunnelId, {
      secretHash: candidateHash,
      createdAt: nowMs,
      lastSeenAt: nowMs,
    });
    this.persist();
    return { ok: true, created: true };
  }
}
