import { InboxGateway } from './inbox.js';
import { remoteCommands } from './node-policy.js';
import { caller, fields, forbidden, HomeError, invalid, unavailable } from './protocol.js';
import { forwardRemote, reportFocus } from './remote.js';

export class HomeGateway extends InboxGateway {
  constructor(config, store, nodes, call, questions, gatewayEvents) {
    super(config,store,nodes,call);
    this.questions = questions;
    this.gatewayEvents = gatewayEvents;
    for (const {tv_id, user_id} of store.selections()) {
      if (config.tvs.has(tv_id)) this.viewers.set(tv_id, {userId:user_id,ready:true});
    }
  }

  registered(deviceId) {
    if (!this.config.byPhone.has(deviceId) && !this.config.tvs.has(deviceId)) forbidden();
  }

  registerPush(deviceId,p,client) {
    this.phone(deviceId);
    fields(p,['platform','token']);
    if (p.platform !== 'fcm' || typeof p.token !== 'string' || !p.token.trim() || p.token.length > 4096) invalid();
    const scopes = client.connect.scopes;
    const approvals = scopes.includes('operator.approvals') || scopes.includes('operator.admin');
    if (!this.store.registerPush(deviceId,p.token,approvals)) invalid();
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

  users(deviceId,p) {
    fields(p,[]);
    this.registered(deviceId);
    return {users:[...this.config.byUser.values()].map(u => ({
      id:u.id, name:u.name ?? u.id, role:u.role, avatarRef:null, pairedDeviceId:u.pairedDeviceId ?? null,
    }))};
  }

  target(deviceId, tvId) {
    this.registered(deviceId);
    const {tvs} = this.config;
    if (tvs.has(deviceId)) {
      if (tvId !== undefined && tvId !== deviceId) forbidden();
      return deviceId;
    }
    if (tvs.size === 0) throw new HomeError('NO_TV','家里还没有接上电视');
    if (tvId === undefined && tvs.size === 1) return tvs.values().next().value;
    if (tvId === undefined) invalid();
    if (!tvs.has(tvId)) forbidden();
    return tvId;
  }

  state(deviceId,p) {
    fields(p,['tvId']);
    const tvId = this.target(deviceId,p.tvId);
    const binding = this.viewers.get(tvId);
    return {tvId,userId:binding?.ready ? binding.userId : null};
  }

  async select(deviceId,p,client) {
    fields(p,['tvId','userId']);
    const tvId = this.target(deviceId,p.tvId);
    if (typeof p.userId !== 'string' || !this.config.byUser.has(p.userId)) invalid();
    if (!this.gatewayEvents) unavailable();
    const old = this.viewers.get(tvId);
    const state = {tvId,userId:p.userId};
    if (!old?.ready || old.userId !== p.userId) {
      const binding = {userId:p.userId,ready:false};
      this.viewers.set(tvId,binding);
      await this.queues.get(tvId);
      if (this.viewers.get(tvId) !== binding) unavailable();
      try {
        caller(client);
        this.store.select(tvId,p.userId);
      } catch (err) {
        const prior = this.store.selections().find(r => r.tv_id === tvId);
        if (prior) this.viewers.set(tvId,{userId:prior.user_id,ready:true});
        else this.viewers.delete(tvId);
        throw err;
      }
      binding.ready = true;
    }
    this.gatewayEvents.emit('state',state,{scope:'operator.read'});
    return state;
  }

  ask(deviceId,p) {
    fields(p,['userId','text','askId']);
    if (!this.config.tvs.has(deviceId)) forbidden();
    const binding = this.viewers.get(deviceId);
    if (!this.audience(deviceId,binding)) throw new HomeError('DISABLED','当前用户无法使用电视问答');
    if (binding.userId !== p.userId) forbidden();
    if (typeof p.text !== 'string' || !p.text.trim() || typeof p.askId !== 'string' || !p.askId.trim()) invalid();
    return this.questions.accept(this,deviceId,binding,p);
  }

  adultCheck(deviceId,client) {
    const binding = this.viewers.get(deviceId);
    const check = () => { if (caller(client) !== deviceId || !this.audience(deviceId,binding)) forbidden(); };
    check();
    return check;
  }

  devicesList(deviceId,p,client) {
    fields(p,[]);
    return this.devices.list(this.adultCheck(deviceId,client));
  }

  revoke(deviceId,p,client) {
    fields(p,['deviceId']);
    if (!this.config.byPhone.has(p.deviceId) || this.config.tvs.has(p.deviceId)) forbidden();
    const check = this.adultCheck(deviceId,client);
    return this.enqueue(deviceId, () => this.devices.revoke(p.deviceId,check));
  }

  pair(deviceId,p,client,context) {
    fields(p,['nonce']);
    if (p.nonce !== undefined && typeof p.nonce !== 'string') invalid();
    if (this.phone(deviceId).role !== 'adult') forbidden();
    return this.devices.create(deviceId,context,() => caller(client));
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
        const error = err instanceof HomeError ? err : new HomeError('UNAVAILABLE','暂时无法完成家庭消息操作');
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
    ['vivic.tv.users.list','operator.read','users'], ['vivic.tv.users.switch','operator.read','select'],
    ['vivic.tv.state.get','operator.read','state'], ['vivic.tv.ask','operator.read','ask'],
    ['vivic.tv.devices.list','operator.read','devicesList'], ['vivic.tv.devices.revoke','operator.read','revoke'],
    ['vivic.tv.pair.create','operator.write','pair'], ['vivic.tv.digest.list','operator.read','digest'],
    ['vivic.tv.confirm.request','operator.read','confirm'], ['vivic.tv.image.get','operator.read','image'],
  ]) register(name,scope,(home,deviceId,params,client,context) => {
    home.prune();
    return home[operation](deviceId,params,client,context);
  });
}
