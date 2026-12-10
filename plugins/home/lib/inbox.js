import { classify, shouldMask } from './classify.js';
import { open, push } from './node-policy.js';
import { caller, fields, forbidden, iconBytes, invalid, notification, phoneItem, tvItem, unavailable, visible } from './protocol.js';
import { week } from './store.js';

export class InboxGateway {
  queues = new Map();

  constructor(config, store, nodes, call, now = Date.now) {
    this.nodes = nodes;
    this.config = config;
    this.store = store;
    this.call = call;
    this.now = now;
  }

  phone(deviceId) {
    if (!deviceId || deviceId !== this.config.pairedDeviceId) forbidden();
  }

  tv(deviceId) {
    if (!this.config.tvs.has(deviceId)) forbidden();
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
    const had = visible(before, this.config);
    const has = visible(after, this.config);
    if (!had && !has) return;
    const op = has ? (had ? 'updated' : 'added') : 'removed';
    const item = tvItem(has ? after : before, this.store);
    if (!has) {
      item.title = '';
      item.body = '';
      delete item.confirm;
    }
    for (const tvId of this.config.tvs) {
      const current = () => {
        if (!this.config.tvs.has(tvId)) return false;
        const latest = this.store.get(item.id);
        if (!has) return !visible(latest, this.config);
        return visible(latest, this.config) && latest.postedAt > this.now() - week &&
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
    this.phone(deviceId);
    const now = this.now();
    notification(p, now);
    const result = p.change === 'posted' ? classify(p, this.config) : undefined;
    const masked = result ? result.masked : p.iconPng !== undefined && shouldMask(p);
    const png = masked ? undefined : iconBytes(p.iconPng);
    const { before, after } = this.store.change({ ...p, phoneDeviceId: deviceId }, result, png, now);
    await this.notify(before, after);
    const receipt = { ok: true };
    if (p.iconPng !== undefined) receipt.iconStored = Boolean(png);
    return receipt;
  }

  list(deviceId, p) {
    fields(p, []);
    this.phone(deviceId);
    return { items: this.store.list().map(phoneItem) };
  }

  digest(deviceId, p) {
    fields(p, []);
    this.tv(deviceId);
    return { items: this.store.list().filter(item => visible(item, this.config))
      .map(item => tvItem(item, this.store)) };
  }

  image(deviceId, p) {
    fields(p, ['ref']);
    if (typeof p.ref !== 'string' || !p.ref.startsWith('app:')) invalid();
    this.tv(deviceId);
    const pkg = p.ref.slice(4);
    if (!this.store.list().some(item => item.packageName === pkg && visible(item, this.config))) forbidden();
    const bytes = this.store.icon(pkg);
    if (!bytes) unavailable();
    return Buffer.from(bytes).toString('base64');
  }

  async confirm(deviceId, p, client) {
    fields(p, ['confirmId']);
    if (typeof p.confirmId !== 'string' || !p.confirmId) invalid();
    this.tv(deviceId);
    const item = this.store.get(p.confirmId);
    if (item?.kind !== 'needsConfirm' || !visible(item, this.config)) forbidden();
    const current = () => {
      if (!this.config.tvs.has(deviceId) || caller(client) !== deviceId) return false;
      const latest = this.store.get(item.id);
      return latest?.kind === 'needsConfirm' && latest.openKey === item.openKey && latest.postedAt > this.now() - week &&
        visible(latest, this.config);
    };
    try {
      await this.enqueue(deviceId, () => this.nodes.deliver(this.call, this.config.pairedDeviceId, open,
        { itemId: item.id, key: item.openKey, packageName: item.packageName }, current));
    } catch (err) {
      // A frozen phone can still have a registered node connection.
      if (this.push && current()) void this.push.notify('reminder',current);
      throw err;
    }
    return { ok: true };
  }

  close() {
    this.config.tvs.clear();
    this.nodes.grants.clear();
    this.store.close();
  }
}
