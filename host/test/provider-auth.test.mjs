import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { ProviderManager } from '../dist/daemon/providers.js';
const start = { kind: 'authorize', revision: 'a'.repeat(64), name: '测试' };
const snapshot = { revision: start.revision, providers: [], codexAccounts: [], groups: [], catalog: [] };
for (const mode of ['success', 'failure', 'cancel', 'timeout', 'disconnect', 'revoke', 'project_removed'])
  test(`隔离设备授权 ${mode}`, async () => {
    const disconnected = new AbortController();
    const login = Promise.withResolvers();
    let signal;
    const manager = new ProviderManager(
      'unused',
      () => {},
      () => [],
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
