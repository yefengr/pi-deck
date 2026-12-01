import { createHash } from 'node:crypto';
import type { AgentSessionRuntime } from '@earendil-works/pi-coding-agent';
import { decodeClientFrameV2, type ClientFrame, type ServerFrame } from '@pi-deck/protocol/session';

export function decodeSession(ct: string): ClientFrame {
  const bytes = Buffer.from(ct, 'base64');
  if (bytes.toString('base64') !== ct) throw new Error('invalid session frame');
  return decodeClientFrameV2(bytes);
}

const UNSUPPORTED: Extract<ServerFrame, { type: 'protocol_error' }>['code'] = 'unsupported_type';
export function sessionError(frame: ClientFrame, code: Extract<ServerFrame, { type: 'protocol_error' }>['code'], message: string): ServerFrame {
  return { type: 'protocol_error', protocol_version: 2, target_channel_id: frame.channel_id, in_reply_to: frame.id, code, message };
}

export async function executeSession(runtime: AgentSessionRuntime, frame: ClientFrame, owner: string): Promise<ServerFrame> {
  const session = runtime.session;
  const direct = { protocol_version: 2 as const, in_reply_to: frame.id, target_channel_id: frame.channel_id };
  if (frame.type === 'session_hello') {
    return { ...direct, type: 'session_ready', session_id: session.sessionId, leaf_id: null, head_seq: 0,
      self_sender_ref: createHash('sha256').update(owner).digest('hex').slice(0, 32) };
  }
  if (frame.session_id !== session.sessionId || ('leaf_id' in frame && frame.leaf_id !== null)) {
    return sessionError(frame, 'invalid_leaf', '会话或分支已变更');
  }
  switch (frame.type) {
    case 'ping': return { ...direct, type: 'pong' };
    case 'user_message': {
      if (frame.images?.length || frame.attachment_ids?.length || frame.streaming_behavior) {
        return sessionError(frame, UNSUPPORTED, '本阶段只接收普通文本');
      }
      await session.prompt(frame.text, { source: 'rpc', expandPromptTemplates: true });
      // 运行返回不等于正式历史持久化；阶段 3 才接入投影与投递证明。
      return { ...direct, type: 'user_message_status', session_id: session.sessionId, leaf_id: null, client_request_id: frame.client_request_id, status: 'unknown_delivery' };
    }
    case 'user_message_status_request':
      return { ...direct, type: 'user_message_status', session_id: session.sessionId, leaf_id: null, client_request_id: frame.client_request_id, status: 'unknown_delivery' };
    case 'model_set': {
      const scoped = session.scopedModels.map(({ model }) => model);
      const models = scoped.length ? scoped : await runtime.services.modelRuntime.getAvailable(frame.provider);
      const model = models.find((value) => value.provider === frame.provider && value.id === frame.model_id);
      if (!model) return sessionError(frame, 'invalid_message', '所选模型不可用');
      await session.setModel(model, { persist: true });
      return { ...direct, type: 'action_ok', action: 'model_set', thinking_level: session.thinkingLevel,
        model: { id: model.id, name: model.name, provider: model.provider, reasoning: model.reasoning,
          context_window: model.contextWindow, vision: model.input.includes('image') } };
    }
    default: return sessionError(frame, UNSUPPORTED, '本阶段不支持此会话操作');
  }
}
