import type { Project, Workspace } from './store-types.js';
import type { GitTree } from './worktree-git.js';
import { directoryId, Replacement, requireSafe, verify } from './worktree-transfer-files.js';
import { TransferGit, type Destination } from './worktree-transfer-git.js';
import { TransferJournal } from './worktree-transfer-journal.js';

type Snapshot = Awaited<ReturnType<typeof TransferGit.prepare>>;
type Batch = { files: Destination[]; journal: TransferJournal; source: Replacement[]; tree: GitTree; workspace: Workspace };

/** 一次工具调用一份现场；Store 操作记录负责防重，私有清单只用于核对，不能驱动重试。 */
export class WorktreeTransfer {
  private snapshot?: Snapshot;
  private batch?: Batch;
  written = false;
  cleaned = false;
  get id() { return this.batch?.journal.id; }

  constructor(readonly paths: string[], private readonly root: string, private readonly request: string,
    private readonly env: NodeJS.ProcessEnv, private readonly signal: AbortSignal,
    private readonly authorize: (target?: Workspace) => { project: Project; main: Workspace }) {}

  async prepare() {
    const { project, main } = this.authorize();
    this.snapshot = await TransferGit.prepare(this.env, this.signal, project, main, this.paths);
    this.authorize();
  }

  private async check(tree: GitTree, workspace: Workspace) {
    const { git } = this.snapshot!;
    requireSafe(tree.head === git.head && tree.branch && tree.id === workspace.worktreeId && workspace.root === tree.root);
    // 异步只读前钉住两个入口；卷、父轮和工作树授权集中在 await 后同一同步批次复核，紧贴写入。
    this.signal.throwIfAborted();
    this.snapshot!.selected[0].source.check();
    requireSafe(directoryId(tree.root) === `${workspace.dev}:${workspace.ino}:${workspace.birthtimeNs}`);
    await Promise.all([git.check(git.root, git.branch), git.check(tree.root, `refs/heads/${tree.branch}`)]);
    return this.authorize(workspace).project;
  }

  async install(tree: GitTree, workspace: Workspace) {
    const project = await this.check(tree, workspace);
    const { git, selected } = this.snapshot!;
    const files = git.destinations(tree.root, selected);
    for (const file of files) verify(file.source.read(), file.original);
    const target = files.map(file => new Replacement(file.target, file.baseline, file.original));
    const source = files.map(file => new Replacement(file.source, file.original, file.baseline));
    const journal = new TransferJournal(this.root, project, this.request, git, tree, files,
      target.map(item => item.name), source.map(item => item.name));
    this.batch = { files, journal, source, tree, workspace };
    for (const [i, item] of target.entries()) {
      this.signal.throwIfAborted();
      journal.save('writing', i, 'writing');
      try { item.apply(); }
      catch (error) {
        journal.save('writing', i, 'restoring');
        item.restore();
        journal.save('writing', i, 'restored');
        throw error;
      }
      journal.save('writing', i, 'written');
    }
    for (const item of target) item.verify();
    for (const item of target) item.release();
    await this.verifyForDelivery('verified');
    this.written = true;
  }

  async verifyForDelivery(phase: 'verified' | 'sending') {
    const { tree, workspace, files, journal } = this.batch!;
    await this.check(tree, workspace);
    for (const file of files) {
      verify(file.source.read(), file.original);
      verify(file.target.read(), file.original, false);
    }
    journal.save(phase);
  }

  rejected() { this.batch!.journal.save('rejected'); }

  async accepted() {
    const { tree, workspace, files, source, journal } = this.batch!;
    journal.backup(files);
    await this.check(tree, workspace);
    for (const file of files) {
      verify(file.source.read(), file.original);
      // 从接收时刻起，子会话可原地编辑或原子换稿。只确认普通文件仍在，不读取其新内容。
      file.target.exists();
    }
    const started: number[] = [];
    try {
      for (const [i, item] of source.entries()) {
        if (i) await this.check(tree, workspace);
        files[i].target.exists();
        journal.save('cleaning', i, 'cleaning');
        started.push(i);
        item.apply();
        journal.save('cleaning', i, 'cleaned');
      }
      await this.check(tree, workspace);
      for (const [i, item] of source.entries()) {
        files[i].target.exists();
        item.verify();
      }
      journal.save('complete');
    } catch (error) {
      for (const i of started.reverse()) {
        try {
          journal.save('restoring', i, 'restoring');
          source[i].restore();
          journal.save('restoring', i, 'restored');
        } catch { /* 逐份尝试；不覆盖并发内容，清单和备份留给本机核对。 */ }
      }
      throw error;
    }
    for (const item of source) item.release();
    journal.release();
    this.cleaned = true;
  }
}
