import { caller, fields, forbidden, HomeError, unavailable } from './protocol.js';

const keys = new Set(['up','down','left','right','select','back','home','playpause','menu','volup','voldown','mute','mic']);
const nonnegativeInteger = value => Number.isSafeInteger(value) && value >= 0;
function invalidControl() { throw new HomeError('INVALID','电视控制参数无效'); }

export function reportFocus(home, deviceId, params) {
  if (!home.config.tvs.has(deviceId)) forbidden();
  fields(params,['focusField'],invalidControl);
  const field = params.focusField;
  let focusField = null;
  if (field !== null) {
    fields(field,['fieldSeq','kind','hint'],invalidControl);
    const {fieldSeq, kind, hint} = field;
    if (!nonnegativeInteger(fieldSeq) || !['text','search','password','number'].includes(kind)) invalidControl();
    if (Object.hasOwn(field,'hint') && (typeof hint !== 'string' || hint.length > 80)) invalidControl();
    focusField = {fieldSeq, kind};
    if (hint !== undefined) focusField.hint = hint;
  }
  if (!home.gatewayEvents) unavailable();
  home.gatewayEvents.emit('focus',{tvId:deviceId,focusField},{scope:'operator.read'});
  return {ok:true};
}

function validateCommand(command, body) {
  switch (command) {
    case 'vivic.tv.key':
      fields(body,['key','action','repeat'],invalidControl);
      if (!keys.has(body.key) || !['down','up','press'].includes(body.action)) invalidControl();
      if ('repeat' in body && (!nonnegativeInteger(body.repeat) || body.repeat > 2147483647)) invalidControl();
      break;
    case 'vivic.tv.text':
      fields(body,['op','text','fieldSeq'],invalidControl);
      if (!['set','commit','delete'].includes(body.op) || typeof body.text !== 'string' ||
          !nonnegativeInteger(body.fieldSeq)) invalidControl();
      break;
    case 'vivic.tv.media':
      fields(body,['op','positionMs'],invalidControl);
      if (!['play','pause','seek'].includes(body.op)) invalidControl();
      if ((body.op === 'seek' || 'positionMs' in body) && !nonnegativeInteger(body.positionMs)) invalidControl();
      break;
    case 'vivic.tv.wifi.list':
      fields(body,[],invalidControl);
      break;
    case 'vivic.tv.wifi.join':
      fields(body,['ssid','password'],invalidControl);
      if (typeof body.ssid !== 'string' || !body.ssid || Buffer.byteLength(body.ssid) > 32 ||
          typeof body.password !== 'string') invalidControl();
      break;
    default:
      invalidControl();
  }
}

export async function forwardRemote(home, command, deviceId, params, client, context, dispatch) {
  if (!home.config.byPhone.has(deviceId)) forbidden();
  if (typeof params?.tvId !== 'string' || !params.tvId) invalidControl();
  const {tvId, ...body} = params;
  if (!home.config.tvs.has(tvId)) forbidden();
  validateCommand(command,body);
  // get() reads the live connection map. Bind the permit to this connection so
  // an in-flight key or password cannot be delivered after a reconnect.
  const registry = context.nodeRegistry;
  const connId = registry.get(tvId)?.connId;
  if (!connId) unavailable();
  const current = () => caller(client) === deviceId && registry.get(tvId)?.connId === connId;
  const invoke = async request => {
    const reply = await dispatch('node.invoke',request);
    if (!reply.ok) unavailable();
    return reply.payload;
  };
  // Android may spend 8 s scanning or 20 s verifying Wi-Fi credentials.
  const timeoutMs = command.startsWith('vivic.tv.wifi.') ? 30000 : 5000;
  const result = await home.nodes.deliver(invoke,tvId,command,body,current,{timeoutMs,connId:client.connId});
  if (result?.ok !== true) unavailable();
  return result.payload ?? (result.payloadJSON == null ? null : JSON.parse(result.payloadJSON));
}
