import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { eventually } from '../fixture.mjs';
import { workspaceFixture } from '../workspace-fixture.mjs';

// 显式传配套仓库入口，不把本地相邻仓库或已安装的扩展作为 CI 依赖。
const entry = process.argv[2];
if (!entry || !existsSync(entry)) throw new Error('Usage: node test/manual/workspace-smoke.mjs <pi-worktree/index.ts>');

test('真实 pi-worktree + loopback Host：工具创建、自动续跑一次、重连、恢复、返回与安全清理', async (t) => {
  const w = await workspaceFixture(t, {
    extension: `export { default } from ${JSON.stringify(resolve(entry))};`,
    modelToolCall: (_request, n) => n === 1 ? { name: 'worktree_create', args: { name: 'checked', mode: 'detached', baseRef: 'HEAD' } }
      : n === 2 ? { name: 'read', args: { path: 'app/entry.txt' } }
      : n === 3 ? { name: 'publish_file', args: { path: 'app/entry.txt' } }
      : n === 5 ? { name: 'worktree_remove', args: { worktreePath: w.target, confirmed: true } } : undefined,
  });
  const source = w.state();
  await w.send('create isolated worktree');
  const moved = await w.confirm();
  assert.equal(moved.created, true);
  assert.equal((await w.transition('completed', 'started')).operation_id, moved.operation_id);
  await eventually(() => w.f.inputs.length === 4 && w.state().state === 'ready');
  const saved = w.state().sessionPath;
  assert.equal(w.entries()[0].parentSession, source.sessionPath);
  assert.equal(w.entries()[0].cwd, w.target);
  assert.equal(w.entries().filter(e => e.customType === 'worktree:message' && e.details?.continueTask).length, 1);
  assert.ok(w.entries().some(e => e.message?.toolName === 'read' && !e.message.isError && JSON.stringify(e.message.content).includes('source')));
  assert.ok(w.entries().some(e => e.message?.toolName === 'publish_file' && !e.message.isError));
  const ready = await w.hello();
  assert.ok(ready.head_seq > 2);
  await w.restart();
  await w.send('/worktree:return');
  await w.confirm();
  assert.equal(w.state().sessionPath, source.sessionPath);
  assert.equal(w.entries()[0].cwd, w.cwd);
  assert.equal(w.f.inputs.length, 4);
  await w.send('remove the finished worktree after explicit confirmation');
  await eventually(() => w.f.inputs.length === 6 && !w.state().workspaceLease);
  assert.equal(existsSync(w.target), false);
  assert.ok(w.entries().some(e => e.message?.toolName === 'worktree_remove' && !e.message.isError));
  assert.equal(JSON.parse(readFileSync(saved, 'utf8').split('\n')[0]).id, moved.target_session_id);
});

test('真实命令：首次创建时源尚未落盘，保留工作树；手动迁移、原件恢复和 JSON 清理不触发续跑', async (t) => {
  const w = await workspaceFixture(t, { extension: `export { default } from ${JSON.stringify(resolve(entry))};` });
  const source = w.state();
  await w.send('/worktree:create {"name":"checked","mode":"detached","baseRef":"HEAD"}');
  const failed = await w.transition('failed');
  assert.equal(failed.code, 'source_unsaved');
  assert.equal(failed.created, true);
  assert.equal(w.state().session_id, source.session_id);
  assert.equal(existsSync(w.target), true);
  assert.equal(w.f.inputs.length, 0);
  await w.seed();
  await w.send(`/worktree:migrate ${JSON.stringify({ worktreePath: w.target })}`);
  const moved = await w.confirm();
  assert.equal(moved.created, false);
  const saved = w.state().sessionPath;
  await w.send('/worktree:return');
  await w.confirm();
  await w.send(`/worktree:switch ${JSON.stringify({ worktreePath: w.target, sessionId: moved.target_session_id })}`);
  await w.confirm();
  assert.equal(w.state().sessionPath, saved);
  await w.send('/worktree:return');
  await w.confirm();
  await w.send(`/worktree:remove ${JSON.stringify({ worktreePath: w.target, confirmed: true })}`);
  await eventually(() => !existsSync(w.target) && !w.state().workspaceLease);
  assert.equal(w.f.inputs.length, 1);
  assert.ok(existsSync(saved));
});
