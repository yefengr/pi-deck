import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs, { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';
import { PersistentIdentities } from '../dist/daemon/filesystem-identity.js';
import { Store } from '../dist/daemon/store.js';
import { SlotJournal } from '../dist/daemon/supervisor-journal.js';

const BACKUP_NAME = /^state\.before-apfs-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.json$/;
const VOLUME = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OWNER = Buffer.alloc(32, 42).toString('base64');

function fixture(t) {
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'deck-state-upgrade-'));
  const root = join(scratch, 'host');
  const cwd = join(scratch, 'project');
  const sessions = join(scratch, 'agent', 'sessions');
  const statePath = join(root, 'state.json');
  let store;
  t.after(() => {
    store?.close();
    rmSync(scratch, { recursive: true, force: true });
  });
  mkdirSync(cwd);
  mkdirSync(sessions, { recursive: true });
  const { dev, ino } = statSync(cwd, { bigint: true });
  const project = { project_id: randomUUID(), name: 'Project', cwd, dev: String(dev), ino: String(ino) };
  const session_id = randomUUID();
  const sessionPath = join(sessions, `${session_id}.jsonl`);
  const nativeBytes = Buffer.from(`${JSON.stringify({ type: 'session', id: session_id, cwd })}\n`);
  writeFileSync(sessionPath, nativeBytes);
  const file = statSync(sessionPath, { bigint: true });
  const slot = { slot_id: randomUUID(), project_id: project.project_id, session_id,
    state: 'stopped', sessionPath, fileIdentity: `${file.dev}:${file.ino}` };
  store = Store.init(root);
  store.update((draft) => {
    draft.projects.push(project);
    draft.slots.push(slot);
    draft.owners.push({ publicKey: OWNER, permissions: {} });
    draft.aclRevision++;
    draft.operations.push({ ownerId: OWNER, requestId: 'previous-start', operation: 'start_slot',
      params: '{}', slotId: slot.slot_id, status: 'started' });
  });
  const backups = () => readdirSync(root).filter((name) => name.startsWith('state.before-apfs-')).sort();
  assert.deepEqual(backups(), []);
  const legacy = structuredClone(store.state);
  // 使用不等于 Store 序列化结果的字节，防止重新序列化的备份误通过。
  const before = Buffer.from(`${JSON.stringify(legacy, null, 2)}\n`);
  const identities = new PersistentIdentities(() => VOLUME);
  function reopen(bytes) {
    store.close();
    writeFileSync(statePath, bytes);
    store = Store.open(root);
  }
  reopen(before);
  return { root, project, slot, nativeBytes, legacy, before, backups, reopen, statePath,
    get store() { return store; },
    get journal() { return new SlotJournal(store, sessions, identities); },
  };
}

function assertBackup(f, name) {
  assert.match(name, BACKUP_NAME);
  const path = join(f.root, name);
  const bytes = readFileSync(path);
  assert.deepEqual(bytes, f.before);
  assert.deepEqual(JSON.parse(bytes), f.legacy);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  return bytes;
}

function persistStart(f) {
  const journal = f.journal;
  const plan = journal.prepareStart(f.project.project_id);
  assert.equal(plan.seedProjectIdentity.volumeUuid, VOLUME);
  journal.persistIntent(OWNER, randomUUID(), '{}', plan, randomUUID());
  return plan;
}

test('普通启动首次写入项目稳定身份时保存旧状态原字节，恢复后可以再次独立备份', (t) => {
  const f = fixture(t);
  const journal = f.journal;
  const plan = journal.prepareStart(f.project.project_id);
  assert.equal(plan.seedProjectIdentity.volumeUuid, VOLUME);
  assert.deepEqual(f.backups(), []);
  assert.deepEqual(readFileSync(f.statePath), f.before);
  journal.persistIntent(OWNER, randomUUID(), '{}', plan, randomUUID());

  const [backup] = f.backups();
  assert.equal(f.backups().length, 1);
  const saved = assertBackup(f, backup);
  const after = JSON.parse(readFileSync(f.statePath));
  assert.deepEqual(after.projects, [{ ...f.project, persistentIdentity: plan.seedProjectIdentity }]);
  assert.deepEqual(after.slots[0], f.slot);
  assert.equal(after.slots[1].slot_id, plan.slotId);
  assert.deepEqual(after.owners, f.legacy.owners);
  assert.equal(after.aclRevision, f.legacy.aclRevision);
  assert.equal(after.deviceId, f.legacy.deviceId);
  assert.deepEqual(after.operations[0], f.legacy.operations[0]);
  assert.deepEqual(readFileSync(f.slot.sessionPath), f.nativeBytes);

  f.reopen(saved);
  persistStart(f);
  const names = f.backups();
  assert.equal(names.length, 2);
  assert.ok(names.includes(backup));
  for (const name of names) assertBackup(f, name);
});

test('仅槽位新增稳定文件身份也备份，随后项目新增稳定身份不重复备份', (t) => {
  const f = fixture(t);
  const journal = f.journal;
  f.store.update((draft) => journal.captureSessionIdentity(draft.slots[0], f.slot.sessionPath, 'runtime_error'));
  assert.equal(f.store.state.projects[0].persistentIdentity, undefined);
  assert.equal(f.store.state.slots[0].persistentFileIdentity.volumeUuid, VOLUME);
  const names = f.backups();
  assert.equal(names.length, 1);
  assertBackup(f, names[0]);

  persistStart(f);
  assert.deepEqual(f.backups(), names);
  assertBackup(f, names[0]);
});

test('备份原子替换失败时不写主状态，当前 Store 可在错误解除后重试', (t) => {
  const f = fixture(t);
  const renameSync = fs.renameSync;
  const rename = t.mock.method(fs, 'renameSync', (from, to) => {
    if (BACKUP_NAME.test(basename(to))) throw new Error('fixture backup rename failed');
    return renameSync(from, to);
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => persistStart(f), { code: 'io_error' });
    assert.equal(rename.mock.callCount(), 1);
    assert.deepEqual(readFileSync(f.statePath), f.before);
    assert.deepEqual(f.store.state, f.legacy);
    assert.deepEqual(f.backups(), []);
  } finally {
    rename.mock.restore();
    syncBuiltinESMExports();
  }
  persistStart(f);
  const names = f.backups();
  assert.equal(names.length, 1);
  assertBackup(f, names[0]);
});
