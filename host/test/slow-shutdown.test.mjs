import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { eventually, fixture, slowShutdownExtension, SLOW_SHUTDOWN_MARKER } from './fixture.mjs';
import { pairAndTalk } from './manual/deck-smoke.mjs';

test('Host 停机等真实 SDK 的慢扩展收尾，重启自动恢复同一会话且不重发', { timeout: 45_000 }, async (t) => {
  const f = await fixture(t, { extension: slowShutdownExtension });
  const firstHost = await f.host();
  const { slot } = await pairAndTalk(f, f.server.port);
  const saved = () => f.state().slots.find((item) => item.slot_id === slot.slot_id);

  assert.deepEqual(await firstHost.stop(), [0, null]);
  assert.equal(readFileSync(join(f.agentDir, SLOW_SHUTDOWN_MARKER), 'utf8'), 'completed', 'Host 退出前必须等扩展收尾');
  const stopped = saved();
  assert.equal(stopped.state, 'stopped');
  assert.equal(stopped.stopRequested, undefined);

  const restartedHost = await f.host();
  const recovered = await eventually(() => {
    const current = saved();
    return current?.state === 'ready' ? current : undefined;
  }, 15_000);
  assert.equal(recovered.session_id, slot.session_id);
  assert.ok(recovered.runtime_instance_id);
  assert.notEqual(recovered.runtime_instance_id, slot.runtime_instance_id);
  assert.deepEqual(await restartedHost.stop(), [0, null]);
  assert.equal(f.inputs.length, 1, '自动恢复不能重发原来的模型请求');
});

test('Worker 退出未确认清理时，Host 日志只记录固定事件和原因', { timeout: 30_000 }, async (t) => {
  const logs = [];
  const f = await fixture(t, {
    extension: `export default (pi) => pi.on('session_shutdown', () => process.exit(1));`,
    onHostLog: line => logs.push(line),
  });
  const host = await f.host();
  await pairAndTalk(f, f.server.port);
  assert.deepEqual(await host.stop(), [0, null]);
  assert.equal(f.state().slots[0].state, 'unknown');
  // 子进程 exit 可能先于 stderr 管道排空。
  await eventually(() => logs.some(line => line.includes('worker_lifecycle_error')));
  assert.deepEqual(logs.filter(line => line.includes('worker_lifecycle_error')).map(line => JSON.parse(line)), [
    { event: 'worker_lifecycle_error', reason: 'disposed_missing' },
  ]);
});
