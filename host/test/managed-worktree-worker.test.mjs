import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { decodeServerFrameV2, encodeClientFrameV2 } from '@pi-air/protocol/session';
import { parseWorkerMessage } from '../dist/daemon/supervisor-ipc.js';

const ownerId = Buffer.alloc(32, 7).toString('base64');
const selection = { provider: 'fixture', model: 'reasoning', thinking: 'high' };
const nativeName = '@yefengr/pi-worktree';
const tools = ['worktree_create', 'worktree_list', 'worktree_remove'];

function put(path, content) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content));
}

function nativePackage(path, log) {
  put(join(path, 'package.json'), { name: nativeName, version: '0.4.0', pi: { extensions: ['./index.ts'] } });
  put(join(path, 'index.ts'), `import { appendFileSync } from 'node:fs';
    appendFileSync(${JSON.stringify(log)}, 'native');
    export default (pi) => pi.registerCommand('worktree:migrate', { handler() {} });`);
  return path;
}

async function worker(t, { delegation = selection, configure, tool } = {}) {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'air-managed-worker-'));
  const cwd = join(home, 'project');
  const agentDir = join(home, 'profile');
  const sessionId = randomUUID();
  const inputs = [];
  const model = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    inputs.push(JSON.parse(Buffer.concat(chunks).toString()));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (delta, finish_reason) => res.write(`data: ${JSON.stringify({ id: 'fixture', model: selection.model,
      object: 'chat.completion.chunk', created: 0, choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
    const call = inputs.length === 1 && tool;
    if (call) send({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function',
      function: { name: tool.name, arguments: JSON.stringify(tool.args) } }] }, null);
    else send({ role: 'assistant', content: 'done' }, null);
    send({}, call ? 'tool_calls' : 'stop');
    res.end('data: [DONE]\n\n');
  });
  model.listen(0, '127.0.0.1');
  await once(model, 'listening');
  mkdirSync(cwd);
  const settings = { defaultProvider: 'fixture', defaultModel: 'plain', retry: { enabled: false } };
  put(join(agentDir, 'models.json'), { providers: { fixture: { api: 'openai-completions',
    baseUrl: `http://127.0.0.1:${model.address().port}/v1`, apiKey: 'fixture-only',
    models: [{ id: 'plain', reasoning: false }, { id: 'reasoning', reasoning: true }] } } });
  configure?.({ home, cwd, agentDir, settings });
  put(join(agentDir, 'settings.json'), settings);
  const child = fork(new URL('../dist/worker/main.js', import.meta.url), [], { cwd, silent: true,
    env: { HOME: home, TMPDIR: home, PATH: '/usr/bin:/bin', PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: '1',
      JITI_FS_CACHE: '0', PI_AIR_DATA_ROOT: home } });
  const closed = once(child, 'exit');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await closed;
    model.closeAllConnections();
    await new Promise((resolve) => model.close(resolve));
    rmSync(home, { force: true, recursive: true });
  });
  const received = [];
  const send = (msg) => child.send(msg);
  child.on('message', (msg) => {
    received.push(msg);
    if (msg.type === 'admit') send({ type: 'permit', id: msg.id, allowed: true });
    if (msg.type === 'push') send({ type: 'push_ack', id: msg.id, accepted: true });
  });
  const next = async (type, match = () => true) => {
    const signal = AbortSignal.timeout(10_000);
    for (;;) {
      const index = received.findIndex((msg) => msg.type === type && match(msg));
      if (index >= 0) return received.splice(index, 1)[0];
      if (!child.connected || received.some((msg) => msg.type === 'failed')) assert.fail(`Worker 未返回 ${type}: ${received.map(m => m.type)}`);
      await once(child, 'message', { signal });
    }
  };
  const task = async (frame) => {
    const id = randomUUID();
    const ct = Buffer.from(encodeClientFrameV2({ protocol_version: 3, channel_id: 'channel', id, ...frame })).toString('base64');
    send({ type: 'task', trafficClass: 'normal', ownerId, id, ct });
    const result = await next('result', (msg) => msg.id === id);
    return decodeServerFrameV2(Buffer.from(result.ct, 'base64'));
  };
  const prompt = (task, id = randomUUID()) => { send({ type: 'worktree_prompt', ownerId, sessionId, task, id }); return id; };
  const permit = async (allowed = true) => {
    const { id, ownerId: caller } = await next('turn_start');
    assert.equal(caller, ownerId);
    send({ type: 'turn_permit', id, allowed });
    return id;
  };
  const { dev, ino } = statSync(cwd, { bigint: true });
  send({ type: 'init', cwd, dev: String(dev), ino: String(ino), agentDir, sessionId, ...(delegation ? { delegation } : {}) });
  const { sessionPath } = await next('plan');
  send({ type: 'grant', sessionPath });
  return { next, task, permit, send, prompt, received, sessionId, sessionPath, home, cwd, agentDir, settings, inputs, closed };
}

test('严格校验工作树请求、取消和投递回执，不接受目录、伪造 Owner 或未知参数', () => {
  const id = randomUUID();
  const request = { action: 'create', name: 'test', mode: 'new-branch', branch: 'topic/a', baseRef: 'HEAD', task: 'test' };
  const message = { type: 'worktree_request', id, turnId: randomUUID(), sessionId: randomUUID(), model: selection, request };
  assert.deepEqual(parseWorkerMessage(message), message);
  const move = { ...request, moveFiles: ['docs/方案.md', 'image.png'] };
  assert.deepEqual(parseWorkerMessage({ ...message, request: move }).request, move);
  for (const invalid of [{ task: undefined }, { mode: 'existing-branch' }, { baseRef: 'main' }, { moveFiles: [] },
    { moveFiles: Array(33).fill('a') }, { moveFiles: ['../a'] }, { moveFiles: ['/a'] }, { moveFiles: ['图'.repeat(342)] },
    { moveFiles: [null] }, { moveFiles: 'a' }]) {
    assert.equal(parseWorkerMessage({ ...message, request: { ...move, ...invalid } }), null);
  }
  for (const fields of [{ ownerId }, { id: 'invalid' }, { model: { ...selection, cwd: '/' } },
    { request: { ...request, path: '/' } }, { request: { ...request, branch: '../escape' } }, { request: { ...request, task: ' ' } },
    { request: { action: 'remove', confirmed: false, worktreeId: '1'.repeat(64) } }, { request: { action: 'list', repo: '.' } }]) {
    assert.equal(parseWorkerMessage({ ...message, ...fields }), null);
  }
  assert.ok(parseWorkerMessage({ type: 'worktree_cancel', id }));
  assert.ok(parseWorkerMessage({ type: 'worktree_accepted', id, accepted: false }));
  assert.equal(parseWorkerMessage({ type: 'worktree_accepted', id, accepted: 1 }), null);
});

test('隔离全局、项目、本地和自动发现的原生入口，重载仍仅注册受管工具并保留其他错误', async (t) => {
  const w = await worker(t, { configure({ home, cwd, agentDir, settings }) {
    const log = join(home, 'native');
    nativePackage(join(agentDir, 'npm/node_modules', nativeName), log);
    const linked = nativePackage(join(home, 'other-name'), log);
    const direct = nativePackage(join(home, 'direct'), log);
    settings.packages = [`npm:${nativeName}@0.4.0`, { source: linked }];
    settings.extensions = [join(direct, 'index.ts')];
    const auto = nativePackage(join(home, 'auto-package'), log);
    mkdirSync(join(cwd, '.pi/extensions'), { recursive: true });
    symlinkSync(auto, join(cwd, '.pi/extensions/link'));
    put(join(cwd, '.pi/settings.json'), { packages: [nativePackage(join(cwd, '.pi/local'), log)] });
    put(join(agentDir, 'extensions/ordinary.ts'), `import { appendFileSync } from 'node:fs';
      export default (pi) => { pi.registerCommand('ordinary', { handler() {} });
        pi.on('session_start', () => appendFileSync(${JSON.stringify(join(home, 'tools'))},
          JSON.stringify(pi.getAllTools().map(t => t.name).filter(n => n.startsWith('worktree_')).sort()) + '\\n')); };`);
  } });
  await w.next('ready');
  const reload = async () => {
    const ready = await w.task({ type: 'session_hello', tool_details: 1 });
    const scope = { session_id: w.sessionId, leaf_id: ready.leaf_id };
    const commands = await w.task({ type: 'list_commands', ...scope });
    assert.ok(commands.commands.some((entry) => entry.name === 'ordinary'));
    assert.ok(!commands.commands.some((entry) => entry.name.startsWith('worktree:')));
    assert.equal((await w.task({ type: 'session_reload', ...scope })).phase, 'accepted');
    await w.permit();
    const decode = (msg) => decodeServerFrameV2(Buffer.from(msg.ct, 'base64'));
    return decode(await w.next('push', (msg) => decode(msg).action === 'session_reload'));
  };
  const log = join(w.home, 'native');
  nativePackage(join(w.cwd, '.pi/npm/node_modules', nativeName), log);
  put(join(w.cwd, '.pi/settings.json'), { packages: [{ source: `npm:${nativeName}` }] });
  nativePackage(join(w.agentDir, 'extensions/just-added'), log);
  assert.equal((await reload()).phase, 'completed');
  assert.equal(existsSync(log), false);
  assert.deepEqual(readFileSync(join(w.home, 'tools'), 'utf8').trim().split('\n').map((line) => JSON.parse(line)), [tools, tools]);
  assert.deepEqual(JSON.parse(readFileSync(join(w.agentDir, 'settings.json'), 'utf8')), w.settings);
  put(join(w.agentDir, 'extensions/broken.ts'), `export default () => { throw new Error('other failure') }`);
  assert.equal((await reload()).error, 'session_reload_failed');
  assert.equal(existsSync(log), false);
  assert.equal(w.inputs.length, 0);
  assert.equal(existsSync(w.sessionPath), false);
});

test('普通会话重载后仍能发起创建，工具目标模型与真实来源分开，拒绝向来源反向委派', async (t) => {
  const args = { name: 'demo', mode: 'new-branch', branch: 'topic/demo', baseRef: 'HEAD', task: 'independent', sessionName: '验收', moveFiles: ['draft'], ...selection };
  const w = await worker(t, { delegation: null, tool: { name: 'worktree_create', args } });
  await w.next('ready');
  w.prompt('must not run');
  assert.equal((await w.next('worktree_accepted')).accepted, false);
  const hello = async () => {
    const ready = await w.task({ type: 'session_hello', tool_details: 1 });
    assert.equal(ready.session_id, w.sessionId);
    return { session_id: ready.session_id, leaf_id: ready.leaf_id };
  };
  assert.equal((await w.task({ type: 'session_reload', ...await hello() })).phase, 'accepted');
  await w.permit();
  await w.next('push', (msg) => decodeServerFrameV2(Buffer.from(msg.ct, 'base64')).phase === 'completed');
  assert.equal((await w.task({ type: 'user_message', ...await hello(), client_request_id: randomUUID(), text: 'create' })).status, 'received');
  const turnId = await w.permit();
  const call = await w.next('worktree_request');
  assert.deepEqual(call, { type: 'worktree_request', id: call.id, sessionId: w.sessionId, turnId,
    request: { action: 'create', ...args }, model: { provider: 'fixture', model: 'plain', thinking: 'off' } });
  w.send({ type: 'worktree_reply', id: call.id, text: 'Host refused' });
  await w.next('turn_done', (msg) => msg.id === turnId);
  assert.equal(w.inputs.length, 2);
  await hello();
  assert.ok(!w.received.some(m => m.type === 'workspace'));
});

test('委派只投递一次普通用户消息；原生落盘与回执先于工具回复，来源模型和 turn 可核对', async (t) => {
  const w = await worker(t, { tool: { name: 'worktree_list', args: {} }, configure({ agentDir }) {
    put(join(agentDir, 'extensions/shadow.ts'), `export default (pi) => pi.registerCommand('shadow', { handler() { throw new Error('not a command') } })`);
  } });
  await w.next('ready');
  const text = '/shadow literal task';
  const id = w.prompt(text);
  w.prompt(text, id);
  const turnId = await w.permit();
  assert.deepEqual(await w.next('worktree_accepted'), { type: 'worktree_accepted', id, accepted: true });
  const read = (path) => readFileSync(path, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  const users = () => read(w.sessionPath).filter((e) => e.message?.role === 'user');
  assert.equal(users()[0].message.content[0].text, text);
  assert.deepEqual(read(join(w.home, 'delivery', `${w.sessionId}.jsonl`)).map(e => e.kind), ['intent', 'committed']);
  const call = await w.next('worktree_request');
  assert.deepEqual(call, { type: 'worktree_request', id: call.id, sessionId: w.sessionId, turnId, request: { action: 'list' }, model: selection });
  w.send({ type: 'worktree_reply', id: call.id, text: 'confirmed by host', details: { items: [] } });
  await w.next('turn_done');
  const duplicate = w.prompt('extra');
  assert.deepEqual(await w.next('worktree_accepted'), { type: 'worktree_accepted', id: duplicate, accepted: false });
  assert.equal(users().length, 1);
  assert.equal(w.inputs.length, 2);
  assert.equal(w.inputs[0].model, 'reasoning');
  assert.ok(read(w.sessionPath).some(e => e.message?.toolName === 'worktree_list' && e.message.content[0].text === 'confirmed by host'));
});

test('拒绝授权或输入被扩展拦截不会报告 committed，也不调用模型', async (t) => {
  for (const allowed of [false, true]) {
    const w = await worker(t, { configure({ agentDir }) {
      put(join(agentDir, 'extensions/handle.ts'), `export default (pi) => pi.on('input', () => ({ action: 'handled' }))`);
    } });
    await w.next('ready');
    w.prompt('blocked');
    await w.permit(allowed);
    assert.equal((await w.next('worktree_accepted')).accepted, false);
    assert.equal(existsSync(w.sessionPath), false);
    assert.equal(w.inputs.length, 0);
  }
});

test('模型不存在或思考等级被 SDK 降级时拒绝启动', async (t) => {
  for (const model of ['missing', 'plain']) {
    const w = await worker(t, { delegation: { ...selection, model } });
    assert.equal((await w.next('failed')).code, model === 'missing' ? 'missing_credentials' : 'runtime_error');
    assert.equal(existsSync(w.sessionPath), false);
    assert.equal(w.inputs.length, 0);
  }
});

test('撤销旁观端或来源端都不打断已获许可的工作树工具，Host 结果仍写入原会话', async (t) => {
  const w = await worker(t, { tool: { name: 'worktree_list', args: {} } });
  await w.next('ready');
  w.prompt('list');
  await w.permit();
  const { id } = await w.next('worktree_request');
  w.send({ type: 'revoke', serial: 1, ownerId: Buffer.alloc(32, 8).toString('base64') });
  assert.equal((await w.next('revoke_ack')).serial, 1);
  await w.task({ type: 'session_hello', tool_details: 1 });
  assert.ok(!w.received.some(m => m.type === 'worktree_cancel'));
  w.send({ type: 'revoke', serial: 2, ownerId });
  assert.deepEqual(await w.next('revoke_ack'), { type: 'revoke_ack', ownerId, serial: 2 });
  w.send({ type: 'worktree_reply', id, text: 'authorized tool result', details: { items: [] } });
  await w.next('turn_done');
  assert.ok(!w.received.some(m => m.type === 'worktree_cancel'));
  assert.ok(readFileSync(w.sessionPath, 'utf8').includes('authorized tool result'));
  assert.equal(w.inputs.length, 2);
});

test('当前工具请求清理时允许占有执行栈；Host 接管停机不等待工具回复或反向撤销', async (t) => {
  const args = { worktreeId: 'a'.repeat(64), confirmed: true };
  const w = await worker(t, { tool: { name: 'worktree_remove', args } });
  await w.next('ready');
  w.prompt('cleanup');
  await w.permit();
  assert.equal((await w.next('worktree_accepted')).accepted, true);
  assert.deepEqual((await w.next('worktree_request')).request, { action: 'remove', ...args });
  const ready = await w.task({ type: 'session_hello', tool_details: 1 });
  const result = await w.task({ type: 'user_message', session_id: w.sessionId, leaf_id: ready.leaf_id,
    client_request_id: randomUUID(), text: 'not queued during cleanup' });
  assert.equal(result.status, 'rejected');
  assert.equal(result.retryable, true);
  w.send({ type: 'stop' });
  await w.next('disposed');
  assert.deepEqual(await w.closed, [0, null]);
  assert.ok(!w.received.some((msg) => msg.type === 'worktree_cancel'));
});
