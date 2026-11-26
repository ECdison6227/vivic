import { definePluginEntry } from 'openclaw/plugin-sdk/plugin-entry';
import { buildProvider } from './lib/provider.js';
import manifest from './openclaw.plugin.json' with { type: 'json' };

export default definePluginEntry({
  id: manifest.id,
  name: manifest.name,
  description: manifest.description,
  register(api) {
    api.registerMigrationProvider(
      buildProvider(async (ctx) => {
        const { resolvePlannedMigrationTargets } = await import('openclaw/plugin-sdk/migration-runtime');
        const { resolveDefaultAgentId } = await import('openclaw/plugin-sdk/agent-runtime');
        return { ...resolvePlannedMigrationTargets(ctx), agentId: ctx.targetAgentId ?? resolveDefaultAgentId(ctx.config) };
      }, api.runtime),
    );
  },
});
