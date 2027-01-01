import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { executeLocal } from '../dist/daemon/local.js';
import { Store } from '../dist/daemon/store.js';
import { Supervisor } from '../dist/daemon/supervisor.js';
import { eventually, fixture } from './fixture.mjs';

const ownerId = Buffer.alloc(32, 47).toString('base64');
const shortId = createHash('sha256').update(ownerId).digest('hex').slice(0, 12);

// 用真实父子管道和文件屏障固定准入、轮次与交接顺序。替身故意发送已撤权的回包，检验父进程独立封口。
const worker = `import { randomUUID } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
let init, task, delivery;
const send = m => process.send(m);
const mark = (name, value = true) => writeFileSync(join(init.agentDir, name), String(value));
const wait = (name, run) => existsSync(join(init.agentDir, 'release-' + name)) ? run() : setTimeout(() => wait(name, run), 10);
const result = () => send({ type: 'result', id: task.id, ct: task.ct });
const turn = ownerId => send({ type: 'turn_start', id: 'turn', ownerId });
process.on('message', msg => {
  if (msg.type === 'init') {
    init = msg;
    send({ type: 'environment_ready' });
    send({ type: 'plan', sessionPath: join(init.agentDir, 'sessions', init.sessionId + '.jsonl') });
  } else if (msg.type === 'grant') {
    const ready = () => send({ type: 'ready', sessionId: init.sessionId, sessionPath: msg.sessionPath });
    if (!init.delegation) ready();
    else { mark('child-starting'); wait('child', ready); }
  } else if (msg.type === 'revoke') {
    mark('revoking');
    wait('revoke', () => send({ type: 'revoke_ack', ownerId: msg.ownerId, serial: msg.serial }));
  } else if (msg.type === 'task') {
    task = msg;
    mark('task-' + task.ct);
    const admit = () => send({ type: 'admit', id: task.id });
    if (task.ct === 'before') wait('before', admit);
    else admit();
  } else if (msg.type === 'permit') {
    mark('permit-' + task.ct, msg.allowed);
    if (!msg.allowed || task.ct === 'fresh') result();
    else if (task.ct === 'after') wait('after', () => {
      send({ type: 'output', id: task.id, seq: 0, ct: 'private' });
      send({ type: 'push', id: task.id, ownerId: task.ownerId, ct: 'private' });
      turn(task.ownerId);
    });
    else turn(task.ownerId);
  } else if (msg.type === 'output_ack' || msg.type === 'push_ack') mark(msg.type, msg.accepted);
  else if (msg.type === 'turn_permit') {
    if (delivery) {
      mark('child-permit', msg.allowed);
      send({ type: 'worktree_accepted', id: delivery.id, accepted: msg.allowed });
      return;
    }
    mark('turn-permit', msg.allowed);
    if (task.ct === 'delegate' && msg.allowed) {
      send({ type: 'worktree_request', id: randomUUID(), sessionId: init.sessionId, turnId: msg.id,
        model: { provider: 'fixture', model: 'synthetic-1', thinking: 'off' },
        request: { action: 'create', name: 'child', mode: 'new-branch', task: 'only once' } });
    }
    result();
  } else if (msg.type === 'worktree_prompt') {
    delivery = msg;
    mark('prompt', msg.task);
    wait('prompt', () => turn(msg.ownerId));
  } else if (msg.type === 'worktree_reply') mark('receipt', msg.details?.accepted === true);
  else if (msg.type === 'stop') process.send({ type: 'disposed' }, () => process.exit(0));
});`;

async function setup(t, git = false) {
  const f = await fixture(t, { relay: false });
  if (git) {
    const run = (...args) => execFileSync('git', ['-C', f.project, ...args], { env: f.world });
    run('init', '-q', '-b', 'main');
    run('-c', 'user.name=fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'initial', '--allow-empty');
  }
  const { project_id } = await f.cli('project', 'add', f.project);
  const store = Store.open(f.root);
  const pair = () => store.update(state => {
    state.owners.push({ publicKey: ownerId, permissions: {} });
    state.aclRevision++;
  });
  pair();
  const workerEntry = join(f.scratch, 'worker.mjs');
  writeFileSync(workerEntry, worker);
  const privateOutput = [];
  const capture = async (...args) => { privateOutput.push(args); return true; };
  const supervisor = new Supervisor(store, { agentDir: f.agentDir, env: f.world, workerEntry, onEndpoint() {}, onSessionPush: capture });
  const revoke = () => executeLocal({ store, supervisor, agentDir: f.agentDir, unavailableProjects: new Set(), accepting: () => true },
    { command: 'revoke', shortId });
  const close = async () => { await supervisor.shutdown(); store.close(); };
  const session = (slot, ct) => supervisor.session(slot.slot_id, slot.runtime_instance_id, {
    ownerId, ct, trafficClass: 'normal', heartbeat: false, onOutput: capture,
  });
  const read = name => existsSync(join(f.agentDir, name)) && readFileSync(join(f.agentDir, name), 'utf8');
  const reached = (name, expected = 'true') => eventually(() => read(name), 15_000).then(result => assert.equal(result, expected, name));
  const release = name => writeFileSync(join(f.agentDir, 'release-' + name), '');
  const start = () => supervisor.start(ownerId, { type: 'start_slot', request_id: randomUUID(), project_id }).then(result => result.slot);
  await supervisor.settled;
  return { ...f, store, supervisor, project_id, privateOutput, pair, revoke, session, read, reached, release, start, close };
}

for (const stage of ['before', 'after']) test(`撤权后同钥重配：${stage === 'before' ? '积压任务和迟到的 admit 无效' : '许可仍可交接，旧输出不复活'}`, { timeout: 25_000 }, async t => {
  const f = await setup(t);
  try {
    const slot = await f.start();
    const old = f.session(slot, stage);
    const queued = f.session(slot, 'queued');
    await f.reached(stage === 'before' ? 'task-before' : 'permit-after');
    await f.revoke();
    assert.throws(() => f.session(slot, 'forbidden'), { code: 'unauthorized' });
    await assert.rejects(f.start(), { code: 'unauthorized' });
    await assert.rejects(f.supervisor.worktrees.list(ownerId, f.project_id), { code: 'unauthorized' });
    f.pair();
    await f.reached('revoking');
    assert.throws(() => f.session(slot, 'before-ack'), { code: 'capacity' });
    assert.equal(f.read('task-before-ack'), false);
    f.release('revoke');
    await eventually(() => !f.supervisor.revoking(slot.slot_id, slot.runtime_instance_id, ownerId));
    const fresh = f.session(slot, 'fresh');
    f.release(stage);
    assert.equal(await queued, undefined);
    assert.equal(await old, undefined);
    assert.equal(await fresh, 'fresh');
    assert.equal(f.read('task-queued'), false);
    assert.equal(f.read('task-forbidden'), false);
    await f.reached('permit-fresh');
    if (stage === 'before') await f.reached('permit-before', 'false');
    else {
      await f.reached('turn-permit');
      await f.reached('output_ack', 'false');
      await f.reached('push_ack', 'false');
    }
    assert.deepEqual(f.privateOutput, []);
  } finally { await f.close(); }
});

test('来源已撤权且项目目录被替换，已发许可仍不能绕过轮次租约检查', async t => {
  const f = await setup(t);
  try {
    const slot = await f.start();
    const old = f.session(slot, 'after');
    await f.reached('permit-after');
    await f.revoke();
    renameSync(f.project, join(f.scratch, 'old-project'));
    mkdirSync(f.project);
    f.release('after');
    await f.reached('turn-permit', 'false');
    assert.equal(await old, undefined);
  } finally { await f.close(); }
});

for (const stop of [true, false]) test(`派生实例 starting 时撤销来源：${stop ? '父实例停止拦截未交接的首条任务' : '父轮有效则独立交接'}`, { timeout: 35_000 }, async t => {
  const f = await setup(t, true);
  try {
    const slot = await f.start();
    assert.equal(await f.session(slot, 'delegate'), 'delegate');
    await f.reached('child-starting');
    const child = () => f.store.state.slots.find(item => item.sourceSessionId === slot.session_id);
    assert.equal(child().state, 'starting');
    await f.revoke();
    assert.deepEqual(f.store.state.owners, []);
    f.release('child');
    await f.reached('prompt', 'only once');
    assert.equal(child().state, 'ready');
    assert.equal(child().lastOwnerId, ownerId);
    if (stop) await f.supervisor.stop(slot.slot_id, slot.runtime_instance_id);
    f.release('prompt');
    await f.reached('child-permit', String(!stop));
    if (!stop) await f.reached('receipt');
    assert.equal(child().state, 'ready');
  } finally { await f.close(); }
});

test('直接工作树写请求尚在 Git 预检，撤权后立即重配也不得继续', async t => {
  const f = await setup(t, true);
  try {
    const request = { type: 'create_worktree', control_version: 3, request_id: randomUUID(), project_id: f.project_id,
      channel_id: 'remote', worktree: { name: 'remote', mode: 'new-branch', branch: 'remote', base_ref: 'main' } };
    const pending = assert.rejects(f.supervisor.worktrees.write(ownerId, request));
    await f.revoke();
    f.pair();
    await pending;
    assert.deepEqual((await f.supervisor.worktrees.list(ownerId, f.project_id)).items, []);
    assert.equal(existsSync(join(f.scratch, 'worktrees', 'remote')), false);
  } finally { await f.close(); }
});
