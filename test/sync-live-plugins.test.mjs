import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('..', import.meta.url));
const script = 'scripts/sync-live-plugins.sh';

test('同步只检查六个插件，拒绝未授权的改动，并按实际同步内容写清单', t => {
  const dir = mkdtempSync(join(tmpdir(), 'vivic-sync-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const source = join(dir,'source'), live = join(dir,'live'), target = join(live,'plugins');
  // Reuse the repository's existing commit, without creating a commit or using the network.
  execFileSync('git',['clone','--local','--shared','--quiet','--no-checkout',repo,source]);
  const git = (...args) => execFileSync('git',['-C',source,...args],{encoding:'utf8'}).trim();
  const names = ['space','voice','replies','relay','maps','home'];
  git('restore','--source=HEAD','--staged','--worktree','--',...names.map(name => 'plugins/'+name));
  mkdirSync(join(source,'scripts'));
  copyFileSync(join(repo,script),join(source,script));
  const run = (...args) => spawnSync('sh',[script,...args],{cwd:source,encoding:'utf8',
    env:{...process.env,VIVIC_LIVE_DIR:live}});
  const success = (...args) => { const res = run(...args); assert.equal(res.status,0,res.stderr); };
  const manifest = () => JSON.parse(readFileSync(join(target,'.vivic-release-manifest.json'),'utf8'));
  const sha = git('rev-parse','HEAD');
  const readme = 'plugins/home/README.md';
  const original = readFileSync(join(source,readme),'utf8');
  appendFileSync(join(source,'.git/info/exclude'),'\n/plugins/home/local-test.secret\n');
  writeFileSync(join(source,'plugins/home/local-test.secret'),'ignored');

  success('--dry-run');
  assert.equal(existsSync(live),false);
  success('--allow-dirty'); // The flag alone must not mark a clean source as dirty.
  assert.deepEqual(manifest().plugins,names);
  assert.equal(manifest().commit,sha);
  assert.equal(manifest().dirty,false);
  assert.ok(Number.isFinite(Date.parse(manifest().syncedAt)));
  assert.equal(readFileSync(join(live,readme),'utf8'),original);
  assert.equal(existsSync(join(target,'home/local-test.secret')),false);

  const cleanManifest = manifest();
  function rejected() {
    const res = run();
    assert.notEqual(res.status,0);
    assert.match(res.stderr,/请先提交.*--allow-dirty/);
    assert.deepEqual(manifest(),cleanManifest);
    assert.equal(readFileSync(join(live,readme),'utf8'),original);
  }
  const newFile = 'plugins/relay/new-file.txt';
  writeFileSync(join(source,newFile),'untracked');
  rejected();
  rmSync(join(source,newFile));
  appendFileSync(join(source,readme),'unstaged');
  rejected();
  git('add','--',readme);
  rejected();
  appendFileSync(join(source,readme),' plus worktree');
  writeFileSync(join(source,newFile),'untracked');
  for (const name of ['phone','migrate','unrelated']) mkdirSync(join(target,name));
  success('--dry-run','--allow-dirty');
  assert.deepEqual(manifest(),cleanManifest);
  assert.equal(existsSync(join(target,'phone')),true);
  success('--allow-dirty');
  assert.equal(manifest().commit,sha);
  assert.equal(manifest().dirty,true);
  assert.equal(readFileSync(join(live,readme),'utf8'),original+'unstaged plus worktree');
  assert.equal(readFileSync(join(live,newFile),'utf8'),'untracked');
  assert.equal(existsSync(join(target,'home/local-test.secret')),false);
  assert.deepEqual(['phone','migrate','unrelated'].map(name => existsSync(join(target,name))),[false,false,true]);
});
