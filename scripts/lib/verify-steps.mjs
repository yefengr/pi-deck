import { macLanes } from './verify-macos-tests.mjs';

export const scopes = ['protocol', 'relay', 'host', 'pwa', 'integration', 'scripts'];
export const guards = [
  'src/app/pwa-style-guard.node.test.ts', 'src/app/pwa-script-token-guard.node.test.ts',
  'src/app/pwa-button-guard.node.test.ts', 'src/app/pwa-theme-contrast.node.test.ts',
  'src/app/pwa-layer-guard.node.test.ts', 'src/test/screenshots/scene-manifest.node.test.ts',
];

// 这里的文件参数均为相对投影。执行时由可信控制端映射到独占步骤目录和自己的 reporter。
const step = (id, command, kind, cwd = '.') => ({ id, command, ...(kind && { kind }), cwd });
const pnpm = id => step(id, ['pnpm', id]);
function vitest(id, pkg, script) {
  const args = ['pnpm', '--filter', pkg, ...(script ? [script] : ['exec', 'vitest', 'run'])];
  // workspace 和 production 的脚本自己声明了这个单值参数，Vitest 不接受重复传参。
  if (!script?.startsWith('test:component:')) args.push('--passWithNoTests=false');
  return step(id, [...args, '--retry=0', '--reporter=default', '--reporter=json', '--outputFile.json=report.json'], 'vitest');
}
function node(id, cwd, path, smoke = false) {
  return step(id, ['node', ...(!smoke ? ['--test'] : []), '--test-reporter=spec', '--test-reporter-destination=stdout',
    '--test-reporter=./scripts/lib/verify-node-reporter.mjs', '--test-reporter-destination=report.json',
    path, ...(smoke ? ['--prefetch'] : [])], 'node', cwd);
}
function playwright(host) {
  return step(host ? 'host-e2e' : 'preview-e2e', ['pnpm', '--filter', 'pwa', 'exec', 'playwright', 'test',
    ...(host ? ['--config', 'playwright.host.config.ts'] : []), '--retries=0', '--reporter=list,json', '--output=output'], 'playwright');
}
const suites = {
  protocol: [vitest('protocol', '@pi-air/protocol', 'test')],
  relay: [vitest('relay', '@pi-air/relay'), node('relay-node', 'relay', 'test/*.test.mjs')],
  host: [node('host', 'host', 'test/*.test.mjs')],
  quick: [vitest('unit', 'pwa', 'test:unit')],
  scripts: [node('scripts', '.', 'scripts/test/*.test.mjs')],
  integration: [playwright(true)],
};
const components = ['workspace:app', 'workspace:remaining', 'workspace:layout', 'production']
  .map(name => vitest(name.split(':').at(-1), 'pwa', `test:component:${name}`));
suites.pwa = [...suites.quick, node('pwa-scripts', 'pwa', 'scripts/*.test.mjs'), ...components];
const install = step('install', ['pnpm', 'install', '--frozen-lockfile', '--prefer-offline']);
const probe = step('browser', ['node', '--input-type=module', '-e',
  `import { chromium } from 'playwright'; const browser = await chromium.launch({ args: ['--disable-background-networking'] }); await browser.close();`], 'probe', 'pwa');
const smoke = node('packed', '.', 'host/test/manual/packed-host-smoke.mjs', true);

function laneStep({ command, args, env }, lane) {
  const script = args[2];
  let test;
  if (command === 'node' && args.join(' ') === '--test scripts/test/*.test.mjs') test = suites.scripts[0];
  if (command === 'pnpm' && args.length === 3 && args[0] === '--filter' && args[1] === 'pwa') {
    if (script === 'test:e2e:preview') test = playwright(false);
    else if (script === 'test:e2e:host') test = suites.integration[0];
    else if (script === 'test:scripts') test = suites.pwa[1];
    else test = suites.pwa.find(s => s.command[3] === script);
  }
  if (!test) throw new Error('完整验证有未登记的测试组');
  return { ...test, env: { PI_AIR_VITEST_LANE: lane, ...env } };
}

// 外层串行，每一阶段内按 lane 并行，lane 内串行；不让重建 dist 的冒烟与其他测试重叠。
export function verificationStages(requiredScope, profile) {
  const full = profile === 'full-macos';
  if (!['scoped', 'full-macos'].includes(profile) || !Array.isArray(requiredScope) || !requiredScope.length ||
      new Set(requiredScope).size !== requiredScope.length || requiredScope.some(key => ![...scopes, 'quick'].includes(key)) ||
      requiredScope.includes('quick') && requiredScope.length !== 1) {
    throw new Error('验证范围或档位无效');
  }
  const first = [install];
  if (full || requiredScope.some(key => key === 'pwa' || key === 'integration')) first.push(probe);
  if (!full) return [[[...first, pnpm('build'), ...requiredScope.flatMap(key => suites[key])]]];
  const lanes = Object.entries(macLanes).map(([name, steps]) => steps.map(item => laneStep(item, name)));
  const groups = [suites.protocol, suites.host, suites.relay];
  const actual = [...groups, ...lanes].flat().map(s => s.id).sort();
  const expected = [...scopes.flatMap(key => suites[key].map(s => s.id)), 'preview-e2e'].sort();
  if (actual.join() !== expected.join()) throw new Error('完整验证缺组或重复');
  return [[[step('links', ['node', 'scripts/lib/verify-doc-links.mjs']), ...first, pnpm('typecheck'), pnpm('lint'), pnpm('build')]],
    groups, lanes, [[smoke, step('diff', ['git', 'diff', '--check'])]]];
}

export function quickSteps(base, sha) {
  return [install, step('diff', ['git', 'diff', '--check', base, sha, '--']), pnpm('typecheck'), pnpm('lint'), pnpm('build'), ...suites.quick];
}
