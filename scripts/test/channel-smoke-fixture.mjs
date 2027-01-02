import assert from 'node:assert/strict';
import childProcess, { execFileSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { beforeEach } from 'node:test';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { SYSTEM_PATH } from '../lib/air-mac.mjs';
import { CLI, fileSummary, HOST_PACKAGE, INSTALL_FILES, NODE, SEARCH_LICENSES, SEARCH_TOOLS, SITE, WORKER } from '../lib/channel-mac-format.mjs';
import { APP_MEMBERS, BUNDLE, EXECUTABLE, ICON, INFO, LAUNCHER } from '../lib/channel-mac-launcher.mjs';
import { sha256 } from '../lib/channel-transaction-files.mjs';

const host = 37;
const digest = 'a'.repeat(64);
const version = '1.2.0';
const sha = 'b'.repeat(40);
export const alternate = process.arch === 'arm64' ? 'x64' : 'arm64';
// Ubuntu 仍完整跑构建、还原、晋升和失败事务。只替换系统签名工具，Mac 使用真实工具。
if (process.platform !== 'darwin') beforeEach(t => {
  const original = childProcess.spawnSync;
  const mock = t.mock.method(childProcess, 'spawnSync', (file, args, options) => {
    if (file === '/usr/bin/plutil') return { status: 0, stdout: readFileSync(args.at(-1), 'utf8') };
    if (file !== '/usr/bin/codesign') return original(file, args, options);
    const app = join(args.at(-1), '../..');
    const arch = readFileSync(join(app, EXECUTABLE)).readUInt32LE(4) === 0x0100000c ? 'arm64' : 'x86_64';
    return { status: 0, stdout: '', stderr: `Identifier=com.pi-air.host\nSignature=adhoc\nCDHash=${sha}\n` +
      `Format=app bundle with Mach-O thin (${arch})\nCodeDirectory v=20500 flags=0x10002(adhoc,runtime) hashes=1+7\n` };
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
});
export function put(file, data, mode = 0o600) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, data, { mode });
}

export function fixture(t) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'smoke-fixture-'));
  const accountHome = join(dir, 'account');
  mkdirSync(accountHome, { mode: 0o700 });
  const proofDir = join(dir, 'proof');
  const marker = join(proofDir, 'smoke.json');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, accountHome, proofDir, marker };
}

// 只提供可辨识架构的二进制头，测试绝不会执行包内脚本或实际 launchctl。
function binary(arch) {
  const data = Buffer.alloc(8);
  data.writeUInt32LE(0xfeedfacf, 0);
  data.writeUInt32LE(arch === 'arm64' ? 0x0100000c : 0x01000007, 4);
  return data;
}

const toolEnv = cwd => ({ HOME: cwd, TMPDIR: cwd, PATH: SYSTEM_PATH, LC_ALL: 'C', TZ: 'UTC' });
const signed = new Map();

function signedApp(cwd, arch) {
  if (process.platform !== 'darwin') {
    signed.set(arch, new Map([[INFO, JSON.stringify({ CFBundleIdentifier: 'com.pi-air.host', CFBundleExecutable: 'PiAirHost',
      CFBundlePackageType: 'APPL', CFBundleName: 'Pi Air Host', CFBundleDisplayName: 'Pi Air Host', LSBackgroundOnly: true,
      CFBundleIconFile: 'PiAirHost.icns', LSMinimumSystemVersion: '13.5', PiAirNativeInput: digest })],
    [EXECUTABLE, binary(arch)], [ICON, Buffer.from('69636e7300000008', 'hex')], [`${BUNDLE}/Contents/_CodeSignature/CodeResources`, 'test']]));
  }
  if (!signed.has(arch)) {
    const app = join(cwd, 'app');
    put(join(cwd, 'fixture.c'), 'int main(void) { return 0; }\n');
    const meta = readFileSync(new URL('../../host/macos/Info.plist', import.meta.url), 'utf8').replace('</dict>',
      `<key>PiAirNativeInput</key><string>${digest}</string>\n</dict>`);
    put(join(app, INFO), meta);
    put(join(app, ICON), Buffer.from([0x69, 0x63, 0x6e, 0x73, 0, 0, 0, 8]));
    mkdirSync(dirname(join(app, EXECUTABLE)), { recursive: true, mode: 0o700 });
    const opts = { cwd, env: toolEnv(cwd), stdio: 'pipe', timeout: 30_000 };
    const target = `${arch === 'arm64' ? 'arm64' : 'x86_64'}-apple-macosx13.5`;
    execFileSync('/usr/bin/clang', ['-target', target, 'fixture.c', '-o', join(app, EXECUTABLE)], opts);
    execFileSync('/usr/bin/codesign', ['--sign', '-', '--options', 'runtime', '--timestamp=none', join(app, BUNDLE)], opts);
    signed.set(arch, new Map([...APP_MEMBERS].map(([name]) => [name, readFileSync(join(app, name))])));
  }
  for (const [name, executable] of APP_MEMBERS) {
    const file = join(cwd, 'app', name);
    put(file, signed.get(arch).get(name), executable ? 0o700 : 0o600);
    chmodSync(file, executable ? 0o700 : 0o600);
  }
}

export function archiveFixture(cwd, output, members, level = '-6') {
  execFileSync('/usr/bin/zip', ['-q', '-X', '-y', '-MM', level, output, '-@'],
    { cwd, env: toolEnv(cwd), input: `${members.join('\n')}\n` });
  chmodSync(output, 0o600);
}

export function writeCoreFixture(output, arch, options = {}) {
  const cwd = mkdtempSync(join(dirname(output), 'sample-'));
  try { return stageCoreFixture(cwd, output, arch, options); }
  finally { rmSync(cwd, { recursive: true, force: true }); }
}

function stageCoreFixture(cwd, output, arch, options) {
  const { format = 'current', build = host, coreArch = arch, content = 'host/other file', change } = options;
  const native = format === 'native';
  const data = native || format === 'current' ? 2 : 1;
  const modern = data === 2 || format === 'rc10';
  const names = [NODE, CLI, WORKER, HOST_PACKAGE, 'host/LICENSE', 'host/Pi-LICENSE', 'runtime/LICENSE', 'host/empty',
    'host/other file', 'host/native.node'];
  if (modern) names.push(...SEARCH_LICENSES);
  if (native) {
    signedApp(cwd, arch);
    names.push(...APP_MEMBERS.keys());
  }
  if (format === 'rc9') for (const { name, licenses } of SEARCH_TOOLS) {
    for (const leaf of [name, ...licenses]) names.push(`runtime/search/${name}/${leaf}`);
  }
  const app = names.sort().map(name => {
    const executable = name === NODE || APP_MEMBERS.get(name) === true || /\/search\/(?:rg\/rg|fd\/fd)$/u.test(name);
    const path = join(cwd, 'app', name);
    if (!APP_MEMBERS.has(name)) {
      const piAirDataFormat = Object.hasOwn(options, 'packageData') ? options.packageData : data === 2 ? data : undefined;
      const bytes = name === HOST_PACKAGE ? JSON.stringify({ name: '@yefengr/pi-air', piAirBuild: build, piAirDataFormat }) :
        executable || name.endsWith('.node') ? binary(arch) : name === 'host/empty' ? '' : name === 'host/other file' ? content : name;
      put(path, bytes, executable ? 0o700 : 0o600);
    }
    return [name, executable, fileSummary(path).sha256];
  });
  const installer = INSTALL_FILES.filter(name => (native || !/mac-launcher/u.test(name)) &&
    (modern || !/mac-(search|fetch)/u.test(name))).map(name => {
    const file = join(cwd, name);
    put(file, `not executable: ${name}`, name === 'install.command' ? 0o700 : 0o600);
    return [name, fileSummary(file).sha256];
  });
  const core = { schema: 1, site: SITE, build, data, arch: coreArch, ...(native && { launcher: LAUNCHER }) };
  const members = ['app/files.json', ...names.map(name => `app/${name}`), ...installer.map(([name]) => name)];
  change?.({ core, cwd, members, app, installer, binary });
  const index = { core, app, installer };
  put(join(cwd, 'app/files.json'), JSON.stringify(index));
  archiveFixture(cwd, output, members.sort());
  return { index, data, modern };
}

export function buildFixture({ dir, proofDir }, format = 'current', change) {
  const files = {};
  const payloads = {};
  const download = { host, channel: 'stable', version, sha };
  let data;
  for (const arch of ['arm64', 'x64']) {
    const cwd = mkdtempSync(join(dir, `${arch}-`));
    const { coreZip, output } = { coreZip: join(cwd, 'core.zip'), output: join(cwd, 'stable.zip') };
    const core = writeCoreFixture(coreZip, arch, { format, change: arch === alternate ? change : undefined });
    data = core.data;
    // 手工追加同样的外层，使畸形夹具能独立验证 M8，而不是在 wrapMacCore 提前被拦截。
    const members = ['app/manifest.json'];
    const manifest = { schema: 1, site: SITE, build: host, arch, data, files: sha256(JSON.stringify(core.index)), channel: 'stable' };
    put(join(cwd, members[0]), JSON.stringify(manifest));
    if (core.modern) {
      members.push('host-release.json');
      put(join(cwd, members[1]), JSON.stringify({ version, channel: 'stable', build: host, arch }));
    }
    copyFileSync(coreZip, output);
    archiveFixture(cwd, output, members, '-0');
    payloads[arch] = fileSummary(coreZip);
    download[arch] = fileSummary(output);
    files[arch] = output;
  }
  const pair = { outer: 9, control: 11, session: 13, input: digest };
  const current = { sha, version, host, pwa: 3, relay: 5 };
  const catalog = { schema: 1, generation: 17, channels: { stable: [current], preview: [{ ...current, version: '1.2.0-rc.5' }] },
    builds: { pwa: [{ ...pair, id: 3, cache: 1, indexSha256: digest }],
      host: [{ ...pair, id: host, data, payloads }], relay: [{ id: 5, input: digest, outer: 9, imageSha256: digest }] },
    downloads: [download, { ...download, channel: 'preview', version: '1.2.0-rc.5' }] };
  return { proofDir, catalog, files, download, payloads };
}

function value(args, name) {
  const i = args.indexOf(name);
  assert.ok(i !== -1 && args[i + 1]);
  return args[i + 1];
}

export function fakeMac({ accountHome, marker }, hooks = {}) {
  const calls = [];
  return {
    calls, accountHome,
    print(target) {
      const domain = `gui/${process.getuid()}`;
      if (target === domain) return hooks.domain ?? 0;
      assert.match(target.slice(domain.length), /^\/com\.pi-air\.host\.test-[a-f\d-]{36}$/u);
      return hooks.print ?? 113;
    },
    run(node, args, options) {
      const [flags, cli, verb, sub] = args;
      const store = value(args, '--data-dir');
      const product = dirname(store);
      const root = dirname(product);
      const app = join(product, 'app');
      const home = join(root, 'home');
      assert.equal(options.cwd, home);
      assert.deepEqual(options.env, { HOME: home, TMPDIR: home, PATH: SYSTEM_PATH, LC_ALL: 'C' });
      assert.equal(value(args, '--agent-dir'), join(product, 'agent'));
      assert.equal(node, join(app, NODE));
      assert.equal(cli, join(app, CLI));
      assert.equal(flags, '--no-warnings');
      const action = verb === 'service' ? `service ${sub}` : verb;
      calls.push(action);
      if (verb !== 'init') {
        const { scope, inFlight } = JSON.parse(readFileSync(marker));
        assert.equal(root, scope.root);
        assert.equal(inFlight, verb === 'service' && sub !== 'status' ? sub : undefined);
        if (verb === 'service') assert.equal(value(args, '--label'), scope.label);
      }
      if (action === 'service install') assert.equal(value(args, '--managed-manifest'), join(app, 'manifest.json'));
      const label = `com.pi-air.host.test-${root.slice(root.lastIndexOf('air-smoke-') + 'air-smoke-'.length)}`;
      const plist = join(accountHome, 'Library/LaunchAgents', `${label}.plist`);
      const loaded = join(store, 'loaded');
      const reply = state => ({ status: 0, stdout: JSON.stringify(state) });
      const override = hooks.before?.({ action, store, plist, app, reply });
      if (override) return override;
      if (action === 'init') return reply({ initialized: true });
      if (action === 'service install') {
        put(plist, '<string>--managed-manifest</string>');
        return reply({ installed: true });
      }
      if (action === 'service start') {
        put(loaded, 'running');
        hooks.start?.({ app, store });
        return reply({ loaded: true });
      }
      if (action === 'service stop') {
        rmSync(loaded, { force: true });
        return reply({ loaded: false });
      }
      if (action === 'service uninstall') {
        unlinkSync(plist);
        return reply({ installed: false });
      }
      if (action === 'service status') return reply({ installed: existsSync(plist), loaded: existsSync(loaded) });
      assert.equal(action, 'status');
      return reply({ host_running: true, host_build: host, relay_supported: true, relay_online: false });
    },
  };
}

export function routeHooks(expected, patch = {}) {
  let requests;
  return {
    done: () => requests,
    start({ app, store }) {
      const { site, channel, build } = JSON.parse(readFileSync(join(app, 'manifest.json')));
      assert.match(site, /^http:\/\/127\.0\.0\.1:\d+$/u);
      assert.equal(channel, 'stable');
      assert.equal(build, host);
      requests = (async () => {
        const catalog = await (await fetch(`${site}/releases/catalog.json`)).json();
        assert.deepEqual(catalog, expected);
        const route = `/relay/${catalog.channels.stable[0].relay}/`;
        assert.equal(await (await fetch(`${site}${route}health`)).text(), 'OK');
        put(join(store, 'relay-route.json'), JSON.stringify({ site, channel, outer: catalog.builds.host[0].outer,
          generation: catalog.generation, url: site.replace('http:', 'ws:') + route, ...patch }));
        put(join(store, 'logs/host.err.log'), '{"event":"host_listening"}\n');
      })();
    },
  };
}
