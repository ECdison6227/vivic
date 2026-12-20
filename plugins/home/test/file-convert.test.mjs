import assert from 'node:assert/strict';
import childProcess, { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';
import { FileConverter } from '../lib/file-convert.js';
import { HomeGateway, registerMethods } from '../lib/gateway.js';

const phone = 'a'.repeat(64);
const input = { filename: '报告.docx', dataBase64: Buffer.from('手机文件').toString('base64'), targetFormat: 'pdf' };
const pdf = Buffer.from('%PDF-1.7\n测试\n%%EOF');
const plain = Buffer.from('测试文字');
const image = 'vivic-sandbox:trixie-slim';
const mib = 1024 * 1024;

const limit = 10 * mib;
const nameOf = args => args[args.indexOf('--name') + 1];
const scriptOf = args => args[args.indexOf('-c') + 1];

function output(args, _signal, _bytes, write) {
  write(args.at(-1) === 'pdf' ? pdf : plain);
  return 0;
}

async function fixture(t, runner, timeoutMs) {
  const calls = [];
  const home = new HomeGateway({ pairedDeviceId: phone, tvs: [] }, { registeredTvs: () => [], close() {} });
  home.files = new FileConverter({ timeoutMs, runner(args, ...io) {
    calls.push(args);
    return runner(args, ...io);
  } });
  const client = { connId: 'owner-phone', connect: { role: 'operator', device: { id: phone }, scopes: ['operator.write'] },
    internal: { authenticatedOperator: true } };
  let handler;
  registerMethods({ registerGatewayMethod(name, fn, { scope }) {
    if (name === 'vivic.file.convert') {
      assert.equal(scope, 'operator.write');
      handler = fn;
    }
  } }, () => home, assert.fail);
  t.after(() => home.close());
  async function request(params = input, who = client) {
    let result;
    await handler({ client: who, params, respond(ok, payload, error) {
      result = ok ? payload : { error };
    } });
    return result;
  }
  return { home, client, request, calls };
}

test('转换先验主人手机，拒绝其他设备、合成请求和已失效连接，回传前复验', async t => {
  const f = await fixture(t, (...args) => {
    f.client.invalidated = true;
    return output(...args);
  });
  const { client } = f;
  for (const who of [{ ...client, connect: { ...client.connect, device: { id: 'tv' } } },
    { ...client, internal: { ...client.internal, syntheticClient: true } },
    { ...client, internal: { ...client.internal, agentToolCaller: true } },
    { ...client, connectionSignal: AbortSignal.abort() }, { ...client, invalidated: true }, {}]) {
    assert.equal((await f.request({ extra: true }, who)).error.code, 'FORBIDDEN');
  }
  assert.deepEqual(f.calls, []);
  assert.equal((await f.request()).error.code, 'FORBIDDEN');
  assert.equal(f.calls.length, 1);
});

test('严格校验四个字段、扩展名、输出格式、非空且规范的 Base64，不能用 MIME 绕过', async t => {
  const f = await fixture(t, assert.fail);
  for (const params of [null, [], {}, { ...input, path: '/etc/passwd' }, { ...input, runner: 'other' },
    ...[null, 8, '', 'pdf\n'].map(mimeType => ({ ...input, mimeType })),
    ...['PDF', 'txt:Text', 'html', 'docx', '', null, undefined, ['pdf']].map(targetFormat => ({ ...input, targetFormat })),
    ...['', null, 0, '.docx', '..\\..', 'test', 'doc', 'file.pdf', 'a.docm', 'a.zip', 'a.docx.sh', 'abc.docx/']
      .map(filename => ({ ...input, filename, mimeType: 'application/msword' })),
    ...['', '    ', 'AQ', 'AB==', '%%%%', 'YQ==\n===', 'YQ==YQ==', 'data:;base64,YQ==', null, [], 42, undefined]
      .map(dataBase64 => ({ ...input, dataBase64 }))]) {
    assert.equal((await f.request(params)).error?.code, 'INVALID_REQUEST', JSON.stringify(params));
  }
  assert.equal(f.calls.length, 0);
});

test('清洗路径和控制符，零宿主挂载，镜像默认用户，管道只传原始字节', async t => {
  const buffers = [];
  const f = await fixture(t, (...args) => {
    buffers.push(args[2]);
    return output(...args);
  });
  const filename = '../private/..\\隐藏目录\\..月\x00报\r\n\u202e.DOCX';
  assert.deepEqual(await f.request({ ...input, filename, mimeType: 'application/octet-stream' }), {
    ok: true, filename: '月报.pdf', mimeType: 'application/pdf', dataBase64: pdf.toString('base64'), sizeBytes: pdf.length,
  });
  await f.request({ ...input, filename: '--env=$(touch 文件); secret.docx' });
  assert.deepEqual(buffers, [Buffer.from('手机文件'), Buffer.from('手机文件')]);
  assert.equal(f.calls.length, 2);
  for (const args of f.calls) {
    const name = nameOf(args);
    assert.match(name, /^vivic-convert-[a-f0-9-]{36}$/);
    assert.deepEqual(args.slice(0, args.indexOf(image) + 1), [
      'run', '-i', '--rm', '--pull=never', '--label', 'vivic.convert=1', '--name', name,
      '--network=none', '--read-only', '--ipc=none', '--cap-drop=ALL', '--security-opt=no-new-privileges',
      '--pids-limit=128', '--cpus=2', '--memory=768m', '--memory-swap=768m',
      '--tmpfs', '/tmp:rw,noexec,nosuid,size=128m', '--workdir', '/tmp', '-e', 'HOME=/tmp', '-e', 'LANG=C.UTF-8', image,
    ]);
    assert.deepEqual(args.slice(args.indexOf(image) + 1), [
      'timeout', '-s', 'KILL', '40', '/opt/vivic-venv/bin/python3', '-I', '-c', scriptOf(args), 'docx', 'pdf',
    ]);
    assert.ok(!args.some(arg => /^(?:-v|-u|--mount|--volume|--user)(?:=|$)/.test(arg)));
    assert.doesNotMatch(args.join(' '), /隐藏目录|月报|touch|secret|\$\(|\.\.\/|手机文件|\/work\//);
  }
  assert.notEqual(nameOf(f.calls[0]), nameOf(f.calls[1]));
});

test('13 种输入逐一核对两种输出，仅向同一隔离脚本传递白名单扩展名和目标格式', async t => {
  const f = await fixture(t, output);
  for (const ext of ['docx', 'pptx', 'xlsx', 'doc', 'ppt', 'xls', 'md', 'txt', 'csv', 'rtf', 'odt', 'ods', 'odp']) {
    for (const target of ['pdf', 'txt']) {
      const result = await f.request({ ...input, filename: '文档.' + ext, targetFormat: target });
      const bytes = target === 'pdf' ? pdf : plain;
      assert.deepEqual(result, { ok: true, filename: '文档.' + target, sizeBytes: bytes.length, dataBase64: bytes.toString('base64'),
        mimeType: target === 'pdf' ? 'application/pdf' : 'text/plain; charset=utf-8' });
      assert.deepEqual(f.calls.at(-1).slice(-3), [scriptOf(f.calls[0]), ext, target]);
    }
  }
});

test('输入 10 MiB 临界值，编码长度相同或不同的超限数据都拒绝，封包小于 16 MiB', async t => {
  let contents;
  const f = await fixture(t, (...args) => {
    contents = args[2];
    return output(...args);
  });
  for (const extra of [1, 3]) {
    const dataBase64 = Buffer.alloc(limit + extra).toString('base64');
    assert.deepEqual((await f.request({ ...input, dataBase64 })).error,
      { code: 'INVALID_REQUEST', message: '输入文件超过 10 MiB' });
  }
  assert.equal(f.calls.length, 0);
  const bytes = Buffer.alloc(limit, 0xf0);
  const params = { ...input, dataBase64: bytes.toString('base64') };
  assert.ok(Buffer.byteLength(JSON.stringify({ type: 'req', method: 'vivic.file.convert', params })) < 16 * mib);
  assert.equal((await f.request(params)).ok, true);
  assert.ok(contents.equals(bytes));
});

test('输出分块恰好 10 MiB 可回传，超一字节立即中止，挂起的进程也要强制删除', async t => {
  let overflow = false, atLimit, stopped;
  const f = await fixture(t, (args, signal, _bytes, write) => {
    if (args[0] === 'rm') return 0;
    write(pdf);
    write(Buffer.alloc(limit - pdf.length));
    atLimit = signal.aborted;
    if (overflow) {
      write(Buffer.from('!'));
      stopped = signal.aborted;
      return new Promise(() => {});
    }
    return 0;
  }, 2000);
  const result = await f.request();
  assert.equal(result.sizeBytes, limit);
  assert.equal(Buffer.byteLength(result.dataBase64, 'base64'), limit);
  assert.ok(Buffer.byteLength(JSON.stringify({ type: 'res', ok: true, payload: result })) < 16 * mib);
  overflow = true;
  assert.deepEqual((await f.request()).error, { code: 'TOO_LARGE', message: '转换结果超过 10 MiB' });
  assert.equal(atLimit, false);
  assert.equal(stopped, true);
  assert.deepEqual(f.calls[2], ['rm', '--force', nameOf(f.calls[1])]);
});

test('退出码 0 仍拒绝空输出、损坏的 PDF 文件头和非 UTF-8 文本', async t => {
  let data;
  const f = await fixture(t, (_args, _signal, _bytes, write) => {
    if (data) write(data);
    return 0;
  });
  for (const targetFormat of ['txt', 'pdf']) {
    for (data of [undefined, Buffer.alloc(0), Buffer.from([0xff, 0xfe])])
      assert.equal((await f.request({ ...input, targetFormat })).error?.code, 'CONVERT_FAILED');
  }
  data = Buffer.from('progress\n%PDF-1.4');
  assert.equal((await f.request()).error.code, 'CONVERT_FAILED');
});

test('并发上限跨实例生效（单并发保中继帧预算），超时强杀后须等待同名容器删除才可接新任务', async t => {
  assert.equal(new FileConverter().timeoutMs, 45_000);
  const cleanup = Promise.withResolvers(), release = Promise.withResolvers();
  const aborted = [];
  const f = await fixture(t, (args, signal) => {
    if (args[0] === 'rm') {
      cleanup.resolve();
      return release.promise;
    }
    signal.addEventListener('abort', () => aborted.push(nameOf(args)));
    return new Promise(() => {});
  }, 50);
  const pending = f.request();
  const other = new FileConverter({ runner: output });
  try {
    assert.equal((await f.request()).error.code, 'BUSY');
    assert.equal(f.calls.length, 1);
    await cleanup.promise;
    const name = nameOf(f.calls[0]);
    assert.deepEqual(aborted, [name]);
    assert.deepEqual(f.calls.slice(1), [['rm', '--force', name]]);
    await assert.rejects(other.convert(input), { code: 'BUSY' });
  } finally {
    release.resolve(0);
  }
  assert.equal((await pending).error.code, 'TIMEOUT');
  assert.equal((await other.convert(input)).ok, true);
});

test('清理失败保留名额，重试成功才释放', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let attempts = 0;
  const f = await fixture(t, (args, _signal, _bytes, write) => {
    if (args[0] === 'rm') return ++attempts <= 1 ? 1 : 0;
    write(Buffer.alloc(limit + 1));
    return 0;
  });
  assert.equal((await f.request()).error.code, 'TOO_LARGE');
  const other = new FileConverter({ runner: output });
  await assert.rejects(other.convert(input), { code: 'BUSY' });
  t.mock.timers.tick(1000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(attempts, 2);
  assert.equal((await other.convert(input)).ok, true);
});

test('手机断连和网关关闭都取消在途转换，拒绝透传中止原因', async t => {
  for (const shutdown of [false, true]) {
    let stopped = false;
    const f = await fixture(t, (args, signal) => {
      if (args[0] === 'rm') return 0;
      signal.addEventListener('abort', () => { stopped = true; });
      return new Promise(() => {});
    });
    const connection = new AbortController();
    f.client.connectionSignal = connection.signal;
    const pending = f.request();
    if (shutdown) await f.home.close();
    else connection.abort(new Error('private reason'));
    const { error } = await pending;
    assert.equal(error.code, 'FORBIDDEN');
    assert.doesNotMatch(error.message, /private/);
    assert.equal(stopped, true);
    assert.deepEqual(f.calls[1], ['rm', '--force', nameOf(f.calls[0])]);
  }
});

test('启动清理仅查询转换标签，跳过当前进程在用容器，列表失败不执行删除', async () => {
  const calls = [], finish = Promise.withResolvers();
  const first = '1'.repeat(64), second = '2'.repeat(64), running = '3'.repeat(64);
  let status = 0;
  const files = new FileConverter({ runner(args, _signal, _bytes, write) {
    calls.push(args);
    if (args[0] === 'run') {
      write(pdf);
      return finish.promise;
    }
    if (args[0] === 'ps') {
      write(Buffer.from(first + ' vivic-convert-'));
      write(Buffer.from('old1\n--all\n' + running + ' ' + nameOf(calls[0]) + '\n' + second + ' vivic-convert-old2\n'));
      return status;
    }
    return 0;
  } });
  const pending = files.convert(input);
  try {
    assert.equal(await files.cleanupStale(), true);
    const list = ['ps', '-a', '--filter', 'label=vivic.convert=1', '--no-trunc', '--format', '{{.ID}} {{.Names}}'];
    assert.deepEqual(calls.slice(1), [list, ['rm', '--force', first], ['rm', '--force', second]]);
    status = 1;
    assert.equal(await files.cleanupStale(), false);
    assert.deepEqual(calls.slice(4), [list]);
  } finally {
    finish.resolve(0);
    await pending;
  }
});

test('Docker 客户端意外终止也须强制移除容器，网关关闭等待清理结束', async t => {
  const removing = Promise.withResolvers(), finish = Promise.withResolvers();
  const f = await fixture(t, args => {
    if (args[0] === 'run') return null;
    removing.resolve();
    return finish.promise;
  });
  const pending = f.request();
  await removing.promise;
  let closed = false;
  const closing = f.home.close().then(() => { closed = true; });
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(closed, false);
    assert.deepEqual(f.calls[1], ['rm', '--force', nameOf(f.calls[0])]);
  } finally { finish.resolve(0); }
  await closing;
  assert.equal((await pending).error.code, 'FORBIDDEN');
});

test('按 PATH、Homebrew、系统本地目录顺序查找可执行 Docker，未找到时不启动其他进程', async t => {
  t.mock.property(process, 'env', { PATH: '/first:/second' });
  const available = new Set(['/second/docker', '/opt/homebrew/bin/docker', '/usr/local/bin/docker']);
  const calls = [];
  t.mock.method(fs, 'accessSync', (file, mode) => {
    if (mode !== fs.constants.X_OK || !available.has(file)) throw new Error('unavailable');
  });
  t.mock.method(fs, 'statSync', () => ({ isFile: () => true }));
  t.mock.method(childProcess, 'spawn', file => {
    calls.push(file);
    throw new Error('offline');
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const files = new FileConverter();
  for (const path of available) {
    assert.equal(await files.cleanupStale(), false);
    assert.equal(calls.at(-1), path);
    available.delete(path);
  }
  await assert.rejects(files.convert(input), { code: 'UNAVAILABLE' });
  assert.equal(calls.length, 3);
});

test('Docker 不存在、镜像缺失、容器失败及内层超时均不透传报错或降级执行', async t => {
  let status;
  const f = await fixture(t, () => {
    if (status === undefined) throw Object.assign(new Error('private-path'), { code: 'ENOENT' });
    return status;
  });
  for (const [exit, code] of [[undefined, 'UNAVAILABLE'], [125, 'UNAVAILABLE'], [127, 'UNAVAILABLE'],
    [1, 'CONVERT_FAILED'], [124, 'TIMEOUT'], [137, 'TIMEOUT']]) {
    status = exit;
    const { error } = await f.request();
    assert.equal(error.code, code);
    if (code === 'UNAVAILABLE') assert.match(error.message, /Docker.*镜像/);
    assert.doesNotMatch(error.message, /private-path/);
  }
});

// Run real pipes and observe the child exit signal. Replace only the Docker
// executable, so these tests never contact a daemon or execute the entry script.
test('实际子进程收齐二进制 stdin 和 EOF、隔离 stderr，溢出收到 SIGKILL 并执行 rm', async t => {
  const launch = childProcess.spawn, calls = [];
  const bin = '/custom path/docker';
  t.mock.property(process, 'env', { ...process.env, VIVIC_DOCKER_BIN: bin });
  let program;
  const mock = t.mock.method(childProcess, 'spawn', (file, args, options) => {
    const child = launch(process.execPath, ['-e', args[0] === 'rm' ? 'process.exit(0)' : program], options);
    const exit = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })));
    calls.push({ file, args, options, exit });
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  const converter = new FileConverter({ timeoutMs: 5000 });
  program = "process.stderr.write('private path'); process.stdin.pipe(process.stdout)";
  const dataBase64 = Buffer.concat([pdf, Buffer.alloc(512 * 1024, 0xfe)]).toString('base64');
  const result = await converter.convert({ ...input, dataBase64 });
  assert.ok(result.dataBase64 === dataBase64);
  assert.equal(calls[0].file, bin);
  assert.equal(calls[0].options.shell, false);
  program = "process.stderr.write('error during connect: private-path'); process.exitCode = 1";
  await assert.rejects(converter.convert({ ...input, dataBase64 }), error =>
    error.code === 'UNAVAILABLE' && !error.message.includes('private'));
  program = "process.stdout.write(Buffer.alloc(10485761)); setInterval(() => {}, 1000)";
  await assert.rejects(converter.convert(input), { code: 'TOO_LARGE' });
  assert.deepEqual(await calls[2].exit, { code: null, signal: 'SIGKILL' });
  assert.deepEqual(calls[3].args, ['rm', '--force', nameOf(calls[2].args)]);
  assert.equal(calls[3].file, bin);
});

// Exercise the exact embedded Python via the standard library. Only fixed test
// data is used. Stub filesystem and office modules before calling the entry point.
async function scriptFor(ext, target) {
  let script;
  await new FileConverter({ runner(...args) {
    script = scriptOf(args[0]);
    return output(...args);
  } }).convert({ ...input, filename: '文档.' + ext, targetFormat: target });
  return script;
}

const stubs = String.raw`
from io import BytesIO
from types import SimpleNamespace as Obj
os.geteuid = lambda: 1000
files = {}
calls = []
Path.mkdir = lambda self, parents=False, exist_ok=False: None
Path.write_bytes = lambda self, data: files.update({str(self): data})
Path.write_text = lambda self, text, encoding: self.write_bytes(text.encode(encoding))
Path.open = lambda self, mode: BytesIO(files[str(self)])

def fake_office(args, **options):
    assert args[:6] == ["/usr/bin/soffice", "--headless", "--nologo", "--nofirststartwizard",
                        "-env:UserInstallation=file:///tmp/lo", "--convert-to"]
    assert args[7:9] == ["--outdir", "/tmp"] and len(args) == 10
    assert options == dict(check=True, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    kind, source = args[6], args[-1]
    result = "/tmp/in." + kind.split(":")[0]
    assert result not in files and source in files
    calls.append((source, kind))
    files[result] = b"normalized"

subprocess.run = fake_office
`;

async function runScript(ext, target, setup, data = '样本') {
  const script = await scriptFor(ext, target);
  const main = 'if __name__ == "__main__":';
  assert.ok(script.includes(main));
  const testCode = script.replace(main, () => stubs + setup + '\n' + main);
  return execFileSync('python3', ['-I', '-B', '-S', '-c', testCode, ext, target], { input: data, encoding: 'utf8' });
}

test('镜像误配置为 root 时拒绝处理任何输入', async () => {
  await assert.rejects(runScript('txt', 'txt', 'os.geteuid = lambda: 0'), { status: 126, stdout: '' });
});

test('表格三种格式强制重算公式并按 Calc HTML 显示值提取，跳过目录与批注、;;; 隐藏值置空并保留格式', async () => {
  const setup = String.raw`
def export_calc(args, **options):
    fake_office(args, **options)
    xcu = files["/tmp/lo/user/registrymodifications.xcu"].decode("utf-8")
    assert "OOXMLRecalcMode" in xcu and "ODFRecalcMode" in xcu and "<value>0</value>" in xcu
    ext = sys.argv[1]
    assert calls == [("/tmp/in." + ext, "html")] and files["/tmp/in." + ext] == b"=B1*C1"
    files["/tmp/in.html"] = (
        '<html><head><style>td{color:red}</style></head><body>'
        '<p><center><h1>Overview</h1><a href="#table0">报价</a></center></p>'
        '<a name="table0"><h1>Sheet 1: <em>报价</em></h1></a>'
        '<table><tr><td>360<comment>内部备注</comment></td><td><br></td><td>15%</td><td>000007</td></tr>'
        '<tr><td>多行<br>说明</td><td>2026-02-03</td><td></td><td></td></tr></table>'
        '</body></html>'
    ).encode("utf-8")

subprocess.run = export_calc
`;
  for (const ext of ['xlsx', 'xls', 'ods']) {
    assert.equal(await runScript(ext, 'txt', setup, '=B1*C1'),
      '报价\n360\t\t15%\t000007\n多行 说明\t2026-02-03\t\t\n');
  }
});

test('隐藏幻灯片、隐藏形状与隐藏分组全部跳过，提取可见文本、表格、组合形状及图表系列值', async () => {
  const setup = String.raw`
def el(hidden=None):
    return Obj(xpath=lambda _: [hidden] if hidden else [])

def presentation(source):
    ext = sys.argv[1]
    assert source == "/tmp/in.pptx"
    assert calls == ([] if ext == "pptx" else [("/tmp/in." + ext, "pptx")])
    title = Obj(has_text_frame=True, text_frame=Obj(text="季度收入"))
    series = [Obj(name=n, values=v, _element=Obj(xpath=lambda _: [])) for n, v in [("一部",[0, 7]), ("二部",[None, 9])]]
    plot = Obj(categories=Obj(flattened_labels=[("北区", "甲"), ("南区", "乙")]), series=series)
    chart = Obj(_element=el(), has_chart=True, chart=Obj(has_title=True, chart_title=title, plots=[plot]))
    table = Obj(_element=el(), has_chart=False, has_text_frame=False, has_table=True,
                table=Obj(rows=[Obj(cells=[Obj(text="品名"), Obj(text="单价")])]))
    hidden_text = Obj(_element=el("1"), has_chart=False, has_text_frame=True, text="隐藏形状底价")
    hidden_group = Obj(_element=el("true"), has_chart=False, has_text_frame=False, has_table=False,
                       shapes=[Obj(_element=el(), has_chart=False, has_text_frame=True, text="隐藏组内底价")])
    group = Obj(_element=el(), has_chart=False, has_text_frame=False, has_table=False, shapes=[chart, table, hidden_text])
    text = Obj(_element=el(), has_chart=False, has_text_frame=True, text="报价说明")
    private = Obj(_element=el(), has_chart=False, has_text_frame=True, text="谈判底价")
    hidden = [Obj(_element={"show": flag}, shapes=[private, group]) for flag in ("0", "false", "off")]
    return Obj(slides=hidden + [Obj(_element={}, shapes=[text, hidden_text, hidden_group]), Obj(_element={"show":"1"}, shapes=[group])])

sys.modules["pptx"] = Obj(Presentation=presentation)
`;
  for (const ext of ['pptx', 'ppt', 'odp']) {
    assert.equal(await runScript(ext, 'txt', setup),
      '报价说明\n季度收入\n北区 / 甲\t南区 / 乙\n一部\t0\t7\n二部\t\t9\n品名\t单价\n');
  }
});

test('中文 CSV 与 TXT 优先 UTF-8 并去除 BOM，解码失败回退 GB18030', async () => {
  for (const ext of ['csv', 'txt']) {
    for (const data of [Buffer.from('\ufeff中文,000007\r\n'), Buffer.from('中文,000007\r\n'),
      Buffer.from('d6d0cec42c3030303030370d0a', 'hex')]) {
      const text = await runScript(ext, 'txt', '', data);
      assert.equal(text, '中文,000007\r\n');
    }
  }
});

test('Writer 只导出 UTF8，进度消息不混入结果，字节流保留一个溢出字节供宿主判定', async () => {
  const setup = String.raw`
def export(args, **options):
    fake_office(args, **options)
    assert calls == [("/tmp/in." + sys.argv[1], "txt:Text (encoded):UTF8")]
    files["/tmp/in.txt"] = "转换结果".encode("utf-8")
subprocess.run = export
`;
  for (const ext of ['docx', 'doc', 'rtf', 'odt']) assert.equal(await runScript(ext, 'txt', setup), '转换结果');
  const script = await scriptFor('docx', 'pdf');
  assert.ok(script.includes('stream.read(' + (limit + 1) + ')'));
});

test('Markdown 转 PDF 仅重建无属性安全标签，文本也移除危险内容和外链', async () => {
  const setup = String.raw`
def render(text, extensions):
    assert text == "样本" and extensions == ["tables", "fenced_code"]
    return ('<h1 onclick="bad()">标题</h1><ScRipt>bad()</ScRipt><style>url(bad)</style>'
            '<iframe src="file:///secret"><b>bad</b></iframe><svg><script>bad()</script></svg>'
            '<embed src="file:///secret"><img src="https://example.org/a">'
            '<p style="background:url(bad)"><a href="javascript:bad()">说明</a>'
            '<strong>示例</strong>&lt;img&gt;&amp;</p>')

def export(args, **options):
    fake_office(args, **options)
    assert calls == [("/tmp/in.html", "pdf")]
    files["/tmp/in.pdf"] = files["/tmp/in.html"]

sys.modules["markdown"] = Obj(markdown=render)
subprocess.run = export
`;
  assert.equal(await runScript('md', 'pdf', setup),
    '<!doctype html><html><head><meta charset="UTF-8"></head><body><h1>标题</h1>' +
    '<p>说明<strong>示例</strong>&lt;img&gt;&amp;</p></body></html>');
  assert.equal(await runScript('md', 'txt', setup), '标题\n说明示例<img>&');
});
