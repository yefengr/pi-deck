import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import test from 'node:test';
import { Store } from '../dist/daemon/store.js';
import { Client, control, eventually, fixture, pair, session, sessionFrame, subscribe } from './fixture.mjs';

const WAIT_MS = 45_000;
const systemEnv = { LC_ALL: 'C', PATH: '/usr/bin:/bin:/usr/sbin:/sbin' };
const createdAt = (path) => Date.parse(JSON.parse(readFileSync(path, 'utf8').split('\n', 1)[0]).timestamp);

function isLocalApfs(path) {
  const [, record] = execFileSync('/bin/df', ['-P', path], { encoding: 'utf8', env: systemEnv }).split('\n');
  const device = record.trimStart().split(/\s+/, 1)[0];
  if (!/^\/dev\/disk\d+(?:s\d+)*$/.test(device)) return false;
  const input = execFileSync('/usr/sbin/diskutil', ['info', '-plist', device], { env: systemEnv });
  return execFileSync('/usr/bin/plutil', ['-extract', 'FilesystemType', 'raw', '-'], { input, encoding: 'utf8', env: systemEnv }).trim() === 'apfs';
}

test('APFS 重启换号：保持项目与会话 ID，真实 Host 可新建并恢复原生文件',
  { timeout: WAIT_MS, skip: process.platform !== 'darwin' }, async (t) => {
    const f = await fixture(t);
    if (!isLocalApfs(f.scratch)) { t.skip('需要本机 APFS 卷'); return; }
    const firstHost = await f.host();
    await eventually(async () => (await f.cli('status')).relay_online);
    const { project_id } = await f.cli('project', 'add', f.project);
    assert.ok(f.state().projects[0].persistentIdentity);
    const owner = await Client.connect(f.server.port, 'owner');
    t.after(() => owner.close());
    const { generation } = await pair(f, owner);
    const opened = await control(owner, f, generation, 'start_slot', { project_id });
    assert.ok(opened.slot, opened.error);
    const { slot_id, session_id, runtime_instance_id } = opened.slot;
    const stored = () => f.state().slots.find((row) => row.slot_id === slot_id);
    await session(owner, f, opened.slot, sessionFrame(opened.slot, 'session_hello'));
    await session(owner, f, opened.slot, sessionFrame(opened.slot, 'user_message', {
      text: 'APFS restart fixture', client_request_id: randomUUID(),
    }));
    const nativePath = stored().sessionPath;
    await eventually(() => existsSync(nativePath) && readFileSync(nativePath, 'utf8').includes('local fixture'));
    const { slot: offline } = await control(owner, f, generation, 'start_slot', { project_id });
    assert.ok(offline);
    const storedOffline = () => f.state().slots.find((row) => row.slot_id === offline.slot_id);
    await session(owner, f, offline, sessionFrame(offline, 'session_hello'));
    await session(owner, f, offline, sessionFrame(offline, 'user_message', {
      text: 'APFS offline fixture', client_request_id: randomUUID(),
    }));
    const offlinePath = storedOffline().sessionPath;
    await eventually(() => existsSync(offlinePath) && readFileSync(offlinePath, 'utf8').includes('local fixture'));
    assert.equal((await control(owner, f, generation, 'stop_slot', {
      slot_id: offline.slot_id, runtime_instance_id: offline.runtime_instance_id,
    })).state, 'stopped');
    assert.deepEqual(await firstHost.stop(), [0, null]);
    assert.ok(stored().persistentFileIdentity);
    assert.ok(storedOffline().persistentFileIdentity);

    // 无需真的重启测试机：仅改上一代留下的临时设备号，真实卷 UUID、inode、文件保持不变。
    const store = Store.open(f.root);
    try {
      store.update((draft) => {
        draft.projects[0].dev = String(BigInt(draft.projects[0].dev) + 1n);
        for (const record of draft.slots) {
          const [dev, ino] = record.fileIdentity.split(':');
          record.fileIdentity = `${BigInt(dev) + 1n}:${ino}`;
        }
      });
    } finally { store.close(); }

    const previousOfflineIdentity = storedOffline().fileIdentity;
    await f.host();
    await eventually(async () => (await f.cli('status')).relay_online);
    const device = await subscribe(owner, f.device);
    assert.equal(device.online, true);
    const nextGeneration = device.control_runtime_id;
    assert.notEqual(nextGeneration, generation);
    const fresh = await control(owner, f, nextGeneration, 'start_slot', { project_id });
    assert.ok(fresh.slot, fresh.error);
    assert.notEqual(fresh.slot.slot_id, slot_id);
    await eventually(() => stored().state === 'ready', 15_000);
    assert.equal(stored().session_id, session_id);
    assert.notEqual(stored().runtime_instance_id, runtime_instance_id);
    assert.equal(f.state().operations.length, 3);
    assert.equal(f.inputs.length, 2);
    const [{ slot_id: newest, created_at: newestTime }, ...persisted] = (await control(owner, f, nextGeneration, 'list_slots')).items;
    assert.equal(newest, fresh.slot.slot_id);
    assert.ok(newestTime > createdAt(offlinePath));
    assert.deepEqual(persisted.map((item) => [item.slot_id, item.session_id, item.created_at]), [
      [offline.slot_id, offline.session_id, createdAt(offlinePath)], [slot_id, session_id, createdAt(nativePath)],
    ]);
    assert.equal(persisted[0].state, 'stopped');
    assert.equal(storedOffline().fileIdentity, previousOfflineIdentity);
    assert.equal((await control(owner, f, nextGeneration, 'stop_slot', { slot_id, runtime_instance_id: stored().runtime_instance_id })).state, 'stopped');
    assert.equal(stored().stopRequested, true);
    const resumed = await control(owner, f, nextGeneration, 'resume_slot', { slot_id, session_id });
    assert.equal(stored().stopRequested, undefined);
    assert.ok(resumed.slot, resumed.error);
    assert.equal(resumed.slot.slot_id, slot_id);
    assert.equal(resumed.slot.session_id, session_id);
    assert.notEqual(resumed.slot.runtime_instance_id, runtime_instance_id);
    const stat = statSync(nativePath, { bigint: true });
    assert.equal(stored().sessionPath, nativePath);
    assert.equal(stored().fileIdentity, `${stat.dev}:${stat.ino}`);
    assert.equal((await session(owner, f, resumed.slot, sessionFrame(resumed.slot, 'session_hello'))).session_id, session_id);
  });
