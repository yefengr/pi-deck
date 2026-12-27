import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { activateCandidate, checkRcTarget, rcVersion } from '../air-rc.mjs';

test('初装仅接受四个配套 RC.1 包和独立生产目标', () => {
  const names = { host: '@yefengr/pi-air', pwa: 'pwa', relay: '@pi-air/relay', 'packages/protocol': '@pi-air/protocol' };
  const load = key => ({ name: names[key], version: '1.0.0-rc.1' });
  assert.equal(rcVersion(load), '1.0.0-rc.1');
  for (const dir of Object.keys(names)) {
    for (const change of [{ version: '1.0.0' }, { version: '1.0.0-rc.2' }, { name: 'other' }]) {
      assert.throws(() => rcVersion(key => key === dir ? { ...load(key), ...change } : load(key)));
    }
  }
  const config = { DEPLOY_USER: 'fixture', REMOTE_DIR: '/home/fixture/pi-air', PWA_URL: 'https://air.yefengr.cn/app',
    RELAY_URL: 'https://air-relay.yefengr.cn', PI_AIR_DEFAULT_RELAY_URL: 'wss://air-relay.yefengr.cn' };
  checkRcTarget(config);
  for (const key of Object.keys(config)) assert.throws(() => checkRcTarget({ ...config, [key]: `${config[key]}-other` }));
});

test('预装载后重新绑定 SHA、运行轮次、分支、基线和原始安装包，任一漂移都不发激活命令', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'air-rc-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const archive = join(dir, 'host.tgz');
  writeFileSync(archive, 'original');
  const digest = createHash('sha256').update('original').digest('hex');
  const original = { branch: 'feat/air', base: 'b'.repeat(40), runId: 42, attempt: 1 };
  const approval = { number: 123, sha: 'a'.repeat(40), cwd: dir };
  const context = { sha: approval.sha };
  let activations = 0;
  const run = change => activateCandidate({ context, approval, original, archive, digest }, async current => {
    assert.deepEqual(current, approval);
    return { ...original, ...change };
  }, async () => { activations++; });
  await run({});
  for (const key of Object.keys(original)) await assert.rejects(run({ [key]: 'changed' }));
  context.sha = original.base;
  await assert.rejects(run({}));
  context.sha = approval.sha;
  writeFileSync(archive, 'changed');
  await assert.rejects(run({}));
  assert.equal(activations, 1);
});
