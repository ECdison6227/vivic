import { createRelayServer } from './relay.ts';

const host = process.env.RELAY_HOST?.trim() || '127.0.0.1';
const port = Number.parseInt(process.env.RELAY_PORT ?? '18798', 10);
const publicOrigin = process.env.RELAY_PUBLIC_ORIGIN?.trim() || 'wss://vivic.edsionc.top';
const publicPrefix = process.env.RELAY_PUBLIC_PREFIX?.trim() || '/r';
const dataDir = process.env.RELAY_DATA_DIR?.trim() || './data';
const registerToken = process.env.RELAY_REGISTER_TOKEN?.trim() || '';
const trustProxy = process.env.RELAY_TRUST_PROXY !== 'false';

if (!Number.isInteger(port) || port <= 0 || port > 65535) {
  console.error(`[vivic-relay] 无效端口 RELAY_PORT=${process.env.RELAY_PORT}`);
  process.exit(1);
}

const running = await createRelayServer({
  host,
  port,
  publicOrigin,
  publicPrefix,
  dataDir,
  registerToken,
  trustProxy,
});

console.info(
  `[vivic-relay] listening on http://${host}:${running.port} public=${publicOrigin}${publicPrefix} dataDir=${dataDir}`,
);

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.info(`[vivic-relay] received ${signal}, shutting down...`);
  await running.close();
  process.exit(0);
}

process.on('SIGINT', () => {
  void shutdown('SIGINT');
});
process.on('SIGTERM', () => {
  void shutdown('SIGTERM');
});
