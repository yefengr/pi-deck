import { resolve } from 'node:path';
import { statSync } from 'node:fs';
import type { SessionManager, ToolDefinition } from '@earendil-works/pi-coding-agent';
import { PUBLISHED_FILE_TYPE } from '@pi-air/protocol/session';
import { Type } from 'typebox';
import { publicationDataSchema, PUBLISHED_FILE_TOOL_NAME, withPublicationPoster } from './publications.js';
import type { PublicationInspection } from './reader.js';

export const FILE_DELIVERY_GUIDANCE = `Distinguish file delivery from references based on user intent. When the user wants standalone deliverables (such as documents, images, prototypes, archives, or existing files they ask you to send), proactively call publish_file once per file without waiting for a request for file cards. For development within a project, maintaining source files, READMEs or plans, or mentioning files in passing, use Markdown file links instead of publish_file. Do not decide based on the file extension or whether the file was created or modified.`;

const parameters = Type.Object({ path: Type.String({ minLength: 1 }) }, { additionalProperties: false });
export type PublishFileToolOptions = {
  getManager: () => SessionManager | null;
  isCurrent: () => boolean;
  getGeneration: () => number;
  getGroupId: () => string | null;
  /** 仅在共享资源账目中完成 inspection 并关闭句柄后 resolve。 */
  inspect: (absolutePath: string, signal: AbortSignal | undefined) => Promise<PublicationInspection>;
};
export type PublishFileToolDetails = { publication_id: string };
const FAILURE_TEXT = '文件发布失败';
function storedSession(manager: SessionManager, file: string | undefined): boolean {
  try { return manager.isPersisted() && !!file && statSync(file).isFile(); }
  catch { return false; }
}

export function createPublishFileTool(options: PublishFileToolOptions): ToolDefinition<typeof parameters, PublishFileToolDetails> {
  // SDK sequential 是调度约束；此门禁也阻止意外重入或嵌套直接调用。
  let executing = false;
  return {
    name: PUBLISHED_FILE_TOOL_NAME,
    label: '发布文件',
    description: `${FILE_DELIVERY_GUIDANCE} Authorized PWA clients may automatically fetch small supported images. Use an absolute path or a path relative to the current working directory. Regular files outside the project are allowed. Only a reference and an optional thumbnail are saved, not a copy of the original.`,
    parameters,
    executionMode: 'sequential',
    async execute(toolCallId, args, signal, _onUpdate, ctx) {
      if (executing) throw new Error(FAILURE_TEXT);
      executing = true;
      try {
        const manager = options.getManager();
        const generation = options.getGeneration();
        const groupId = options.getGroupId();
        if (!manager) throw new Error(FAILURE_TEXT);
        const sessionId = manager.getSessionId();
        const sessionFile = manager.getSessionFile();
        const valid = (): boolean => options.isCurrent() && !signal?.aborted && !ctx.signal?.aborted
          && options.getGeneration() === generation && options.getManager() === manager
          && ctx.sessionManager === manager && ctx.sessionManager.getSessionId() === sessionId
          && manager.getSessionId() === sessionId && manager.getSessionFile() === sessionFile
          && storedSession(manager, sessionFile);
        if (!valid() || typeof args.path !== 'string' || !args.path || args.path.includes('\0')) throw new Error(FAILURE_TEXT);
        const signals = [signal, ctx.signal].filter((value): value is AbortSignal => value !== undefined);
        const cancellation = signals.length > 1 ? AbortSignal.any(signals) : signals[0];
        const inspected = await options.inspect(resolve(ctx.cwd, args.path), cancellation);
        if (!valid()) throw new Error(FAILURE_TEXT);
        const base = publicationDataSchema.parse({
          source_path: inspected.sourcePath,
          file_name: inspected.fileName,
          mime_type: inspected.mimeType,
          byte_length: inspected.byteLength,
          tool_call_id: toolCallId,
          ...(groupId === null ? {} : { group_id: groupId }),
        });
        const data = withPublicationPoster(base, inspected.poster, manager);
        if (!valid()) throw new Error(FAILURE_TEXT);
        let text = `已发布文件引用：${data.file_name} · ${data.mime_type} · ${data.byte_length} B`;
        if (data.mime_type === 'video/mp4') {
          if (inspected.missingPosterTool === 'ffmpeg' && !data.poster) text += '\n未找到可用的 ffmpeg，已省略封面';
          if (inspected.missingPosterTool === 'ffprobe' && data.poster && data.poster.duration_ms === undefined) {
            text += '\n未找到可用的 ffprobe，已省略时长';
          }
        }
        const publicationId = manager.appendCustomEntry(PUBLISHED_FILE_TYPE, data);
        // append 后没有可失败的 await；正式资格由随后落盘的成功原生 toolResult 建立。
        return { content: [{ type: 'text', text }], details: { publication_id: publicationId } };
      } catch {
        // SDK 会将 throw 转为 isError；不把内部路径或 I/O 异常暴露给消息与日志。
        throw new Error(FAILURE_TEXT);
      } finally {
        executing = false;
      }
    },
  };
}
