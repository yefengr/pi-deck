import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { PersistentIdentities } from '../dist/daemon/filesystem-identity.js';
import { rebindProject } from '../dist/daemon/project-rebind.js';
import { Store } from '../dist/daemon/store.js';
import { SlotJournal } from '../dist/daemon/supervisor-journal.js';
import { readDirectoryIdentity } from '../dist/daemon/supervisor-paths.js';

const CLI = fileURLToPath(new URL('../dist/cli/main.js', import.meta.url));
const VOLUME = '175b702a-19d8-4cbd-8525-02f250948b05';
const OTHER_VOLUME = '2faed469-3d7b-4c12-9efa-96447039e21d';
const bump = (value) => (BigInt(value) + 1n).toString();

function runtimeIdentity(path, drift = false) {
  const { dev, ino } = statSync(path, { bigint: true });
  return `${drift ? bump(dev) : dev}:${ino}`;
}

function fixture(t) {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'air-rebind-'));
  const root = join(home, 'air');
  const agentDir = join(home, 'agent');
  const sessions = join(agentDir, 'sessions');
  const cwd = join(home, 'project');
  const statePath = join(root, 'state.json');
  mkdirSync(sessions, { recursive: true });
  mkdirSync(cwd);
  const store = Store.init(root);
  t.after(() => { store.close(); rmSync(home, { recursive: true, force: true }); });
  const current = readDirectoryIdentity(cwd, 'project_unavailable');
  const project = { project_id: randomUUID(), name: 'Project', cwd: current.path, dev: bump(current.dev), ino: current.ino };
  const identities = new PersistentIdentities(() => VOLUME);
  return { home, root, agentDir, sessions, statePath, store, project, current, identities,
    rebind: (apply = false, probe = identities) => rebindProject(store, agentDir, project.project_id, apply, probe),
    readState: () => readFileSync(statePath),
  };
}

function nativeSlot(f, { state = 'stopped', header = {}, file, raw } = {}) {
  const session_id = randomUUID();
  const sessionPath = file ?? join(f.sessions, `${session_id}.jsonl`);
  writeFileSync(sessionPath, raw ?? `${JSON.stringify({ type: 'session', id: session_id, cwd: f.project.cwd, ...header })}\n{"type":"synthetic"}\n`);
  return { slot_id: randomUUID(), project_id: f.project.project_id, session_id, state, sessionPath,
    fileIdentity: runtimeIdentity(sessionPath, true) };
}

function resume(journal, slot) {
  return journal.prepareResume({ type: 'resume_slot', slot_id: slot.slot_id, session_id: slot.session_id });
}

test('离线预览不写登记；应用保留原字节备份、配对及 ID，恢复合格槽位且可重复执行', (t) => {
  const f = fixture(t);
  const cwdAlias = join(f.home, 'project-alias');
  symlinkSync(f.project.cwd, cwdAlias);
  const eligible = [nativeSlot(f), nativeSlot(f, { state: 'failed', header: { cwd: cwdAlias } }), nativeSlot(f, { state: 'crashed' })];
  const unknown = { ...nativeSlot(f, { state: 'unknown' }), runtime_instance_id: randomUUID() };
  const otherProject = { ...f.project, project_id: randomUUID(), cwd: f.home, name: 'Other' };
  const otherSlot = { slot_id: randomUUID(), project_id: otherProject.project_id, session_id: randomUUID(), state: 'running' };
  const owner = { publicKey: randomBytes(32).toString('base64'), permissions: {} };
  f.store.update((draft) => {
    draft.owners.push(owner);
    draft.aclRevision++;
    draft.projects.push(f.project, otherProject);
    draft.slots.push(...eligible, unknown, otherSlot);
    draft.operations.push({ ownerId: owner.publicKey, requestId: 'start', operation: 'start_slot', params: '{}',
      slotId: eligible[0].slot_id, status: 'started' });
  });
  const before = f.readState();
  const oldState = structuredClone(f.store.state);
  const nativeFiles = eligible.map(({ sessionPath }) => readFileSync(sessionPath));
  const entries = readdirSync(f.root);
  assert.throws(() => resume(new SlotJournal(f.store, f.sessions, f.identities), eligible[0]), { code: 'project_unavailable' });

  const preview = f.rebind();
  assert.deepEqual(preview, { project_id: f.project.project_id, dry_run: true, project_changed: true,
    slot_changes: eligible.length, skipped_count: 1, skipped: [{ slot_id: unknown.slot_id, reason: 'slot_unknown' }] });
  assert.deepEqual(f.readState(), before);
  assert.deepEqual(readdirSync(f.root), entries);
  const { backup, ...applied } = f.rebind(true);
  assert.deepEqual(applied, { ...preview, dry_run: false });
  assert.equal(backup, basename(backup));
  assert.match(backup, /^state\.rebind-[a-f0-9-]+\.json$/);
  assert.deepEqual(readFileSync(join(f.root, backup)), before);
  assert.equal(statSync(join(f.root, backup)).mode & 0o777, 0o600);
  assert.equal(statSync(f.root).mode & 0o777, 0o700);
  assert.deepEqual(eligible.map(({ sessionPath }) => readFileSync(sessionPath)), nativeFiles);

  f.store.close();
  const reopened = Store.open(f.root);
  try {
    const now = reopened.state;
    const updatedProject = now.projects[0];
    assert.deepEqual(updatedProject, { ...f.project, dev: f.current.dev,
      persistentIdentity: f.identities.read(f.project.cwd, `${f.current.dev}:${f.current.ino}`, 'directory', 'test_directory') });
    assert.equal(updatedProject.persistentIdentity.volumeUuid, VOLUME);
    assert.deepEqual(now.projects[1], otherProject);
    assert.deepEqual(now.slots.slice(-2), [unknown, otherSlot]);
    assert.deepEqual(now.owners, oldState.owners);
    assert.deepEqual(now.operations, oldState.operations);
    assert.equal(now.deviceId, oldState.deviceId);
    assert.equal(now.aclRevision, oldState.aclRevision);
    const journal = new SlotJournal(reopened, f.sessions, f.identities);
    for (const [i, slot] of eligible.entries()) {
      const fileIdentity = runtimeIdentity(slot.sessionPath);
      assert.deepEqual(now.slots[i], { ...slot, fileIdentity,
        persistentFileIdentity: f.identities.read(slot.sessionPath, fileIdentity, 'file', 'test_file') });
      const plan = resume(journal, slot);
      assert.equal(plan.project.project_id, f.project.project_id);
      assert.equal(plan.slotId, slot.slot_id);
      assert.equal(plan.sessionId, slot.session_id);
      assert.equal(plan.sessionPath, slot.sessionPath);
      assert.equal(plan.fileIdentity, fileIdentity);
    }
    assert.throws(() => resume(journal, unknown), { code: 'slot_unknown' });
    const committed = f.readState();
    const again = rebindProject(reopened, f.agentDir, f.project.project_id, true, f.identities);
    assert.deepEqual(again, { ...applied, project_changed: false, slot_changes: 0 });
    assert.deepEqual(f.readState(), committed);
    assert.deepEqual(readdirSync(f.root).filter((name) => name.startsWith('state.rebind-')), [backup]);
  } finally { reopened.close(); }
});

test('已稳定的项目只迁移证据齐全的槽位，逐项跳过异常且摘要不泄露本机资料', (t) => {
  const f = fixture(t);
  const secret = 'private-test-header';
  const stableProject = { ...f.project, dev: f.current.dev,
    persistentIdentity: f.identities.read(f.project.cwd, `${f.current.dev}:${f.current.ino}`, 'directory', 'test_directory') };
  const missing = nativeSlot(f);
  rmSync(missing.sessionPath);
  const actual = nativeSlot(f);
  const fileAlias = join(f.sessions, 'alias.jsonl');
  symlinkSync(actual.sessionPath, fileAlias);
  const directoryAlias = join(f.sessions, 'child-link');
  symlinkSync(f.sessions, directoryAlias);
  const stableMismatch = nativeSlot(f);
  stableMismatch.persistentFileIdentity = {
    ...f.identities.read(stableMismatch.sessionPath, runtimeIdentity(stableMismatch.sessionPath), 'file', 'test_file'),
    volumeUuid: OTHER_VOLUME,
  };
  const noVolume = nativeSlot(f);
  const skipped = [
    [nativeSlot(f, { header: { type: 'message', secret } }), 'invalid_session_header'],
    [nativeSlot(f, { header: { id: randomUUID(), secret } }), 'invalid_session_header'],
    [nativeSlot(f, { header: { cwd: f.home, secret } }), 'invalid_session_header'],
    [nativeSlot(f, { header: { cwd: '.', secret } }), 'invalid_session_header'],
    [nativeSlot(f, { raw: `${' '.repeat(64 * 1024)}${secret}\n` }), 'invalid_session_header'],
    [nativeSlot(f, { file: join(f.home, 'outside.jsonl') }), 'invalid_session_path'],
    [{ ...actual, sessionPath: fileAlias }, 'invalid_session_path'],
    [{ ...actual, slot_id: randomUUID(), sessionPath: join(directoryAlias, basename(actual.sessionPath)) }, 'invalid_session_path'],
    [missing, 'missing_session_file'],
    [{ ...nativeSlot(f), sessionPath: undefined }, 'missing_session_path'],
    [{ ...nativeSlot(f), fileIdentity: 'not:dev-ino' }, 'invalid_file_identity'],
    [{ ...nativeSlot(f), fileIdentity: '0:0' }, 'file_inode_mismatch'],
    [noVolume, 'file_identity_unavailable'],
    [stableMismatch, 'persistent_file_identity_mismatch'],
  ];
  const eligible = nativeSlot(f);
  f.store.update((draft) => { draft.projects.push(stableProject); draft.slots.push(...skipped.map(([slot]) => slot), eligible); });
  const untouched = structuredClone(f.store.state.slots.slice(0, -1));
  const probe = new PersistentIdentities((target) => target === noVolume.sessionPath ? undefined : VOLUME);
  const summary = f.rebind(true, probe);
  assert.equal(summary.project_changed, false);
  assert.equal(summary.slot_changes, 1);
  assert.equal(summary.skipped_count, skipped.length);
  assert.deepEqual(summary.skipped, skipped.map(([slot, reason]) => ({ slot_id: slot.slot_id, reason })));
  assert.ok(!JSON.stringify(summary).includes(f.home) && !JSON.stringify(summary).includes(secret));
  assert.deepEqual(f.store.state.slots.slice(0, -1), untouched);
  assert.equal(f.store.state.slots.at(-1).persistentFileIdentity.volumeUuid, VOLUME);
});

test('拒绝项目路径、inode、卷或最后一次稳定身份不符；任何活跃槽位都阻止修改与备份', (t) => {
  const f = fixture(t);
  const pathAlias = join(f.home, 'project-alias');
  symlinkSync(f.project.cwd, pathAlias);
  const stable = f.identities.read(f.project.cwd, `${f.current.dev}:${f.current.ino}`, 'directory', 'test_directory');
  let projectProbes = 0;
  const changingVolume = new PersistentIdentities(() => ++projectProbes === 1 ? VOLUME : OTHER_VOLUME);
  const cases = [
    [{ cwd: pathAlias }, [], f.identities, 'project_unavailable'],
    [{ ino: bump(f.project.ino) }, [], f.identities, 'project_unavailable'],
    [{}, [], new PersistentIdentities(() => undefined), 'project_identity_unavailable'],
    [{ persistentIdentity: { ...stable, volumeUuid: OTHER_VOLUME } }, [], f.identities, 'project_unavailable'],
    [{}, [], changingVolume, 'project_unavailable'],
    ...['starting', 'ready', 'running', 'stopping'].map((state) => [{}, [nativeSlot(f, { state })], f.identities, 'stop_workers_first']),
  ];
  for (const [changes, slots, probe, code] of cases) {
    f.store.update((draft) => { draft.projects = [{ ...f.project, ...changes }]; draft.slots = slots; });
    const before = f.readState();
    assert.throws(() => f.rebind(true, probe), { code });
    assert.deepEqual(f.readState(), before);
    assert.ok(!readdirSync(f.root).some((name) => name.startsWith('state.rebind-')));
  }
  assert.equal(projectProbes, 2);
});

test('首行校验后文件在身份读取期间被写入时，保持槽位不变', (t) => {
  const f = fixture(t);
  const slot = nativeSlot(f);
  const stableProject = { ...f.project, dev: f.current.dev,
    persistentIdentity: f.identities.read(f.project.cwd, `${f.current.dev}:${f.current.ino}`, 'directory', 'test_directory') };
  f.store.update((draft) => { draft.projects.push(stableProject); draft.slots.push(slot); });
  const before = f.readState();
  const probe = new PersistentIdentities((target) => {
    if (target === slot.sessionPath) writeFileSync(target, 'concurrent fixture write');
    return VOLUME;
  });
  const summary = f.rebind(true, probe);
  assert.deepEqual(summary.skipped, [{ slot_id: slot.slot_id, reason: 'file_changed' }]);
  assert.equal(summary.backup, undefined);
  assert.deepEqual(f.readState(), before);
});

test('sessions 根目录被替换成链接时，不迁移任何指向该树的槽位', (t) => {
  const f = fixture(t);
  const slot = nativeSlot(f);
  const relocated = join(f.home, 'outside-sessions');
  renameSync(f.sessions, relocated);
  symlinkSync(relocated, f.sessions);
  f.store.update((draft) => { draft.projects.push(f.project); draft.slots.push(slot); });
  assert.deepEqual(f.rebind(true).skipped, [{ slot_id: slot.slot_id, reason: 'invalid_session_path' }]);
  assert.deepEqual(f.store.state.slots, [slot]);
});

test('CLI 仅接受放在项目 ID 之后的 --apply，且预览与应用均服从进程间独占锁', (t) => {
  const f = fixture(t);
  const id = f.project.project_id;
  const env = { HOME: join(f.home, 'isolated-home'), NODE_NO_WARNINGS: '1' };
  mkdirSync(env.HOME, { mode: 0o700 });
  const cli = (...args) => spawnSync(process.execPath, [CLI, '--data-dir', f.root, '--agent-dir', f.agentDir, ...args],
    { cwd: f.home, env, encoding: 'utf8', timeout: 6000 });
  for (const args of [
    ['--apply'], ['status', '--apply'], ['project', 'list', '--apply'], ['project', 'remove', id, '--apply'],
    ['--apply', 'project', 'rebind', id], ['project', 'rebind', '--apply', id],
    ['project', 'rebind', id, '--apply', '--apply'], ['project', 'rebind', id, '--', '--apply'],
    ['project', 'rebind', id, '--apply=true'], ['project', 'rebind', id, '--force'], ['project', 'rebind', 'invalid-id'],
  ]) {
    const result = cli(...args);
    assert.equal(result.status, 1, `${args.join(' ')}: ${result.error ?? result.stderr}`);
    assert.deepEqual(JSON.parse(result.stderr), { error: 'invalid_command' });
  }
  for (const flags of [[], ['--apply']]) {
    const result = cli('project', 'rebind', id, ...flags);
    assert.equal(result.status, 1, result.error ?? result.stderr);
    assert.deepEqual(JSON.parse(result.stderr), { error: 'lock_busy' });
  }
});
