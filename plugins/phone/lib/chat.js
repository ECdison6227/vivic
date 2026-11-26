import { normalizeChatType } from 'openclaw/plugin-sdk/account-core';

const namespace = 'tablet-chat';
// Shared by loader instances in this process. A JSON tool binding cannot supply this symbol.
const inboundTurn = Symbol.for('vivic-phone.inbound-turn');

export function recordTurnChat(event, runs) {
  const msg = event.ctx;
  const source = normalizeChatType(msg.ChatType);
  const destination = normalizeChatType(event.originatingChatType);
  const publicDestination = destination === 'group' || destination === 'channel';
  const fact = {
    chatType: source === 'direct' && publicDestination ? destination : source ?? 'unknown',
    sessionKey: event.sessionKey ?? msg.SessionKey ?? null,
    channel: msg.OriginatingChannel ?? msg.Provider ?? msg.Surface ?? null,
    nativeId: msg.NativeChannelId ?? msg.ChatId ?? null,
    accountId: msg.AccountId ?? null,
    to: msg.OriginatingTo ?? msg.To ?? null,
  };
  if (event.runId) {
    const key = { runId: event.runId, namespace };
    const previous = runs.getRunContext(key);
    if (previous && previous.chatType !== fact.chatType) fact.chatType = 'unknown';
    if (runs.setRunContext({ ...key, value: fact })) return;
  }
  // Native channel dispatch can precede run-ID allocation. The host forwards
  // GatewayRunToolBindings to the factories for this input as ctx.toolBindings.
  // Keep the receipt in-process, without serializing it into queued or delegated turns.
  msg.GatewayRunToolBindings = { ...msg.GatewayRunToolBindings, [inboundTurn]: { fact, runId: event.runId } };
}

export function toolChatType(ctx, runs) {
  const binding = ctx.toolBindings?.[inboundTurn];
  const recorded = ctx.runId && runs?.getRunContext({ runId: ctx.runId, namespace });
  if (binding && recorded) return 'unknown';
  const turn = binding?.fact ?? recorded;
  if (turn) {
    if (!ctx.runId || turn.sessionKey !== ctx.sessionKey || turn.channel !== (ctx.messageChannel ?? null) ||
        turn.nativeId !== (ctx.nativeChannelId ?? null) || turn.accountId !== (ctx.agentAccountId ?? null) ||
        (ctx.deliveryContext?.channel && ctx.deliveryContext.channel !== turn.channel) ||
        (turn.to && turn.to !== ctx.deliveryContext?.to)) return 'unknown';
    if (binding) {
      if (binding.runId && binding.runId !== ctx.runId) return 'unknown';
      binding.runId = ctx.runId;
    }
    return turn.chatType;
  }
  // Explicit local CLI runs have no inbound message. Only accept a local destination.
  const route = ctx.deliveryContext;
  if (ctx.oneShotCliRun === true && !ctx.nativeChannelId && (!ctx.messageChannel || ctx.messageChannel === 'webchat') &&
      (!route || route.channel === 'webchat' && (!route.to || route.to === ctx.sessionKey))) return 'direct';
  return 'unknown';
}
