import { execFileSync } from 'node:child_process';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { uuidSchema } from '@pi-air/protocol/outer';
import { PRODUCT_PATH } from './environment.js';
import { sanitizeDisplayName } from './display-name.js';
import { type PersistentIdentities, samePersistentIdentity } from './filesystem-identity.js';
import { AirError, type Project, type State, type Workspace } from './store-types.js';
import { canonicalizeSessionFile, readDirectoryIdentity } from './supervisor-paths.js';
import { firstLine } from './session-header.js';
import { worktreeIdentity } from './worktree-git.js';

const GIT_TIMEOUT_MS = 1000;
const MAX_GIT_BYTES = 512 * 1024;
const MAX_MARKER_BYTES = 4096;
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const unavailable = () => new AirError('project_unavailable');

export function contains(root: string, path: string): boolean {
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`);
}

function git(cwd: string, ...args: string[]): string {
  // 不继承启动 Host 的 GIT_DIR / GIT_WORK_TREE；Git 仅用于只读归属核验。
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', timeout: GIT_TIMEOUT_MS, killSignal: 'SIGKILL',
    maxBuffer: MAX_GIT_BYTES, stdio: ['ignore', 'pipe', 'ignore'], env: { PATH: PRODUCT_PATH, GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' } });
}

function repository(cwd: string) {
  const paths = git(cwd, 'rev-parse', '--show-toplevel', '--path-format=absolute', '--git-common-dir', '--absolute-git-dir').split('\n');
  if (paths.length !== 4 || paths.pop() !== '' || !paths.every(isAbsolute)) throw unavailable();
  const [root, common, gitDir] = paths.map((value) => realpathSync.native(value));
  if (!contains(root, cwd)) throw unavailable();
  return { root, common, gitDir };
}

function checkOwnership(gitDir: string): string {
  const path = join(gitDir, 'pi-worktree-manager.json');
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.size > MAX_MARKER_BYTES) throw unavailable();
  const marker = JSON.parse(readFileSync(path, 'utf8'));
  if (marker?.schemaVersion !== 1 || typeof marker.createdAt !== 'string' || !ISO_TIMESTAMP.test(marker.createdAt) ||
      Number.isNaN(Date.parse(marker.createdAt))) throw unavailable();
  return marker.createdAt;
}

/** 项目授权目录不是仓库根，原生会话的执行目录也不一定是工作树根。 */
export function authorizeWorkspace(project: Project, cwd: string, sessionsRoot: string, identities: PersistentIdentities,
  expected?: Workspace, removal = false): Workspace {
  try {
    const { path, dev, ino } = readDirectoryIdentity(cwd, 'project_unavailable');
    if (path !== cwd) throw unavailable();
    const target = repository(cwd);
    if (target.common !== repository(project.cwd).common) throw unavailable();
    const registrations = git(project.cwd, 'worktree', 'list', '--porcelain', '-z').split('\0\0');
    const registered = registrations.find((entry) => entry.split('\0', 1)[0] === `worktree ${target.root}`);
    if (!registered || /\0(?:bare|prunable)(?: |\0|$)/.test(registered)) throw unavailable();
    if (expected?.removed) throw unavailable();
    const kind = target.gitDir === target.common ? 'main' : 'worktree';
    let worktreeId: string | undefined;
    if (kind === 'main') {
      if (removal || registered !== registrations[0]) throw unavailable();
    } else {
      const managed = realpathSync.native(join(dirname(dirname(sessionsRoot)), 'worktrees'));
      if (registered === registrations[0] || managed === target.root || !contains(managed, target.root) ||
          dirname(target.gitDir) !== join(target.common, 'worktrees') || (removal && cwd !== target.root)) throw unavailable();
      const createdAt = checkOwnership(target.gitDir);
      worktreeId = worktreeIdentity(target.root, createdAt);
      if (expected?.worktreeId && worktreeId !== expected.worktreeId) throw unavailable();
    }
    const birthtimeNs = String(lstatSync(cwd, { bigint: true }).birthtimeNs);
    const persistentIdentity = identities.read(cwd, `${dev}:${ino}`, 'directory', 'project_unavailable');
    if (expected && (expected.kind !== kind || expected.cwd !== cwd || expected.root !== target.root ||
        expected.ino !== ino || expected.birthtimeNs !== birthtimeNs ||
        (expected.persistentIdentity ? !samePersistentIdentity(expected.persistentIdentity, persistentIdentity) : expected.dev !== dev))) throw unavailable();
    return { kind, root: target.root, cwd, dev, ino, birthtimeNs, ...(persistentIdentity ? { persistentIdentity } : {}),
      ...(worktreeId ? { worktreeId } : {}) };
  } catch { throw unavailable(); }
}

// 子目录只决定执行位置。工作树即使已清理，也保留登记时的根目录名和身份。
export function workspaceDisplayName({ kind, root, cwd }: Workspace): string {
  return sanitizeDisplayName(basename(kind === 'worktree' ? root : cwd)) ?? 'Workspace';
}

export function workspaceSummary(workspace: Workspace) {
  const summary = { kind: workspace.kind, name: workspaceDisplayName(workspace),
    ...(workspace.worktreeId ? { worktree_id: workspace.worktreeId } : {}),
    ...(workspace.cleanupError ? { cleanup_error: true } : {}),
    ...(workspace.branchStatus ? { branch_status: workspace.branchStatus } : {}) };
  if (workspace.removed) return { ...summary, available: false, removed: true };
  // 列表仅做轻量身份检查。真正进入时再次核 Git 登记、标记和持久身份。
  try {
    const stat = lstatSync(workspace.cwd, { bigint: true });
    return { ...summary, available: stat.isDirectory() && realpathSync.native(workspace.cwd) === workspace.cwd &&
      String(stat.ino) === workspace.ino && String(stat.birthtimeNs) === workspace.birthtimeNs &&
      (workspace.persistentIdentity !== undefined || String(stat.dev) === workspace.dev) };
  } catch { return { ...summary, available: false }; }
}

export function assertNotRemoving(state: Readonly<State>, cwd: string): void {
  if (state.slots.some(({ workspaceLease: lease }) => lease?.action === 'remove' && contains(lease.workspace.root, cwd))) {
    throw new AirError('request_conflict');
  }
}

/** 禁止用 SDK open 探测：它可能重写空文件或迁移旧格式。 */
export function readWorkspaceSession(path: string, root: string) {
  const file = canonicalizeSessionFile(path, root, 'stale');
  if (file.path !== path || !file.identity) throw new AirError('stale');
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile() || file.identity !== `${stat.dev}:${stat.ino}`) throw new AirError('stale');
    const line = firstLine(fd, stat.size);
    if (!line) throw new AirError('stale');
    const header = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(line));
    if (header?.type !== 'session' || !uuidSchema.safeParse(header.id).success || typeof header.cwd !== 'string' || !isAbsolute(header.cwd)) {
      throw new AirError('stale');
    }
    return { sessionId: header.id as string, cwd: realpathSync.native(header.cwd), parent: header.parentSession as unknown,
      sessionPath: path, fileIdentity: file.identity, birthtimeNs: String(stat.birthtimeNs) };
  } finally { closeSync(fd); }
}
