import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PersistentIdentities } from '../dist/daemon/filesystem-identity.js';
import { Store } from '../dist/daemon/store.js';
import { SlotJournal, slotSummary } from '../dist/daemon/supervisor-journal.js';
import { authorizeWorkspace } from '../dist/daemon/workspace.js';
import { WorktreeService } from '../dist/daemon/worktree-service.js';

function setup(t) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'air-workspaces-'));
  const sessions = join(root, 'agent', 'sessions');
  const sessionDir = join(sessions, 'fixture');
  const source = join(root, 'repo');
  const target = join(root, 'worktrees', 'review');
  const sub = join(target, 'nested');
  const store = Store.init(join(root, 'host'));
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  mkdirSync(sessionDir, { recursive: true });
  mkdirSync(join(source, 'nested'), { recursive: true });
  writeFileSync(join(source, 'nested', 'sample'), 'source');
  const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { env: { HOME: root, PATH: process.env.PATH }, encoding: 'utf8' }).trim();
  git(source, 'init', '-q', '-b', 'main');
  git(source, 'add', '.');
  git(source, '-c', 'user.email=test@example.invalid', '-c', 'user.name=test', 'commit', '-qm', 'initial');
  git(source, 'worktree', 'add', '-q', '--detach', target);
  const marker = join(git(target, 'rev-parse', '--absolute-git-dir'), 'pi-worktree-manager.json');
  writeFileSync(marker, JSON.stringify({ schemaVersion: 1, createdAt: new Date().toISOString() }));
  const addProject = (cwd) => {
    const { dev, ino } = statSync(cwd, { bigint: true });
    const project = { project_id: randomUUID(), name: 'project', cwd, dev: String(dev), ino: String(ino) };
    store.update(state => state.projects.push(project));
    return project;
  };
  const project = addProject(join(source, 'nested'));
  const identities = new PersistentIdentities(() => undefined);
  const journal = new SlotJournal(store, sessions, identities);
  const authorize = (cwd) => authorizeWorkspace(project, cwd, sessions, identities);
  const addSlot = (workspace, state = 'ready') => {
    const session_id = randomUUID();
    const sessionPath = join(sessionDir, `${session_id}.jsonl`);
    writeFileSync(sessionPath, JSON.stringify({ type: 'session', id: session_id, cwd: workspace?.cwd ?? project.cwd }) + '\n');
    const { dev, ino } = statSync(sessionPath, { bigint: true });
    const slot = { slot_id: randomUUID(), project_id: project.project_id, session_id, sessionPath, state, workspace, fileIdentity: `${dev}:${ino}` };
    store.update(draft => draft.slots.push(slot));
    return slot;
  };
  const a = addSlot();
  const b = addSlot();
  const move = (slot, request, operation = slot.slot_id) => journal.workspace(journal.requireSlot(slot.slot_id), operation, request);
  const reserve = { action: 'reserve', cwd: sub, sessionId: randomUUID(), sessionDir };
  const remove = { action: 'remove', cwd: target };
  const release = { action: 'release' };
  return { a, b, project, authorize, move, addProject, addSlot, journal, remove, reserve, release, target, sub, root, marker, git,
    store, sessions, identities };
}

const occupied = { code: 'request_conflict' };
const volume = '131c08d4-1bd2-4c10-9bba-3b0e48cd8d66';
const otherVolume = '12345678-0000-4000-8000-000000000000';

test('目标核验在 Git 列表之后重新查卷，仅同一身份源共享同步批次', async (t) => {
  const f = setup(t);
  const owner = Buffer.alloc(32, 7).toString('base64');
  const projectLookups = [];
  const treeLookups = [];
  const identities = new PersistentIdentities((path) => { projectLookups.push(path); return volume; });
  const separate = new PersistentIdentities((path) => { treeLookups.push(path); return otherVolume; });
  const { cwd, dev, ino, project_id } = f.project;
  const persistentIdentity = identities.read(cwd, `${dev}:${ino}`, 'directory', 'project_unavailable');
  f.store.update(draft => {
    draft.aclRevision++;
    draft.owners.push({ publicKey: owner, permissions: {} });
    draft.projects.find(item => item.project_id === project_id).persistentIdentity = persistentIdentity;
  });
  const journal = new SlotJournal(f.store, f.sessions, identities);
  const service = source => new WorktreeService(f.store, journal, f.sessions, join(f.root, 'agent'),
    { HOME: f.root, PATH: process.env.PATH }, source);
  const { worktreeId } = f.authorize(f.target);

  projectLookups.length = 0;
  const shared = await service(identities).target(owner, project_id, worktreeId);
  assert.deepEqual(projectLookups, [cwd, cwd]);
  assert.equal(shared.workspace.persistentIdentity.volumeUuid, volume);

  projectLookups.length = 0;
  const independent = await service(separate).target(owner, project_id, worktreeId);
  assert.deepEqual(projectLookups, [cwd, cwd]);
  assert.deepEqual(treeLookups, [f.target]);
  assert.equal(independent.workspace.persistentIdentity.volumeUuid, otherVolume);
});

test('执行租约单次查同卷一次，但下一次重新查卷且仍拒绝第二个目录身份变化', (t) => {
  const f = setup(t);
  const seen = [];
  let mounted = volume;
  const identities = new PersistentIdentities((path) => { seen.push(path); return mounted; });
  const journal = new SlotJournal(f.store, f.sessions, identities);
  const slot = f.addSlot(authorizeWorkspace(f.project, f.sub, f.sessions, identities));
  seen.length = 0;
  assert.equal(journal.checkExecutionLease(slot).project_id, f.project.project_id);
  assert.deepEqual(seen, [f.project.cwd]);

  mounted = otherVolume;
  assert.throws(() => journal.checkExecutionLease(slot), { code: 'project_unavailable' });
  assert.deepEqual(seen, [f.project.cwd, f.project.cwd]);

  mounted = volume;
  renameSync(f.sub, `${f.sub}.previous`);
  mkdirSync(f.sub);
  assert.throws(() => journal.checkExecutionLease(slot), { code: 'project_unavailable' });
  assert.deepEqual(seen, [f.project.cwd, f.project.cwd, f.project.cwd]);
});

test('迁入预留与移除保护双向互斥，子目录启动、恢复与已有文件接管均受限', (t) => {
  const f = setup(t);
  const { move, a, b, reserve, remove, release } = f;
  const project = f.addProject(f.sub);
  const stopped = f.addSlot(f.authorize(f.sub), 'stopped');
  const open = { action: 'open', sessionPath: stopped.sessionPath };
  const prepared = f.journal.prepareResume(stopped);
  move(a, reserve);
  assert.throws(() => move(b, remove), occupied);
  assert.throws(() => move(b, { ...reserve, cwd: f.target }), occupied);
  assert.throws(() => move(a, release, randomUUID()), occupied);
  move(a, release);
  move(b, remove);
  assert.throws(() => move(a, reserve), occupied);
  assert.throws(() => move(a, open), occupied);
  assert.throws(() => f.journal.prepareStart(project.project_id), occupied);
  assert.throws(() => f.journal.prepareResume(stopped), occupied);
  assert.throws(() => f.journal.persistIntent('', randomUUID(), '', prepared, randomUUID()), occupied);
  move(b, release);
  move(a, open);
  assert.throws(() => f.journal.prepareResume(stopped), occupied);
  assert.throws(() => move(b, open), occupied);
  assert.throws(() => move(b, remove), occupied);
  f.store.update(draft => { draft.slots.find(item => item.slot_id === a.slot_id).pinnedAt = 100; });
  const acquired = move(a, { ...open, action: 'activate', cwd: f.sub, sessionId: stopped.session_id });
  assert.equal(acquired.workspace.cwd, f.sub);
  assert.equal('pinned_at' in slotSummary(acquired), false, '接管不同会话不能继承旧会话的置顶');
  const worktree_id = stopped.workspace.worktreeId;
  assert.match(worktree_id, /^[a-f0-9]{64}$/);
  assert.deepEqual(slotSummary(acquired).workspace, { kind: 'worktree', name: 'review', available: true, worktree_id });
  assert.deepEqual(slotSummary(f.addSlot(f.authorize(f.project.cwd))).workspace, { kind: 'main', name: 'nested', available: true });
  assert.throws(() => f.journal.prepareResume(stopped), occupied);
  assert.throws(() => move(b, remove), occupied);
});

for (const state of ['starting', 'running', 'stopping', 'unknown']) {
  test(`工作树子目录 ${state} 写者阻止移除和接管`, (t) => {
    const f = setup(t);
    const other = f.addSlot(f.authorize(f.sub), state);
    const code = state === 'unknown' ? 'slot_unknown' : 'slot_active';
    assert.equal(f.journal.occupancy(f.target), code);
    assert.throws(() => f.journal.prepareStart(f.project.project_id, f.authorize(f.target)), { code });
    assert.throws(() => f.move(f.a, f.remove), occupied);
    assert.throws(() => f.move(f.a, { action: 'open', sessionPath: other.sessionPath }), occupied);
  });
}

test('无法确认写者退出时工作树不可用，清理被拒绝且不改变 unknown 槽位', async (t) => {
  const f = setup(t);
  const owner = Buffer.alloc(32, 7).toString('base64');
  f.store.update(draft => {
    draft.aclRevision++;
    draft.owners.push({ publicKey: owner, permissions: {} });
  });
  const unknown = f.addSlot(f.authorize(f.sub), 'unknown');
  const service = new WorktreeService(f.store, f.journal, f.sessions, join(f.root, 'agent'),
    { HOME: f.root, PATH: process.env.PATH }, f.identities);
  const { project_id } = f.project;
  const { items: [tree] } = await service.list(owner, project_id);
  assert.equal(tree.status, 'unavailable');
  await assert.rejects(service.write(owner, { type: 'remove_worktree', control_version: 2, project_id,
    request_id: randomUUID(), channel_id: 'test', worktree_id: tree.worktree_id, head: tree.head, confirmed: true }),
    { code: 'slot_unknown' });
  assert.equal(f.journal.requireSlot(unknown.slot_id).state, 'unknown');
  assert.equal(realpathSync(f.target), f.target);
});

test('已停止槽位不阻止清理，删除后历史文件仍在，同路径重建也不能恢复', (t) => {
  const f = setup(t);
  const stopped = f.addSlot(f.authorize(f.sub), 'stopped');
  f.move(f.a, f.remove);
  f.git(f.project.cwd, 'worktree', 'remove', f.target);
  f.move(f.a, f.release);
  assert.deepEqual(slotSummary(stopped).workspace, {
    kind: 'worktree', name: 'review', available: false, worktree_id: stopped.workspace.worktreeId,
  });
  assert.throws(() => f.journal.prepareResume(stopped), { code: 'project_unavailable' });
  mkdirSync(f.sub, { recursive: true });
  assert.equal(slotSummary(stopped).workspace.available, false);
  assert.throws(() => f.journal.prepareResume(stopped), { code: 'project_unavailable' });
  assert.equal(JSON.parse(readFileSync(stopped.sessionPath)).id, stopped.session_id);
});

test('已停止槽位释放写锁但不允许同路径同 ID 的替换文件冒充原件', (t) => {
  const f = setup(t);
  const stopped = f.addSlot(f.authorize(f.sub), 'stopped');
  const path = stopped.sessionPath;
  renameSync(path, `${path}.previous`);
  writeFileSync(path, readFileSync(`${path}.previous`));
  assert.throws(() => f.move(f.a, { action: 'open', sessionPath: path }), { code: 'stale' });
});

test('无效标记、跨仓库、工作树根以外与存储目录别名不取得预留', (t) => {
  const f = setup(t);
  const denied = { code: 'project_unavailable' };
  const outside = join(f.root, 'outside');
  f.git(f.project.cwd, 'worktree', 'add', '-q', '--detach', outside);
  const other = join(f.root, 'worktrees', 'other');
  mkdirSync(other);
  f.git(other, 'init', '-qb', 'main');
  for (const cwd of [outside, other]) assert.throws(() => f.move(f.a, { ...f.reserve, cwd }), denied);
  const alias = join(f.reserve.sessionDir, '..', 'alias');
  symlinkSync(f.reserve.sessionDir, alias);
  assert.throws(() => f.move(f.a, { ...f.reserve, sessionDir: alias }), { code: 'stale' });
  writeFileSync(f.marker, '{}');
  assert.throws(() => f.move(f.a, f.reserve), denied);
  assert.throws(() => f.move(f.a, f.remove), denied);
  assert.equal(f.journal.requireSlot(f.a.slot_id).workspaceLease, undefined);
});

test('派生复核要求父会话、ID 与已预留目录，激活前再次检查文件身份', (t) => {
  const { a, move, reserve, journal } = setup(t);
  const sessionPath = join(reserve.sessionDir, 'fork.jsonl');
  const header = { type: 'session', id: reserve.sessionId, cwd: reserve.cwd, parentSession: a.sessionPath };
  const verify = { action: 'verify', sessionPath };
  move(a, reserve);
  writeFileSync(sessionPath, JSON.stringify({ ...header, parentSession: 'other' }));
  assert.throws(() => move(a, verify), { code: 'stale' });
  writeFileSync(sessionPath, JSON.stringify(header));
  move(a, verify);
  renameSync(sessionPath, `${sessionPath}.previous`);
  writeFileSync(sessionPath, JSON.stringify(header));
  assert.throws(() => move(a, { action: 'activate', sessionId: header.id, cwd: header.cwd, sessionPath }), { code: 'stale' });
  assert.equal(journal.requireSlot(a.slot_id).session_id, a.session_id);
});
