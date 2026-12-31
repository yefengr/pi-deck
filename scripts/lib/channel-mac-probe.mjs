import { mkdtemp, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { macRuntime, must, SYSTEM_PATH } from './air-mac.mjs';
import { CLI, NODE, NODE_VERSION, SEARCH_TOOLS, WORKER } from './channel-mac-format.mjs';
import { HostReleaseError } from './release-host.mjs';

// 从调用方所在目录解析，不允许上级目录的依赖补齐缺包。
const probe = `
import { realpathSync } from 'node:fs';
import { sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { strict as assert } from 'node:assert';
const [host, arch, ...specs] = process.argv.slice(1);
assert.equal(process.platform, 'darwin');
assert.equal(process.arch, arch);
assert.equal(process.versions.node, '${NODE_VERSION}');
for (const spec of specs) {
  const path = fileURLToPath(import.meta.resolve(spec));
  assert(path.startsWith(host + sep));
  assert.equal(realpathSync.native(path), path);
  await import(spec);
}
`;

export async function probeMac(app, arch, scratch, runtime = macRuntime()) {
  const home = await mkdtemp(join(scratch, 'probe-'));
  const node = join(app, NODE);
  const host = join(app, 'host');
  const env = { HOME: home, PATH: SYSTEM_PATH, TMPDIR: home, LC_ALL: 'C' };
  const timeout = 60_000;
  const run = (args, cwd) => runtime.run(node, ['--no-warnings', ...args], {
    cwd, timeout, env: { ...env, PI_AIR_HOME: join(home, 'air'), PI_CODING_AGENT_DIR: join(home, 'agent') },
  });
  let part = 'Node / Worker';
  try {
    await run(['--check', join(app, WORKER)], home);
    // TUI 是 SDK 的依赖，只验证其 JavaScript 入口，不调用终端原生助手。
    const args = ['--input-type=module', '--eval', probe, host, arch];
    part = 'Pi TUI JavaScript';
    await run([...args, '@earendil-works/pi-tui'], join(host, 'node_modules/@earendil-works/pi-coding-agent'));
    part = 'Pi SDK / 扩展';
    // SDK 按需加载提供商；仅导入 SDK 无法发现提供商目录漏包。
    await run([...args, '@earendil-works/pi-coding-agent', '@yefengr/pi-provider-manager/managed',
      '@yefengr/pi-worktree/managed', 'openai', '@anthropic-ai/sdk'], dirname(join(app, WORKER)));
    part = 'CLI';
    must((await run([join(app, CLI), '--help'], home)).startsWith('pi-air '), '入口不可用');
    for (const { name, version, path } of SEARCH_TOOLS) {
      part = `${name} --version`;
      const output = await runtime.run(join(app, path), ['--version'], { cwd: home, env, timeout });
      const [headline] = output.split('\n', 1);
      const [program, actual] = headline.split(/\s+/u, 2);
      must(program === (name === 'rg' ? 'ripgrep' : name) && actual === version, '工具版本不符');
    }
  } catch {
    throw new HostReleaseError(`${part} 预检未通过。请确认芯片类型；若 macOS 明确拦截了已核验的文件，按 README 的手动授权步骤处理。`);
  } finally { await rm(home, { recursive: true, force: true }); }
}
