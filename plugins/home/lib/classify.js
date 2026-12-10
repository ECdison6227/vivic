// Match on normalized copies only. No free text is interpolated into television summaries.
function normalize(value) {
  return (value ?? '').normalize('NFKC').replace(/\p{Cf}/gu, '');
}
// Issuance describes the credential independently of the shape of its value.
const zhCredential = '(?:密[码碼钥鑰]|口令|令牌|凭据|憑據)';
const enCredential = '(?:password|passcode|passphrase|pin|otp|totp|token|key|credentials?|(?:api|secret|private|access|security)[-\\s]+(?:key|token|code))';
const secretNoun = '(?:' + zhCredential + '|\\b' + enCredential + '\\b)';
const credentialMention = new RegExp(secretNoun, 'i');
const questionCue = /\?|[吗嗎呢][。.!]*$|什么|什麼|多少|能否|能不能|是不是|^(?:what|which|how|do|does|did|can|could|would|is|are|have)\b/i;
const queryWord = /(?:(?:是|为|為|有)[ \t]*)?(?:什么|什麼|多少|哪个|哪一个)(?:位|来着)?/;
const queryAction = /(?:是不是|能不能|可不可以)(?:(?:要|需要)?(?:再|重新)?(?:说|念|练)(?:一次|一遍)|告诉我)?/;
const queryPhrase = '(?:' + [queryWord.source, queryAction.source, '吗', '嗎', '呢'].join('|') + ')';
const unansweredQuestion = new RegExp(secretNoun + '[ \\t]*(?:(?:[:=][ \\t]*)?' + queryPhrase +
  '(?:呢|呀|啊)?|(?:是|为|為|is|are)?\\?+)[。.!?]*$', 'i');
const issuance = [
  new RegExp(/(?:临时|臨時|初始|默认|預設|一次性|新|重置后|更新后)(?:的)?\s*/.source + secretNoun, 'i'),
  new RegExp(/\b(?:temporary|initial|default|new|replacement|generated|one[-\s]?time|single[-\s]?use)[-\s]+/.source + secretNoun, 'i'),
  new RegExp(secretNoun + /\s*(?:[:=是為为]|(?:is|are|follows)\b|(?:has been|was)\s+(?:set|changed|updated|issued)\b|(?:已(?:被)?|现已)?(?:更新|重设|更改|设置|设定|修改)(?:为|成))/.source, 'i'),
  new RegExp(/(?:已(?:为您|为你)?(?:生成|发放|签发)|请使用以下)(?:的)?\s*/.source + secretNoun, 'i'),
  new RegExp(/\b(?:here(?:\s+(?:is|are)|['’]s)|(?:issued|generated)(?:\s+for you)?)\s+(?:your|the|an?)\s+/.source + secretNoun, 'i'),
  new RegExp(/^(?:您的|你的|your\s+)/.source + secretNoun + /[ \t]*\n\s*\S/.source, 'im'),
  /\bwi[-\s]?fi\s*(?:密[码碼]|(?:password|passphrase|key)\b)/i,
  /密[钥鑰]|金鑰|\baccess[-\s]+code\b/i,
];
const credentials = [
  /验[证證]码|驗證碼|校验码|校驗碼|确认码|(?:动态|動態|一次性|临时|臨時)(?:[码碼]|代[码碼]|密[码碼]|口令)|安全[码碼]|(?:认证|認證|授权|授權)(?:[码碼]|口令|链接|連結)/,
  /登[录陆]|登入|重置|找回密码|身份验证|双重验证|请勿(?:向(?:任何人|他人))?(?:泄露|转发|告知)|敏感通知内容已隐藏/,
  /(?<![a-z])(?:one[-\s]?time[-\s]+(?:code|passcode|password|pin|token)|log[-\s]?(?:in|on)|sign[-\s]?in|reset|magic[-\s]?link)(?![a-z])/i,
  /(?<![a-z])(?:authenticat(?:e|ion)|two[-\s]factor|verification|verify|security code|confirmation code|access code|sensitive notification content hidden)(?![a-z])/i,
  /(?:your|the)\s+code\b|\bcode\s*(?:is|[:=])|do not share|don't share/i,
];
const credentialLabel = /口令|密[码碼]|(?<![a-z])(?:otp|totp|pin|passcode|password|2fa|mfa|one[-\s]?time)(?![a-z])/gi;
const authContext = [
  /验证|驗證|认证|認證|身份(?:校验|核验)/,
  /(?:请勿|切勿|不要|勿)(?:向(?:任何人|他人)|将[^。！？\n]{1,24})?(?:告诉|告知|透露|泄露|分享|转发)/,
  /有效期(?:为|為|是)?\s*[:=]?\s*[\d一二三四五六七八九十两]{1,4}\s*分钟|[\d一二三四五六七八九十两]{1,4}\s*分钟(?:内有效|有效|后失效|后过期)/,
  /\b(?:expires? in|valid for|do not tell|don't tell|do not disclose)\b/i,
];
const authLink = /[?&#/](?:(?:access|refresh|id|reset|auth|session)[_-]?)?(?:token|code|otp|ticket|nonce|secret|signature|auth|verification|challenge|oobcode|samlresponse)=|\/(?:oauth2?|sso|auth|activate|verify|recover|reset|magic[-_]?link)(?:[/?#=]|$)/i;
const shortNumber = /(?<![\dA-Za-z])\d(?:[ \t-]?\d){3,7}(?![\dA-Za-z])/;
const mixedCode = /(?<![a-z0-9])(?=[a-z0-9]{0,7}\d)[a-z0-9]{4,8}(?![a-z0-9])/i;
const labeledLetters = /^(?:[ \t]*[:=]\s*[a-zA-Z]{4,8}|[ \t]*(?:为|是|is\b)\s*[A-Z]{4,8}|[ \t]*\n[ \t]*[A-Z]{4,8}|[ \t]+[A-Z]{4,8})(?![a-zA-Z0-9])/;
// Read through whitespace to a clause boundary. ASCII punctuation inside a
// token (4821.x, 4821!x) is part of the value. Never accept a numeric prefix.
const pickupLabel = /(?:(?:取件|取货|提货|自提|取餐)(?:码|密码)|\bpickup (?:code|password))\s*(?:(?:为|是|is\b)\s*)?(?:[:=]\s*)?/i;
const pickupField = new RegExp(pickupLabel.source + /([\s\S]*?)(?=$|[。、]|[,;.!?](?=$|\s|\p{Script=Han}|\d{1,3}分钟))/.source, 'giu');
const pickupLabelAtEnd = new RegExp(pickupLabel.source + '$', 'i');
const pickupNumber = /^(?:\d{3,8}|\d{1,4}(?:-\d{1,4}){1,2})$/;

function parsePickups(text) {
  let invalid = false;
  let firstCode;
  const rest = text.replace(pickupField, (_, rawValue) => {
    const value = rawValue.trim();
    if (pickupNumber.test(value)) firstCode ??= value;
    else invalid = true;
    return ' ';
  });
  return { rest, invalid, firstCode };
}

function messagePickups(title, body) {
  // Android may put just the label in the title and its value in the body.
  if (pickupLabelAtEnd.test(title)) return [parsePickups(title + '\n' + body)];
  return [parsePickups(title), parsePickups(body)];
}

function hasTextAfterCredentialQuestion(title, body) {
  // Android puts the ordinary or expanded body in text. Only message text can
  // answer a question. Check before removing pickup numbers or any other text.
  const message = title + '\n' + body;
  if (!credentialMention.test(message)) return false;
  const parts = message.split(/[\r\n\u2028\u2029]+|(?<=[?。!])(?=[^?。!])/u)
    .map(part => part.trim()).filter(Boolean);
  return parts.slice(0, -1).some(part => credentialMention.test(part) &&
    (unansweredQuestion.test(part) || questionCue.test(part)));
}

export function shouldMask(p) {
  if (p.masked === true) return true;
  const fields = [p.title, p.text, p.conversationTitle, p.category].map(normalize);
  if (hasTextAfterCredentialQuestion(fields[0], fields[1])) return true;
  const message = messagePickups(fields[0], fields[1]);
  const metadata = fields.slice(2).map(parsePickups);
  if ([...message, ...metadata].some(section => section.invalid)) return true;
  const sections = [message.map(section => section.rest).join('\n'), ...metadata.map(section => section.rest)];
  const content = sections.join('\n');
  const statements = sections.map(text => text.trimEnd().replace(unansweredQuestion, ' ')).join('\n');
  if (issuance.some(rule => rule.test(statements))) return true;
  // A redirect may contain an escaped query inside an already escaped parameter.
  let decoded = content;
  for (let i = 0; i < 3; i++)
    decoded = decoded.replace(/%([0-9a-f]{2})/gi, (_, n) => String.fromCharCode(parseInt(n, 16)));
  if (credentials.some(rule => rule.test(statements)) || authLink.test(decoded)) return true;
  // Splitting exposes codes attached directly to a label (OTP639281). Plain
  // English words can be letter codes only when presented as the label's value.
  const parts = content.split(credentialLabel);
  if (parts.length > 1) {
    return authContext.some(rule => rule.test(content)) || parts.some((part, index) =>
      mixedCode.test(part) || mixedCode.test(part.replace(/(?<=\d)[ \t-]+(?=\d)/g, '')) ||
      index > 0 && labeledLetters.test(part));
  }
  if (content.split('\n').some(field => /^\s*\d(?:[ \t-]?\d){3,7}\s*$/.test(field))) return true;
  // A short stand-alone number in an otherwise unlabelled title is also suspect.
  const title = message.length === 2 ? message[0].rest : parsePickups(fields[0]).rest;
  if (shortNumber.test(title) && !/订单|运单|单号|年|order|tracking/i.test(title)) return true;
  if (/^(?=[a-z0-9]{0,7}\d)[a-z0-9]{4,8}$/i.test(fields[0].trim())) return true;
  return (shortNumber.test(content) || mixedCode.test(content)) && /有效|分钟|輸入|输入|勿告知|不得透露|用于(?:验证|认证)|expires?|valid for|enter|code\b/i.test(content)
    || /(?<!\d)\d(?:[ \t]+\d){3,7}(?!\d)/.test(content);
}

const sensitive = /银行|银行卡|信用卡|金融|理财|证券|股票|基金|余额|还款|贷款|支付|付款|收款|转账|扣款|交易|工资|薪资|薪水|欠款|账单|医疗|医院|就医|病情|手术|化验|药物|血糖|血压|看病|门诊|挂号|病历|诊断|检查报告|体检|药方|处方|医保|身份[证證]|护照|社保卡|驾驶证|证件|帐号|账号|账户|安全警报|异地设备|新设备|设备授权|\b(?:bank(?:ing)?|payment|balance|credit card|transfer|medical|clinic|hospital|prescription|passport|account security|security alert)\b/i;
const marketing = /优惠券|折扣券|代金券|外卖券|运费券|红包|满减|满\s*\d+\s*元?减\s*\d+|限时秒杀|限时特卖|点击领券|立即抢购|猜你喜欢[：:]|\b(?:flash sale ends|claim your coupon|shop now and save)\b/i;
const memberOffer = /会员(?:专享|专属|福利|优惠|特权|权益|礼包|折扣|领券|价|日)|(?:开通|续费|免费体验)会员/;
const rewardOffer = /(?:福利|奖励|积分|礼金|补贴|优惠|礼包|券)(?:已?到账|待领取|可领取)|(?:领取|领走)(?:你的|您的|专属|新人)?(?:福利|奖励|积分|礼金|补贴|优惠|礼包)|(?:取消|关闭)(?:成功)?(?:之|以)?后(?:将|会)?自动退券/;
function isOffer(text) {
  return marketing.test(text) || memberOffer.test(text) || rewardOffer.test(text);
}
const question = /[?？]|(?:吗|么|呢)[呀啊吧。！!\s]*$|能否|可否|能不能|要不要|是不是|什么时候|几点|请(?:确认|回复|答复)|等你(?:回|确认)|回我一下|收到请回|\b(?:please (?:reply|confirm)|let me know|can you|could you)\b/i;
// A lifecycle event is evidence about an existing order. Credit and
// redemption of a promotional reward alone are not order transitions.
function transition(subject, action) {
  const progress = /\s*(?:[:：]\s*)?(?:(?:现已|已经|已|正在)\s*)?(?:(?:被|由)(?:商家|卖家|平台|系统)?\s*)?/;
  return new RegExp('(?:' + subject.source + ')' + progress.source + '(?:' + action.source + ')');
}
const orderChanges = [
  [/(?:商家|门店|骑手)?(?:暂时|暂|当前)?(?:无法|不能|未能|拒绝)接单/, '订单未能接单。'],
  [/(?:配送|派送|物流|运输|投递)\s*(?:出现|发生|遇到)?(?:异常|失败|延误|延迟|中断)/, '配送遇到异常，请在手机上查看。'],
  [transition(/退款(?:金额)?(?:\s*(?:[:：]\s*)?[¥￥]?\d+(?:\.\d+)?(?:\s*元)?)?/, /到账|入账|成功|完成|发起|受理|处理中/), '订单退款进度已更新。'],
  [/(?:已|正在)退款|\brefund (?:issued|processed|completed)\b/i, '订单退款进度已更新。'],
  [transition(/订单|商品/, /改价|调价|调整价格/), '订单价格已调整。'],
  [transition(/(?:订单|商品)(?:价格|金额)/, /调整|改价|调价|变更/), '订单价格已调整。'],
  [transition(/券|红包|积分/, /(?:原路)?(?:退回|退还|返还)/), '订单使用的优惠已退回。'],
  [/订单已确认/, '订单已确认。'],
];
// Cancellation is final only when the same clause asserts completion. A
// failed request, a reversal or the terms of a coupon are not completion.
const cancellationComplete = /(?:订单|訂單)\s*(?:现已|已经|已)\s*(?:(?:被|由)(?:商家|卖家|平台|系统))?(?:取消|关闭)|(?:订单|訂單)(?:已)?(?:成功(?:取消|关闭)|(?:取消|关闭)(?:成功|完成))|(?:已(?:成功)?取消|成功取消|取消了)(?:(?:此笔|该笔|您的|该|此|本)\s*)?订单|\border (?:has been |was )?cancell?ed\b/i;
const cancellationUnconfirmed = /(?:无法|不能|未能|未成功|未|撤销|撤回)(?:了)?(?:订单)?(?:关闭|取消)|(?:取消|关闭)(?:申请|请求|操作)?(?:已)?(?:失败|不成功|未成功|未完成|被拒绝|已撤销|已撤回)|(?:取消|关闭)(?:成功|完成)?(?:之|以)?(?:后|时)|(?:能否|是否|是不是)|[?？]/;
// Capture the actual delivery action. A coupon can itself be '已送达' without
// the customer's food having arrived.
function progressPattern(actions) {
  const subject = /(?:^|[\n:：]|订单|快递|快件|包裹|外卖|餐品|餐食|餐点|餐|商家|骑手|物流|order|package|parcel)\s*/;
  return new RegExp(subject.source + '(' + actions.source + ')', 'im');
}
const deliveryComplete = progressPattern(/已(?:经)?(?:为您)?(?:送达|签收|放在|放到)|送达(?:了)?(?=$|\s)|delivered\b/);
const mealPickup = /(?:^|\n|[：:])请(?:您)?(?:及时|尽快)?取餐/;
const deliveryStatus = progressPattern(/(?:正在|开始|继续)(?:为您)?(?:派送|配送|派件)|(?:派送|配送|派件)中|即将送达|预计\s*(?:今天|明天)?[\d :点时分钟内前后至-]{0,20}送达|out for delivery\b|delivery in progress\b|estimated delivery\b/);
const parcelStatus = progressPattern(/已(?:发货|揽收|签收|入柜|入库|到站)|到了|到站|已到达|已到(?=[，。！\s]|$)|待取(?:件|货)|shipped\b|ready for (?:pickup|collection)\b|arrived\b/);
const foodStatus = /已接单|已取餐|(?:正在|开始)(?:备餐|制作餐品|送餐)|(?:备餐|送餐)中|骑手(?:已(?:经)?|正在|即将)?(?:为您)?(?:接单|取餐|到店|到达|出发|赶往|送餐|在路上)|\b(?:order (?:confirmed|accepted)|preparing your order|driver is on the way)\b/i;

function orderSummaries(title, body) {
  // A reward heading supplies the subject for a bare predicate in its body.
  // A separate clause explicitly reporting an order still qualifies.
  const rewardHeading = isOffer(title);
  const notification = title + (rewardHeading ? ' ' : '\n') + body;
  const clauses = notification.match(/[^\n，,。；;！？!?]+[?？]?/g) ?? [];
  const statuses = clauses.filter(clause => !/^\s*(?:如果|假如|若(?:您|你|订单|取消|发生|出现)|如何)|(?:指南|规则|攻略|教程)\s*$|(?:后|时)(?:即可|才可|可领取)/.test(clause));
  if (statuses.some(clause => cancellationComplete.test(clause) && !cancellationUnconfirmed.test(clause)))
    return { parcel:'订单已取消。', food:'订单已取消。' };
  const text = statuses.join('\n');
  for (const [status, summary] of orderChanges) {
    if (status.test(text)) return { parcel:summary, food:summary };
  }
  const summaries = {};
  const completed = deliveryComplete.exec(text)?.[1];
  if (completed) {
    summaries.food = '外卖已送达。';
    summaries.parcel = completed.includes('签收') ? '包裹已签收。' : '有一条包裹进度提醒。';
  }
  if (mealPickup.test(text)) summaries.food = '外卖已送达。';
  const action = deliveryStatus.exec(text)?.[1];
  if (action) {
    summaries.parcel ??= /派送中|正在派送/.test(action) ? '快递正在派送。' : '有一条包裹进度提醒。';
    summaries.food ??= '有一条送餐进度提醒。';
  }
  const parcel = parcelStatus.exec(text)?.[1];
  if (parcel || /(?:包裹|快件|快递)待(?:领取|取)/.test(text))
    summaries.parcel ??= parcel === '已签收' ? '包裹已签收。' : '有一条包裹进度提醒。';
  const code = messagePickups(title, body).find(section => section.firstCode)?.firstCode;
  if (code) summaries.parcel = '包裹待取，取件码 ' + code + '。';
  if (foodStatus.test(text)) summaries.food ??= '有一条送餐进度提醒。';
  return summaries;
}

const daily = [
  ['travel', /行程|列车|车次|航班|登机|司机|车辆已到|用车|出发|出行|flight|train|trip/i, '出行提醒', '有一条出行安排提醒。'],
  ['calendar', /日历|日程|会议|行程提醒|待办|calendar|meeting|event/i, '日程提醒', '有一条日程提醒。'],
  ['weather', /天气|气温|降雨|暴雨|预警|高温|降温|weather|forecast/i, '天气提醒', '有一条天气变化提醒。'],
  ['appliance', /洗衣|烘干|空调|扫地|净化器|冰箱|家电|设备|门锁|门铃|滤芯|清扫|洗碗/i, '家电提醒', '有一条家庭设备状态提醒。'],
];

export function classify(p, config) {
  const { packages } = config;
  if (shouldMask(p)) return { kind: 'private', masked: true };
  const content = [p.title, p.text, p.conversationTitle, p.category].map(normalize).join('\n');
  const personal = () => ({ kind: 'private', title: p.title, body: p.text });
  if (packages.private.has(p.packageName) || sensitive.test(content) || sensitive.test(p.appName)) return personal();
  if (packages.chat.has(p.packageName)) {
    // Missing or ambiguous Android group metadata is a private conversation.
    if (p.isGroup !== true || !question.test(normalize(p.text))) return personal();
    const group = p.conversationTitle ?? p.title;
    if (group && config.notificationGroups?.includes(group))
      return { kind: 'needsConfirm', rule: 'notificationGroups', match: group, title: '待回复消息', body: '有群聊消息等你回复，请在手机上查看。' };
    if (p.conversationTitle && p.title !== p.conversationTitle && config.notificationContacts?.includes(p.title))
      return { kind: 'needsConfirm', rule: 'notificationContacts', match: p.title, title: '待回复消息', body: '有群聊消息等你回复，请在手机上查看。' };
    return personal();
  }
  if (p.isGroup !== undefined || p.conversationTitle || p.isMessagingStyle || /^(?:msg|message|email|call|social)$/i.test(p.category ?? '')) return personal();
  const order = orderSummaries(normalize(p.title), normalize(p.text));
  if (order.parcel || order.food) {
    for (const rule of ['parcel','food']) {
      if (order[rule] && packages[rule].has(p.packageName))
        return { kind:'household', rule, title:rule === 'parcel' ? '快递提醒' : '外卖提醒', body:order[rule] };
    }
  } else if (p.category === 'promo' || normalize(p.title).trim() === '促销推荐' || isOffer(content)) {
    return { kind:'ignore' };
  }
  for (const [rule, template, title, summary] of daily) {
    if (!packages[rule].has(p.packageName) || !template.test(content)) continue;
    let body = summary;
    if (rule === 'travel' && /开始登机/.test(content)) body = '航班已开始登机。';
    else if (rule === 'weather' && /暴雨预警/.test(content)) body = '收到暴雨预警。';
    else if (rule === 'appliance' && /洗衣(?:已)?(?:完成|结束)/.test(content)) body = '洗衣已完成。';
    return { kind: 'household', title, body, rule };
  }
  return personal();
}
