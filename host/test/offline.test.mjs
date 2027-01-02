import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, chmodSync, mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { Store } from '../dist/daemon/store.js';
import { identity } from '../../relay/test/client.mjs';
import { fixture } from './fixture.mjs';

function persistedState(f) {
  const file = join(f.root, 'state.json');
  return { bytes: readFileSync(file), mtimeNs: statSync(file, { bigint: true }).mtimeNs };
}

test('离线诊断和查询不要求 Pi profile，也不碰状态文件', async (t) => {
  const f = await fixture(t, { relay: false });
  rmSync(f.agentDir, { recursive: true });
  const file = join(f.root, 'state.json');
  utimesSync(file, 1_600_000_000, 1_600_000_000);
  const initial = persistedState(f);
  const diag = await f.cli('doctor');
  assert.equal(diag.auth_file_configured, false);
  assert.equal(diag.identity_ok, true);
  assert.equal(diag.sdk_ok, true);
  assert.deepEqual(await f.cli('status'), {
    relay_online: false, host_running: false, state_format: 2, acl_revision: 0, active_workers: 0, unknown_slots: 0, registered_slots: 0,
  });
  for (const command of [['ps'], ['owners'], ['project', 'list']]) assert.deepEqual(await f.cli(...command), []);
  assert.deepEqual(persistedState(f), initial);
  assert.equal(existsSync(f.agentDir), false);
});

test('doctor 使用受控工具环境，忽略旧 worker-env，auth 必须是私有文件', async (t) => {
  const f = await fixture(t, { relay: false });
  const normal = await f.cli('doctor');
  assert.equal(normal.identity_ok, true);
  assert.equal(normal.node_path_ok, true);
  assert.equal(normal.git_ok, true);
  assert.equal(normal.sh_ok, true);
  assert.equal(normal.auth_file_configured, true);

  writeFileSync(join(f.root, 'worker-env.json'), JSON.stringify({ PATH: '/nonexistent' }), { mode: 0o600 });
  const configured = await f.cli('doctor');
  assert.equal(configured.git_ok, true);
  assert.equal(configured.sh_ok, true);

  chmodSync(join(f.agentDir, 'auth.json'), 0o644);
  const unsafe = await f.cli('doctor');
  assert.equal(unsafe.auth_file_configured, false);
});

test('doctor 不调用旧 PATH 或前台 PATH 中的 Git', async (t) => {
  const f = await fixture(t, { relay: false });
  const bin = join(f.scratch, 'slow-bin');
  mkdirSync(bin, { mode: 0o700 });
  writeFileSync(join(bin, 'git'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  f.world.PATH = `${bin}:${f.world.PATH}`;
  writeFileSync(join(f.root, 'worker-env.json'), JSON.stringify({ PATH: `${bin}:${f.world.PATH}` }), { mode: 0o600 });
  assert.equal((await f.cli('doctor')).git_ok, true);
});

test('CLI 拒绝不适用于当前命令的标志', async (t) => {
  const f = await fixture(t, { relay: false });
  const root = join(f.scratch, 'uninitialized');
  const isolation = ['--data-dir', root, '--agent-dir', f.agentDir];
  const services = ['install', 'start', 'stop', 'status', 'uninstall'].map((action) => ['service', action]);
  for (const command of [['init'], ['run'], ...services]) {
    for (const flag of [['--ttl', '30'], ['--force'], ['--all']]) {
      await f.rejected('invalid_command', ...command, ...isolation, ...flag);
    }
  }
  for (const command of [
    ['init'], ['doctor'], ['status'], ['ps'], ['owners'], ['pair'], ['revoke', 'abcdef012345'], ['stop', '--all'],
    ['project', 'list'], ['project', 'add', f.project], ['project', 'remove', randomUUID()], ...services.slice(1),
  ]) {
    await f.rejected('invalid_command', ...command, ...isolation, '--relay', 'ws://127.0.0.1:3000');
  }
  assert.equal(existsSync(root), false);
});

test('离线只呈现残留槽位为 unknown；撤销和移除项目不冒领旧 Worker', async (t) => {
  const f = await fixture(t, { relay: false });
  const { project_id } = await f.cli('project', 'add', f.project);
  const unused = (await f.cli('project', 'add', f.scratch)).project_id;
  const owner = identity().id;
  const slot = { slot_id: randomUUID(), project_id, session_id: randomUUID(), runtime_instance_id: randomUUID(), state: 'running' };
  const store = Store.open(f.root);
  try {
    store.update((state) => {
      state.slots.push(slot);
      state.owners.push({ publicKey: owner, permissions: {} });
      state.aclRevision++;
    });
  } finally { store.close(); }

  utimesSync(join(f.root, 'state.json'), 1_600_000_000, 1_600_000_000);
  const initial = persistedState(f);
  assert.deepEqual(await f.cli('ps'), [{ slot_id: slot.slot_id, project_id, session_id: slot.session_id, state: 'unknown' }]);
  const status = await f.cli('status');
  assert.equal(status.unknown_slots, 1);
  assert.equal(status.active_workers, 0);
  await f.cli('doctor');
  await f.rejected('slot_unknown', 'stop', slot.slot_id);
  await f.rejected('slot_unknown', 'project', 'remove', project_id, '--force');
  assert.deepEqual(persistedState(f), initial);

  // 已上线的槽位在撤权后仍保留来源证据，离线 stop --all 仍能登记停止意图。
  const registered = Store.open(f.root);
  try { registered.update((state) => { state.slots[0].lastOwnerId = owner; }); } finally { registered.close(); }
  const shortId = createHash('sha256').update(owner).digest('hex').slice(0, 12);
  assert.deepEqual(await f.cli('revoke', shortId), { acl_revision: 2 });
  assert.deepEqual(await f.cli('owners'), []);
  assert.deepEqual(await f.cli('project', 'remove', unused), { removed: unused });
  assert.deepEqual(f.state().slots, [{ ...slot, lastOwnerId: owner }]);
  assert.deepEqual(await f.cli('stop', '--all'), [{ error: 'slot_unknown' }]);
  assert.deepEqual(f.state().slots, [{ ...slot, lastOwnerId: owner, stopRequested: true }]);
  assert.equal(f.state().aclRevision, 2);
  assert.deepEqual((await f.cli('project', 'list')).map((record) => record.project_id), [project_id]);
});
