import { createHash } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import { PNG } from 'pngjs';
import { clockLabels, clockWidget, contains, digest, isHome, nativeClockClass, nativeListClass, systemUi } from './screen.js';

const tile = 32;
const windowMs = 1200;
const cacheMs = 2000;
const samplingClock = { now: () => performance.now(), sleep: pause };

// One private screencap. Decode it at most once, at native resolution. Neither
// the PNG nor its decoded bytes are part of a frame, model result or log entry.
export class ScreenSample {
  #png;
  #rgba;
  #tiles;
  constructor(buffer, androidRaw = false, expectedHeaderBytes) {
    if (androidRaw) {
      // Older screencap headers end after the pixel format. Newer Android
      // also writes a dataspace. Neither header is part of the RGBA plane.
      if (buffer.length < 12 || buffer.readUInt32LE(8) !== 1) throw Error('画面格式无效');
      this.width = buffer.readUInt32LE(0);
      this.height = buffer.readUInt32LE(4);
      const header = buffer.length - this.width * this.height * 4;
      if ((header !== 12 && header !== 16) || (expectedHeaderBytes !== undefined && header !== expectedHeaderBytes))
        throw Error('画面长度无效');
      this.#rgba = buffer.subarray(header);
    } else {
      if (buffer.length < 33 || buffer.readBigUInt64BE() !== 0x89504e470d0a1a0an || buffer.toString('ascii', 12, 16) !== 'IHDR')
        throw Error('画面无效');
      this.width = buffer.readUInt32BE(16);
      this.height = buffer.readUInt32BE(20);
      this.#png = buffer;
    }
    if (!this.width || !this.height || this.width * this.height > 12000000) throw Error('画面无效');
    this.signature = digest(buffer);
  }
  async project() {
    const { default: photon } = await import('@silvia-odwyer/photon-node');
    this.#rgba ??= PNG.sync.read(this.#png).data;
    const scale = Math.min(1, 1280 / Math.max(this.width, this.height));
    const width = Math.max(1, Math.round(this.width * scale)), height = Math.max(1, Math.round(this.height * scale));
    const source = new photon.PhotonImage(this.#rgba, this.width, this.height);
    let resized;
    try {
      if (scale < 1) resized = photon.resize(source, width, height, photon.SamplingFilter.Triangle);
      const png = (resized ?? source).get_bytes();
      return { format: 'png', base64: Buffer.from(png).toString('base64'), width, height, nativeWidth: this.width,
        nativeHeight: this.height, capturedAtMs: Date.now(), signature: this.signature };
    } finally {
      resized?.free();
      source.free();
    }
  }
  tileSignatures(previous) {
    if (!this.#tiles) {
      if (previous instanceof ScreenSample && previous.signature === this.signature)
        return this.#tiles = previous.tileSignatures();
      const hashes = [];
      for (let y = 0; y < this.height; y += tile) {
        if (previous instanceof ScreenSample && previous.#tiles && previous.width === this.width && previous.height === this.height && this.#rgba && previous.#rgba) {
          const start = y * this.width * 4, end = Math.min(y + tile, this.height) * this.width * 4;
          if (this.#rgba.subarray(start, end).equals(previous.#rgba.subarray(start, end))) {
            const columns = Math.ceil(this.width / tile), index = (y / tile) * columns;
            for (let i = index; i < index + columns; i++) hashes.push(previous.#tiles[i]);
            continue;
          }
        }
        for (let x = 0; x < this.width; x += tile)
          hashes.push(this.regionSignature([x, y, x + tile, y + tile]));
      }
      this.#tiles = hashes;
    }
    return this.#tiles;
  }
  // Per changed tile, retain 32 bitmasks of positions, never RGBA values.
  // The tree arrives after sampling; it may split a tile between a glyph and
  // a switch. A tile hash alone cannot establish which control actually moved.
  changedRows(previous, index) {
    const columns = Math.ceil(this.width / tile);
    const left = index % columns * tile, top = Math.floor(index / columns) * tile;
    const width = Math.min(tile, this.width - left), height = Math.min(tile, this.height - top);
    const rows = new Uint32Array(height);
    for (let y = 0; y < height; y++) {
      let offset = ((top + y) * this.width + left) * 4;
      for (let x = 0; x < width; x++, offset += 4)
        if (this.#rgba.readUInt32LE(offset) !== previous.#rgba.readUInt32LE(offset)) rows[y] |= 1 << x;
    }
    return rows;
  }
  staticTileSignature(index, movingRows) {
    const columns = Math.ceil(this.width / tile);
    const left = index % columns * tile, top = Math.floor(index / columns) * tile;
    const width = Math.min(tile, this.width - left), height = Math.min(tile, this.height - top);
    this.#rgba ??= PNG.sync.read(this.#png).data;
    const data = Buffer.allocUnsafe(width * height * 4);
    for (let y = 0; y < height; y++) {
      const start = ((top + y) * this.width + left) * 4;
      this.#rgba.copy(data, y * width * 4, start, start + width * 4);
      for (let x = 0; x < width; x++)
        if (movingRows[y] & (1 << x)) data.writeUInt32LE(0, (y * width + x) * 4);
    }
    return digest(data);
  }
  regionSignature([x1, y1, x2, y2]) {
    const left = Math.max(0, x1), top = Math.max(0, y1);
    const right = Math.min(this.width, x2), bottom = Math.min(this.height, y2);
    if (left >= right || top >= bottom) return;
    this.#rgba ??= PNG.sync.read(this.#png).data;
    const hash = createHash('sha256').update(this.width + 'x' + this.height + ':');
    for (let y = top; y < bottom; y++) {
      const row = y * this.width;
      hash.update(this.#rgba.subarray((row + left) * 4, (row + right) * 4));
    }
    return hash.digest('hex');
  }
}

function movingBlocks(intervals) {
  const moving = new Set();
  for (const interval of intervals)
    for (const block of interval.moving.keys()) moving.add(block);
  return moving;
}

const intersects = (a, b) => a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];
const area = b => (b[2] - b[0]) * (b[3] - b[1]);
// Keep the app pixels in a tile crossed by a bar edge, even a single scanline.
export function outsideRect(rect, bar) {
  if (!intersects(rect, bar)) return [rect];
  const [l,t,r,b] = rect, top = Math.max(t, bar[1]), bottom = Math.min(b, bar[3]);
  return [[l,t,r,top], [l,bottom,r,b], [l,top,Math.max(l, bar[0]),bottom], [Math.min(r, bar[2]),top,r,bottom]]
    .filter(([x,y,right,base]) => right > x && base > y);
}
const stateControl = n => n.flags.editable || n.flags.checkable || n.actions?.includes('set_text') ||
  /^(?:switch|checkbox|radio(?:_button)?|toggle_button|text_field)$/i.test(n.role);
export const inputNode = n => stateControl(n) || n.flags.clickable || n.flags.scrollable || n.role?.toLowerCase() === 'button' || n.actions?.length > 0;

function ancestorRefs(refs, parents) {
  const found = new Set();
  for (let ref of refs) {
    while (ref && !found.has(ref)) {
      found.add(ref);
      ref = parents.get(ref);
    }
  }
  return found;
}

const scrollContainer = n => n.flags.scrollable || n.actions?.some(a => /^scroll/.test(a)) ||
  /^(?:(?:android\.widget\.|androidx\.recyclerview\.widget\.)?(?:list_?view|grid_?view|recycler_?view|scroll_?view)|list|grid)$/i.test(n.role) ||
  nativeListClass(n.className) || nativeListClass(n.role) || /^(?:list|grid)[_ -]?item$/i.test(n.role);

function scrollPane(n) {
  return !n.flags.clickable && !stateControl(n) && !n.text && !n.contentDescription &&
    (n.actions ?? []).every(a => /^scroll/.test(a));
}
function launcherWorkspace(n, app, screen) {
  return isHome(app) && n.viewId === app + ':id/workspace' && contains(n.bounds, screen) && contains(screen, n.bounds) && scrollPane(n);
}

// A provider frame may have separate children for the hands and the spoken
// date. Only inherit through its own passive, fully contained subtree.
function addClockCaptionRefs(root, owner, children, captions) {
  const pending = [root];
  while (pending.length) {
    const parent = pending.pop();
    for (const child of children.get(parent.ref) ?? []) {
      if (captions.has(child.ref) || inputNode(child) || scrollContainer(child) || !contains(parent.bounds, child.bounds)) continue;
      const namespace = /^([^:]+):/.exec(child.viewId)?.[1];
      if (namespace && namespace !== owner && namespace !== 'android') continue;
      captions.add(child.ref);
      pending.push(child);
    }
  }
}

// A clock may consist of a time face, a same-sized click receiver and the
// launcher's focus wrapper. Never transfer that proof to a coincident sibling.
function clockAreas(nodes, app, screen, systemBars, parents) {
  const byRef = new Map(nodes.map(n => [n.ref, n]));
  if (byRef.size !== nodes.length) return [];
  const children = Map.groupBy(nodes, n => n.parentRef);
  const groups = new Map();
  for (const face of nodes) {
    const bounds = face.bounds;
    if (!clockLabels(face) || stateControl(face) || face.actions?.some(a => !['activate','click','focus','long_press'].includes(a)) || !contains(screen, bounds) ||
        bounds[0] >= bounds[2] || bounds[1] >= bounds[3] || area(bounds) > area(screen) / 4) continue;
    const provider = clockWidget(face, app);
    const statusClock = face.viewId === 'com.android.systemui:id/clock' &&
      systemBars.some(a => a.type === 'STATUS_BAR' && contains(a.bounds, bounds));
    if (!provider && !statusClock && !nativeClockClass(face.role) && !nativeClockClass(face.className)) continue;

    const path = [face], refs = new Set([face.ref]);
    let parent = face.parentRef;
    while (parent && byRef.has(parent) && !refs.has(parent)) {
      const node = byRef.get(parent);
      refs.add(node.ref);
      path.push(node);
      parent = node.parentRef;
    }
    if (parent || nodes.some(n => scrollContainer(n) && (refs.has(n.ref) || intersects(n.bounds, bounds)) &&
        !launcherWorkspace(n, app, screen))) continue;

    const key = bounds.join(',');
    const clock = groups.get(key) ?? { type: 'CLOCK', bounds, faces: new Set(), captions: new Set(), receivers: new Set(),
      scopes: new Map(), workspaceRefs: new Set() };
    groups.set(key, clock);
    clock.faces.add(face.ref);
    clock.receivers.add(face.ref);
    const owner = provider || statusClock ? face.viewId.split(':')[0] : app;
    addClockCaptionRefs(face, owner, children, clock.captions);
    // Only the known provider frame and its same-bounds launcher focus host
    // share the face's pixel ownership. Every other input keeps its own guard.
    const frame = path[1];
    if (provider && isHome(app) && frame?.viewId === owner + ':id/widget_frame' &&
        !frame.text && !frame.contentDescription && !stateControl(frame) && frame.bounds.join(',') === key &&
        (frame.actions ?? []).every(a => ['activate','click','focus'].includes(a))) {
      clock.receivers.add(frame.ref);
      addClockCaptionRefs(frame, owner, children, clock.captions);
      const host = path[2];
      if (host && !host.viewId && !host.flags.clickable && !stateControl(host) && host.role === 'node' &&
          host.bounds.join(',') === key && host.actions?.length === 1 && host.actions[0] === 'focus')
        clock.receivers.add(host.ref);
    }
    for (const n of path) {
      if (launcherWorkspace(n, app, screen)) { clock.workspaceRefs.add(n.ref); break; }
      const p = byRef.get(n.parentRef);
      const layout = n.role === 'node' && !inputNode(n) && !n.text && !n.contentDescription;
      if (layout && n.viewId === 'android:id/content' && contains(n.bounds, screen)) break;
      // The launcher pages its desktop. Its passive page is shared by
      // independent items, whereas a card inside that page is action scope.
      if (layout && n.className === 'com.android.launcher3.CellLayout' && p && launcherWorkspace(p, app, screen)) continue;
      clock.scopes.set(n.ref, n.bounds);
    }
  }
  // A class name describes the face, not what an app has bound to its card.
  // A switch or editor in that same group makes the clock proof ambiguous.
  const states = nodes.filter(stateControl).map(n => ({ bounds: n.bounds, path: ancestorRefs([n.ref], parents) }));
  return [...groups.values()].filter(clock => !states.some(n => [...clock.scopes].some(([ref, bounds]) =>
    n.path.has(ref) || intersects(n.bounds, bounds))));
}

function tilesIn(bounds, width, height, halo = 0) {
  const cols = Math.ceil(width / tile), rows = Math.ceil(height / tile);
  const result = [];
  for (let y = Math.max(0, Math.floor(bounds[1] / tile) - halo); y < Math.min(rows, Math.ceil(bounds[3] / tile) + halo); y++)
    for (let x = Math.max(0, Math.floor(bounds[0] / tile) - halo); x < Math.min(cols, Math.ceil(bounds[2] / tile) + halo); x++)
      result.push(y * cols + x);
  return result;
}

// Only the observer can learn motion. Polls and later agent calls can invalidate
// this evidence, but never change its reference frame or expand its mask.
class ObservedPixels {
  #width;
  #height;
  #signature;
  #tiles;
  #moving;
  #seeds;
  #base;
  #areas = [];
  #areaTiles = new Map();
  #regions = [];
  #parents = new Map();
  #expandedChanges = new Map();
  #targets = new Map();
  #controls = new Map();
  #unowned = new Map();
  #valid;
  #sampleSizeStable;
  #intervals;
  #sampling;
  #firstInvalidation;
  constructor(sample, intervals, valid, sampling) {
    this.#width = sample.width;
    this.#height = sample.height;
    this.#signature = sample.signature;
    this.#tiles = sample.tileSignatures();
    this.#intervals = intervals;
    this.#seeds = movingBlocks(intervals);
    this.#base = new Set(this.#seeds);
    this.#moving = new Set(this.#base);
    this.#sampleSizeStable = valid;
    this.#valid = valid && this.#moving.size < this.#tiles.length;
    this.#sampling = sampling;
    if (sampling && !this.#valid) this.#firstInvalidation = {
      check: valid ? 'sampleMotion.entireScreenMoving' : 'sampleMotion.dimensionsChanged' };
  }
  check(sample, site) {
    if (this.#valid && sample.signature !== this.#signature) {
      const current = sample.tileSignatures();
      this.#valid = this.#width === sample.width && this.#height === sample.height &&
        this.#tiles.every((hash, i) => current[i] === hash || this.#allowedChange(i, sample));
      if (this.#valid) {
        for (const region of this.#areas) {
          if (!region.changed && sample.regionSignature(region.bounds) !== region.hash) region.changed = true;
          if (region.protected && region.changed) this.#valid = false;
        }
      }
      if (this.#valid) {
        for (const { bounds, hash } of this.#controls.values())
          if (sample.regionSignature(bounds) !== hash) {
            this.#valid = false;
            if (this.#sampling) {
              const blocks = tilesIn(bounds, this.#width, this.#height).filter(i => current[i] !== this.#tiles[i]);
              this.#firstInvalidation = { check: site, reason: 'interactivePixels', bounds, timestamp: new Date().toISOString(),
                outsideChangedBlocks: blocks.map(i => this.#coordinate(i)), outsideChangedCount: blocks.length };
            }
            break;
          }
      }
      if (this.#valid && this.#regions.length) {
        const evidence = this.#sampling && { check: site, timestamp: new Date().toISOString() };
        for (const i of this.#moving)
          if (!this.#base.has(i) && current[i] !== this.#tiles[i] && !this.#expandedChanges.has(i)) this.#expandedChanges.set(i, evidence);
      }
      if (!this.#valid && this.#sampling)
        this.#firstInvalidation ??= { check: site, timestamp: new Date().toISOString(), ...this.#outsideChanges(sample, current) };
    }
    return this.#valid;
  }
  get valid() { return this.#valid; }
  #coordinate(i) {
    const columns = Math.ceil(this.#width / tile);
    return [(i % columns) * tile, Math.floor(i / columns) * tile];
  }
  #block(i) {
    const [x,y] = this.#coordinate(i);
    return [x, y, Math.min(x + tile, this.#width), Math.min(y + tile, this.#height)];
  }
  #allowedChange(i, sample) {
    const edge = this.#areaTiles.get(i);
    if (!edge) {
      if (!this.#moving.has(i)) return false;
      const seed = this.#unowned.get(i);
      return !seed || sample.staticTileSignature?.(i, seed.rows) === seed.hash;
    }
    return edge.outside.every(({ bounds, hash }) => sample.regionSignature(bounds) === hash) &&
      edge.areas.every(bar => !bar.protected || sample.regionSignature(bar.bounds) === bar.hash);
  }
  bindMotionNodes({ nodes, package: app }, systemBars, reference, settingsUptime, { clocksOnly = false } = {}) {
    if (!this.#valid) return;
    const screen = [0, 0, this.#width, this.#height];
    const windows = (systemBars ?? []).filter(a => contains(screen, a.bounds) && area(a.bounds) < area(screen));
    this.#parents = new Map(nodes.map(n => [n.ref, n.parentRef]));
    const clocks = clockAreas(nodes, app, screen, windows, this.#parents);
    if (settingsUptime && app === 'com.android.settings' && contains(screen, settingsUptime.pane) &&
        contains(settingsUptime.pane, settingsUptime.bounds) && area(settingsUptime.bounds) < area(screen) / 4 &&
        this.#movedDuringSampling(settingsUptime.bounds, true)) {
      // Only a live, independently verified passive clock can own new glyph
      // strokes. No rounding to tile edges and no credit from panel samples.
      clocks.push({ type: 'CLOCK', bounds: settingsUptime.bounds, siblingPane: settingsUptime.pane });
    }
    for (const region of [...clocksOnly ? [] : windows, ...clocks]) {
      const { bounds } = region;
      const hash = reference.regionSignature(bounds);
      if (!hash) continue;
      const exact = { ...region, hash, changed: region.type === 'CLOCK' && this.#movedDuringSampling(bounds) };
      this.#areas.push(exact);
      for (const i of tilesIn(bounds, this.#width, this.#height)) {
        if (!this.#areaTiles.has(i)) this.#areaTiles.set(i, { areas: [] });
        this.#areaTiles.get(i).areas.push(exact);
      }
    }
    for (const [i, edge] of this.#areaTiles) {
      let outside = [this.#block(i)];
      for (const region of edge.areas) outside = outside.flatMap(rect => outsideRect(rect, region.bounds));
      edge.outside = outside.map(bounds => ({ bounds, hash: reference.regionSignature(bounds) }));
    }
    if (!this.#areaTiles.size && !this.#seeds.size) return;
    const eligible = nodes.filter(n => n.bounds[0] < n.bounds[2] && n.bounds[1] < n.bounds[3] &&
      contains(screen, n.bounds) && area(n.bounds) <= area(screen) / 4).sort((a,b) => area(a.bounds) - area(b.bounds));
    const owners = new Map(), ownerOf = new Map();
    for (const i of this.#seeds) {
      if (this.#areaTiles.has(i)) continue;
      const block = this.#block(i);
      const matches = eligible.filter(n => contains(n.bounds, block));
      const owner = matches[0];
      if (!owner) continue;
      const smallest = matches.filter(n => area(n.bounds) === area(owner.bounds));
      if (smallest.some(n => !contains(n.bounds, owner.bounds))) continue;
      // An arbitrary card or image can contain a spinner and a record photo.
      // A moving pixel alone cannot vouch for that entire node's identity.
      if (!smallest.some(n => n.className === 'android.widget.ProgressBar' || /^(?:android\.widget\.ProgressBar|progress_?bar)$/i.test(n.role))) continue;
      owners.set(owner.bounds.join(','), owner.bounds);
      ownerOf.set(i, owner.bounds);
    }
    const controls = nodes.filter(inputNode), protectedHalo = new Set(), expanded = new Set();
    for (const bounds of owners.values()) {
      const neighbours = nodes.filter(n => stateControl(n) ||
        ((inputNode(n) || n.text || n.contentDescription) && !contains(n.bounds, bounds)));
      const blocks = tilesIn(bounds, this.#width, this.#height, 1).filter(i => {
        const block = this.#block(i);
        if (!neighbours.some(n => intersects(block, n.bounds))) return true;
        if (!this.#seeds.has(i)) protectedHalo.add(i);
        return false;
      });
      // A container around a separate button, editor or switch is not evidence
      // that the whole row animates. Do not climb to a larger candidate.
      if (controls.some(n => intersects(n.bounds, bounds) && (stateControl(n) || !contains(n.bounds, bounds)))) continue;
      expanded.add(bounds);
      const refs = nodes.filter(n => contains(n.bounds, bounds) && contains(bounds, n.bounds)).map(n => n.ref);
      const ancestors = ancestorRefs(refs, this.#parents);
      const rows = controls.filter(n => ancestors.has(n.ref) || contains(n.bounds, bounds));
      this.#regions.push({ guards: [bounds, ...rows.map(n => n.bounds)], guardRefs: [...refs, ...rows.map(n => n.ref)], blocks });
      for (const i of blocks) this.#moving.add(i);
    }
    for (const i of protectedHalo) {
      this.#moving.delete(i);
      this.#base.delete(i);
    }
    for (const region of this.#regions) region.blocks = region.blocks.filter(i => !protectedHalo.has(i));
    // Window and clock boundaries are exact. Learned tiles never round these edges outwards.
    for (const i of this.#areaTiles.keys()) {
      this.#base.delete(i);
      this.#moving.delete(i);
    }
    // With no independently bounded animation, even the rest of the same
    // 32x32 tile might be an adjacent item's picture or an undetected label.
    for (const i of this.#base) {
      if (expanded.has(ownerOf.get(i))) continue;
      const rows = new Uint32Array(tile);
      let exact = true;
      for (const { moving } of this.#intervals) {
        if (!moving.has(i)) continue;
        const delta = moving.get(i);
        if (!delta) { exact = false; break; }
        for (let y = 0; y < delta.length; y++) rows[y] |= delta[y];
      }
      const hash = exact && reference.staticTileSignature?.(i, rows);
      if (hash) this.#unowned.set(i, { hash, rows });
      else this.#moving.delete(i);
    }
    // The full-screen comparison already protects every wholly static control.
    // Independently guard exact control bounds wherever a bar or motion could
    // otherwise hide a change, even when an entirely different ref is used.
    for (const clock of this.#areas.filter(region => region.siblingPane)) {
      // No ref from the active window describes inputs in the other pane.
      // Independently guard its entire remainder, including any unowned
      // pixels that also happened to move during sampling.
      let parts = outsideRect(clock.siblingPane, clock.bounds);
      for (const bar of windows) parts = parts.flatMap(rect => outsideRect(rect, bar.bounds));
      for (const bounds of parts) this.#guardControl('settingsPane', bounds, screen, reference);
    }
    const systemSurface = isHome(app) || app === systemUi;
    for (const n of controls) {
      if (this.#areas.some(a => a.receivers?.has(n.ref))) continue;
      // An edge-to-edge app can draw record content underneath a transparent
      // system bar. Only a launcher or SystemUI pane can exclude the whole bar.
      let parts = [n.bounds];
      const pager = launcherWorkspace(n, app, screen);
      const systemPane = systemSurface && scrollPane(n);
      for (const a of this.#areas)
        if (a.type !== 'CLOCK' ? systemPane && contains(n.bounds, a.bounds) : pager && a.workspaceRefs.has(n.ref)) parts = parts.flatMap(rect => outsideRect(rect, a.bounds));
      for (const bounds of parts) this.#guardControl(n.ref, bounds, screen, reference);
    }
    if (this.#tiles.every((_, i) => this.#areaTiles.has(i) ? !this.#areaTiles.get(i).outside.length : this.#moving.has(i))) {
      this.#valid = false;
      if (this.#sampling) this.#firstInvalidation = { check: 'bindMotionNodes.entireScreenMoving' };
    }
  }
  #guardControl(ref, bounds, screen, reference) {
    const key = bounds.join(',');
    if (this.#controls.has(key) || bounds[0] >= bounds[2] || bounds[1] >= bounds[3] || !intersects(screen, bounds)) return;
    const sampledChange = this.#movedDuringSampling(bounds);
    if (!sampledChange && !this.overlaps(bounds) && !this.#areas.some(region => intersects(region.bounds, bounds))) return;
    const hash = reference.regionSignature(bounds);
    if (!hash || sampledChange) {
      this.#valid = false;
      if (this.#sampling) this.#firstInvalidation ??= { check: 'bindMotionNodes.interactiveMotion', ref, bounds };
    }
    this.#controls.set(key, { bounds, hash });
  }
  sameDimensions(sample) {
    return sample?.width === this.#width && sample.height === this.#height;
  }
  sampledTextMotion(bounds) {
    return this.#sampleSizeStable && this.#seeds.size < this.#tiles.length &&
      bounds[0] < bounds[2] && bounds[1] < bounds[3] && contains([0,0,this.#width,this.#height], bounds) &&
      this.#movedDuringSampling(bounds, true);
  }
  coversSampledText(node, sample) {
    if (!this.sameDimensions(sample) || !this.covers(node) || !this.sampledTextMotion(node.bounds)) return false;
    if (this.#signature === sample.signature) return true;
    const current = sample.tileSignatures();
    return tilesIn(node.bounds, this.#width, this.#height).every(i => {
      if (this.#tiles[i] === current[i]) return true;
      const seed = this.#unowned.get(i);
      return seed && sample.staticTileSignature?.(i, seed.rows) === seed.hash;
    });
  }
  #movedDuringSampling(bounds, requireExact = false) {
    for (const i of tilesIn(bounds, this.#width, this.#height)) {
      if (!this.#seeds.has(i)) continue;
      const [x,y] = this.#coordinate(i);
      const left = Math.max(0, bounds[0] - x), right = Math.min(tile, bounds[2] - x);
      const columns = (0xffffffff << left) & (0xffffffff >>> (tile - right));
      for (const { moving } of this.#intervals) {
        if (!moving.has(i)) continue;
        const rows = moving.get(i);
        if (!rows) {
          if (!requireExact) return true; // Unknown pixels can't prove an input control was still.
          continue; // Nor can they prove a passive label was moving.
        }
        for (let row = Math.max(0, bounds[1] - y); row < Math.min(rows.length, bounds[3] - y); row++)
          if (rows[row] & columns) return true;
      }
    }
    return false;
  }
  clockTextAllowed(node, current = node, faceOnly = false) {
    if (!this.#areas.some(a => !a.protected && (a.faces?.has(node.ref) ? clockLabels(current) : !faceOnly && a.captions?.has(node.ref)))) return false;
    for (const control of this.#controls.values()) if (intersects(control.bounds, node.bounds)) return false;
    return true;
  }
  restrictToAction(receivers) {
    const ancestors = ancestorRefs(receivers.map(n => n.ref), this.#parents);
    for (const region of this.#areas) {
      const inScope = region.siblingPane && (!receivers.length || receivers.some(n => intersects(n.bounds, region.siblingPane))) ||
        region.scopes && [...region.scopes].some(([ref, bounds]) =>
        ancestors.has(ref) || receivers.some(n => intersects(n.bounds, bounds)));
      if (!inScope && !receivers.some(n => intersects(n.bounds, region.bounds))) continue;
      region.protected = true;
      if (region.changed) {
        this.#valid = false;
        if (this.#sampling) this.#firstInvalidation ??= { check: region.type === 'CLOCK' ?
          'restrictToAction.clock' : 'restrictToAction.systemBar', bounds: region.bounds };
      }
    }
    // The panel doesn't know the eventual target. Replay any changes it saw
    // in the enlarged mask, even when the current pixels have since reverted.
    if (!this.#regions.length || !receivers.length) return;
    for (const region of this.#regions) {
      if (!region.guardRefs.some(ref => ancestors.has(ref)) && !region.guards.some(b => receivers.some(n => intersects(n.bounds, b)))) continue;
      for (const i of region.blocks)
        if (!this.#base.has(i)) this.#moving.delete(i);
    }
    const revoked = [...this.#expandedChanges.keys()].filter(i => !this.#moving.has(i));
    if (revoked.length) {
      this.#valid = false;
      if (this.#sampling) this.#firstInvalidation ??= { ...this.#expandedChanges.get(revoked[0]),
        excludedBy: 'restrictToAction', outsideChangedBlocks: revoked.map(i => this.#coordinate(i)), outsideChangedCount: revoked.length };
    }
  }
  #outsideChanges(sample, current) {
    const size = sample ? [sample.width, sample.height] : null;
    if (!sample || sample.width !== this.#width || sample.height !== this.#height)
      return { comparedSize: size, outsideChangedBlocks: null, outsideChangedCount: null };
    const outsideChangedBlocks = [];
    if (sample.signature !== this.#signature) {
      current ??= sample.tileSignatures();
      this.#tiles.forEach((hash, i) => {
        if (current[i] !== hash && !this.#allowedChange(i, sample)) outsideChangedBlocks.push(this.#coordinate(i));
      });
    }
    return { comparedSize: size, outsideChangedBlocks, outsideChangedCount: outsideChangedBlocks.length };
  }
  debugComparison(sample, bounds) {
    const moving = new Set([...this.#moving, ...[...this.#areaTiles].filter(([, t]) => t.areas.some(b => !b.protected)).map(([i]) => i)]);
    return { sampling: this.#sampling, blockSize: tile, observedSize: [this.#width, this.#height],
      targetBaselineAvailable: bounds ? this.#targets.has(bounds.join(',')) : null,
      movingBlocks: Array.from(moving, i => this.#coordinate(i)), movingCount: moving.size,
      clockFrames: this.#areas.filter(a => a.type === 'CLOCK' && !a.protected).map(a => a.bounds),
      systemBarFrames: this.#areas.filter(bar => bar.type !== 'CLOCK' && !bar.protected).map(bar => bar.bounds),
      ...this.#outsideChanges(sample), firstInvalidation: this.#firstInvalidation ?? null };
  }
  overlaps([x1, y1, x2, y2]) {
    if (!this.#moving.size) return false;
    const columns = Math.ceil(this.#width / tile);
    for (let y = Math.floor(Math.max(0, y1) / tile); y * tile < Math.min(this.#height, y2); y++) {
      for (let x = Math.floor(Math.max(0, x1) / tile); x * tile < Math.min(this.#width, x2); x++) {
        if (this.#moving.has(y * columns + x)) return true;
      }
    }
    return false;
  }
  covers(node) {
    const [left, top, right, bottom] = node.bounds;
    if (!this.#valid || left < 0 || top < 0 || right > this.#width || bottom > this.#height ||
        left >= right || top >= bottom) return false;
    const bounds = [left, top, right, bottom];
    const bars = this.#areas.filter(a => a.type !== 'CLOCK');
    if (bars.some(bar => intersects(bar.bounds, bounds)))
      return bars.some(bar => !bar.protected && contains(bar.bounds, bounds));
    // The verified clock surface covers all its captions. The moving hands
    // need never cross the accessibility label or every tile in its bounds.
    if (this.#areas.some(a => !a.protected && a.captions?.has(node.ref))) return true;
    const columns = Math.ceil(this.#width / tile);
    for (let y = Math.floor(top / tile); y * tile < bottom; y++)
      for (let x = Math.floor(left / tile); x * tile < right; x++)
        if (!this.#moving.has(y * columns + x) && !this.#seeds.has(y * columns + x)) return false;
    return true;
  }
  recentIntervals(now, sample) {
    const cutoff = now - cacheMs;
    const recent = this.#intervals.filter(i => i.end > cutoff);
    if (!recent.length || !this.check(sample, 'recentIntervals.firstFrame')) return [];
    if (recent.length < this.#intervals.length && this.#seeds.size) {
      // Two disjoint, quiet fractions of a second can both miss every tick.
      // Once evidence for a learned block has aged out, learn a continuous
      // window again instead of silently turning that block into static pixels.
      if (movingBlocks(recent).size !== this.#seeds.size) return [];
    }
    // Credit only time between actual agent captures. Neither a gap, a panel
    // poll nor reading the cache creates a new timestamp for any changed block.
    return recent.map(i => ({ ...i, start: Math.max(cutoff, i.start) }));
  }
  // Only an exact receiver that agreed on both sides of the observed tree
  // can later be confirmed inside the mask. Persist hashes, never the bitmap.
  bindTargets(nodes, before, after) {
    if (!this.check(after, 'bindTargets.afterTree')) return;
    for (const { bounds } of nodes) {
      const key = bounds.join(',');
      if (!this.#targets.has(key) && this.overlaps(bounds)) {
        const hash = before.regionSignature(bounds);
        if (hash && (before.signature === after.signature || hash === after.regionSignature(bounds))) this.#targets.set(key, hash);
      }
    }
  }
  matchesTarget(bounds, sample) {
    const hash = this.#targets.get(bounds.join(','));
    return hash !== undefined && hash === sample.regionSignature(bounds);
  }
}

function changedBlocks(previous, sample) {
  const moving = new Map();
  if (previous.signature === sample.signature) {
    if (previous instanceof ScreenSample && sample instanceof ScreenSample) sample.tileSignatures(previous);
    return moving;
  }
  const old = previous.tileSignatures();
  for (const [i, hash] of sample.tileSignatures(previous).entries()) {
    if (hash !== old[i]) moving.set(i, sample.changedRows?.(previous, i));
  }
  return moving;
}

// Slow screencaps may spend most of their time transferring an already
// frozen bitmap. Only the transfer overlaps; never inspect the tree
// until all three observation frames have been acquired on Android.
async function slowObservation(capture, first, firstFrozen, signal, clock, onAnchor, debug) {
  let frozenCount = 0;
  const collect = async (delay, prepareReference = false) => {
    if (delay > 0) await clock.sleep(delay, undefined, { signal });
    signal.throwIfAborted();
    let frozen;
    const mark = () => {
      if (frozen !== undefined) return;
      frozen = clock.now();
      if (++frozenCount === 2) onAnchor();
    };
    const sample = await capture(mark);
    mark(); // A capture implementation may only signal completion.
    if (prepareReference) first.tileSignatures(); // Use the remaining transfer time for the full-resolution hashes.
    return { sample, frozen };
  };
  const results = await Promise.allSettled([collect(0, true), collect(Math.max(0, Math.ceil(firstFrozen + windowMs - clock.now())))]);
  const frames = [{ sample: first, frozen: firstFrozen }, ...results.map(r => {
    if (r.status === 'rejected') throw r.reason;
    return r.value;
  })].sort((a,b) => a.frozen - b.frozen);
  signal.throwIfAborted();
  const valid = frames.every(f => f.sample.width === first.width && f.sample.height === first.height);
  const intervals = frames.slice(1).map(({ sample, frozen }, i) => ({
    start: frames[i].frozen, end: frozen, moving: valid ? changedBlocks(frames[i].sample, sample) : new Map(),
    ...(debug ? { frameTimes: [frames[i].frozen, frozen] } : {}),
  }));
  const last = frames.at(-1), spanMs = Math.round(last.frozen - firstFrozen);
  const sampling = debug ? { frameCount: 3, spanMs, reusedMs: 0, evidenceFrameCount: 3, evidenceSpanMs: spanMs, evidenceMs: spanMs } : undefined;
  const reference = first.signature === last.sample.signature ? first : last.sample;
  return { before: last.sample, pixels: new ObservedPixels(reference, intervals, valid, sampling), reused: false };
}

// A baseline from one panel refresh: only the clock areas of the tree read
// between its two captures may change. No sampled motion credit.
export function refreshPixels(before, page) {
  const pixels = new ObservedPixels(before, [], true, false);
  pixels.bindMotionNodes(page.snapshot, page.systemBars, before, page.settingsUptime);
  return pixels;
}
// The baseline a finish compares against: the exact image the assistant saw,
// where only clocks verified in its tree may change. System bars carry state
// (network, battery), so unlike the live view they are compared too.
export function completionPixels(image, page) {
  const pixels = new ObservedPixels(image, [], true, false);
  pixels.bindMotionNodes(page.snapshot, page.systemBars, image, page.settingsUptime, { clocksOnly: true });
  return pixels;
}
export async function sampleMotion(capture, signal, { first, settle = false, cached, debug, onAnchor } = {}, clock = samplingClock) {
  const requested = clock.now();
  let firstFrozen;
  let previous = first ?? await capture(() => { firstFrozen ??= clock.now(); });
  // If the source can't identify acquisition, only count time after its first
  // completed read. Time before that first frame is never motion evidence.
  const started = clock.now();
  let last = started, captured = started;
  let frameCount = 1;
  let intervals = cached?.recentIntervals(started, previous) ?? [];
  let reused = intervals.length > 0;
  if (!reused && !settle && onAnchor && firstFrozen !== undefined && started - requested >= 400)
    return slowObservation(capture, previous, firstFrozen, signal, clock, onAnchor, debug);
  // For local raw reads the header marks acquisition, not the end of the
  // transfer. Start the clock there and verify the tree during the last transfer.
  const timed = !reused && firstFrozen !== undefined;
  const coldAnchor = timed && !settle && onAnchor;
  const origin = timed ? firstFrozen : started;
  last = captured = origin;
  const credit = intervals.reduce((ms, i) => ms + (i.end - i.start), 0);
  let finish = last + Math.max(0, windowMs - credit);
  let valid = true;
  while (last < finish || settle || (!reused && frameCount < 3)) {
    const due = Math.min(last + 200, settle ? origin + 1500 : finish);
    await clock.sleep(Math.max(0, Math.ceil(due - clock.now())), undefined, { signal });
    let now = clock.now(), frozen;
    const mark = timed && (() => {
      if (frozen !== undefined) return;
      frozen = clock.now();
      if (coldAnchor && frameCount >= 2 && frozen >= finish) onAnchor();
    });
    const sample = await capture(mark || undefined);
    const ready = clock.now();
    if (mark) {
      mark();
      now = frozen;
    }
    frameCount++;
    if (reused && !cached.check(sample, 'sampleMotion.topUp')) {
      // A different static screen during a top-up invalidates all inherited
      // credit, even if it returns to its original pixels before the tree read.
      reused = false;
      intervals = [];
      previous = sample;
      last = captured = ready;
      finish = ready + windowMs;
      continue;
    }
    if (previous.width !== sample.width || previous.height !== sample.height) valid = false;
    const moving = valid ? changedBlocks(previous, sample) : new Map();
    if (settle && previous.signature === sample.signature) {
      // The first settled pair is also the start of the motion window. Never
      // mask the preceding scroll/transition just because it moved the screen.
      intervals = [];
      last = captured;
      finish = captured + windowMs;
      settle = false;
    }
    const interval = { start: last, end: now, moving };
    if (debug) interval.frameTimes = [captured, frozen ?? ready]; // Keep original capture times even when credit is clipped.
    intervals.push(interval);
    previous = sample;
    last = now;
    captured = frozen ?? ready;
    if (settle && last - origin >= 1500) {
      // Continuous animation: the same captures already cover the observation.
      intervals = intervals.filter(i => i.end > last - windowMs);
      settle = false;
    }
  }
  let sampling;
  if (debug) {
    const times = new Set(intervals.flatMap(i => i.frameTimes));
    sampling = { frameCount, spanMs: Math.round(captured - origin), reusedMs: reused ? Math.round(credit) : 0,
      evidenceFrameCount: times.size, evidenceSpanMs: Math.round(Math.max(...times) - Math.min(...times)),
      evidenceMs: Math.round(intervals.reduce((ms, i) => ms + (i.end - i.start), 0)) };
  }
  return { before: previous, pixels: new ObservedPixels(previous, intervals, valid, sampling), reused };
}
