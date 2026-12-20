import '../../../test/fixtures/local-http.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocketServer } from 'openclaw/plugin-sdk/websocket-runtime';
import { BrowserVisionGuide, createOpenAiVisionProvider, resolveVisionLlmConfig } from '../lib/browser-vision-guide.js';
import { readConfig } from '../lib/config.js';
import { HomeGateway, registerMethods } from '../lib/gateway.js';

const targetId = 'simPage1';
const phone = 'a'.repeat(64);
const jpeg = Buffer.from('ffd8ffc0000b080190028001011100ffd9', 'hex').toString('base64');
const base64 = s => Buffer.from(s).toString('base64');
const baseMeta = { deviceWidth: 1280, deviceHeight: 720, pageScaleFactor: 1, scrollOffsetX: 0, scrollOffsetY: 0 };

const simElements = [
  { id: '#hero-card', label: '《深海微光》4K 官方预告片', role: 'link', x: 0.05, y: 0.19, w: 0.9, h: 0.39, risk: 'read' },
  { id: '#hero-play', label: '播放预告', role: 'button', x: 0.43, y: 0.45, w: 0.12, h: 0.07, risk: 'read' },
  { id: '#hero-share', label: '分享给群', role: 'button', x: 0.67, y: 0.45, w: 0.11, h: 0.07, risk: 'confirm' },
];

async function until(cond) {
  const end = Date.now() + 1500;
  while (!cond()) {
    if (Date.now() > end) assert.fail('未在预期时间内收到浏览器事件');
    await delay(5);
  }
}

async function setupIsolatedSimPage(t, initialUrl = 'https://wildframe.tv/search?q=natural', options = {}) {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  const page = {
    id: targetId,
    title: 'WildFrame 自然纪录片搜索（隔离模拟页）',
    type: 'page',
    url: initialUrl,
    webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/${targetId}`,
  };
  const commands = [];
  const clients = new Map();
  server.on('request', (_req, res) => {
    res.setHeader('Connection', 'close');
    res.end(JSON.stringify([page]));
  });
  const wss = new WebSocketServer({ server });
  const event = (method, params) => clients.get(targetId).send(JSON.stringify({ method, params }));
  const push = (data, meta = baseMeta, sid = 10) => event('Page.screencastFrame', { data, metadata: meta, sessionId: sid });
  const received = method => commands.filter(c => c.method === method).map(c => c.params);

  wss.on('connection', ws => {
    clients.set(targetId, ws);
    ws.on('message', raw => {
      const { id, method, params } = JSON.parse(raw);
      commands.push({ method, params });
      const reply = result => ws.send(JSON.stringify({ id, result }));
      if (method === 'Page.startScreencast') {
        reply({});
        push(jpeg, baseMeta, 1);
      } else if (method === 'Runtime.evaluate') {
        if (String(params?.expression ?? '').includes('__vivicSensitiveScan')) {
          const out = typeof options.sensitiveScan === 'function' ? options.sensitiveScan() : { sensitive: false, reason: '' };
          if (out === 'error') ws.send(JSON.stringify({ id, error: { message: 'eval failed' } }));
          else if (out === 'malformed') reply({ result: { value: 'oops' } });
          else reply({ result: { value: out } });
        } else {
          reply({ result: { value: simElements } });
        }
      } else {
        reply({});
      }
    });
  });

  const controller = new AbortController();
  const home = new HomeGateway(
    readConfig({ pairedDeviceId: phone, browserCdpPort: port }),
    { registeredTvs: () => [], close() {} },
  );
  const methods = new Map();
  registerMethods({ registerGatewayMethod(name, handler) { methods.set(name, handler); } }, () => home);
  async function request(op, params, extra = {}) {
    let result;
    const client = {
      connId: 'phone',
      connectionSignal: controller.signal,
      connect: { role: 'operator', device: { id: phone } },
      internal: { authenticatedOperator: true },
      ...extra,
    };
    await methods.get('vivic.browser.handoff.' + op)({
      client,
      params,
      respond(success, body, error) { result = success ? body : { error }; },
    });
    return result;
  }

  t.after(async () => {
    await home.close();
    for (const ws of wss.clients) ws.terminate();
    wss.close();
    server.close();
  });

  const first = await request('frame', { targetId, includeOverlay: true, includeElements: true });
  return { home, request, event, push, received, first };
}

function assertZeroPageActions(f) {
  assert.equal(f.received('Input.dispatchMouseEvent').length, 0, '视觉引导绝不能派发鼠标点击/拖拽');
  assert.equal(f.received('Input.dispatchKeyEvent').length, 0, '视觉引导绝不能派发键盘按键');
  assert.equal(f.received('Input.insertText').length, 0, '视觉引导绝不能注入文本');
  assert.equal(f.received('Page.reload').length, 0, '视觉引导绝不能重载页面');
}

test('隔离模拟页闭环：提问 -> 假视觉画圈与短文字解释 -> 绝不激活控件 -> 打断瞬间清圈', async t => {
  const f = await setupIsolatedSimPage(t);
  let capturedInput = null;
  const guide = new BrowserVisionGuide({
    handoff: f.home.browser,
    visionProvider: async input => {
      capturedInput = input;
      return {
        frameSeq: input.frameSeq,
        spokenSummary: '左边这张是《深海微光》4K 官方预告，可以直接按方向键接管播放',
        annotations: [
          { id: 'c-ocean', kind: 'circle', x: 0.055, y: 0.21, w: 0.34, h: 0.34, label: '4K 官方预告 · 2:18', ttlMs: 5000 },
        ],
      };
    },
  });
  t.after(() => guide.close());

  const res = await guide.ask(targetId, '哪部是 4K 官方预告？');
  assert.equal(res.ok, true);
  assert.equal(res.visualOnly, true);
  assert.equal(res.annotations.length, 1);
  assert.equal(res.annotations[0].label, '4K 官方预告 · 2:18');
  assert.equal(capturedInput.elements.length, 3);
  assertZeroPageActions(f);

  const frameWithCircle = await f.request('frame', { targetId, waitMs: 0, includeOverlay: true });
  assert.equal(frameWithCircle.annotations.length, 1);
  assert.equal(frameWithCircle.controlState.mode, 'ai');

  // 用户手动接管硬抢占：旧圈立刻清空，且不会激活任何控件
  const grant = await f.request('takeover', { targetId, active: true });
  assert.equal(grant.ok, true);
  const afterTakeover = await f.request('frame', { targetId, waitMs: 0, includeOverlay: true });
  assert.deepEqual(afterTakeover.annotations, []);
  assert.equal(afterTakeover.controlState.mode, 'user');
  assertZeroPageActions(f);

  // 验证真实网关主手机安全边界原封不动：电视设备仍返回 FORBIDDEN
  const tvBlocked = await f.request('frame', { targetId, includeOverlay: true }, {
    connect: { role: 'operator', device: { id: '9'.repeat(64) } },
  });
  assert.equal(tvBlocked.error.code, 'FORBIDDEN');
});

test('旧帧与画面变化保护：返回旧 frameSeq、分析中途来新帧、滚动或切页均丢弃标注且不误操作', async t => {
  const f = await setupIsolatedSimPage(t);

  // 1) 假视觉明确返回过期的旧 frameSeq -> 丢弃
  const staleSeqGuide = new BrowserVisionGuide({
    handoff: f.home.browser,
    visionProvider: async input => ({
      frameSeq: input.frameSeq - 1,
      spokenSummary: '旧帧结果',
      annotations: [{ id: 'old', kind: 'circle', x: 0.1, y: 0.2, w: 0.2, h: 0.2, label: '旧帧' }],
    }),
  });
  t.after(() => staleSeqGuide.close());
  const rStale = await staleSeqGuide.ask(targetId, '帮我圈一下');
  assert.equal(rStale.ok, false);
  assert.equal(rStale.discarded, 'stale_frame');
  assert.deepEqual((await f.request('frame', { targetId, waitMs: 0, includeOverlay: true })).annotations, []);

  // 2) 分析中途浏览器推来新帧 -> 丢弃（防止把旧画面坐标画到新画面）
  const enteredFrame = Promise.withResolvers();
  const gateFrame = Promise.withResolvers();
  const midFrameGuide = new BrowserVisionGuide({
    handoff: f.home.browser,
    visionProvider: async input => {
      enteredFrame.resolve();
      await gateFrame.promise;
      return {
        frameSeq: input.frameSeq,
        spokenSummary: '分析完但画面已变',
        annotations: [{ id: 'mid', kind: 'circle', x: 0.1, y: 0.2, w: 0.2, h: 0.2, label: '过时' }],
      };
    },
  });
  t.after(() => midFrameGuide.close());
  const pMid = midFrameGuide.ask(targetId, '看看第一张');
  await enteredFrame.promise;
  const prevSeq = (await f.request('frame', { targetId, waitMs: 0 })).seq;
  f.push(base64('newer-frame'), baseMeta, 21);
  await f.request('frame', { targetId, afterSeq: prevSeq, waitMs: 500 });
  gateFrame.resolve();
  const rMid = await pMid;
  assert.equal(rMid.ok, false);
  assert.equal(rMid.discarded, 'stale_frame');
  assert.deepEqual((await f.request('frame', { targetId, waitMs: 0, includeOverlay: true })).annotations, []);

  // 3) 分析中途页面滚动 -> 丢弃
  const enteredScroll = Promise.withResolvers();
  const gateScroll = Promise.withResolvers();
  const scrollGuide = new BrowserVisionGuide({
    handoff: f.home.browser,
    visionProvider: async () => {
      enteredScroll.resolve();
      await gateScroll.promise;
      return {
        spokenSummary: '滚动前结果',
        annotations: [{ id: 'sc', kind: 'circle', x: 0.1, y: 0.2, w: 0.2, h: 0.2, label: '滚前' }],
      };
    },
  });
  t.after(() => scrollGuide.close());
  const pScroll = scrollGuide.ask(targetId, '哪一个是播放');
  await enteredScroll.promise;
  const seqBeforeScroll = (await f.request('frame', { targetId, waitMs: 0 })).seq;
  f.push(base64('scrolled-frame'), { ...baseMeta, scrollOffsetY: 220 }, 22);
  await f.request('frame', { targetId, afterSeq: seqBeforeScroll, waitMs: 500 });
  gateScroll.resolve();
  const rScroll = await pScroll;
  assert.equal(rScroll.ok, false);
  assert.equal(rScroll.discarded, 'scrolled');

  // 4) 分析中途页面跳转导航 -> 丢弃
  const enteredNav = Promise.withResolvers();
  const gateNav = Promise.withResolvers();
  const navGuide = new BrowserVisionGuide({
    handoff: f.home.browser,
    visionProvider: async () => {
      enteredNav.resolve();
      await gateNav.promise;
      return {
        spokenSummary: '旧页面结果',
        annotations: [{ id: 'nv', kind: 'circle', x: 0.1, y: 0.2, w: 0.2, h: 0.2, label: '旧页' }],
      };
    },
  });
  t.after(() => navGuide.close());
  const pNav = navGuide.ask(targetId, '这是哪部片');
  await enteredNav.promise;
  f.event('Page.frameNavigated', { frame: { id: 'root', url: 'https://wildframe.tv/watch/deep-ocean' } });
  await until(() => f.home.browser.sessions.get(targetId).url.includes('/watch/deep-ocean'));
  gateNav.resolve();
  const rNav = await pNav;
  assert.equal(rNav.ok, false);
  assert.ok(rNav.discarded === 'page_changed' || rNav.discarded === 'preempted');
  assert.deepEqual((await f.request('frame', { targetId, waitMs: 0, includeOverlay: true })).annotations, []);
  assertZeroPageActions(f);
});

test('手动接管、迟到乱序结果、敏感页零上传与视觉失败/超时/非法坐标保护', async t => {
  const f = await setupIsolatedSimPage(t);

  // 1) 迟到乱序结果：问题 1 慢，问题 2 快先画圈，问题 1 迟到返回必须被丢弃、绝不覆盖问题 2
  const enteredQ1 = Promise.withResolvers();
  const slowQ1 = Promise.withResolvers();
  let callIndex = 0;
  const outOfOrderGuide = new BrowserVisionGuide({
    handoff: f.home.browser,
    visionProvider: async ({ question, frameSeq }) => {
      const idx = ++callIndex;
      if (idx === 1) {
        enteredQ1.resolve();
        await slowQ1.promise;
        return {
          frameSeq,
          spokenSummary: '迟到旧回答',
          annotations: [{ id: 'q1-late', kind: 'circle', x: 0.1, y: 0.2, w: 0.2, h: 0.2, label: '迟到 Q1' }],
        };
      }
      return {
        frameSeq,
        spokenSummary: `已定位：${question}`,
        annotations: [{ id: 'q2-fresh', kind: 'arrow', x: 0.43, y: 0.45, w: 0.12, h: 0.07, label: '新问题 Q2' }],
      };
    },
  });
  t.after(() => outOfOrderGuide.close());

  const pQ1 = outOfOrderGuide.ask(targetId, '找深海');
  await enteredQ1.promise;
  const rQ2 = await outOfOrderGuide.ask(targetId, '换找播放按钮');
  assert.equal(rQ2.ok, true);
  assert.equal(rQ2.annotations[0].label, '新问题 Q2');
  slowQ1.resolve();
  const rQ1 = await pQ1;
  assert.equal(rQ1.ok, false);
  assert.equal(rQ1.discarded, 'superseded');
  const currentAnns = (await f.request('frame', { targetId, waitMs: 0, includeOverlay: true })).annotations;
  assert.equal(currentAnns.length, 1);
  assert.equal(currentAnns[0].label, '新问题 Q2');

  // 2) 分析进行中用户手动接管：AbortSignal 触发、迟到视觉结果被丢弃，且接管态拒绝再次触发视觉标注
  const enteredPre = Promise.withResolvers();
  const takeoverGate = Promise.withResolvers();
  let abortedObserved = false;
  const preemptGuide = new BrowserVisionGuide({
    handoff: f.home.browser,
    visionProvider: async ({ signal }) => {
      enteredPre.resolve();
      signal.addEventListener('abort', () => { abortedObserved = true; }, { once: true });
      await takeoverGate.promise;
      return {
        spokenSummary: '接管后迟到',
        annotations: [{ id: 'after-takeover', kind: 'circle', x: 0.2, y: 0.2, w: 0.2, h: 0.2, label: '不应出现' }],
      };
    },
  });
  t.after(() => preemptGuide.close());
  const pPre = preemptGuide.ask(targetId, '再帮我看看');
  await enteredPre.promise;
  await f.request('takeover', { targetId, active: true });
  takeoverGate.resolve();
  const rPre = await pPre;
  assert.equal(rPre.ok, false);
  assert.equal(rPre.discarded, 'preempted');
  assert.equal(abortedObserved, true);
  const blockedWhileUser = await preemptGuide.ask(targetId, '接管中误问');
  assert.equal(blockedWhileUser.ok, false);
  assert.equal(blockedWhileUser.blocked, 'user_in_control');
  await f.request('takeover', { targetId, active: false });

  // 3) 视觉服务异常 / 超时 / 越界非法坐标 -> 均安全降级、零标注、零页面误操作
  const errGuide = new BrowserVisionGuide({
    handoff: f.home.browser,
    visionProvider: async () => { throw new Error('fake provider down'); },
  });
  t.after(() => errGuide.close());
  const rErr = await errGuide.ask(targetId, '服务报错测试');
  assert.equal(rErr.ok, false);
  assert.equal(rErr.error, 'VISION_UNAVAILABLE');

  const timeoutGuide = new BrowserVisionGuide({
    handoff: f.home.browser,
    timeoutMs: 30,
    visionProvider: async () => new Promise(() => {}),
  });
  t.after(() => timeoutGuide.close());
  const rTimeout = await timeoutGuide.ask(targetId, '超时测试');
  assert.equal(rTimeout.ok, false);
  assert.equal(rTimeout.error, 'VISION_TIMEOUT');

  const invalidGuide = new BrowserVisionGuide({
    handoff: f.home.browser,
    visionProvider: async ({ frameSeq }) => ({
      frameSeq,
      spokenSummary: '非法坐标',
      annotations: [{ id: 'bad', kind: 'circle', x: 0.9, y: 0.9, w: 0.5, h: 0.5, label: '越界' }],
    }),
  });
  t.after(() => invalidGuide.close());
  const rInvalid = await invalidGuide.ask(targetId, '非法坐标测试');
  assert.equal(rInvalid.ok, false);
  assert.equal(rInvalid.error, 'VISION_INVALID');

  // 4) 敏感登录/验证码页：严禁调用 visionProvider（0 字节画面上传）
  let providerCalls = 0;
  const privacyGuide = new BrowserVisionGuide({
    handoff: f.home.browser,
    visionProvider: async () => {
      providerCalls += 1;
      return { spokenSummary: '不应触发', annotations: [] };
    },
  });
  t.after(() => privacyGuide.close());
  f.event('Page.frameNavigated', { frame: { id: 'root', url: 'https://wildframe.tv/login?captcha=1' } });
  await until(() => f.home.browser.sessions.get(targetId).url.includes('/login'));
  const rSens = await privacyGuide.ask(targetId, '帮我看下验证码');
  assert.equal(rSens.ok, false);
  assert.equal(rSens.blocked, 'sensitive_page');
  assert.equal(providerCalls, 0, '敏感页绝不允许调用视觉服务或上传截图');

  assertZeroPageActions(f);
});

test('M2 按需视觉模型解析与 OpenAI 兼容多模态适配器：仅认显式 imageModel、环回 HTTP 约束、去 query、DOM 敏感表单拦截、限流与降级', async t => {
  // B2 机械守卫：browser-handoff.js 严禁通过 el.value 读取表单明文值
  const handoffSrc = readFileSync(new URL('../lib/browser-handoff.js', import.meta.url), 'utf8');
  assert.equal(handoffSrc.includes('el.value'), false, 'INTERACTIVE_ELEMENTS_JS 绝不能读取表单 el.value 明文');

  // 1) resolveVisionLlmConfig 仅使用显式 agents.defaults.imageModel（不静默回退纯文本 model），且 http: 仅限回环
  assert.deepEqual(
    resolveVisionLlmConfig({
      agents: {
        defaults: {
          imageModel: { primary: 'custom/kimi-k3.1-pro-highspeed-max', fallbacks: ['custom/qwen4-max-max'] },
          model: { primary: 'custom/DeepSeek-V4.1-Flash-max' },
        },
      },
      models: {
        providers: {
          custom: { baseUrl: 'http://127.0.0.1:7870/v1/', api: 'openai-completions', apiKey: 'existing-key' },
        },
      },
    }),
    {
      baseUrl: 'http://127.0.0.1:7870/v1',
      apiKey: 'existing-key',
      model: 'kimi-k3.1-pro-highspeed-max',
      providerKey: 'custom',
    },
  );
  assert.equal(
    resolveVisionLlmConfig({
      agents: { defaults: { model: { primary: 'custom/DeepSeek-V4.1-Flash-max' } } },
      models: { providers: { custom: { baseUrl: 'https://api.example.com/v1', api: 'openai-completions' } } },
    }),
    undefined,
    '未显式配置 imageModel 时不得静默回退到普通文本模型',
  );
  assert.equal(
    resolveVisionLlmConfig({
      agents: { defaults: { imageModel: { primary: 'plain/v1' } } },
      models: { providers: { plain: { baseUrl: 'http://192.168.1.9:8080/v1', api: 'openai-completions' } } },
    }),
    undefined,
    '非回环明文 http 视觉模型地址必须被拒绝',
  );
  assert.equal(
    resolveVisionLlmConfig({
      agents: { defaults: { imageModel: { primary: 'bad/m1' } } },
      models: { providers: { bad: { baseUrl: 'file:///etc/passwd', api: 'openai-completions' } } },
    }),
    undefined,
  );

  // 2) 通过 gateway vivic.browser.handoff.guide 走通单帧看图 + B4 仅发 origin + redirect:error + B3 独立 DOM/iframe 扫描 + 失败即拦截 + 切页未出新帧拒传 + 限流 + HTTP 500 降级
  let scanResult = { sensitive: false, reason: '' };
  const f = await setupIsolatedSimPage(t, 'https://wildframe.tv/s/SECRET_PATH_TOKEN?ticket=SECRET_TOKEN_99&sig=SIGNED_DL#frag', {
    sensitiveScan: () => scanResult,
  });
  const fetchCalls = [];
  let nextResponse = {
    ok: true,
    status: 200,
    json: async () => ({
      choices: [{
        message: {
          content: '```json\n{"spokenSummary":"播放预告按钮在中间白色胶囊处（仅提示未点击）","annotations":[{"id":"v1","kind":"circle","x":0.43,"y":0.45,"w":0.12,"h":0.07,"label":"点这里播放（未点击）","ttlMs":6000}]}\n```',
        },
      }],
    }),
  };
  const fakeFetch = async (url, init) => {
    fetchCalls.push({ url, init, rawBody: init.body, body: JSON.parse(init.body) });
    return nextResponse;
  };
  let now = 100_000;
  f.home.visionGuide = new BrowserVisionGuide({
    handoff: f.home.browser,
    visionProvider: createOpenAiVisionProvider({
      llmConfig: { baseUrl: 'http://127.0.0.1:7870/v1', apiKey: 'test-only', model: 'kimi-k3.1-pro-highspeed-max' },
      fetchImpl: fakeFetch,
    }),
    timeoutMs: 3000,
    minIntervalMs: 2000,
    maxPerMinute: 6,
    now: () => now,
  });

  const res = await f.request('guide', { targetId, question: '帮我找播放预告按钮' });
  assert.equal(res.ok, true);
  assert.equal(res.visualOnly, true);
  assert.equal(res.annotations.length, 1);
  assert.equal(res.annotations[0].id, 'v1');
  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].url, 'http://127.0.0.1:7870/v1/chat/completions');
  assert.equal(fetchCalls[0].init.redirect, 'error', '视觉请求必须禁止重定向');
  // B4 + #5: pathname, query & hash must NEVER be sent to external vision provider (origin only)
  assert.equal(fetchCalls[0].rawBody.includes('SECRET_PATH_TOKEN'), false);
  assert.equal(fetchCalls[0].rawBody.includes('SECRET_TOKEN_99'), false);
  assert.equal(fetchCalls[0].rawBody.includes('SIGNED_DL'), false);
  assert.equal(fetchCalls[0].rawBody.includes('#frag'), false);
  const userContent = fetchCalls[0].body.messages[1].content;
  assert.equal(JSON.parse(userContent[0].text).url, 'https://wildframe.tv');
  assert.equal(userContent.filter(c => c.type === 'image_url').length, 1, '每次提问最多发 1 张关键帧');
  assert.ok(userContent[1].image_url.url.startsWith('data:image/jpeg;base64,'));
  assertZeroPageActions(f);

  // 冷却限流：2 秒内连发直接返回 RATE_LIMITED 且不发 HTTP
  now += 500;
  const cooled = await f.request('guide', { targetId, question: '立刻连发' });
  assert.equal(cooled.ok, false);
  assert.equal(cooled.error, 'RATE_LIMITED');
  assert.equal(fetchCalls.length, 1);

  // B3-1: DOM 敏感扫描失败（抛错 / 返回畸形值）必须 fail-closed 拦死，0 发包
  now += 3000;
  scanResult = 'error';
  const failClosedErr = await f.request('guide', { targetId, question: 'DOM 检查异常' });
  assert.equal(failClosedErr.ok, false);
  assert.equal(failClosedErr.blocked, 'sensitive_page');
  assert.equal(fetchCalls.length, 1, 'DOM 检查异常时必须 fail-closed 禁止上传');

  now += 3000;
  scanResult = 'malformed';
  const failClosedBad = await f.request('guide', { targetId, question: 'DOM 检查畸形返回' });
  assert.equal(failClosedBad.ok, false);
  assert.equal(failClosedBad.blocked, 'sensitive_page');
  assert.equal(fetchCalls.length, 1);

  // B3-2 & B3-3: 透明密码框 / 敏感支付 iframe（Stripe/收银台/ptlogin）在普通 URL 上也被拦死，0 发包
  now += 3000;
  scanResult = { sensitive: true, reason: 'password_input' };
  const hiddenPwd = await f.request('guide', { targetId, question: '透明支付密码框页' });
  assert.equal(hiddenPwd.ok, false);
  assert.equal(hiddenPwd.blocked, 'sensitive_page');
  assert.equal(fetchCalls.length, 1);

  now += 3000;
  scanResult = { sensitive: true, reason: 'sensitive_iframe' };
  const payIframe = await f.request('guide', { targetId, question: '银行卡支付 iframe 页' });
  assert.equal(payIframe.ok, false);
  assert.equal(payIframe.blocked, 'sensitive_page');
  assert.equal(fetchCalls.length, 1);
  scanResult = { sensitive: false, reason: '' };

  // B3-4: 切页后尚未收到新页面帧之前提问，必须拒绝上传上一页旧截图（discarded: 'stale_frame', 0 发包）
  now += 3000;
  f.event('Page.frameNavigated', { frame: { id: 'root', url: 'https://wildframe.tv/search?q=glacier' } });
  await until(() => f.home.browser.sessions.get(targetId).url.includes('glacier'));
  const preNewFrame = await f.request('guide', { targetId, question: '切页瞬间旧帧抢问' });
  assert.equal(preNewFrame.ok, false);
  assert.equal(preNewFrame.discarded, 'stale_frame');
  assert.equal(fetchCalls.length, 1, '切页后未收到新帧前绝不上传上一页旧截图');

  // 3) 敏感登录 URL：0 次 HTTP 请求
  now += 3000;
  f.event('Page.frameNavigated', { frame: { id: 'root', url: 'https://wildframe.tv/reset-password?token=xyz' } });
  await until(() => f.home.browser.sessions.get(targetId).url.includes('reset-password'));
  const sens = await f.request('guide', { targetId, question: '验证码在哪' });
  assert.equal(sens.ok, false);
  assert.equal(sens.blocked, 'sensitive_page');
  assert.equal(fetchCalls.length, 1, '敏感页严禁发起任何视觉 API 请求');

  // 4) 回到普通页并推送新页面帧后，模型返回 HTTP 500 -> 安全降级不抛未捕获异常、不操作页面
  now += 3000;
  f.event('Page.frameNavigated', { frame: { id: 'root', url: 'https://wildframe.tv/search?q=ocean2' } });
  await until(() => f.home.browser.sessions.get(targetId).url.includes('ocean2'));
  f.push(jpeg, baseMeta, 42);
  await until(() => f.home.browser.sessions.get(targetId).latestFrameUrl.includes('ocean2'));
  nextResponse = { ok: false, status: 500, json: async () => ({}) };
  const errRes = await f.request('guide', { targetId, question: '模型报错降级测试' });
  assert.equal(errRes.ok, false);
  assert.equal(errRes.error, 'VISION_UNAVAILABLE');
  assert.deepEqual(errRes.annotations, []);
  assertZeroPageActions(f);
});
