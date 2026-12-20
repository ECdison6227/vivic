import { buildJsonPluginConfigSchema, definePluginEntry } from 'openclaw/plugin-sdk/plugin-entry';
import manifest from './openclaw.plugin.json' with { type: 'json' };
import { vivicProvider } from './src/provider.js';

export default definePluginEntry({
  id: manifest.id,
  name: manifest.name,
  description: manifest.description,
  configSchema: buildJsonPluginConfigSchema(manifest.configSchema, { uiHints: manifest.uiHints, cacheKey: manifest.id }),
  register(api) {
    api.registerRealtimeVoiceProvider(vivicProvider);
  },
});
