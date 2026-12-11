import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { Store } from '../dist/daemon/store.js';
import { Client, eventually, fixture } from './fixture.mjs';

test('身份权限、缺失、损坏和替换一律拒绝重建；锁阻止第二个写者', async (t) => {
  const f = await fixture(t, { relay: false });
  const root = f.root;
  const identity = join(root, 'identity.json');
  assert.equal(statSync(root).mode & 0o777, 0o700);
  assert.equal(statSync(identity).mode & 0o777, 0o600);
  const store = Store.open(root);
  assert.equal(store.state.deviceId, f.device);
  assert.throws(() => Store.open(root));
  const storeModule = new URL('../dist/daemon/store.js', import.meta.url).href;
  const exec = promisify(execFile);
  try {
    await assert.rejects(exec(process.execPath, ['--input-type=module', '-e', `import {Store} from '${storeModule}'; Store.open(process.argv[1]);`, root], { env: f.world, timeout: 6000 }));
  } finally { store.close(); }
  const other = join(f.scratch, 'other-host');
  Store.init(other).close();
  const backup = join(root, 'backup');
  renameSync(identity, backup);
  assert.throws(() => Store.open(root), { code: 'identity_missing' });
  assert.throws(() => Store.init(root), { code: 'state_exists' });
  symlinkSync(backup, identity);
  assert.throws(() => Store.open(root), { code: 'identity_invalid' });
  rmSync(identity);
  writeFileSync(identity, '{}', { mode: 0o600 });
  assert.throws(() => Store.open(root), { code: 'identity_invalid' });
  rmSync(identity);
  renameSync(join(other, 'identity.json'), identity);
  assert.throws(() => Store.open(root), { code: 'identity_mismatch' });
  renameSync(backup, identity);
  chmodSync(identity, 0o644);
  assert.throws(() => Store.open(root), { code: 'identity_invalid' });
  chmodSync(identity, 0o600);
  const reopened = Store.open(root);
  try { assert.equal(reopened.state.deviceId, f.device); } finally { reopened.close(); }
});

test('项目和槽位分页覆盖大列表与 unknown，服务不暴露本机路径', async (t) => {
  const f = await fixture(t);
  const { mkdirSync } = await import('node:fs');
  const { control, pair } = await import('./fixture.mjs');
  const projects = new Set();
  for (let i = 0; i < 35; i++) {
    const path = join(f.scratch, `${String(i).padStart(2, '0')}-${'测'.repeat(31)}`);
    mkdirSync(path);
    projects.add((await f.cli('project', 'add', path)).project_id);
  }
  const slotIds = new Set();
  const store = Store.open(f.root);
  try {
    store.update((draft) => {
      for (const project_id of projects) {
        const slot_id = randomUUID();
        slotIds.add(slot_id);
        draft.slots.push({ slot_id, project_id, session_id: randomUUID(), state: 'unknown' });
      }
    });
  } finally { store.close(); }
  await f.host();
  await eventually(async () => (await f.cli('status')).relay_online);
  const owner = await Client.connect(f.server.port, 'owner');
  const { generation } = await pair(f, owner);
  const first = await control(owner, f, generation, 'list_projects');
  const second = await control(owner, f, generation, 'list_projects', { cursor: first.next_cursor });
  assert.equal(first.items.length, 32);
  assert.equal(second.items.length, 3);
  assert.equal(second.next_cursor, undefined);
  assert.deepEqual(new Set([...first.items, ...second.items].map((record) => record.project_id)), projects);
  assert.ok([...first.items, ...second.items].every((record) => Object.keys(record).length === 2 && !record.name.includes('/')));
  const firstSlots = await control(owner, f, generation, 'list_slots');
  const selected = [firstSlots.items[0].slot_id, [...slotIds].sort().at(-1)];
  const targeted = await control(owner, f, generation, 'list_slots', { slot_ids: [selected[1], randomUUID(), selected[0]] });
  assert.deepEqual(targeted.items.map(({ slot_id }) => slot_id), selected);
  assert.equal(targeted.next_cursor, undefined);
  const secondSlots = await control(owner, f, generation, 'list_slots', { cursor: firstSlots.next_cursor });
  assert.equal(firstSlots.items.length, 32);
  assert.equal(secondSlots.items.length, 3);
  assert.equal(secondSlots.next_cursor, undefined);
  const slots = [...firstSlots.items, ...secondSlots.items];
  assert.deepEqual(new Set(slots.map((slot) => slot.slot_id)), slotIds);
  assert.ok(slots.every((slot) => slot.state === 'unknown' && slot.runtime_instance_id === undefined && slot.last_activity_at === undefined));
  assert.equal(firstSlots.next_cursor, `1:0:${firstSlots.items.at(-1).slot_id}`);
  assert.deepEqual(await control(owner, f, generation, 'list_slots', { cursor: `1:0:${randomUUID()}` }), { error: 'invalid_cursor' });
  assert.deepEqual(await control(owner, f, generation, 'list_projects', { cursor: '12345678-0000-4000-8000-000000000000' }), { error: 'invalid_cursor' });
});
