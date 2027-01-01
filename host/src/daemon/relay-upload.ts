import type { FileFrame } from '@pi-air/protocol/outer';
import { encodeServerFrameV2, PROTOCOL_VERSION, type ClientFrame, type ServerFrame } from '@pi-air/protocol/session';
import { sessionError } from '../worker/session.js';
import { AirError } from './store.js';

type Upload = Extract<FileFrame<'relayToHost'>['header'], { type: 'upload' }>;
type AttachmentRequest = Upload | Extract<ClientFrame, { type: `attachment_${string}` }>;

export function attachmentRequest(request: ClientFrame): request is Exclude<AttachmentRequest, Upload> {
  return request.type.startsWith('attachment_');
}

function failure(frame: AttachmentRequest, busy: boolean): ServerFrame {
  if (frame.type === 'attachment_capabilities_request') {
    return sessionError(frame, busy ? 'internal_error' : 'invalid_leaf', busy ? '附件通道繁忙' : '会话已停止或代次已变更');
  }
  return {
    type: 'attachment_error', protocol_version: PROTOCOL_VERSION, target_channel_id: frame.channel_id,
    in_reply_to: frame.id, session_id: frame.session_id, upload_scope: frame.upload_scope,
    ...(frame.type === 'attachment_discard' ? { attachment_id: frame.attachment_id } : { upload_id: frame.upload_id }),
    code: busy ? 'busy' : 'invalid_scope', retryable: busy,
  };
}

// 同步准入失败、队列清理、permit 拒绝或 Worker 返回空结果均须结算，不能把逐跳接纳当作写入。
export async function settleAttachment(
  request: AttachmentRequest, admit: () => Promise<string | undefined>, current: () => boolean,
): Promise<string> {
  let busy = true;
  try {
    const result = await admit();
    if (result) return result;
  } catch (error) {
    busy = error instanceof AirError && error.code === 'capacity';
  }
  return Buffer.from(encodeServerFrameV2(failure(request, busy && current()))).toString('base64');
}
