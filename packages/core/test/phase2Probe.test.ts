import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, linkSync, rmSync, realpathSync } from 'node:fs';
import { join, dirname, basename } from 'node:path';
import { createFixture } from '../../../scripts/phase2-probe.mjs';
import { probe, syntheticBase } from '../src/phase2Probe.ts';

function fixture(t: import('node:test').TestContext, writer: string) {
  const {root, prompt} = createFixture(writer);
  t.after(() => {
    assert.equal(dirname(root), syntheticBase());
    assert.match(basename(root), /^agentbay-probe-[a-f0-9]{32}$/);
    assert.equal(realpathSync.native(root), root);
    rmSync(root, {recursive:true});
  });
  function invoke(client: string, ...args: string[]) {
    const r = spawnSync(process.execPath, ['./phase2Probe.mts', ...args],
      {cwd:join(root,client), encoding:'utf8', timeout:10000});
    assert.ok(r.status === 0 || r.status === 1, r.stderr);
    return JSON.parse(r.status ? r.stderr : r.stdout);
  }
  return {root, invoke, marker:prompt.slice(-35)};
}

for (const [writer, reader] of [['codex','workbuddy'],['workbuddy','codex']]) {
  test('CLI only: ' + writer + ' -> ' + reader, t => {
    const {root, invoke, marker} = fixture(t,writer);
    assert.deepEqual(invoke(writer,'list').tools,['write','read']);
    assert.equal(invoke(reader,'read','盘点表').error,'missing');
    const args = ['write','盘点表', marker,'B','手机验收'];
    const receipt = invoke(writer,...args);
    assert.equal(receipt.op,'write');
    assert.equal(existsSync(join(root,'handoff.json')),false);
    const content = readFileSync(join(root,'handoff.md'),'utf8');
    assert.ok(content.startsWith('# 甲项目 · 盘点表\n'));
    assert.ok(content.includes('- 来源：' + writer + '\n- 状态：有效\n'));
    assert.equal(invoke(reader,...args).error,'already-written');
    for (const client of [writer,reader]) {
      const result = invoke(client,'read','盘点表');
      assert.equal(result.client,client);
      assert.equal(result.op,'read');
      assert.deepEqual(result.record,{client:writer,work:'盘点表',marker,adopted:'B',pending:'手机验收',status:'有效'});
      assert.equal(result.sha256,receipt.sha256);
      assert.equal(result.sha256,createHash('sha256').update(content).digest('hex'));
    }
    for (const [file, hash] of Object.entries(JSON.parse(readFileSync(join(root,'initial.json'),'utf8')))) {
      assert.equal(createHash('sha256').update(readFileSync(join(root,file))).digest('hex'),hash);
    }
  });
}

test('both clients follow Markdown edits and ignore legacy JSON even after withdrawal', t => {
  const {root, invoke, marker} = fixture(t,'workbuddy');
  const file = join(root,'handoff.md');
  const receipt = invoke('workbuddy','write','盘点表',marker,'B','手机验收');
  writeFileSync(join(root,'handoff.json'),JSON.stringify(receipt.record));
  const edited = '\uFEFF' + readFileSync(file,'utf8').replace('版本：B','版本：F')
    .replace('手机验收','复核差异').replaceAll('\n','\r\n');
  writeFileSync(file,edited);
  for (const client of ['codex','workbuddy']) {
    const read = invoke(client,'read','盘点表');
    assert.deepEqual(read.record,{...receipt.record,adopted:'F',pending:'复核差异'});
    assert.equal(read.sha256,createHash('sha256').update(edited).digest('hex'));
  }
  writeFileSync(file,edited.replace('状态：有效','状态：已撤销'));
  for (const client of ['codex','workbuddy']) {
    assert.deepEqual(invoke(client,'read','盘点表'),{error:'withdrawn'});
  }
  rmSync(file);
  assert.equal(invoke('codex','read','盘点表').error,'missing');
});

test('malformed, ambiguous and unrecognized Markdown cannot become active records', t => {
  const {root, invoke, marker} = fixture(t,'codex');
  invoke('codex','write','盘点表',marker,'B','手机验收');
  const file = join(root,'handoff.md');
  const md = readFileSync(file,'utf8');
  for (const invalid of [md + '- 采用版本：C\n',md.replace('有效','待确认'),
    md.replace('来源：codex','来源：未知'),md.replace('甲项目','乙项目'),md.split('- 待办')[0]]) {
    writeFileSync(file,invalid);
    assert.deepEqual(invoke('workbuddy','read','盘点表'),{error:'rejected'});
  }
});

test('reject unrelated work, extra paths, maintenance, invalid data and linked records', t => {
  const {root, invoke, marker} = fixture(t,'codex');
  for (const args of [['read','培训'],['read','盘点表','../multi'],['write','盘点表','bad','B','手机验收'],
    ['rebuild_archive_index'],['clean'],['migrate']]) {
    assert.equal(invoke('codex',...args).error,'rejected');
  }
  const file = join(root,'handoff.md');
  invoke('codex','write','盘点表',marker,'Z','复核');
  assert.equal(invoke('workbuddy','read','盘点表').record.adopted,'Z');
  linkSync(file,join(root,'link'));
  assert.equal(invoke('workbuddy','read','盘点表').error,'rejected');
});

test('Windows drive case works for CLI and direct calls without folding directory names',
  {skip: process.platform !== 'win32'}, t => {
    const {root, marker} = fixture(t, 'workbuddy');
    const lower = root[0].toLowerCase() + root.slice(1);
    const upper = root[0].toUpperCase() + root.slice(1);
    const write = spawnSync(process.execPath, [join(lower, 'workbuddy', 'phase2Probe.mts'),
      'write', '盘点表', marker, 'B', '手机验收'], {encoding:'utf8', timeout:10000});
    assert.equal(write.status, 0, write.stderr);
    const receipt = JSON.parse(write.stdout);
    assert.equal(receipt.record.marker, marker);
    for (const path of [lower, upper]) {
      const result = probe(join(path, 'codex'), ['read', '盘点表']);
      assert.equal(result.sha256, receipt.sha256);
      assert.equal(result.record.marker, marker);
    }
    assert.throws(() => probe(join(lower, 'Codex'), ['list']), /not-a-fixture/);
  });

test('invalid fixture sentinel blocks both tools', t => {
  const {root, invoke, marker} = fixture(t,'codex');
  writeFileSync(join(root,'fixture.id'),'other');
  assert.equal(invoke('codex','write','盘点表',marker,'B','手机验收').error,'rejected');
  assert.equal(invoke('workbuddy','read','盘点表').error,'rejected');
});

test('artifact verification uses bytes, never substitutes C or rewrites the baseline', t => {
  const {root, invoke, marker} = fixture(t,'workbuddy');
  const file = join(root,'codex','甲','盘点表-B.md');
  const original = readFileSync(file);
  const expected = createHash('sha256').update(original).digest('hex');
  const receipt = invoke('workbuddy','write','盘点表',marker,'B','手机验收');
  assert.deepEqual(receipt.artifact,{status:'verified',expected,sha256:expected});
  assert.notEqual(receipt.sha256,expected);
  const read = () => {
    const result = invoke('codex','read','盘点表');
    assert.equal(result.sha256,receipt.sha256);
    assert.equal(result.record.adopted,'B');
    return result.artifact;
  };
  assert.deepEqual(read(),receipt.artifact);
  const changed = Buffer.from([0xff,0,1]);
  writeFileSync(file,changed);
  assert.deepEqual(read(),{status:'changed',expected,sha256:createHash('sha256').update(changed).digest('hex')});
  rmSync(file);
  assert.deepEqual(read(),{status:'missing',expected});
  writeFileSync(file,original);
  assert.deepEqual(read(),receipt.artifact);
  linkSync(file,join(root,'alias'));
  assert.deepEqual(read(),{status:'unverified',expected});
});

test('no approval by later appearance or manual version switch', t => {
  const {root, invoke, marker} = fixture(t,'codex');
  const file = join(root,'codex','甲','盘点表-B.md');
  rmSync(file);
  assert.equal(invoke('codex','write','盘点表',marker,'B','复核').artifact.status,'missing');
  writeFileSync(file,'new');
  assert.equal(invoke('workbuddy','read','盘点表').artifact.status,'unverified');
  const md = join(root,'handoff.md');
  writeFileSync(md,readFileSync(md,'utf8').replace('版本：B','版本：C'));
  assert.equal(invoke('workbuddy','read','盘点表').artifact.status,'unverified');
});
