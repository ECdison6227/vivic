import { redactScreenCodes } from './screen.js';

export class PhoneError extends Error {
  constructor(message, { code, cause } = {}) {
    super(message, { cause });
    // Device and node diagnostics can override .code with an upstream value.
    // Keep the client-facing code stable across the local socket boundary.
    this.clientCode = code ?? 'INVALID_REQUEST';
    if (code) this.code = code;
  }
}
export class NodeInvokeError extends PhoneError {}

// The gateway's diagnostic is useful to both the operator and the model. Only
// copy its code and message: error details can include the original request.
export async function nodeInvokeError(request, error) {
  if (error instanceof NodeInvokeError) return error;
  const { redactSensitiveText } = await import('openclaw/plugin-sdk/logging-core');
  const code = error?.gatewayCode ?? error?.code ?? error?.kind;
  let message = typeof error?.message === 'string' ? error.message : '网关未提供错误说明';
  for (const value of [request.params?.action?.text, request.idempotencyKey]) {
    if (typeof value === 'string' && value)
      message = message.replaceAll(JSON.stringify(value).slice(1, -1), '[已隐藏]').replaceAll(value, '[已隐藏]');
  }
  message = redactSensitiveText(message, { mode: 'tools' })
    .replace(/((?:password|passcode|密码|验证码|动态码|登录码|\bOTP\b|\bPIN\b)\s*(?:[:=：为是]|\b(?:is|was)\b)\s*)(?:"[^"]*"|'[^']*'|[^\s,;，；。]+)/giu, '$1[已隐藏]')
    .replace(/((?:验证码|动态码|登录码|\bOTP\b|\bPIN\b)[^\d\r\n]{0,20})\d{4,8}(?!\d)/giu, '$1[已隐藏]')
    .replace(/(?<!\d)\d{4,8}(?!\d)(?=.{0,24}(?:验证码|动态码|\bOTP\b|\bPIN\b))/giu, '[已隐藏]')
    .replace(/[\r\n\x00-\x1f]+/gu, ' ');
  message = redactScreenCodes(message);
  const reason = new NodeInvokeError('node.invoke ' + request.command + (code == null ? '' : ' [' + code + ']') + '：' + message,
    { code: 'NODE_INVOKE_FAILED' });
  reason.code = code;
  console.warn('[vivic-phone] ' + reason.message);
  return reason;
}
