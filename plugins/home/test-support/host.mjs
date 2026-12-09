import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

// Resolve content-hashed bundles from the same installation that supplied the SDK.
const dist = new URL('../', import.meta.resolve('openclaw/plugin-sdk/plugin-entry'));
const bundles = readdirSync(dist);
export async function hostFunction(prefix, name) {
  const file = bundles.find(file => file.startsWith(prefix + '-') && file.endsWith('.mjs') &&
    readFileSync(new URL(file,dist),'utf8').includes('function ' + name + '('));
  assert.ok(file, name);
  const exports = await import(new URL(file,dist));
  const fn = Object.values(exports).find(f => f?.name === name);
  assert.equal(typeof fn, 'function', name);
  return fn;
}

export async function hostHandler(prefix, method) {
  const file = bundles.find(file => file.startsWith(prefix + '-') && file.endsWith('.mjs') &&
    readFileSync(new URL(file,dist),'utf8').includes('"' + method + '":'));
  assert.ok(file, method);
  const exports = await import(new URL(file,dist));
  const handlers = Object.values(exports).find(value => typeof value?.[method] === 'function');
  assert.ok(handlers, method);
  return handlers[method];
}
