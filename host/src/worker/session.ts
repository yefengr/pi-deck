import { PROTOCOL_VERSION as WIRE_SESSION_VERSION } from '@pi-air/protocol/session';
import { managers } from './runtime.js';
import { createHash } from 'node:crypto';
import type { AgentSessionRuntime } from '@earendil-works/pi-coding-agent';
import { boundedJsonByteLength, decodeClientFrameV2, getUtf8ByteLengthV2, MAX_FRAME_BYTES, MODEL_LIST_LIMIT,
  type ClientFrame, type ServerFrame } from '@pi-air/protocol/session';
import { SDK_VERSION } from '../daemon/environment.js';
import { loadSdkThinkingApi, type ThinkingApi } from './model-thinking-levels.js';

export function decodeSession(ct: string): ClientFrame {
  const bytes = Buffer.from(ct, 'base64');
  if (bytes.toString('base64') !== ct) throw new Error('invalid session frame');
  return decodeClientFrameV2(bytes);
}

type Model = NonNullable<AgentSessionRuntime['session']['model']>;
type ModelsList = Extract<ServerFrame, { type: 'models_list' }>;

export function wireModel(model: Model) {
  return { id: model.id, name: model.name, provider: model.provider, reasoning: model.reasoning,
    context_window: model.contextWindow, vision: model.input.includes('image') };
}

function fitModelsList(base: Omit<ModelsList, 'models' | 'truncated'>, available: Model[], thinking: ThinkingApi): ModelsList | undefined {
  const reply: ModelsList = { ...base, models: [], truncated: available.length > 0 };
  let remaining = MAX_FRAME_BYTES - getUtf8ByteLengthV2(reply);
  if (remaining < 0) return undefined;
  for (const model of available) {
    if (reply.models.length === MODEL_LIST_LIMIT) break;
    const entry = { ...wireModel(model), available_thinking_levels: thinking.getSupportedThinkingLevels(model) };
    const complete = reply.models.length + 1 === available.length;
    // 空数组已计入信封；追加时只需计入逗号，以及转为 false 时多出的一个字节。
    const overhead = Number(reply.models.length > 0) + Number(complete);
    const bytes = boundedJsonByteLength(entry, remaining - overhead);
    if (bytes === null) break;
    reply.models.push(entry);
    remaining -= bytes + overhead;
    if (complete) reply.truncated = false;
  }
  return reply;
}

const UNSUPPORTED: Extract<ServerFrame, { type: 'protocol_error' }>['code'] = 'unsupported_type';
export function sessionError(frame: ClientFrame, code: Extract<ServerFrame, { type: 'protocol_error' }>['code'], message: string): ServerFrame {
  const base = { type: 'protocol_error' as const, protocol_version: WIRE_SESSION_VERSION,
    target_channel_id: frame.channel_id, in_reply_to: frame.id, message };
  return { ...base, code };
}

export function unsupportedUiNotice(frame: ClientFrame): ServerFrame {
  return { type: 'protocol_error', protocol_version: WIRE_SESSION_VERSION, target_channel_id: frame.channel_id,
    code: 'unsupported_type', message: 'extension_ui_unsupported' };
}

export async function executeSession(runtime: AgentSessionRuntime, frame: ClientFrame, owner: string, leaf: string | null = null, advanced = false): Promise<ServerFrame> {
  const session = runtime.session;
  const manager = managers.get(session);
  async function availableModels(){
    const patterns = session.settingsManager.getEnabledModels();
    const {resolveModelScopeWithDiagnostics} = await import('@earendil-works/pi-coding-agent');
    const all = patterns?.length ? (await resolveModelScopeWithDiagnostics(patterns,runtime.services.modelRuntime)).scopedModels.map(({model})=>model) : await runtime.services.modelRuntime.getAvailable();
    const managed = await manager?.available();
    return all.filter((model) => {
      if (model.provider === 'pm') return managed?.has(model.id);
      return model.provider !== 'openai-codex' && !model.provider.startsWith('pm-line-');
    });
  }
  const direct = { protocol_version: WIRE_SESSION_VERSION, in_reply_to: frame.id, target_channel_id: frame.channel_id };
  if (frame.type === 'session_hello') {
    return { ...direct, type: 'session_ready', session_id: session.sessionId, leaf_id: null, head_seq: 0,
      self_sender_ref: createHash('sha256').update(owner).digest('hex').slice(0, 32) };
  }
  if (frame.session_id !== session.sessionId || ('leaf_id' in frame && frame.leaf_id !== leaf)) {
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
    case 'extension_info_request':
      return advanced ? { ...direct, type: 'extension_info', version: SDK_VERSION } : sessionError(frame, UNSUPPORTED, '当前未接通此能力');
    case 'provider_select': {
      if(!manager||session.isStreaming)return sessionError(frame,'invalid_message','当前无法切换分组');
      try {await manager.select(frame.provider_selection);return {...direct,type:'action_ok',action:'provider_select',provider_binding:await manager.binding()};}
      catch{return {...direct,type:'action_error',action:'provider_select',error:'分组不可用，请检查当前模型并刷新配置'};}
    }
    case 'list_models': {
      if (!advanced) return sessionError(frame, UNSUPPORTED, '当前未接通此能力');
      const [available, thinking] = await Promise.all([availableModels(), loadSdkThinkingApi()]);
      const provider_binding = await manager?.binding();
      const current = session.model;
      return fitModelsList({ ...direct, type: 'models_list', provider_binding,
        ...(current ? { current: wireModel(current) } : {}), thinking_level: session.thinkingLevel,
        available_thinking_levels: current ? session.getAvailableThinkingLevels() : [] }, available, thinking)
        ?? sessionError(frame, 'too_large', '当前模型目录超出会话回执预算');
    }
    case 'thinking_set': {
      if (!advanced) return sessionError(frame, UNSUPPORTED, '当前未接通此能力');
      const current = session.model;
      if (!current || current.provider !== frame.provider || current.id !== frame.model_id) {
        return sessionError(frame, 'invalid_message', '当前模型与调档目标不一致');
      }
      session.setThinkingLevel(frame.level, { persist: false });
      return { ...direct, type: 'action_ok', action: 'thinking_set', thinking_level: session.thinkingLevel };
    }
    case 'model_set': {
      const models=await availableModels();
      const model = models.find((value) => value.provider === frame.provider && value.id === frame.model_id);
      if (!model) return sessionError(frame, 'invalid_message', '所选模型不可用');
      const previous = session.thinkingLevel;
      await session.setModel(model, { persist: false });
      // Pi 的 setThinkingLevel 负责按新模型支持范围就近调整，不写终端默认设置。
      session.setThinkingLevel(previous, { persist: false });
      const provider_binding = await manager?.binding();
      const current = session.model;
      return { ...direct, type: 'action_ok', action: 'model_set', provider_binding, thinking_level: session.thinkingLevel,
        model: wireModel(advanced && current ? current : model),
        ...(advanced ? { available_thinking_levels: current ? session.getAvailableThinkingLevels() : [] } : {}) };
    }
    default: return sessionError(frame, UNSUPPORTED, '本阶段不支持此会话操作');
  }
}
