import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { serveLocal, tryLocal } from '../dist/daemon/local-socket.js';

function dataRoot(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'deck-socket-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

for (const command of [
  { command: 'stop', id: '--all' },
  { command: 'project-remove', id: randomUUID(), force: true },
  { command: 'status' },
  { command: 'project-remove', id: randomUUID(), force: false },
]) {
  const normalStop = command.command === 'stop' || command.force === true;
  test(`本机 ${command.command}${'force' in command ? ` force=${command.force}` : ''} 两端使用${normalStop ? 70 : 15}秒预算`, async t => {
    const root = dataRoot(t);
    const scheduled = [];
    const setTimeout = Socket.prototype.setTimeout;
    // 等比例压缩 socket 等待，服务响应晚于普通查询预算，早于正常停止预算。
    t.mock.method(Socket.prototype, 'setTimeout', function (ms, ...args) {
      scheduled.push(ms);
      return setTimeout.call(this, ms / 100, ...args);
    });
    const service = await serveLocal(root, async received => {
      assert.deepEqual(received, command);
      await delay(250);
      return 'done';
    });
    try {
      if (normalStop) {
        assert.deepEqual(await tryLocal(root, command), { result: 'done' });
        assert.equal(scheduled.filter(ms => ms === 70_000).length, 2);
        assert.equal(scheduled.filter(ms => ms === 15_000).length, 1, '读取未解析的请求仍保持短期限');
      } else {
        await assert.rejects(tryLocal(root, command), { code: 'local_socket_timeout' });
        assert.ok(scheduled.every(ms => ms === 15_000));
      }
    } finally { await service.close(); }
  });
}

test('本机 socket 关闭留足停止回包时间，完成后立即关闭', async t => {
  const root = dataRoot(t);
  const entered = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const service = await serveLocal(root, async () => { entered.resolve(); return finish.promise; });
  const scheduled = [];
  const setTimeout = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (run, ms, ...args) => {
    scheduled.push(ms);
    return setTimeout(run, ms, ...args);
  });
  const reply = tryLocal(root, { command: 'stop', id: '--all' });
  await entered.promise;
  let closed = false;
  const closing = service.close().then(() => { closed = true; });
  await Promise.resolve();
  assert.equal(closed, false);
  assert.ok(scheduled.includes(70_000));
  finish.resolve('stopped');
  assert.deepEqual(await reply, { result: 'stopped' });
  await closing;
  assert.equal(closed, true);
});
