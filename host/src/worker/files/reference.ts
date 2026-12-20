import { realpath } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';
import type { SessionManager } from '@earendil-works/pi-coding-agent';
import { fileReferencePath, type FileReference } from '@pi-deck/protocol/session';
import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import remarkRehype from 'remark-rehype';
import { unified } from 'unified';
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

// Worker 启动时已规范化 agentDir 和数据根；显式引用与链接目标都要检查，不扫描普通文件内容。
function isPrivateSource(path: string): boolean {
  const parent = dirname(path);
  const name = basename(path);
  if (parent === process.env.PI_CODING_AGENT_DIR && ['auth.json', 'models.json', 'provider-manager.json'].includes(name)) return true;
  if (parent === process.env.PI_DECK_DATA_ROOT && ['identity.json', 'state.json'].includes(name)) return true;
  return basename(parent) === '.ssh' && /^id_/u.test(name) && !name.endsWith('.pub');
}

export async function resolveFileReference(timeline: TimelineRuntime, manager: SessionManager, reference: FileReference): Promise<ResolvedFile | null> {
  const event = timeline.recover(manager).find(item => item.event_id === reference.event_id);
  if (event?.kind !== 'assistant') return null;
  const block = event.blocks[reference.block_index];
  if (block?.type !== 'text') return null;
  const path = referenceTarget(block.text, reference.offset);
  if (!path) return null;
  // 先解析 macOS /tmp 等路径别名，再交给 reader 按规范路径执行普通文件和身份校验。
  const requested = resolve(manager.getCwd(), path);
  if (isPrivateSource(requested)) throw new FileAccessError('permission_denied');
  const sourcePath = await realpath(requested).catch((error: NodeJS.ErrnoException) => {
    throw new FileAccessError(error.code === 'EACCES' || error.code === 'EPERM' ? 'permission_denied' : 'not_available');
  });
  if (isPrivateSource(sourcePath)) throw new FileAccessError('permission_denied');
  return { sourcePath };
}
