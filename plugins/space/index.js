import { buildJsonPluginConfigSchema, definePluginEntry } from 'openclaw/plugin-sdk/plugin-entry';
import manifest from './openclaw.plugin.json' with { type: 'json' };
import { registerSpaceGateway } from './lib/gateway.js';
import { registerSpaceTools } from './lib/tools.js';

export default definePluginEntry({
    id: manifest.id, name: manifest.name, description: manifest.description,
    configSchema: () => buildJsonPluginConfigSchema(manifest.configSchema, { cacheKey: manifest.id }),
    register(api) {
        registerSpaceTools(api, registerSpaceGateway(api));
    },
});
