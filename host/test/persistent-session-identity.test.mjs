import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { linkSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PersistentIdentities } from '../dist/daemon/filesystem-identity.js';
import { executeLocal } from '../dist/daemon/local.js';
import { Store } from '../dist/daemon/store.js';
import { nativeVersion } from '../dist/daemon/supervisor-ipc.js';
import { SlotJournal } from '../dist/daemon/supervisor-journal.js';
import { Supervisor } from '../dist/daemon/supervisor.js';

const VOLUME_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const VOLUME_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const OWNER = Buffer.alloc(32, 42).toString('base64');

function raw(path) {
  const { dev, ino } = statSync(path, { bigint: true });
  return `${dev}:${ino}`;
}

function shiftedDevice(identity) {
  const [dev, ino] = identity.split(':');
  return `${BigInt(dev) + 1n}:${ino}`;
}

function setup(t) {
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'air-persistent-'));
  const cwd = join(scratch, 'project');
  const agentDir = join(scratch, 'agent');
  const sessions = join(agentDir, 'sessions');
  mkdirSync(cwd);
  mkdirSync(sessions, { recursive: true });
  const store = Store.init(join(scratch, 'host'));
  t.after(() => {
    store.close();
    rmSync(scratch, { recursive: true, force: true });
  });
  const [dev, ino] = raw(cwd).split(':');
  const project = { project_id: randomUUID(), name: 'project', cwd, dev, ino };
  const volumes = new Map();
  const lookups = [];
  const identities = new PersistentIdentities((path) => {
    lookups.push(path);
    return volumes.has(path) ? volumes.get(path) : VOLUME_A;
  });
  store.update((draft) => {
    draft.projects.push(project);
    draft.owners.push({ publicKey: OWNER, permissions: {} });
    draft.aclRevision++;
  });
  const journal = new SlotJournal(store, sessions, identities);
  const add = (path) => executeLocal({
    store, agentDir, unavailableProjects: new Set(), accepting: () => true, persistentIdentities: identities,
  }, { command: 'project-add', path });
  return { scratch, cwd, agentDir, sessions, store, project, volumes, lookups, identities, journal, add };
}

function stoppedFile(f, extra = {}) {
  const slot_id = randomUUID();
  const session_id = randomUUID();
  const sessionPath = join(f.sessions, `${session_id}.jsonl`);
  writeFileSync(sessionPath, 'native fixture');
  const slot = { slot_id, project_id: f.project.project_id, session_id, sessionPath, state: 'stopped', ...extra };
  f.store.update((draft) => draft.slots.push(slot));
  return { ...slot, request: { type: 'resume_slot', request_id: randomUUID(), slot_id, session_id } };
}

test('project-add 补全同路径未漂移登记，已持久化身份不回退旧 dev:ino', async (t) => {
  const f = setup(t);
  const expected = { project_id: f.project.project_id, name: f.project.name };
  assert.deepEqual(await f.add(f.cwd), expected);
  const saved = f.store.state.projects[0].persistentIdentity;
  assert.equal(saved.volumeUuid, VOLUME_A);
  f.store.update((draft) => { draft.projects[0].dev = shiftedDevice(raw(f.cwd)).split(':')[0]; });
  assert.deepEqual(await f.add(f.cwd), expected);
  assert.equal(f.journal.prepareStart(f.project.project_id).project.project_id, f.project.project_id);

  f.store.update((draft) => { draft.projects[0].dev = f.project.dev; });
  for (const volume of [VOLUME_B, undefined]) {
    f.volumes.set(f.cwd, volume);
    await assert.rejects(f.add(f.cwd), { code: 'project_unavailable' });
    assert.throws(() => f.journal.prepareStart(f.project.project_id), { code: 'project_unavailable' });
    assert.deepEqual(f.store.state.projects[0].persistentIdentity, saved);
  }
});

test('project-add 以稳定身份识别不同登记路径的别名，不把旧 raw 设备号重用当作重复', async (t) => {
  const f = setup(t);
  const candidate = join(f.scratch, 'new-project');
  mkdirSync(candidate);
  const [dev, ino] = raw(candidate).split(':');
  const current = f.identities.read(candidate, raw(candidate), 'directory', 'fixture');
  f.store.update((draft) => Object.assign(draft.projects[0], { dev, ino, persistentIdentity: current }));
  await assert.rejects(f.add(candidate), { code: 'project_unavailable' });
  f.volumes.set(candidate, VOLUME_B);
  assert.notEqual((await f.add(candidate)).project_id, f.project.project_id);
  assert.equal(f.store.state.projects.length, 2);
});

test('legacy 仅以原 raw 精确通过，并只在 intent 懒补身份；无 raw 的旧槽保留恢复语义', async (t) => {
  const f = setup(t);
  const old = stoppedFile(f);
  const original = raw(old.sessionPath);
  f.store.update((draft) => {
    draft.projects[0].dev = shiftedDevice(raw(f.cwd)).split(':')[0];
    draft.slots[0].fileIdentity = shiftedDevice(original);
  });
  await assert.rejects(f.add(f.cwd), { code: 'project_unavailable' });
  assert.throws(() => f.journal.prepareStart(f.project.project_id), { code: 'project_unavailable' });
  f.store.update((draft) => { draft.projects[0].dev = f.project.dev; });
  assert.throws(() => f.journal.prepareResume(old.request), { code: 'stale' });
  assert.equal(f.store.state.projects[0].persistentIdentity, undefined);
  assert.equal(f.store.state.slots[0].persistentFileIdentity, undefined);

  f.store.update((draft) => { draft.slots[0].fileIdentity = original; });
  const unbound = stoppedFile(f, { state: 'failed' });
  const unboundPlan = f.journal.prepareResume(unbound.request);
  assert.equal(unboundPlan.fileIdentity, raw(unbound.sessionPath));
  assert.equal(unboundPlan.seedFileIdentity, undefined);
  f.journal.persistIntent(OWNER, unbound.request.request_id, '{}', unboundPlan, randomUUID());
  assert.equal(f.journal.requireSlot(unbound.slot_id).persistentFileIdentity, undefined);

  const plan = f.journal.prepareResume(old.request);
  assert.equal(f.journal.requireSlot(old.slot_id).persistentFileIdentity, undefined);
  f.journal.persistIntent(OWNER, old.request.request_id, '{}', plan, randomUUID());
  assert.equal(f.store.state.projects[0].persistentIdentity.volumeUuid, VOLUME_A);
  assert.equal(f.journal.requireSlot(old.slot_id).persistentFileIdentity.volumeUuid, VOLUME_A);
});

test('稳定会话验证 UUID、inode 和 birthtime；恢复意图保留当前 boot 的 raw 租约身份', (t) => {
  const f = setup(t);
  const old = stoppedFile(f);
  const original = raw(old.sessionPath);
  const stable = f.identities.read(old.sessionPath, original, 'file', 'fixture');
  f.store.update((draft) => Object.assign(draft.slots[0], { fileIdentity: original, persistentFileIdentity: stable }));
  for (const volume of [VOLUME_B, undefined]) {
    f.volumes.set(old.sessionPath, volume);
    assert.throws(() => f.journal.prepareResume(old.request), { code: 'stale' });
  }
  f.volumes.set(old.sessionPath, VOLUME_A);
  f.store.update((draft) => { draft.slots[0].persistentFileIdentity.birthtimeNs = String(BigInt(stable.birthtimeNs) + 1n); });
  assert.throws(() => f.journal.prepareResume(old.request), { code: 'stale' });
  f.store.update((draft) => {
    draft.slots[0].persistentFileIdentity = stable;
    draft.slots[0].fileIdentity = shiftedDevice(original);
  });
  const plan = f.journal.prepareResume(old.request);
  assert.equal(plan.fileIdentity, original);
  f.journal.persistIntent(OWNER, old.request.request_id, '{}', plan, randomUUID());
  assert.equal(f.journal.requireSlot(old.slot_id).fileIdentity, original);
  assert.deepEqual(f.journal.requireSlot(old.slot_id).persistentFileIdentity, stable);
  f.store.update((draft) => { draft.slots[0].state = 'stopped'; delete draft.slots[0].runtime_instance_id; });
  renameSync(old.sessionPath, `${old.sessionPath}.saved`);
  writeFileSync(old.sessionPath, 'replacement');
  assert.notEqual(raw(old.sessionPath), original);
  assert.throws(() => f.journal.prepareResume(old.request), { code: 'stale' });
});

test('空闲回收按会话文件独立核验卷身份，不能借用项目目录的查卷结果', (t) => {
  const f = setup(t);
  const { sessionPath, session_id } = stoppedFile(f, { state: 'running', runtime_instance_id: randomUUID() });
  writeFileSync(sessionPath, JSON.stringify({ type: 'session', id: session_id, cwd: f.cwd }) + '\n');
  const fileIdentity = raw(sessionPath);
  const persistentFileIdentity = f.identities.read(sessionPath, fileIdentity, 'file', 'fixture');
  f.store.update((draft) => Object.assign(draft.slots[0], { fileIdentity, persistentFileIdentity }));
  const version = nativeVersion(statSync(sessionPath, { bigint: true }));
  const check = () => f.journal.checkIdleLease(f.store.state.slots[0], version);
  assert.doesNotThrow(check);
  for (const volume of [VOLUME_B, undefined]) {
    f.volumes.set(sessionPath, volume);
    assert.throws(check, { code: 'stale' });
  }
});

test('重启把上一代活跃槽保留为 unknown：不探测它的恢复资格，且继续阻断硬链别名', async (t) => {
  const f = setup(t);
  const old = stoppedFile(f, { state: 'running', runtime_instance_id: randomUUID() });
  const alias = stoppedFile(f);
  rmSync(alias.sessionPath);
  linkSync(old.sessionPath, alias.sessionPath);
  const previous = shiftedDevice(raw(old.sessionPath));
  f.store.update((draft) => { draft.slots[0].fileIdentity = previous; });
  const supervisor = new Supervisor(f.store, { agentDir: f.agentDir, onEndpoint() {}, persistentIdentities: f.identities });
  await assert.rejects(supervisor.start(OWNER, old.request), { code: 'slot_unknown' });
  assert.deepEqual(f.lookups, []);
  await assert.rejects(supervisor.start(OWNER, alias.request), { code: 'request_conflict' });
  const unknown = f.journal.requireSlot(old.slot_id);
  assert.equal(unknown.state, 'unknown');
  assert.equal(unknown.fileIdentity, previous);
  assert.equal(unknown.persistentFileIdentity, undefined);
  assert.equal(f.store.state.operations.length, 0);
});

test('已确认写者在 ready 补文件身份，clean stop 与独立新建保留旧原件身份', async (t) => {
  const f = setup(t);
  const workerEntry = join(f.scratch, 'worker.mjs');
  writeFileSync(workerEntry, `import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
let id;
process.on('message', (msg) => {
  if (msg.type === 'init') {
    id = msg.sessionId;
    process.send({ type: 'environment_ready' });
    process.send({ type: 'plan', sessionPath: join(msg.agentDir, 'sessions', id + '.jsonl') });
  } else if (msg.type === 'grant') {
    writeFileSync(msg.sessionPath, 'new native session', { flag: 'wx' });
    process.send({ type: 'ready', sessionId: id, sessionPath: msg.sessionPath });
  } else if (msg.type === 'stop') {
    process.send({ type: 'disposed' }, () => process.exit(0));
  }
});`);
  const supervisor = new Supervisor(f.store, {
    agentDir: f.agentDir, onEndpoint() {}, persistentIdentities: f.identities, workerEntry,
    env: { HOME: f.scratch, PI_OFFLINE: '1' },
  });
  const start = () => supervisor.start(OWNER, {
    type: 'start_slot', project_id: f.project.project_id, request_id: randomUUID(),
  });
  try {
    const { slot } = await start();
    const saved = f.journal.requireSlot(slot.slot_id);
    assert.equal(saved.persistentFileIdentity.volumeUuid, VOLUME_A);
    renameSync(saved.sessionPath, `${saved.sessionPath}.saved`);
    writeFileSync(saved.sessionPath, 'replacement');
    assert.equal((await supervisor.stop(slot.slot_id, slot.runtime_instance_id)).state, 'stopped');
    const stopped = f.journal.requireSlot(slot.slot_id);
    assert.equal(stopped.fileIdentity, saved.fileIdentity);
    assert.deepEqual(stopped.persistentFileIdentity, saved.persistentFileIdentity);

    const { slot: next } = await start();
    assert.notEqual(next.slot_id, slot.slot_id);
    assert.notEqual(next.session_id, slot.session_id);
    assert.notEqual(next.runtime_instance_id, slot.runtime_instance_id);
    const independent = f.journal.requireSlot(next.slot_id);
    assert.equal(independent.persistentFileIdentity.volumeUuid, VOLUME_A);
    assert.notEqual(independent.fileIdentity, stopped.fileIdentity);
    assert.deepEqual(f.journal.requireSlot(slot.slot_id), stopped);
    assert.throws(() => f.journal.prepareResume({ type: 'resume_slot', slot_id: slot.slot_id, session_id: slot.session_id }), { code: 'stale' });
  } finally { await supervisor.shutdown(); }
});
