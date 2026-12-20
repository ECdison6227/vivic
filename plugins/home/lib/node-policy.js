import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { HomeError, unavailable } from './protocol.js';

export const remoteCommands = ['vivic.tv.key', 'vivic.tv.text', 'vivic.tv.media', 'vivic.tv.wifi.list', 'vivic.tv.wifi.join'];
export const tvAgentCommands = [
  'vivic.tv.apps.list',
  'vivic.tv.app.launch',
  'vivic.tv.volume',
  'vivic.tv.sleep',
  'vivic.tv.screen.inspect',
  'vivic.tv.screen.click',
  'vivic.tv.screen.type',
  'vivic.tv.screen.select',
];
export const timerCommand = 'vivic.timer.set';
export const alarmCommand = 'vivic.alarm.set';
export const safeTvErrors = Object.freeze({
  ACCESSIBILITY_UNAVAILABLE: '电视端尚未开启 Vivic 无障碍服务，暂时无法读取或点击屏幕控件，请先在盒子的系统无障碍设置里开启 Vivic',
  MANUAL_REQUIRED: '涉及系统设置、登录密码、验证码、付款购买、授权或删除卸载等高危操作，禁止 AI 自动执行，请改用遥控器手动处理',
  APP_NOT_FOUND: '电视上未找到该应用或无法直接启动，请先查看已装应用列表核对包名',
  NODE_NOT_FOUND: '当前电视画面上未找到匹配的可操作控件或可编辑输入框，请先查看屏幕或用方向键定位',
  MEDIA_CONTROL_UNAVAILABLE: '电视端未授予媒体控制权限，暂时无法控制播放',
  NO_MEDIA_SESSION: '当前电视没有正在播放的媒体会话',
  TV_UNSUPPORTED: '当前电视端版本尚未支持此操控命令，请先更新电视端 Vivic 安装包',
});
export const safeTimerErrors = Object.freeze({
  ALARM_PERMISSION_REQUIRED: '手机未开启定时提醒权限，已在手机聊天界面弹出权限申请入口，请提醒用户在手机上点击「开启倒计时权限」后再试',
  CLOCK_APP_UNAVAILABLE: '手机上未找到可设置倒计时的系统时钟应用',
  NODE_BACKGROUND_UNAVAILABLE: '手机当前不在前台，暂时无法直接拉起系统倒计时',
  PHONE_TIMER_UNSUPPORTED: '主人手机当前版本尚未支持系统倒计时，请先更新手机端 Vivic，或改用定时任务提醒并告知用户',
});
export const safeAlarmErrors = Object.freeze({
  ALARM_PERMISSION_REQUIRED: '手机未开启闹钟与提醒权限，请提醒用户在手机系统设置里开启后再试',
  CLOCK_APP_UNAVAILABLE: '手机上未找到可设置闹钟的系统时钟应用',
  NODE_BACKGROUND_UNAVAILABLE: '手机当前不在前台，暂时无法直接拉起系统闹钟',
  PHONE_ALARM_UNSUPPORTED: '主人手机当前版本尚未支持系统闹钟，请先更新手机端 Vivic，或改用定时任务提醒并告知用户',
});

function safeErrorCatalog(command, catalog) {
  if (catalog === 'tv' || tvAgentCommands.includes(command) || command === 'vivic.tv.key' || command === 'vivic.tv.media') {
    return {
      errors: safeTvErrors,
      unsupportedCode: 'TV_UNSUPPORTED',
      offlineCode: 'TV_OFFLINE',
      offlineMessage: '电视或机顶盒当前不在线，请确认已开机并连网后再试',
    };
  }
  if (command === alarmCommand) {
    return {
      errors: safeAlarmErrors,
      unsupportedCode: 'PHONE_ALARM_UNSUPPORTED',
      offlineCode: 'PHONE_OFFLINE',
      offlineMessage: '主人手机当前不在线，如需到点发消息提醒可改用定时任务并告知用户',
    };
  }
  return {
    errors: safeTimerErrors,
    unsupportedCode: 'PHONE_TIMER_UNSUPPORTED',
    offlineCode: 'PHONE_OFFLINE',
    offlineMessage: '主人手机当前不在线，如需到点发消息提醒可改用定时任务并告知用户',
  };
}

// Each authorization covers one exact node call and the issuer's live guard.
export class HomeNodes {
  grants = new Map();

  register(api) {
    for (const command of [...remoteCommands, ...tvAgentCommands, timerCommand, alarmCommand]) api.registerNodeInvokePolicy({
      commands: [command], defaultPlatforms: ['android'],
      handle: async ctx => {
        const ticket = this.grants.get(ctx.idempotencyKey);
        if (ticket && ctx.nodeId === ticket.nodeId && ctx.command === ticket.command &&
            (!ticket.connId || ticket.connId === ctx.client?.connId) &&
            isDeepStrictEqual(ctx.params, ticket.params, true) && ticket.current()) {
          this.grants.delete(ctx.idempotencyKey);
          // A node failure may contain the typed text or Wi-Fi password.
          try {
            const dispatched = ctx.invokeNode();
            ticket.onInvoke?.();
            const result = await dispatched;
            if (result.ok) return result;
            if ((command === timerCommand || command === alarmCommand || ticket.errorCatalog === 'tv') && typeof result.code === 'string') {
              const { errors, unsupportedCode } = safeErrorCatalog(command, ticket.errorCatalog);
              const mapped = result.code === 'NODE_COMMAND_REVOKED' ? unsupportedCode : result.code;
              if (Object.hasOwn(errors, mapped)) {
                ticket.onError?.(mapped);
                return { ok: false, unavailable: true, code: mapped, message: errors[mapped] };
              }
            }
          } catch { /* Return a content-free node error below. */ }
          return { ok:false, unavailable:true, code:'UNAVAILABLE', message:'节点命令执行失败' };
        }
        return { ok: false, code: 'FORBIDDEN', message: '此节点命令需要 vivic-home 插件的一次性授权' };
      },
    });
  }

  async deliver(call, nodeId, command, params, current, {timeoutMs = 5000, connId, onInvoke, preserveSafeError = false, errorCatalog} = {}) {
    if (!current()) unavailable();
    const idempotencyKey = randomUUID();
    const { errors, unsupportedCode, offlineCode, offlineMessage } = safeErrorCatalog(command, errorCatalog);
    let capturedCode;
    this.grants.set(idempotencyKey, {
      nodeId, command, params: structuredClone(params), current, connId, onInvoke, errorCatalog,
      onError: preserveSafeError ? code => { capturedCode = code; } : undefined,
    });
    try {
      const result = await call({ nodeId, command, params, timeoutMs, idempotencyKey });
      if (result?.ok === false || this.grants.has(idempotencyKey)) {
        if (preserveSafeError) {
          if (this.grants.has(idempotencyKey)) {
            if (result?.code === 'INVALID_REQUEST') {
              throw new HomeError(unsupportedCode, errors[unsupportedCode]);
            }
            throw new HomeError(offlineCode, offlineMessage);
          }
          const code = capturedCode ?? (typeof result?.code === 'string' && Object.hasOwn(errors, result.code) ? result.code : undefined);
          if (code) throw new HomeError(code, errors[code]);
        }
        unavailable();
      }
      return result;
    } catch (err) {
      if (err instanceof HomeError) throw err;
      if (preserveSafeError) {
        if (this.grants.has(idempotencyKey)) {
          const rawCode = typeof err?.code === 'string' ? err.code : typeof err?.gatewayCode === 'string' ? err.gatewayCode : undefined;
          if (rawCode === 'INVALID_REQUEST' || /not declared|not allowed/i.test(String(err?.message ?? ''))) {
            throw new HomeError(unsupportedCode, errors[unsupportedCode]);
          }
          throw new HomeError(offlineCode, offlineMessage);
        }
        if (capturedCode && Object.hasOwn(errors, capturedCode)) {
          throw new HomeError(capturedCode, errors[capturedCode]);
        }
        const rawCode = typeof err?.code === 'string' ? err.code : typeof err?.gatewayCode === 'string' ? err.gatewayCode : undefined;
        if (rawCode && Object.hasOwn(errors, rawCode)) {
          throw new HomeError(rawCode, errors[rawCode]);
        }
      }
      unavailable();
    }
    finally { this.grants.delete(idempotencyKey); }
  }
}
