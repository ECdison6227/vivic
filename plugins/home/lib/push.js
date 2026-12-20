import { createOperatorApprovalsGatewayClient } from 'openclaw/plugin-sdk/gateway-runtime';
import { getPluginRuntimeGatewayRequestScope } from 'openclaw/plugin-sdk/plugin-runtime';
import { listDevicePairing } from 'openclaw/plugin-sdk/device-bootstrap';

// The broadcast contains the request, but its payload does not establish the reviewers.
// Read the gateway's own pending record for this exact event before notifying the owner's phone.
const approvalManagers = new Map([
  ['exec.approval.requested','execApprovalManager'],
  ['plugin.approval.requested','pluginApprovalManager'],
]);

function pairedOperator(device, kind) {
  if (device?.role !== 'operator' && !device?.roles?.includes('operator')) return false;
  const token = device.tokens?.operator;
  if (!Array.isArray(token?.scopes) || token.revokedAtMs != null) return false;
  const scopes = token.scopes;
  const canRead = scopes.includes('operator.read') || scopes.includes('operator.write');
  return scopes.includes('operator.admin') || canRead && (kind !== 'approval' || scopes.includes('operator.approvals'));
}

export class PhonePush {
  seen = new WeakSet();
  turnOrigins = new Map();

  constructor(home, fcm, logger, listPairs = listDevicePairing) {
    this.home = home;
    this.fcm = fcm;
    this.listPairs = listPairs;
    this.logger = logger;
  }

  start(config, createClient = createOperatorApprovalsGatewayClient,
      resolveGateway = getPluginRuntimeGatewayRequestScope()?.resolveGatewayContext) {
    this.resolveGateway = resolveGateway;
    // The SDK attaches its process-local approval authority only to the local default URL.
    if (!resolveGateway || config.gateway?.mode === 'remote' || process.env.OPENCLAW_GATEWAY_URL?.trim()) {
      this.logger.warn('无法订阅本机网关审批事件');
      return;
    }
    this.connect = () => createClient({config,clientDisplayName:'Vivic 手机推送',
      onEvent: frame => this.approval(frame,resolveGateway),
      onConnectError: () => this.logger.warn('手机推送暂时未连上本机审批事件')});
    this.sync();
  }

  ownerCanReview() {
    const id = this.home.config.pairedDeviceId;
    return Boolean(id && this.home.store.pushToken(id,true));
  }

  sync() {
    if (this.closed || !this.connect) return;
    if (!this.ownerCanReview()) {
      this.client?.stop();
      this.client = undefined;
    } else if (!this.client && !this.connecting) {
      this.connecting = this.connect().then(client => {
        if (this.closed || !this.ownerCanReview()) { client.stop(); return; }
        this.client = client;
        client.start();
      }).catch(() => this.logger.warn('无法订阅本机网关审批事件')).finally(() => { this.connecting = undefined; });
    }
  }

  async approval({event,payload}, resolveGateway) {
    const managerName = approvalManagers.get(event);
    if (this.closed || !managerName || typeof payload?.id !== 'string') return;
    try {
      const manager = resolveGateway()?.[managerName];
      const record = manager?.getLiveSnapshot(payload.id);
      if (!record || record.createdAtMs !== payload.createdAtMs || !manager.isPendingDeliveryCurrent(record) ||
          this.seen.has(record) || record.request?.cronExecutionSource) return;
      this.seen.add(record);
      const owner = this.home.config.pairedDeviceId;
      const reviewers = record.approvalReviewerDeviceIds;
      if (!owner || !(reviewers?.length ? reviewers.includes(owner) : record.requestedByDeviceId === owner)) return;
      const current = () => resolveGateway()?.[managerName] === manager && manager.isPendingDeliveryCurrent(record);
      await this.notify('approval',current);
    } catch {
      if (!this.closed) this.logger.warn('无法核对手机审批推送');
    }
  }

  offline(deviceId) {
    const registry = this.resolveGateway?.()?.nodeRegistry;
    return Boolean(registry && !registry.get(deviceId));
  }

  async notify(kind, current) {
    if (this.closed) return;
    const {config,store} = this.home;
    const deviceId = config.pairedDeviceId;
    if (!deviceId) return;
    const approval = kind === 'approval';
    try {
      const token = store.pushToken(deviceId,approval);
      if (!token) return;
      await this.fcm.send(kind,token,async () => {
        const {paired} = await this.listPairs();
        return pairedOperator(paired.find(d => d.deviceId === deviceId),kind);
      }, () => !this.closed && store.pushToken(deviceId,approval) === token && current() &&
        store.claimPush(kind,this.home.now()), () => {
        store.clearInvalidPush(deviceId,token);
        this.sync();
      });
    } catch {
      if (!this.closed) this.logger.warn('读取手机推送登记失败');
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.turnOrigins.clear();
    this.client?.stop();
    this.fcm.close();
  }
}
