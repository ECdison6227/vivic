import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { join } from 'node:path';
import test from 'node:test';

const root = join(import.meta.dirname, 'fixtures');
const mac = /(?<![\da-f])(?:[\da-f]{2}[:-]){5}[\da-f]{2}(?![\da-f])|(?<![\da-f.])(?:[\da-f]{4}\.){2}[\da-f]{4}(?![\da-f.])|(?<![\da-f-])[\da-f]{12}(?![\da-f-])/gi;
const ipv4 = /(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?!\d)/g;
const ipv6 = /(?<![\w])(?:[\da-f]{1,4}:|::)[\da-f:.]*/gi;
const serialTitle = /^(?:序列号|serial number|serialNumber)$/iu;
const safeSerial = /^(?:EXAMPLE-SERIAL(?:-\d+)?|0+|未知|无法获取|不可用|unknown|unavailable|\[已隐藏设备标识\])$/iu;

function unsafeValue(raw) {
  const value = raw.normalize('NFKC');
  for (const [address] of value.matchAll(ipv4))
    if (isIP(address) === 4 && !address.startsWith('192.0.2.')) return 'IPv4';
  for (const [token] of value.matchAll(ipv6)) {
    const address = token.replace(/\.$/, '');
    if (isIP(address) === 6 && !/^2001:0?db8:/i.test(address)) return 'IPv6';
  }
  for (const [address] of value.matchAll(mac)) {
    const hex = address.replace(/[:.-]/g, '').toLowerCase();
    if (hex !== '000000000000' && !hex.startsWith('00005e0053')) return 'MAC';
  }
  // UUIDs in run/observation metadata have a different shape. Check both
  // compact and grouped telephony identifiers, including SIM-slot summaries.
  for (const [id] of value.matchAll(/(?<![\da-z-])(?:\d[ -]?){13,19}\d(?![\da-z-])/gi))
    if (!/^0+$/.test(id.replace(/[ -]/g, ''))) return 'IMEI / ICCID / MEID';
  for (const [id] of value.matchAll(/(?<![\da-f-])[\da-f]{14}(?![\da-f-])/gi))
    if (!/^0+$/.test(id)) return 'MEID';
  for (const [phone] of value.matchAll(/(?<!\d)(?:\+?86[ -]?)?1[3-9]\d[ -]?\d{4}[ -]?\d{4}(?!\d)|(?<![\d-])(?:\+?1[ -]?)?(?:\(\d{3}\)|[2-9]\d{2})[ -]?\d{3}[ -]?\d{4}(?![\d-])/g))
    if (!/^(?:1)?20255501\d\d$/.test(phone.replace(/\D/g, ''))) return '电话号码';
  for (const [phone] of value.matchAll(/\+[1-9](?:[ ()-]*\d){7,14}(?!\d)/g))
    if (!/^120255501\d\d$/.test(phone.replace(/\D/g, ''))) return '电话号码';
  const serial = /(?:序列号|serial number)\s*[:=]\s*(\S+)/iu.exec(value);
  if (serial && !safeSerial.test(serial[1])) return '序列号';
}

function scan(value, path, issues) {
  if (typeof value === 'string' || typeof value === 'number') {
    const kind = unsafeValue(String(value));
    if (kind) issues.push(path + ' (' + kind + ')');
  } else if (value && typeof value === 'object') {
    if (Array.isArray(value.nodes)) {
      for (const n of value.nodes) {
        if (![n.text,n.contentDescription].some(v => typeof v === 'string' && serialTitle.test(v))) continue;
        for (const v of [n, ...value.nodes.filter(other => n.parentRef && other.parentRef === n.parentRef && /:id\/summary$/.test(other.viewId))])
          for (const s of [v.text, v.contentDescription])
            if (s && !serialTitle.test(s) && !safeSerial.test(s)) issues.push(path + '.' + v.ref + ' (序列号)');
      }
    }
    for (const [key, item] of Object.entries(value)) {
      const privateKey = unsafeValue(key);
      if (privateKey) issues.push(path + ' (属性名包含标识)');
      if (key === 'node' && /^[a-f0-9]{64}$/i.test(item) && item !== 'a'.repeat(64)) issues.push(path + ' (设备指纹)');
      if (serialTitle.test(key) && typeof item === 'string' && !safeSerial.test(item)) issues.push(path + ' (序列号)');
      scan(item, path + '.' + (privateKey ? '<属性名>' : key), issues);
    }
  }
}

test('真机素材守卫能区分文档段、虚构标识和未替换的标识', () => {
  for (const s of ['192.0.2.15\n2001:db8::1','[2001:0db8:abcd::1]','00:00:5E:00:53:42','0000.5e00.5342',
    '00:00:00:00:00:00','000000000000000','0789a3e0-d86c-4d20-a579-e0e7fee43437','+1 (202) 555-0123'])
    assert.equal(unsafeValue(s), undefined);
  for (const s of ['10.0.2.15','IP:fe80::beef','::1','[fe80::a%wlan0]','::ffff:192.0.2.1','ab:cd:ef:12:34:56','aabc.de12.3456',
    '02-00-00-12-34-56','AABCDE123456','35-209900-176148-1','8901234567890123456','A1234BCD123456',
    '138 1234 5678','+44 7911 123456','Serial number: not-an-example']) assert.ok(unsafeValue(s));
});

test('test/fixtures 下所有 JSON 仅保留文档网络地址和虚构设备标识', async () => {
  const issues = [];
  for (const name of (await readdir(root, { recursive: true })).filter(n => n.toLowerCase().endsWith('.json')))
    scan(JSON.parse(await readFile(join(root, name), 'utf8')), name, issues);
  assert.equal(issues.length, 0, ['请将地址替换成文档段 192.0.2.x、2001:db8:: 或 00:00:5e:00:53:xx。IMEI 等用全零、序列号用 EXAMPLE-SERIAL，电话用 +1 202-555-01xx，设备指纹用 64 个 a。', ...issues].join('\n'));
});
