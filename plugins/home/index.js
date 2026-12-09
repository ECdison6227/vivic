import { join } from 'node:path';
import { definePluginEntry, buildJsonPluginConfigSchema } from 'openclaw/plugin-sdk/plugin-entry';
import { resolveGatewayPort } from 'openclaw/plugin-sdk/gateway-config-runtime';
import { callGatewayFromCli } from 'openclaw/plugin-sdk/gateway-runtime';
import { dispatchGatewayMethod } from 'openclaw/plugin-sdk/gateway-method-runtime';
import manifest from './openclaw.plugin.json' with { type: 'json' };
import { readConfig } from './lib/config.js';
import { TvQuestions } from './lib/ask.js';
import { FamilyDevices, lanEndpoints } from './lib/devices.js';
import { HomeGateway, registerMethods } from './lib/gateway.js';
import { HomeNodes } from './lib/node-policy.js';
import { Inbox } from './lib/store.js';

export function registerHome(api, rpc = callGatewayFromCli, endpoints = lanEndpoints, dispatch = dispatchGatewayMethod) {
  let home, timer;
  const nodes = new HomeNodes();
  nodes.register(api);
  registerMethods(api, () => home, dispatch);
  api.registerService({
    id: manifest.id, apiVersion: 2,
    start(ctx) {
      const config = ctx.config ?? api.config;
      const port = resolveGatewayPort(config);
      const url = (config.gateway?.tls?.enabled ? 'wss' : 'ws') + '://127.0.0.1:' + port;
      // A TV's read-only operator connection cannot forward node.invoke itself.
      // The service authenticates on loopback and only its one-use policy permits delivery.
      const scopes = {
        'node.invoke':['operator.write'],
        // With a device-authenticated CLI, pairing alone can only see/manage the CLI itself.
        'device.pair.list':['operator.admin','operator.pairing'],
        'device.pair.remove':['operator.admin','operator.pairing'],
        'device.pair.setupCode':['operator.admin'],
      };
      const local = (method, params) => {
        if (!Object.hasOwn(scopes,method)) throw Error('不支持的本机网关方法');
        return rpc(method, { port:String(port), expectUrl:url, json:true }, params,
          { scopes:scopes[method], sharedStateMode:'read-only', progress:false, expectFinal:false, timeoutMs:10000 });
      };
      const call = request => local('node.invoke',request);
      const questions = new TvQuestions(api.runtime.llm,ctx.scheduler);
      home = new HomeGateway(readConfig(api.pluginConfig),new Inbox(join(api.runtime.state.resolveStateDir(),manifest.id)),
        nodes,call,questions,ctx.gatewayEvents);
      home.devices = new FamilyDevices(home,local,() => endpoints(config,port));
      home.prune();
      timer = setInterval(() => {
        try { home.prune(); }
        catch { api.logger.warn('家庭消息过期清理暂时失败'); }
      }, 60000);
      timer.unref();
    },
    stop() {
      clearInterval(timer);
      home?.close();
      home = undefined;
    },
  });
}

export default definePluginEntry({
  id: manifest.id, name: manifest.name, description: manifest.description,
  configSchema: () => buildJsonPluginConfigSchema(manifest.configSchema, { cacheKey: manifest.id }),
  register: registerHome,
});
