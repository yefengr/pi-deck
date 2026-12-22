import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { parseStagingArgs, restrictBrowser, runStaging } from '../lib/release-staging.mjs';

const args = ['https://deck.stage.test', 'wss://relay.stage.test', process.execPath];
const macText = 'Pi Deck staging browser test';
const macSlot = { state: 'ready', session_id: 'mac-session', runtime_instance_id: 'mac-runtime' };
const phoneSlot = { state: 'ready', session_id: 'ios-session', runtime_instance_id: 'ios-runtime' };
const macOwner = { short_id: 'mac-owner' };
const phoneOwner = { short_id: 'ios-owner' };
const modelInput = (text) => ({ text: JSON.stringify([{ type: 'text', text }]), outputClosed: true });

function setup(t, { approval = 'PASS', phone = 'complete', mac = 'complete', cleanupFails = false } = {}) {
  const input = new PassThrough();
  input.isTTY = true;
  t.after(() => input.destroy());
  const messages = [];
  const events = [];
  let owners = [];
  let slots = [];
  const world = {
    scratch: '/isolated/staging', project: '/isolated/staging/project', world: {}, inputs: [],
    host: async (url) => assert.equal(url, args[1]),
    cli: async (command, ...values) => {
      switch (command) {
        case 'project':
          assert.deepEqual(values, ['add', world.project]);
          return { name: 'project' };
        case 'owners': return owners;
        case 'ps': return slots;
        case 'status': return { active_workers: slots.length, relay_online: true };
        case 'pair':
          events.push('phone code');
          assert.deepEqual(values, ['--ttl', '180']);
          if (phone !== 'unpaired') owners = [...owners, phoneOwner];
          if (phone !== 'unpaired' && phone !== 'no request') {
            slots = [...slots, phone === 'running' ? { ...phoneSlot, state: 'running' } : phoneSlot];
            world.inputs.push(modelInput(phone === 'wrong prompt' ? 'other test' : 'test'));
          }
          return { code: 'SYNTHETIC-CODE' };
        case 'revoke':
          events.push(`revoke ${values[0]}`);
          if (cleanupFails) throw new Error('sensitive mock cleanup log');
          owners = owners.filter(({ short_id }) => short_id !== values[0]);
          return {};
        default: assert.fail(`unexpected command: ${command}`);
      }
    },
  };
  const options = {
    input, agentSession: '',
    output: { isTTY: true, write: (msg) => {
      messages.push(msg);
      if (msg.includes('SYNTHETIC-CODE')) {
        if (approval === 'eof') queueMicrotask(() => input.end());
        else if (approval !== 'silent') queueMicrotask(() => input.write(`${approval}\n`));
      }
    } },
    createFixture: async ({ after }, options) => {
      assert.equal(options.relay, false);
      assert.equal(options.bin, process.execPath);
      after(() => events.push('close fixture'));
      return world;
    },
    verifyBrowser: async (_world, config, project) => {
      assert.deepEqual(config, parseStagingArgs(args));
      assert.equal(project.name, 'project');
      assert.equal(world.world.NODE_OPTIONS, '--import=/isolated/staging/hostname.mjs');
      owners = [macOwner];
      if (mac === 'error') throw new Error('sensitive browser log');
      slots = [macSlot];
      world.inputs.push(modelInput(macText));
      return macOwner.short_id;
    },
  };
  return { options, events, messages };
}

test('只接受 HTTPS PWA 与根路径 WSS Relay，规范化 origin', () => {
  assert.deepEqual(parseStagingArgs(['https://Deck.Stage.Test:443/app/', 'wss://Relay.Stage.Test:443/', process.execPath]),
    { pwaOrigin: args[0], appUrl: `${args[0]}/app`, relayOrigin: args[1], bin: process.execPath });
  for (const invalid of [
    ['http://deck.stage.test', args[1], args[2]],
    ['https://deck.stage.test/another', args[1], args[2]],
    ['https://deck.stage.test/app?', args[1], args[2]],
    ['https://deck.stage.test/app\n', args[1], args[2]],
    ['https://user:secret@deck.stage.test', args[1], args[2]],
    ['https://deck.stage.test\\', args[1], args[2]],
    [args[0], 'ws://relay.stage.test', args[2]],
    [args[0], 'wss://relay.stage.test/#', args[2]],
    [args[0], 'wss://relay.stage.test/anything', args[2]],
    [args[0], 'wss://relay.stage.test:0', args[2]],
    [args[0], args[1], 'relative-bin'],
    [...args, 'extra'],
  ]) assert.throws(() => parseStagingArgs(invalid), /无效|用法/);
});

test('非交互 stdin、stdout 或代理会话均不得启动 fixture', async () => {
  for (const options of [
    { input: {} }, { output: {} }, { agentSession: 'agent' },
  ]) await assert.rejects(runStaging(args, {
    input: { isTTY: true }, output: { isTTY: true }, agentSession: '',
    createFixture: () => assert.fail('non-interactive run touched fixture'), ...options,
  }), /独立交互终端/);
});

test('桌面失败立即清理，不签发手机配对码、不透出底层异常', async (t) => {
  const { options, events, messages } = setup(t, { mac: 'error' });
  await assert.rejects(runStaging(args, options), { message: '桌面隔离配对和会话失败。' });
  assert.deepEqual(events, ['revoke mac-owner', 'close fixture']);
  assert.deepEqual(messages, []);
});

test('iPhone 只有 PASS 且独立配对、准确请求和完成同时成立才通过', async (t) => {
  for (const [phone, error] of [
    ['unpaired', /独立设备授权/], ['no request', /回环模型请求/], ['wrong prompt', /回环模型请求/], ['running', /完成回复/],
  ]) await t.test(phone, async (t) => {
    const { options, events, messages } = setup(t, { phone });
    await assert.rejects(runStaging(args, options), error);
    assert.deepEqual(events, ['phone code', 'revoke mac-owner', ...(phone === 'unpaired' ? [] : ['revoke ios-owner']), 'close fixture']);
    assert.equal(messages.length, 1);
    assert.match(messages[0], /SYNTHETIC-CODE/);
  });

  const { options, events, messages } = setup(t);
  await runStaging(args, options);
  assert.deepEqual(events, ['phone code', 'revoke mac-owner', 'revoke ios-owner', 'close fixture']);
  assert.equal(messages.filter((msg) => msg.includes('SYNTHETIC-CODE')).length, 1);
  assert.match(messages.at(-1), /验收通过/);
});

test('人工取消、EOF、超时或撤权失败均不放行', async (t) => {
  for (const [label, settings, error] of [
    ['空输入', { approval: '' }, /取消/],
    ['超时', { approval: 'silent' }, /超时/],
    ['明确取消', { approval: 'cancel' }, /取消/],
    ['EOF', { approval: 'eof' }, /取消/],
    ['撤权失败', { cleanupFails: true }, /清理失败/],
  ]) await t.test(label, async (t) => {
    const { options, events, messages } = setup(t, settings);
    await assert.rejects(runStaging(args, { ...options, phoneTimeout: 20 }), error);
    assert.deepEqual(events, ['phone code', 'revoke mac-owner', 'revoke ios-owner', 'close fixture']);
    assert.equal(messages.length, 1);
  });
});

test('只在验收成功后以独占权限写入十进制人工等待毫秒数', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'deck-staging-timing-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const timingPath = join(dir, 'duration');
  const first = setup(t, { approval: 'cancel' });
  await assert.rejects(runStaging(args, { ...first.options, timingPath }), /取消/);
  await assert.rejects(stat(timingPath), { code: 'ENOENT' });

  await assert.rejects(runStaging(args, { ...setup(t).options, timingPath: 'relative' }), /必须是绝对路径/);
  await runStaging(args, { ...setup(t).options, timingPath });
  const duration = await readFile(timingPath, 'utf8');
  assert.match(duration, /^\d+$/);
  assert.equal((await stat(timingPath)).mode & 0o777, 0o600);

  const duplicate = setup(t);
  await assert.rejects(runStaging(args, { ...duplicate.options, timingPath }), /写入.*失败/);
  assert.equal(await readFile(timingPath, 'utf8'), duration);
  assert.equal(duplicate.events.at(-1), 'close fixture');
  assert.equal(duplicate.messages.length, 1);
});

test('浏览器仅放行指定 HTTP 来源和 WSS 端点，不跟随 HTTP 重定向', async (t) => {
  async function mockRoutes() {
    let handleHttp, blocksSocket, handleSocket;
    const check = await restrictBrowser({
      route: async (pattern, handler) => { assert.equal(pattern, '**/*'); handleHttp = handler; },
      routeWebSocket: async (matcher, handler) => { blocksSocket = matcher; handleSocket = handler; },
    }, parseStagingArgs(args));
    return { check, handleHttp, blocksSocket, handleSocket };
  }
  const { check, handleHttp, blocksSocket, handleSocket } = await mockRoutes();
  const events = [];
  const response = { status: () => 200, dispose: async () => events.push('dispose') };
  await handleHttp({
    request: () => ({ url: () => `${args[0]}/app` }),
    fetch: async (options) => { assert.equal(options.maxRedirects, 0); return response; },
    fulfill: async (value) => { assert.equal(value.response, response); events.push('fulfill'); },
  });
  assert.deepEqual(events, ['fulfill', 'dispose']);
  assert.equal(blocksSocket(new URL(`${args[1]}/`)), false);
  assert.equal(blocksSocket(new URL(`${args[1]}/unexpected`)), true);
  assert.equal(blocksSocket(new URL('wss://outside.test/')), true);
  check();
  await handleSocket({ close: async () => events.push('close socket') });
  assert.equal(events.at(-1), 'close socket');
  assert.throws(check, /偏离预发端点/);

  for (const url of ['https://outside.test/app', `${args[0]}/redirect`]) await t.test(url, async () => {
    const { check, handleHttp } = await mockRoutes();
    let aborted = false;
    let fetched = false;
    await handleHttp({
      request: () => ({ url: () => url }),
      abort: async (reason) => { assert.equal(reason, 'blockedbyclient'); aborted = true; },
      fetch: async () => { fetched = true; return { status: () => 302, dispose: async () => {} }; },
    });
    assert.equal(fetched, url.startsWith(args[0]));
    assert.equal(aborted, true);
    assert.throws(check, /偏离预发端点/);
  });
});
