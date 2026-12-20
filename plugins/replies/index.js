import { buildJsonPluginConfigSchema, definePluginEntry } from 'openclaw/plugin-sdk/plugin-entry';
import manifest from './openclaw.plugin.json' with { type: 'json' };
import { registerReplies } from './lib/hooks.js';

export default definePluginEntry({
    id: manifest.id, name: manifest.name, description: manifest.description,
    configSchema: () => buildJsonPluginConfigSchema(manifest.configSchema, { cacheKey: manifest.id }),
    register: registerReplies,
});
