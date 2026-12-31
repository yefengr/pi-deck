import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { macRuntime, SYSTEM_PATH } from '../lib/air-mac.mjs';
import { stageMacSearch } from '../lib/channel-mac-bundle.mjs';
import { fileSummary, NODE, SEARCH_TOOLS } from '../lib/channel-mac-format.mjs';
import { probeMac } from '../lib/channel-mac-probe.mjs';

const TOOLS = {
  rg: { stem: 'ripgrep-15.1.0', members: ['rg', 'COPYING', 'LICENSE-MIT', 'UNLICENSE'] },
  fd: { stem: 'fd-v10.3.0', members: ['fd', 'LICENSE-MIT', 'LICENSE-APACHE'] },
};

function thin(arch) {
  const header = Buffer.alloc(32);
  header.writeUInt32LE(0xfeedfacf);
  header.writeUInt32LE(arch === 'arm64' ? 0x0100000c : 0x01000007, 4);
  return header;
}

function fixture(t, arch = 'arm64') {
  const dir = mkdtempSync(join(realpathSync.native(tmpdir()), 'pi-air-mac-search.'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const app = join(dir, 'app');
  const scratch = join(dir, 'staging');
  const input = join(dir, 'inputs');
  const runtime = join(input, 'custom-node-name.tar.xz');
  for (const path of [join(app, 'runtime'), scratch, input]) mkdirSync(path, { recursive: true });
  const prefix = name => `${TOOLS[name].stem}-${arch === 'arm64' ? 'aarch64' : 'x86_64'}-apple-darwin`;
  const archive = name => join(input, `${prefix(name)}.tar.gz`);
  const digests = {};
  function pack(name, change = () => {}) {
    const tree = mkdtempSync(join(dir, 'pack-'));
    const source = join(tree, prefix(name));
    mkdirSync(source);
    for (const member of TOOLS[name].members) writeFileSync(join(source, member), member === name ? thin(arch) : `原始许可 ${member}\n`);
    writeFileSync(join(source, 'README.md'), 'exclude from runtime');
    change(source);
    execFileSync('/usr/bin/tar', ['-czf', archive(name), prefix(name)], { cwd: tree, env: { PATH: SYSTEM_PATH } });
    digests[name] = { [arch]: fileSummary(archive(name)).sha256 };
  }
  const options = { app, arch, runtime, scratch };
  const stage = (overrides = {}) => stageMacSearch({ ...options, ...overrides }, digests);
  return { dir, app, scratch, input, archive, pack, stage, options };
}

for (const arch of ['arm64', 'x64']) {
  test(`darwin-${arch}：按 Node 同目录官方名称取两份归档，只保留程序和许可原文`, async t => {
    const f = fixture(t, arch);
    for (const name of Object.keys(TOOLS)) f.pack(name);
    await f.stage();
    assert.deepEqual(readdirSync(join(f.app, 'runtime')).sort(), ['search']);
    for (const [name, { members }] of Object.entries(TOOLS)) {
      const target = join(f.app, 'runtime/search', name);
      assert.deepEqual(readdirSync(target).sort(), [...members].sort());
      for (const leaf of members) {
        const file = join(target, leaf);
        assert.deepEqual(readFileSync(file), leaf === name ? thin(arch) : Buffer.from(`原始许可 ${leaf}\n`));
        const stat = lstatSync(file);
        assert.equal(stat.nlink, 1);
        assert.equal(stat.mode & 0o777, leaf === name ? 0o700 : 0o600);
      }
    }
  });
}

test('默认拒绝非官方摘要，不对摘要未核验的归档解包', async t => {
  const f = fixture(t);
  f.pack('rg');
  await assert.rejects(stageMacSearch(f.options), /ripgrep-.*官方归档 SHA-256 不符/u);
  assert.deepEqual(readdirSync(join(f.app, 'runtime/search')), []);
});

for (const [kind, mutate, error] of [
  ['错 CPU', source => writeFileSync(join(source, 'rg'), thin('x64')), /不是 darwin-arm64/u],
  ['缺许可', source => rmSync(join(source, 'LICENSE-MIT')), /缺少程序或许可/u],
  ['归档内软链', source => { rmSync(join(source, 'LICENSE-MIT')); symlinkSync('COPYING', join(source, 'LICENSE-MIT')); }, /成员不是普通文件/u],
  ['归档内硬链', source => { rmSync(join(source, 'LICENSE-MIT')); linkSync(join(source, 'COPYING'), join(source, 'LICENSE-MIT')); }, /成员不是普通文件/u],
  ['归档内目录', source => { rmSync(join(source, 'LICENSE-MIT')); mkdirSync(join(source, 'LICENSE-MIT')); }, /成员不是普通文件/u],
]) {
  test(`归档摘要正确也拒绝${kind}`, async t => {
    const f = fixture(t);
    f.pack('rg', mutate);
    await assert.rejects(f.stage(), error);
  });
}

for (const [kind, make] of [
  ['归档软链接', (original, path) => symlinkSync(original, path)],
  ['归档硬链接', (original, path) => linkSync(original, path)],
  ['归档为目录', (_original, path) => mkdirSync(path)],
]) {
  test(`拒绝${kind}`, async t => {
    const f = fixture(t);
    const source = join(f.dir, 'original.tar.gz');
    writeFileSync(source, 'not a runtime archive');
    make(source, f.archive('rg'));
    await assert.rejects(f.stage(), /ripgrep-.*不是独立普通文件/u);
    assert.deepEqual(readdirSync(f.scratch), []);
  });
}

test('拒绝经过目录软链接查找归档，不覆盖私有副本的已占用路径', async t => {
  const f = fixture(t);
  f.pack('rg');
  const alias = join(f.dir, 'alias');
  symlinkSync(f.input, alias);
  await assert.rejects(f.stage({ runtime: join(alias, 'node.tar.xz') }), /必须使用实际绝对路径/u);
  const copy = join(f.scratch, 'ripgrep-15.1.0-aarch64-apple-darwin.tar.gz');
  writeFileSync(copy, 'keep existing');
  await assert.rejects(f.stage(), { code: 'EEXIST' });
  assert.equal(readFileSync(copy, 'utf8'), 'keep existing');
});

function preflight(t) {
  const { app, scratch } = fixture(t);
  const run = macRuntime().run;
  const calls = [];
  const paths = SEARCH_TOOLS.map(tool => join(app, tool.path));
  const [rg, fd] = paths;
  const program = (path, headline) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `#!/bin/sh\nprintf '%s\\n' '${headline}'\n`, { mode: 0o700 });
  };
  program(rg, 'ripgrep 15.1.0 (rev fixture)');
  program(fd, 'fd 10.3.0');
  const probe = () => probeMac(app, process.arch, scratch, { run(file, args, options) {
    if (file === join(app, NODE)) return args.includes('--help') ? 'pi-air help' : '';
    calls.push({ file, args, ...options });
    assert.ok(paths.includes(file), '仅执行包内程序');
    return run(file, args, options);
  } });
  return { calls, paths, scratch, probe, fd, rg, program };
}

test('预检只替身 Node，使用隔离环境实际执行包内两个 --version', async t => {
  const f = preflight(t);
  await f.probe();
  const home = f.calls[0].cwd;
  assert.ok(home.startsWith(join(f.scratch, 'probe-')));
  assert.deepEqual(f.calls, f.paths.map(file => ({ file, args: ['--version'], cwd: home, timeout: 60_000,
    env: { HOME: home, PATH: SYSTEM_PATH, TMPDIR: home, LC_ALL: 'C' } })));
  assert.equal(existsSync(home), false);
});

test('预检分别指出 rg 版本不符、fd 版本不符和 fd 不可执行', async t => {
  const f = preflight(t);
  f.program(f.rg, 'ripgrep 15.1.0-dev');
  await assert.rejects(f.probe(), /rg --version 预检未通过/u);
  assert.equal(f.calls.length, 1);
  f.program(f.rg, 'ripgrep 15.1.0');
  f.program(f.fd, 'fd 10.3.01');
  await assert.rejects(f.probe(), /fd --version 预检未通过/u);
  f.program(f.fd, 'fd 10.3.0');
  chmodSync(f.fd, 0o600);
  await assert.rejects(f.probe(), /fd --version 预检未通过/u);
  assert.deepEqual(readdirSync(f.scratch), []);
});
