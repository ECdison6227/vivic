import { InboxGateway } from './inbox.js';
import { remoteCommands } from './node-policy.js';
import { caller, fields, HomeError, invalid, unavailable } from './protocol.js';
import { forwardRemote, reportFocus } from './remote.js';

export class HomeGateway extends InboxGateway {
  constructor(config, store, nodes, call, questions, gatewayEvents) {
    super(config,store,nodes,call);
    this.questions = questions;
    this.gatewayEvents = gatewayEvents;
  }

  registerPush(deviceId,p,client) {
    this.phone(deviceId);
    fields(p,['platform','token']);
    if (p.platform !== 'fcm' || typeof p.token !== 'string' || !p.token.trim() || p.token.length > 4096) invalid();
    const scopes = client.connect.scopes;
    const approvals = scopes.includes('operator.approvals') || scopes.includes('operator.admin');
    this.store.registerPush(deviceId,p.token,approvals);
    this.push?.sync();
    return {ok:true};
  }

  unregisterPush(deviceId,p) {
    this.phone(deviceId);
    fields(p,[]);
    this.store.unregisterPush(deviceId);
    this.push?.sync();
    return {ok:true};
  }

  state(deviceId,p) {
    fields(p,[]);
    this.phone(deviceId);
    const {tvs} = this.config;
    if (tvs.size === 0) throw new HomeError('NO_TV','家里还没有接上电视');
    if (tvs.size > 1) invalid();
    return {tvId:tvs.values().next().value};
  }

  ask(deviceId,p) {
    fields(p,['text','askId']);
    this.tv(deviceId);
    if (typeof p.text !== 'string' || !p.text.trim() || typeof p.askId !== 'string' || !p.askId.trim()) invalid();
    return this.questions.accept(this,deviceId,p);
  }

  pair(deviceId,p,client,context) {
    fields(p,['nonce']);
    if (p.nonce !== undefined && typeof p.nonce !== 'string') invalid();
    this.phone(deviceId);
    return this.devices.create(deviceId,context,() => this.phone(caller(client)));
  }
}

export function registerMethods(api, getHome, dispatch) {
  function register(name, scope, handle) {
    api.registerGatewayMethod(name, async ({client, context, params = {}, respond}) => {
      try {
        const deviceId = caller(client);
        const home = getHome();
        if (!home) unavailable();
        respond(true, await handle(home,deviceId,params,client,context));
      } catch (err) {
        const error = err instanceof HomeError ? err : new HomeError('UNAVAILABLE','暂时无法完成收件箱操作');
        respond(false,undefined,{code:error.code,message:error.message});
      }
    }, {scope});
  }
  register('vivic.tv.focus.report','operator.read',reportFocus);
  for (const command of remoteCommands) {
    register(command,'operator.write',(home,deviceId,params,client,context) =>
      forwardRemote(home,command,deviceId,params,client,context,dispatch));
  }
  for (const [name, scope, operation] of [
    ['vivic.inbox.ingest','operator.write','ingest'], ['vivic.inbox.list','operator.read','list'],
    ['vivic.push.register','operator.write','registerPush'], ['vivic.push.unregister','operator.write','unregisterPush'],
    ['vivic.tv.ask','operator.read','ask'], ['vivic.tv.state.get','operator.read','state'],
    ['vivic.tv.pair.create','operator.write','pair'], ['vivic.tv.digest.list','operator.read','digest'],
    ['vivic.tv.confirm.request','operator.read','confirm'], ['vivic.tv.image.get','operator.read','image'],
  ]) register(name,scope,(home,deviceId,params,client,context) => {
    home.prune();
    return home[operation](deviceId,params,client,context);
  });
}
