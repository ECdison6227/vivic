import { classify, shouldMask } from './classify.js';
import { open, push } from './node-policy.js';
import { caller, fields, forbidden, iconBytes, invalid, notification, phoneItem, tvItem, unavailable, visible } from './protocol.js';
import { week } from './store.js';

export class InboxGateway {
  viewers = new Map();
  queues = new Map();

  constructor(config, store, nodes, call, now = Date.now) {
    this.nodes = nodes;
    this.config = config;
    this.store = store;
    this.call = call;
    this.now = now;
  }

  phone(deviceId) {
    const user = this.config.byPhone.get(deviceId);
    if (!user || user.role === 'guest') forbidden();
    return user;
  }

  audience(tvId, binding) {
    if (binding?.ready && this.viewers.get(tvId) === binding && this.config.tvs.has(tvId)) {
      const user = this.config.byUser.get(binding.userId);
      if (user?.role === 'adult') return user;
    }
  }

  // Preserve event order on one TV and let unrelated TVs proceed independently.
  enqueue(tvId, job) {
    const previous = this.queues.get(tvId) ?? Promise.resolve();
    const work = previous.then(job);
    const tail = work.catch(() => {});
    this.queues.set(tvId, tail);
    tail.then(() => { if (this.queues.get(tvId) === tail) this.queues.delete(tvId); });
    return work;
  }

  notify(before, after) {
    const pending = [];
    for (const [tvId, binding] of this.viewers) {
      const user = this.audience(tvId, binding);
      const had = visible(before, user, this.config.packages);
      const has = visible(after, user, this.config.packages);
      if (!has && !had) continue;
      const op = has ? (had ? 'updated' : 'added') : 'removed';
      const item = tvItem(has ? after : before, this.store);
      if (!has) {
        item.title = '';
        item.body = '';
        delete item.confirm;
      }
      const current = () => {
        if (!this.audience(tvId, binding)) return false;
        const latest = this.store.get(user.id, item.id);
        if (!has) return !visible(latest, user, this.config.packages);
        return visible(latest, user, this.config.packages) && latest.postedAt > this.now() - week &&
          latest.postedAt === item.postedAt && latest.kind === item.kind && latest.body === item.body &&
          latest.appName === item.appName && latest.title === item.title;
      };
      pending.push(this.enqueue(tvId, () => this.nodes.deliver(this.call, tvId, push, { op, item }, current)));
    }
    // The committed inbox is authoritative. A disconnected TV re-reads it on reconnect.
    return Promise.allSettled(pending);
  }

  prune() {
    const old = this.store.prune(this.now());
    return Promise.all(old.map(item => this.notify(item, undefined)));
  }

  async ingest(deviceId, p) {
    const user = this.phone(deviceId);
    const now = this.now();
    notification(p, now);
    const result = p.change === 'posted' ? classify(p, user, this.config.packages) : undefined;
    const masked = result ? result.masked : p.iconPng !== undefined && shouldMask(p);
    const png = masked ? undefined : iconBytes(p.iconPng);
    const { before, after } = this.store.change(user.id, { ...p, phoneDeviceId: deviceId }, result, png, now);
    await this.notify(before, after);
    const receipt = { ok: true };
    if (p.iconPng !== undefined) receipt.iconStored = Boolean(png);
    return receipt;
  }

  list(deviceId, p) {
    fields(p, []);
    return { items: this.store.list(this.phone(deviceId).id).map(phoneItem) };
  }

  digest(deviceId, p) {
    fields(p, ['userId']);
    if (typeof p.userId !== 'string' || !p.userId) invalid();
    const user = this.audience(deviceId, this.viewers.get(deviceId));
    if (!user || user.id !== p.userId) return { items: [] };
    return { items: this.store.list(user.id).filter(item => visible(item, user, this.config.packages))
      .map(item => tvItem(item, this.store)) };
  }

  image(deviceId, p) {
    fields(p, ['ref']);
    if (typeof p.ref !== 'string' || !p.ref.startsWith('app:')) invalid();
    const user = this.audience(deviceId, this.viewers.get(deviceId));
    const pkg = p.ref.slice(4);
    if (!user || !this.store.list(user.id).some(item => item.packageName === pkg && visible(item, user, this.config.packages))) forbidden();
    const bytes = this.store.icon(pkg);
    if (!bytes) unavailable();
    return Buffer.from(bytes).toString('base64');
  }

  async confirm(deviceId, p, client) {
    fields(p, ['confirmId']);
    if (typeof p.confirmId !== 'string' || !p.confirmId) invalid();
    const binding = this.viewers.get(deviceId);
    const user = this.audience(deviceId, binding);
    if (!user) forbidden();
    const item = this.store.get(user.id, p.confirmId);
    if (item?.kind !== 'needsConfirm' || !visible(item, user, this.config.packages)) forbidden();
    const current = () => {
      if (caller(client) !== deviceId || !this.audience(deviceId, binding)) return false;
      const latest = this.store.get(user.id, item.id);
      return latest?.kind === 'needsConfirm' && latest.openKey === item.openKey && latest.postedAt > this.now() - week &&
        visible(latest, user, this.config.packages);
    };
    try {
      await this.enqueue(deviceId, () => this.nodes.deliver(this.call, user.pairedDeviceId, open,
        { itemId: item.id, key: item.openKey, packageName: item.packageName }, current));
    } catch (err) {
      // A frozen phone can still have a registered node connection.
      if (this.push && current()) void this.push.notify(user.pairedDeviceId,'reminder',current);
      throw err;
    }
    return { ok: true };
  }

  close() {
    this.viewers.clear();
    this.nodes.grants.clear();
    this.store.close();
  }
}
