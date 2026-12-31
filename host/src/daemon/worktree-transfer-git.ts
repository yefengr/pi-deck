import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { join, relative } from 'node:path';
import { promisify } from 'node:util';
import type { Project, Workspace } from './store-types.js';
import { DIRECTORY_ARGS, repositoryPaths } from './worktree-git-identity.js';
import { gitEnvironment } from './worktree-git-runner.js';
import { checkTrust, directoryId, FileSite, type Image, MAX_BATCH, requireSafe, selectionKey } from './worktree-transfer-files.js';

const run = promisify(execFile);
const attrs = ['filter', 'working-tree-encoding', 'ident', 'text', 'eol', 'crlf'];
type Blob = { mode: string; oid: string };
export type Selection = { path: string; source: FileSite; original: Image; blob?: Blob };
export type Destination = Selection & { target: FileSite; baseline?: Image };

function objectId(bytes: Buffer, head: string) {
  return createHash(head.length === 40 ? 'sha1' : 'sha256').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
}

function records(raw: string) {
  if (!raw) return [];
  requireSafe(raw.endsWith('\0'));
  return raw.slice(0, -1).split('\0');
}

/** 只读取选中的索引项和 HEAD；不刷新索引、不运行 clean/smudge，也不要求整个仓库干净。 */
export class TransferGit {
  private constructor(private readonly env: NodeJS.ProcessEnv, private readonly signal: AbortSignal,
    readonly root: string, readonly common: string, readonly head: string, readonly branch: string,
    private readonly paths: string[], private readonly index: string, private readonly added: string[],
    private readonly projectDir: string) {}

  private static async git(env: NodeJS.ProcessEnv, signal: AbortSignal, cwd: string, ...args: string[]) {
    const { stdout } = await run('git', ['--literal-pathspecs', ...args], {
      cwd, env: { ...gitEnvironment(env), GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1' }, signal,
      timeout: 5000, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024, encoding: 'utf8',
    });
    return stdout;
  }

  private static async repository(env: NodeJS.ProcessEnv, signal: AbortSignal, cwd: string) {
    const output = await this.git(env, signal, cwd, ...DIRECTORY_ARGS, 'HEAD', '--symbolic-full-name', 'HEAD');
    const lines = output.split('\n');
    requireSafe(lines.length === 6 && !lines[5] && /^[a-f0-9]{40}([a-f0-9]{24})?$/.test(lines[3]));
    return { ...repositoryPaths(lines.slice(0, 3).join('\n') + '\n'), head: lines[3], branch: lines[4] };
  }

  static async prepare(env: NodeJS.ProcessEnv, signal: AbortSignal, project: Project, workspace: Workspace, files: string[]) {
    requireSafe(workspace.kind === 'main' && workspace.cwd === project.cwd && files.length && files.length <= 32);
    const { root, common, gitDir, head, branch } = await this.repository(env, signal, project.cwd);
    requireSafe(gitDir === common && root === workspace.root && new Set(files.map(selectionKey)).size === files.length);
    const paths = files.map(file => join(relative(root, project.cwd), file));
    paths.forEach(selectionKey);
    const sites = paths.map(path => new FileSite(root, path));
    for (const site of sites) site.exists();
    const tree = await this.git(env, signal, root, 'ls-tree', '-rz', head, '--', ...paths);
    const blobs = new Map<string, Blob>();
    let index = '';
    for (const item of records(tree)) {
      const match = /^(100644|100755) blob ([a-f0-9]+)\t(.+)$/.exec(item);
      requireSafe(match && paths.includes(match[3]));
      const [, mode, oid, path] = match;
      blobs.set(path, { mode, oid });
      index += `H ${mode} ${oid} 0\t${path}\0`;
    }
    const git = new TransferGit(env, signal, root, common, head, branch, paths, index, paths.filter(path => !blobs.has(path)), project.cwd);
    const config = await git.check(root, branch);
    const untracked = new Set(records(await this.git(env, signal, root, 'ls-files', '-zo', '--exclude-standard', '--', ...paths)));
    const deleted = untracked.size ? await git.deletedObjects() : new Set<string>();
    let total = 0;
    const selected = sites.map((source, i): Selection => {
      const original = source.read();
      const blob = blobs.get(paths[i]);
      requireSafe(original && (total += original.bytes.length) <= MAX_BATCH);
      requireSafe(!config.input || !original.bytes.includes('\r\n') || original.bytes.includes(0));
      const oid = objectId(original.bytes, head);
      if (blob) requireSafe(oid !== blob.oid || Boolean(original.mode & 0o100) !== (blob.mode === '100755'));
      else requireSafe(untracked.has(paths[i]) && !deleted.has(oid));
      return { path: files[i], source, original, blob };
    });
    return { git, selected };
  }

  // 未暂存的原样改名通常表现为 D + ??；不能把其中的新端误当作独立新增。
  private async deletedObjects() {
    const git = (...args: string[]) => TransferGit.git(this.env, this.signal, this.root, ...args);
    const [missing, staged] = await Promise.all([git('ls-files', '-zd', '--format=%(objectname)'),
      git('diff-index', '--cached', '--no-renames', '--diff-filter=D', '--no-abbrev', '--raw', '-z', this.head)]);
    return new Set([...records(missing),
      ...records(staged).filter((_, i) => i % 2 === 0).map(row => row.split(' ')[2])]);
  }

  private async checkIgnored(root: string) {
    if (!this.added.length) return;
    // check-ignore 不支持 --literal-pathspecs；它逐项接收文件名，冒号前缀已由 selectionKey 拒绝。
    try {
      await run('git', ['check-ignore', '--no-index', '--', ...this.added], { cwd: root, env: gitEnvironment(this.env),
        signal: this.signal, timeout: 5000, killSignal: 'SIGKILL', maxBuffer: 128 * 1024 });
    } catch (error) {
      if ((error as { code?: number }).code === 1) return;
      throw error;
    }
    requireSafe(false);
  }

  async check(root: string, branch: string) {
    const git = (...args: string[]) => TransferGit.git(this.env, this.signal, root, ...args);
    const [repo, index, attributes, autocrlf] = await Promise.all([
      TransferGit.repository(this.env, this.signal, root), git('ls-files', '-zv', '--stage', '--', ...this.paths),
      git('check-attr', '-z', ...attrs, '--', ...this.paths), git('config', '--default', 'false', '--get', 'core.autocrlf'),
      this.checkIgnored(root),
    ]);
    requireSafe(repo.root === root && repo.common === this.common && repo.head === this.head && repo.branch === branch &&
      (root !== this.root || repo.gitDir === this.common) && index === this.index && /^(false|input)$/i.test(autocrlf.trim()));
    const absolute = this.paths.map(path => join(root, path));
    checkTrust(root, absolute);
    // 两端均按仓库相对位置核对项目及所有中间祖先；未检出的新增目录会在写入后再查。
    let dir = root;
    for (const part of relative(this.root, this.projectDir).split('/').filter(Boolean)) {
      dir = join(dir, part);
      if (!lstatSync(dir, { throwIfNoEntry: false })) break;
      directoryId(dir);
      checkTrust(dir, absolute);
    }
    const entries = records(attributes);
    requireSafe(entries.length === this.paths.length * attrs.length * 3);
    for (let i = 2; i < entries.length; i += 3) requireSafe(['unspecified', 'unset'].includes(entries[i]));
    return { input: autocrlf.trim().toLowerCase() === 'input' };
  }

  destinations(root: string, selected: Selection[]): Destination[] {
    requireSafe(directoryId(root) !== directoryId(this.root));
    let total = 0;
    return selected.map(item => {
      const target = new FileSite(root, item.source.relative);
      const baseline = target.read();
      // 取实际检出字节和普通权限；setup 即使只改动所选路径权限也不能覆盖。
      if (!item.blob) requireSafe(!baseline);
      else requireSafe(baseline && (total += baseline.bytes.length) <= MAX_BATCH &&
        baseline.mode === ((item.blob.mode === '100755' ? 0o777 : 0o666) & ~process.umask()) &&
        objectId(baseline.bytes, this.head) === item.blob.oid);
      return { ...item, target, baseline };
    });
  }
}
