import { lstatSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import {
  gitBranchSchema, gitObjectIdSchema, worktreeCreateSchema, worktreeSummarySchema, type WorktreeCreate, type WorktreeRemoval,
} from '@pi-deck/protocol/control';
import {
  createWorktree, inspectRemoveWorktree, isStrictlyWithin, listWorktrees, parseWorktreePorcelain, removeWorktree, WorktreeError,
  type CommandRunner, type RemoveWorktreeInspection, type WorktreeRecord,
} from '@yefengr/pi-worktree/core';
import { DeckError, type Project } from './store-types.js';
import {
  checkMarkerPath, checkProjectDirectory, DIRECTORY_ARGS, directoryMissing, linkedDirectory, markerTime, repositoryPaths, worktreeIdentity,
} from './worktree-git-identity.js';
import { gitEnvironment, gitRunner } from './worktree-git-runner.js';

export { worktreeGone, worktreeIdentity } from './worktree-git-identity.js';

export type GitTree = {
  root: string; id: string; name: string; head: string; branch?: string; locked: boolean;
  dirty: boolean; unavailable?: boolean; createdAt: string;
};

const unavailable = () => new DeckError('worktree_unavailable');
const conflict = () => new DeckError('worktree_conflict');

function gitError(error: unknown): DeckError {
  if (error instanceof DeckError) return error;
  if (!(error instanceof WorktreeError)) return unavailable();
  switch (error.stage) {
    case 'hook-approval': return new DeckError('worktree_setup_required');
    case 'before-create': case 'after-create': return new DeckError('worktree_setup_failed');
    case 'validation': case 'git-add': return conflict();
    case 'remove': return new DeckError('worktree_unsafe');
    default: return unavailable();
  }
}

async function readGit(runner: CommandRunner, ...args: string[]): Promise<string> {
  const result = await runner.run('git', args);
  if (result.killed || result.code !== 0) throw unavailable();
  return result.stdout;
}

async function hookId(repoPath: string, runner: CommandRunner): Promise<string | undefined> {
  const path = join(repoPath, '.pi', 'worktree', 'setup.sh');
  try {
    if (!statSync(path, { throwIfNoEntry: false })?.isFile()) return;
    const blob = (await readGit(runner, '-C', repoPath, 'hash-object', '--no-filters', path)).trim();
    return gitObjectIdSchema.safeParse(blob).data;
  } catch { return undefined; } // 无法审查的脚本不给审批 ID，不影响查看或清理已有目标。
}

function checkRoot(agentDir: string): void {
  if (!isAbsolute(agentDir)) throw unavailable();
  const root = join(dirname(agentDir), 'worktrees');
  const stat = lstatSync(root, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) throw unavailable();
}

function checkIdentity(tree: GitTree, gitDir: string): void {
  if (tree.unavailable || markerTime(gitDir) !== tree.createdAt || worktreeIdentity(tree.root, tree.createdAt) !== tree.id) throw unavailable();
}

async function describe(record: WorktreeRecord, runner: CommandRunner, common: string): Promise<GitTree | undefined> {
  const { path: root, branch, head, createdAt } = record;
  const name = basename(root);
  if (!head || !createdAt || !worktreeSummarySchema.shape.name.safeParse(name).success || !gitObjectIdSchema.safeParse(head).success ||
      record.detached === Boolean(branch) || (branch && !gitBranchSchema.safeParse(branch).success)) return;
  let id: string;
  try { id = worktreeIdentity(root, createdAt); } catch { return; }
  const tree = { root, id, name, head, ...(branch ? { branch } : {}), locked: Boolean(record.locked), createdAt };
  try {
    const gitDir = linkedDirectory(root, common, await readGit(runner, '-C', root, ...DIRECTORY_ARGS));
    const status = await readGit(runner, '-C', root, 'status', '--porcelain=v1', '--untracked-files=normal');
    const current = { ...tree, dirty: Boolean(status) };
    checkIdentity(current, gitDir);
    return current;
  } catch { return { ...tree, dirty: false, unavailable: true }; }
}

function removalInput(project: Project, tree: GitTree, deleteBranch: boolean) {
  return { repoPath: project.cwd, currentCwd: project.cwd, worktreePath: tree.root, keepBranch: deleteBranch !== true };
}

function checkInspection(tree: GitTree, expected: RemoveWorktreeInspection): void {
  if (expected.worktreePath !== tree.root || expected.createdAt !== tree.createdAt || expected.head !== tree.head ||
      expected.branch !== tree.branch) throw conflict();
}

export class WorktreeGit {
  constructor(private readonly agentDir: string, private readonly env: NodeJS.ProcessEnv) {}

  private async context(project: Project, signal?: AbortSignal, tree?: GitTree) {
    if (signal?.aborted) throw unavailable();
    checkProjectDirectory(project);
    checkRoot(this.agentDir);
    // 核心构造 setup 环境时会合并 process.env。显式清掉继承项，仅给脚本最小执行环境。
    const cleared = Object.fromEntries(Object.keys(process.env).map((key) => [key, undefined]));
    const env = { ...cleared, ...gitEnvironment(this.env), PI_CODING_AGENT_DIR: this.agentDir };
    const { common, root } = repositoryPaths(await readGit(gitRunner(project.cwd, env, undefined, signal), '-C', project.cwd, ...DIRECTORY_ARGS));
    let gitDir: string;
    const runner = gitRunner(project.cwd, env, {
      signal, checkMarker: (dir) => checkMarkerPath(common, dir),
      beforeWrite: (branch) => {
        checkProjectDirectory(project);
        checkRoot(this.agentDir);
        if (!tree) return;
        if (!branch) checkIdentity(tree, gitDir);
        else if (!directoryMissing(tree.root)) throw unavailable();
      },
    });
    if (project.cwd.trim() !== project.cwd || (root !== project.cwd && !isStrictlyWithin(root, project.cwd))) throw unavailable();
    if (tree) {
      const managed = realpathSync.native(join(dirname(this.agentDir), 'worktrees'));
      if (!isStrictlyWithin(managed, tree.root)) throw unavailable();
      gitDir = linkedDirectory(tree.root, common, await readGit(runner, '-C', tree.root, ...DIRECTORY_ARGS));
      checkIdentity(tree, gitDir);
    }
    return { env, runner, common, signal };
  }

  async list(project: Project): Promise<{ trees: GitTree[]; hook?: string }> {
    try {
      const { runner, env, common } = await this.context(project);
      const { repoPath, worktrees } = await listWorktrees(project.cwd, runner, env);
      const trees: GitTree[] = [];
      for (const record of worktrees) {
        const tree = await describe(record, runner, common);
        if (tree) trees.push(tree);
      }
      const hook = await hookId(repoPath, runner);
      return { trees, ...(hook ? { hook } : {}) };
    } catch (error) { throw gitError(error); }
  }

  async previewTarget(project: Project, id: string, signal: AbortSignal): Promise<Pick<GitTree, 'branch'>> {
    try {
      const { runner, common } = await this.context(project, signal);
      const managed = realpathSync.native(join(dirname(this.agentDir), 'worktrees'));
      // 共用 Git 登记解析器，但不走完整列表的提交时间、脏状态或钩子读取。
      const output = await readGit(runner, '-C', project.cwd, 'worktree', 'list', '--porcelain', '-z');
      if (!output.endsWith('\0\0')) throw unavailable();
      for (const record of parseWorktreePorcelain(output).slice(1)) {
        signal.throwIfAborted();
        const { path: root, branch, head } = record;
        if (record.bare || record.prunable || !isStrictlyWithin(managed, root) || !gitObjectIdSchema.safeParse(head).success ||
            record.detached === Boolean(branch) || (branch && !gitBranchSchema.safeParse(branch).success)) continue;
        try {
          const gitDir = linkedDirectory(root, common, await readGit(runner, '-C', root, ...DIRECTORY_ARGS));
          if (worktreeIdentity(root, markerTime(gitDir)) === id && !signal.aborted) return { branch };
        } catch { /* 无效登记不能作为授权目标。 */ }
      }
      throw unavailable();
    } catch (error) { throw gitError(error); }
  }

  async create(project: Project, input: WorktreeCreate, signal: AbortSignal): Promise<GitTree> {
    try {
      if (!worktreeCreateSchema.safeParse(input).success) throw new DeckError('worktree_unsafe');
      const options = await this.context(project, signal);
      const created = await createWorktree({
        repoPath: project.cwd, name: input.name, mode: input.mode,
        branch: 'branch' in input ? input.branch : undefined,
        baseRef: 'base_ref' in input ? input.base_ref : undefined,
        setupHookApproved: input.setup_hook_blob_id !== undefined, setupHookBlobId: input.setup_hook_blob_id,
      }, options);
      const { worktrees } = await listWorktrees(project.cwd, options.runner, options.env);
      const record = worktrees.find(({ path }) => path === created.worktreePath);
      if (!record || record.head !== created.head || record.branch !== created.branch) throw unavailable();
      const tree = await describe(record, options.runner, options.common);
      if (!tree || tree.unavailable) throw unavailable();
      return tree;
    } catch (error) { throw gitError(error); }
  }

  // 核心不依赖 Host 错误码。拒绝删除时按最新可核验状态细分原因，不解析含路径的异常文本。
  private async removalError(project: Project, tree: GitTree, error: unknown): Promise<DeckError> {
    if (!(error instanceof WorktreeError) || error.stage !== 'remove') return gitError(error);
    try {
      const current = (await this.list(project)).trees.find(({ id }) => id === tree.id);
      if (!current || current.unavailable) return unavailable();
      if (current.locked) return new DeckError('worktree_locked');
      if (current.dirty) return new DeckError('worktree_dirty');
      if (current.head !== tree.head || current.branch !== tree.branch) return conflict();
      return gitError(error);
    } catch { return unavailable(); }
  }

  async inspect(project: Project, tree: GitTree, deleteBranch: boolean): Promise<RemoveWorktreeInspection> {
    try {
      const options = await this.context(project, undefined, tree);
      const expected = await inspectRemoveWorktree(removalInput(project, tree, deleteBranch), options);
      checkInspection(tree, expected);
      return expected;
    } catch (error) { throw await this.removalError(project, tree, error); }
  }

  async remove(project: Project, tree: GitTree, expected: RemoveWorktreeInspection, deleteBranch: boolean,
    signal: AbortSignal): Promise<WorktreeRemoval['branch_status']> {
    try {
      checkInspection(tree, expected);
      const options = await this.context(project, signal, tree);
      let status: WorktreeRemoval['branch_status'];
      try {
        const result = await removeWorktree({ ...removalInput(project, tree, deleteBranch), confirmed: true }, options, expected);
        status = result.branchStatus;
      } catch (error) {
        if (!(error instanceof WorktreeError) || error.stage !== 'branch-remove' || error.removalStatus !== 'removed') throw error;
        status = 'failed';
      }
      if (!directoryMissing(tree.root)) throw unavailable();
      return status;
    } catch (error) { throw await this.removalError(project, tree, error); }
  }
}
