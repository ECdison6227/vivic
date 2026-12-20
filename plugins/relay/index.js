import { definePluginEntry, buildJsonPluginConfigSchema } from 'openclaw/plugin-sdk/plugin-entry';
import { resolveGatewayPort } from 'openclaw/plugin-sdk/gateway-config-runtime';
import { WebSocket } from 'openclaw/plugin-sdk/websocket-runtime';
import manifest from './openclaw.plugin.json' with { type: 'json' };
import {
  DEFAULT_PUBLIC_BASE_URL,
  DEFAULT_RELAY_URL,
  checkRelayGatewayCompatibility,
  loadOrCreateIdentity,
  validateRelayUrl,
  writeRelayStatus,
} from './lib/identity.js';
import { RelayClient } from './lib/client.js';

export { checkRelayGatewayCompatibility };

export default definePluginEntry({
  id: manifest.id,
  name: manifest.name,
  description: manifest.description,
  configSchema: () => buildJsonPluginConfigSchema(manifest.configSchema, { cacheKey: manifest.id }),
  register(api) {
    let client;

    api.registerService({
      id: manifest.id,
      apiVersion: 2,
      async start(ctx) {
        const pluginCfg = api.pluginConfig ?? {};
        const stateDir = api.runtime.state.resolveStateDir();
        if (pluginCfg.enabled === false) {
          api.logger.info('[vivic-relay] 公网远程中继已禁用（enabled=false）');
          try {
            writeRelayStatus(stateDir, {
              connected: false,
              tunnelId: '',
              publicUrl: '',
              relayEndpoint: '',
              lastErrorCode: 'disabled',
            });
          } catch {
            // non-fatal
          }
          return;
        }
        const config = ctx.config ?? api.config;
        const compat = checkRelayGatewayCompatibility(config);
        if (!compat.ok) {
          api.logger.warn(`[vivic-relay] ${compat.message}`);
          try {
            writeRelayStatus(stateDir, {
              connected: false,
              tunnelId: '',
              publicUrl: '',
              relayEndpoint: '',
              lastErrorCode: compat.reason,
            });
          } catch {
            // non-fatal
          }
          return;
        }

        const relayUrl = pluginCfg.relayUrl?.trim() || DEFAULT_RELAY_URL;
        const validated = validateRelayUrl(relayUrl);
        if (!validated.ok) {
          api.logger.error(`[vivic-relay] 拒绝启动：中继地址无效或未使用 wss:// 加密（${validated.reason}）`);
          try {
            writeRelayStatus(stateDir, {
              connected: false, tunnelId: '', publicUrl: '', relayEndpoint: '', lastErrorCode: validated.reason,
            });
          } catch { /* non-fatal */ }
          return;
        }

        const identity = loadOrCreateIdentity(stateDir, {
          preferredTunnelId: pluginCfg.tunnelId,
        });
        const publicBaseUrl = pluginCfg.publicBaseUrl?.trim() || DEFAULT_PUBLIC_BASE_URL;
        try {
          writeRelayStatus(stateDir, {
            connected: false, tunnelId: identity.tunnelId, publicUrl: '', relayEndpoint: validated.url, lastErrorCode: 'starting',
          });
        } catch { /* non-fatal */ }
        const localPort = resolveGatewayPort(config);
        const localTls = config.gateway?.tls?.enabled === true;

        client = new RelayClient({
          WebSocketImpl: WebSocket,
          relayUrl: validated.url,
          publicBaseUrl,
          tunnelId: identity.tunnelId,
          secret: identity.secret,
          token: pluginCfg.token?.trim() || '',
          localPort,
          localTls,
          logger: api.logger,
          onStatusChange: (status) => {
            try {
              writeRelayStatus(stateDir, status);
            } catch (err) {
              api.logger.warn(`[vivic-relay] 写入状态文件失败：${err?.message || err}`);
            }
          },
        });
        client.start();
      },
      async stop() {
        const current = client;
        client = undefined;
        await current?.stop();
      },
    });
  },
});
