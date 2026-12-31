import { realpath } from 'node:fs/promises';
import { homedir, userInfo } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import type { SessionManager } from '@earendil-works/pi-coding-agent';
import { fileReferencePath, type FileReference } from '@pi-air/protocol/session';
import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import remarkRehype from 'remark-rehype';
import { unified } from 'unified';
import { LEGACY_WORKER_ENV, LEGACY_WORKER_ENV_MARKER } from '../../daemon/worker-env-notice.js';
import type { TimelineRuntime } from '../timeline/runtime.js';
import type { ResolvedFile } from './reader.js';
import { FileAccessError } from './safe-open.js';

// 与聊天正文的 react-markdown 使用同一解析链。按原文位置定位，链接标签、重复文件名都不参与匹配。
const markdown = unified().use(remarkParse).use(remarkGfm).use(remarkRehype).freeze();

function referenceTarget(text: string, offset: number): string | null {
  if (text[offset] !== '[') return null;
  const tree = markdown.runSync(markdown.parse(text));
  const nodes = [...tree.children];
  while (nodes.length) {
    const node = nodes.pop()!;
    if (node.type !== 'element') continue;
    if (node.tagName === 'a' && node.position?.start.offset === offset) {
      const href = node.properties.href;
      return typeof href === 'string' ? fileReferencePath(href) : null;
    }
    for (const child of node.children) nodes.push(child);
  }
  return null;
}

export type PrivateRoots = { agentDir: string; dataRoot: string };

/** Daemon 不继承 Worker 的环境配置。显式引用与链接目标都要检查，兼顾大小写不敏感的卷。 */
export function assertPublicSource(path: string, roots: PrivateRoots): void {
  const parent = dirname(resolve(path)).toLowerCase();
  const name = basename(path).toLowerCase();
  if (basename(parent) === '.ssh' && /^id_/u.test(name) && !name.endsWith('.pub')) throw new FileAccessError('permission_denied');
  const userFile = ['auth.json', 'models.json', 'provider-manager.json', 'settings.json'].includes(name);
  const hostFile = ['identity.json', 'state.json', 'settings.json', LEGACY_WORKER_ENV, LEGACY_WORKER_ENV_MARKER].includes(name) ||
    /^state\.(?:before-apfs-|rebind-).+\.json$/u.test(name);
  if (!userFile && !hostFile) return;
  // 只比较路径，不打开其他产品的配置。隔离 HOME 也不能使账户目录中的凭据变成可交付文件。
  const users = [roots.agentDir];
  const stores = [roots.dataRoot];
  for (const home of new Set([homedir(), userInfo().homedir])) {
    users.push(join(home, '.pi-air', 'agent'), join(home, '.pi', 'agent'));
    stores.push(join(home, '.pi-air', 'host'), join(home, '.pi-deck'));
  }
  const matches = (dir: string) => resolve(dir).toLowerCase() === parent;
  if ((userFile && users.some(matches)) || (hostFile && stores.some(matches))) throw new FileAccessError('permission_denied');
}

export async function resolveFileReference(timeline: TimelineRuntime, manager: SessionManager, reference: FileReference,
  roots: PrivateRoots): Promise<ResolvedFile | null> {
  const event = timeline.recover(manager).find(item => item.event_id === reference.event_id);
  if (event?.kind !== 'assistant') return null;
  const block = event.blocks[reference.block_index];
  if (block?.type !== 'text') return null;
  const path = referenceTarget(block.text, reference.offset);
  if (!path) return null;
  // 先解析 macOS /tmp 等路径别名，再交给 reader 按规范路径执行普通文件和身份校验。
  const requested = resolve(manager.getCwd(), path);
  assertPublicSource(requested, roots);
  const sourcePath = await realpath(requested).catch((error: NodeJS.ErrnoException) => {
    throw new FileAccessError(error.code === 'EACCES' || error.code === 'EPERM' ? 'permission_denied' : 'not_available');
  });
  assertPublicSource(sourcePath, roots);
  if (sourcePath === requested) return { sourcePath };
  // 引用自身含链接时，规范路径仍在并不能证明引用没有被改指。
  return { sourcePath, recheck: async () => {
    if (await realpath(requested).catch(() => null) !== sourcePath) throw new FileAccessError('file_changed');
  } };
}
