// 独立运行脚本时，Node 不会像插件加载器那样解析全局安装的宿主 SDK。
import { createRequire, registerHooks } from 'node:module';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const paths = [import.meta.dirname, resolve(dirname(process.execPath), '../lib'), resolve(process.env.HOME, '.vivic-lab/openclaw/lib')];
const parentURL = pathToFileURL(require.resolve('openclaw/plugin-sdk/plugin-entry', { paths })).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (!specifier.startsWith('openclaw/plugin-sdk/')) return nextResolve(specifier, context);
    return nextResolve(specifier, { ...context, parentURL });
  },
});
