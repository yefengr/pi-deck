import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { cpSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { SESSION_RELOAD_BUSY } from '@pi-deck/protocol/session';
import { eventually, session, sessionFrame } from './fixture.mjs';
import { workspaceFixture } from './workspace-fixture.mjs';

const create = 'create checked in isolation';
const list = 'list the project worktrees';
const remove = 'remove this worktree, keep the branch';
const task = 'fixture-hold: check app/entry.txt in the independent session';
const branch = 'feature/checked';

async function world(t, options) {
  const requests = [];
  let listedId;
  const w = await workspaceFixture(t, {
    // 两个 Worker 可以交错请求，按真实末条输入而不是全局请求次序驱动工具。
    modelToolCall(body) {
      requests.push(body);
      const last = body.messages.at(-1);
      if (last.role !== 'user') return;
      const text = JSON.stringify(last.content);
      if (text.includes(create)) return { name: 'worktree_create', args: {
        name: 'checked', mode: 'new-branch', branch, baseRef: 'main', ...options,
      } };
      if (text.includes(list)) return { name: 'worktree_list', args: {} };
      if (text.includes(remove)) return { name: 'worktree_remove', args: { worktreeId: listedId, confirmed: true } };
    },
  });
  const sourceTool = async (prompt, name) => {
    const start = requests.length;
    await w.send(prompt);
    const result = await w.push(frame => frame.type === 'timeline_event' && frame.event.kind === 'tool' && frame.event.tool === name);
    await w.push(frame => frame.type === 'timeline_event' && frame.event.kind === 'run_end');
    await w.hello();
    assert.ok(requests[start]?.tools, `模型未收到工具列表：${name}`);
    const tools = requests[start].tools.map(tool => tool.function.name).filter(key => key.startsWith('worktree_'));
    assert.deepEqual(tools.sort(), ['worktree_create', 'worktree_list', 'worktree_remove']);
    const receipt = w.entries().findLast(entry => entry.message?.toolName === name)?.message;
    assert.equal(receipt?.isError, false, JSON.stringify(receipt));
    if (name === 'worktree_create') assert.equal(result.event.worktree_session_id, receipt.details.session_id);
    else assert.equal(result.event.worktree_session_id, undefined);
    return receipt;
  };
  const createChild = async () => {
    const source = w.state();
    const receipt = await sourceTool(create, 'worktree_create');
    const { items } = await w.call('list_slots');
    assert.equal(items.length, 2, JSON.stringify(receipt));
    const child = items.find(item => item.slot_id !== source.slot_id);
    assert.partialDeepStrictEqual(w.entries()[0], { id: source.session_id, cwd: w.cwd });
    assert.notEqual(child.session_id, source.session_id);
    assert.notEqual(child.runtime_instance_id, source.runtime_instance_id);
    assert.partialDeepStrictEqual(child, {
      project_id: w.project.project_id, source_session_id: source.session_id,
      workspace: { kind: 'worktree', available: true, name: 'checked' },
    });
    const id = child.workspace.worktree_id;
    assert.match(id, /^[a-f0-9]{64}$/);
    assert.partialDeepStrictEqual(receipt.details, { worktree_id: id, session_id: child.session_id, slot_id: child.slot_id });
    assert.equal(w.git(w.target, 'branch', '--show-current'), branch);
    const state = () => w.f.state().slots.find(item => item.slot_id === child.slot_id);
    const call = (type, fields) => session(w.owner, w.f, child, sessionFrame(child, type, fields));
    const hello = async () => {
      const response = await call('session_hello', { tool_details: 1 });
      assert.equal(response.type, 'session_ready');
      assert.equal(response.session_id, child.session_id);
      return response;
    };
    return { child, id, state, call, hello, receipt, source };
  };
  const listTrees = async () => {
    const receipt = await sourceTool(list, 'worktree_list');
    const { items } = JSON.parse(receipt.content[0].text);
    listedId = items[0]?.worktree_id;
    return items;
  };
  return { ...w, requests, createChild, listTrees, sourceTool };
}

test('仅内置工具：独立任务只投递一次，来源同时在线，按列表 ID 清理自身后可回读历史', async (t) => {
  const w = await world(t, { task, sessionName: '独立检查入口', provider: 'fixture', model: 'synthetic-2' });
  const { child, id, state, call, hello, receipt, source } = await w.createChild();
  assert.equal(receipt.details.accepted, true, JSON.stringify(receipt));
  assert.match(receipt.content[0].text, /新会话已接收任务.*独立执行.*汇报交接结果.*结束当前任务/);
  const pending = await eventually(() => w.f.inputs.find(input => input.text.includes(task) && input.release));
  assert.partialDeepStrictEqual(await w.listTrees(), [{ worktree_id: id, name: 'checked', branch, status: 'busy', session_count: 1 }]);
  assert.equal(pending.outputClosed, false);
  const refused = await w.sourceTool(remove, 'worktree_remove');
  assert.match(refused.content[0].text, /其他实例占用/);
  assert.equal(state().runtime_instance_id, child.runtime_instance_id);
  assert.equal(pending.outputClosed, false);
  pending.release();
  await eventually(() => state().state === 'ready');
  const native = readFileSync(state().sessionPath, 'utf8').trim().split('\n').map(JSON.parse);
  assert.partialDeepStrictEqual(native[0], { id: child.session_id, cwd: w.target });
  assert.equal(native[0].parentSession, undefined);
  assert.equal(native.filter(entry => entry.message?.role === 'user').length, 1);
  assert.equal(child.session_name, '独立检查入口');
  const delegated = w.requests.find(body => JSON.stringify(body.messages.at(-1).content).includes(task));
  assert.equal(delegated.model, 'synthetic-2');
  assert.ok(!JSON.stringify(delegated.messages).includes(create));

  // 普通 Git 合并与清理各自授权。自清理只能移除目标工作树，不能影响来源的未提交文件。
  writeFileSync(join(w.target, 'result'), 'checked');
  w.git(w.target, 'add', 'result');
  w.git(w.target, '-c', 'user.name=fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'checked');
  writeFileSync(join(w.cwd, 'draft'), 'keep me');
  w.git(w.cwd, 'merge', '--ff-only', branch);
  assert.equal(readFileSync(join(w.f.project, 'result'), 'utf8'), 'checked');
  assert.equal(readFileSync(join(w.cwd, 'draft'), 'utf8'), 'keep me');
  const ready = await hello();
  const sent = await call('user_message', { leaf_id: ready.leaf_id, client_request_id: randomUUID(), text: remove });
  assert.equal(sent.status, 'received', JSON.stringify(sent));
  // 与 PWA 一致：收到端点移除就刷新一次，不能依赖轮询 Host 私有状态或手动重载。
  await w.owner.next(frame => frame.type === 'endpoint_removed' && frame.endpoint_id === child.slot_id &&
    frame.runtime_instance_id === child.runtime_instance_id, 12_000);
  const slots = (await w.call('list_slots')).items;
  const stopped = slots.find(item => item.slot_id === child.slot_id);
  assert.partialDeepStrictEqual(stopped, {
    session_id: child.session_id, state: 'stopped', source_session_id: source.session_id,
    workspace: { worktree_id: id, available: false, removed: true, branch_status: 'preserved' },
  });
  assert.equal(stopped.runtime_instance_id, undefined);
  assert.equal(existsSync(w.target), false);
  assert.equal(w.git(w.cwd, 'rev-parse', `refs/heads/${branch}`), w.git(w.cwd, 'rev-parse', 'main'));
  const history = await w.call('read_session_history', { slot_id: child.slot_id, session_id: child.session_id });
  assert.equal(history.session_id, child.session_id, JSON.stringify(history));
  assert.deepEqual(history.events.filter(event => event.kind === 'user').map(event => event.blocks[0].text), [task, remove]);
  assert.equal(state().state, 'stopped');
  assert.equal(state().stopRequested, true);
  assert.deepEqual(await w.listTrees(), []);
  assert.equal(w.slot.session_id, source.session_id);
  assert.equal(w.state().runtime_instance_id, source.runtime_instance_id);
  assert.equal(w.state().sessionPath, source.sessionPath);
  assert.equal(w.f.inputs.filter(input => input.text.includes(task)).length, 1);
});

test('来源撤权后模型才调用工具，仍可在原项目派生独立会话并且只投递一次', async (t) => {
  const w = await world(t, { task });
  const [{ short_id }] = await w.f.cli('owners');
  await w.send(`fixture-hold: ${create}`);
  const source = await eventually(() => w.f.inputs.find(input => input.text.includes(create) && input.release));
  await w.f.cli('revoke', short_id);
  assert.deepEqual(w.f.state().owners, []);
  assert.equal(source.outputClosed, false);
  source.release();
  const pending = await eventually(() => w.f.inputs.find(input => input.text.includes(task) && input.release), 15_000);
  const child = () => w.f.state().slots.find(item => item.sourceSessionId === w.slot.session_id);
  assert.equal(child().project_id, w.project.project_id);
  assert.equal(child().lastOwnerId, w.owner.who.id);
  await eventually(() => w.entries().some(entry => entry.message?.toolName === 'worktree_create' && entry.message.details?.accepted));
  pending.release();
  await eventually(() => child().state === 'ready' && readFileSync(child().sessionPath, 'utf8').includes('local fixture'));
  assert.equal(w.f.inputs.filter(input => input.text.includes(task)).length, 1);
  assert.equal(w.state().runtime_instance_id, w.slot.runtime_instance_id);
});

test('接收首条任务后停止来源实例，目标保留原运行代并独立完成，不重发任务', async (t) => {
  const w = await world(t, { task });
  const { child, state, source, receipt } = await w.createChild();
  assert.equal(receipt.details.accepted, true);
  const pending = await eventually(() => w.f.inputs.find(input => input.text.includes(task) && input.release));
  assert.equal(child.session_name, 'fixture-hold: check in the ind');
  const stopped = await w.call('stop_slot', { slot_id: source.slot_id, runtime_instance_id: source.runtime_instance_id });
  assert.equal(stopped.state, 'stopped');
  assert.equal(pending.outputClosed, false);
  pending.release();
  await eventually(() => state().state === 'ready' && readFileSync(state().sessionPath, 'utf8').includes('local fixture'));
  assert.equal(state().runtime_instance_id, child.runtime_instance_id);
  assert.equal(w.f.inputs.filter(input => input.text.includes(task)).length, 1);
  assert.equal(w.state().state, 'stopped');
  const before = state();
  const inputs = w.f.inputs.length;
  assert.deepEqual(await w.host.stop(), [0, null]);
  await w.f.host();
  await eventually(() => state().state === 'ready', 15_000);
  assert.equal(w.state().state, 'stopped');
  assert.equal(w.state().stopRequested, true);
  assert.notEqual(state().runtime_instance_id, child.runtime_instance_id);
  assert.equal(state().session_id, child.session_id);
  assert.equal(state().sessionPath, before.sessionPath);
  assert.equal(state().sourceSessionId, source.session_id);
  assert.equal(state().workspace.cwd, w.target);
  assert.equal(w.f.inputs.length, inputs);
});

test('用户全局也安装原生包：启动和重载保持内置工具，仅创建时新会话等待输入', async (t) => {
  const w = await world(t);
  await w.seed();
  const settings = join(w.f.agentDir, 'settings.json');
  const config = { ...JSON.parse(readFileSync(settings, 'utf8')), packages: ['npm:@yefengr/pi-worktree'] };
  const copy = join(w.f.agentDir, 'npm', 'node_modules', '@yefengr', 'pi-worktree');
  cpSync(dirname(fileURLToPath(import.meta.resolve('@yefengr/pi-worktree'))), copy, { recursive: true });
  writeFileSync(settings, JSON.stringify(config));
  await w.restart();
  assert.deepEqual(await w.listTrees(), []);
  await eventually(async () => {
    const response = await w.request('session_reload', { leaf_id: w.slot.leaf_id });
    if (response.error === SESSION_RELOAD_BUSY) return false;
    assert.equal(response.phase, 'accepted', JSON.stringify(response));
    return true;
  });
  await w.push(frame => frame.type === 'session_reloaded');
  await w.hello();
  const before = w.f.inputs.length;
  const { child, state, hello, receipt } = await w.createChild();
  assert.equal(child.session_name, undefined);
  assert.match(receipt.content[0].text, /未投递任务.*等待用户输入.*不要在来源会话代为实施/);
  assert.equal(child.state, 'ready');
  assert.equal((await hello()).head_seq, 0);
  assert.equal(existsSync(state().sessionPath), false);
  // 只有来源会话发起创建工具及读取回执两次模型请求。
  assert.equal(w.f.inputs.length - before, 2);
  assert.deepEqual(JSON.parse(readFileSync(settings, 'utf8')), config);
});
