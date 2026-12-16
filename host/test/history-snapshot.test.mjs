import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { CONTROL_VERSION, HISTORY_SNAPSHOT_TTL_MS } from '@pi-deck/protocol/control';
import { getHistorySnapshot, MAX_HISTORY_SNAPSHOT_BYTES } from '../dist/daemon/history-snapshot.js';

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'deck-history-snapshot-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sessionsRoot = join(root, 'sessions');
  await mkdir(sessionsRoot);
  const stat = await lstat(root, { bigint: true });
  const project = { project_id: randomUUID(), cwd: root, name: 'fixture', dev: String(stat.dev), ino: String(stat.ino) };
  const slot = { slot_id: randomUUID(), session_id: randomUUID(), project_id: project.project_id,
    state: 'stopped', sessionPath: join(sessionsRoot, 'planned.jsonl') };
  const state = { owners: [{ publicKey: 'owner' }], projects: [project], slots: [slot], aclRevision: 1 };
  const ctx = { store: { state }, accepting: () => true, unavailableProjects: new Set(),
    supervisor: { sessionsRoot } };
  const connection = new AbortController();
  const request = { type: 'read_session_history', control_version: CONTROL_VERSION, request_id: 'r', channel_id: 'c',
    slot_id: slot.slot_id, session_id: slot.session_id };
  const get = (build, overrides = {}, signal = connection.signal) => getHistorySnapshot(ctx, 'owner', { ...request, ...overrides }, signal, build);
  return { get, request, state, connection, slot };
}

const projection = (bytes = 1) => ({ events: [], leafId: null, fragments: new Map(), bytes });
const pin = (snapshot) => ({ type: 'verify_session_history', snapshot_id: snapshot.id, checkpoint: { event_seq: 1, event_id: 'x' } });

test('同作用域并发去重，最多两项构建；命中不运行投影器', async (t) => {
  const { get } = await fixture(t);
  let builds = 0;
  const releases = [];
  const build = async () => {
    builds++;
    await new Promise(resolve => releases.push(resolve));
    return projection();
  };
  const first = get(build);
  const duplicate = get(build);
  const second = get(build, { channel_id: 'second' });
  await assert.rejects(get(build, { channel_id: 'third' }), { code: 'capacity' });
  assert.equal(builds, 2);
  releases.forEach(resolve => resolve());
  const [a, b, c] = await Promise.all([first, duplicate, second]);
  assert.equal(a.snapshot.id, b.snapshot.id);
  assert.notEqual(a.snapshot.id, c.snapshot.id);
  const hit = await get(() => assert.fail('命中不得再投影'));
  assert.equal(hit.snapshot.id, a.snapshot.id);
});

test('缓存按数量 16 和总投影字节 128 MiB 有限回收，固定快照不能重建', async (t) => {
  const count = await fixture(t);
  const ids = [];
  for (let i = 0; i < 17; i++) ids.push((await count.get(async () => projection(), { channel_id: `c${i}` })).snapshot);
  await assert.rejects(count.get(() => assert.fail('已回收 ID 不得重建'), { ...pin(ids[0]), channel_id: 'c0' }), { code: 'stale' });
  assert.equal((await count.get(() => assert.fail('仍存活'), { ...pin(ids[1]), channel_id: 'c1' })).snapshot.id, ids[1].id);
  const size = await fixture(t);
  const a = (await size.get(async () => projection(MAX_HISTORY_SNAPSHOT_BYTES / 2), { channel_id: 'a' })).snapshot;
  await size.get(async () => projection(MAX_HISTORY_SNAPSHOT_BYTES / 2), { channel_id: 'b' });
  await size.get(async () => projection(1), { channel_id: 'c' });
  await assert.rejects(size.get(() => assert.fail('超总字节必须回收'), { ...pin(a), channel_id: 'a' }), { code: 'stale' });
  await assert.rejects(size.get(async () => projection(MAX_HISTORY_SNAPSHOT_BYTES + 1), { channel_id: 'huge' }), { code: 'capacity' });
});

test('过期、断线、授权和租约变化不保留或交付在途结果', async (t) => {
  const { get, state, connection, slot } = await fixture(t);
  const now = Date.now();
  const clock = t.mock.method(Date, 'now', () => now);
  let release;
  const paused = async () => { await new Promise(resolve => { release = resolve; }); return projection(); };
  const expired = get(paused);
  await Promise.resolve();
  clock.mock.mockImplementation(() => now + HISTORY_SNAPSHOT_TTL_MS);
  release();
  await assert.rejects(expired, { code: 'stale' });
  const revoked = get(paused);
  await Promise.resolve();
  state.aclRevision++;
  release();
  await assert.rejects(revoked, { code: 'unauthorized' });
  const leased = get(paused);
  await Promise.resolve();
  slot.workspaceLease = { action: 'remove', operationId: randomUUID(), workspace: {} };
  release();
  await assert.rejects(leased, { code: 'slot_unknown' });
  delete slot.workspaceLease;
  const disconnected = get(paused);
  await Promise.resolve();
  connection.abort();
  release();
  await assert.rejects(disconnected, { code: 'stale' });
});
