import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { worktreeIdSchema } from '@pi-air/protocol/control';
import { OWNERSHIP_MARKER_FILENAME, parseWorktreePorcelain } from '@yefengr/pi-worktree/core';
import { AirError, type Project, type Workspace } from './store-types.js';
import { PRODUCT_PATH } from './environment.js';
import { gitEnvironment } from './worktree-git-runner.js';

const GIT_TIMEOUT_MS = 1000;
const MAX_GIT_BYTES = 512 * 1024;
const MAX_MARKER_BYTES = 4096;
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const unavailable = () => new AirError('worktree_unavailable');

export function checkProjectDirectory(project: Project): void {
  const stat = lstatSync(project.cwd, { bigint: true });
  if (!stat.isDirectory() || realpathSync.native(project.cwd) !== project.cwd || String(stat.ino) !== project.ino ||
      (project.persistentIdentity ? String(stat.birthtimeNs) !== project.persistentIdentity.birthtimeNs : String(stat.dev) !== project.dev)) {
    throw unavailable();
  }
}

export function worktreeIdentity(root: string, createdAt: string): string {
  try {
    const stat = lstatSync(root, { bigint: true });
    if (!stat.isDirectory() || realpathSync.native(root) !== root) throw unavailable();
    // macOS 重挂载可能改变 dev；根目录身份不随会话的执行子目录或 HEAD 改变。
    const identity = [basename(root), String(stat.ino), String(stat.birthtimeNs), createdAt];
    return createHash('sha256').update(JSON.stringify(identity)).digest('hex');
  } catch { throw unavailable(); }
}

export function directoryMissing(root: string): boolean {
  const parent = dirname(root);
  if (realpathSync.native(parent) !== parent || !lstatSync(parent).isDirectory()) return false;
  try { lstatSync(root); return false; }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT'; }
}

export function checkMarkerPath(common: string, gitDir: string): void {
  if (dirname(realpathSync.native(gitDir)) !== join(common, 'worktrees')) throw unavailable();
  const stat = lstatSync(join(gitDir, OWNERSHIP_MARKER_FILENAME), { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.size > MAX_MARKER_BYTES)) throw unavailable();
}

export function markerTime(gitDir: string): string {
  const file = openSync(join(gitDir, OWNERSHIP_MARKER_FILENAME), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(file);
    if (!stat.isFile() || stat.size > MAX_MARKER_BYTES) throw unavailable();
    const marker = JSON.parse(readFileSync(file, 'utf8'));
    if (marker?.schemaVersion !== 1 || typeof marker.createdAt !== 'string' || !ISO_TIMESTAMP.test(marker.createdAt) ||
        Number.isNaN(Date.parse(marker.createdAt))) throw unavailable();
    return marker.createdAt;
  } finally { closeSync(file); }
}

export const DIRECTORY_ARGS = ['rev-parse', '--show-toplevel', '--path-format=absolute', '--git-common-dir', '--absolute-git-dir'];

export function repositoryPaths(output: string) {
  const parts = output.split('\n');
  if (parts.length !== 4 || parts.pop() !== '' || !parts.every(isAbsolute)) throw unavailable();
  const [root, common, gitDir] = parts.map((part) => realpathSync.native(part));
  return { root, common, gitDir };
}

export function linkedDirectory(root: string, common: string, output: string): string {
  const target = repositoryPaths(output);
  if (target.root !== root || target.common !== common || dirname(target.gitDir) !== join(common, 'worktrees')) throw unavailable();
  return target.gitDir;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', timeout: GIT_TIMEOUT_MS, killSignal: 'SIGKILL',
    maxBuffer: MAX_GIT_BYTES, stdio: ['ignore', 'pipe', 'ignore'], env: gitEnvironment({ PATH: PRODUCT_PATH }) });
}

/** 只核验已关联但不可用的目标。单次列表缺项、挂载点丢失或标记变化都不能证明移除。 */
export function worktreeGone(project: Project, workspace: Workspace): boolean {
  if (workspace.kind !== 'worktree' || !workspace.worktreeId || !worktreeIdSchema.safeParse(workspace.worktreeId).success) return false;
  try {
    checkProjectDirectory(project);
    const { root } = workspace;
    const output = git(project.cwd, 'worktree', 'list', '--porcelain', '-z');
    const records = parseWorktreePorcelain(output);
    if (!output.endsWith('\0\0') || !records.length || records[0].bare || records[0].path === root) return false;
    // git worktree move 会让旧路径和旧登记同时消失，但目录身份仍在本仓的另一条登记上。
    if (workspace.cwd === root && records.some(({ path }) => {
      if (path === root) return false;
      const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
      return stat && String(stat.ino) === workspace.ino && String(stat.birthtimeNs) === workspace.birthtimeNs;
    })) return false;
    const record = records.find((entry) => entry.path === root);
    if (!record) return directoryMissing(root);
    if (record.bare || record.prunable || workspace.cwd !== root) return false;
    // 原地换标记不能当成新建；只持有子目录身份时也不能推断根目录已更换。
    const stat = lstatSync(root, { bigint: true });
    if (String(stat.ino) === workspace.ino && String(stat.birthtimeNs) === workspace.birthtimeNs) return false;
    const { common } = repositoryPaths(git(project.cwd, ...DIRECTORY_ARGS));
    const gitDir = linkedDirectory(root, common, git(root, ...DIRECTORY_ARGS));
    return worktreeIdentity(root, markerTime(gitDir)) !== workspace.worktreeId;
  } catch { return false; }
}
