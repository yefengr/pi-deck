import { lstatSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { fileAccess } from './file-access.js';
import { AttachmentSourceResolver } from '../worker/files/attachment-source.js';
import { FileReaderRuntime, type AuthorizedFile, type FileScope, type FileSource, type ResolvedFile } from '../worker/files/reader.js';
import { assertPublicSource, resolveFileReference, type PrivateRoots } from '../worker/files/reference.js';
import { FileAccessError } from '../worker/files/safe-open.js';
import type { ControlContext } from './control.js';
import { PersistentIdentities } from './filesystem-identity.js';
import type { HistoryAuthorization } from './history-authorization.js';
import { checkResourceScope, ResourceBranch } from './resource-authorization.js';
import { canonicalizeDirectory } from './supervisor-paths.js';
import { assertNotRemoving, authorizeWorkspace, workspaceSummary } from './workspace.js';

const unavailable = () => new FileAccessError('not_available');

/** 读取不取得工作树执行权。首次核实 Git 登记、标记和持久身份；每次交付仍核对根和执行子目录。 */
function pinWorkspace(ctx: ControlContext, auth: HistoryAuthorization): () => void {
  const { project, slot: { workspace } } = auth;
  if (!workspace) return () => {};
  assertNotRemoving(ctx.store.state, workspace.cwd);
  authorizeWorkspace(project, workspace.cwd, ctx.supervisor.sessionsRoot, new PersistentIdentities(), workspace);
  const root = lstatSync(workspace.root, { bigint: true });
  return () => {
    assertNotRemoving(ctx.store.state, workspace.cwd);
    const current = lstatSync(workspace.root, { bigint: true });
    if (!current.isDirectory() || realpathSync.native(workspace.root) !== workspace.root || current.dev !== root.dev ||
        current.ino !== root.ino || current.birthtimeNs !== root.birthtimeNs || !workspaceSummary(workspace).available) throw unavailable();
  };
}

async function resolveSource(ctx: ControlContext, signal: AbortSignal, scope: FileScope, source: FileSource,
  attachments: AttachmentSourceResolver, roots: PrivateRoots): Promise<AuthorizedFile> {
  let checkWorkspace: (() => void) | undefined;
  const branch = new ResourceBranch(ctx, scope, signal, async (manager, timeline, auth): Promise<ResolvedFile & Pick<AuthorizedFile, 'branch'>> => {
    let file: ResolvedFile | null;
    if (source.kind === 'attachment') {
      // 附件原件在受管数据根内；已移除工作树的历史消息仍须按正式绑定和摘要读取。
      file = await attachments.resolve(manager, source.id);
    } else {
      checkWorkspace ??= pinWorkspace(ctx, auth);
      checkWorkspace();
      if (source.kind === 'reference') file = await resolveFileReference(timeline, manager, source.reference, roots);
      else {
        const published = timeline.confirmedPublications(manager).get(source.id);
        file = published ? { sourcePath: published.sourcePath, fileName: published.metadata.file_name,
          byteLength: published.metadata.byte_length } : null;
      }
    }
    if (!file) throw unavailable();
    assertPublicSource(file.sourcePath, roots);
    const { dev, ino, birthtimeNs } = auth.expected!;
    const identity = createHash('sha256').update(JSON.stringify([String(dev), String(ino), String(birthtimeNs),
      auth.slot.sessionPath, auth.project.cwd, auth.project.dev, auth.project.ino, auth.slot.workspace])).digest('hex');
    const branchIds = new Set(manager.getBranch().map(entry => entry.id));
    return { ...file, branch: { identity, leaf: manager.getLeafId(), contains: leaf => branchIds.has(leaf) } };
  });
  try {
    const { value: original } = await branch.read();
    checkWorkspace?.();
    return { ...original, recheck: async () => {
      try {
        await original.recheck?.();
        const { value: current } = await branch.read();
        checkWorkspace?.();
        if (current.sourcePath !== original.sourcePath || current.fileName !== original.fileName ||
            current.byteLength !== original.byteLength || current.sha256 !== original.sha256) throw new FileAccessError('file_changed');
      } catch (error) { throw error instanceof FileAccessError ? error : unavailable(); }
    } };
  } catch (error) { throw error instanceof FileAccessError ? error : unavailable(); }
}

/** 一条 Relay 控制代共享读取器。FileReaderRuntime 的进程账本还覆盖断线后尚未关闭的句柄。 */
export function resourceFiles(ctx: ControlContext, signal: AbortSignal): FileReaderRuntime {
  const roots = { agentDir: canonicalizeDirectory(ctx.agentDir, 'project_unavailable'), dataRoot: ctx.store.root };
  const attachments = new AttachmentSourceResolver(join(roots.dataRoot, 'attachments'));
  return new FileReaderRuntime({
    anchors: fileAccess(ctx).anchors,
    isCurrent: scope => {
      try { checkResourceScope(ctx, scope, signal); return true; } catch { return false; }
    },
    resolve: (scope, source) => resolveSource(ctx, signal, scope, source, attachments, roots),
  });
}
