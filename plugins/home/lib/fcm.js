import { createPrivateKey, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import https from 'node:https';
import { homedir } from 'node:os';
import { join } from 'node:path';

const tokenUrl = 'https://oauth2.googleapis.com/token';
const scope = 'https://www.googleapis.com/auth/firebase.messaging';
const copy = {approval:'Vivic 需要你确认一下', reminder:'Vivic 有一条提醒', reply:'Vivic 回复你了'};

function post(url, {agent, headers, body, signal}) {
  return new Promise((resolve, reject) => {
    const req = https.request(url, {method:'POST', agent, headers, signal}, async res => {
      try {
        const chunks = [];
        let size = 0;
        for await (const chunk of res) {
          size += chunk.length;
          if (size > 65536) throw Error('响应过长');
          chunks.push(chunk);
        }
        let json;
        try { json = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* A non-JSON HTTP error. */ }
        resolve({status:res.statusCode, json});
      } catch (err) { reject(err); }
    });
    req.on('error',reject);
    req.end(body);
  });
}

function invalidToken({status, json}) {
  const error = json?.error;
  const details = Array.isArray(error?.details) ? error.details : [];
  if (status === 404) return details.some(d =>
    d?.['@type'] === 'type.googleapis.com/google.firebase.fcm.v1.FcmError' && d.errorCode === 'UNREGISTERED') ||
    error?.status === 'UNREGISTERED';
  if (status !== 400 || error?.status !== 'INVALID_ARGUMENT') return false;
  return details.some(d => d?.['@type'] === 'type.googleapis.com/google.rpc.BadRequest' &&
    Array.isArray(d.fieldViolations) && d.fieldViolations.some(v => v?.field === 'message.token')) ||
    /registration token is not a valid FCM registration token/i.test(error.message ?? '');
}

export function openFcm(path, logger, request = post, now = Date.now) {
  let account, key;
  try {
    account = JSON.parse(readFileSync(path.startsWith('~/') ? join(homedir(),path.slice(2)) : path,'utf8'));
    if (!account.project_id || typeof account.project_id !== 'string' || !account.client_email ||
        typeof account.client_email !== 'string') throw Error('凭据字段缺失');
    key = createPrivateKey(account.private_key);
    if (key.asymmetricKeyType !== 'rsa') throw Error('需要 RSA 私钥');
  } catch (err) {
    if (err.code === 'ENOENT') logger.info('未配置 FCM 服务帐号，安卓系统推送已关闭');
    else logger.warn('无法读取 FCM 服务帐号，安卓系统推送已关闭');
    return;
  }

  const sendUrl = 'https://fcm.googleapis.com/v1/projects/' + encodeURIComponent(account.project_id) + '/messages:send';
  const agent = new https.Agent({keepAlive:true});
  const lifetime = new AbortController();
  let cached, refreshing;
  function sendRequest(url, headers, body) {
    const signal = AbortSignal.any([lifetime.signal,AbortSignal.timeout(10000)]);
    return request(url,{agent,headers,body,signal});
  }
  async function exchange() {
    const iat = Math.floor(now() / 1000);
    const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
    const unsigned = encode({alg:'RS256',typ:'JWT'}) + '.' +
      encode({iss:account.client_email,scope,aud:tokenUrl,iat,exp:iat+3600});
    const assertion = unsigned + '.' + sign('RSA-SHA256',Buffer.from(unsigned),key).toString('base64url');
    const body = new URLSearchParams({grant_type:'urn:ietf:params:oauth:grant-type:jwt-bearer',assertion});
    const {status,json} = await sendRequest(tokenUrl,{'content-type':'application/x-www-form-urlencoded'},body.toString());
    if (status !== 200 || typeof json?.access_token !== 'string' || !json.access_token ||
        !Number.isFinite(json.expires_in) || json.expires_in <= 0) throw Error('FCM 授权失败');
    cached = {token:json.access_token, expiresAt:(iat+json.expires_in)*1000};
    return cached.token;
  }

  return {
    close() { lifetime.abort(); agent.destroy(); },
    async send(kind, token, eligible, current, remove) {
      if (!Object.hasOwn(copy,kind)) return;
      try {
        const bearer = cached && now() < cached.expiresAt - 300000 ? cached.token :
          await (refreshing ??= exchange().finally(() => { refreshing = undefined; }));
        if (lifetime.signal.aborted || !await eligible() || lifetime.signal.aborted || !current()) return;
        const message = {token,notification:{title:'Vivic',body:copy[kind]},data:{kind},
          android:{priority:'HIGH',notification:{channel_id:'vivic_alerts',tag:kind}}};
        const result = await sendRequest(sendUrl,{'content-type':'application/json',authorization:'Bearer '+bearer},
          JSON.stringify({message}));
        if (lifetime.signal.aborted) return;
        if (invalidToken(result)) remove();
        else if (result.status !== 200) logger.warn('FCM 推送失败，HTTP ' + result.status);
      } catch {
        if (!lifetime.signal.aborted) logger.warn('FCM 授权或推送失败');
      }
    },
  };
}
