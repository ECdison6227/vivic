import test from 'node:test';
import assert from 'node:assert/strict';
import { LinkUnfurler } from '../lib/link-unfurl.js';

const url = 'https://public.example/page';
const records = (...ips) => ips.map(address => ({ address, family: address.includes(':') ? 6 : 4 }));
const lookup = async () => records('93.184.216.34');
const html = (body, type = 'text/html; charset=utf-8') => new Response(body, { headers: { 'Content-Type': type } });
const redirect = location => new Response(null, { status: 302, headers: { location } });
const invalid = { code: 'INVALID_REQUEST' };

test('富链接只放行公网单播，域名、数字写法、IPv6 映射及混合解析均不能绕过', async () => {
  let requests = 0;
  const fetch = async () => { requests++; return html(''); };
  const links = new LinkUnfurler({ lookup, fetch });
  for (const bad of ['file:///secret', 'ftp://public.example/', 'https://user:pw@public.example/',
    'http://localhost.', 'http://router', 'https://example.lan', 'http://a.internal', 'http://x.local',
    'http://metadata.google.internal', 'http://metadata/', 'http://x.home.arpa', 'http://0x7f000001',
    'http://2130706433/', 'http://0177.0.0.1', 'http://[::ffff:7f00:1]', 'http://[::ffff:10.0.0.1]']) {
    await assert.rejects(links.unfurl(bad), invalid, bad);
  }
  for (const ip of ['0.1.2.3', '10.0.0.1', '100.64.0.0', '100.127.255.255', '127.1.2.3', '169.254.169.254',
    '168.63.129.16', '172.16.1.1', '172.31.255.255', '192.168.5.4', '192.0.2.4', '198.18.1.1', '203.0.113.2',
    '224.0.0.1', '255.255.255.255', '::', '::1', 'fc00::1', 'fdff::1', 'fe80::1', 'febf::1', 'fec0::1',
    'ff02::1', '2001:db8::1', '2002:7f00:1::', '64:ff9b::a00:1', '::ffff:c0a8:1', '::ffff:169.254.169.254']) {
    await assert.rejects(links.unfurl('http://' + (ip.includes(':') ? '[' + ip + ']' : ip)), invalid, ip);
    const mixed = new LinkUnfurler({ lookup: async () => records('8.8.8.8', ip), fetch });
    await assert.rejects(mixed.unfurl(url), invalid, ip);
  }
  for (const result of [[], [{ address: 'not-an-ip' }], null]) {
    await assert.rejects(new LinkUnfurler({ lookup: async () => result, fetch }).unfurl(url), invalid);
  }
  assert.equal(requests, 0);
});

test('逐跳重新解析并固定地址，同域跳转重绑定和跨域指向私网均在发出前阻断', async () => {
  for (const next of ['/again', 'http://another.example/', '//169.254.169.254/latest']) {
    const lookups = [], calls = [];
    const links = new LinkUnfurler({
      lookup: async (host, opts) => {
        lookups.push([host, opts]);
        return records(lookups.length === 1 ? '8.8.8.8' : '10.0.0.1');
      },
      fetch: async (href, options) => {
        calls.push([href, options.redirect, options.credentials, typeof options.dispatcher?.dispatch]);
        return redirect(next);
      },
    });
    await assert.rejects(links.unfurl(url), invalid);
    assert.deepEqual(calls, [[url, 'manual', 'omit', 'function']]);
    assert.deepEqual(lookups[0], ['public.example', { all: true }]);
    assert.equal(lookups.length, next.startsWith('//') ? 1 : 2);
  }
});

test('允许三跳、拒绝第四跳，不缓存失败结果', async () => {
  let count = 0;
  const links = new LinkUnfurler({ lookup, fetch: async () => ++count === 8 ? html('<title>完成</title>') : redirect('/' + count) });
  await assert.rejects(links.unfurl(url), invalid);
  assert.equal(count, 4);
  assert.deepEqual(await links.unfurl(url), {
    url, finalUrl: 'https://public.example/7', host: 'public.example', title: '完成', description: '', siteName: '', imageUrl: null,
  });
  assert.equal(count, 8);
});

test('只提取纯文本，解码实体、去控制字符和内嵌标签，按落地页解析图片', async () => {
  const hosts = [];
  const links = new LinkUnfurler({
    lookup: async host => { hosts.push(host); return records('2606:4700:4700::1111'); },
    fetch: async href => href === url ? redirect('https://site.example/news/a') : html(`
      <svg><title>不要读</title></svg><script>let s='<meta property="og:title" content="脚本">'</script>
      <title>次选</title><META CONTENT="&lt;b&gt;公司&lt;/b&gt; &amp; &#x4F1A;&#35758;\u0000 \u202e" PROPERTY="og:title"/>
      <meta name='description' content='一&nbsp;二 <a href="/a">三</a>' />
      <meta property=og:site_name content="小报 &quot;甲&quot;"/>
      <meta property="og:image" content="../cover.png?a=1&amp;b=2"/>`, 'application/xhtml+xml'),
  });
  assert.deepEqual(await links.unfurl(url), {
    url, finalUrl: 'https://site.example/news/a', host: 'site.example', title: '公司 & 会议',
    description: '一 二 三', siteName: '小报 "甲"', imageUrl: 'https://site.example/cover.png?a=1&b=2',
  });
  assert.deepEqual(hosts, ['public.example', 'site.example', 'site.example']);
});

test('忽略明文、脚本、SVG 和 DNS 私网预览图，字段截断且不返回原文', async () => {
  for (const image of ['http://public.example/a', 'javascript:alert(1)', 'data:image/svg+xml,x',
    'https://127.0.0.1/a', 'https://private.example/x', '/bad.%73vg?x=1']) {
    const links = new LinkUnfurler({
      lookup: async host => records(host === 'private.example' ? '192.168.2.1' : '1.1.1.1'),
      fetch: async () => html('<title>' + '字'.repeat(210) + '</title><meta property="og:image" content="' + image +
        '"><meta name="description" content="' + 'x'.repeat(600) + '"><script>secret</script>'),
    });
    const result = await links.unfurl(url);
    assert.equal(result.imageUrl, null);
    assert.equal(result.title.length, 200);
    assert.equal(result.description.length, 500);
    assert.doesNotMatch(JSON.stringify(result), /secret|<|>/);
  }
});

test('不回传实体编码后藏在元数据中的脚本或 SVG 内容', async () => {
  const links = new LinkUnfurler({ lookup, fetch: async () => html(
    '<meta property="og:title" content="&lt;script&gt;alert(1)&lt;/script&gt;"><meta name="description" content="<svg>危险</svg>">') });
  const result = await links.unfurl(url);
  assert.equal(result.title, '');
  assert.equal(result.description, '');
});

test('只收 HTML，流式读取 512 KiB 边界，多一个字节立即取消', async () => {
  for (const response of [html('abc', 'text/plain'), html('abc', 'image/svg+xml'), html('abc', 'text/htmlx'),
    new Response('失败', { status: 404 }), new Response(null, { status: 301 })]) {
    await assert.rejects(new LinkUnfurler({ lookup, fetch: async () => response }).unfurl(url), invalid);
  }
  const limit = 512 * 1024;
  await new LinkUnfurler({ lookup, fetch: async () => html(Buffer.alloc(limit, 65)) }).unfurl(url);
  for (const declared of [true, false]) {
    let cancelled = false, read = 0;
    const body = new ReadableStream({
      pull(c) { read++; c.enqueue(Buffer.alloc(read === 1 ? limit : 1)); },
      cancel() { cancelled = true; },
    }, { highWaterMark: 0 });
    const response = html(body);
    if (declared) response.headers.set('Content-Length', String(limit + 1));
    await assert.rejects(new LinkUnfurler({ lookup, fetch: async () => response }).unfurl(url), invalid);
    assert.equal(cancelled, true);
    assert.equal(read, declared ? 0 : 2);
  }
});

test('五秒总时限覆盖悬挂 DNS 与请求，超时撤销信号', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const stuck of ['lookup', 'fetch']) {
    let signal;
    const links = new LinkUnfurler({
      lookup: stuck === 'lookup' ? () => new Promise(() => {}) : lookup,
      fetch: (_, opts) => { signal = opts.signal; return new Promise(() => {}); },
    });
    const job = links.unfurl(url);
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(5000);
    await assert.rejects(job, { code: 'UNAVAILABLE' });
    if (stuck === 'fetch') assert.equal(signal.aborted, true);
  }
});

test('缓存按使用顺序淘汰第 129 条，命中不延长十五分钟期限', async () => {
  let time = 0, count = 0;
  const links = new LinkUnfurler({ lookup, now: () => time, fetch: async () => html('<title>' + ++count + '</title>') });
  for (let n = 0; n < 128; n++) await links.unfurl(url + n);
  time = 899999;
  (await links.unfurl(url + '0')).title = '篡改';
  await links.unfurl(url + '128');
  assert.equal((await links.unfurl(url + '0')).title, '1');
  assert.equal((await links.unfurl(url + '1')).title, '130');
  time++;
  assert.equal((await links.unfurl(url + '0')).title, '131');
  assert.equal(links.cache.size, 128);
});

test('按响应头优先和页面声明解码 GBK、GB18030，重定向每跳携带浏览器标识', async () => {
  for (const [type, meta, bytes, title] of [
    ['text/html; Charset="GBK"', '<meta charset=utf-8>', 'd6d0cec4', '中文'],
    ['text/html', '<META CHARSET="gb18030">', 'd6d0cec495328236', '中文𠀀'],
    ['text/html; charset=bad-codec', '<meta http-equiv="Content-Type" content="text/html; charset=gbk">', 'd6d0cec4', '中文'],
    ['text/html; charset=unknown', '', 'e4b8ade69687', '中文'],
  ]) {
    const body = Buffer.concat([Buffer.from(meta + '<title>'), Buffer.from(bytes, 'hex'), Buffer.from('</title>')]);
    const agents = [];
    const links = new LinkUnfurler({ lookup, fetch: async (href, { headers }) => {
      agents.push(new Headers(headers).get('user-agent'));
      return href === url ? redirect('/article') : html(body, type);
    } });
    assert.equal((await links.unfurl(url)).title, title);
    assert.equal(agents.length, 2);
    for (const agent of agents) assert.match(agent, /^Mozilla\/5\.0 .*Chrome\//);
  }
});

test('宿主缺少 htmlparser2 时模块仍可载入，首次解析才尝试加载并安全回退', async t => {
  const { registerHooks } = await import('node:module');
  let attempts = 0;
  const hooks = registerHooks({ resolve(specifier, context, next) {
    // Isolate the simulated host from Node's per-parent require cache.
    if (specifier === 'openclaw/plugin-sdk/plugin-entry') return { url: import.meta.url, shortCircuit: true };
    if (specifier === 'htmlparser2') {
      attempts++;
      throw Object.assign(Error('parser missing'), { code: 'MODULE_NOT_FOUND' });
    }
    return next(specifier, context);
  } });
  t.after(() => hooks.deregister());
  const { LinkUnfurler: Fallback } = await import('../lib/link-unfurl.js?without-parser');
  assert.equal(attempts, 0);
  const links = new Fallback({ lookup, fetch: async href => html(href === url ? `
    <!-- <meta property="og:title" content="注释"> -->
    <script>let s='<meta property="og:title" content="脚本">'</script>
    <title>标题</title><META content='富 &amp; &#x4F1A;&#35758;' property=og:title>
    <meta name=description content="一&nbsp;二"><meta property="og:image" content="/pic.jpg?a=1&amp;b=2">
    <meta property=og:site_name content='小报'>` :
    '<svg><title>不能显示</title></svg><title>备选 &amp; 标题</title><meta name=description content="&lt;script&gt;危险&lt;/script&gt;">') });
  assert.deepEqual(await links.unfurl(url), {
    url, finalUrl: url, host: 'public.example', title: '富 & 会议', description: '一 二', siteName: '小报',
    imageUrl: 'https://public.example/pic.jpg?a=1&b=2',
  });
  assert.equal(attempts, 1);
  const second = await links.unfurl(url + '2');
  assert.equal(second.title, '备选 & 标题');
  assert.equal(second.description, '');
  assert.equal(attempts, 1);
});
