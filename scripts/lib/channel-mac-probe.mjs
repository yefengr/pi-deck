import { mkdtemp, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { macRuntime, must, SYSTEM_PATH } from './air-mac.mjs';
import { CLI, NODE, NODE_VERSION, WORKER } from './channel-mac-format.mjs';
import { HostReleaseError } from './release-host.mjs';

// 不依赖工作树或全局模块解析。主动加载原生模块，防止 SDK 的延迟加载掩盖错误。
const probe = `
import { createRequire } from 'node:module';
import { realpathSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { strict as assert } from 'node:assert';
const [host, arch, phase] = process.argv.slice(1);
assert.equal(process.platform, 'darwin');
assert.equal(process.arch, arch);
assert.equal(process.versions.node, '${NODE_VERSION}');
function local(path) {
  assert(path.startsWith(host + sep));
  assert.equal(realpathSync.native(path), path);
  return path;
}
function resolve(specifier) { return local(fileURLToPath(import.meta.resolve(specifier))); }
if (phase === 'native') {
  const tui = dirname(dirname(resolve('@earendil-works/pi-tui')));
  const file = local(join(tui, 'native/darwin/prebuilds/darwin-' + arch, 'darwin-platform.node'));
  const addon = createRequire(import.meta.url)(file);
  assert.equal(typeof addon.getFilePaths, 'function');
} else {
  // SDK 按需加载提供商；仅导入 SDK 无法发现提供商目录漏包。
  for (const spec of ['@earendil-works/pi-coding-agent', '@yefengr/pi-provider-manager/managed', '@yefengr/pi-worktree/managed',
    'openai', '@anthropic-ai/sdk']) {
    resolve(spec);
    await import(spec);
  }
}
`;

export async function probeMac(app, arch, scratch, runtime = macRuntime()) {
  const home = await mkdtemp(join(scratch, 'probe-'));
  const node = join(app, NODE);
  const host = join(app, 'host');
  const run = (args, cwd) => runtime.run(node, ['--no-warnings', ...args], {
    cwd, timeout: 60_000, env: { HOME: home, PATH: SYSTEM_PATH, TMPDIR: home, LC_ALL: 'C',
      PI_AIR_HOME: join(home, 'air'), PI_CODING_AGENT_DIR: join(home, 'agent') },
  });
  let part = 'Node / Worker';
  try {
    await run(['--check', join(app, WORKER)], home);
    part = 'Pi TUI 原生组件';
    const args = ['--input-type=module', '--eval', probe, host, arch];
    await run([...args, 'native'], join(host, 'node_modules/@earendil-works/pi-coding-agent'));
    part = 'Pi SDK / 扩展';
    await run([...args, 'sdk'], dirname(join(app, WORKER)));
    part = 'CLI';
    must((await run([join(app, CLI), '--help'], home)).startsWith('pi-air '), '入口不可用');
  } catch {
    throw new HostReleaseError(`${part} 预检未通过。请确认芯片类型；若 macOS 明确拦截了已核验的文件，按 README 的手动授权步骤处理。`);
  } finally { await rm(home, { recursive: true, force: true }); }
}
