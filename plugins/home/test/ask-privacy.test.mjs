import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TvQuestions } from '../lib/ask.js';
import { Inbox } from '../lib/store.js';
import { hostFunction, hostHandler } from '../test-support/host.mjs';

test('真实宿主的模型输入不含主人档案和记忆；另一部手机查询列表、主会话和电视历史均看不到问答', async t => {
  const root = mkdtempSync(fileURLToPath(new URL('.privacy-',import.meta.url)));
  const cleanup = new AsyncDisposableStack();
  t.after(() => cleanup.disposeAsync());
  cleanup.defer(() => rmSync(root,{recursive:true,force:true}));
  process.env.OPENCLAW_STATE_DIR = root;
  process.env.OPENCLAW_CONFIG_PATH = join(root,'openclaw.json');
  process.env.OPENCLAW_HOME = root;
  const workspace = join(root,'workspace');
  mkdirSync(join(workspace,'memory'),{recursive:true});
  for (const file of ['USER.md','SOUL.md','MEMORY.md','memory/2026-12-09.md'])
    writeFileSync(join(workspace,file),'OWNER-PRIVATE-CANARY-'+file);
  const cfg = {agents:{defaults:{model:{primary:'openai/test'},workspace}}};
  writeFileSync(process.env.OPENCLAW_CONFIG_PATH,JSON.stringify(cfg));

  cleanup.defer(await hostFunction('logger','flushLogger'));
  const {setRuntimeConfigSnapshot} = await import('openclaw/plugin-sdk/runtime-config-snapshot');
  setRuntimeConfigSnapshot(cfg);
  // A visible ordinary session is a positive control for the same phone and store.
  const sessions = await import('openclaw/plugin-sdk/session-store-runtime');
  const transcripts = await import('openclaw/plugin-sdk/session-transcript-runtime');
  const storePath = sessions.resolveStorePath(undefined,{agentId:'main'});
  const sessionKey = 'agent:main:main', sessionId = 'b29be2b2-54cd-4416-a946-cc1a89bb78ee';
  const lock = await (await hostFunction('gateway-lock','acquireGatewayLock'))({port:18789});
  cleanup.defer(() => lock?.release());
  await sessions.upsertSessionEntry({sessionKey,agentId:'main',storePath,entry:{
    sessionId,updatedAt:Date.now(),chatType:'direct',createdVia:'operator',delivery:{kind:'internal'},
  }});
  await transcripts.appendSessionTranscriptMessageByIdentity({config:cfg,agentId:'main',storePath,sessionId,sessionKey,
    message:{role:'user',content:[{type:'text',text:'VISIBLE-ORDINARY-MESSAGE'}],timestamp:Date.now()}});

  // Supply only the provider/model transport fixture. The host builds the final
  // provider context, handles usage, and owns both history readers and stores.
  const captured = [];
  const fixture = {
    acquire() { return {selection:{provider:'openai',modelId:'test'},model:{provider:'openai',id:'test',api:'openai-completions'},
      auth:{mode:'api-key'},async [Symbol.asyncDispose]() {}}; },
    complete({context}) {
      captured.push(context);
      return {role:'assistant',content:[{type:'text',text:'PRIVATE-TV-ANSWER'}],stopReason:'stop'};
    },
  };
  globalThis.__vivicTestProvider = fixture;
  const hook = registerHooks({resolve(specifier,context,next) {
    if (context.parentURL?.includes('/runtime-llm.runtime-') && specifier.startsWith('./simple-completion-runtime-')) {
      const original = next(specifier,context).url;
      const source = 'export {resolveSimpleCompletionSelectionForAgent} from '+JSON.stringify(original)+';' +
        'export const {acquire:acquireSimpleCompletionModelForAgent,complete:completeWithPreparedSimpleCompletionModel}=globalThis.__vivicTestProvider;';
      return {shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent(source)};
    }
    return next(specifier,context);
  }});
  cleanup.defer(() => {hook.deregister(); delete globalThis.__vivicTestProvider;});
  const createLlm = await hostFunction('runtime-llm.runtime','createRuntimeLlm');
  const llm = createLlm({getConfig:()=>cfg,authority:{caller:{kind:'plugin',id:'vivic-home'}}});
  const store = new Inbox(join(root,'vivic-home'));
  cleanup.defer(() => store.close());
  const jobs = [], delivered = [];
  const questions = new TvQuestions(llm,{signal:new AbortController().signal,schedule:job=>jobs.push(job)});
  const home = {store,now:Date.now,audience:()=>true,enqueue:(_id,work)=>work(),
    nodes:{deliver:async(_call,id,cmd,params)=>delivered.push({id,cmd,params})}};
  questions.accept(home,'tv',{userId:'adult'},{askId:'q',text:'PRIVATE-TV-QUESTION'});
  await jobs[0].run();
  assert.deepEqual(delivered.map(d=>d.params),[{askId:'q',delta:'PRIVATE-TV-ANSWER'},{askId:'q',done:true}]);
  assert.equal(captured.length,1);
  assert.deepEqual(Object.keys(captured[0]).sort(),['messages','systemPrompt']);
  assert.deepEqual(captured[0].messages.map(({role,content})=>({role,content})),[{role:'user',content:'PRIVATE-TV-QUESTION'}]);
  assert.doesNotMatch(JSON.stringify(captured),/OWNER-PRIVATE-CANARY|VISIBLE-ORDINARY-MESSAGE/);

  const [createProjection, bindProjection, list, history] = await Promise.all([
    hostFunction('session-row-projection','createSessionRowProjection'),
    hostFunction('session-row-projection-access','bindSessionRowProjection'),
    hostHandler('sessions-read','sessions.list'), hostHandler('chat-history-handler','chat.history'),
  ]);
  const projection = await createProjection({cfg,modelCatalog:[]});
  cleanup.defer(() => projection.dispose());
  const context = bindProjection({getRuntimeConfig:()=>cfg,forgetConnectionAncestors(){}},()=>projection);
  const client = {connId:'other-phone-connection',connect:{device:{id:'other-paired-phone'},client:{id:'openclaw-android'},
    role:'operator',scopes:['operator.read','operator.write'],caps:[]},internal:{authenticatedOperator:true}};
  async function read(method, handler, params) {
    const reply = Promise.withResolvers();
    await handler({req:{id:'read',method},context,client,params,respond:(ok,data,error)=>ok?reply.resolve(data):reply.reject(error)});
    return reply.promise;
  }
  const listed = await read('sessions.list',list,{});
  assert.deepEqual(listed.sessions.map(row=>row.key),[sessionKey]);
  assert.doesNotMatch(JSON.stringify(listed),/vivic-tv|PRIVATE-TV/);
  const ordinary = await read('chat.history',history,{sessionKey});
  assert.match(JSON.stringify(ordinary.messages),/VISIBLE-ORDINARY-MESSAGE/);
  assert.doesNotMatch(JSON.stringify(ordinary),/PRIVATE-TV/);
  for (const sessionKey of ['agent:main:vivic-tv-adult','vivic-tv-adult']) {
    const response = await read('chat.history',history,{sessionKey});
    assert.deepEqual(response.messages,[]);
  }
});
