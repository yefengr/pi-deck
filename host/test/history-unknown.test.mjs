import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  appendFileSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync,
  renameSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';
import { unknownPlan } from '../../scripts/lib/history-unknown.mjs';
import { PersistentIdentities } from '../dist/daemon/filesystem-identity.js';

const DEVICE = Buffer.alloc(32, 52).toString('base64');
const OWNER = Buffer.alloc(32, 42).toString('base64');
const VOLUME = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

function setup(t) {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), 'deck-history-unknown-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sessions = join(root, 'sessions');
  const parent = join(sessions, '--isolated--');
  mkdirSync(parent, { recursive: true });
  const projectId = randomUUID();
  const { dev, ino, birthtimeNs } = lstatSync(root, { bigint: true });
  const workspace = { kind: 'main', root, cwd: root, dev: String(dev), ino: String(ino), birthtimeNs: String(birthtimeNs) };
  const state = (...slots) => ({
    format: 1, deviceId: DEVICE, aclRevision: 0, owners: [],
    projects: [{ project_id: projectId, name: 'isolated', cwd: root, dev: String(dev), ino: String(ino) }],
    slots, operations: [],
  });
  function slot(folder = parent) {
    const id = randomUUID();
    return { slot_id: randomUUID(), project_id: projectId, session_id: id, state: 'unknown',
      sessionPath: join(folder, `2026-12-13T00-00-00-000Z_${id}.jsonl`) };
  }
  return { root, sessions, parent, slot, state, workspace };
}

function writeSession(row, body = '正文不要求是有效 JSON') {
  writeFileSync(row.sessionPath, `${JSON.stringify({ type: 'session', id: row.session_id })}\n${body}`);
  const { dev, ino } = lstatSync(row.sessionPath, { bigint: true });
  return `${dev}:${ino}`;
}

test('只返回 unknown 原行、实有原件和未落地计数，且不解析正文或改动原件', (t) => {
  const { sessions, slot, state } = setup(t);
  const present = slot();
  present.fileIdentity = writeSession(present);
  const original = readFileSync(present.sessionPath);
  const missing = slot();
  const other = { ...slot(), state: 'ready' };
  const data = state(other, present, missing);
  const plan = unknownPlan(data, sessions);
  assert.match(plan.token, /^[0-9a-f]{24}$/);
  assert.deepEqual(plan, { rows: [present, missing], files: [present.sessionPath], missing: 1, drifted: [], token: plan.token });
  assert.equal(plan.rows[0], present);
  assert.equal(plan.rows[1], missing);
  assert.equal(unknownPlan(data, sessions).token, plan.token);
  assert.deepEqual(readFileSync(present.sessionPath), original);
  assert.equal(lstatSync(missing.sessionPath, { throwIfNoEntry: false }), undefined);
});

test('无目标不依赖会话目录，即使其他状态仍登记了路径', (t) => {
  const { root, slot, state } = setup(t);
  const absent = join(root, 'never-created');
  const plan = unknownPlan(state({ ...slot(absent), state: 'stopped' }), absent);
  assert.match(plan.token, /^[0-9a-f]{24}$/);
  assert.deepEqual(plan, { rows: [], files: [], missing: 0, drifted: [], token: plan.token });
  assert.equal(unknownPlan(state(), absent).token, plan.token);
});

test('令牌绑定设备、目标字段、目标集合及原件，不受无关槽停止或对象键顺序影响', (t) => {
  const { sessions, slot, state } = setup(t);
  const row = slot();
  writeSession(row);
  const other = { ...slot(), state: 'ready' };
  const initial = unknownPlan(state(row, other), sessions).token;
  const reordered = Object.fromEntries(Object.entries(row).reverse());
  assert.equal(unknownPlan(state({ ...other, state: 'stopped', stopRequested: true }, reordered), sessions).token, initial);
  assert.notEqual(unknownPlan({ ...state(row), deviceId: OWNER }, sessions).token, initial);
  assert.notEqual(unknownPlan(state({ ...row, pinnedAt: 1 }), sessions).token, initial);
  assert.notEqual(unknownPlan(state(row, { ...other, state: 'unknown' }), sessions).token, initial);

  appendFileSync(row.sessionPath, '\nmore');
  const updated = unknownPlan(state(row), sessions).token;
  assert.notEqual(updated, initial);
  // 只改 mtime，不改内容、大小或 inode，也必须使旧令牌失效。
  const { atime, mtime } = lstatSync(row.sessionPath);
  utimesSync(row.sessionPath, atime, new Date(mtime.getTime() - 1_000));
  const retimed = unknownPlan(state(row), sessions).token;
  assert.notEqual(retimed, updated);
  const sameBytes = readFileSync(row.sessionPath);
  renameSync(row.sessionPath, `${row.sessionPath}.saved`);
  writeFileSync(row.sessionPath, sameBytes);
  const replaced = unknownPlan(state(row), sessions).token;
  assert.notEqual(replaced, retimed);
  unlinkSync(row.sessionPath);
  const absent = unknownPlan(state(row), sessions);
  assert.equal(absent.missing, 1);
  assert.notEqual(absent.token, replaced);
});

test('有所有者、身份或工作区的缺失原件，以及未建的父目录，都不能当作未落地', (t) => {
  const { parent, sessions, slot, state, workspace } = setup(t);
  const missing = slot();
  const identity = { volumeUuid: VOLUME, ino: '5', birthtimeNs: '1' };
  for (const fields of [{ lastOwnerId: OWNER }, { fileIdentity: '5:5' }, { persistentFileIdentity: identity }, { workspace }]) {
    assert.throws(() => unknownPlan(state({ ...missing, ...fields }), sessions), { message: '有身份的原件缺失' });
  }
  assert.throws(() => unknownPlan(state(slot(join(parent, 'not-created'))), sessions), { message: '原件目录不存在或不规范' });
});

test('拒绝有租约、运行代或进程组的目标，并拒绝与非目标共享会话或路径', (t) => {
  const { sessions, slot, state, workspace } = setup(t);
  const row = slot();
  for (const fields of [
    { workerGroup: { bootId: randomUUID(), pgid: 2, runtimeId: randomUUID() } },
    { runtime_instance_id: randomUUID() },
    { workspaceLease: { action: 'remove', operationId: randomUUID(), workspace } },
  ]) {
    assert.throws(() => unknownPlan(state({ ...row, ...fields }), sessions), { message: '目标有进程组、运行代或租约' });
  }
  const other = { ...slot(), state: 'stopped' };
  for (const fields of [{ session_id: row.session_id }, { sessionPath: row.sessionPath }]) {
    assert.throws(() => unknownPlan(state(row, { ...other, ...fields }), sessions), { message: '存在会话或原件别名' });
  }
});

test('路径必须在真实会话目录内，拒绝相邻目录、非规范文件名及链接父目录', (t) => {
  const { root, sessions, parent, slot, state } = setup(t);
  const row = slot();
  const outside = `${sessions}-nearby`;
  mkdirSync(outside);
  for (const bad of [undefined, `${parent}/../${row.session_id}.jsonl`, join(outside, basename(row.sessionPath)),
    `${row.sessionPath}.bak`, join(parent, `${randomUUID()}.jsonl`)]) {
    assert.throws(() => unknownPlan(state({ ...row, sessionPath: bad }), sessions), { message: '原件路径或名称不匹配' });
  }
  const alias = join(sessions, 'aliased-parent');
  symlinkSync(outside, alias);
  assert.throws(() => unknownPlan(state(slot(alias)), sessions), { message: '原件目录不存在或不规范' });
  const rootAlias = join(root, 'aliased-root');
  symlinkSync(sessions, rootAlias);
  assert.throws(() => unknownPlan(state(slot(rootAlias)), rootAlias), { message: '原件目录不存在或不规范' });
});

test('拒绝软链接、悬空链接、多重硬链接与非普通文件', (t) => {
  const { parent, sessions, slot, state } = setup(t);
  const row = slot();
  const target = join(parent, 'target-unrelated');
  const probe = () => assert.throws(() => unknownPlan(state(row), sessions), { message: '原件并非本用户的普通独占文件' });
  symlinkSync(target, row.sessionPath);
  probe();
  writeSession({ ...row, sessionPath: target });
  probe();
  unlinkSync(row.sessionPath);
  linkSync(target, row.sessionPath);
  probe();
  unlinkSync(row.sessionPath);
  mkdirSync(row.sessionPath);
  probe();
});

test('拒绝错误的登记身份和不匹配或无法解析的会话头', (t) => {
  const { sessions, slot, state } = setup(t);
  const row = slot();
  const identity = writeSession(row);
  assert.throws(() => unknownPlan(state({ ...row, fileIdentity: `${identity}0` }), sessions), { message: '原件身份已变化' });
  const matching = { ...row, fileIdentity: identity };
  for (const bad of [
    JSON.stringify({ type: 'session', id: randomUUID() }), JSON.stringify({ type: 'wrong', id: row.session_id }),
    'not json', '', Buffer.from([0xff]), ' '.repeat(64 * 1024 + 1),
  ]) {
    writeFileSync(row.sessionPath, bad);
    assert.throws(() => unknownPlan(state(matching), sessions), { message: '原件会话头不一致' });
  }
});

test('持久身份可以胜过旧 dev:ino；同卷只查一次，错误持久身份不得回退', (t) => {
  const { sessions, slot, state } = setup(t);
  const first = slot();
  const second = slot();
  for (const row of [first, second]) {
    row.fileIdentity = writeSession(row);
    const { ino, birthtimeNs } = lstatSync(row.sessionPath, { bigint: true });
    row.persistentFileIdentity = { volumeUuid: VOLUME, ino: String(ino), birthtimeNs: String(birthtimeNs) };
  }
  const withVolumeCache = PersistentIdentities.prototype.withVolumeCache;
  let lookups = 0;
  t.mock.method(PersistentIdentities.prototype, 'withVolumeCache', () => withVolumeCache.call(new PersistentIdentities(() => {
    lookups++;
    return VOLUME;
  })));
  const old = { ...first, fileIdentity: '0:0' };
  assert.deepEqual(unknownPlan(state(old, second), sessions).files, [first.sessionPath, second.sessionPath]);
  assert.equal(lookups, 1);
  const wrong = { ...first.persistentFileIdentity, birthtimeNs: String(BigInt(first.persistentFileIdentity.birthtimeNs) + 1n) };
  assert.throws(() => unknownPlan(state({ ...first, persistentFileIdentity: wrong }), sessions), { message: '原件持久身份不一致' });
});

test('设备号变化必须补证目录、文件 APFS 身份及 cwd，卷变化使清单失效', t => {
  const { sessions, root, slot, state, workspace } = setup(t);
  const row = slot();
  const header = cwd => writeFileSync(row.sessionPath, JSON.stringify({ type: 'session', id: row.session_id, cwd }));
  header(root);
  const stat = lstatSync(row.sessionPath, { bigint: true });
  row.fileIdentity = `${stat.dev + 1n}:${stat.ino}`;
  let volume = VOLUME;
  t.mock.method(PersistentIdentities.prototype, 'withVolumeCache', () => new PersistentIdentities(() => volume));
  const initial = unknownPlan(state(row), sessions);
  assert.deepEqual(initial.drifted, [row.slot_id]);
  assert.deepEqual(unknownPlan(state({ ...row, workspace }), sessions).drifted, [row.slot_id]);
  assert.throws(() => unknownPlan(state({ ...row, workspace: { ...workspace, removed: true } }), sessions), /移除/);
  const wrong = state(row);
  wrong.projects[0].ino += '0';
  assert.throws(() => unknownPlan(wrong, sessions), /目录身份/);
  const prior = state(row);
  prior.projects[0].persistentIdentity = { volumeUuid: volume, ino: workspace.ino, birthtimeNs: workspace.birthtimeNs };
  volume = randomUUID();
  assert.notEqual(unknownPlan(state(row), sessions).token, initial.token);
  assert.throws(() => unknownPlan(prior, sessions), /APFS/);
  volume = undefined;
  assert.throws(() => unknownPlan(state(row), sessions), /APFS/);
  volume = VOLUME;
  header(sessions);
  assert.throws(() => unknownPlan(state(row), sessions), /工作目录/);
});

test('打开原件后即使内容相同也能识别路径被替换', (t) => {
  const { sessions, slot, state } = setup(t);
  const row = slot();
  row.fileIdentity = writeSession(row);
  const { ino, birthtimeNs } = lstatSync(row.sessionPath, { bigint: true });
  row.persistentFileIdentity = { volumeUuid: VOLUME, ino: String(ino), birthtimeNs: String(birthtimeNs) };
  const read = PersistentIdentities.prototype.read;
  t.mock.method(PersistentIdentities.prototype, 'withVolumeCache', () => new PersistentIdentities(() => VOLUME));
  t.mock.method(PersistentIdentities.prototype, 'read', function (...args) {
    const proof = read.apply(this, args);
    const saved = `${row.sessionPath}.saved`;
    renameSync(row.sessionPath, saved);
    writeFileSync(row.sessionPath, readFileSync(saved));
    return proof;
  });
  assert.throws(() => unknownPlan(state(row), sessions), { message: '核对时原件发生变化' });
});
