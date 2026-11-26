import { normalizeChatType } from 'openclaw/plugin-sdk/account-core';
import { resolveAgentIdFromSessionKey } from 'openclaw/plugin-sdk/routing';
import { resolveStorePath } from 'openclaw/plugin-sdk/session-store-runtime';
import { getPluginRuntimeGatewayRequestScope } from 'openclaw/plugin-sdk/plugin-runtime';
import { isDeepStrictEqual } from 'node:util';
import { gatewayOwner, isGatewayClientSender, isHumanOperator } from './activation.js';

const namespace = 'tablet-chat';
// Shared by loader instances in this process. A JSON tool binding cannot supply this symbol.
const inboundTurn = Symbol.for('vivic-phone.inbound-turn');

// A web request may address any existing transcript. Check that incarnation's
// durable origin and audience independently from the current input and reply.
export function privateHistory(ctx, cfg, sessions) {
  if (!ctx?.sessionKey || !ctx.sessionId || !sessions) return false;
  try {
    const agentId = ctx.agentId ?? resolveAgentIdFromSessionKey(ctx.sessionKey);
    const entry = sessions.getSessionEntry({ agentId, sessionKey: ctx.sessionKey,
      storePath: resolveStorePath(cfg?.session?.store, { agentId }), readConsistency: 'latest' });
    if (entry?.sessionId !== ctx.sessionId || entry.groupId || entry.groupChannel || entry.space ||
        entry.spawnedBy || entry.parentSessionKey || entry.forkSource || entry.hookExternalContentSource) return false;
    const participants = entry.participants ?? [];
    if ((entry.participantCount ?? participants.length) !== participants.length) return false;
    // A solo gateway records its own CLI as an observation with id "cli".
    // These software observations neither identify another reader nor grant ownership.
    const internal = ['none', 'internal'].includes(entry.delivery?.kind);
    const people = participants.map(p => p.identity).filter(id =>
      !(id.type === 'agent' && id.id === agentId) &&
      !(internal && !cfg?.gateway?.roles && ctx.senderIsOwner === true && id.type === 'observation' &&
        id.senderKind === 'unknown' && !id.accountId && isGatewayClientSender(id.pluginId, id.id)));
    if (people.length > 1) return false;
    const person = people[0];
    if (person) {
      const profile = person.type === 'profile' && (person.id === ctx.requesterSenderId ||
        person.id === gatewayOwner && ctx.senderIsOwner === true);
      const peer = person.type === 'observation' && person.pluginId === ctx.messageChannel &&
        person.id === ctx.requesterSenderId && (person.accountId ?? null) === (ctx.agentAccountId ?? null);
      if (!profile && !peer) return false;
    }
    // On a role-managed gateway even an internal direct chat may have an
    // audience beyond its creator under the normal shared visibility policy.
    if (cfg?.gateway?.roles && entry.visibility !== 'draft' && !entry.incognito) return false;
    const delivery = entry.delivery;
    if (entry.chatType !== undefined && normalizeChatType(entry.chatType) !== 'direct') return false;
    if (delivery?.kind === 'external') {
      const targetType = delivery.route?.target?.chatType;
      return normalizeChatType(entry.chatType) === 'direct' && normalizeChatType(delivery.origin?.chatType) === 'direct' &&
        (targetType === undefined || normalizeChatType(targetType) === 'direct') &&
        !!delivery.origin.provider && delivery.origin.provider === ctx.messageChannel &&
        (delivery.origin.accountId ?? null) === (ctx.agentAccountId ?? null);
    }
    if (!internal || entry.createdVia === 'channel') return false;
    // Fresh gateway agent/CLI rows have no chatType, but have an explicit
    // local creation source and an internal/no-delivery transcript.
    return normalizeChatType(entry.chatType) === 'direct' || ['run', 'operator'].includes(entry.createdVia);
  } catch { return false; }
}

// For chat.send the host sets Provider/Surface to webchat, ChatType to direct,
// and MessageSid to the admitted clientRunId. message_received also runs with
// per-session tool overrides. Discard all message content and sender labels.
export function recordWebTurn(event, ctx, runs) {
  const meta = event.metadata;
  if (meta?.provider !== 'webchat' || meta.surface !== 'webchat' || !event.messageId ||
      !event.sessionKey || event.sessionKey !== ctx.sessionKey) return;
  recordTurnChat({ runId: event.messageId, sessionKey: event.sessionKey,
    ctx: { ChatType: 'direct', Provider: 'webchat', AccountId: ctx.accountId },
    originatingChannel: meta.originatingChannel, originatingTo: meta.originatingTo,
    originatingAccountId: ctx.accountId, originatingThreadId: event.threadId }, runs);
}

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
