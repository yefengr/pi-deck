import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { SYSTEM_PATH } from '../lib/air-mac.mjs';
import { wrapMacCore } from '../lib/channel-mac-bundle.mjs';
import { CLI, fileSummary, INSTALL_FILES, NODE, SEARCH_LICENSES, SEARCH_TOOLS, SITE, WORKER } from '../lib/channel-mac-format.mjs';

const host = 37;
const digest = 'a'.repeat(64);
const version = '1.2.0';
const sha = 'b'.repeat(40);
export const alternate = process.arch === 'arm64' ? 'x64' : 'arm64';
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

export function buildFixture({ dir, proofDir }, format = 'current', change) {
  const data = format === 'current' ? 2 : 1;
  const files = {};
  const payloads = {};
  const download = { host, channel: 'stable', version, sha };
  for (const arch of ['arm64', 'x64']) {
    const cwd = mkdtempSync(join(dir, `${arch}-`));
    const { coreZip, output } = { coreZip: join(cwd, 'core.zip'), output: join(cwd, 'stable.zip') };
    const names = [NODE, CLI, WORKER, 'host/package.json', 'host/LICENSE', 'host/Pi-LICENSE', 'runtime/LICENSE', 'host/empty',
      'host/other file', 'host/native.node'];
    if (format === 'current') names.push(...SEARCH_LICENSES);
    if (format === 'rc9') for (const { name, licenses } of SEARCH_TOOLS) {
      for (const leaf of [name, ...licenses]) names.push(`runtime/search/${name}/${leaf}`);
    }
    const app = names.sort().map(name => {
      const executable = name === NODE || /\/search\/(?:rg\/rg|fd\/fd)$/u.test(name);
      const path = join(cwd, 'app', name);
      const bytes = name === 'host/package.json' ? JSON.stringify({ name: '@yefengr/pi-air', piAirBuild: host,
        piAirDataFormat: format === 'current' ? data : undefined }) :
        executable || name.endsWith('.node') ? binary(arch) : name === 'host/empty' ? '' : name;
      put(path, bytes, executable ? 0o700 : 0o600);
      return [name, executable, fileSummary(path).sha256];
    });
    const installer = INSTALL_FILES.filter(name => format === 'current' || !/mac-(search|fetch)/u.test(name)).map(name => {
      const file = join(cwd, name);
      put(file, `not executable: ${name}`, name === 'install.command' ? 0o700 : 0o600);
      return [name, fileSummary(file).sha256];
    });
    const core = { schema: 1, site: SITE, build: host, data, arch };
    const members = ['app/files.json', ...names.map(name => `app/${name}`), ...installer.map(([name]) => name)];
    if (arch === alternate) change?.({ core, cwd, members, app, installer, binary });
    put(join(cwd, 'app/files.json'), JSON.stringify({ core, app, installer }));
    execFileSync('/usr/bin/zip', ['-q', '-X', '-y', '-MM', '-6', coreZip, '-@'], { cwd, env: { PATH: SYSTEM_PATH, LC_ALL: 'C' },
      input: `${members.sort().join('\n')}\n` });
    payloads[arch] = fileSummary(coreZip);
    download[arch] = wrapMacCore({ source: coreZip, expected: payloads[arch], build: host, data, arch, channel: 'stable', version, output });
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
