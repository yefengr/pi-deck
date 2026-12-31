import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { Client, control, eventually, fixture, pair, session, sessionFrame, subscribe } from './fixture.mjs';

async function setup(t) {
  const f = await fixture(t);
  const git = (...args) => execFileSync('git', ['-C', f.project, ...args], { env: f.world, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  writeFileSync(join(f.project, 'example'), 'test');
  git('add', '.');
  git('-c', 'user.name=fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'initial');
  const { project_id } = await f.cli('project', 'add', f.project);
  const proc = await f.host();
  await eventually(async () => (await f.cli('status')).relay_online);
  const connect = async () => {
    const owner = await Client.connect(f.server.port, 'owner');
    t.after(() => owner.close());
    const { generation } = await pair(f, owner);
    await subscribe(owner, f.device);
    return { owner, call: async (type, fields, id) => {
      try { return await control(owner, f, generation, type, fields, { id }); }
      catch (error) { throw new Error(`${type}: ${f.state().slots.map(slot => slot.state).join(',')}`, { cause: error }); }
    } };
  };
  const { owner, call } = await connect();
  const input = { project_id, worktree: { name: 'checkout', mode: 'new-branch', branch: 'review/app', base_ref: 'main' } };
  const remove = ({ worktree_id, head, branch }, delete_branch, id) => call('remove_worktree', {
    project_id, worktree_id, head, branch, confirmed: true, delete_branch,
  }, id);
  const stop = ({ slot_id, runtime_instance_id }) => call('stop_slot', { slot_id, runtime_instance_id });
  const path = join(f.scratch, 'worktrees', input.worktree.name);
  return { f, git, path, project_id, call, connect, owner, input, remove, proc, stop };
}

test('无 Worker 手动创建、同一请求回查、安全检查、重建隔离和显式删除分支', async (t) => {
  const { f, git, path, project_id, call, input, remove } = await setup(t);
  const id = randomUUID();
  writeFileSync(join(f.project, 'example'), 'local edits');
  writeFileSync(join(f.project, 'new'), 'local new file');
  const tree = await call('create_worktree', input, id);
  assert.equal(readFileSync(join(path, 'example'), 'utf8'), 'test');
  assert.equal(existsSync(join(path, 'new')), false);
  assert.equal(readFileSync(join(f.project, 'example'), 'utf8'), 'local edits');
  assert.equal(tree.status, 'idle', JSON.stringify(tree));
  assert.equal(tree.session_count, 0);
  assert.equal(tree.branch, input.worktree.branch);
  assert.deepEqual(await call('create_worktree', input, id), tree);
  assert.deepEqual(await call('create_worktree', { ...input, worktree: { ...input.worktree, name: 'another' } }, id), { error: 'request_conflict' });
  assert.deepEqual(await call('list_worktrees', { project_id }), { items: [tree] });
  assert.deepEqual(f.state().slots, []);
  const untracked = join(path, 'draft');
  writeFileSync(untracked, 'do not delete');
  assert.deepEqual(await remove(tree), { error: 'worktree_dirty' });
  rmSync(untracked);
  git('worktree', 'lock', path);
  assert.deepEqual(await remove(tree), { error: 'worktree_locked' });
  git('worktree', 'unlock', path);
  assert.deepEqual(await remove({ ...tree, head: '0'.repeat(40) }), { error: 'worktree_conflict' });
  const deletion = randomUUID();
  assert.deepEqual(await remove(tree, undefined, deletion), { worktree_id: tree.worktree_id, branch_status: 'preserved' });
  assert.equal(existsSync(path), false);
  assert.equal(git('rev-parse', 'refs/heads/review/app'), tree.head);
  const next = await call('create_worktree', { project_id, worktree: { name: tree.name, mode: 'existing-branch', branch: tree.branch } });
  assert.notEqual(next.worktree_id, tree.worktree_id);
  assert.equal((await remove(tree, undefined, deletion)).branch_status, 'preserved');
  assert.equal((await remove(tree)).error, 'worktree_unavailable');
  assert.ok(existsSync(path));
  assert.equal((await remove(next, true)).branch_status, 'deleted');
  assert.equal(git('branch', '--list', 'review/app'), '');
  assert.deepEqual(await call('list_worktrees', { project_id }), { items: [] });
});

test('两个 Owner 只取得一个启动权，真实任务和队列不能抢占；安全空闲后新建、恢复、移除均能交接且不重启', async (t) => {
  const { f, path, call, connect, owner, project_id, input, remove, proc } = await setup(t);
  const other = await connect();
  const tree = await call('create_worktree', input);
  const start = { project_id, worktree_id: tree.worktree_id };
  const races = await Promise.all([call('start_slot', start), other.call('start_slot', start)]);
  assert.equal(races.filter((result) => result.error === 'slot_active').length, 1, JSON.stringify(races));
  const slot = races.find((r) => r.slot).slot;
  assert.equal(slot.workspace.worktree_id, tree.worktree_id);
  assert.equal(slot.source_session_id, undefined);
  assert.equal((await call('list_worktrees', { project_id })).items[0].status, 'busy');
  const ready = await session(owner, f, slot, sessionFrame(slot, 'session_hello', { tool_details: 1 }));
  const send = text => session(owner, f, slot, sessionFrame(slot, 'user_message', { leaf_id: ready.leaf_id, client_request_id: randomUUID(), text }));
  assert.equal((await send('fixture-hold hello-worktree')).status, 'received');
  const held = await eventually(() => f.inputs[0]?.release && f.inputs[0]);
  assert.equal((await send('queued-worktree')).status, 'received');
  assert.deepEqual(await remove(tree), { error: 'slot_active' });
  assert.deepEqual(await other.call('start_slot', start), { error: 'slot_active' });
  assert.equal(held.outputClosed, false);
  held.release();
  const saved = () => f.state().slots.find((s) => s.slot_id === slot.slot_id);
  await eventually(() => f.inputs.length === 2 && saved().state === 'ready' && readFileSync(saved().sessionPath, 'utf8').includes('queued-worktree'));
  const dirty = join(path, 'review-me');
  writeFileSync(dirty, 'preserve');
  assert.deepEqual(await remove(tree), { error: 'worktree_dirty' });
  rmSync(dirty);
  assert.deepEqual(await remove({ ...tree, head: '0'.repeat(40) }), { error: 'worktree_conflict' });
  assert.equal(saved().runtime_instance_id, slot.runtime_instance_id);
  const before = readFileSync(saved().sessionPath);
  const starts = await Promise.all([call('start_slot', start), other.call('start_slot', start)]);
  assert.equal(starts.filter(r => r.error === 'slot_active').length, 1, JSON.stringify(starts));
  const second = starts.find(r => r.slot).slot;
  assert.notEqual(second.session_id, slot.session_id);
  assert.equal(saved().state, 'stopped');
  assert.equal(saved().stopRequested, true);
  const original = { slot_id: slot.slot_id, session_id: slot.session_id };
  const first = (await call('list_slots', {})).items.find((row) => row.slot_id === slot.slot_id);
  assert.equal(first.workspace.busy, true);
  const resumes = await Promise.all([call('resume_slot', original), other.call('resume_slot', original)]);
  assert.equal(resumes.filter(r => r.error === 'slot_active').length, 1, JSON.stringify(resumes));
  const resumed = resumes.find(r => r.slot).slot;
  assert.equal(resumed.session_id, slot.session_id);
  assert.notEqual(resumed.runtime_instance_id, slot.runtime_instance_id);
  assert.equal(f.state().slots.find(s => s.slot_id === second.slot_id).stopRequested, true);
  assert.deepEqual(await other.call('resume_slot', original), { error: 'slot_active' });
  assert.equal(saved().runtime_instance_id, resumed.runtime_instance_id);
  const removal = randomUUID();
  assert.equal((await remove(tree, undefined, removal)).branch_status, 'preserved');
  assert.equal(saved().stopRequested, true);
  assert.equal(f.inputs.length, 2);
  const rows = (await other.call('list_slots', {})).items;
  assert.equal(rows.length, 2);
  assert.ok(rows.every(({ workspace: w }) => w.removed && !w.available && w.branch_status === 'preserved'));
  const history = await other.call('read_session_history', original);
  assert.match(JSON.stringify(history.events), /hello-worktree/);
  assert.deepEqual((await other.call('read_session_history', { slot_id: second.slot_id, session_id: second.session_id })).events, []);
  assert.deepEqual(await call('resume_slot', original), { error: 'project_unavailable' });
  assert.deepEqual(await proc.stop(), [0, null]);
  await f.host();
  const restored = await owner.next(frame => frame.type === 'device_state' && frame.device_id === f.device && frame.online);
  const again = (type, fields, id) => control(owner, f, restored.control_runtime_id, type, fields, { id });
  assert.deepEqual(await again('remove_worktree', { ...start, branch: tree.branch, head: tree.head, confirmed: true }, removal),
    { worktree_id: tree.worktree_id, branch_status: 'preserved' });
  assert.ok((await again('list_slots')).items.every(row => row.workspace.removed));
  assert.deepEqual((await again('read_session_history', original)).events, history.events);
  assert.deepEqual(readFileSync(saved().sessionPath), before);
  assert.ok(f.state().slots.every(({ state }) => state === 'stopped'));
});

test('脚本批准与实际内容绑定，缺少或过期批准时无工作树副作用', async (t) => {
  const { f, path, call, project_id, input } = await setup(t);
  const hooks = join(f.project, '.pi', 'worktree');
  mkdirSync(hooks, { recursive: true });
  const script = join(hooks, 'setup.sh');
  writeFileSync(script, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  const { setup_hook_blob_id } = await call('list_worktrees', { project_id });
  assert.match(setup_hook_blob_id, /^[0-9a-f]{40,64}$/);
  assert.deepEqual(await call('create_worktree', input), { error: 'worktree_setup_required' });
  writeFileSync(script, '#!/bin/sh\n# changed\nexit 0\n');
  input.worktree.setup_hook_blob_id = setup_hook_blob_id;
  assert.deepEqual(await call('create_worktree', input), { error: 'worktree_setup_required' });
  assert.equal(existsSync(path), false);
  input.worktree.setup_hook_blob_id = (await call('list_worktrees', { project_id })).setup_hook_blob_id;
  assert.equal((await call('create_worktree', input)).status, 'idle');
});

test('主工作区停止后直接只读和无正文核验，不启动 Worker、不取租约或修改原件', async (t) => {
  const { f, owner, call, project_id, stop } = await setup(t);
  const { slot } = await call('start_slot', { project_id });
  const target = { slot_id: slot.slot_id, session_id: slot.session_id };
  assert.deepEqual(await call('read_session_history', target), { error: 'slot_active' });
  const ready = await session(owner, f, slot, sessionFrame(slot, 'session_hello', { tool_details: 1 }));
  await session(owner, f, slot, sessionFrame(slot, 'user_message', {
    leaf_id: ready.leaf_id, client_request_id: randomUUID(), text: 'ordinary-history-proof',
  }));
  const saved = () => f.state().slots.find(item => item.slot_id === slot.slot_id);
  await eventually(() => f.inputs.length > 0 && saved().state === 'ready' && existsSync(saved().sessionPath));
  assert.equal((await stop(slot)).state, 'stopped');
  assert.equal(saved().workspace, undefined);
  const before = readFileSync(saved().sessionPath);
  const state = structuredClone(f.state().slots);
  const history = await call('read_session_history', target);
  assert.match(JSON.stringify(history.events), /ordinary-history-proof/);
  assert.equal(history.end_seq, history.head_seq);
  const event = history.events[0];
  const checkpoint = { event_seq: event.event_seq, event_id: event.event_id };
  const proof = await call('verify_session_history', { ...target, checkpoint, snapshot_id: history.snapshot_id });
  assert.deepEqual(Object.keys(proof).sort(), ['head_seq', 'session_id', 'slot_id', 'snapshot_id', 'valid_for_ms']);
  assert.equal(proof.snapshot_id, history.snapshot_id);
  assert.ok(proof.valid_for_ms > 0 && proof.valid_for_ms <= 60_000);
  assert.deepEqual(await call('verify_session_history', { ...target, checkpoint: { ...checkpoint, event_id: 'wrong' } }), { error: 'stale' });
  assert.deepEqual(f.state().slots, state);
  assert.deepEqual(readFileSync(saved().sessionPath), before);
});
