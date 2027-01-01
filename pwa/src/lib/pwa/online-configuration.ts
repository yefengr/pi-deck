import { PROTOCOL_VERSION as WIRE_SESSION_VERSION } from "@pi-air/protocol/session";
import type { ProviderBinding, ProviderSelection } from '@pi-air/protocol/control';
import type { ClientFrame, ServerFrame, SessionStatus, ThinkingLevel, WireModel } from '@pi-air/protocol/session';
import { sameLaunchModel, type LaunchConfigReply } from './launch-configuration';
import { OPERATION_CONFIRMATION_TIMEOUT_MS } from './operation-feedback';
import { previewLevel } from './project-model-choice';
import type { TimelineScope } from './timeline-runtime';

type ModelKey = Pick<WireModel, 'provider' | 'id'>;
type Actual = { model: WireModel; thinking: ThinkingLevel; binding?: ProviderBinding; levels: ThinkingLevel[] | null };
type Choice = { model: ModelKey; level?: ThinkingLevel; switchModel: boolean };
type Write = { action: 'model_set' | 'thinking_set'; choice: Choice; before?: Actual }
  | { action: 'provider_select'; selection: ProviderSelection; done: (binding?: ProviderBinding) => void; acknowledged?: boolean };
type Projection = Pick<SessionStatus, 'model' | 'thinking_level' | 'provider_binding'>;
type Operation = { id: string; read: boolean; write?: Write; verify: boolean; newerConflict?: Projection };
export type ConfigurationNotice = { kind: 'unknown' | 'adjusted' | 'unchanged' | 'changed' | 'group'; actual?: Actual };
export type OnlineView = {
  models: LaunchConfigReply['models']; truncated: boolean; status: 'idle' | 'loading' | 'success' | 'error';
  changing: boolean; grouping: boolean; unverified: boolean;
  preview?: { model: WireModel; thinking: ThinkingLevel | null; levels: ThinkingLevel[] | null };
};
type Options = {
  current(): TimelineScope | null;
  send(frame: ClientFrame): boolean;
  changed(): void;
  confirmed(actual: Actual): void;
  settled(verified: boolean): void;
};

function same(a: ModelKey | undefined, b: ModelKey | undefined) {
  return !!a && a.provider === b?.provider && a.id === b.id;
}
function valid({ model, binding }: Actual) {
  return !binding?.stale && (model.provider !== 'pm' || !!(binding?.groupId && binding.channel));
}
function sameBinding(a?: ProviderBinding, b?: ProviderBinding) {
  return a?.groupId === b?.groupId && a?.channel === b?.channel && a?.stale === b?.stale
    && a?.imageAccount === b?.imageAccount && a?.groupName === b?.groupName;
}

function matchesProjection(status: Projection, actual: Actual) {
  return same(status.model, actual.model) && status.thinking_level === actual.thinking && sameBinding(status.provider_binding, actual.binding);
}

/** 一个实例只服务一次已握手的通道。驻留时随原 runtime 走，绝不用新通道查旧写。 */
export class OnlineConfiguration {
  private op?: Operation;
  private choice?: Choice;
  private timer?: ReturnType<typeof setTimeout>;
  private conflict = false;
  private lastConflict?: Projection;
  private closed = false;
  private list?: LaunchConfigReply;
  private status: OnlineView['status'] = 'idle';
  private unknown = false;
  private notice?: ConfigurationNotice;
  actual?: Actual;

  constructor(private options: Options) {}
  get grouping() { return this.op?.write?.action === 'provider_select'; }
  get changing() { return !!(this.choice || this.op?.verify || this.op?.write); }
  get unverified() { return this.unknown; }
  get readback() { return this.status === 'success' && !this.op && !this.unknown ? this.list : undefined; }
  get view(): OnlineView {
    const models = this.list?.models ?? [];
    const choice = this.choice;
    const candidate = models.find(model => same(model, choice?.model));
    const current = same(this.actual?.model, choice?.model) ? this.actual : undefined;
    const model = current?.model ?? candidate;
    const levels = current?.levels ?? candidate?.available_thinking_levels ?? null;
    return { models, truncated: this.list?.truncated ?? false, status: this.status, changing: this.changing,
      grouping: this.grouping, unverified: this.unknown,
      preview: choice && model ? { model, levels, thinking: choice.level ?? current?.thinking ?? previewLevel(levels, this.actual?.thinking ?? null) } : undefined };
  }
  takeNotice() { const notice = this.notice; this.notice = undefined; return notice; }
  private reset() { clearTimeout(this.timer); this.op = undefined; }
  close() {
    if (this.closed) return;
    this.closed = true;
    const write = this.op?.write;
    this.reset(); this.choice = undefined;
    if (write?.action === 'provider_select') write.done();
    this.options.settled(false);
  }
  private start(read: boolean, write?: Write, verify = false) {
    const scope = this.options.current();
    if (!scope || this.closed) { this.close(); return false; }
    const op = { id: crypto.randomUUID(), read, write, verify };
    this.reset();
    if (!read) this.lastConflict = undefined;
    this.op = op;
    const base = { protocol_version: WIRE_SESSION_VERSION, id: op.id, channel_id: scope.channelId, session_id: scope.sessionId, leaf_id: scope.leafId };
    let frame: ClientFrame;
    if (read || !write) {
      frame = { ...base, type: 'list_models' };
      if (!this.list || !verify) this.status = 'loading';
      this.conflict = false;
    } else if (write.action === 'provider_select') {
      frame = { ...base, type: write.action, provider_selection: write.selection };
    } else {
      const { provider, id: model_id } = write.choice.model;
      frame = write.action === 'model_set' ? { ...base, type: write.action, provider, model_id }
        : { ...base, type: write.action, provider, model_id, level: write.choice.level! };
    }
    this.timer = setTimeout(() => this.failed(op), OPERATION_CONFIRMATION_TIMEOUT_MS);
    this.options.changed();
    const sent = this.options.send(frame);
    if (!sent && this.op === op) this.failed(op, true);
    return sent;
  }
  refresh(verify = this.unknown) {
    if (this.closed || this.op) return false;
    return this.start(true, undefined, verify);
  }
  /** W36 自己匹配并验证首发预设；它的唯一读回也能初始化在线面板。 */
  seed(frame: LaunchConfigReply) {
    if (this.op || this.closed) return;
    this.list = frame; this.status = 'success';
    if (frame.current) this.actual = { model: frame.current, thinking: frame.thinking_level,
      binding: frame.provider_binding, levels: frame.available_thinking_levels ?? null };
    this.options.changed();
  }
  select(model: ModelKey, level?: ThinkingLevel, resume = false) {
    if (this.closed || this.grouping || this.unknown || !this.options.current()) return false;
    const latest = this.choice;
    const current = latest?.model ?? this.actual?.model;
    if (!level && same(current, model)) return true;
    if (level && !resume && !same(current, model)) return false;
    if (level && latest?.level === level && same(latest.model, model)) return true;
    this.choice = { model, level, switchModel: !level || !!latest?.switchModel };
    if (this.op && (!this.op.read || this.op.verify || resume)) { this.options.changed(); return true; }
    // 普通面板刷新不参与结算；覆盖其请求 ID，迟到的列表不再有效。
    if (this.op) { this.reset(); this.status = this.list ? 'success' : 'idle'; }
    if (resume && !this.list) return this.start(true, undefined, true);
    this.drive(); return true;
  }
  group(selection: ProviderSelection): Promise<ProviderBinding> {
    if (this.changing || this.closed || !this.options.current()) return Promise.reject(new Error());
    return new Promise((resolve, reject) => {
      const done = (binding?: ProviderBinding) => binding ? resolve(binding) : reject(new Error());
      this.start(false, { action: 'provider_select', selection, done });
    });
  }
  private drive() {
    const choice = this.choice;
    if (choice) {
      const matches = same(choice.model, this.actual?.model);
      if (!matches && choice.switchModel) { this.start(false, { action: 'model_set', choice, before: this.actual }); return; }
      if (!matches) this.notice = { kind: 'adjusted', actual: this.actual };
      else if (choice.level && choice.level !== this.actual?.thinking) {
        this.start(false, { action: 'thinking_set', choice: { ...choice, switchModel: false }, before: this.actual }); return;
      }
      this.choice = undefined;
    }
    this.options.changed();
    this.options.settled(!!this.actual && !this.unknown && valid(this.actual));
  }
  private failed(op: Operation, rejected = false) {
    if (this.op !== op) return;
    const write = op.write;
    if (!op.read && write) {
      if (write.action === 'provider_select' && rejected) {
        this.reset(); write.done(); this.options.changed(); return;
      }
      this.start(true, write, true); return;
    }
    this.unavailable(op);
  }
  private unavailable(op: Operation, invalidated = false) {
    this.reset(); this.status = 'error';
    if (op.write?.action === 'provider_select') op.write.done();
    if (invalidated || op.verify || this.choice || this.actual && !valid(this.actual)) {
      this.unknown = true; this.choice = undefined; this.notice = { kind: 'unknown' };
      this.options.settled(false);
    }
    this.options.changed();
  }
  private finish(op: Operation, actual: Actual) {
    this.reset(); this.unknown = false; this.conflict = false;
    this.actual = actual;
    this.options.confirmed(actual);
    const write = op.write;
    if (write?.action === 'provider_select') {
      const applied = actual.binding?.groupId === write.selection.groupId;
      if (!write.acknowledged) this.notice = { kind: 'group', actual };
      write.done(applied && write.acknowledged ? actual.binding : undefined);
    } else if (write && same(write.choice.model, this.choice?.model)) {
      const reached = same(actual.model, write.choice.model);
      if (write.action === 'model_set') {
        if (!reached) {
          const before = write.before;
          this.notice = { kind: sameLaunchModel(actual.model, before?.model) && sameBinding(actual.binding, before?.binding) ? 'unchanged' : 'changed', actual };
          this.choice = undefined;
        } else if (this.choice) this.choice.switchModel = false;
      } else if (!reached || this.choice?.level === write.choice.level) {
        if (!reached || actual.thinking !== write.choice.level) this.notice = { kind: 'adjusted', actual };
        this.choice = undefined;
      }
    }
    this.drive();
  }
  receive(frame: ServerFrame) {
    const op = this.op;
    if (!op || !('in_reply_to' in frame) || frame.in_reply_to !== op.id) return false;
    const scope = this.options.current();
    if (!scope) { this.close(); return true; }
    if ('target_channel_id' in frame && frame.target_channel_id !== scope.channelId) return false;
    const write = op.write;
    if (frame.type === 'protocol_error') {
      if (frame.code === 'invalid_channel' || frame.code === 'invalid_leaf' || frame.code === 'reset_required') {
        // 旧分支已失效，不能在新分支读回后补交旧消息。
        this.unavailable(op, true);
      } else this.failed(op, frame.code === 'invalid_message');
      return true;
    }
    if (op.read) {
      if (frame.type !== 'models_list') return false;
      this.list = frame; this.status = 'success';
      const actual = frame.current && { model: frame.current, thinking: frame.thinking_level, binding: frame.provider_binding, levels: frame.available_thinking_levels ?? null };
      const newer = op.newerConflict;
      if (actual && valid(actual) && newer && !matchesProjection(newer, actual)) {
        // 读请求可能在这个新冲突出现之前已经执行。不要结算旧读回，更不能用它放行发送。
        this.start(true, write, true);
      } else if (actual && valid(actual)) this.finish(op, actual);
      else if (op.verify || this.choice || frame.provider_binding?.stale || actual) {
        if (actual) { this.actual = actual; this.options.confirmed(actual); }
        this.failed(op);
      } else { this.reset(); this.options.changed(); }
      return true;
    }
    if (!write || (frame.type !== 'action_ok' && frame.type !== 'action_error') || write.action !== frame.action) return false;
    if (frame.type === 'action_error') { this.failed(op); return true; }
    if (write.action === 'provider_select' && frame.action === write.action) {
      write.acknowledged = !frame.provider_binding.stale && frame.provider_binding.groupId === write.selection.groupId;
      this.start(true, write, true); return true;
    }
    let actual: Actual | undefined;
    if (write.action === 'model_set' && frame.action === write.action && same(frame.model, write.choice.model)
      && (!write.before?.binding || frame.provider_binding?.groupId === write.before.binding.groupId)) {
      actual = { model: frame.model, thinking: frame.thinking_level, binding: frame.provider_binding, levels: frame.available_thinking_levels ?? null };
    } else if (write.action === 'thinking_set' && frame.action === write.action && write.before) {
      actual = { ...write.before, thinking: frame.thinking_level };
    }
    if (!actual || !valid(actual) || this.conflict) this.start(true, write, true);
    else this.finish(op, actual);
    return true;
  }
  /** 推送没有配置序号。冲突只触发读回，不直接覆盖确认值或结束写入。 */
  project(status: SessionStatus): SessionStatus {
    const { model, thinking_level, provider_binding } = status;
    if (!this.actual && !this.changing && !this.unknown && model && thinking_level) {
      const sample = { model, thinking: thinking_level, binding: provider_binding, levels: null };
      if (valid(sample)) this.actual = sample;
    }
    const actual = this.actual;
    if (!actual) return { ...status, model: undefined, thinking_level: undefined, provider_binding: undefined };
    if (matchesProjection(status, actual)) {
      if (this.lastConflict && this.op?.verify) this.op.newerConflict = { model, thinking_level, provider_binding };
      this.lastConflict = undefined;
      return status;
    }
    // 已有读回覆盖同一份冲突时，用量刷新不能触发第二次查询。普通列表可能早于冲突，不能复用。
    const previous = this.lastConflict;
    const repeated = previous && (model === previous.model || same(model, previous.model))
      && thinking_level === previous.thinking_level && sameBinding(provider_binding, previous.provider_binding);
    this.lastConflict = { model, thinking_level, provider_binding };
    if (this.op && !this.op.read) this.conflict = true;
    else if (!repeated && this.op?.verify) this.op.newerConflict = this.lastConflict;
    else if (!repeated && !this.unknown) this.start(true, undefined, true);
    return this.overlay(status);
  }
  overlay(status: SessionStatus): SessionStatus {
    const actual = this.actual;
    return actual ? { ...status, model: actual.model, thinking_level: actual.thinking, provider_binding: actual.binding } : status;
  }
}
