import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Store } from '../dist/daemon/store.js';

const invalid = { code: 'state_migration_invalid' };
const unavailable = { code: 'state_unavailable' };
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const inode = file => fs.lstatSync(file, { bigint: true }).ino;
const write = (path, bytes) => fs.writeFileSync(path, bytes, { mode: 0o600, flag: 'wx' });

function fixture(t, kind = 'channel', change = () => {}) {
  const scratch = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), 'air-format-'));
  const root = join(scratch, 'host');
  const state = join(root, 'state.json');
  const identity = join(root, 'identity.json');
  const native = join(scratch, 'session.jsonl');
  const side = join(root, 'notification-bindings.json');
  let store;
  t.after(() => {
    store?.close();
    fs.rmSync(scratch, { recursive: true, force: true });
  });
  store = Store.init(root);
  assert.equal(store.state.format, 2);
  store.assertStartable();
  const key = fs.readFileSync(identity);
  assert.equal(JSON.parse(key).format, 1);
  const old = structuredClone(store.state);
  store.close();
  write(native, 'native-session\n');
  write(side, 'private-table\n');
  const owner = Buffer.alloc(32, 3).toString('base64');
  const project_id = randomUUID();
  const slot_id = randomUUID();
  old.format = 1;
  old.aclRevision = 7;
  old.owners.push({ publicKey: owner, permissions: {} });
  old.projects.push({ project_id, name: 'work', cwd: scratch, dev: '1', ino: '2' });
  old.slots.push({ slot_id, project_id, session_id: randomUUID(), state: 'stopped', stopRequested: true,
    workspace: { kind: 'worktree', root: scratch, cwd: scratch, dev: '1', ino: '3', birthtimeNs: '1', worktreeId: 'a'.repeat(64) },
    sessionPath: native, fileIdentity: '1:4' });
  // 未结算请求不是运行代；迁移不处置任何业务台账。
  old.operations.push({ ownerId: owner, requestId: 'pending', operation: 'resume_slot', params: '{}', slotId: slot_id, status: 'intent' });
  change(old);
  const source = Buffer.from(`${JSON.stringify(old, null, 2)}\n`);
  fs.writeFileSync(state, source);
  function reopen() {
    store.close();
    store = Store.open(root);
  }
  reopen();
  const target = Buffer.from(JSON.stringify({ ...store.state, format: 2 }));
  const input = { kind, operationId: randomUUID(), identity: sha(key) };
  const receipt = join(root, `state.${kind}-migration.json`);
  const proof = Buffer.from(JSON.stringify({ schema: 1, ...input, source: sha(source), target: sha(target) }));
  const backup = join(root, `state.before-format-2-${input.operationId}.json`);
  const temp = join(root, `.format-2-${input.operationId}.tmp`);
  return { root, state, identity, native, side, key, old, source, target, input, receipt, proof, backup, temp, reopen,
    get store() { return store; } };
}

function verifySuccess(f) {
  f.store.assertStartable();
  assert.deepEqual(f.store.state, { ...f.old, format: 2 });
  assert.ok(Object.isFrozen(f.store.state.slots[0]));
  assert.deepEqual(fs.readFileSync(f.state), f.target);
  assert.deepEqual(fs.readFileSync(f.backup), f.source);
  for (const path of [f.state, f.backup]) {
    assert.equal(fs.statSync(path).mode & 0o7777, 0o600);
    assert.equal(fs.statSync(path).nlink, 1);
  }
  assert.deepEqual(fs.readFileSync(f.identity), f.key);
  assert.equal(fs.readFileSync(f.native, 'utf8'), 'native-session\n');
  assert.equal(fs.readFileSync(f.side, 'utf8'), 'private-table\n');
  assert.equal(fs.existsSync(f.receipt), false);
  assert.equal(fs.existsSync(f.temp), false);
  assert.equal(fs.readdirSync(f.root).filter(name => name.startsWith('state.before-format-')).length, 1);
}

function reject(f, input = f.input) {
  assert.throws(() => f.store.migrateFormat(input), invalid);
  assert.throws(() => f.store.state, unavailable);
  assert.throws(() => f.store.update(() => {}), unavailable);
  assert.throws(() => f.store.assertStartable(), unavailable);
  assert.throws(() => f.store.migrateFormat(input), unavailable);
}

test('格式 1 只读打开，不准启动或普通升降级；迁移只改格式，完成后重入不改原件', t => {
  const f = fixture(t);
  assert.equal(f.store.state.format, 1);
  assert.throws(() => f.store.assertStartable(), { code: 'state_migration_required' });
  assert.throws(() => f.store.update(draft => { draft.format = 2; }), { code: 'invalid_state' });
  assert.deepEqual(fs.readFileSync(f.state), f.source);
  f.store.migrateFormat(f.input);
  verifySuccess(f);
  const before = [inode(f.state), inode(f.backup)];
  f.reopen();
  assert.throws(() => f.store.update(draft => { draft.format = 1; }), { code: 'invalid_state' });
  f.store.migrateFormat(f.input);
  f.store.migrateFormat({ ...f.input, operationId: randomUUID() });
  assert.deepEqual([inode(f.state), inode(f.backup)], before);
  verifySuccess(f);
  f.store.close();
  for (const format of [0, 3, '2', null]) {
    fs.writeFileSync(f.state, JSON.stringify({ ...f.old, format }));
    assert.throws(() => Store.open(f.root), { code: 'state_corrupt' });
  }
});

test('只有独占锁仍有效、身份匹配且登记字节未变才能迁移', t => {
  const f = fixture(t);
  for (const input of [{ ...f.input, identity: 'f'.repeat(64) }, { ...f.input, operationId: '../bad' },
    { ...f.input, operationId: '00000000-0000-1000-8000-000000000000' }, { ...f.input, kind: 'other' }]) {
    reject(f, input);
    f.reopen();
  }
  fs.appendFileSync(f.identity, '\n');
  reject(f);
  fs.writeFileSync(f.identity, f.key);
  f.reopen();
  fs.appendFileSync(f.state, ' ');
  reject(f);
  fs.writeFileSync(f.state, f.source);
  f.reopen();
  const lock = join(f.root, 'lock.db');
  fs.renameSync(lock, `${lock}.old`);
  write(lock, '');
  reject(f);
  assert.deepEqual(fs.readFileSync(f.state), f.source);
  assert.equal(fs.existsSync(f.receipt), false);
});

test('活动槽位、unknown、进程组、运行代和工作树租约分别阻塞迁移', t => {
  for (const change of [slot => { slot.state = 'running'; }, slot => { slot.state = 'unknown'; },
    slot => { slot.workerGroup = { bootId: randomUUID(), pgid: 42, runtimeId: randomUUID() }; },
    slot => { slot.runtime_instance_id = randomUUID(); },
    slot => { slot.workspaceLease = { operationId: randomUUID(), action: 'remove', workspace: slot.workspace }; }]) {
    const f = fixture(t, 'maintenance', old => change(old.slots[0]));
    reject(f);
    assert.equal(fs.existsSync(f.receipt), false);
    assert.deepEqual(fs.readFileSync(f.state), f.source);
  }
});

test('socket、SQLite 日志、未知暂存、无凭据备份和同名暂存一律留在原处', t => {
  const f = fixture(t);
  for (const file of [f.temp, f.backup, ...['air.sock', 'lock.db-journal', 'lock.db-wal', 'lock.db-shm',
    '.state.json.1.abc.tmp', '.identity.json.1.abc.tmp', '.format-2-unknown.tmp', 'state.unknown-migration.json']
    .map(name => join(f.root, name))]) {
    write(file, f.source);
    reject(f);
    assert.deepEqual(fs.readFileSync(file), f.source);
    assert.equal(fs.existsSync(f.receipt), false);
    fs.unlinkSync(file);
    f.reopen();
  }
  f.store.migrateFormat(f.input);
  write(f.temp, '');
  assert.throws(() => f.store.assertStartable(), invalid);
  reject(f);
  assert.ok(fs.existsSync(f.temp));
});

test('持锁前发现 SQLite 日志不得交由 SQLite 自动恢复或移除', t => {
  const f = fixture(t);
  f.store.close();
  for (const suffix of ['journal', 'wal', 'shm']) {
    const path = join(f.root, `lock.db-${suffix}`);
    write(path, 'unrecognized');
    assert.throws(() => Store.open(f.root), { code: 'lock_invalid' });
    assert.equal(fs.readFileSync(path, 'utf8'), 'unrecognized');
    fs.unlinkSync(path);
  }
});

// 注入真实文件操作的中断点，不给 Store 添加测试入口。
function interrupt(t, f, path, phase) {
  const { openSync, writeFileSync, fsyncSync, renameSync, unlinkSync } = fs;
  let fd;
  let interrupted = false;
  function fail() { interrupted = true; throw new Error('fixture interruption'); }
  const mocks = [
    t.mock.method(fs, 'openSync', (name, flags, ...rest) => {
      const file = openSync(name, flags, ...rest);
      if (name === path && (flags & fs.constants.O_EXCL)) {
        fd = file;
        if (phase === 'create') { fs.closeSync(file); fail(); }
      }
      return file;
    }),
    t.mock.method(fs, 'writeFileSync', (file, bytes, ...rest) => {
      if (file === fd && phase === 'write') { writeFileSync(file, bytes.subarray(0, 17)); fail(); }
      return writeFileSync(file, bytes, ...rest);
    }),
    t.mock.method(fs, 'fsyncSync', file => {
      fsyncSync(file);
      if (file === fd && phase === 'sync') fail();
    }),
    t.mock.method(fs, 'renameSync', (from, to) => {
      renameSync(from, to);
      if (from === path && phase === 'rename') fail();
    }),
    t.mock.method(fs, 'unlinkSync', name => {
      if (name === path && phase === 'cleanup') fail();
      unlinkSync(name);
    }),
  ];
  syncBuiltinESMExports();
  try {
    reject(f);
    assert.ok(interrupted, `未触发中断点 ${phase}`);
  } finally {
    for (const mock of mocks) mock.mock.restore();
    syncBuiltinESMExports();
  }
}

for (const kind of ['channel', 'maintenance']) {
  for (const phase of ['create', 'write', 'sync', 'rename', 'cleanup']) {
    test(`${kind} 暂存 ${phase} 中断：仅同一事务能恢复，不覆盖已替换的目标`, t => {
      const f = fixture(t, kind);
      const committed = ['rename', 'cleanup'].includes(phase);
      interrupt(t, f, phase === 'cleanup' ? f.receipt : f.temp, phase);
      const original = inode(f.state);
      const backup = inode(f.backup);
      assert.deepEqual(fs.readFileSync(f.state), committed ? f.target : f.source);
      assert.deepEqual(fs.readFileSync(f.receipt), f.proof);
      assert.equal(fs.statSync(f.receipt).mode & 0o7777, 0o600);
      assert.deepEqual(fs.readFileSync(f.backup), f.source);
      if (!committed) {
        const expected = phase === 'create' ? 0 : phase === 'write' ? 17 : f.target.length;
        assert.deepEqual(fs.readFileSync(f.temp), f.target.subarray(0, expected));
      }
      f.reopen();
      assert.throws(() => f.store.assertStartable(), committed ? invalid : { code: 'state_migration_required' });
      assert.throws(() => f.store.update(() => {}), invalid);
      reject(f, { ...f.input, operationId: randomUUID() });
      f.reopen();
      reject(f, { ...f.input, kind: kind === 'channel' ? 'maintenance' : 'channel' });
      f.reopen();
      assert.equal(inode(f.state), original);
      f.store.migrateFormat(f.input);
      verifySuccess(f);
      assert.equal(inode(f.backup), backup);
      if (committed) assert.equal(inode(f.state), original);
    });
  }
}

for (const field of ['receipt', 'backup']) {
  test(`${field} 写入中断，证据不完整不猜测归属；完整证据可同操作续办`, t => {
    for (const phase of ['create', 'write', 'sync']) {
      const f = fixture(t, 'maintenance');
      interrupt(t, f, f[field], phase);
      const evidence = fs.readFileSync(f[field]);
      f.reopen();
      if (phase === 'sync') {
        f.store.migrateFormat(f.input);
        verifySuccess(f);
      } else {
        reject(f);
        assert.equal(evidence.length, phase === 'create' ? 0 : 17);
        assert.deepEqual(fs.readFileSync(f[field]), evidence);
        assert.deepEqual(fs.readFileSync(f.state), f.source);
        assert.equal(fs.existsSync(f.temp), false);
      }
    }
  });
}

test('凭据、备份、暂存件必须私有、单链接、字节匹配；不能借同名文件删除无关原件', t => {
  const f = fixture(t);
  const other = join(f.root, 'other');
  write(other, f.target);
  for (const field of ['receipt', 'backup', 'temp']) {
    for (const bad of ['wrong', 'permissions', 'hardlink', 'symlink']) {
      for (const [name, bytes] of [['receipt', f.proof], ['backup', f.source], ['temp', f.target]]) {
        const path = f[name];
        if (name !== field) write(path, bytes);
        else if (bad === 'wrong') write(path, 'unrelated');
        else if (bad === 'permissions') { write(path, bytes); fs.chmodSync(path, 0o644); }
        else if (bad === 'hardlink') fs.linkSync(other, path);
        else fs.symlinkSync(other, path);
      }
      const paths = [f.receipt, f.backup, f.temp, other];
      const before = paths.map(inode);
      reject(f);
      assert.deepEqual(paths.map(inode), before);
      assert.deepEqual(fs.readFileSync(other), f.target);
      assert.deepEqual(fs.readFileSync(f.state), f.source);
      for (const path of paths.slice(0, 3)) fs.unlinkSync(path);
      f.reopen();
    }
  }
});

test('替换后身份变化，即便替换件字节相同也必须停下保留凭据', t => {
  const f = fixture(t);
  const { renameSync } = fs;
  const original = join(f.root, 'placed');
  const mock = t.mock.method(fs, 'renameSync', (from, to) => {
    renameSync(from, to);
    if (to === f.state) {
      renameSync(to, original);
      write(to, fs.readFileSync(original));
    }
  });
  syncBuiltinESMExports();
  try { reject(f); } finally { mock.mock.restore(); syncBuiltinESMExports(); }
  assert.notEqual(inode(f.state), inode(original));
  assert.deepEqual(fs.readFileSync(f.state), f.target);
  assert.deepEqual(fs.readFileSync(f.receipt), f.proof);
  assert.deepEqual(fs.readFileSync(f.backup), f.source);
});

test('已是 2 仍要完整核对本次转换，不能仅凭格式或目标摘要移除凭据', t => {
  const f = fixture(t);
  interrupt(t, f, f.temp, 'rename');
  const original = inode(f.state);
  for (const path of [f.state, f.backup, f.receipt]) {
    const bytes = fs.readFileSync(path);
    fs.appendFileSync(path, ' ');
    f.reopen();
    reject(f);
    assert.equal(inode(f.state), original);
    assert.ok(fs.existsSync(f.receipt));
    fs.writeFileSync(path, bytes);
  }
  fs.unlinkSync(f.backup);
  f.reopen();
  reject(f);
  assert.ok(fs.existsSync(f.receipt));
  assert.deepEqual(fs.readFileSync(f.state), f.target);
});
