import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ProviderManager } from '../dist/daemon/providers.js';
const start = { kind: 'authorize', flowId: crypto.randomUUID(), revision: 'a'.repeat(64), name: '测试' };

function managerFor(t, login, ttlMs) {
  const dir = mkdtempSync(join(tmpdir(), 'deck-provider-auth-'));
  const manager = new ProviderManager(dir, () => {}, () => [], login, ttlMs);
  t.after(async () => {
    manager.close();
    await delay(0);
    rmSync(dir, { recursive: true, force: true });
  });
  return manager;
}

test('设备码返回前可取消，旧流程不会占用通道或覆盖新授权', async (t) => {
  const pending = [];
  const manager = managerFor(t, async (_dir, _rev, _account, notify, signal) => {
    const login = Promise.withResolvers();
    pending.push({ notify, signal, login });
    return login.promise;
  });
  const run = (op, owner = 'owner') => manager.run(owner, 'page', 'project', op);
  const first = run(start);
  assert.ok((await run(start, 'other')).error);
  const cancel = { kind: 'cancel', flowId: start.flowId };
  assert.ok((await run(cancel, 'other')).error);
  assert.equal(pending[0].signal.aborted, false);
  await run(cancel);
  assert.ok((await first).error);
  assert.ok(pending[0].signal.aborted);
  const flowId = crypto.randomUUID();
  const next = run({ ...start, flowId });
  pending[0].login.reject(new Error('expired'));
  await delay(0);
  pending[1].notify('NEXT-1234', 'https://auth.openai.com/codex/device');
  assert.equal((await next).authorization.flowId, flowId);
  await run({ ...cancel, flowId });
  pending[1].login.reject(new Error('cancelled'));
});
const snapshot = { revision: start.revision, providers: [], codexAccounts: [], groups: [], catalog: [] };
for (const mode of ['success', 'failure', 'cancel', 'timeout', 'disconnect', 'revoke', 'project_removed'])
  test(`隔离设备授权 ${mode}`, async (t) => {
    const disconnected = new AbortController();
    const login = Promise.withResolvers();
    let signal;
    const manager = managerFor(
      t,
      async (_dir, _rev, _account, notify, abort, check, awaitInitiator) => {
        signal = abort;
        notify('ABCD-1234', 'https://auth.openai.com/codex/device');
        abort.addEventListener('abort', () => login.reject(new Error('fake-private-error')));
        const response = await login.promise;
        await awaitInitiator();
        assert.equal(check(), true);
        return response;
      },
      mode === 'timeout' ? 20 : 5000,
    );
    const run = (op, owner = 'owner', channel = 'page') =>
      manager.run(owner, channel, 'project', op, disconnected.signal);
    const { authorization } = await run(start);
    const poll = { kind: 'poll', flowId: authorization.flowId };
    assert.ok((await run(poll, 'other')).error);
    assert.ok((await run({ ...poll, kind: 'cancel' }, 'owner', 'other')).error);
    assert.equal(signal.aborted, false);
    switch (mode) {
      case 'success':
        login.resolve(snapshot);
        await delay(0);
        assert.ok((await run(poll, 'other')).error);
        assert.ok((await run(poll)).authorization);
        break;
      case 'failure':
        login.reject(new Error('fake-private-error'));
        break;
      case 'cancel':
        login.resolve(snapshot);
        await delay(0);
        await run({ ...poll, kind: 'cancel' });
        break;
      case 'timeout':
        await delay(35);
        break;
      case 'disconnect':
        disconnected.abort();
        break;
      case 'project_removed':
        manager.invalidateProject('project');
        break;
      case 'revoke':
        manager.revoke('owner');
        break;
    }
    await delay(0);
    const result = await manager.run('owner', 'page', 'project', poll);
    if (mode === 'success') assert.deepEqual(result, { snapshot });
    else assert.ok(result.error);
    assert.ok(!JSON.stringify(result).includes('fake-private-error'));
    assert.ok(signal.aborted);
  });
