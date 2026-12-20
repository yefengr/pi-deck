import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { linkSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { Store } from '../dist/daemon/store.js';
import { Client, control, eventually, fixture, pair, session, sessionFrame, subscribe } from './fixture.mjs';

const faultExtension = `import { spawn } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const p = (file) => join(process.env.PI_CODING_AGENT_DIR, file);
export default (pi) => {
  pi.on('session_start', () => {
    if (!existsSync(p('block-start'))) return;
    writeFileSync(p('stuck-worker'), String(process.pid));
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20000);
  });
  pi.registerCommand('fixture-residue', { description: 'Synthetic process-supervision fixture', handler: () => {
    const tool = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { stdio:'ignore', detached:true });
    tool.unref();
    writeFileSync(p('detached-tool'), JSON.stringify({worker:process.pid, tool:tool.pid}));
  } });
};`;
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (err) { if (err.code === 'ESRCH') return false; throw err; } };
const gate = (f) => eventually(async () => (await f.cli('status')).relay_online);

test('首条消息已落盘时强杀 Host：离线重开原会话，不续跑生成，不启动空实例', { timeout: 40_000 }, async (t) => {
  const f = await fixture(t, { extension: `import { appendFileSync } from 'node:fs';
    import { join } from 'node:path';
    export default pi => {
      pi.on('session_start', (_,ctx) => {
        appendFileSync(join(process.env.PI_CODING_AGENT_DIR, 'starts'), ctx.sessionManager.getSessionId() + '\\n');
      });
      pi.on('agent_start', () => {
        pi.events.emit('pi:background:state', { source: 'fixture', active: true });
        appendFileSync(join(process.env.PI_CODING_AGENT_DIR, 'background'), 'started\\n');
      });
    };` });
  const { project_id } = await f.cli('project', 'add', f.project);
  const parent = await f.host();
  await gate(f);
  const owner = await Client.connect(f.server.port, 'owner');
  t.after(() => owner.close());
  const { generation } = await pair(f, owner);
  const start = async () => (await control(owner, f, generation, 'start_slot', { project_id })).slot;
  const empty = await start();
  const slot = await start();
  const hello = await session(owner, f, slot, sessionFrame(slot, 'session_hello', { tool_details: 1 }));
  const frame = sessionFrame(slot, 'user_message', { leaf_id: hello.leaf_id, text: 'fixture-hold first turn', client_request_id: randomUUID() });
  assert.equal((await session(owner, f, slot, frame)).status, 'received');
  const saved = () => f.state().slots.find(s => s.slot_id === slot.slot_id);
  await eventually(() => f.inputs.length === 1 && saved().fileIdentity);
  const old = saved();
  assert.equal(old.workerGroup.runtimeId, slot.runtime_instance_id);
  assert.equal(old.state, 'running');
  assert.equal(f.inputs[0].outputClosed, false);
  const running = await session(owner, f, slot, sessionFrame(slot, 'session_hello', { tool_details: 1 }));
  assert.equal(running.background_active, true);
  assert.deepEqual(await parent.stop('SIGKILL'), [null, 'SIGKILL']);
  await f.server.close();
  const next = await f.host();
  await eventually(() => saved().state === 'ready', 15_000);
  assert.equal((await f.cli('status')).relay_online, false);
  assert.ok(f.inputs[0].outputClosed);
  assert.equal(f.inputs.length, 1);
  assert.equal(saved().sessionPath, old.sessionPath);
  assert.equal(saved().session_id, slot.session_id);
  assert.notEqual(saved().runtime_instance_id, slot.runtime_instance_id);
  const records = readFileSync(old.sessionPath, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const users = records.filter(entry => entry.type === 'message' && entry.message.role === 'user');
  assert.equal(users.length, 1);
  assert.match(JSON.stringify(users[0].message.content), /fixture-hold first turn/);
  assert.equal(f.state().slots.find(s => s.slot_id === empty.slot_id).state, 'crashed');
  assert.deepEqual(readFileSync(join(f.agentDir, 'starts'), 'utf8').trim().split('\n'), [empty.session_id, slot.session_id, slot.session_id]);
  const relay = await f.start(f.server.port);
  await gate(f);
  const client = await Client.connect(relay.port, 'owner', owner.who);
  t.after(() => client.close());
  const restored = saved();
  const ready = await session(client, f, restored, sessionFrame(restored, 'session_hello', { tool_details: 1 }));
  assert.equal(ready.background_active, false);
  assert.equal(readFileSync(join(f.agentDir, 'background'), 'utf8'), 'started\n');
  assert.equal(f.inputs.length, 1);
  assert.deepEqual(await next.stop(), [0, null]);
});

test('强杀 Host：卡死的启动保持 unknown，脱组工具不阻止原会话重开；硬链/软链不能双写', { timeout: 40_000 }, async (t) => {
  const f = await fixture(t, { extension: faultExtension });
  const fixturePids = new Set();
  const cleanup = () => { for (const pid of fixturePids) if (alive(pid)) process.kill(pid, 'SIGKILL'); };
  t.after(cleanup);
  try {
    const { project_id } = await f.cli('project', 'add', f.project);
    const parent = await f.host();
    await gate(f);
    const owner = await Client.connect(f.server.port, 'owner');
    const g = (await pair(f, owner)).generation;
    const ready = (await control(owner, f, g, 'start_slot', { project_id })).slot;
    await session(owner, f, ready, sessionFrame(ready, 'session_hello'));
    const prompt = (text) => sessionFrame(ready, 'user_message', { text, client_request_id: randomUUID() });
    assert.equal((await session(owner, f, ready, prompt('native history exists'))).status, 'unknown_delivery');
    assert.equal(f.inputs.length, 1);
    await session(owner, f, ready, prompt('/fixture-residue'));
    const residue = JSON.parse(readFileSync(join(f.agentDir, 'detached-tool'), 'utf8'));
    fixturePids.add(residue.tool);
    assert.ok(alive(residue.tool));

    writeFileSync(join(f.agentDir, 'block-start'), 'fixture');
    const hungRequest = await control(owner, f, g, 'start_slot', { project_id }, { dropResult: true });
    const hungPid = await eventually(() => {
      try { return Number(readFileSync(join(f.agentDir, 'stuck-worker'), 'utf8')); } catch { return 0; }
    });
    fixturePids.add(hungPid);
    const state = f.state();
    const intent = state.operations.find((op) => op.requestId === hungRequest);
    assert.equal(intent.status, 'intent');
    const hung = state.slots.find((slot) => slot.slot_id === intent.slotId);
    assert.equal(hung.state, 'starting');
    assert.ok(hung.sessionPath); // claim 在 Worker 进入扩展之前已落盘。
    await parent.stop('SIGKILL');
    await eventually(() => !alive(residue.worker));
    assert.ok(alive(hungPid) && alive(residue.tool));

    // 导入两个本机测试别名，验证不依赖路径字面一致：同 inode 的硬链、重指路径的软链均拒绝。
    const native = f.state().slots.find((slot) => slot.slot_id === ready.slot_id).sessionPath;
    const hard = join(dirname(native), 'fixture-hardlink.jsonl');
    const sym = join(dirname(native), 'fixture-symlink.jsonl');
    linkSync(native, hard);
    symlinkSync(native, sym);
    const aliases = [hard, sym].map((sessionPath) => ({
      slot_id: randomUUID(), session_id: ready.session_id, project_id, sessionPath, state: 'stopped',
    }));
    const store = Store.open(f.root);
    try { store.update((draft) => draft.slots.push(...aliases)); } finally { store.close(); }

    unlinkSync(join(f.agentDir, 'block-start'));
    const restart = await f.host();
    await gate(f);
    const resumed = await eventually(() => f.state().slots.find(s => s.slot_id === ready.slot_id && s.state === 'ready'));
    assert.equal(resumed.session_id, ready.session_id);
    assert.notEqual(resumed.runtime_instance_id, ready.runtime_instance_id);
    assert.equal(f.inputs.length, 1);
    assert.equal(JSON.parse(readFileSync(join(f.agentDir, 'detached-tool'), 'utf8')).tool, residue.tool);
    const found = await eventually(async () => {
      const snapshot = await subscribe(owner, f.device);
      return snapshot.endpoints?.length && snapshot;
    });
    assert.equal(found.online, true);
    assert.notEqual(found.control_runtime_id, g);
    assert.deepEqual(found.endpoints, [{ endpoint_id: ready.slot_id, runtime_instance_id: resumed.runtime_instance_id,
      metadata: { name: 'project', working: false } }]);
    const next = found.control_runtime_id;
    const query = await control(owner, f, next, 'get_operation_result', { target_request_id: hungRequest });
    assert.equal(query.slot.state, 'unknown');
    const repeat = await control(owner, f, next, 'start_slot', { project_id }, { id: hungRequest, channel: 'other' });
    assert.equal(repeat.slot.state, 'unknown');
    assert.deepEqual(await control(owner, f, next, 'resume_slot', { slot_id: hung.slot_id, session_id: hung.session_id }), { error: 'slot_unknown' });
    assert.deepEqual(await control(owner, f, next, 'resume_slot', { slot_id: ready.slot_id, session_id: ready.session_id }), { error: 'slot_active' });
    assert.deepEqual(await control(owner, f, next, 'resume_slot', { slot_id: aliases[0].slot_id, session_id: aliases[0].session_id }), { error: 'request_conflict' });
    assert.deepEqual(await control(owner, f, next, 'resume_slot', { slot_id: aliases[1].slot_id, session_id: aliases[1].session_id }), { error: 'stale' });
    assert.equal(f.state().operations.length, 2);
    assert.ok(alive(hungPid) && alive(residue.tool));
    await f.rejected('slot_unknown', 'project', 'remove', project_id, '--force');
    assert.deepEqual(await restart.stop(), [0, null]);
  } finally { cleanup(); fixturePids.clear(); }
});
