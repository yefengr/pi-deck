import { realpathSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { currentUid, lstatOrNull, prepareInitRoot } from './store-files.js';
import { ROOT_MODE, AirError } from './store-types.js';
import { canonicalizeDirectory } from './supervisor-paths.js';

type AirPaths = { root: string; agentDir: string; productRoot?: string | undefined };
type PathOptions = { dataDir?: string | undefined; agentDir?: string | undefined; service?: boolean | undefined };
const PATH_ERROR = 'invalid_air_paths';
const SERVICE_ERROR = 'invalid_service_scope';

export function defaultAirPaths(home: string): AirPaths & { productRoot: string } {
  return atProductRoot(join(home, '.pi-air'));
}

function atProductRoot(productRoot: string): AirPaths & { productRoot: string } {
  return { productRoot, root: join(productRoot, 'host'), agentDir: join(productRoot, 'agent') };
}

function legacyRoots(home: string): string[] {
  return [join(home, '.pi-deck'), join(home, '.pi', 'agent'), join(home, '.pi', 'worktrees')];
}

function checkedPath(path: string, code: string): string {
  if (!path || path.includes('\0')) throw new AirError(code);
  return resolve(path);
}

function overlaps(left: string, right: string): boolean {
  // 对尚不存在的路径也防住 macOS 大小写不敏感的卷。
  const normalize = (path: string) => process.platform === 'darwin' ? path.normalize('NFD').toLowerCase() : path;
  const a = normalize(left);
  const b = normalize(right);
  const contains = (rel: string) => !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`);
  return contains(relative(a, b)) || contains(relative(b, a));
}

function directoryStat(path: string, code: string) {
  try { return lstatOrNull(path); } catch { throw new AirError(code); }
}

/** 复用缺失尾部的规范化；额外拒绝悬空链接，避免把它当作可安全创建的目录。 */
function canonicalPath(path: string, code: string): string {
  const canonical = canonicalizeDirectory(path, code);
  let ancestor = canonical;
  for (;;) {
    const stats = directoryStat(ancestor, code);
    if (stats) {
      if (!stats.isDirectory() || stats.isSymbolicLink()) throw new AirError(code);
      let native: string;
      try { native = realpathSync.native(ancestor); } catch { throw new AirError(code); }
      return resolve(native, relative(ancestor, canonical));
    }
    const parent = dirname(ancestor);
    if (parent === ancestor) throw new AirError(code);
    ancestor = parent;
  }
}

function assertRealDirectory(path: string, code: string): void {
  if (canonicalPath(path, code) !== path) throw new AirError(code);
}

function assertOwnedDirectory(path: string, uid: number, code: string, options: { required?: boolean; private?: boolean } = {}): void {
  const stats = directoryStat(path, code);
  if (!stats && !options.required) return;
  if (!stats?.isDirectory() || stats.isSymbolicLink() || stats.uid !== uid ||
      (options.private ? (stats.mode & 0o7777) !== ROOT_MODE : (stats.mode & 0o022) !== 0)) throw new AirError(code);
}

function assertOutsideRoots(paths: readonly string[], roots: readonly string[], code: string): void {
  for (const root of new Set(roots)) {
    if (paths.some((path) => overlaps(path, root))) throw new AirError(code);
    const canonical = canonicalPath(root, code);
    if (canonical !== root && paths.some((path) => overlaps(path, canonical))) throw new AirError(code);
  }
}

function airDirectories(paths: AirPaths): [string, string, string] {
  return [paths.root, paths.agentDir, join(dirname(paths.agentDir), 'worktrees')];
}

function assertAirDirectories(paths: AirPaths, uid: number, code: string): void {
  const [root, agentDir, worktrees] = airDirectories(paths);
  if (overlaps(root, agentDir) || overlaps(root, worktrees) || overlaps(agentDir, worktrees)) throw new AirError(code);
  // 目标必须使用规范路径，因此原始路径互斥后，规范路径也必然互斥。
  for (const path of [root, agentDir, worktrees]) assertRealDirectory(path, code);
  assertOwnedDirectory(root, uid, code, { private: true });
  assertOwnedDirectory(agentDir, uid, code);
  assertOwnedDirectory(worktrees, uid, code);
  const product = paths.productRoot;
  if (product !== undefined) {
    if (root !== join(product, 'host') || agentDir !== join(product, 'agent')) throw new AirError(code);
    assertOwnedDirectory(product, uid, code, { private: true });
  }
  for (const parent of new Set(product !== undefined ? [dirname(product)] : [dirname(root), dirname(agentDir)])) {
    assertRealDirectory(parent, code);
    assertOwnedDirectory(parent, uid, code, { required: true });
  }
}

function samePair(a: AirPaths, b: AirPaths): boolean {
  return a.root === b.root && a.agentDir === b.agentDir;
}

/** service 命令和 LaunchAgent 管理器使用同一组目录及隔离校验。 */
export function assertServiceAirPaths(paths: AirPaths, home: string, uid: number): boolean {
  const formal = defaultAirPaths(home);
  const isolated = !samePair(paths, formal);
  const targets = isolated ? paths : formal;
  const code = SERVICE_ERROR;
  if (dirname(paths.agentDir) === home) throw new AirError(code);
  assertAirDirectories(targets, uid, code);
  const forbidden = legacyRoots(home);
  if (isolated) forbidden.push(formal.productRoot);
  assertOutsideRoots([...airDirectories(targets), ...(isolated ? [] : [formal.productRoot])], forbidden, code);
  return isolated;
}

function resolveServicePaths(input: PathOptions, accountHome: string): AirPaths {
  const formal = defaultAirPaths(accountHome);
  if ((input.dataDir === undefined) !== (input.agentDir === undefined)) throw new AirError(SERVICE_ERROR);
  const paths = input.dataDir === undefined ? formal : {
    root: checkedPath(input.dataDir, SERVICE_ERROR), agentDir: checkedPath(input.agentDir!, SERVICE_ERROR),
  };
  const { PI_AIR_HOME: product, PI_AIR_AGENT_DIR: agent } = process.env;
  if ((product !== undefined && !samePair(paths, atProductRoot(checkedPath(product, SERVICE_ERROR)))) ||
      (agent !== undefined && checkedPath(agent, SERVICE_ERROR) !== paths.agentDir)) throw new AirError(SERVICE_ERROR);
  assertServiceAirPaths(paths, accountHome, currentUid());
  return paths;
}

export function resolveAirPaths(input: PathOptions): AirPaths {
  const code = input.service ? SERVICE_ERROR : PATH_ERROR;
  const accountHome = canonicalPath(checkedPath(userInfo().homedir, code), code);
  if (input.service) return resolveServicePaths(input, accountHome);
  const home = canonicalPath(checkedPath(homedir() || accountHome, code), code);
  const { PI_AIR_HOME: product, PI_AIR_AGENT_DIR: agent } = process.env;
  const selectedAgent = input.agentDir ?? agent;
  if ((input.dataDir === undefined) !== (selectedAgent === undefined)) throw new AirError(code);
  const paths: AirPaths = input.dataDir === undefined
    ? product === undefined ? defaultAirPaths(home) : atProductRoot(checkedPath(product, code))
    : {
      root: checkedPath(input.dataDir, code), agentDir: checkedPath(selectedAgent!, code),
    };

  // 隔离 LaunchAgent 运行时 HOME 就是 Store；其旁边另有显式 agent，不能把 Store 当成真实账户目录。
  const isolatedHome = input.dataDir !== undefined && paths.root === home && home !== accountHome;
  if (isolatedHome && [...legacyRoots(home), defaultAirPaths(home).productRoot].some((path) => directoryStat(path, code))) {
    throw new AirError(code);
  }
  const uid = currentUid();
  const targets = [...airDirectories(paths), ...(paths.productRoot !== undefined ? [paths.productRoot] : [])];
  for (const base of new Set(isolatedHome ? [accountHome] : [accountHome, home])) {
    const formal = defaultAirPaths(base);
    const forbidden = legacyRoots(base);
    if (!samePair(paths, formal)) forbidden.push(formal.productRoot);
    else if (paths.productRoot === undefined) {
      assertOwnedDirectory(formal.productRoot, uid, code, { required: true, private: true });
    }
    if (dirname(paths.agentDir) === base) throw new AirError(code);
    assertOutsideRoots(targets, forbidden, code);
  }
  assertAirDirectories(paths, uid, code);
  return paths;
}

/** 产品根由 Air 单层创建；Store 与 Pi profile 仍由各自的拥有者创建。 */
export function prepareAirPaths(paths: AirPaths): void {
  assertAirDirectories(paths, currentUid(), PATH_ERROR);
  if (paths.productRoot !== undefined) prepareInitRoot(paths.productRoot);
}
