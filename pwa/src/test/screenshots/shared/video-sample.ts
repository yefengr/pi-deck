import { prepareAttachmentFile } from "@/lib/pwa/attachment-upload-prepare";

/** 只使用 Vite 提供的本仓 MP4；封面和摘要由实际附件准备流程生成。 */
export async function videoSample(src: string, name: string) {
  const response = await fetch(src);
  if (!response.ok) throw new Error(`无法读取本地示例 MP4：${name}`);
  const file = new File([await response.blob()], name, { type: "video/mp4" });
  const { sha256, preview } = await prepareAttachmentFile(file);
  if (!preview) throw new Error(`示例 MP4 未能提取首帧：${name}`);
  return { file, sha256, preview, info: { file_name: name, mime_type: file.type, byte_length: file.size } };
}
