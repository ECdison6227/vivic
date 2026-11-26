import { normalizeChatType } from 'openclaw/plugin-sdk/account-core';
import { getPluginRuntimeGatewayRequestScope } from 'openclaw/plugin-sdk/plugin-runtime';
import { isDeepStrictEqual } from 'node:util';
import { isHumanOperator } from './activation.js';

const namespace = 'tablet-chat';
// Shared by loader instances in this process. A JSON tool binding cannot supply this symbol.
const inboundTurn = Symbol.for('vivic-phone.inbound-turn');

function targetChatType(channel, to, sessionKey) {
  if (!channel || typeof to !== 'string' || !to.trim()) return 'unknown';
  if (channel === 'webchat') return to === sessionKey ? 'direct' : 'unknown';
  try {
    const registration = getPluginRuntimeGatewayRequestScope()?.pluginRegistry?.channels.find(({ plugin }) => plugin.id === channel);
    return normalizeChatType(registration?.plugin.messaging?.inferTargetChatType?.({ to })) ?? 'unknown';
  } catch { return 'unknown'; }
}

export function recordTurnChat(event, runs) {
  const msg = event.ctx;
  const source = normalizeChatType(msg.ChatType);
  const sessionKey = event.sessionKey ?? msg.SessionKey ?? null;
  const channel = event.originatingChannel ?? null, to = event.originatingTo ?? null;
  const routeType = normalizeChatType(event.originatingChatType);
  const sourceChannel = msg.Provider ?? msg.Surface ?? null;
  let chatType = source ?? 'unknown';
  if (source === 'direct' && !sourceChannel) chatType = 'unknown';
  else if (source === 'direct') {
    // chat.send stamps ChatType=direct even for an explicit external delivery.
    chatType = routeType === 'group' || routeType === 'channel' ? routeType : targetChatType(channel, to, sessionKey);
  }
  const fact = {
    chatType, sessionKey, channel, to, sourceChannel, sourceAccount: msg.AccountId ?? null,
    nativeId: msg.NativeChannelId ?? msg.ChatId ?? null,
    accountId: event.originatingAccountId ?? null,
    threadId: event.originatingThreadId ?? null,
  };
  if (event.runId) {
    const key = { runId: event.runId, namespace };
    const previous = runs.getRunContext(key);
    if (previous && !isDeepStrictEqual(previous, fact)) fact.chatType = 'unknown';
    if (runs.setRunContext({ ...key, value: fact })) return;
  }
  // Native channel dispatch can precede run-ID allocation. The host forwards
  // GatewayRunToolBindings to the factories for this input as ctx.toolBindings.
  // Keep the receipt in-process, without serializing it into queued or delegated turns.
  msg.GatewayRunToolBindings = { ...msg.GatewayRunToolBindings, [inboundTurn]: { fact, runId: event.runId } };
}

const unknownChat = Object.freeze({ chatType: 'unknown' });
const directCli = Object.freeze({ chatType: 'direct' });

export function toolChatContext(ctx, runs) {
  const binding = ctx.toolBindings?.[inboundTurn];
  const recorded = ctx.runId && runs?.getRunContext({ runId: ctx.runId, namespace });
  if (binding && recorded) return unknownChat;
  const turn = binding?.fact ?? recorded;
  if (turn) {
    if (!ctx.runId || turn.sessionKey !== ctx.sessionKey || turn.channel !== (ctx.messageChannel ?? null) ||
        turn.nativeId !== (ctx.nativeChannelId ?? null) || turn.accountId !== (ctx.agentAccountId ?? null) ||
        (ctx.deliveryContext?.channel ?? null) !== turn.channel || (ctx.deliveryContext?.to ?? null) !== turn.to ||
        (ctx.deliveryContext?.accountId ?? null) !== turn.accountId ||
        String(ctx.deliveryContext?.threadId ?? '') !== String(turn.threadId ?? '')) return unknownChat;
    if (binding) {
      if (binding.runId && binding.runId !== ctx.runId) return unknownChat;
      binding.runId = ctx.runId;
    }
    // A redirected reply can use another provider. Bind personal identities to
    // the verified source, never to the delivery address's identity namespace.
    return { chatType: turn.chatType, messageChannel: turn.sourceChannel, agentAccountId: turn.sourceAccount ?? undefined };
  }
  // A CLI with no channel binding receives the RPC result on its own connection.
  // An external route, including one inherited from the session, is not a local reply.
  const route = ctx.deliveryContext;
  if (ctx.nativeChannelId || ctx.inputProvenance || ctx.backgroundRun || ctx.messageChannel && ctx.messageChannel !== 'webchat' ||
      route && (route.channel !== 'webchat' || route.to !== ctx.sessionKey || route.accountId || route.threadId != null)) return unknownChat;
  if (ctx.oneShotCliRun === true) return directCli;
  const scope = getPluginRuntimeGatewayRequestScope();
  const client = scope?.client;
  if (ctx.senderIsOwner !== true || !isHumanOperator(client) || client.connect.client?.id !== 'cli' || client.connect.client.mode !== 'cli' ||
      !client.connect.scopes?.includes('operator.admin') || scope.hasCurrentClientAuthority?.() !== true) return unknownChat;
  // The gateway records the owning connection only in its server-side admission.
  const gateway = scope.resolveGatewayContext ? scope.resolveGatewayContext() : scope.context;
  const entry = gateway?.dedupe?.get('agent:' + ctx.runId);
  const admission = entry?.payload;
  if (entry?.ok === true && admission?.status === 'accepted' && !admission.reservationId &&
      admission.runId === ctx.runId && admission.sessionKey === ctx.sessionKey &&
      admission.ownerConnId === client.connId) return directCli;
  return unknownChat;
}
