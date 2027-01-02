// 仅在已登录图形会话的 Mac 上，针对本机刚生成、已经核验摘要的独立测试包执行。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { PROTOCOL_VERSION as outer } from '@pi-air/protocol/outer';
import { CONTROL_VERSION as control } from '@pi-air/protocol/control';
import { PROTOCOL_VERSION_V2 as session } from '@pi-air/protocol/session';
import { cliScript, fileSummary, NODE, SEARCH_LICENSES } from '../../../scripts/lib/channel-mac-format.mjs';
import { probeMac } from '../../../scripts/lib/channel-mac-probe.mjs';
import { eventually, fixture } from '../fixture.mjs';
import { pairAndTalk } from './air-smoke.mjs';

function catalog(build, channel) {
  const digest = 'e'.repeat(64);
  const base = { id: build, input: digest, outer };
  const payload = { sha256: digest, bytes: 1 };
  const channels = { preview: [], stable: [] };
  const version = channel === 'preview' ? '1.0.0-rc.10' : '1.0.0';
  const sha = 'e'.repeat(40);
  channels[channel].push({ version, sha, host: build, pwa: build, relay: build });
  return { schema: 1, generation: 1, channels, builds: {
    host: [{ ...base, control, session, data: 2, payloads: { arm64: payload, x64: payload } }],
    relay: [{ ...base, imageSha256: digest }], pwa: [{ ...base, control, session, cache: 1, indexSha256: digest }],
  }, downloads: [{ host: build, channel, version, sha, arm64: payload, x64: payload }] };
}

async function siteFor(t, port, { build, channel }) {
  const route = `/relay/${build}/`;
  const site = createServer((req, res) => {
    if (req.url === '/releases/catalog.json') res.end(JSON.stringify(catalog(build, channel)));
    else if (req.url === `${route}health`) res.end('OK');
    else res.writeHead(404).end();
  });
  site.on('upgrade', (req, peer, head) => {
    if (req.url !== route) { peer.destroy(); return; }
    const upstream = connect(port, '127.0.0.1');
    peer.on('error', () => upstream.destroy()).on('close', () => upstream.destroy());
    upstream.on('error', () => peer.destroy()).on('close', () => peer.destroy());
    const headers = Object.entries(req.headers).map(([key, value]) => `${key}: ${value}`).join('\r\n');
    upstream.write(`GET / HTTP/1.1\r\n${headers}\r\n\r\n`);
    upstream.write(head);
    peer.pipe(upstream).pipe(peer);
  });
  site.listen(0, '127.0.0.1');
  await once(site, 'listening');
  t.after(() => site.close());
  return `http://127.0.0.1:${site.address().port}`;
}

// 从 ZIP 内的 Host 目录解析 SDK，不允许上层工作区或本机安装的工具补齐缺项。
function checkSearchTools(app, env) {
  const cwd = join(env.HOME, 'search fixture');
  mkdirSync(cwd);
  writeFileSync(join(cwd, 'probe.txt'), 'offline-search-marker\n');
  execFileSync(join(app, NODE), ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { mkdirSync, writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    import { fileURLToPath } from 'node:url';
    const spec = '@earendil-works/pi-coding-agent';
    assert.ok(fileURLToPath(import.meta.resolve(spec)).startsWith(process.cwd() + '/'));
    let requests = 0;
    globalThis.fetch = async () => { requests++; throw Error('unexpected fetch'); };
    const sdk = await import(spec);
    const cwd = process.argv[1];
    const bin = join(process.env.PI_CODING_AGENT_DIR, 'bin');
    const system = process.env.PATH;
    const user = join(cwd, 'user');
    const run = async (tool, input) => (await tool.execute('smoke', input)).content[0].text.trim();
    const bash = command => run(sdk.createBashTool(cwd), { command });
    assert.equal(await bash('command -v rg; command -v fd'), [bin+'/rg', bin+'/fd'].join('\\n'));
    assert.equal(await bash('rg offline-search-marker probe.txt && fd -g probe.txt'), 'offline-search-marker\\nprobe.txt');
    mkdirSync(user);
    for (const name of ['rg', 'fd']) writeFileSync(join(user, name), '#!/bin/sh\\necho user-' + name, {mode:0o700});
    process.env.PATH = [user, system].join(':');
    assert.equal(await bash('command -v rg; command -v fd'), [bin+'/rg', bin+'/fd'].join('\\n'));
    process.env.PATH = [user, bin, system].join(':');
    assert.equal(await bash('rg; fd'), 'user-rg\\nuser-fd');
    assert.match(await run(sdk.createGrepTool(cwd), {pattern:'offline-search-marker'}), /probe[.]txt.*offline-search-marker/u);
    assert.equal(await run(sdk.createFindTool(cwd), {pattern:'probe.txt'}), 'probe.txt');
    assert.equal(requests, 0);`, cwd], {
    cwd: join(app, 'host'), timeout: 30_000,
    env: { ...env, PI_CODING_AGENT_DIR: join(env.HOME, '.pi-air/agent'), PI_OFFLINE: '1' },
  });
}

function checkShellCommand(dir, env) {
  const productRoot = join(dir, '.pi-air');
  const app = join(productRoot, 'app');
  mkdirSync(join(productRoot, 'bin'), { recursive: true, mode: 0o700 });
  renameSync(join(dir, 'app'), app);
  chmodSync(app, 0o700);
  writeFileSync(join(productRoot, 'bin/pi-air'), cliScript(productRoot), { mode: 0o700 });
  // Rosetta 在 app 移动到新路径后可能需要重新翻译 Node。
  const options = { cwd: dir, env: { ...env, PATH: `${dir}/.local/bin:${env.PATH}` }, encoding: 'utf8', timeout: 60_000 };
  // 用解压出的安装器和自带 Node，确认实际 shell 能经快捷入口调用 CLI。
  execFileSync(join(app, NODE), ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import {lstatSync, readFileSync, mkdtempSync, rmSync} from 'node:fs';
    import {basename, join} from 'node:path';
    import {ensureLocalCommand, unlinkLocalCommand} from './lib/channel-mac-target.mjs';
    import {prepareSearch, placeSearch} from './lib/channel-mac-search.mjs';
    const home = process.env.HOME;
    const productRoot = home + '/.pi-air';
    const ctx = {home, productRoot, agent: productRoot + '/agent', command: productRoot + '/bin/pi-air',
      uid:process.getuid(), dev:lstatSync(home).dev, runtime:{env:process.env}};
    const archives = process.env.AIR_TEST_SEARCH;
    globalThis.fetch = async url => {
      if (!archives) throw Error('offline');
      return new Response(readFileSync(join(archives, basename(new URL(url).pathname))));
    };
    const scratch = mkdtempSync(join(home, 'tools-'));
    const search = await prepareSearch(ctx, scratch, {kind:'new'});
    assert.equal(placeSearch(ctx, scratch, {search}).length, archives ? 0 : 2);
    rmSync(scratch, {recursive:true});
    assert.ok(ensureLocalCommand(ctx));
    assert.ok(unlinkLocalCommand(ctx));
    assert.equal(lstatSync(home + '/.local/bin/pi-air', {throwIfNoEntry:false}), undefined);
    assert.ok(ensureLocalCommand(ctx));`], options);
  for (const [shell, flags] of [['/bin/zsh', ['-f']], ['/bin/bash', ['--noprofile', '--norc']]]) {
    const output = execFileSync(shell, [...flags, '-c', 'command -v pi-air && pi-air --help'], options);
    assert.ok(output.startsWith(`${dir}/.local/bin/pi-air\npi-air `));
    assert.match(output, /uninstall 停止并注销常驻服务，保留程序、命令入口和数据/u);
  }
  return app;
}

test('离线 ZIP → 独立 Node → 隔离 LaunchAgent → 同源目录 → 真实 Relay 与 SDK Worker', { timeout: 300_000 }, async t => {
  assert.equal(process.platform, 'darwin');
  const source = resolve(process.env.AIR_TEST_ZIP);
  assert.equal(fileSummary(source).sha256, process.env.AIR_TEST_SHA256);
  const dir = mkdtempSync(join(realpathSync('/tmp'), 'air mac-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { HOME: dir, TMPDIR: dir, PATH: '/usr/bin:/bin:/usr/sbin:/sbin' };
  execFileSync('/usr/bin/ditto', ['-x', '-k', '--qtn', source, dir], { env, timeout: 60_000 });
  const result = execFileSync(join(dir, 'app', NODE), ['--input-type=module', '-e', `
    import {verifyApp} from './lib/channel-mac-format.mjs';
    const record = verifyApp(process.cwd()+'/app',undefined,true);
    console.log(JSON.stringify(record));`], { cwd: dir, env, timeout: 45_000 });
  const manifest = JSON.parse(result);
  const archives = process.env.AIR_TEST_SEARCH;
  const sourceApp = checkShellCommand(dir, { ...env, ...(archives && { AIR_TEST_SEARCH: archives }) });
  if (archives) checkSearchTools(sourceApp, env);
  else t.diagnostic('离线无搜索工具：仅核对 Host、Worker 与系统 Shell；提供本地归档可增验 SDK 搜索。');
  const files = JSON.parse(readFileSync(join(sourceApp, 'files.json'), 'utf8')).app.map(([name]) => name);
  assert.ok(SEARCH_LICENSES.every(name => files.includes(name)));
  assert.ok(!files.some(name => name.startsWith('runtime/search/')));
  assert.ok(files.some(name => name.endsWith('/@earendil-works/pi-tui/dist/index.js')));
  assert.ok(!files.some(name => name.endsWith('/darwin-platform.node')));
  t.diagnostic(`Host #${manifest.build} ${manifest.channel} ${manifest.arch}, test driver ${process.arch}`);
  const bin = join(dir, '.local/bin/pi-air');
  const f = await fixture(t, {
    bin,
    modelToolCall: (body, count) => {
      if (count === 1 && body.tools?.some(tool => tool.function?.name === 'read')) {
        return { name: 'read', args: { path: 'smoke.txt' } };
      }
      if (count === 2) return { name: 'bash', args: { command: archives ? 'rg air-offline smoke.txt && fd -g smoke.txt' : '/usr/bin/grep air-offline smoke.txt && /usr/bin/find . -name smoke.txt' } };
    },
  });
  writeFileSync(join(f.project, 'smoke.txt'), 'air-offline-tool-result');
  const app = join(f.scratch, 'app');
  renameSync(sourceApp, app);
  if (archives) renameSync(join(dir, '.pi-air/agent/bin'), join(f.agentDir, 'bin'));
  writeFileSync(join(dir, '.pi-air/bin/pi-air'), cliScript(f.scratch));
  // 单独跑生产预检，覆盖程序换路径后的首次启动（Rosetta 会重新翻译）。
  await probeMac(app, manifest.arch, dir);
  f.world.PATH = env.PATH;
  writeFileSync(join(f.root, '.zshrc'), 'export PATH=/usr/bin:/bin:/usr/sbin:/sbin PI_OFFLINE=1\necho init >> "$HOME/samples"\n');
  // 只改隔离副本的站点，禁止真实外连。测试标签和显式路径成对使用。
  const path = join(app, 'manifest.json');
  writeFileSync(path, JSON.stringify({ ...manifest, site: await siteFor(t, f.server.port, manifest) }));
  chmodSync(path, 0o600);
  const label = `com.pi-air.host.test-${randomUUID()}`;
  const service = (action, ...args) => f.cli('service', action, '--label', label, '--data-dir', f.root, '--agent-dir', f.agentDir, ...args);
  assert.deepEqual(await service('status'), { installed: false, loaded: false });
  try {
    await service('install', '--managed-manifest', path);
    await service('start');
    await eventually(() => existsSync(join(f.root, 'air.sock')), 20_000);
    const status = await eventually(async () => {
      const status = await f.cli('status');
      return status.relay_online ? status : null;
    }, 20_000);
    assert.equal(status.host_build, manifest.build);
    assert.equal(status.relay_supported, true);
    assert.equal((await f.cli('doctor')).sdk_ok, true);
    try {
      const { slot } = await pairAndTalk(f, f.server.port, { expectedRequests: 3, beforeStart: () => t.diagnostic('pairing & discovery OK') });
      const { worker } = await f.cli('env', '--slot', slot.slot_id, 'node');
      assert.deepEqual(worker.extension_path, []);
      assert.deepEqual(worker.bash_path, []);
      // 测试 LaunchAgent 的 HOME 与产品根分离；默认布局的 product 标记由登录环境测试核对。
      for (const name of ['rg', 'fd']) {
        const { worker: search } = await f.cli('env', '--slot', slot.slot_id, name);
        assert.deepEqual(search.extension_path, []);
        assert.equal(search.bash_path.length, archives ? 1 : 0);
        if (archives) {
          assert.ok(search.bash_path[0].executable && search.bash_path[0].source.endsWith(`/${name}`));
          assert.equal(search.bash_path[0].product, false);
        }
      }
      assert.equal(readFileSync(join(f.root, 'samples'), 'utf8'), 'init\n');
      assert.ok(!existsSync(join(f.root, 'worker-env.json')));
      assert.match(f.inputs[1].text, /air-offline-tool-result/u);
      assert.match(f.inputs[2].text, /air-offline-tool-result.*smoke[.]txt/u);
    } catch (error) {
      t.diagnostic(`model requests: ${f.inputs.length}; slot states: ${f.state().slots.map(slot => slot.state).join(',')}`);
      throw error;
    }
    await service('stop');
    assert.equal((await f.cli('status')).unknown_slots, 0);
    assert.equal(JSON.parse(readFileSync(join(f.root, 'relay-route.json'))).channel, manifest.channel);
  } finally {
    await service('uninstall');
    assert.deepEqual(await service('status'), { installed: false, loaded: false });
  }
});
