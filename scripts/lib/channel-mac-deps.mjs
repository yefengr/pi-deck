import { constants } from 'node:fs';
import { parseLock } from './channel-lock.mjs';
import { copyFile, lstat, mkdir, open, readFile, readdir, realpath, rm, chmod } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

const PACKAGE_NAME = /^(?:@[A-Za-z\d_-][A-Za-z\d._-]*\/)?[A-Za-z\d_-][A-Za-z\d._-]*$/u;
const TUI = '@earendil-works/pi-tui';
const HOST_PACKED = ['dist/packed/cli/main.js', 'dist/packed/worker/main.js'];
const MACH_CPU = { arm64: 0x0100000c, x64: 0x01000007 };
const MAX_NESTED_LEVELS = 32;
const MAX_COPIES_PER_PACKAGE = 16;
// 不按点文件或工具名称整类删除：Pi 的 .manifest.json、jiti 的 babel.cjs 都是运行时文件。
const IGNORED = /^(?:\._|\.(?:git(?:hub|ignore|attributes|modules)?|hg|svn|aws|ssh|gnupg|pi(?:-air)?|pnp(?:m-store)?|npm(?:ignore)?|yarn|config|cache|bin|vscode|idea|history|DS_Store|editorconfig|nvmrc)$|\.(?:eslint|prettier|pnp\.|travis)|\.env(?:\.|$)|env$|_darcs$|node_modules$|\.?(?:npmrc|yarnrc)(?:\.|$)|\.?(?:global-)?pnpmfile\.|(?:npm-shrinkwrap\.json|package-lock\.json|pnpm-(?:lock|workspace)\.yaml|yarn\.lock)$|(?:eslint|prettier|vitest|jest|webpack|rollup|babel|tsup|vite)\.config\.|(?:biome|tsconfig(?:\.[\w-]+)?)\.json$|.*\.tsbuildinfo$)/iu;

function fail(message) {
  throw new Error(`无法准备 Host 生产依赖：${message}`);
}

function packageName(value) {
  if (typeof value !== 'string' || !PACKAGE_NAME.test(value)) fail('无效的依赖包名');
  return value;
}

async function readRegular(path) {
  if (!(await lstat(path)).isFile()) fail('元数据必须是普通文件');
  return readFile(path);
}

async function json(path) {
  return JSON.parse(await readRegular(path));
}

async function present(path) {
  try { return await lstat(path); } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

function allowed(values, value) {
  if (!values) return true;
  return !values.includes(`!${value}`) && (values.includes(value) || values.every((item) => item.startsWith('!')));
}

function supportsMac(manifest, arch) {
  return allowed(manifest.os, 'darwin') && allowed(manifest.cpu, arch) && allowed(manifest.libc, 'none');
}

function workspacePackage(repo, source) {
  const parts = relative(repo, source).split(sep);
  return (parts.length === 2 && parts[0] === 'packages' && !parts[1].startsWith('.')) ||
    (parts.length === 1 && ['relay', 'pwa'].includes(parts[0]));
}

function snapshotModules(store, source) {
  const [slot, modules, ...parts] = relative(store, source).split(sep);
  if (!slot || slot.startsWith('.') || modules !== 'node_modules' || !PACKAGE_NAME.test(parts.join('/'))) return;
  return join(store, slot, modules);
}

async function dependencyNames(modules) {
  const names = [];
  for (const name of await readdir(modules)) {
    if (name.startsWith('.') || name === 'node_modules') continue;
    if (!name.startsWith('@')) {
      names.push(packageName(name));
      continue;
    }
    const scope = join(modules, name);
    if (!(await lstat(scope)).isDirectory()) fail('pnpm scope 目录含链接或特殊文件');
    for (const leaf of await readdir(scope)) names.push(packageName(`${name}/${leaf}`));
  }
  return names;
}

function dependencySpec(manifest, name) {
  return manifest.optionalDependencies?.[name] ?? manifest.dependencies?.[name] ?? manifest.peerDependencies?.[name];
}

function optionalDependency(manifest, name) {
  return Object.hasOwn(manifest.optionalDependencies ?? {}, name) ||
    (!Object.hasOwn(manifest.dependencies ?? {}, name) && manifest.peerDependenciesMeta?.[name]?.optional === true);
}

async function graph(repo, store, arch) {
  const host = join(repo, 'host');
  const root = { source: host, manifest: await json(join(host, 'package.json')), edges: new Map() };
  const packages = new Map();
  const pending = [root];
  for (const importer of pending) {
    const { source, manifest, edges } = importer;
    const snapshot = snapshotModules(store, source);
    const modules = snapshot ?? join(source, 'node_modules');
    const names = new Set(Object.keys({ ...manifest.dependencies, ...manifest.optionalDependencies, ...manifest.peerDependencies }));
    // 真实快照还可能有上游清单未列出的 pnpm 注入的运行时 peer（例如 debug 的 supports-color）。
    // 只在隔离快照读取这些边；工作区 importer 的 node_modules 同时包含开发依赖，不能枚举。
    if (snapshot) for (const name of await dependencyNames(modules)) {
      if (join(modules, name) !== source) names.add(name);
    }
    for (const name of [...names].sort()) {
      const installed = join(modules, packageName(name));
      const optional = optionalDependency(manifest, name);
      if (!await present(installed)) {
        if (optional) { edges.set(name, null); continue; }
        fail(`${manifest.name} 缺少必需依赖 ${name}`);
      }
      const resolved = await realpath(installed);
      const snapshotPath = snapshotModules(store, resolved);
      const workspace = !snapshotPath && workspacePackage(repo, resolved);
      if (!snapshotPath && !workspace) fail(`${name} 指向 pnpm 工作区之外`);
      let pkg = packages.get(resolved);
      if (!pkg) {
        pkg = { source: resolved, manifest: await json(join(resolved, 'package.json')), edges: new Map(), workspace };
      }
      const spec = dependencySpec(manifest, name);
      const alias = typeof spec === 'string' && /^npm:((?:@[^/]+\/)?[^@]+)(?:@|$)/u.exec(spec);
      const actualName = alias ? packageName(alias[1]) : name;
      if (pkg.manifest.name !== actualName) fail(`${name} 实际包名不符合安装声明`);
      if (!supportsMac(pkg.manifest, arch)) {
        if (optional) { edges.set(name, null); continue; }
        fail(`${name} 不支持 darwin-${arch}`);
      }
      if (!packages.has(resolved)) {
        packages.set(resolved, pkg);
        pending.push(pkg);
      }
      edges.set(name, pkg);
    }
  }
  return { root, packages };
}

// 两份 lock 一致不代表 node_modules 链接仍指向正确版本。从 Host importer 起沿实际边逐条核对，
// 保留 peer 后缀选择对应的快照，避免同名包只要在锁文件任意位置出现就被打包。
function verifyGraph(repo, bytes, root) {
  const { lock, importers, snapshots, packages } = parseLock(bytes.toString('utf8'), '{}', {});
  const pending = [root];
  const matched = new Map([[root, 'host']]);
  for (const pkg of pending) {
    const key = matched.get(pkg);
    const local = pkg === root || pkg.workspace;
    const record = local ? importers[key] : snapshots[key];
    if (!record) fail(`锁文件缺少 ${pkg.manifest.name} 的解析记录`);
    const locked = { ...record.dependencies, ...record.optionalDependencies };
    for (const name of Object.keys(record.dependencies ?? {})) {
      if (!pkg.edges.get(name)) fail(`${pkg.manifest.name} 缺少锁定依赖 ${name}`);
    }
    for (const [name, child] of pkg.edges) {
      if (!child) continue;
      const ref = locked[name];
      const version = local ? ref?.version : ref;
      const declared = dependencySpec(pkg.manifest, name);
      if (typeof version !== 'string' || (local && ref.specifier !== declared && ref.specifier !== lock.overrides?.[name])) {
        fail(`${name} 未按锁文件声明解析`);
      }
      const actual = `${child.manifest.name}@${child.manifest.version}`;
      const resolved = child.workspace ? relative(repo, child.source) : name === child.manifest.name ? `${name}@${version}` : version;
      if (child.workspace ? !version.startsWith('link:') || resolve(pkg.source, version.slice(5)) !== child.source :
        resolved.split('(', 1)[0] !== actual || !packages[actual]?.resolution?.integrity || !snapshots[resolved]) {
        fail(`${name} 的实际版本与锁文件不一致`);
      }
      if (matched.has(child)) {
        if (matched.get(child) !== resolved) fail(`${name} 的实装快照与锁定 peer 不一致`);
        continue;
      }
      matched.set(child, resolved);
      pending.push(child);
    }
  }
}

function put(scope, name, pkg) {
  const instance = { pkg, path: join(scope.path, name), scope };
  scope.entries.set(name, instance);
  return instance;
}

function visible(scope, name) {
  for (let current = scope; current; current = current.parent) {
    const instance = current.entries.get(name);
    if (instance) return instance.pkg;
  }
  return null;
}

function layout({ root, packages }, target) {
  const top = { path: join(target, 'node_modules'), entries: new Map(), level: 0 };
  const candidates = new Map();
  for (const { edges } of packages.values()) for (const [name, pkg] of edges) {
    if (!candidates.has(name)) candidates.set(name, new Set());
    candidates.get(name).add(pkg);
  }
  for (const [name, pkg] of root.edges) if (pkg) put(top, name, pkg);
  // 同名且解析到同一快照的包可以共享；其他版本只在仍需要它的解析范围补齐。
  // 保持每个可选缺失的名字不被无关的顶层提升填上。
  for (const [name, choices] of candidates) {
    if (!root.edges.has(name) && choices.size === 1 && !choices.has(null)) put(top, name, [...choices][0]);
  }
  const instances = [...top.entries.values()];
  const counts = new Map();
  for (const { pkg, path, scope } of instances) {
    const count = (counts.get(pkg) ?? 0) + 1;
    if (count > MAX_COPIES_PER_PACKAGE || scope.level >= MAX_NESTED_LEVELS) fail('依赖冲突无法有限实体化');
    counts.set(pkg, count);
    const children = { path: join(path, 'node_modules'), entries: new Map(), parent: scope, level: scope.level + 1 };
    for (const [name, dependency] of pkg.edges) {
      if (visible(scope, name) === dependency) continue;
      if (!dependency) fail(`${pkg.manifest.name} 的可选依赖 ${name} 被其他快照遮蔽`);
      instances.push(put(children, name, dependency));
    }
  }
  return instances;
}

async function copyRegular(source, dest, stat) {
  if (!stat?.isFile()) fail('源文件缺失或不是普通文件');
  await mkdir(dirname(dest), { recursive: true });
  await copyFile(source, dest, constants.COPYFILE_EXCL);
  await chmod(dest, (stat.mode & 0o111) ? 0o755 : 0o644);
}

async function nativeArch(path, arch) {
  const file = await open(path, 'r');
  try {
    const header = Buffer.alloc(8);
    if ((await file.read(header, 0, header.length, 0)).bytesRead !== header.length) return false;
    if (header.readUInt32LE(0) === 0xfeedfacf) return header.readUInt32LE(4) === MACH_CPU[arch];
    const fat = header.readUInt32BE(0);
    if (fat !== 0xcafebabe && fat !== 0xcafebabf) return false;
    const count = header.readUInt32BE(4);
    if (count > 32) return false;
    const wide = fat === 0xcafebabf;
    const entry = Buffer.alloc(wide ? 32 : 20);
    for (let i = 0; i < count; i++) {
      if ((await file.read(entry, 0, entry.length, header.length + i * entry.length)).bytesRead !== entry.length) return false;
      if (entry.readUInt32BE(0) !== MACH_CPU[arch]) continue;
      const offset = wide ? Number(entry.readBigUInt64BE(8)) : entry.readUInt32BE(8);
      if (!Number.isSafeInteger(offset) || offset < header.length + count * entry.length) return false;
      return (await file.read(header, 0, header.length, offset)).bytesRead === header.length &&
        header.readUInt32LE(0) === 0xfeedfacf && header.readUInt32LE(4) === MACH_CPU[arch];
    }
    return false;
  } finally {
    await file.close();
  }
}

function tuiNative(arch) {
  return `native/darwin/prebuilds/darwin-${arch}/darwin-platform.node`;
}

async function copyPayload({ source, destination, name, arch }, rel, walkDirectories = true) {
  const path = join(source, rel);
  const stat = await lstat(path);
  if (stat.isDirectory() && walkDirectories) {
    for (const leaf of (await readdir(path)).sort()) {
      if (!IGNORED.test(leaf)) await copyPayload({ source, destination, name, arch }, join(rel, leaf));
    }
    return;
  }
  if (!stat.isFile()) fail(`${name} 的发布内容含链接、特殊文件或无效条目`);
  if (rel.endsWith('.node') && !await nativeArch(path, arch)) fail(`${name} 的原生模块不是 darwin-${arch}`);
  await copyRegular(path, join(destination, rel), stat);
}

function selectors(files) {
  if (!Array.isArray(files)) fail('工作区包缺少发布白名单');
  return files.map((pattern) => {
    if (typeof pattern !== 'string') fail('工作区发布白名单无效');
    const parts = pattern.split('/');
    if (!parts.every((part, i) => !IGNORED.test(part) && /^[\w*-][\w.*-]*$/u.test(part) &&
      (!part.includes('*') || (i === parts.length - 1 && part.split('*').length === 2)))) fail('工作区发布白名单无效');
    return parts;
  });
}

async function selectedPaths(source, selectors) {
  const selected = new Set();
  for (const parts of selectors) {
    const leaf = parts.at(-1);
    const parents = parts.slice(0, -1);
    let dir = source;
    for (const part of parents) {
      dir = join(dir, part);
      if (!(await present(dir))?.isDirectory()) fail('工作区发布白名单目录缺失或含链接');
    }
    if (leaf.includes('*')) {
      const [prefix, suffix] = leaf.split('*');
      for (const entry of (await readdir(dir)).sort()) {
        if (entry.length >= prefix.length + suffix.length && !IGNORED.test(entry) &&
          entry.startsWith(prefix) && entry.endsWith(suffix)) selected.add(join(...parents, entry));
      }
    } else selected.add(join(...parts));
  }
  return selected;
}

async function copyPackage(pkg, destination, arch, hostLicense) {
  const { source, manifest: { name, files }, workspace } = pkg;
  const context = { source, destination, name, arch };
  const entries = (await readdir(source)).sort().filter((entry) => !IGNORED.test(entry));
  const publishList = workspace || hostLicense ? await selectedPaths(source, selectors(files)) : null;
  const selected = publishList ?? new Set(entries);
  selected.add('package.json');
  for (const entry of entries) if (/^(?:readme|licen[cs]e|copying|notice)(?:\.|$)/iu.test(entry)) selected.add(entry);
  if (hostLicense) {
    if (!HOST_PACKED.every((path) => selected.has(path)) || !selected.has('README.md') ||
      ![...selected].some((path) => path.startsWith('docs/') && path.endsWith('.md'))) fail('Host 发布白名单缺少入口或手册');
    if (!selected.has('LICENSE')) await copyRegular(hostLicense, join(destination, 'LICENSE'), await lstat(hostLicense));
  }
  for (const rel of selected) {
    if (name === TUI && rel === 'native') continue;
    await copyPayload(context, rel, !HOST_PACKED.includes(rel));
  }
  if (name === TUI) {
    const path = tuiNative(arch);
    let dir = source;
    for (const part of path.split('/').slice(0, -1)) {
      dir = join(dir, part);
      if (!(await present(dir))?.isDirectory()) fail(`${TUI} 缺少 darwin-${arch} 原生模块目录或目录含链接`);
    }
    if (!(await present(join(source, path)))?.isFile()) fail(`${TUI} 缺少 darwin-${arch} 原生模块或模块含链接`);
    await copyPayload(context, path, false);
  }
}

export async function stageHost({ repo, target, arch }) {
  if (!isAbsolute(repo) || !isAbsolute(target) || !Object.hasOwn(MACH_CPU, arch)) fail('无效的构建目录或架构');
  repo = await realpath(repo);
  target = resolve(target);
  const store = join(repo, 'node_modules', '.pnpm');
  if (await realpath(store) !== store || !(await lstat(join(repo, 'host'))).isDirectory()) fail('不是实装的 pnpm 工作区');
  const [frozen, installed] = await Promise.all([readRegular(join(repo, 'pnpm-lock.yaml')), readRegular(join(store, 'lock.yaml'))]);
  if (!frozen.equals(installed)) fail('pnpm 实装快照与锁文件不一致');
  const graphResult = await graph(repo, store, arch);
  verifyGraph(repo, frozen, graphResult.root);
  const instances = layout(graphResult, target);
  // 只有成功创建本次独占的目录后才允许清理；不能覆盖或删除已有目标。
  await mkdir(target);
  try {
    await copyPackage(graphResult.root, target, arch, join(repo, 'LICENSE'));
    for (const { pkg, path } of instances) await copyPackage(pkg, path, arch);
  } catch (error) {
    await rm(target, { recursive: true, force: true });
    throw error;
  }
}
