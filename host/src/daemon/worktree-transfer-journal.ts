import { randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { assertRootDir, fsyncDirectory, lstatOrNull, readPrivateFile, resolveExistingRoot, writePrivateFileAtomic } from './store-files.js';
import type { Project, Store } from './store.js';
import type { GitTree } from './worktree-git.js';
import { digest, directoryId, FileSite, image, MAX_FILE, requireSafe, selectionKey } from './worktree-transfer-files.js';
import type { Destination, TransferGit } from './worktree-transfer-git.js';

const directory = 'worktree-transfers';
const manifest = 'manifest.json';
const maxManifest = 256 * 1024;
const maxReports = 64;
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const mode = z.int().min(0).max(0o777);
const temp = z.string().regex(/^\.pi-air-transfer-[a-f0-9-]{36}$/);
const schema = z.strictObject({
  version: z.literal(1), project: z.string(), sourceIdentity: hash, request: z.string(), tree: hash, name: z.string(),
  head: z.string(), sourceBranch: z.string(), targetBranch: z.string(),
  phase: z.enum(['writing', 'verified', 'sending', 'rejected', 'accepted', 'backed-up', 'cleaning', 'restoring', 'complete']),
  files: z.array(z.strictObject({ path: z.string(), repoPath: z.string(), hash, mode, identity: z.string(),
    baseline: z.strictObject({ hash, mode, oid: z.string() }).optional(),
    targetTemp: temp, sourceTemp: temp, step: z.enum(['pending', 'writing', 'written', 'cleaning', 'cleaned', 'restoring', 'restored']),
  })).min(1).max(32),
});
type Manifest = z.infer<typeof schema>;
const reasons: Record<Manifest['phase'], string> = {
  writing: '目标写入未结算，核对检出内容和临时原件', verified: '目标已核验，尚未确认投递',
  sending: '未能确认任务接收结果，先核对会话，勿重投', rejected: '任务未送达，来源未清理',
  accepted: '任务已接收，备份未确认完整', 'backed-up': '任务已接收，核对两端文件、分支、HEAD 和暂存区',
  cleaning: '来源清理中断，核对原件、基线和备份', restoring: '来源恢复未结算，核对并发改动及原件',
  complete: '清理完成标记仍有残留，请核对',
};
const prefix = (project: Project) => `${digest(project.project_id).slice(0, 16)}-`;
const sourceIdentity = (project: Project) => digest(JSON.stringify([project.cwd, directoryId(project.cwd)]));
const backup = (index: number) => `${index}.bin`;
const read = (dir: string, name: string, max = MAX_FILE) => readPrivateFile(dir, name, max, 'io_error', 'io_error');

function privateDir(dir: string, create = false) {
  if (create) {
    mkdirSync(dir, { mode: 0o700 });
    fsyncDirectory(dirname(dir));
  }
  const entry = lstatOrNull(dir);
  requireSafe(entry);
  assertRootDir(entry);
  return directoryId(dir);
}

// 正文仅存于独立私有文件；每次落盘都回读确认，进程退出后不据最后一次步骤标记重放。
export class TransferJournal {
  readonly id: string;
  private readonly dir: string;
  private readonly identity: string;
  private readonly data: Manifest;
  private last?: Buffer;

  constructor(root: string, project: Project, request: string, git: TransferGit, tree: GitTree,
    files: Destination[], targetTemps: string[], sourceTemps: string[]) {
    this.id = prefix(project) + randomUUID();
    this.data = { version: 1, request, project: project.project_id, sourceIdentity: sourceIdentity(project), head: git.head,
      sourceBranch: git.branch, targetBranch: tree.branch!, tree: tree.id, name: tree.name, phase: 'writing',
      files: files.map(({ path, source, original, baseline, blob }, i) => ({ path, repoPath: source.relative,
        hash: original.hash, mode: original.mode, identity: original.identity, step: 'pending',
        baseline: baseline && { hash: baseline.hash, mode: baseline.mode, oid: blob!.oid },
        targetTemp: targetTemps[i], sourceTemp: sourceTemps[i],
      })),
    };
    const parent = join(resolveExistingRoot(root), directory);
    privateDir(parent, !lstatOrNull(parent));
    this.dir = join(parent, this.id);
    this.identity = privateDir(this.dir, true);
    this.save('writing');
  }

  private guard() {
    privateDir(dirname(this.dir));
    requireSafe(privateDir(this.dir) === this.identity);
    if (this.last) requireSafe(read(this.dir, manifest, maxManifest).equals(this.last));
    else requireSafe(!lstatOrNull(join(this.dir, manifest)));
  }

  save(phase: Manifest['phase'], index?: number, step?: Manifest['files'][number]['step']) {
    this.guard();
    this.data.phase = phase;
    if (index !== undefined && step) this.data.files[index].step = step;
    const bytes = Buffer.from(JSON.stringify(schema.parse(this.data)));
    requireSafe(bytes.length <= maxManifest);
    writePrivateFileAtomic(this.dir, manifest, bytes);
    this.last = bytes;
    this.guard();
  }

  backup(files: Destination[]) {
    this.save('accepted');
    for (const [i, file] of files.entries()) {
      this.guard();
      requireSafe(!lstatOrNull(join(this.dir, backup(i))));
      writePrivateFileAtomic(this.dir, backup(i), file.original.bytes);
    }
    for (const [i, file] of files.entries()) requireSafe(read(this.dir, backup(i)).equals(file.original.bytes));
    this.save('backed-up');
  }

  release() {
    requireSafe(this.data.phase === 'complete');
    for (const [i, file] of this.data.files.entries()) {
      this.guard();
      requireSafe(digest(read(this.dir, backup(i))) === file.hash);
      unlinkSync(join(this.dir, backup(i)));
    }
    this.guard();
    requireSafe(readdirSync(this.dir).length === 1);
    unlinkSync(join(this.dir, manifest));
    rmdirSync(this.dir);
    fsyncDirectory(dirname(this.dir));
  }
}

function inspect(root: string | undefined, path: string, stage: string, file: Manifest['files'][number]) {
  if (!root) return '工作树不可确认';
  try {
    const site = new FileSite(root, path);
    const live = site.read();
    const status = !live ? '不存在' : live.hash === file.hash && live.mode === file.mode ? '与原稿一致'
      : live.hash === file.baseline?.hash && live.mode === file.baseline.mode ? '与基线一致' : '内容或权限有变化';
    const dir = join(dirname(site.path), stage);
    if (!lstatOrNull(dir)) return status;
    directoryId(dir);
    const old = image(join(dir, 'old'));
    return `${status}，${old?.hash === file.hash ? '临时原稿仍在' : '临时目录待核对'}`;
  } catch { return '文件或临时原件无法确认'; }
}

/** 仅受管列表可见。目录名先按项目分区，清单中的路径也必须按本次授权重新验证。 */
export function pendingTransfers(store: Store, project: Project, trees: GitTree[]) {
  const reports: Record<string, unknown>[] = [];
  try {
    const parent = join(resolveExistingRoot(store.root), directory);
    if (!lstatOrNull(parent)) return reports;
    privateDir(parent);
    for (const id of readdirSync(parent)) {
      if (!id.startsWith(prefix(project)) || !/^[a-f0-9]{16}-[a-f0-9-]{36}$/.test(id)) continue;
      try {
        const dir = join(parent, id);
        privateDir(dir);
        const data = schema.parse(JSON.parse(read(dir, manifest, maxManifest).toString()));
        requireSafe(data.project === project.project_id && data.sourceIdentity === sourceIdentity(project));
        const registered = store.state.operations.some(op => op.operation === 'create_worktree' && op.requestId === data.request &&
          op.result && 'head' in op.result && op.result.worktree_id === data.tree && op.result.head === data.head &&
          op.result.branch === data.targetBranch);
        const tree = trees.find(item => item.id === data.tree && !item.unavailable);
        const reason = !registered ? '创建操作记录无法确认，请在本机核对' :
          tree && (tree.head !== data.head || tree.branch !== data.targetBranch) ? '目标分支或 HEAD 已改变，请核对' : reasons[data.phase];
        for (const [i, file] of data.files.entries()) {
          selectionKey(file.path);
          selectionKey(file.repoPath);
          let copy = '无可确认备份';
          try { if (digest(read(dir, backup(i))) === file.hash) copy = '备份已核验'; } catch { /* 可能尚未进入清理。 */ }
          reports.push({ batch: id, path: file.path, phase: data.phase, step: file.step, backup: copy,
            source: inspect(project.cwd, file.path, file.sourceTemp, file),
            target: inspect(tree?.root, file.repoPath, file.targetTemp, file),
            reason });
          if (reports.length >= maxReports) return [...reports, { reason: '达到显示上限，请在本机核对其余批次' }];
        }
      } catch { reports.push({ batch: id, reason: '清单或项目身份无法确认，请在本机核对' }); }
      if (reports.length >= maxReports) return [...reports, { reason: '达到显示上限，请在本机核对其余批次' }];
    }
  } catch { reports.push({ reason: '无法核对移交目录，请在本机检查' }); }
  return reports;
}
