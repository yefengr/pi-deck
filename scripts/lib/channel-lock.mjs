import { parse } from 'yaml';

const PROTOCOL = 'packages/protocol';
const PROTOCOL_LINK = 'link:../packages/protocol';
const PROTOCOL_NAME = '@pi-air/protocol';
const dependencyKinds = ['dependencies', 'optionalDependencies', 'devDependencies'];
const documentKeys = new Set(['lockfileVersion', 'settings', 'catalogs', 'overrides', 'importers', 'packages', 'snapshots']);
const workspaceKeys = new Set([
  'packages', 'catalog', 'catalogs', 'allowBuilds', 'overrides', 'verifyDepsBeforeRun', 'minimumReleaseAgeExclude',
]);
const testDev = new Set([
  'eslint', 'eslint-plugin-import', 'eslint-plugin-jsx-a11y', 'eslint-plugin-react', 'eslint-plugin-react-hooks',
  'globals', 'playwright', 'typescript-eslint', 'vitest', 'vitest-browser-react',
  '@vitest/browser-playwright', '@vitest/coverage-v8',
]);
const localTestDev = {
  '.': new Set(['typescript', 'yaml']),
  host: new Set(['@pi-air/relay']),
};
const scriptNotBuilt = /^(?:pre|post)?(?:test(?::|$)|typecheck$|lint(?::|$)|screenshots(?::|$)|record:|dev(?::|$)|start:e2e-server$)/u;
const oldRootScripts = /^(?:release(?::|$)|merge(?::|$)|host:history(?::|$)|verify(?::|$))/u;
const npmName = '(?:@[a-z0-9._~-]+/)?[a-z0-9._~-]+';
const packageName = new RegExp(`^${npmName}$`, 'iu');
const packageId = new RegExp(`^(${npmName})@(\\d+\\.\\d+\\.\\d+(?:-[a-z0-9.-]+)?(?:\\+[a-z0-9.-]+)?)$`, 'iu');
const snapshotFields = new Set(['dependencies', 'optionalDependencies', 'transitivePeerDependencies', 'optional']);
const importerFields = new Set(dependencyKinds);
const importerRefFields = new Set(['specifier', 'version']);
const manifestProjectionIgnored = new Set([...dependencyKinds, 'scripts', 'exports']);
const overrideSelector = new RegExp(`^(${npmName})(?:@[^>$]+)?$`, 'iu');

function object(value, label) {
  if (!value || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    throw new Error(`无效的构建输入映射：${label}`);
  }
  return value;
}

function field(record, key) {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

function mapping(record, key) {
  return object(Object.hasOwn(record, key) ? record[key] : {}, key);
}

function checkedFields(record, fields, label) {
  if (Object.keys(record).some((key) => !fields.has(key))) throw new Error(`不支持的构建输入结构：${label}`);
  return record;
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
  }
  return value;
}

export function stable(value) {
  return JSON.stringify(canonical(value));
}

function fromYaml(source, label) {
  try {
    return object(parse(source, { maxAliasCount: 0, stringKeys: true, logLevel: 'silent' }), label);
  } catch {
    throw new Error(`无法解析 ${label}`);
  }
}

function fromJson(source, importer) {
  try {
    const manifest = object(JSON.parse(source), importer);
    if (Object.hasOwn(manifest, 'pnpm') || Object.keys(mapping(manifest, 'peerDependencies')).length) {
      throw new Error('不支持的包安装配置');
    }
    return manifest;
  } catch {
    throw new Error(`无法解析或支持 importer ${importer} 的 package.json`);
  }
}

export function parseLock(lockSource, workspaceSource, manifestSources) {
  const lock = checkedFields(fromYaml(lockSource, 'pnpm-lock.yaml'), documentKeys, 'pnpm-lock.yaml');
  if (lock.lockfileVersion !== '9.0') throw new Error('仅支持 pnpm lock v9.0');
  const workspace = checkedFields(fromYaml(workspaceSource, 'pnpm-workspace.yaml'), workspaceKeys, 'pnpm-workspace.yaml');
  return {
    lock, workspace,
    manifests: Object.fromEntries(Object.entries(manifestSources).map(([importer, source]) => [importer, fromJson(source, importer)])),
    importers: object(lock.importers, 'lock.importers'),
    packages: object(lock.packages, 'lock.packages'),
    snapshots: object(lock.snapshots, 'lock.snapshots'),
  };
}

function excluded(importer, kind, name) {
  return kind === 'devDependencies' && (testDev.has(name) || localTestDev[importer]?.has(name));
}

function packageProjection(manifest, importer, component) {
  const { scripts, exports } = manifest;
  const result = Object.fromEntries(Object.entries(manifest).filter(([name]) => !manifestProjectionIgnored.has(name)));
  if (scripts !== undefined) {
    result.scripts = Object.fromEntries(Object.entries(object(scripts, `${importer}.scripts`)).filter(([name]) =>
      !scriptNotBuilt.test(name) && !(importer === '.' && oldRootScripts.test(name)) &&
      !(importer === 'pwa' && name === 'start')));
  }
  if (exports !== undefined) {
    // Relay 只加载 Outer；协议的其他显式子导出不能把变更带到 Relay。
    result.exports = importer === PROTOCOL && component === 'relay'
      ? Object.fromEntries(Object.entries(object(exports, 'protocol.exports')).filter(([name]) =>
        !['./control', './session', './release'].includes(name)))
      : exports;
  }
  return result;
}

function addCatalog(context, state, name, declared, ref) {
  const selector = /^catalog:(.*)$/u.exec(declared);
  if (!selector) return;
  const catalog = selector[1] || 'default';
  const workspace = catalog === 'default' ? mapping(context.workspace, 'catalog') : mapping(mapping(context.workspace, 'catalogs'), catalog);
  const value = field(workspace, name);
  if (typeof value !== 'string' || !value) throw new Error(`缺少 workspace catalog：${catalog}/${name}`);
  const locked = field(mapping(mapping(context.lock, 'catalogs'), catalog), name);
  if (ref.specifier === declared && (!locked || locked.specifier !== value || typeof locked.version !== 'string')) {
    throw new Error(`缺少或不匹配的 lock catalog：${catalog}/${name}`);
  }
  state.catalogs.set(`${catalog}/${name}`, [value, locked ?? null]);
}

function selectedDeps(context, state, importer, manifest, project) {
  for (const kind of dependencyKinds) {
    const declarations = mapping(manifest, kind);
    const locked = mapping(project, kind);
    const names = new Set([...Object.keys(declarations), ...Object.keys(locked)]);
    const material = [];
    for (const name of names) {
      if (excluded(importer, kind, name)) continue;
      const declared = field(declarations, name);
      const ref = field(locked, name);
      const override = field(mapping(context.lock, 'overrides'), name);
      if (!packageName.test(name) || typeof declared !== 'string' || !declared || !ref ||
        typeof ref.specifier !== 'string' || typeof ref.version !== 'string' ||
        (ref.specifier !== declared && ref.specifier !== override)) {
        throw new Error(`package.json 与 lock importer 不匹配：${importer}/${name}`);
      }
      checkedFields(object(ref, `importer ${importer}/${name}`), importerRefFields, `importer ${importer}/${name}`);
      addCatalog(context, state, name, declared, ref);
      state.names.add(name);
      material.push([name, [declared, ref]]);
      if (ref.version.startsWith('link:')) {
        if (name !== PROTOCOL_NAME || ref.version !== PROTOCOL_LINK || !declared.startsWith('workspace:') ||
          importer === '.' || importer === PROTOCOL) throw new Error(`不支持的 workspace 链接：${importer}/${name}`);
      } else {
        if (declared.startsWith('workspace:')) throw new Error(`workspace 依赖未链接：${importer}/${name}`);
        state.pending.push(reference(name, ref.version));
      }
    }
    if (material.length) state.roots.push([importer, kind, Object.fromEntries(material)]);
  }
}

function reference(name, version) {
  if (typeof version !== 'string' || !version) throw new Error(`无效的 lock 引用：${name}`);
  // pnpm 对别名写实际包名，例如 string-width-cjs -> string-width@4.2.3。
  const head = version.split('(', 1)[0];
  return packageId.test(head) ? version : `${name}@${version}`;
}

function splitPeers(key) {
  const open = key.indexOf('(');
  if (open < 0) return [key, []];
  const peers = [];
  let depth = 0;
  let start = open;
  for (let i = open; i < key.length; i++) {
    const char = key[i];
    if (char === '(') {
      if (depth++ === 0) start = i + 1;
    } else if (char === ')') {
      if (--depth < 0) break;
      if (depth === 0) peers.push(key.slice(start, i));
    } else if (depth === 0) {
      throw new Error(`不支持的 pnpm peer 引用：${key}`);
    }
  }
  if (depth !== 0 || peers.some((peer) => !peer)) throw new Error(`不支持的 pnpm peer 引用：${key}`);
  return [key.slice(0, open), peers];
}

function addSnapshot(context, state, key) {
  if (state.snapshots.has(key)) return;
  const [base, peers] = splitPeers(key);
  const id = packageId.exec(base);
  if (!id) throw new Error(`不支持的 pnpm 包引用：${key}`);
  const snapshot = checkedFields(object(field(context.snapshots, key), `lock.snapshots/${key}`), snapshotFields, 'lock snapshot');
  const pkg = object(field(context.packages, base), `lock.packages/${base}`);
  if (typeof pkg.resolution?.integrity !== 'string' || !pkg.resolution.integrity) {
    throw new Error(`缺少可核对的 registry 包摘要：${base}`);
  }
  state.names.add(id[1]);
  state.snapshots.set(key, snapshot);
  state.packages.set(base, pkg);
  state.pending.push(...peers);
  for (const kind of ['dependencies', 'optionalDependencies']) {
    for (const [name, ref] of Object.entries(mapping(snapshot, kind))) {
      if (!packageName.test(name)) throw new Error(`无效的 snapshot 依赖：${name}`);
      state.names.add(name);
      state.pending.push(reference(name, ref));
    }
  }
}

function byReachableName(config, names) {
  return Object.fromEntries(Object.entries(config).filter(([key]) => {
    // 只收缩普通名称、版本选择器；其他 pnpm 匹配语法保守计入。
    const match = overrideSelector.exec(key);
    return !match || names.has(match[1]);
  }));
}

export function lockInputs(context, component) {
  const { lock, workspace, manifests, importers } = context;
  const state = {
    catalogs: new Map(), names: new Set(), packages: new Map(), pending: [], roots: [], snapshots: new Map(),
  };
  const projections = [];
  for (const importer of ['.', PROTOCOL, component]) {
    const manifest = manifests[importer];
    const project = checkedFields(object(field(importers, importer), `lock.importers/${importer}`),
      importerFields, `lock.importers/${importer}`);
    projections.push([importer, packageProjection(manifest, importer, component)]);
    selectedDeps(context, state, importer, manifest, project);
  }
  while (state.pending.length) addSnapshot(context, state, state.pending.pop());
  return {
    projections,
    lockfileVersion: lock.lockfileVersion,
    settings: mapping(lock, 'settings'),
    workspace: {
      packages: workspace.packages,
      allowBuilds: byReachableName(mapping(workspace, 'allowBuilds'), state.names),
      overrides: byReachableName(mapping(workspace, 'overrides'), state.names),
    },
    overrides: byReachableName(mapping(lock, 'overrides'), state.names),
    roots: state.roots,
    catalogs: Object.fromEntries(state.catalogs),
    packages: Object.fromEntries(state.packages),
    snapshots: Object.fromEntries(state.snapshots),
  };
}
