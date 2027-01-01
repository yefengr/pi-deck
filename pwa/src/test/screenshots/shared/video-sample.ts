import { prepareAttachmentFile } from "@/lib/pwa/attachment-upload-prepare";
import portrait from "@/test/fixtures/180x320.mp4?url";
import landscape from "@/test/fixtures/320x180.mp4?url";

const samples = {
  portrait: [portrait, "113b887fd53afcdb7ada2e7643b30096dc4bc9bb84e3119ddde23dd12aec6cf6"],
  landscape: [landscape, "f4c9688f6b56ab3c351036b3788302b1ebd76b9e906a0f826d90ec768dacc8fe"],
} as const;

/** 只使用本仓 MP4；附件准备流程生成封面，并按固定摘要验完整原件。 */
export async function videoSample(orientation: keyof typeof samples, name: string) {
  const [src, expectedSha256] = samples[orientation];
  const response = await fetch(src);
  if (!response.ok) throw new Error(`无法读取本地示例 MP4：${name}`);
  const file = new File([await response.blob()], name, { type: "video/mp4" });
  const { sha256, preview } = await prepareAttachmentFile(file);
  if (sha256 !== expectedSha256) throw new Error(`示例 MP4 摘要不匹配：${name}`);
  if (!preview) throw new Error(`示例 MP4 未能提取首帧：${name}`);
  return { file, sha256, preview, info: { file_name: name, mime_type: file.type, byte_length: file.size } };
}
