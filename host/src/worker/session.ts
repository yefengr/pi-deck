import { managers } from './runtime.js';
import { createHash } from 'node:crypto';
import type { AgentSessionRuntime } from '@earendil-works/pi-coding-agent';
import { decodeClientFrameV2, MODEL_THINKING_LEVELS_CAPABILITY, type ClientFrame, type ServerFrame } from '@pi-deck/protocol/session';
import { SDK_VERSION } from '../daemon/environment.js';

export function decodeSession(ct: string): ClientFrame {
  const bytes = Buffer.from(ct, 'base64');
  if (bytes.toString('base64') !== ct) throw new Error('invalid session frame');
  return decodeClientFrameV2(bytes);
}

const MODEL_LIST_LIMIT = 1024;
function wireModel(model: NonNullable<AgentSessionRuntime['session']['model']>) {
  return { id: model.id, name: model.name, provider: model.provider, reasoning: model.reasoning,
    context_window: model.contextWindow, vision: model.input.includes('image') };
}

const UNSUPPORTED: Extract<ServerFrame, { type: 'protocol_error' }>['code'] = 'unsupported_type';
export function sessionError(frame: ClientFrame, code: Extract<ServerFrame, { type: 'protocol_error' }>['code'], message: string): ServerFrame {
  const base = { type: 'protocol_error' as const, protocol_version: 2 as const,
    target_channel_id: frame.channel_id, in_reply_to: frame.id, message };
  if (code === 'queued_insert_not_applied') return { ...base, code };
  return { ...base, code };
}

export function unsupportedUiNotice(frame: ClientFrame): ServerFrame {
  return { type: 'protocol_error', protocol_version: 2, target_channel_id: frame.channel_id,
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
  const direct = { protocol_version: 2 as const, in_reply_to: frame.id, target_channel_id: frame.channel_id };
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
      const available=await availableModels();
      const current = session.model;
      return { ...direct, type: 'models_list', provider_binding:await manager?.binding(), models: available.slice(0, MODEL_LIST_LIMIT).map(wireModel),
        ...(current ? { current: wireModel(current) } : {}), thinking_level: session.thinkingLevel,
        ...(frame.model_thinking_levels === MODEL_THINKING_LEVELS_CAPABILITY
          ? { available_thinking_levels: current ? session.getAvailableThinkingLevels() : [] } : {}) };
    }
    case 'thinking_set': {
      if (!advanced) return sessionError(frame, UNSUPPORTED, '当前未接通此能力');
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
      const includeThinkingLevels = advanced && frame.model_thinking_levels === MODEL_THINKING_LEVELS_CAPABILITY;
      const current = session.model;
      return { ...direct, type: 'action_ok', action: 'model_set', provider_binding:await manager?.binding(), thinking_level: session.thinkingLevel,
        model: wireModel(includeThinkingLevels && current ? current : model),
        ...(includeThinkingLevels ? { available_thinking_levels: current ? session.getAvailableThinkingLevels() : [] } : {}) };
    }
    default: return sessionError(frame, UNSUPPORTED, '本阶段不支持此会话操作');
  }
}
