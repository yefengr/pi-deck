import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parseUpdate, readApproval, readCandidate, updateVersion } from '../air-rc-update.mjs';
import { readBundle } from '../install-air.mjs';
import { digest, stageBundle } from '../lib/air-rc-bundle.mjs';

const sha = 'a'.repeat(40);
const merge = 'b'.repeat(40);
const version = '1.0.0-rc.2';
const previous = '1.0.0-rc.1-394dac73404e47278034b5cb5b0db46a8f0932e4';
const approval = { number: 126, sha, macos: sha, branch: 'feat/rc', base: 'c'.repeat(40), runId: 6, attempt: 1, version, previous };
const names = { host: '@yefengr/pi-air', pwa: 'pwa', relay: '@pi-air/relay', 'packages/protocol': '@pi-air/protocol' };
const load = v => key => ({ name: names[key], version: v });

function files(t) {
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'RC test '));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const archive = join(scratch, `pi-air-${version}.tgz`);
  const zip = join(scratch, 'internal.zip');
  const config = join(scratch, 'test.env');
  const record = join(scratch, 'candidate.json');
  for (const path of [archive, zip, config]) writeFileSync(path, 'example');
  writeFileSync(join(scratch, 'approval.json'), JSON.stringify(approval), { mode: 0o600 });
  return { approval, merge, scratch, record, archive, zip, config };
}

test('后续 RC 不接受初装、跳版、四包不齐或用合入 SHA 冒充 RC.1 在用标签', () => {
  assert.equal(updateVersion(load(version), previous), version);
  assert.equal(updateVersion(load('1.0.0-rc.10'), `1.0.0-rc.9-${sha}`), '1.0.0-rc.10');
  for (const v of ['1.0.0-rc.1', '1.0.0-rc.02', '1.0.0-rc.3', '1.0.0', '1.0.1-rc.2']) {
    assert.throws(() => updateVersion(load(v), previous));
  }
  assert.throws(() => updateVersion(load(version), `1.0.0-rc.1-${approval.base}`));
  for (const dir of Object.keys(names)) {
    assert.throws(() => updateVersion(key => load(key === dir ? '1.0.0-rc.1' : version)(key), previous));
  }
});

test('验收、构建和激活参数互斥，激活绑定完整摘要并要求停机确认', () => {
  const sum = 'c'.repeat(64);
  assert.equal(parseUpdate(['approve', '126', sha, previous, '--macos-passed']).ref, previous);
  assert.equal(parseUpdate(['build', '126', sha, merge]).ref, merge);
  assert.equal(parseUpdate(['activate', '126', sha, merge, sum, '--hosts-offline']).value, sum);
  for (const args of [['approve', '126', sha, previous], ['build', '126', sha, merge, '--hosts-offline'],
    ['activate', '126', sha, merge, sum], ['activate', '126', sha, merge, sha, '--hosts-offline'],
    ['activate', '126', 'abc', merge, sum, '--hosts-offline'], ['build', '../1', sha, merge]]) assert.throws(() => parseUpdate(args));
});

test('Mac 交付目录只含运行所需的文件、可执行启动器和同源 tarball，解压后能读取清单', t => {
  const { scratch, archive } = files(t);
  const dir = join(scratch, 'pi-air 2');
  const entries = stageBundle(dir, { archive, version, sha: merge });
  assert.deepEqual(entries.sort(), ['README.md', 'install-air.mjs', 'install.command', 'lib/air-mac.mjs', 'lib/release-host.mjs',
    'manifest.json', `pi-air-${version}.tgz`]);
  assert.equal(readdirSync(dir).length, 6);
  assert.equal(statSync(join(dir, 'install.command')).mode & 0o777, 0o755);
  assert.deepEqual(readBundle(dir), { archive: `pi-air-${version}.tgz`, digest: digest(archive), version, sha: merge });
  writeFileSync(join(dir, `pi-air-${version}.tgz`), 'changed');
  assert.throws(() => readBundle(dir));
});

test('记录限本机用户，拒绝错误的批准 head、权限过宽与符号链接', t => {
  const { scratch } = files(t);
  assert.deepEqual(readApproval(scratch, approval), approval);
  assert.throws(() => readApproval(scratch, { ...approval, sha: merge }));
  const path = join(scratch, 'approval.json');
  chmodSync(path, 0o644);
  assert.throws(() => readApproval(scratch, approval));
  rmSync(path);
  const other = join(scratch, 'other');
  writeFileSync(other, JSON.stringify(approval), { mode: 0o600 });
  symlinkSync(other, path);
  assert.throws(() => readApproval(scratch, approval));
  chmodSync(scratch, 0o755);
  assert.throws(() => readApproval(scratch, approval));
});

test('激活期间拒绝候选、审批轮次、部署配置、ZIP 或 tarball 漂移', t => {
  const input = files(t);
  const sum = digest(input.archive);
  const candidate = { approval, merge, tarHash: sum, zipHash: sum, configHash: sum, pwaId: `sha256:${sum}`,
    relayId: `sha256:${'d'.repeat(64)}`, files: { '/sw.js': sum, '/assets/main.js': sum, '/assets/main.css': sum } };
  writeFileSync(input.record, JSON.stringify(candidate), { mode: 0o600 });
  const expected = digest(input.record);
  assert.deepEqual(readCandidate(input, expected), candidate);
  assert.throws(() => readCandidate({ ...input, approval: { ...approval, attempt: 2 } }, expected));
  assert.throws(() => readCandidate({ ...input, merge: sha }, expected));
  for (const key of ['config', 'zip', 'archive', 'record']) {
    writeFileSync(input[key], 'changed');
    assert.throws(() => readCandidate(input, expected));
    writeFileSync(input[key], 'example');
  }
});
