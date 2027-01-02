import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { parseLock, lockInputs, stable } from './channel-lock.mjs';

const COMPONENTS = ['pwa', 'host', 'relay'];
const OID = '[0-9a-f]{40}';
const fullOid = new RegExp(`^${OID}$`);
const treeRecord = new RegExp(`^(100644|100755) blob (${OID})\\t(.+)$`, 'su');
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const MAX_GIT_OUTPUT = 64 * 1024 * 1024;
const INPUT_FORMAT = 'pi-air-component-input-v1';
const commonFiles = new Set([
  'LICENSE', '.node-version', '.nvmrc', '.tool-versions', '.npmrc', '.dockerignore',
  'scripts/lib/channel-inputs.mjs', 'scripts/lib/channel-lock.mjs',
]);
const manifests = ['.', 'packages/protocol', ...COMPONENTS];
const projectedFiles = new Set([
  'pnpm-lock.yaml', 'pnpm-workspace.yaml', ...manifests.map(manifestPath),
]);
const productionSource = /^(?:host|pwa|relay|packages\/protocol)\/src\//u;
const testFiles = /(?:^|\/)(?:__tests__|tests?|e2e)(?:\/|$)|\.(?:test|spec|screenshot|scene)\.[^/]+$/iu;
const nonSourceOutput = /(?:^|\/)(?:screenshots?|recordings?|coverage|dist|node_modules)(?:\/|$)/iu;
const documentation = /(?:^|\/)docs\/|\.md$/iu;
const sourceDocs = /(?:^|\/)(?:readme|agents)\.md$/iu;
const componentNonBuild = /^(?:eslint|vitest(?:\.[^.]+)?|playwright(?:\.[^.]+)?)\.config\.|^vite\.recordings\.config\.|^\.gitignore$/u;
const legacyHostScripts = new Set(['scripts/build-history.mjs', 'scripts/publish-npm.sh']);
// 过渡期仍需识别 RC 安装包白名单及封装器；随包的说明不能按普通文档排除。
const wrapperHelpers = new Set([
  'scripts/lib/air-mac.mjs', 'scripts/lib/release-host.mjs', 'scripts/lib/air-rc-bundle.mjs',
  'scripts/install.command', 'scripts/install-air.mjs', 'scripts/air-mac-install.md',
]);
const legacyPwaFiles = new Set([
  'nginx.conf.template', 'push-docker.sh', 'scripts/pwa-recording-review.mjs',
  'scripts/record-pwa-flows.mjs', 'scripts/render-brand-icons.mjs', 'scripts/render-startup-images.mjs',
  'scripts/smoke-containers.mjs', 'scripts/start-e2e-server.mjs', 'scripts/sync-pwa-scenes.mjs',
  'scripts/verify-runtime-image.mjs',
]);

function manifestPath(importer) {
  return importer === '.' ? 'package.json' : `${importer}/package.json`;
}

function git(cwd, args, input) {
  try {
    return UTF8.decode(execFileSync('git', ['--no-replace-objects', ...args], {
      cwd,
      input,
      maxBuffer: MAX_GIT_OUTPUT,
      stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'ignore'],
      env: {
        PATH: process.env.PATH,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_ALLOW_PROTOCOL: '',
        GIT_NO_LAZY_FETCH: '1',
        GIT_TERMINAL_PROMPT: '0',
      },
    }));
  } catch {
    throw new Error(`无法从指定 Git 提交读取可信输入（git ${args[0]}）`);
  }
}

function readTree(cwd, sha) {
  if (git(cwd, ['cat-file', '-t', sha]) !== 'commit\n') throw new Error('输入 SHA 不是提交');
  const rows = git(cwd, ['ls-tree', '-rz', '--full-tree', sha, '--']).split('\0');
  if (rows.pop() !== '') throw new Error('无效的 Git 树记录');
  const paths = new Map();
  const canonical = new Map();
  for (const row of rows) {
    const record = treeRecord.exec(row);
    if (!record) throw new Error('Git 树含危险模式或无效记录');
    const [, mode, oid, path] = record;
    if (/[\\\p{Cc}\p{Cf}]/u.test(path) || paths.has(path)) throw new Error('Git 树含无效路径');
    let parent = '';
    const segments = path.split('/');
    for (const [index, segment] of segments.entries()) {
      const folded = segment.normalize('NFC').toLowerCase();
      if (!segment || ['.', '..', '.git'].includes(folded)) throw new Error('Git 树含危险路径');
      const key = `${parent}/${folded}`;
      const isDirectory = index < segments.length - 1;
      const seen = canonical.get(key);
      if (seen && (seen.segment !== segment || seen.isDirectory !== isDirectory)) throw new Error('Git 树含路径冲突');
      canonical.set(key, { segment, isDirectory });
      parent = key;
    }
    if (/(?:^|\/)(?:global-)?\.?pnpmfile\.[^/]+$/u.test(path)) {
      throw new Error('动态 pnpm hook 不在组件输入契约内');
    }
    paths.set(path, [path, mode, oid]);
  }
  return paths;
}

function sourceComponents(path) {
  if (projectedFiles.has(path)) return [];
  if (path === 'pwa/public/app-icon-512.png') return ['pwa', 'host'];
  if (commonFiles.has(path) || /(?:^|\/)\.gitattributes$/u.test(path)) return COMPONENTS;
  // 这些目录作为成品发布，不能按扩展名过滤手册或静态资源。
  if (path === 'host/README.md' || path.startsWith('host/docs/')) return ['host'];
  if (path.startsWith('pwa/public/')) return ['pwa'];
  if (testFiles.test(path)) return [];
  if (wrapperHelpers.has(path) || /^scripts\/(?:lib\/channel-mac|channel-install)/u.test(path)) return ['host'];
  // src 下的 docs、recordings 等目录也可以是业务模块，不能按普通文档、截图目录豁免。
  if (productionSource.test(path) ? sourceDocs.test(path) : documentation.test(path) || nonSourceOutput.test(path)) return [];
  const protocol = 'packages/protocol/';
  if (path.startsWith(protocol)) {
    const relative = path.slice(protocol.length);
    // constants.ts 仅由 Session 使用，Outer 实际共用的是 encoding.ts。
    if (relative === 'src/constants.ts' || /^src\/(?:control|session|release)(?:\/|\.[^/]+$)/u.test(relative)) return ['pwa', 'host'];
    return componentNonBuild.test(relative) ? [] : COMPONENTS;
  }
  const slash = path.indexOf('/');
  if (slash < 0) return [];
  const component = path.slice(0, slash);
  if (!COMPONENTS.includes(component)) return [];
  const relative = path.slice(slash + 1);
  if (componentNonBuild.test(relative) || component === 'host' && legacyHostScripts.has(relative) ||
    component === 'pwa' && (legacyPwaFiles.has(relative) || relative.startsWith('docker-entrypoint.d/'))) return [];
  return [component];
}

function validateParameters(parameters) {
  if (!parameters || ![Object.prototype, null].includes(Object.getPrototypeOf(parameters)) ||
    Reflect.ownKeys(parameters).length !== COMPONENTS.length || COMPONENTS.some((component) => {
      const descriptor = Object.getOwnPropertyDescriptor(parameters, component);
      return typeof descriptor?.value !== 'string' || !descriptor.value.trim();
    })) throw new Error('parameters 必须恰好包含 pwa、host、relay 三个非空字符串');
}

function requireBlobs(cwd, records) {
  const ids = [...new Set(records.map((record) => record[2]))];
  const expected = ids.map((id) => `${id} blob\n`).join('');
  if (ids.length && git(cwd, ['cat-file', '--batch-check=%(objectname) %(objecttype)'], `${ids.join('\n')}\n`) !== expected) {
    throw new Error('Git 树的构建输入缺少 blob');
  }
}

export function componentInputs({ cwd, sha, parameters }) {
  validateParameters(parameters);
  if (typeof cwd !== 'string' || !cwd || typeof sha !== 'string' || sha.length !== 40 || !fullOid.test(sha) || sha === '0'.repeat(40)) {
    throw new Error('需要仓库目录及完整 Git 提交 SHA');
  }
  const tree = readTree(cwd, sha);
  const read = (path) => {
    const record = tree.get(path);
    if (!record) throw new Error(`Git 提交缺少构建配置：${path}`);
    return git(cwd, ['cat-file', 'blob', record[2]]);
  };
  const lock = parseLock(read('pnpm-lock.yaml'), read('pnpm-workspace.yaml'), Object.fromEntries(
    manifests.map((importer) => [importer, read(manifestPath(importer))]),
  ));
  const sources = Object.fromEntries(COMPONENTS.map((component) => [component, []]));
  const selected = [];
  for (const record of tree.values()) {
    const components = sourceComponents(record[0]);
    if (components.length) selected.push(record);
    for (const component of components) sources[component].push(record);
  }
  requireBlobs(cwd, selected);
  return Object.fromEntries(COMPONENTS.map((component) => {
    const pins = ['pnpm-lock.yaml', 'pnpm-workspace.yaml', manifestPath('.'), manifestPath('packages/protocol'), manifestPath(component)];
    const modes = pins.map((path) => tree.get(path).slice(0, 2));
    const files = sources[component].sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
    const input = [INPUT_FORMAT, component, parameters[component], files, modes, lockInputs(lock, component)];
    return [component, createHash('sha256').update(stable(input)).digest('hex')];
  }));
}
