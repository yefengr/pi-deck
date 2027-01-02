import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { channelArguments, distributeCandidate, releasePlan } from '../channel-release.mjs';
import { execute } from '../lib/verify-runner.mjs';
import { currentController } from '../lib/channel-gate.mjs';
import { launchActivation } from '../lib/channel-remote.mjs';
import { proofScope, readProof, recordProof } from '../lib/channel-proof.mjs';
import { channelServer, prepareController, targetConfig } from '../lib/channel-ssh.mjs';

const scratch = t => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'air-release-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  return root;
};
const sha = '1'.repeat(40);
const base = '2'.repeat(40);
const head = '3'.repeat(40);
const params = ['publish', '--sha', sha, '--base', base, '--main', sha, '--head', head, '--pr', '42', '--run', '500', '--attempt', '1', '--legacy', 'legacy.html'];

test('手工发布默认 Preview，拒绝原仓 Stable、隐式生产、非规范代次和重复开关', () => {
  const publish = [...params, '--repo', 'yefengr/pi-deck', '--authorize', '--authorize-github'];
  assert.equal(channelArguments(publish).channel, 'preview');
  const verify = ['verify', '--sha', sha, '--base', base];
  assert.equal(channelArguments(verify).profile, 'scoped');
  assert.equal(channelArguments([...verify, '--full-macos']).profile, 'full-macos');
  assert.equal(channelArguments([...verify, '--reuse', '--pr', '42']).pr, '42');
  assert.throws(() => channelArguments([...verify, '--pr', '42']));
  assert.throws(() => channelArguments([...verify, '--reuse', '--pr', '0']));
  assert.throws(() => channelArguments([...publish, '--reuse']));
  assert.throws(() => channelArguments([...verify, '--full-macos', '--stable']));
  assert.throws(() => channelArguments([...publish, '--main-run', '42']));
  assert.throws(() => channelArguments([...publish, '--main-attempt', '1']));
  const supplement = channelArguments([...publish, '--main-run', '501', '--main-attempt', '2', '--require-full-macos']);
  assert.equal(supplement['main-run'], '501');
  assert.equal(supplement['require-full-macos'], true);
  for (const extra of [['--stable'], ['--authorize'], ['--promote', '1'], ['--force', 'pwa', '--initialize']]) {
    assert.throws(() => channelArguments([...publish, ...extra]));
  }
  assert.throws(() => channelArguments(publish.slice(0, -1)));
  assert.throws(() => channelArguments(['receipt', '--generation', '0']));
  assert.throws(() => channelArguments(publish.filter(arg => arg !== '--authorize')));
  assert.deepEqual(channelArguments(['candidates']), { action: 'candidates' });
  assert.throws(() => channelArguments([...verify, '--stable']));
  assert.throws(() => channelArguments([...publish, '--target', '1.0.0']));
  const future = ['publish', '--sha', head, '--main', sha, '--legacy', 'legacy.html', '--repo', 'yefengr/pi-air',
    '--authorize', '--authorize-github', '--stable', '--promote', '3'];
  assert.throws(() => channelArguments(future.slice(0, -2), 'yefengr/pi-air'));
  for (const extra of [['--runtime', '/tmp'], ['--bump', 'minor'], ['--force', 'pwa'], ['--initialize'], ['--pr', '1']]) {
    assert.throws(() => channelArguments([...future, ...extra], 'yefengr/pi-air'));
  }
  assert.equal(channelArguments([...future, '--target', '1.0.0'], 'yefengr/pi-air').target, '1.0.0');
  assert.throws(() => channelArguments(future));
  assert.equal(channelArguments(future, 'yefengr/pi-air').promoteGeneration, 3);
  const job = `job-${randomUUID()}`;
  assert.equal(channelArguments([...publish, '--resume', job]).resume, job);
  assert.deepEqual(channelArguments(['abandon', '--job', job, '--authorize']), { action: 'abandon', job });
  assert.throws(() => channelArguments(['abandon', '--job', job]));
  for (const id of ['job-../x', '-bad', `${job};`, `${job} `]) {
    assert.throws(() => channelArguments([...publish, '--resume', id]));
    assert.throws(() => channelArguments(['abandon', '--job', id, '--authorize']));
  }
  const pending = { job, status: 'reserved' };
  assert.throws(() => releasePlan({}, { pending }, {}, ''), /预约/);
  assert.throws(() => releasePlan({ resume: job }, {}, {}, ''), /预约/);
  assert.equal(channelArguments(['verify', '--sha', sha, '--base', base]).mode, 'fast');
});

test('弃发不依赖旧发布门禁，但控制端 HEAD 必须是当前真实 main', async () => {
  const repo = 'yefengr/pi-deck';
  const url = `https://github.com/${repo}.git`;
  const run = ref => async (cmd, args) => {
    if (cmd === 'gh') return JSON.stringify(args.at(-1) === `repos/${repo}` ? { full_name: repo, id: 1480185402, fork: false } :
      { ref: 'refs/heads/main', object: { type: 'commit', sha: ref } });
    if (args.includes('config')) return `remote.origin.url\n${url}\0`;
    return args.includes('rev-parse') ? sha : url;
  };
  assert.equal(await currentController('/test', repo, run(sha)), sha);
  await assert.rejects(currentController('/test', repo, run(head)));
  await assert.rejects(currentController('/test', 'yefengr/pi-air', run(sha)));
});

test('独立子进程只有发出接管信号才算派发，提前退出不会误报', async t => {
  for (const accept of [true, false]) {
    const dir = scratch(t);
    const script = join(dir, 'receiver.mjs');
    writeFileSync(script, accept ? "process.send('accepted');" : 'process.exit(0);');
    const task = launchActivation(script, dir);
    if (accept) assert.equal((await task).status, 'dispatched');
    else await assert.rejects(task, /未确认接管/);
  }
});

test('站点上传拒绝核心、下载目录、嵌套 ZIP 和链接，GitHub 结果另传后才启动', async t => {
  const root = scratch(t);
  const stage = join(root, 'stage');
  const trace = [];
  for (const prefix of ['GH', 'GITHUB']) {
    const marker = `${prefix}_FIXTURE_${randomUUID()}`;
    process.env[marker] = 'fixture';
    t.after(() => { delete process.env[marker]; });
  }
  const server = await channelServer({ target: 'deploy@fixture', scratch: root, execute: async (cmd, args, { env }) => {
    assert.equal(env.PATH, process.env.PATH);
    assert.equal(Object.keys(env).some(key => /^(?:GH|GITHUB)_/u.test(key)), false);
    if (cmd === 'scp') trace.push(args.slice(args.indexOf('--') + 1, -1).map(path => path.split('/').at(-1)));
    if (cmd === 'ssh' && args.at(-1).includes(' start')) return JSON.stringify({ job: server.job, status: 'dispatched' });
  } });
  for (const name of ['cores', 'downloads', 'shell/x.zip', 'versions/1/tool.ZIP', 'versions/1/link']) {
    const file = join(stage, name);
    mkdirSync(join(file, '..'), { recursive: true });
    if (name.endsWith('link')) symlinkSync(root, file);
    else writeFileSync(file, 'forbidden');
    await assert.rejects(server.upload(stage, {}));
    rmSync(stage, { recursive: true });
  }
  mkdirSync(stage);
  await server.upload(stage, {});
  await assert.rejects(server.abandon('bad;target'));
  assert.equal(await server.start({ id: 42 }), server.job);
  await server.close();
  assert.deepEqual(trace, [['scripts', 'packages'], ['job.json', 'stage'], ['github.json']]);
});

test('先上传和预留，再公开，最后只核对本地证据；任何一步失败均不盲目重发', async () => {
  const plan = { sha, version: '1.0.0-rc.3', channel: 'preview', generation: 1 };
  const job = `job-${randomUUID()}`;
  const spec = { plan, evidence: { gate: { repo: 'yefengr/pi-deck' } } };
  const expected = ['upload', 'gate', 'reserve', 'draft', 'gate', 'receipt', 'publish', 'links', 'local', 'start'];
  for (let stop = 0; stop <= expected.length; stop++) {
    const calls = [];
    function call(name) {
      calls.push(name);
      if (calls.length === stop + 1) throw new Error('测试中断');
    }
    const pending = { ...plan, job, status: 'reserved' };
    const server = { job, upload: () => call('upload'), reserve: () => { call('reserve'); return pending; },
      receipt: () => { call('receipt'); return pending; }, start: () => { call('start'); return job; } };
    const result = distributeCandidate({ server, spec, checkLocal: () => call('local'), recheck: () => call('gate'),
      step: (_, task) => task() }, { publishRelease: async ({ beforePublish, verifyLinks }) => {
      call('draft'); await beforePublish(); call('publish'); await verifyLinks(); return { id: 42 };
    }, checkLinks: () => call('links') });
    if (stop === expected.length) assert.equal((await result).status, 'dispatched');
    else await assert.rejects(result, stop >= 2 ? /receipt --generation 1/ : /测试中断/);
    assert.deepEqual(calls, expected.slice(0, stop + 1));
  }
});

test('按累计范围核验真实日志；重验失败、篡改、更换树和环境都不能复用', async t => {
  for (const file of ['pwa/src/app/colors.css', 'pwa/public/icon.svg', 'pwa/Dockerfile']) assert.deepEqual(proofScope([file], 'fast'), ['pwa']);
  for (const file of ['pwa/src/main.tsx', 'pwa/src/components/pwa/settings-page.tsx', 'pwa/src/components/pwa/pairing-dialog.tsx']) {
    assert.deepEqual(proofScope([file], 'fast'), ['pwa', 'integration']);
  }
  assert.deepEqual(proofScope(['host/README.md', 'host/docs/files.md'], 'fast'), ['host']);
  assert.equal(proofScope(['.dockerignore'], 'fast').length, 6);
  assert.deepEqual(proofScope([], 'fast'), ['scripts']);
  assert.throws(() => readProof('', { commands: [] }));
  assert.deepEqual(proofScope(['host/src/daemon/relay.ts'], 'fast'), ['host', 'integration']);
  assert.equal(proofScope(['packages/protocol/src/outer/schema.ts'], 'fast').length, 6);
  assert.throws(() => proofScope([], 'standard'), /只有 Preview/);
  const root = scratch(t);
  const binding = { schema: 3, tree: sha, mode: 'fast', requiredScope: ['host'], environment: ['darwin'], base: head };
  const gate = { sha, head, tree: sha };
  const cwd = join(root, 'checkout');
  mkdirSync(join(cwd, 'host/test'), { recursive: true });
  writeFileSync(join(cwd, 'host/test/sample.test.mjs'), "import test from 'node:test'; test('pass', () => {});");
  const prepare = () => ({ cwd, env: { PATH: process.env.PATH, HOME: cwd }, check() {} });
  const executeStep = async (command, options) => {
    if (command[0] === 'node') return execute(command, options);
    writeFileSync(options.fd, 'fixture build');
  };
  const input = { root, binding, sha: head, profile: 'scoped', prepare, executeStep };
  const proof = await recordProof(input);
  assert.deepEqual(readProof(root, binding, gate), proof);
  assert.throws(() => readProof(root, binding, gate, true));
  assert.throws(() => readProof(root, binding, { ...gate, head: base }));
  for (const extra of [{ tree: head }, { environment: ['linux'] }, { lock: base }, { rulesHash: sha }, { base }]) {
    assert.throws(() => readProof(root, { ...binding, ...extra }, gate));
  }
  writeFileSync(join(root, proof.attempt, 'host/step.log'), 'ℹ pass 2\n');
  assert.throws(() => readProof(root, binding, gate));
  await recordProof(input);
  await assert.rejects(recordProof({ ...input, prepare: () => { throw new Error('检出失败'); } }), /检出失败/);
  assert.throws(() => readProof(root, binding, gate));
  await assert.rejects(recordProof({ ...input, executeStep: async (_, { fd }) => writeFileSync(fd, 'ℹ pass 10\n') }));
  assert.throws(() => readProof(root, binding, gate));
});

test('控制端白名单脱离源码可在空站读取状态，不将缺失目录或非法前序视为空站', t => {
  const root = scratch(t);
  const folder = join(root, `job-${randomUUID()}`);
  prepareController(folder);
  const read = action => JSON.parse(execFileSync(process.execPath, ['scripts/lib/channel-remote.mjs', action], {
    cwd: folder, encoding: 'utf8', env: { HOME: root, PATH: process.env.PATH }, stdio: ['ignore', 'pipe', 'pipe'],
  }));
  assert.equal(read('inspect').state, null);
  symlinkSync(folder, join(root, 'web'));
  assert.deepEqual(read('inspect'), { status: 'unconfirmed' });
});

test('新站独立 SSH 目标必须受信；失败关闭只清自身临时任务，启动与回执分离', async t => {
  const root = scratch(t);
  const file = join(root, 'deploy.env');
  const config = 'DEPLOY_USER=deploy\nDEPLOY_SSH=fixture\nPWA_URL=https://air.yefengr.cn\n';
  writeFileSync(file, config, { mode: 0o600 });
  const target = targetConfig(file);
  assert.equal(target, 'deploy@fixture');
  for (const bad of [config.replace('fixture', 'bad;target'), config.replace('air.', 'deck.'), config + 'DEPLOY_SSH=fixture']) {
    writeFileSync(file, bad);
    assert.throws(() => targetConfig(file));
  }
  chmodSync(file, 0o644);
  assert.throws(() => targetConfig(file));
  const trace = [];
  const server = await channelServer({ target, scratch: root, execute: async (cmd, args) => {
    assert.ok(args.includes('StrictHostKeyChecking=yes'));
    trace.push([cmd, args.at(-1)]);
    return '{"state":null}';
  } });
  assert.equal((await server.inspect()).state, null);
  await server.close();
  assert.equal(trace.some(([, command]) => command.includes('activate')), false);
  assert.match(trace.at(-1)[1], /^rm -rf -- \/home\/deploy\/pi-air-channels\/job-[a-f0-9-]{36}$/);
});

test('远端构造失败清自身目录；已分离的任务不会被 close 删除，未确认状态拒绝继续', async t => {
  for (const fail of [true, false]) {
    const root = scratch(t);
    const trace = [];
    const open = () => channelServer({ target: 'deploy@fixture', scratch: root, execute: async (cmd, argv) => {
      trace.push([cmd, argv.at(-1)]);
      if (fail && cmd === 'scp') throw new Error('test');
      return '{"status":"unconfirmed"}';
    } });
    if (fail) {
      await assert.rejects(open(), /控制端上传失败/);
      assert.match(trace.at(-1)[1], /^rm -rf -- \/home\/deploy\/pi-air-channels\/job-[a-f0-9-]{36}$/);
      continue;
    }
    const server = await open();
    await assert.rejects(server.receipt(1), /未能确认远端状态/);
    const stage = join(root, 'stage');
    mkdirSync(stage);
    await server.upload(stage, { generation: 1 });
    await assert.rejects(server.start({ id: 42 }), /未能确认远端状态/);
    await assert.rejects(server.start({ id: 42 }), /禁止重复启动/);
    await server.close();
    assert.match(trace.at(-1)[1], /channel-remote\.mjs start/);
  }
});
