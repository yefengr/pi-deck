import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { CONTROL_VERSION, decodeControlEvent, decodeControlResponse, decodePairOk, encodeControlRequest, encodePairRequest } from '@pi-air/protocol/control';
import { decodeServerFrameV2, encodeClientFrameV2, PROTOCOL_VERSION_V2 } from '@pi-air/protocol/session';
import { startRelay } from '@pi-air/relay';
import { encodeFileFrame, WIRE_VERSIONS } from '@pi-air/protocol/outer';
import { controlRoute, bulkRoute, withLimit } from '../../relay/test/client.mjs';

const CLI = fileURLToPath(new URL('../dist/cli/main.js', import.meta.url));
const exec = promisify(execFile);
const requestTimeout = 12_000;
const retryMarker = 'fixture-retry-twice';
const fastStreamMarker = 'fixture-stream-withdraw';
const fastStreamTickMs = 27;
const fastStreamBurst = 5;
const fastStreamThinkingTicks = 30;
const fastStreamMaxTicks = 450;

function fastStream(res, sse) {
  let tick = 0;
  sse({ role: 'assistant' }, null);
  const timer = setInterval(() => {
    if (tick === fastStreamThinkingTicks) sse({ content: '高速流式正文 ' }, null);
    const isThinking = tick < fastStreamThinkingTicks;
    for (let index = 0; index < fastStreamBurst; index++) {
      const sequence = (isThinking ? tick : tick - fastStreamThinkingTicks) * fastStreamBurst + index;
      sse({ [isThinking ? 'reasoning_content' : 'content']: `${sequence} ` }, null);
    }
    if (++tick >= fastStreamMaxTicks) {
      // 只作为用例失败时的收尾；成功的撤回必须主动关闭仍在工作的 HTTP 响应。
      clearInterval(timer);
      sse({}, 'stop');
      res.end('data: [DONE]\n\n');
    }
  }, fastStreamTickMs);
  res.once('close', () => clearInterval(timer));
}

export async function eventually(fn, timeout = 6000) {
  const until = Date.now() + timeout;
  for (;;) {
    const result = await fn();
    if (result) return result;
    if (Date.now() >= until) throw new Error('condition timed out');
    await delay(25);
  }
}

export const SLOW_SHUTDOWN_MARKER = 'slow-shutdown';
// 超过旧版正常停止的 5 秒及其 TERM 等待。
export const slowShutdownExtension = `import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
export default (pi) => {
  const marker = join(process.env.PI_CODING_AGENT_DIR, ${JSON.stringify(SLOW_SHUTDOWN_MARKER)});
  pi.on('session_shutdown', async () => {
    if (existsSync(marker)) return;
    writeFileSync(marker, 'started');
    await delay(7_000);
    writeFileSync(marker, 'completed');
  });
};`;

export async function fixture(t, { extension, relay = true, hostname = 'air-fixture.local', bin, modelToolCall, modelReply, overflowAt, onHostLog, stubWorkerTools = false, defaultProfile = false } = {}) {
  const base = mkdtempSync(join(realpathSync(process.platform === 'darwin' ? '/tmp' : tmpdir()), 'air-'));
  const home = join(base, 'home');
  const scratch = defaultProfile ? join(home, '.pi-air') : join(base, 'profile');
  const root = join(scratch, 'host');
  const agentDir = join(scratch, 'agent');
  const project = join(defaultProfile ? home : scratch, 'project');
  for (const path of [home, scratch, project, agentDir, join(agentDir, 'extensions')]) mkdirSync(path, { mode: 0o700 });
  const runEnv = { HOME: home, PATH: '/usr/bin:/bin:/usr/sbin:/sbin', TMPDIR: scratch, XDG_CONFIG_HOME: join(home, '.config'),
    XDG_CACHE_HOME: join(home, '.cache'), PI_OFFLINE: '1', PI_CODING_AGENT_DIR: agentDir, PI_AIR_HOME: scratch };
  if (bin) runEnv.PATH = `${dirname(process.execPath)}${delimiter}${runEnv.PATH}`;
  const children = new Set();
  const relays = new Set();
  const modelSockets = new Set();
  const inputs = [];
  let retryInputs = 0;
  const model = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') { res.writeHead(404).end(); return; }
    const raw = [];
    for await (const chunk of req) raw.push(chunk);
    const body = JSON.parse(Buffer.concat(raw).toString());
    const text = JSON.stringify(body.messages?.at(-1)?.content ?? '');
    const input = { text, outputClosed: false };
    inputs.push(input);
    res.on('close', () => { input.outputClosed = true; });
    if (text.includes('fixture-unsafe-error')) {
      res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: {
        message: 'Bearer PRIVATE_TOKEN /private/path\nRequest body: echoed-input', type: 'unknown_fixture_failure',
      } }));
      return;
    }
    // 只让标记输入的前两次请求失败，SDK 是否重试由测试临时配置决定。
    if (text.includes(retryMarker) && ++retryInputs <= 2) {
      res.writeHead(429, { 'content-type': 'application/json' }).end(JSON.stringify({ error: {
        message: 'Synthetic rate limit', type: 'rate_limit_error', code: 'rate_limit_exceeded',
      } }));
      return;
    }
    // 只让带合成标记的第一轮触发 SDK 上下文溢出；压缩后的同一用户轮可以重试成功。
    if (inputs.length === overflowAt || (text.includes('fixture-overflow') && inputs.filter((entry) => entry.text.includes('fixture-overflow')).length === 1)) {
      res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: {
        message: 'Request exceeds the model context window (context_length_exceeded)',
        type: 'invalid_request_error', code: 'context_length_exceeded',
      } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.flushHeaders();
    const sse = (delta, finish_reason) => res.write(`data: ${JSON.stringify({ id: 'synthetic', model: 'synthetic-1',
      object: 'chat.completion.chunk', created: 0, choices: [{ index: 0, delta, finish_reason }],
      ...(finish_reason ? { usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } } : {}) })}\n\n`);
    const reply = () => {
      if (res.destroyed || res.writableEnded) return;
      const publish = text.includes('fixture-publish') && body.messages?.at(-1)?.role === 'user' &&
        body.tools?.some((tool) => tool.function?.name === 'publish_file');
      const call = modelToolCall?.(body, inputs.length);
      if (call) sse({ role: 'assistant', tool_calls: [call].flat().map(({ name, args }, index) => ({
        index, id: `call_${inputs.length}${index ? `_${index}` : ''}`, type: 'function',
        function: { name, arguments: JSON.stringify(args) },
      })) }, null);
      else if (publish) sse({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_fixture_publication', type: 'function',
        function: { name: 'publish_file', arguments: JSON.stringify({ path: 'phase3-sample.txt' }) } }] }, null);
      else {
        if (text.includes('fixture-reasoning')) sse({ role: 'assistant', reasoning_content: 'synthetic reasoning trace' }, null);
        sse({ role: 'assistant', content: modelReply?.(body) ?? 'local fixture' }, null);
      }
      sse({}, publish || call ? 'tool_calls' : 'stop');
      res.end('data: [DONE]\n\n');
    };
    if (text.includes(fastStreamMarker)) { fastStream(res, sse); return; }
    if (text.includes('fixture-hold')) { input.release = reply; return; } // 也可验证真实 AbortSignal 关闭连接。
    reply();
  });
  model.on('connection', (socket) => { modelSockets.add(socket); socket.on('close', () => modelSockets.delete(socket)); });
  model.listen(0, '127.0.0.1');
  await once(model, 'listening');
  const modelId = { id: 'synthetic-1', name: 'Synthetic 1', reasoning: false, input: ['text'], contextWindow: 8192, maxTokens: 512, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
  writeFileSync(join(agentDir, 'models.json'), JSON.stringify({ providers: { fixture: { baseUrl: `http://127.0.0.1:${model.address().port}/v1`, api: 'openai-completions', apiKey: 'isolated-fixture-only', models: [modelId, { ...modelId, id: 'synthetic-2' }, { ...modelId, id: 'synthetic-thinking', name: 'Synthetic reasoning', reasoning: true, contextWindow: 16384 }] } } }));
  writeFileSync(join(agentDir, 'auth.json'), JSON.stringify({ fixture: { type: 'api_key', key: 'isolated-fixture-only' } }), { mode: 0o600 });
  writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({ defaultProvider: 'fixture', defaultModel: 'synthetic-1', enabledModels: ['fixture/synthetic-1', 'fixture/synthetic-2', 'fixture/synthetic-thinking'], retry: { enabled: false } }));
  if (extension) writeFileSync(join(agentDir, 'extensions', 'test-fixture.ts'), extension);
  const hostStub = join(scratch, 'host-stub.mjs');
  // 前台 PATH 不再控制产品工具。仅在指定故障用例的临时 Host 中替换 fork 时的工具目录。
  writeFileSync(hostStub, `import os from 'node:os';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
os.hostname = () => ${JSON.stringify(hostname)};
if (${stubWorkerTools}) {
  const fork = childProcess.fork;
  childProcess.fork = (entry, args, options) => fork(entry, args, {
    ...options, env: { ...options.env, PATH: ${JSON.stringify(scratch)} + ':' + options.env.PATH },
  });
}
syncBuiltinESMExports();
`);
  t.after(async () => {
    await Promise.allSettled([...children].map((proc) => proc.stop()));
    await Promise.allSettled([...relays].map((server) => server.close()));
    for (const socket of modelSockets) socket.destroy();
    await new Promise((done) => model.close(done));
    rmSync(base, { recursive: true, force: true });
  });

  const start = async (port = 0) => {
    const server = await startRelay({ port, limits: { creditTimeoutMs: 3200 } });
    relays.add(server);
    return server;
  };
  const server = relay ? await start() : undefined;
  const cliText = async (...args) => {
    const { stdout } = await exec(bin ?? process.execPath, bin ? args : [CLI, ...args], { env: runEnv, cwd: scratch, timeout: requestTimeout });
    return stdout;
  };
  const cli = async (...args) => JSON.parse(await cliText(...args));
  const rejected = async (error, ...args) => assert.rejects(cli(...args), (failure) => failure.stderr?.includes(`"error":"${error}"`));
  const host = async (relayTarget = server?.port) => {
    const args = ['run', '--relay', typeof relayTarget === 'string' ? relayTarget : `ws://127.0.0.1:${relayTarget}`];
    const child = spawn(bin ?? process.execPath, bin ? args : ['--import', hostStub, CLI, ...args], {
      env: runEnv, cwd: scratch, stdio: ['ignore', 'ignore', 'pipe'],
    });
    const closed = once(child, 'exit');
    const lines = createInterface({ input: child.stderr });
    const proc = {
      pid: child.pid, closed,
      stop: async (signal = 'SIGTERM') => {
        if (child.exitCode === null && child.signalCode === null) child.kill(signal);
        try { return await withLimit(closed, 10000); }
        catch (err) { child.kill('SIGKILL'); await closed; throw err; }
      },
    };
    children.add(proc);
    await withLimit(new Promise((resolve, reject) => {
      lines.on('line', (line) => {
        onHostLog?.(line);
        try {
          const event = JSON.parse(line);
          if (event.event === 'host_listening') resolve();
          else if (event.error) reject(new Error(event.error));
        } catch { /* 运行时警告不包含业务正文。 */ }
      });
      void closed.then(() => reject(new Error('host exited before listening')));
    }), 6000);
    return proc;
  };
  const { device_id: device } = await cli('init');
  return { scratch, project, world: runEnv, agentDir, root, device, server, start, cliText, cli, rejected, host, inputs, state: () => JSON.parse(readFileSync(join(root, 'state.json'), 'utf8')) };
}

export async function pair(f, client, { ttl, resolveId = randomUUID(), requestId = randomUUID() } = {}) {
  const { code } = await f.cli('pair', ...(ttl ? ['--ttl', String(ttl)] : []));
  const target = await eventually(async () => {
    client.send({ type: 'resolve_pairing_code', request_id: resolveId, code });
    const target = await client.next('pairing_target');
    return target.found === false ? undefined : target;
  });
  assert.equal(target.control_version, CONTROL_VERSION);
  assert.equal(target.session_version, PROTOCOL_VERSION_V2);
  const packet = { ...controlRoute(f.device, target.control_runtime_id, encodePairRequest({ type: 'pair_request', control_version: CONTROL_VERSION, request_id: requestId, code })), purpose: 'pairing', pair_attempt_id: target.pair_attempt_id };
  assert.equal(await client.route(packet), 'accepted');
  const pf = await client.next((frame) => frame.type === 'route' && frame.purpose === 'pairing');
  const { hostname, ...reply } = decodePairOk(pf.ct);
  assert.deepEqual(reply, { type: 'pair_ok', control_version: CONTROL_VERSION, in_reply_to: requestId, device_id: f.device });
  return { packet, generation: target.control_runtime_id, requestId, hostname };
}

export async function subscribe(client, device) {
  client.send({ type: 'subscribe_devices', device_ids: [device] });
  return client.next((frame) => frame.type === 'device_state' && frame.device_id === device);
}

export async function control(client, f, generation, type, fields = {}, { id = randomUUID(), channel = 'healthy', dropResult = false } = {}) {
  const ct = encodeControlRequest({ type, control_version: CONTROL_VERSION, request_id: id, channel_id: channel, ...fields });
  assert.equal(await client.route(controlRoute(f.device, generation, ct)), 'accepted');
  if (dropResult) return id;
  const reply = await client.next((frame) => {
    if (frame.type !== 'route' || frame.purpose !== 'control' || frame.target.control_runtime_id !== generation) return false;
    try { if (decodeControlEvent(frame.ct).type === 'completions_changed') return false; } catch { /* 定向响应 */ }
    const response = decodeControlResponse(frame.ct);
    return response.type === `${type}_result` && response.in_reply_to === id && response.target_channel_id === channel;
  }, requestTimeout);
  const decoded = decodeControlResponse(reply.ct);
  assert.equal(reply.target.control_runtime_id, generation);
  assert.equal(decoded.type, `${type}_result`);
  return decoded.status === 'ok' ? decoded.result : { error: decoded.error.code };
}

export function sessionFrame(slot, type, fields = {}, id = randomUUID()) {
  const base = { type, id, protocol_version: 3, channel_id: 'healthy', ...fields };
  return type === 'session_hello' ? base : { leaf_id: null, ...base, session_id: slot.session_id };
}
export async function session(client, f, slot, frame, { padding = 0, awaitResult = true, trafficClass = 'bulk' } = {}) {
  const ep = { endpoint_id: slot.slot_id, runtime_instance_id: slot.runtime_instance_id };
  let outcome;
  if (frame.type === 'upload') {
    const { bytes, ...fields } = frame;
    const route_id = randomUUID();
    client.ws.send(encodeFileFrame('ownerToRelay', {
      route: { type: 'route', purpose: 'session', op: 'upload', device_id: f.device, route_id, traffic_class: 'bulk',
        target: { kind: 'session', ...ep } },
      header: { ...fields, protocol_version: WIRE_VERSIONS.session, length: bytes.length }, bytes,
    }));
    outcome = (await client.next(reply => reply.type === 'route_ack' && reply.route_id === route_id)).outcome;
  } else {
    const data = Buffer.from(encodeClientFrameV2(frame)).toString('utf8') + ' '.repeat(padding);
    const packet = { ...bulkRoute(f.device, ep, Buffer.from(data).toString('base64')), traffic_class: trafficClass };
    outcome = await client.route(packet);
  }
  if (!awaitResult) return outcome;
  assert.equal(outcome, 'accepted');
  const reply = await client.next((value) => value.type === 'route' && value.purpose === 'session' && value.target.endpoint_id === ep.endpoint_id &&
    decodeServerFrameV2(Buffer.from(value.ct, 'base64')).in_reply_to === frame.id, requestTimeout);
  return decodeServerFrameV2(Buffer.from(reply.ct, 'base64'));
}

export { Client, readFileRange } from './file-route-helper.mjs';
