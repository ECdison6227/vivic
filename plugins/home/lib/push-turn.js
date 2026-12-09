import { getPluginRuntimeGatewayRequestScope } from 'openclaw/plugin-sdk/plugin-runtime';
import { sanitizeAssistantVisibleText, stripInlineDirectiveTagsForDisplay } from 'openclaw/plugin-sdk/text-chunking';
import { caller } from './protocol.js';

function blockPhase(block) {
  if (typeof block.textSignature === 'string' && block.textSignature.startsWith('{')) {
    try {
      const signature = JSON.parse(block.textSignature);
      if (signature?.v === 1 && ['commentary','final_answer'].includes(signature.phase)) return signature.phase;
    } catch { /* Opaque provider signature. */ }
  }
}

function answerText(message) {
  const inline = typeof message.text === 'string' ? message.text : message.content;
  if (typeof inline === 'string') return message.phase === 'commentary' ? '' : inline;
  if (!Array.isArray(message.content)) return '';
  const parts = message.content.filter(b => ['text','input_text','output_text'].includes(b?.type) && typeof b.text === 'string')
    .map(b => ({text:b.text,phase:blockPhase(b)}));
  // An explicit final block wins even when empty. Unphased legacy messages inherit their message phase.
  const phased = parts.some(b => b.phase);
  return parts.filter(b => phased ? b.phase === 'final_answer' : message.phase !== 'commentary').map(b => b.text).join('');
}

async function hasVisibleAnswer(event) {
  if (!event.success || !Array.isArray(event.messages)) return false;
  // The hook appends nested tool observations after the transcript. Stop at the last actual message,
  // including a user/tool message if this turn produced no final answer.
  const last = event.messages.findLast(m => !(m?.role === 'custom' && m.customType === 'openclaw.nested-tool.v1'));
  if (last?.role !== 'assistant' || last.endTurn === false || last.stopReason && !['stop','length'].includes(last.stopReason)) return false;
  if (Array.isArray(last.content) && last.content.some(block => block?.type === 'toolCall')) return false;
  const rawText = stripInlineDirectiveTagsForDisplay(sanitizeAssistantVisibleText(answerText(last))).text.trim();
  if (!rawText) {
    const delivery = last.openclawDelivery;
    return Boolean(delivery?.mediaUrls?.some(url => typeof url === 'string' && url.trim()) ||
      delivery?.tts?.tagged === true && delivery.tts.text?.trim());
  }
  if (/^[*`~_]*HEARTBEAT_OK[*`~_]*$/.test(rawText)) return false;
  const { prepareAgentRunTerminalReply } = await import('openclaw/plugin-sdk/agent-harness-runtime');
  return prepareAgentRunTerminalReply({rawText}).terminalReply.disposition === 'visible';
}

function androidUser(config, sessionKey) {
  // Android's buildNodeMainSessionKey truncates the device fingerprint to 12 hex digits.
  const suffix = /^agent:[^:]+:node-([0-9a-f]{12})$/.exec(sessionKey)?.[1];
  if (!suffix) return;
  const matches = [...config.byPhone.keys()].filter(id => id.startsWith(suffix));
  if (matches.length === 1) return config.byPhone.get(matches[0]);
}

async function sessionUser(api, config, ctx) {
  const byKey = androidUser(config,ctx.sessionKey);
  if (byKey) return byKey;
  if (!ctx.sessionKey || !ctx.sessionId || !ctx.agentId) return;
  const session = api.runtime.agent.session;
  const entry = await session.getSessionEntryAsync({agentId:ctx.agentId,sessionKey:ctx.sessionKey,
    storePath:session.resolveStorePath(api.config?.session?.store,{agentId:ctx.agentId}),readConsistency:'latest'});
  if (entry?.sessionId !== ctx.sessionId) return;
  const assigned = entry.owner?.actor;
  const creator = entry.createdActor?.delegatedBy ?? entry.createdActor;
  const id = assigned?.type === 'human' ? assigned.id :
    creator?.type === 'human' && creator.source === 'profile' ? creator.id : undefined;
  return config.byUser.get(id);
}

async function cronUser(api, config, ctx, job) {
  const target = androidUser(config,ctx.sessionKey);
  if (target) return target;
  // The isolated execution transcript can have a different creator from the originating conversation.
  const source = job?.sourceConversation;
  if (source) {
    const user = await sessionUser(api,config,{...source,agentId:/^agent:([^:]+):/.exec(source.sessionKey)?.[1]});
    if (user) return user;
  }
  return androidUser(config,job?.sessionKey) ?? androidUser(config,job?.owner?.sessionKey) ??
    await sessionUser(api,config,ctx) ?? config.byUser.get(job?.ownerProfileId);
}

export function registerPushTurnHooks(api, getPush) {
  function remember(runId, sessionKey, deviceId) {
    const push = getPush();
    if (!push || !runId || !sessionKey) return;
    const origins = push.turnOrigins;
    const old = origins.get(runId);
    if (!old && !deviceId) return;
    // The host can clear api.runContext on lifecycle.end before the asynchronous agent_end hook.
    // Keep only ingress identity until completion; bound commands which never start an agent.
    if (!old && origins.size >= 4096) origins.delete(origins.keys().next().value);
    if (old && (old.sessionKey !== sessionKey || old.deviceId !== deviceId)) origins.set(runId,{ambiguous:true});
    else origins.set(runId,{sessionKey,deviceId});
  }

  // Gateway chat.send sets this field from the authenticated connection, even in shared sessions.
  api.on('reply_dispatch', event => {
    const msg = event.ctx;
    if (msg.Provider === 'webchat' && msg.Surface === 'webchat' && msg.ChatType === 'direct')
      remember(event.runId,event.sessionKey ?? msg.SessionKey,msg.ApprovalReviewerDeviceId);
  });
  // A session-level tool restriction skips reply_dispatch. The inbound hook still runs in the request scope.
  api.on('message_received', (event,ctx) => {
    if (!getPush() || event.metadata?.provider !== 'webchat' || event.metadata.surface !== 'webchat' ||
        !event.sessionKey || event.sessionKey !== ctx.sessionKey) return;
    let deviceId;
    try { deviceId = caller(getPluginRuntimeGatewayRequestScope()?.client); } catch { return; }
    remember(event.messageId,event.sessionKey,deviceId);
  });

  api.on('agent_end', async (event,ctx) => {
    const push = getPush();
    if (!push || !['cron','user'].includes(ctx.trigger)) return;
    try {
      const config = push.home.config;
      const runId = ctx.runId ?? event.runId;
      if (ctx.runId && event.runId && ctx.runId !== event.runId) return;
      const origin = ctx.trigger === 'user' && push.turnOrigins.get(runId);
      if (origin && (origin.ambiguous || origin.sessionKey !== ctx.sessionKey)) return;
      if (origin && event.success) push.turnOrigins.delete(runId);
      if (!await hasVisibleAnswer(event) || push.closed) return;
      if (ctx.trigger === 'user') {
        const user = origin ? config.byPhone.get(origin.deviceId) : await sessionUser(api,config,ctx);
        if (user?.pairedDeviceId && push.offline(user.pairedDeviceId))
          await push.notify(user.pairedDeviceId,'reply',() => push.offline(user.pairedDeviceId));
        return;
      }
      const job = ctx.jobId && push.resolveGateway?.()?.cron?.getJob(ctx.jobId);
      if (job?.delivery?.mode === 'none') return;
      const recipient = await cronUser(api,config,ctx,job);
      const id = recipient ? recipient.pairedDeviceId : push.firstOwner((await push.listPairs()).paired);
      if (id) await push.notify(id,'reminder',() => true,!recipient);
    } catch {
      if (!push.closed) api.logger.warn('无法核对回合推送的收件手机');
    }
  });
}
