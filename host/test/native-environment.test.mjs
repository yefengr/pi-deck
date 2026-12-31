import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { basename, delimiter, dirname, join, resolve, sep } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { decodeServerFrameV2 } from '@pi-air/protocol/session';
import { Client, control, eventually, fixture, pair, session, sessionFrame, subscribe } from './fixture.mjs';

const exec = promisify(execFile);
const SYSTEM_PATH = '/usr/bin:/bin:/usr/sbin:/sbin';
const PROBE_MESSAGE = 'w52 run local environment probe';
const TOKEN = 'w52-synthetic-tool-key';
const PROXY = 'http://127.0.0.1:1';
const BYPASS_PROXY = '127.0.0.1,localhost';
const quote = (value) => "'" + value.replaceAll("'", "'\"'\"'") + "'";
const readText = (file) => readFileSync(file, 'utf8');
const writeExecutable = (file, contents) => writeFileSync(file, contents, { mode: 0o700 });

function appendLogin(f, contents) {
  for (const entry of ['.zshrc', '.bash_profile']) appendFileSync(join(f.world.HOME, entry), `\n${contents}\n`);
}

function bashProbe(t, command, options = {}) {
  return fixture(t, { ...options, modelToolCall: (body) => {
    const message = body.messages.at(-1);
    if (message.role === 'user' && JSON.stringify(message.content).includes(PROBE_MESSAGE)) {
      return { name: 'bash', args: { command, timeout: 15 } };
    }
  } });
}

async function connectAir(t, f) {
  const project = await f.cli('project', 'add', f.project);
  await f.host();
  await eventually(async () => (await f.cli('status')).relay_online);
  const owner = await Client.connect(f.server.port, 'owner');
  t.after(() => owner.close());
  const { generation } = await pair(f, owner);
  await subscribe(owner, f.device);
  const call = (type, fields) => control(owner, f, generation, type, fields);
  const projectCall = (type, fields) => call(type, { project_id: project.project_id, ...fields });
  const start = async () => {
    const { slot, error } = await projectCall('start_slot');
    assert.ok(slot, error);
    return slot;
  };
  const runProbe = async (slot) => {
    const send = (type, fields) => session(owner, f, slot, sessionFrame(slot, type, fields));
    const ready = await send('session_hello', { tool_details: 1 });
    assert.equal(ready.type, 'session_ready');
    const received = await send('user_message', { leaf_id: ready.leaf_id, client_request_id: randomUUID(), text: PROBE_MESSAGE });
    assert.equal(received.status, 'received');
    await owner.next((packet) => {
      if (packet.type !== 'route' || packet.purpose !== 'session' || packet.target.endpoint_id !== slot.slot_id) return false;
      const frame = decodeServerFrameV2(Buffer.from(packet.ct, 'base64'));
      return frame.type === 'timeline_event' && frame.event.kind === 'run_end' && frame.session_id === slot.session_id;
    }, 20_000);
  };
  return { call, projectCall, start, runProbe };
}

async function nativePi(f) {
  const sdk = dirname(dirname(fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent'))));
  const manifest = JSON.parse(readText(join(sdk, 'package.json')));
  assert.equal(manifest.version, '1.10.0');
  const shell = f.world.SHELL ?? (existsSync('/bin/zsh') ? '/bin/zsh' : '/bin/bash');
  assert.ok(['/bin/zsh', '/bin/bash'].includes(shell));
  const args = shell === '/bin/zsh' ? ['-d', '-ilc'] : ['--noprofile', '-ilc'];
  // Bash 的系统 profile 可以重写 HOME；基准只加载临时用户 profile。
  const profile = shell === '/bin/bash' ? '. "$HOME/.bash_profile"; ' : '';
  const run = exec(shell, [...args, profile + 'cd -- "$1" && shift && exec "$@"', 'w52-native', f.project,
    process.execPath, join(sdk, manifest.bin.pi), '--print', '--no-session', '--provider', 'fixture', '--model', 'synthetic-1', PROBE_MESSAGE], {
    cwd: f.world.HOME, env: { ...f.world, SHELL: shell, ZDOTDIR: f.world.HOME }, timeout: 25_000,
  });
  run.child.stdin.end();
  await run;
}

const extension = `import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
const atLoad = process.env.W52_TOOL_TOKEN;
export default (pi) => {
  if (atLoad) pi.registerCommand('w52-sampled-command', { handler: async () => {} });
  pi.on('session_start', async (_, ctx) => {
    const direct = spawnSync('w52-order', [], { cwd: ctx.cwd, encoding: 'utf8', timeout: 2000 });
    if (direct.status !== 0) throw new Error('direct spawn failed');
    const viaPi = await pi.exec('w52-agy', [], { timeout: 2000 });
    if (viaPi.code !== 0) throw new Error('pi.exec failed');
    const { PATH, W52_CUSTOM, HTTP_PROXY, HTTPS_PROXY, NO_PROXY } = process.env;
    writeFileSync(join(ctx.cwd, 'w52-extension.json'), JSON.stringify({ cwd: ctx.cwd, atLoad, PATH,
      W52_CUSTOM, HTTP_PROXY, HTTPS_PROXY, NO_PROXY, direct: direct.stdout.trim(), viaPi: viaPi.stdout.trim(), node: process.execPath }));
  });
};`;

test('同目录原生 Pi 与 Air：登录导出、原生 Bash、agent/bin 与扩展直调一致；冷预览不采集', { timeout: 60_000 }, async (t) => {
  const bashResult = 'w52-bash.txt';
  const command = [
    `printf '%s\\n' "$PWD" "$PATH" "$W52_TOOL_TOKEN" "$W52_CUSTOM" "$HTTP_PROXY" "$HTTPS_PROXY" "$NO_PROXY"`,
    `"$W52_SHELL_PATH" "$W52_PREFIX" "$(command -v w52-order)" "$(w52-order)" "$(command -v w52-agy)" "$(w52-agy)" > ${bashResult}`,
  ].join(' ');
  const f = await bashProbe(t, command, { extension });
  const userBin = join(f.world.HOME, 'bin');
  const agentBin = join(f.agentDir, 'bin');
  for (const bin of [userBin, agentBin]) mkdirSync(bin);
  const path = [userBin, SYSTEM_PATH].join(delimiter);
  const resultFiles = [bashResult, 'w52-extension.json'].map((name) => join(f.project, name));
  const sampled = join(f.world.HOME, 'w52-login-samples');
  const authFile = join(f.agentDir, 'auth.json');
  const originalAuth = readText(authFile);
  writeExecutable(join(userBin, 'w52-agy'), '#!/bin/sh\nprintf user-executable');
  writeExecutable(join(userBin, 'w52-order'), '#!/bin/sh\nprintf user-bin');
  writeExecutable(join(agentBin, 'w52-order'), '#!/bin/sh\nprintf agent-bin');
  const shellPath = join(userBin, 'w52-shell');
  writeExecutable(shellPath, '#!/bin/sh\nexport W52_SHELL_PATH=custom-shell\nexec /bin/bash "$@"\n');
  const settings = join(f.agentDir, 'settings.json');
  writeFileSync(settings, JSON.stringify({ ...JSON.parse(readText(settings)), shellPath, shellCommandPrefix: 'export W52_PREFIX=pi-prefix' }));
  appendLogin(f, `export PATH=${quote(path)} W52_TOOL_TOKEN=${quote(TOKEN)} W52_CUSTOM='login value'
export HTTP_PROXY=${quote(PROXY)} HTTPS_PROXY=${quote(PROXY)} NO_PROXY=${quote(BYPASS_PROXY)}
w52-agy() { printf '%s' login-function; }
w52-agy >> "$HOME/w52-login-samples"
printf '\\n' >> "$HOME/w52-login-samples"`);

  await nativePi(f);
  const [nativeBash, nativeExtension] = resultFiles.map(readText);
  assert.equal(readText(sampled), 'login-function\n');
  assert.deepEqual(nativeBash.trimEnd().split('\n'), [f.project, [agentBin, path].join(delimiter), TOKEN, 'login value',
    PROXY, PROXY, BYPASS_PROXY, 'custom-shell', 'pi-prefix', join(agentBin, 'w52-order'), 'agent-bin', join(userBin, 'w52-agy'), 'user-executable']);
  assert.deepEqual(JSON.parse(nativeExtension), { cwd: f.project, atLoad: TOKEN, PATH: path, W52_CUSTOM: 'login value',
    HTTP_PROXY: PROXY, HTTPS_PROXY: PROXY, NO_PROXY: BYPASS_PROXY, direct: 'user-bin', viaPi: 'user-executable', node: process.execPath });
  for (const file of [...resultFiles, sampled]) rmSync(file);

  const air = await connectAir(t, f);
  assert.equal((await air.projectCall('inspect_project_launch')).default_model?.id, 'synthetic-1');
  const commands = await air.projectCall('list_project_commands');
  assert.ok(Array.isArray(commands.commands), JSON.stringify(commands));
  assert.ok(!commands.commands.some(({ name }) => name === 'w52-sampled-command'));
  assert.equal(existsSync(sampled), false, '冷预览不能触发登录脚本');
  assert.ok(resultFiles.every((file) => !existsSync(file)), '冷预览不能触发会话钩子');

  const slot = await air.start();
  assert.equal(readText(sampled), 'login-function\n');
  await air.runProbe(slot);
  assert.equal(readText(resultFiles[0]), nativeBash);
  assert.deepEqual(JSON.parse(readText(resultFiles[1])), JSON.parse(nativeExtension));
  assert.equal(readText(sampled), 'login-function\n', '普通工具调用不重新采集');
  assert.equal(readText(authFile), originalAuth, '不把 Shell 导出的凭据写进 Air 账号');
});

function copyNpmSandbox(f, source) {
  const root = join(f.world.HOME, 'npm-sandbox');
  const nodeHome = join(root, 'user-node');
  const nodeBin = join(nodeHome, 'bin');
  const npmBin = join(root, 'user-npm', 'bin');
  const packageDir = join(root, 'fixture-package');
  const explicit = join(root, 'explicit');
  for (const dir of [nodeBin, npmBin, packageDir, explicit]) mkdirSync(dir, { recursive: true });
  copyFileSync(process.execPath, join(nodeBin, 'node'));
  const npmCode = join(root, 'npm-code');
  cpSync(source, npmCode, { recursive: true, filter: (file) => {
    // 不读取任何内置/用户 npm 配置，也不复制可指回真实安装的链接。
    return !['.npmrc', 'npmrc', '.bin'].includes(basename(file)) && !lstatSync(file).isSymbolicLink();
  } });
  const npm = join(npmBin, 'npm');
  writeExecutable(npm, `#!/bin/sh\nexec node --permission ${quote(`--allow-fs-read=${root}`)} ${quote(`--allow-fs-write=${root}`)} ${quote(join(npmCode, 'bin/npm-cli.js'))} "$@"\n`);
  const pkg = 'w52-offline-fixture';
  writeFileSync(join(packageDir, 'package.json'), JSON.stringify({ name: pkg, version: '1.0.0', bin: { [pkg]: 'bin.js' } }));
  writeExecutable(join(packageDir, 'bin.js'), '#!/usr/bin/env node\nconsole.log(process.execPath);\n');
  for (const rc of ['empty-user', 'empty-global']) writeFileSync(join(root, rc), '');
  return { root, nodeHome, nodeBin, npmBin, packageDir, explicit, pkg, npm };
}

function npmCommands({ root, nodeHome, nodeBin, npmBin, packageDir, explicit, pkg, npm }) {
  const path = [nodeBin, npmBin].join(delimiter);
  // 固定纯临时配置、源码和解释器，再用 Node 权限拒绝沙盒外的读写。npm 不准联网或运行脚本。
  const clean = `/usr/bin/env -i PATH=${quote(path)} HOME=${quote(root)} TMPDIR=${quote(root)} ` +
    `npm_config_cache=${quote(join(root, 'cache'))} npm_config_userconfig=${quote(join(root, 'empty-user'))} ` +
    `npm_config_globalconfig=${quote(join(root, 'empty-global'))} npm_config_offline=true npm_config_ignore_scripts=true ` +
    // Node 权限模型拒绝 symlink，所以直接执行安装包中的入口验证 Node 来源。
    'npm_config_bin_links=false npm_config_audit=false npm_config_fund=false npm_config_update_notifier=false npm_config_registry=http://127.0.0.1:1';
  const install = (run, prefix) => [
    // 若 npm 的默认规则或本机 Node 布局有变化，先失败，绝不运行全局安装。
    `test "$(${run} prefix --global)" = ${quote(prefix)}`,
    `${run} install --global ${quote(join(root, `${pkg}-1.0.0.tgz`))}`,
    `test -f ${quote(join(prefix, 'lib/node_modules', pkg, 'package.json'))}`,
    `test "$(PATH=${quote(path)} ${quote(join(prefix, 'lib/node_modules', pkg, 'bin.js'))})" = ${quote(join(nodeBin, 'node'))}`,
  ];
  const defaultNpm = `${clean} ${quote(npm)}`;
  const explicitNpm = `${clean} npm_config_prefix="$NPM_CONFIG_PREFIX" ${quote(npm)}`;
  return [
    'set -eu',
    'test -n "$BASH_VERSION"',
    `test "$(command -v npm)" = ${quote(npm)}`,
    `if ! command -v node >/dev/null; then
  if /usr/bin/env -i PATH=${quote(npmBin)} ${quote(npm)} --version; then exit 1; else test "$?" -eq 127; fi
  printf '%s\\n' npm-without-node > w52-npm-result
  exit 0
fi`,
    `test "$(command -v node)" = ${quote(join(nodeBin, 'node'))}`,
    `test "$NPM_CONFIG_PREFIX" = ${quote(explicit)}`,
    // npm 创建归档文件和计算默认前缀时的 cwd 也必须留在权限沙盒内。
    `result="$PWD/w52-npm-result"; cd ${quote(root)}`,
    `${defaultNpm} pack ${quote(packageDir)}`,
    ...install(defaultNpm, nodeHome),
    ...install(explicitNpm, explicit),
    'printf "%s\\n" sandbox-installs-ok > "$result"',
  ].join('\n');
}

test('没有用户 Node 不借用产品 Node；离线 npm 默认和显式前缀均只写临时副本', { timeout: 80_000 }, async (t) => {
  const npmSource = resolve(dirname(process.execPath), '../lib/node_modules/npm');
  const entry = join(npmSource, 'bin/npm-cli.js');
  if (!existsSync(entry) || !realpathSync(entry).startsWith(npmSource + sep)) {
    return t.skip('当前 Node 无同分发包的 npm，无法安全复制测试');
  }
  const f = await bashProbe(t, 'source "$HOME/w52-npm-probe.sh"');
  const sandbox = copyNpmSandbox(f, npmSource);
  writeFileSync(join(f.world.HOME, 'w52-npm-probe.sh'), npmCommands(sandbox));
  const pathFile = join(f.world.HOME, 'w52-login-path');
  appendLogin(f, `PATH=$(/bin/cat "$HOME/w52-login-path")\nexport PATH NPM_CONFIG_PREFIX=${quote(sandbox.explicit)}`);
  const result = join(f.project, 'w52-npm-result');
  writeFileSync(pathFile, sandbox.npmBin);
  const air = await connectAir(t, f);
  const withoutNode = await air.start();
  await air.runProbe(withoutNode);
  assert.equal(readText(result), 'npm-without-node\n');
  const { slot_id, runtime_instance_id } = withoutNode;
  assert.equal((await air.call('stop_slot', { slot_id, runtime_instance_id })).state, 'stopped');
  rmSync(result);
  writeFileSync(pathFile, [sandbox.nodeBin, sandbox.npmBin].join(delimiter));
  await air.runProbe(await air.start());
  assert.equal(readText(result), 'sandbox-installs-ok\n');
  assert.ok(!existsSync(join(dirname(sandbox.npmBin), 'lib', 'node_modules', sandbox.pkg)), 'npm 所在目录不是默认前缀');
});
