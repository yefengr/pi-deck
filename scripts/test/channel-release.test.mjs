import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { channelArguments } from '../channel-release.mjs';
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
  const publish = [...params, '--repo', 'yefengr/pi-deck', '--authorize'];
  assert.equal(channelArguments(publish).channel, 'preview');
  for (const extra of [['--stable'], ['--authorize'], ['--promote', '1'], ['--force', 'pwa', '--initialize']]) {
    assert.throws(() => channelArguments([...publish, ...extra]));
  }
  assert.throws(() => channelArguments(publish.slice(0, -1)));
  assert.throws(() => channelArguments(['receipt', '--generation', '0']));
  assert.equal(channelArguments([...params, '--repo', 'yefengr/pi-air', '--authorize', '--stable', '--promote', '3']).promoteGeneration, 3);
  assert.equal(channelArguments(['verify', '--sha', sha, '--base', base]).mode, 'fast');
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
  assert.deepEqual(proofScope([], 'standard'), ['standard']);
  const root = scratch(t);
  const binding = { tree: sha, scope: ['host'], environment: ['darwin'], commands: [['pnpm', '--filter', 'host', 'test']] };
  const executeStep = async (_, { fd }) => writeFileSync(fd, 'ℹ pass 10\n');
  const proof = await recordProof({ root, binding, executeStep });
  assert.equal(readProof(root, binding).status, 'passed');
  for (const extra of [{ tree: head }, { environment: ['linux'] }]) assert.throws(() => readProof(root, { ...binding, ...extra }));
  writeFileSync(join(root, `${proof.attempt}-0.log`), 'ℹ pass 2\n');
  assert.throws(() => readProof(root, binding));
  await recordProof({ root, binding, executeStep });
  await assert.rejects(recordProof({ root, binding, executeStep: async (_, { fd }) => writeFileSync(fd, 'ℹ pass 0\n') }));
  assert.throws(() => readProof(root, binding));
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
    assert.match(await server.start(), /^job-/);
    await assert.rejects(server.start(), /禁止重复启动/);
    await server.close();
    assert.match(trace.at(-1)[1], /nohup node .* activate/);
  }
});
