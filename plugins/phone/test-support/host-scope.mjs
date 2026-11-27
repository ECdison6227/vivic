// The published SDK exposes read access to the current request scope. Integration
// tests also need the host side that admits requests. Locate it in the installed
// distribution without pinning build hashes or depending on an OpenClaw checkout.
import { readdir } from 'node:fs/promises';

export const dist = new URL('../', import.meta.resolve('openclaw/plugin-sdk/plugin-runtime'));
export async function hostExport(chunk, name) {
  const pattern = new RegExp('^' + chunk + '-[\\w-]{8}\\.mjs$');
  for (const file of (await readdir(dist)).filter(file => pattern.test(file))) {
    const exports = await import(new URL(file, dist));
    const value = exports[name] ?? Object.values(exports).find(value => typeof value === 'function' && value.name === name);
    if (value) return value;
  }
  throw Error('已安装的 OpenClaw 缺少测试入口 ' + name);
}

export const withGatewayScope = await hostExport('gateway-request-scope', 'withPluginRuntimeGatewayRequestScope');
