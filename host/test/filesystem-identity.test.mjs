import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstatSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PersistentIdentities, samePersistentIdentity } from '../dist/daemon/filesystem-identity.js';
import { emptyState, parseStateBytes, serializeState } from '../dist/daemon/store-state.js';

const code = 'entry_unavailable';
const volume = '131c08d4-1bd2-4c10-9bba-3b0e48cd8d66';
const otherVolume = '12345678-0000-4000-8000-000000000000';

function scratchDirectory(t) {
  const scratch = mkdtempSync(join(realpathSync.native(tmpdir()), 'air-filesystem-identity-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  return scratch;
}

function lstatIdentity(path) {
  const { dev, ino, birthtimeNs } = lstatSync(path, { bigint: true });
  return { runtime: `${dev}:${ino}`, ino: String(ino), birthtimeNs: String(birthtimeNs) };
}

test('稳定身份使用实际 bigint inode 与出生时间，且卷必须可识别', (t) => {
  const directory = scratchDirectory(t);
  const file = join(directory, 'session.jsonl');
  writeFileSync(file, '{}');
  const seen = [];
  const sameVolume = new PersistentIdentities((path) => {
    seen.push(path);
    return volume.toUpperCase();
  });
  const other = new PersistentIdentities(() => otherVolume);
  const unavailable = new PersistentIdentities(() => undefined);
  const malformed = new PersistentIdentities(() => 'not-a-volume');
  const failed = new PersistentIdentities(() => { throw new Error('private details'); });
  for (const [path, kind] of [[directory, 'directory'], [file, 'file']]) {
    const { runtime, ...identity } = lstatIdentity(path);
    const current = sameVolume.read(path, runtime, kind, code);
    assert.deepEqual(current, { volumeUuid: volume, ...identity });
    assert.equal(samePersistentIdentity(current, { ...current }), true);
    assert.equal(samePersistentIdentity(current, other.read(path, runtime, kind, code)), false);
    assert.equal(samePersistentIdentity(current, { ...current, ino: '0' }), false);
    assert.equal(samePersistentIdentity(current, { ...current, birthtimeNs: '1' }), false);
    for (const resolver of [unavailable, malformed, failed]) {
      assert.equal(resolver.read(path, runtime, kind, code), undefined);
    }
    assert.equal(samePersistentIdentity(current, undefined), false);
    assert.equal(samePersistentIdentity(undefined, current), false);
  }
  assert.equal(samePersistentIdentity(undefined, undefined), false);
  assert.deepEqual(seen, [directory, file]);
});

test('真实属性不一致、符号链接或卷查询期间替换均返回调用方错误码', (t) => {
  const directory = scratchDirectory(t);
  const file = join(directory, 'session.jsonl');
  const link = join(directory, 'link');
  const missing = join(directory, 'missing');
  writeFileSync(file, '{}');
  symlinkSync(directory, link);
  const { runtime } = lstatIdentity(file);
  let lookedUp = false;
  const resolver = new PersistentIdentities(() => { lookedUp = true; return volume; });
  assert.throws(() => resolver.read(file, runtime, 'directory', code), { name: 'AirError', code, message: code });
  assert.throws(() => resolver.read(file, '0:0', 'file', code), { code });
  assert.throws(() => resolver.read(link, lstatIdentity(link).runtime, 'directory', code), { code });
  assert.throws(() => resolver.read(`${link}/`, lstatIdentity(directory).runtime, 'directory', code), { code });
  assert.throws(() => resolver.read(missing, runtime, 'file', code), { code });
  assert.throws(() => resolver.read('session.jsonl', runtime, 'file', code), { code });
  assert.equal(lookedUp, false);

  const replaced = new PersistentIdentities(() => {
    renameSync(file, join(directory, 'old-session.jsonl'));
    writeFileSync(file, '{}');
    return undefined;
  });
  assert.throws(() => replaced.read(file, runtime, 'file', code), { code });
});

test('同步查卷批次只复用同设备上的成功结果，不缓存失败', (t) => {
  const directory = scratchDirectory(t);
  const file = join(directory, 'session.jsonl');
  writeFileSync(file, '{}');
  const seen = [];
  const identities = new PersistentIdentities((path) => {
    seen.push(path);
    if (seen.length === 1) throw new Error('volume lookup failed');
    return volume;
  }).withVolumeCache();
  const read = (path, kind) => identities.read(path, lstatIdentity(path).runtime, kind, code);
  assert.equal(read(directory, 'directory'), undefined);
  assert.equal(read(file, 'file').volumeUuid, volume);
  assert.equal(read(directory, 'directory').volumeUuid, volume);
  assert.deepEqual(seen, [directory, file]);
});

test('format 1 接受旧状态和新稳定身份，拒绝不规范或未知字段', () => {
  const state = emptyState(Buffer.alloc(32).toString('base64'));
  const cwd = join(realpathSync.native(tmpdir()), 'air-project');
  const project_id = randomUUID();
  state.projects.push({ project_id, name: 'Project', cwd, dev: '7', ino: '11' });
  state.slots.push({
    slot_id: randomUUID(), project_id, session_id: randomUUID(), state: 'stopped',
    sessionPath: join(cwd, 'session.jsonl'), fileIdentity: '7:12',
  });
  const roundTrip = () => parseStateBytes(serializeState(state));
  assert.deepEqual(roundTrip(), state);
  assert.equal(Object.hasOwn(roundTrip().projects[0], 'persistentIdentity'), false);
  assert.equal(Object.hasOwn(roundTrip().slots[0], 'persistentFileIdentity'), false);

  for (const [record, key, ino] of [
    [state.projects[0], 'persistentIdentity', '11'],
    [state.slots[0], 'persistentFileIdentity', '12'],
  ]) {
    const identity = { volumeUuid: volume, ino, birthtimeNs: '1712345678901234567' };
    for (const invalid of [
      null,
      { ...identity, volumeUuid: volume.toUpperCase() },
      { ...identity, volumeUuid: 'invalid' },
      { ...identity, ino: '011' },
      { ...identity, ino: -1 },
      { ...identity, birthtimeNs: '0' },
      { ...identity, birthtimeNs: '-0' },
      { ...identity, birthtimeNs: '-1' },
      { ...identity, birthtimeNs: '1.5' },
      { ...identity, dev: '7' },
      { volumeUuid: volume, ino },
    ]) {
      record[key] = invalid;
      assert.throws(roundTrip, { code: 'state_corrupt' });
    }
    record[key] = identity;
  }
  assert.deepEqual(roundTrip(), state);
});

test('macOS 默认解析器从实际 APFS 挂载卷读取 UUID', { skip: process.platform !== 'darwin' }, (t) => {
  const directory = scratchDirectory(t);
  const native = (command, args, input) => execFileSync(command, args, {
    encoding: 'utf8', env: { LC_ALL: 'C' }, input, timeout: 2_000, maxBuffer: 128 * 1024,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const node = native('/bin/df', ['-P', directory]).split('\n')[1]?.trim().split(/\s+/)[0];
  if (!node || !/^\/dev\/disk\d+(?:s\d+)*$/.test(node)) return t.skip('临时目录不在 macOS 本地磁盘上');
  const plist = native('/usr/sbin/diskutil', ['info', '-plist', node]);
  const get = (key) => native('/usr/bin/plutil', ['-extract', key, 'raw', '-o', '-', '--', '-'], plist).trim();
  if (get('FilesystemType') !== 'apfs') return t.skip('临时目录不在 APFS 上');

  const { runtime, ...identity } = lstatIdentity(directory);
  assert.deepEqual(new PersistentIdentities().read(directory, runtime, 'directory', code), {
    volumeUuid: get('VolumeUUID').toLowerCase(), ...identity,
  });
});
