import { isUtf8 } from 'node:buffer';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { accessSync, constants, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { fields, forbidden, HomeError, invalid } from './protocol.js';

// Leave room for base64 and the RPC envelope in a 16 MiB relay frame.
const inputLimit = 10 * 1024 * 1024;
const outputLimit = 10 * 1024 * 1024;
const extensions = new Set(['docx', 'pptx', 'xlsx', 'doc', 'ppt', 'xls', 'md', 'txt', 'csv', 'rtf', 'odt', 'ods', 'odp']);
const label = 'vivic.convert=1';
const active = new Set();

function parseInput(p) {
  fields(p, ['filename', 'mimeType', 'dataBase64', 'targetFormat']);
  const { filename, mimeType, dataBase64, targetFormat } = p;
  if (targetFormat !== 'pdf' && targetFormat !== 'txt') invalid();
  if (typeof filename !== 'string' || filename.length > 4096 ||
      (mimeType !== undefined && (typeof mimeType !== 'string' || !mimeType.trim() || /\p{Cc}/u.test(mimeType)))) invalid();
  const leaf = filename.normalize('NFKC').split(/[\\/]/).at(-1).replace(/[\p{Cc}\p{Cf}<>:"|?*]/gu, '').trim();
  const dot = leaf.lastIndexOf('.');
  const ext = leaf.slice(dot + 1).toLowerCase();
  if (dot < 1 || !extensions.has(ext)) invalid();
  const stem = leaf.slice(0, dot).replace(/\.{2,}/g, '.').replace(/^[.\s]+/u, '').slice(0, 80)
    .toWellFormed().replace(/[.\s]+$/u, '');
  if (!stem) invalid();

  if (typeof dataBase64 !== 'string' || !dataBase64 || dataBase64.length % 4 !== 0) invalid();
  const bytes = dataBase64.length <= 4 * Math.ceil(inputLimit / 3) ? Buffer.from(dataBase64, 'base64') : null;
  if (!bytes || bytes.length > inputLimit) throw new HomeError('INVALID_REQUEST', '输入文件超过 10 MiB');
  if (!bytes.length || bytes.toString('base64') !== dataBase64) invalid();
  return { ext, stem, bytes, targetFormat };
}

// This code runs only inside the image. Rebuild markup from a positive list:
// no input attributes, URL-bearing tags, styles or raw HTML reach LibreOffice.
const cleanHtml = String.raw`
from html import escape
from html.parser import HTMLParser

class CleanHTML(HTMLParser):
    allowed = set("p h1 h2 h3 h4 h5 h6 strong em b i ul ol li pre code blockquote br hr table thead tbody tr th td".split())
    blocked = set("script style iframe object svg math template noscript head".split())
    def __init__(self, plain):
        super().__init__()
        self.plain, self.parts, self.skip = plain, [], []
    def handle_starttag(self, tag, attrs):
        if tag in self.blocked:
            self.skip.append(tag)
        elif not self.skip and tag in self.allowed:
            if not self.plain:
                self.parts.append("<" + tag + ">")
            elif tag in ("br", "hr"):
                self.parts.append("\n")
    def handle_endtag(self, tag):
        if self.skip:
            if tag == self.skip[-1]:
                self.skip.pop()
        elif tag in self.allowed:
            if not self.plain:
                self.parts.append("</" + tag + ">")
            elif tag in ("th", "td"):
                self.parts.append("\t")
            elif tag not in ("strong", "em", "b", "i", "code", "br", "hr"):
                self.parts.append("\n")
    def handle_data(self, data):
        if not self.skip:
            self.parts.append(data if self.plain else escape(data))
`;

// Only the isolated interpreter sees the document. Keep LibreOffice's progress
// messages off the pipe carrying the result, and never reuse its input as output.
const entryScript = cleanHtml + String.raw`
import os, subprocess, sys
from pathlib import Path

CALC_RECALC_XCU = """<?xml version="1.0" encoding="UTF-8"?>
<oor:items xmlns:oor="http://openoffice.org/2001/registry" xmlns:xs="http://www.w3.org/2001/XMLSchema">
  <item oor:path="/org.openoffice.Office.Calc/Formula/Load">
    <prop oor:name="OOXMLRecalcMode" oor:op="fuse"><value>0</value></prop>
  </item>
  <item oor:path="/org.openoffice.Office.Calc/Formula/Load">
    <prop oor:name="ODFRecalcMode" oor:op="fuse"><value>0</value></prop>
  </item>
</oor:items>
"""

def office(source, kind):
    lo_user = Path("/tmp/lo/user")
    lo_user.mkdir(parents=True, exist_ok=True)
    (lo_user / "registrymodifications.xcu").write_text(CALC_RECALC_XCU, encoding="utf-8")
    subprocess.run(["/usr/bin/soffice", "--headless", "--nologo", "--nofirststartwizard",
                    "-env:UserInstallation=file:///tmp/lo", "--convert-to", kind,
                    "--outdir", "/tmp", str(source)], check=True, stdin=subprocess.DEVNULL,
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    return Path("/tmp/in." + kind.split(":")[0])

class CalcHTML(HTMLParser):
    skipped = set("head style script comment".split())
    def __init__(self):
        super().__init__()
        self.skip, self.lines, self.row, self.cell = [], [], None, None
        self.table_anchor, self.in_h1, self.in_em, self.sheet_title = False, False, False, []
    def handle_starttag(self, tag, attrs):
        if tag in self.skipped:
            self.skip.append(tag)
            return
        if self.skip:
            return
        if tag == "a":
            name = dict(attrs).get("name", "")
            if name.startswith("table"):
                self.table_anchor = True
        elif tag == "h1" and self.table_anchor:
            self.in_h1 = True
        elif tag == "em" and self.in_h1:
            self.in_em, self.sheet_title = True, []
        elif tag == "tr":
            self.row = []
        elif tag in ("td", "th") and self.row is not None:
            self.cell = []
        elif tag == "br" and self.cell is not None:
            self.cell.append("\n")
    def handle_endtag(self, tag):
        if self.skip:
            if tag == self.skip[-1]:
                self.skip.pop()
            return
        if tag == "em" and self.in_em:
            self.in_em = False
            title = "".join(self.sheet_title).strip()
            if title:
                self.lines.append(title)
        elif tag == "h1" and self.in_h1:
            self.in_h1 = False
        elif tag == "a" and self.table_anchor:
            self.table_anchor = False
        elif tag in ("td", "th") and self.cell is not None:
            parts = [p.strip() for p in "".join(self.cell).split("\n")]
            text = " ".join(p for p in parts if p)
            self.row.append(text)
            self.cell = None
        elif tag == "tr" and self.row is not None:
            self.lines.append("\t".join(self.row))
            self.row = None
    def handle_data(self, data):
        if self.skip:
            return
        if self.in_em:
            self.sheet_title.append(data)
        elif self.cell is not None:
            self.cell.append(data)

def sheets(source):
    html_path = office(source, "html")
    parser = CalcHTML()
    with html_path.open("rb") as stream:
        parser.feed(stream.read().decode("utf-8", errors="replace"))
    parser.close()
    sys.stdout.write("\n".join(parser.lines) + ("\n" if parser.lines else ""))

def chart_text(chart):
    if chart.has_title:
        title = chart.chart_title
        if title.has_text_frame:
            print(title.text_frame.text)
        else:
            print("".join(title._element.xpath("./c:tx//c:v/text()")))
    for plot in chart.plots:
        categories = plot.categories.flattened_labels
        if categories:
            print("\t".join(" / ".join(levels) for levels in categories))
        for series in plot.series:
            name = series.name or "".join(series._element.xpath("./c:tx/c:v/text()"))
            xs = series._element.xpath("./c:xVal//c:pt/c:v/text()")
            if xs:
                print(name + " X", *xs, sep="\t")
            print(name, *("" if v is None else v for v in series.values), sep="\t")

def is_hidden(shape):
    el = getattr(shape, "_element", None)
    if el is None or not hasattr(el, "xpath"):
        return False
    vals = el.xpath(
        "./*[local-name()='nvSpPr' or local-name()='nvGrpSpPr' or local-name()='nvGraphicFramePr'"
        " or local-name()='nvPicPr' or local-name()='nvCxnSpPr']/*[local-name()='cNvPr']/@hidden"
    )
    return any(str(v).lower() in ("1", "true") for v in vals)

def slide_text(shapes):
    for shape in shapes:
        if is_hidden(shape):
            continue
        if shape.has_chart:
            chart_text(shape.chart)
        elif shape.has_text_frame:
            print(shape.text)
        elif shape.has_table:
            for row in shape.table.rows:
                print("\t".join(cell.text for cell in row.cells))
        elif hasattr(shape, "shapes"):
            slide_text(shape.shapes)

def slides(source):
    from pptx import Presentation
    if source.suffix != ".pptx":
        source = office(source, "pptx")
    for slide in Presentation(str(source)).slides:
        if slide._element.get("show", "1").lower() not in ("0", "false", "off"):
            slide_text(slide.shapes)

def convert(ext, target):
    data = sys.stdin.buffer.read()
    if target == "txt" and ext in ("txt", "csv"):
        try:
            text = data.decode("utf-8-sig")
        except UnicodeDecodeError:
            text = data.decode("gb18030")
        sys.stdout.write(text)
        return
    if ext == "md":
        import markdown
        parser = CleanHTML(target == "txt")
        parser.feed(markdown.markdown(data.decode("utf-8-sig"), extensions=["tables", "fenced_code"]))
        parser.close()
        body = "".join(parser.parts)
        if target == "txt":
            sys.stdout.write(body.strip())
            return
        source = Path("/tmp/in.html")
        page = '<!doctype html><html><head><meta charset="UTF-8"></head><body>' + body + '</body></html>'
        source.write_text(page, encoding="utf-8")
    else:
        source = Path("/tmp/in." + ext)
        source.write_bytes(data)
    if target == "txt" and ext in ("xlsx", "xls", "ods"):
        return sheets(source)
    if target == "txt" and ext in ("pptx", "ppt", "odp"):
        return slides(source)
    result = office(source, "pdf" if target == "pdf" else "txt:Text (encoded):UTF8")
    with result.open("rb") as stream:
        sys.stdout.buffer.write(stream.read(${outputLimit + 1}))

if __name__ == "__main__":
    # Refuse to process input if a replacement image lost its sandbox user.
    if os.geteuid() == 0:
        sys.exit(126)
    sys.stdout.reconfigure(encoding="utf-8")
    convert(*sys.argv[1:])
`;

function dockerBinary() {
  if (process.env.VIVIC_DOCKER_BIN) return process.env.VIVIC_DOCKER_BIN;
  const dirs = (process.env.PATH ?? '').split(delimiter).filter(isAbsolute);
  for (const dir of [...dirs, '/opt/homebrew/bin', '/usr/local/bin', join(homedir(), '.local/bin')]) {
    const bin = join(dir, 'docker');
    try {
      accessSync(bin, constants.X_OK);
      if (statSync(bin).isFile()) return bin;
    } catch { /* launchd often omits the directory containing Docker. */ }
  }
  throw unavailable();
}

function docker(args, signal, input, onData) {
  return new Promise(resolve => {
    const child = spawn(dockerBinary(), args, {
      stdio: ['pipe', 'pipe', 'pipe'], shell: false, signal, killSignal: 'SIGKILL',
    });
    let prefix = '', ioError = false, spawnError = false;
    // A failed daemon connection can also close stdin while we're writing it.
    const onError = () => { ioError = true; };
    child.once('error', () => { spawnError = true; });
    child.stdin.on('error', onError);
    child.stdout.on('error', onError);
    child.stderr.on('error', onError);
    child.stdout.on('data', onData);
    child.stderr.on('data', chunk => {
      if (prefix.length < 2048) prefix += chunk.toString('utf8', 0, 2048 - prefix.length);
    });
    child.once('close', code => {
      // Some clients exit 1 for socket errors. Do not expose any stderr.
      if (args[0] === 'rm' && /no such container:/i.test(prefix)) return resolve(0);
      const unavailable = /docker (?:api|daemon)|error (?:during connect|response from daemon)|no such image|docker\.sock/i.test(prefix);
      if (spawnError || (code && unavailable)) return resolve(125);
      resolve(ioError && code === 0 ? 1 : code);
    });
    child.stdin.end(input);
  });
}

function failed() {
  return new HomeError('CONVERT_FAILED', '文件转换失败，请检查文件内容');
}

function unavailable() {
  return new HomeError('UNAVAILABLE', 'Docker 不可用或缺少 vivic-sandbox:trixie-slim 转换镜像');
}

async function runDocker(runner, args, signal, input, onData = () => {}) {
  signal.throwIfAborted();
  const stopped = Promise.withResolvers();
  const onAbort = () => stopped.resolve(null);
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    return await Promise.race([runner(args, signal, input, onData), stopped.promise]);
  } catch {
    return 125;
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

async function removeContainer(runner, name) {
  return await runDocker(runner, ['rm', '--force', name], AbortSignal.timeout(3000)) === 0;
}

// Keep the slot reserved if Docker was temporarily unreachable. Only a confirmed
// removal (including --rm winning the race) allows another sandbox to start.
async function releaseAfterRemoval(runner, name, retryMs = 1000) {
  if (await removeContainer(runner, name)) active.delete(name);
  else setTimeout(releaseAfterRemoval, retryMs, runner, name, Math.min(30_000, retryMs * 2)).unref();
}

async function runSandbox(runner, ext, target, bytes, controller, signal) {
  const name = 'vivic-convert-' + randomUUID();
  const args = ['run', '-i', '--rm', '--pull=never', '--label', label, '--name', name, '--network=none',
    '--read-only', '--ipc=none', '--cap-drop=ALL', '--security-opt=no-new-privileges', '--pids-limit=128',
    '--cpus=2', '--memory=768m', '--memory-swap=768m', '--tmpfs', '/tmp:rw,noexec,nosuid,size=128m',
    '--workdir', '/tmp', '-e', 'HOME=/tmp', '-e', 'LANG=C.UTF-8', 'vivic-sandbox:trixie-slim',
    'timeout', '-s', 'KILL', '40', '/opt/vivic-venv/bin/python3', '-I', '-c', entryScript, ext, target];
  const chunks = [];
  let length = 0, status;
  active.add(name);
  try {
    status = await runDocker(runner, args, signal, bytes, chunk => {
      if (signal.aborted) return;
      length += chunk.length;
      if (length > outputLimit) {
        controller.abort(new HomeError('TOO_LARGE', '转换结果超过 10 MiB'));
        return;
      }
      chunks.push(chunk);
    });
    signal.throwIfAborted();
    if ([125, 126, 127, null].includes(status)) throw unavailable();
    if (status === 124 || status === 137) throw new HomeError('TIMEOUT', '文件转换超时');
    if (status !== 0 || !length) throw failed();
    const result = Buffer.concat(chunks, length);
    if (target === 'txt' ? !isUtf8(result) : !result.subarray(0, 5).equals(Buffer.from('%PDF-'))) throw failed();
    return result;
  } finally {
    // A CLI killed independently of our abort signal also leaves the daemon running.
    if (signal.aborted || status === null) await releaseAfterRemoval(runner, name);
    else active.delete(name);
  }
}

export class FileConverter {
  #shutdown = new AbortController();
  #pending = new Set();

  constructor({ runner = docker, timeoutMs = 45_000 } = {}) {
    this.runner = runner;
    this.timeoutMs = timeoutMs;
  }

  async cleanupStale() {
    // Remove by immutable ID. A name may have been reused since the listing.
    const args = ['ps', '-a', '--filter', 'label=' + label, '--no-trunc', '--format', '{{.ID}} {{.Names}}'];
    let listing = '';
    const status = await runDocker(this.runner, args, AbortSignal.timeout(3000), undefined, chunk => {
      if (listing.length <= 64 * 1024) listing += chunk.toString('utf8');
    });
    if (status !== 0 || listing.length > 64 * 1024) return false;
    let cleaned = true;
    for (const line of listing.trim().split('\n')) {
      const match = /^([0-9a-f]{64}) (\S+)$/.exec(line);
      if (!match || active.has(match[2])) continue;
      if (!await removeContainer(this.runner, match[1])) cleaned = false;
    }
    return cleaned;
  }

  async close() {
    this.#shutdown.abort();
    await Promise.allSettled(this.#pending);
  }

  async convert(params, connectionSignal) {
    if (this.#shutdown.signal.aborted || connectionSignal?.aborted) forbidden();
    if (active.size >= 1) throw new HomeError('BUSY', '已有文件正在转换，请稍后重试');
    const { ext, stem, bytes, targetFormat } = parseInput(params);
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, this.#shutdown.signal, ...(connectionSignal ? [connectionSignal] : [])]);
    const timer = setTimeout(() => controller.abort(new HomeError('TIMEOUT', '文件转换超时')), this.timeoutMs);
    const job = runSandbox(this.runner, ext, targetFormat, bytes, controller, signal);
    this.#pending.add(job);
    try {
      const result = await job;
      signal.throwIfAborted();
      return { ok: true, filename: stem + '.' + targetFormat,
        mimeType: targetFormat === 'pdf' ? 'application/pdf' : 'text/plain; charset=utf-8',
        dataBase64: result.toString('base64'), sizeBytes: result.length };
    } catch (error) {
      if (signal.aborted && signal.reason !== controller.signal.reason) forbidden();
      if (error instanceof HomeError) throw error;
      throw failed();
    } finally {
      clearTimeout(timer);
      this.#pending.delete(job);
    }
  }
}
