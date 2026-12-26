import { ATTACHMENT_MESSAGE_TYPE, ATTACHMENT_METADATA_TYPE, type AttachmentMetadata, type PublishedFileDescriptor } from "@pi-deck/protocol/session";
import type { PublishedFileViewState } from "@/components/pwa/published-files-context";
import type { TimelineViewItem } from "@/lib/pwa/timeline-runtime";

const code = 'const panel = { mode: "memory", connected: false };\nconsole.log(panel);';
export const readerDocument = `---\nname: pi-deck-reader\ndescription: 带有 YAML 元数据的 Markdown 文件预览\n---\n\n# 阅读与对话并排\n\n此文件仅在本页内存中生成，不连接 Pi 或 Relay。\n\n\`\`\`typescript\n${code}\n\`\`\`\n\n## 表格\n\n| 状态 | 名称 | 说明 |\n| --- | --- | --- |\n| 就绪 | 文档 | 常见三列表格优先排进阅读宽度，说明较长时完整换行。 |\n| 就绪 | 预览 | 不截断内容，也不强制压缩为两行。 |\n\n| 状态 | 名称 | 说明 | 负责人 | 更新时间 |\n| --- | :---: | --- | --- | ---: |\n| 完成 | 阅读 | 五列表格也按容器宽度分配列宽，长说明完整展开。 | 维护者 | 昨天 |\n\n` + Array.from({ length: 20 }, (_, index) => `## 阅读段落 ${index + 1}\n\n在空间足够时，详情在右侧打开，输入区保持可用。Keep the draft and reading position while the layout changes.\n\n`).join("");
export const readerFiles: PublishedFileDescriptor[] = [
  { publication_id: "notes", file_name: "界面演示.md", mime_type: "text/markdown", byte_length: new TextEncoder().encode(readerDocument).length, tool_call_id: "publish" },
  { publication_id: "picture", file_name: "内存布局.png", mime_type: "image/png", byte_length: 4096, tool_call_id: "publish" },
  { publication_id: "reading", file_name: "获取中.txt", mime_type: "text/plain", byte_length: 8192, tool_call_id: "publish" },
  { publication_id: "error", file_name: "获取失败.txt", mime_type: "text/plain", byte_length: 4096, tool_call_id: "publish" },
];

const base = { session_id: "reader-scenes", leaf_id: "leaf", group_id: "demo", timestamp: 1 };
const metadata: AttachmentMetadata = { version: 1, client_request_id: "sent-request", sender_ref: "reader-owner", text: "请按这两份材料调整。", attachments: [
  { attachment_id: "sent-photo", file_name: "界面截图.png", mime_type: "image/png", byte_length: 48_213, sha256: "0".repeat(64) },
  { attachment_id: "sent-notes", file_name: "调整说明.md", mime_type: "text/markdown", byte_length: 2_048, sha256: "1".repeat(64) },
] };
const { client_request_id, sender_ref } = metadata;
/** 元信息、正式消息与绑定三条记录，与真实时间线的投影方式一致。 */
export const sentAttachmentItems: TimelineViewItem[] = [
  { kind: "event", event: { ...base, event_id: "sent-meta", kind: "custom", truncated: false, payload: { custom_type: ATTACHMENT_METADATA_TYPE, data: metadata } } },
  { kind: "event", event: { ...base, event_id: "sent-message", kind: "user", message_id: "sent-message", blocks: [{ type: "text", text: metadata.text }], origin: "pwa", sender_ref, delivery: "normal", status: "committed" } },
  { kind: "event", event: { ...base, event_id: "sent-binding", kind: "custom", truncated: false, payload: { custom_type: ATTACHMENT_MESSAGE_TYPE, data: { version: 1, client_request_id, sender_ref, message_id: "sent-message" } } } },
];

/** 资源只在挂载期创建；不读取文件、缓存或网络。 */
export function createReaderAssets() {
  const canvas = document.createElement("canvas");
  canvas.width = 640; canvas.height = 400;
  const context = canvas.getContext("2d")!;
  const style = getComputedStyle(document.documentElement);
  context.fillStyle = style.getPropertyValue("--pwa-panel").trim();
  context.fillRect(0, 0, 640, 400);
  context.fillStyle = style.getPropertyValue("--pwa-ink").trim();
  context.font = `24px ${style.getPropertyValue("--pwa-font-ui")}`;
  context.fillText("Pi Deck · 内存布局", 32, 56);
  context.strokeStyle = style.getPropertyValue("--pwa-control-line").trim();
  context.strokeRect(32, 88, 352, 272); context.strokeRect(408, 88, 200, 272);
  context.fillText("对话", 56, 136); context.fillText("详情", 432, 136);
  const encoded = atob(canvas.toDataURL("image/png").split(",")[1]);
  const image = new Blob([Uint8Array.from(encoded, character => character.charCodeAt(0))], { type: "image/png" });
  const imageUrl = URL.createObjectURL(image);
  const textUrl = URL.createObjectURL(new Blob([readerDocument], { type: "text/markdown" }));
  const picture = { phase: "ready", receivedBytes: image.size, byteLength: image.size, preview: { kind: "image", width: 640, height: 400 }, url: imageUrl } satisfies PublishedFileViewState;
  const notes = { phase: "ready", receivedBytes: readerFiles[0].byte_length, byteLength: readerFiles[0].byte_length, preview: { kind: "text" }, text: readerDocument, url: textUrl } satisfies PublishedFileViewState;
  return { picture, notes, dispose: () => { URL.revokeObjectURL(textUrl); URL.revokeObjectURL(imageUrl); } };
}
