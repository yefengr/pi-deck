import assert from 'node:assert/strict';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { EXECUTABLE } from '../lib/channel-mac-launcher.mjs';
import { CLI, NODE, INSTALL_FILES, cliScript, fileSummary } from '../lib/channel-mac-format.mjs';

export const LABEL = 'com.pi-air.host';
export const PATH = '/usr/bin:/bin:/usr/sbin:/sbin';
export const RELAY = 'wss://air-relay.yefengr.cn/';
export const ENTRY = 'dist/packed/cli/main.js';
export const WORKER = 'dist/packed/worker/main.js';
export const PACKAGE = '@yefengr/pi-air';
export const LIVE_PID = 321;
export const LSOF = '/usr/sbin/lsof';

function openFileSnapshot(pid, files) {
  const byPid = new Map([[pid, [{ mode: 'u', type: 'CHR', path: '/dev/ttys001' }]]]);
  for (const file of files) {
    if (!byPid.has(file.pid)) byPid.set(file.pid, []);
    byPid.get(file.pid).push(file);
  }
  const record = (...fields) => `${fields.join('\0')}\0\n`;
  return [...byPid].map(([owner, entries]) => record(`p${owner}`) + entries.map(({ mode, type, path }, fd) =>
    record(`f${fd}`, ...(mode === undefined ? [] : [`a${mode}`]), `t${type}`, `n${path}`)).join('')).join('');
}

export async function put(file, value, mode = 0o600) {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  await writeFile(file, typeof value === 'string' ? value : JSON.stringify(value), { mode });
}

function xml(value) {
  return value.replace(/[&<>"']/gu, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[char]);
}

export function plistText(ctx, args) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.pi-air.host</string>
  <key>ProgramArguments</key>
  <array>
${args.map(arg => `    <string>${xml(arg)}</string>`).join('\n')}
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>ExitTimeOut</key>
  <integer>70</integer>
  <key>Umask</key>
  <integer>63</integer>
  <key>StandardOutPath</key>
  <string>${xml(join(ctx.root, 'logs/host.out.log'))}</string>
  <key>StandardErrorPath</key>
  <string>${xml(join(ctx.root, 'logs/host.err.log'))}</string>
</dict>
</plist>
`;
}

export async function managedIndex(app, build, data, channel, extra = []) {
  const core = { schema: 1, site: 'https://air.yefengr.cn', build, data, arch: process.arch };
  await put(join(app, 'host/package.json'), { name: PACKAGE, piAirBuild: build, ...(data === 2 ? { piAirDataFormat: 2 } : {}) });
  const rows = [NODE, CLI, `host/${WORKER}`, 'host/package.json'].map(key => [key, key === NODE, fileSummary(join(app, key)).sha256]);
  const index = join(app, 'files.json');
  const installer = INSTALL_FILES.filter(name => !name.endsWith('-launcher.mjs') && (data === 2 || !/mac-(search|fetch)/u.test(name)))
    .map(name => [name, '1'.repeat(64)]);
  await put(index, { core, app: [...rows, ...extra], installer });
  const manifest = { ...core, channel, files: fileSummary(index).sha256 };
  await put(join(app, 'manifest.json'), manifest);
  return manifest;
}

export async function fixture(t, kind = 'new', data = kind === 'new' ? 2 : 1) {
  const home = await mkdtemp(join(await realpath(tmpdir()), "air channel & 'target'-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const productRoot = join(home, '.pi-air');
  const app = join(productRoot, 'app');
  const agents = join(home, 'Library/LaunchAgents');
  const command = join(productRoot, 'bin/pi-air');
  const ctx = {
    uid: process.getuid(), home, dev: (await lstat(home)).dev, productRoot,
    root: join(productRoot, 'host'), agent: join(productRoot, 'agent'), agents, command,
    plist: join(agents, `${LABEL}.plist`), serviceLock: join(agents, `.${LABEL}.lock`),
    runtime: { platform: 'darwin', pid: 42, node: join(home, 'bundle/pi-air 2/app/runtime/bin/node'), env: { HOME: home, PATH } },
  };
  const f = {
    ctx, app, calls: [], extra: [], openFiles: [], running: false, launchExit: 113, domain: true,
    state: { format: data, deviceId: 'fixture', aclRevision: 3, owners: [], projects: [], operations: [], slots: [{ state: 'stopped' }] },
  };
  f.statePath = join(ctx.root, 'state.json');
  f.lockPath = join(ctx.root, 'lock.db');
  f.saveState = () => put(f.statePath, f.state);
  if (kind === 'rc2') {
    const prefix = join(home, '.nvm/versions/node/v24.20.0');
    f.pkg = join(prefix, 'lib/node_modules', PACKAGE);
    f.node = join(prefix, 'bin/node');
    f.command = join(prefix, 'bin/pi-air');
    f.entry = join(f.pkg, ENTRY);
    await put(f.node, 'fixture Node', 0o755);
    await put(f.entry, 'fixture CLI', 0o755);
    await put(join(f.pkg, WORKER), 'fixture Worker');
    await put(join(f.pkg, 'package.json'), { name: PACKAGE, version: '1.0.0-rc.2', bin: { 'pi-air': `./${ENTRY}` } });
    await symlink(relative(dirname(f.command), f.entry), f.command);
    ctx.runtime.env.PATH = `${dirname(f.node)}:${PATH}`;
  } else if (kind === 'managed') {
    f.node = join(app, 'runtime/bin/node');
    f.entry = join(app, 'host', ENTRY);
    f.command = command;
    await put(f.node, 'fixture Node', 0o755);
    await put(f.entry, 'fixture CLI');
    await put(join(app, 'host', WORKER), 'fixture Worker');
    f.manifest = await managedIndex(app, 38, data, 'stable');
    await put(command, cliScript(productRoot), 0o700);
    ctx.runtime.env.PATH = `${dirname(command)}:${PATH}`;
  }
  if (kind !== 'new') {
    f.args = ['/usr/bin/env', '-i', `HOME=${home}`, `PATH=${PATH}`, f.node, '--no-warnings', f.entry, 'run', '--data-dir', ctx.root,
      '--agent-dir', ctx.agent, ...(kind === 'rc2' ? ['--relay', RELAY] : ['--managed-manifest', join(app, 'manifest.json')])];
    f.writePlist = (value = plistText(ctx, f.args)) => put(ctx.plist, value);
    await f.writePlist();
    await put(join(ctx.root, 'identity.json'), { privateKey: 'fixture secret' });
    await put(f.lockPath, '');
    await f.saveState();
  }
  ctx.run = async (file, args) => {
    f.calls.push([file, ...args]);
    if (file === '/bin/launchctl') {
      assert.equal(args[0], 'print');
      if (args[1] === `gui/${ctx.uid}` && f.domain) return 'fixture domain';
      if (args[1] === `gui/${ctx.uid}/${LABEL}` && f.running) {
        const program = f.program ?? join(app, EXECUTABLE);
        return `${args[1]} = {\r\n\tpath = ${f.jobPath ?? ctx.plist}\r\n\tstate = running\r\n` +
          `\tprogram = ${program}\n\targuments = {\n\t\t${program}\n\t}\n${f.noPid ? '' : `\tpid = ${LIVE_PID}\r\n`}}`;
      }
      throw Object.assign(new Error(`${home} secret process error`), { code: f.launchExit });
    }
    if (file === '/bin/ps') {
      assert.deepEqual(args, ['-axww', '-o', 'pid=,ppid=,pgid=,command=']);
      return f.processOutput ?? [
        ` 42 ${f.parent ?? 41} 41 ${ctx.runtime.node} ${home}/bundle/pi-air 2/channel-install.mjs`, ` 41 1 41 ${f.shellCommand ?? '-zsh'}`,
        ...(f.running && !f.noPid ? [`${LIVE_PID} 1 ${LIVE_PID} ${f.hostCommand ?? f.args.slice(4).join(' ')}`] : []), ...f.extra,
      ].join('\n') + '\n';
    }
    if (file === LSOF) {
      assert.deepEqual(args, ['-nP', '-a', '-u', String(ctx.uid), '-d', '^txt,^cwd,^rtd', '-F0patn']);
      if (f.lsofError) throw f.lsofError;
      return f.lsofOutput ?? openFileSnapshot(ctx.runtime.pid, f.openFiles);
    }
    const managed = file === join(app, NODE);
    assert.equal(file, managed ? join(app, NODE) : f.node);
    assert.deepEqual(args, ['--no-warnings', managed ? join(app, CLI) : f.entry, 'status', '--data-dir', ctx.root, '--agent-dir', ctx.agent]);
    const format = managed ? JSON.parse(await readFile(join(app, 'manifest.json'), 'utf8')).data : 1;
    if (f.onStatus) await f.onStatus();
    if (f.statusError) throw new Error(`${home} secret CLI path`);
    return JSON.stringify({ host_running: false, relay_online: false, acl_revision: f.state.aclRevision, active_workers: 0,
      unknown_slots: 0, registered_slots: f.state.slots.length, ...(format === 2 ? { state_format: f.state.format } : {}), ...f.status });
  };
  return f;
}
