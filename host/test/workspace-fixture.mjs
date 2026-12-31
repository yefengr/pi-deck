import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { decodeServerFrameV2 } from '@pi-air/protocol/session';
import { Client, control, eventually, fixture, pair, session, sessionFrame, subscribe } from './fixture.mjs';

export async function workspaceFixture(t, options) {
  const f = await fixture(t, options);
  const cwd = join(f.project, 'app');
  mkdirSync(cwd);
  writeFileSync(join(cwd, 'entry.txt'), 'source');
  const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { env: f.world, encoding: 'utf8' }).trim();
  git(f.project, 'init', '-q', '-b', 'main');
  git(f.project, 'add', '.');
  git(f.project, '-c', 'user.name=fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'initial');
  const target = join(f.scratch, 'worktrees', 'checked');
  const create = () => {
    git(f.project, 'worktree', 'add', '-q', '--detach', target);
    const marker = join(git(target, 'rev-parse', '--absolute-git-dir'), 'pi-worktree-manager.json');
    writeFileSync(marker, JSON.stringify({ schemaVersion: 1, createdAt: new Date().toISOString() }));
    return marker;
  };
  const project = await f.cli('project', 'add', cwd);
  const host = await f.host();
  await eventually(async () => (await f.cli('status')).relay_online);
  const owner = await Client.connect(f.server.port, 'owner');
  t.after(() => owner.close());
  const { generation } = await pair(f, owner);
  await subscribe(owner, f.device);
  const call = (type, fields) => control(owner, f, generation, type, fields);
  const { slot } = await call('start_slot', { project_id: project.project_id });
  const state = () => f.state().slots.find((item) => item.slot_id === slot.slot_id);
  const entries = () => readFileSync(state().sessionPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  const request = (type, fields) => session(owner, f, slot, sessionFrame(slot, type, fields));
  const hello = async () => {
    const ready = await request('session_hello', { tool_details: 1 });
    assert.equal(ready.type, 'session_ready');
    slot.session_id = ready.session_id;
    slot.leaf_id = ready.leaf_id;
    return ready;
  };
  await hello();
  const send = async (text) => {
    const client_request_id = randomUUID();
    const response = await request('user_message', { leaf_id: slot.leaf_id, client_request_id, text });
    assert.equal(response.status, 'received', JSON.stringify(response));
    return client_request_id;
  };
  const decode = (packet) => packet.type === 'route' && packet.purpose === 'session' && packet.target.endpoint_id === slot.slot_id
    ? decodeServerFrameV2(Buffer.from(packet.ct, 'base64')) : null;
  const push = async (match, timeout = 12000) => decode(await owner.next((packet) => {
    const frame = decode(packet);
    return frame && match(frame);
  }, timeout));
  const transition = (status, continuation) => push((frame) => frame.type === 'workspace_switch' && frame.status === status && frame.continuation === continuation);
  const confirm = async () => {
    const before = slot.session_id;
    const frame = await push((frame) => frame.type === 'workspace_switch' && frame.status !== 'started' && !frame.continuation);
    assert.equal(frame.status, 'completed', JSON.stringify(frame));
    assert.equal(frame.session_id, before);
    await push((notice) => notice.type === 'bye' && notice.reason === 'session_replaced' && notice.session_id === before);
    const ready = await hello();
    assert.equal(ready.session_id, frame.target_session_id);
    assert.notEqual(ready.session_id, before);
    return frame;
  };
  const seed = async () => {
    await send('workspace seed');
    await push((frame) => frame.type === 'timeline_event' && frame.event.kind === 'run_end');
    await hello();
  };
  const restart = async () => {
    const previous = slot.runtime_instance_id;
    const stopped = await call('stop_slot', { slot_id: slot.slot_id, runtime_instance_id: previous });
    assert.equal(stopped.state, 'stopped');
    const resumed = await call('resume_slot', { slot_id: slot.slot_id, session_id: slot.session_id });
    assert.equal(resumed.slot?.session_id, slot.session_id, JSON.stringify(resumed));
    slot.runtime_instance_id = resumed.slot.runtime_instance_id;
    assert.notEqual(previous, slot.runtime_instance_id);
    await hello();
  };
  return { f, host, owner, project, slot, target, cwd, git, create, state, entries, send, request, push, transition, confirm, hello, seed, restart, call };
}
