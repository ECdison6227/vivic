/**
 * Tenant administration.
 *   node src/admin.ts keys create "客户名"   -> prints a new API key once
 *   node src/admin.ts keys list
 *   node src/admin.ts keys disable <tenant_id>
 *   node src/admin.ts usage [tenant_id]
 */
import { loadConfig } from './config.ts';
import { Store } from './store.ts';

const store = new Store(loadConfig().dataDir);
const [group, cmd, arg] = process.argv.slice(2);

if (group === 'keys' && cmd === 'create' && arg) {
  const { id, key, name } = store.createKey(arg);
  console.log(`tenant ${id} (${name})\nAPI key (shown once): ${key}`);
} else if (group === 'keys' && cmd === 'list') {
  console.table(store.listKeys());
} else if (group === 'keys' && cmd === 'disable' && arg) {
  console.log(store.disableKey(arg) ? 'disabled' : 'not found');
} else if (group === 'usage') {
  console.table(store.usageSummary(cmd));
} else {
  console.log('usage: node src/admin.ts keys create <name> | keys list | keys disable <tenant_id> | usage [tenant_id]');
}
