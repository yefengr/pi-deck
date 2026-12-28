import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { CONTROL_VERSION, decodePairOk } from '@pi-air/protocol/control';
import { PROTOCOL_VERSION_V2 } from '@pi-air/protocol/session';
import { controlRoute, withLimit } from '../../relay/test/client.mjs';
import { Client, control, eventually, fixture, pair, session, sessionFrame, subscribe } from './fixture.mjs';

const workerExtension = `import { writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
export default (pi) => {
  let tool;
  pi.registerCommand('fixture-tool', { description:'Owned child fixture', handler: async () => {
    tool = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    await once(tool, 'spawn');
    writeFileSync(join(process.env.PI_CODING_AGENT_DIR,'tracked-tool'),String(tool.pid));
  } });
  pi.on('session_shutdown', async () => {
    if (tool && tool.exitCode === null && tool.signalCode === null) {
      const exited = once(tool,'exit');
      tool.kill('SIGTERM');
      await exited;
    }
  });
  pi.on('session_start', (_,ctx) => {
    writeFileSync(join(process.env.PI_CODING_AGENT_DIR, 'pid-'+ctx.sessionManager.getSessionId()), String(process.pid));
  });
  pi.registerCommand('fixture-ui', { description:'Isolation fixture', handler: async (_args,ctx) => {
    if (await ctx.ui.select('test',['value']) !== undefined) throw Error('not cancelled');
    if (await ctx.ui.confirm('test','confirm') !== false) throw Error('not cancelled');
    if (await ctx.ui.input('test') !== undefined) throw Error('not cancelled');
    if (await ctx.ui.editor('test') !== undefined) throw Error('not cancelled');
    writeFileSync(join(process.env.PI_CODING_AGENT_DIR,'ui-cancelled'), 'ok');
  } });
};`;

const online = (f) => eventually(async () => (await f.cli('status')).relay_online);
const isPidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (err) { if (err.code === 'ESRCH') return false; throw err; } };

test('真实 Owner → Relay → Host → 两个隔离 SDK Worker：配对、幂等、bulk、恢复、模型和正常退出', { timeout: 45_000 }, async (t) => {
  const f = await fixture(t, { extension: workerExtension });
  const doctor = await f.cli('doctor');
  assert.ok(Object.values(doctor).every(Boolean));
  const project = await f.cli('project', 'add', f.project);
  const host = await f.host();
  await online(f);
  const owner = await Client.connect(f.server.port, 'owner');
  assert.deepEqual(await subscribe(owner, f.device), { type: 'device_state', device_id: f.device, online: false });
  const { packet, generation: g, requestId } = await pair(f, owner);
  assert.deepEqual(await owner.next('device_state'), { type: 'device_state', device_id: f.device, online: true,
    control_runtime_id: g, control_version: CONTROL_VERSION, session_version: PROTOCOL_VERSION_V2, host_build: 0, endpoints: [] });
  assert.deepEqual(await f.cli('ps'), []);
  assert.equal(await owner.route(packet), 'accepted');
  const replay = await owner.next((frame) => frame.type === 'route' && frame.purpose === 'pairing');
  assert.equal(decodePairOk(replay.ct).in_reply_to, requestId);
  const sameOwner = await Client.connect(f.server.port, 'owner', owner.who);
  assert.equal(await sameOwner.route(packet), 'denied');
  await sameOwner.close();
  assert.equal((await control(owner, f, g, 'list_projects')).items[0].project_id, project.project_id);

  const idA = await control(owner, f, g, 'start_slot', { project_id: project.project_id }, { dropResult: true });
  const openedA = await control(owner, f, g, 'start_slot', { project_id: project.project_id }, { id: idA, channel: 'new-tab' });
  assert.ok(openedA.slot, openedA.error);
  const a = openedA.slot;
  const openedB = await control(owner, f, g, 'start_slot', { project_id: project.project_id });
  assert.ok(openedB.slot, openedB.error);
  const b = openedB.slot;
  assert.notEqual(a.slot_id, b.slot_id);
  const pidA = Number(readFileSync(join(f.agentDir, `pid-${a.session_id}`), 'utf8'));
  const pidB = Number(readFileSync(join(f.agentDir, `pid-${b.session_id}`), 'utf8'));
  assert.notEqual(pidA, pidB);
  assert.ok(isPidAlive(pidA) && isPidAlive(pidB));
  assert.equal((await control(owner, f, g, 'get_operation_result', { target_request_id: idA })).slot.slot_id, a.slot_id);
  assert.deepEqual(await control(owner, f, g, 'resume_slot', { slot_id: a.slot_id, session_id: a.session_id }, { id: idA }), { error: 'request_conflict' });
  assert.equal((await session(owner, f, a, sessionFrame(a, 'session_hello'))).session_id, a.session_id);
  const unknown = await session(owner, f, b, sessionFrame(b, 'ping'));
  assert.equal(unknown.code, 'invalid_channel');
  assert.equal(unknown.target_channel_id, 'healthy');
  await session(owner, f, b, sessionFrame(b, 'session_hello'));
  assert.equal((await session(owner, f, b, sessionFrame(b, 'ping'))).type, 'pong');
  const ui = await session(owner, f, a, sessionFrame(a, 'user_message', { text: '/fixture-ui', client_request_id: randomUUID() }));
  assert.equal(ui.code, 'unsupported_type');
  assert.equal(readFileSync(join(f.agentDir, 'ui-cancelled'), 'utf8'), 'ok');
  assert.equal((await session(owner, f, a, sessionFrame(a, 'model_set', { provider: 'fixture', model_id: 'synthetic-2' }))).model.id, 'synthetic-2');
  assert.equal(JSON.parse(readFileSync(join(f.agentDir, 'settings.json'), 'utf8')).defaultModel, 'synthetic-1');
  const user = sessionFrame(a, 'user_message', { text: 'native resume baseline', client_request_id: randomUUID() });
  assert.equal((await session(owner, f, a, user)).status, 'unknown_delivery');
  assert.equal(f.inputs.length, 1);
  const nativePath = f.state().slots.find((record) => record.slot_id === a.slot_id).sessionPath;
  const native = readFileSync(nativePath, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(native[0].id, a.session_id);
  assert.equal(native.findLast(entry => entry.type === 'model_change').modelId, 'synthetic-2');

  const slow = await Client.connect(f.server.port, 'owner', owner.who, () => false);
  const requests = Array.from({ length: 38 }, () => sessionFrame(a, 'ping'));
  for (const request of requests) assert.equal((await session(owner, f, a, request)).type, 'pong');
  await withLimit(slow.closed, 5000);
  assert.equal((await session(owner, f, b, sessionFrame(b, 'ping'))).type, 'pong');
  assert.equal((await control(owner, f, g, 'list_slots')).items.length, 2);
  assert.equal((await f.cli('status')).relay_online, true);

  await f.rejected('stop_workers_first', 'project', 'remove', project.project_id);
  assert.equal((await control(owner, f, g, 'stop_slot', { slot_id: a.slot_id, runtime_instance_id: a.runtime_instance_id })).state, 'stopped');
  assert.equal(isPidAlive(pidA), false);
  const resumeId = await control(owner, f, g, 'resume_slot', { slot_id: a.slot_id, session_id: a.session_id }, { dropResult: true });
  const resumed = (await control(owner, f, g, 'resume_slot', { slot_id: a.slot_id, session_id: a.session_id }, { id: resumeId, channel: 'resume-tab' })).slot;
  assert.equal(resumed.slot_id, a.slot_id);
  assert.equal(resumed.session_id, a.session_id);
  assert.notEqual(resumed.runtime_instance_id, a.runtime_instance_id);
  assert.equal(f.state().slots.find((record) => record.slot_id === a.slot_id).sessionPath, nativePath);
  assert.equal((await session(owner, f, resumed, sessionFrame(resumed, 'session_hello'))).session_id, a.session_id);
  assert.deepEqual((await control(owner, f, g, 'get_operation_result', { target_request_id: resumeId })).slot, resumed);
  assert.deepEqual(await control(owner, f, g, 'stop_slot', { slot_id: a.slot_id, runtime_instance_id: a.runtime_instance_id }), { error: 'stale' });
  assert.equal((await f.cli('stop', b.slot_id)).state, 'stopped');
  assert.equal(isPidAlive(pidB), false);
  const emptyResume = (await control(owner, f, g, 'resume_slot', { slot_id: b.slot_id, session_id: b.session_id })).slot;
  assert.equal(emptyResume.session_id, b.session_id);
  assert.notEqual(emptyResume.runtime_instance_id, b.runtime_instance_id);
  const recoveredPid = Number(readFileSync(join(f.agentDir, `pid-${b.session_id}`), 'utf8'));
  await f.cli('project', 'remove', project.project_id, '--force');
  assert.equal(isPidAlive(recoveredPid), false);
  assert.equal(isPidAlive(pidB), false);
  assert.equal((await f.cli('project', 'list')).length, 0);
  const newProject = await f.cli('project', 'add', f.project);
  const last = (await control(owner, f, g, 'start_slot', { project_id: newProject.project_id })).slot;
  const lastPid = Number(readFileSync(join(f.agentDir, `pid-${last.session_id}`), 'utf8'));
  await session(owner, f, last, sessionFrame(last, 'session_hello'));
  await session(owner, f, last, sessionFrame(last, 'user_message', { text: '/fixture-tool', client_request_id: randomUUID() }));
  const trackedTool = Number(readFileSync(join(f.agentDir, 'tracked-tool'), 'utf8'));
  assert.equal(isPidAlive(trackedTool), true);
  assert.deepEqual(await host.stop(), [0, null]);
  assert.equal(isPidAlive(lastPid), false);
  assert.equal(isPidAlive(trackedTool), false);
  assert.equal((await f.cli('status')).active_workers, 0);
  assert.equal(f.state().slots.find((record) => record.slot_id === last.slot_id).state, 'stopped');
  assert.equal(statSync(join(f.root, 'identity.json')).mode & 0o777, 0o600);
  assert.ok(readdirSync(f.root).includes('state.json'));
});

test('Relay 离线时撤销落盘、作废未准入的 bulk 请求，已许可的基础 prompt 继续完成', { timeout: 35_000 }, async (t) => {
  const f = await fixture(t, { extension: workerExtension });
  const { project_id } = await f.cli('project', 'add', f.project);
  const host = await f.host();
  await online(f);
  const a = await Client.connect(f.server.port, 'owner');
  const { generation: g, packet } = await pair(f, a);
  const shortId = (await f.cli('owners'))[0].short_id;
  const b = await Client.connect(f.server.port, 'owner');
  await pair(f, b);
  assert.deepEqual(await control(b, f, g, 'get_operation_result', { target_request_id: 'does-not-exist' }), { error: 'not_found' });
  const originalOperation = randomUUID();
  const big = (await control(a, f, g, 'start_slot', { project_id }, { id: originalOperation })).slot;
  assert.deepEqual(await control(b, f, g, 'get_operation_result', { target_request_id: originalOperation }), { error: 'not_found' });
  const healthy = (await control(b, f, g, 'start_slot', { project_id })).slot;
  await session(a, f, big, sessionFrame(big, 'session_hello'));
  await session(b, f, healthy, sessionFrame(healthy, 'session_hello'));
  const message = (slot, text) => sessionFrame(slot, 'user_message', { client_request_id: randomUUID(), text });
  assert.equal(await session(a, f, big, message(big, 'fixture-hold'), { awaitResult: false }), 'accepted');
  await eventually(() => f.inputs.length === 1 && f.state().slots.find(slot => slot.slot_id === big.slot_id)?.fileIdentity);
  // 等首次落盘核验结束后再填满 Host 队列，避免先触发 Relay 的端点限额。
  for (let i = 0; i < 7; i++) {
    assert.equal(await session(a, f, big, message(big, 'fixture-queued'), { padding: 560 * 1024, awaitResult: false }), 'accepted');
  }
  const backpressure = await a.next((frame) => frame.type === 'route' && frame.target.endpoint_id === big.slot_id);
  assert.match(Buffer.from(backpressure.ct, 'base64').toString('utf8'), /"code":"queue_full"/);
  assert.equal((await session(b, f, healthy, sessionFrame(healthy, 'ping'))).type, 'pong');
  assert.equal((await control(b, f, g, 'list_slots')).items.length, 2);
  assert.equal(f.inputs.length, 1);
  await f.server.close();
  const { acl_revision } = await f.cli('revoke', shortId);
  assert.equal(acl_revision, 3);
  assert.equal(f.state().slots.find(slot => slot.slot_id === big.slot_id).lastOwnerId, a.who.id);
  assert.equal(f.state().slots.find(slot => slot.slot_id === healthy.slot_id).lastOwnerId, b.who.id);
  const pending = await eventually(() => f.inputs[0]?.release && f.inputs[0]);
  const result = await f.start(f.server.port);
  await online(f);
  const ownerB = await Client.connect(result.port, 'owner', b.who);
  const device = await subscribe(ownerB, f.device);
  assert.equal(device.online, true);
  assert.notEqual(device.control_runtime_id, g);
  // 跨过旧撤权兜底时间，基础 prompt 仍占 IPC，Owner 可以继续操作另一个端点。
  await new Promise(resolve => setTimeout(resolve, 2_200));
  assert.equal(pending.outputClosed, false);
  assert.equal(f.state().slots.find(slot => slot.slot_id === big.slot_id).runtime_instance_id, big.runtime_instance_id);
  pending.release();
  await eventually(() => pending.outputClosed && f.state().slots.find(slot => slot.slot_id === big.slot_id).state === 'ready');
  assert.equal((await session(ownerB, f, big, sessionFrame(big, 'ping'))).code, 'invalid_channel');
  await session(ownerB, f, big, sessionFrame(big, 'session_hello', { channel_id: 'owner-b' }));
  assert.equal((await session(ownerB, f, big, sessionFrame(big, 'ping', { channel_id: 'owner-b' }))).type, 'pong');
  assert.equal((await session(ownerB, f, healthy, sessionFrame(healthy, 'ping'))).type, 'pong');
  assert.equal(f.inputs.length, 1);
  const oldOwner = await Client.connect(result.port, 'owner', a.who);
  assert.equal((await subscribe(oldOwner, f.device)).online, false);
  assert.equal(await oldOwner.route(packet), 'stale');
  assert.equal(await oldOwner.route(controlRoute(f.device, device.control_runtime_id, 'opaque-denied')), 'denied');
  assert.equal(f.state().owners.length, 1);
  await pair(f, oldOwner);
  assert.equal((await session(oldOwner, f, big, sessionFrame(big, 'ping'))).code, 'invalid_channel');
  assert.equal((await session(oldOwner, f, big, sessionFrame(big, 'session_hello'))).type, 'session_ready');
  assert.equal((await session(oldOwner, f, big, sessionFrame(big, 'ping'))).type, 'pong');
  assert.equal(f.inputs.length, 1);
  assert.deepEqual(await host.stop(), [0, null]);
});
