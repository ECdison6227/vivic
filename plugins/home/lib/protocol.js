export class HomeError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
export function invalid() { throw new HomeError('INVALID_REQUEST', '家庭设备参数无效'); }
export function forbidden() { throw new HomeError('FORBIDDEN', '当前设备无权执行此操作'); }
export function unavailable() { throw new HomeError('UNAVAILABLE', '暂时无法完成家庭设备操作'); }

export function fields(p, allowed, reject = invalid) {
  if (!p || typeof p !== 'object' || Array.isArray(p) || Object.keys(p).some(k => !allowed.includes(k))) reject();
}
export function caller(client) {
  const internal = client?.internal;
  if (!client?.connId || client.connect?.role !== 'operator' || !internal?.authenticatedOperator ||
      internal.syntheticClient || internal.agentToolCaller || internal.agentRuntimeIdentity || internal.operatorRunAuthority ||
      client.invalidated || client.connectionSignal?.aborted || !client.connect.device?.id) forbidden();
  return client.connect.device.id;
}
