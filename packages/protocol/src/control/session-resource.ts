import { z } from "zod";
import {
  fileAttachmentOpenFrameSchema,
  fileCloseFrameSchema,
  fileClosedFrameSchema,
  fileDigestFrameSchema,
  fileDigestResultFrameSchema,
  fileErrorFrameSchema,
  fileOpenedFrameSchema,
  fileOpenFrameSchema,
  fileReferenceOpenFrameSchema,
  pingFrameSchema,
  pongFrameSchema,
  toolDetailsChunkFrameSchema,
  toolDetailsCloseFrameSchema,
  toolDetailsErrorFrameSchema,
  toolDetailsOpenFrameSchema,
} from "../session/frames.js";

/** 为片内 Base64 和完整 Control/Relay 封包的第二层 Base64 留出空间。 */
export const RESOURCE_CHUNK_BYTES = 24 * 1024;
const RESOURCE_CHUNK_BASE64_CHARS = 4 * Math.ceil(RESOURCE_CHUNK_BYTES / 3);

export const sessionResourceRequestFrameSchema = z.union([
  fileOpenFrameSchema,
  fileAttachmentOpenFrameSchema,
  fileReferenceOpenFrameSchema,
  fileDigestFrameSchema,
  fileCloseFrameSchema,
  toolDetailsOpenFrameSchema,
  toolDetailsCloseFrameSchema,
  pingFrameSchema,
]);
export type SessionResourceRequest = z.infer<typeof sessionResourceRequestFrameSchema>;

export const sessionResourceReplyFrameSchema = z.union([
  fileOpenedFrameSchema,
  fileDigestResultFrameSchema,
  fileClosedFrameSchema,
  fileErrorFrameSchema,
  pongFrameSchema,
]);

// 原 Session 帧已校验规范 Base64；Control 只额外限制详情分块尺寸。
export const sessionResourceEventFrameSchema = z.union([
  toolDetailsChunkFrameSchema.refine((frame) => frame.data_base64.length <= RESOURCE_CHUNK_BASE64_CHARS, {
    path: ["data_base64"], message: "resource chunk exceeds Control budget",
  }),
  toolDetailsErrorFrameSchema,
]);
export type SessionResourceFrame = z.infer<typeof sessionResourceReplyFrameSchema | typeof sessionResourceEventFrameSchema>;
